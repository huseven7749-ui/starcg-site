// 「官方連線」Durable Object：全站唯一一個。取代 PHP 版的檔案鎖與快取檔：
// 全站 2 條連線名額、0.6 秒節奏、限流冷卻、每分鐘頁數預算、每 IP 限流、同查詢合併、快取（SQLite）、中韓對照、熱門搜尋、失敗紀錄。
// 抓取與解析都在這裡做（DO 每次請求 CPU 上限 30 秒；一般 Worker 只有 10 毫秒）。
import { DurableObject } from 'cloudflare:workers';
import { cfgFrom } from './config.js';
import { normName, stripBr, jsonOut, fail, phpGet } from './lib.js';
import { mbLen, mbSub, toInt, toStr, now, sleep, round } from './php.js';
import { marketFetch, historyFetch, withAge, dictZh, dictKo, dictPairOk, dictRevOk } from './market.js';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS cache (k TEXT PRIMARY KEY, ns TEXT NOT NULL, data TEXT NOT NULL, at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS cache_ns_at ON cache(ns, at);
CREATE TABLE IF NOT EXISTS dict (kind TEXT NOT NULL, k TEXT NOT NULL, v TEXT NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY (kind, k));
CREATE TABLE IF NOT EXISTS hot (q TEXT PRIMARY KEY, s REAL NOT NULL, t INTEGER NOT NULL, seq INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);
`;

export class Upstream extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.cfg = cfgFrom(env);
    this.sql = ctx.storage.sql;
    this.slotsFree = Math.max(1, this.cfg.upstream_slots);
    this.paceNext = 0;           // 全站下一個請求最早的時間（毫秒）
    this.cooldownUntil = 0;      // 官方要求長時間等待時的冷卻（秒）
    this.budget = { m: 0, n: 0 };
    this.rl = new Map();         // IP → 最近一分鐘觸發抓取的時間
    this.inflight = new Map();   // 快取鍵 → 進行中的抓取
    this.cacheWrites = 0;
    this.snaps = new Map();      // 批次查價的中韓對照快照
    this.dictOwned = false;
    ctx.blockConcurrencyWhile(async () => {
      for (const s of SCHEMA.split(';').map(x => x.trim()).filter(Boolean)) this.sql.exec(s);
      this.loadDict();
      this.loadHot();
      const lg = this.kvGet('upstream-log');
      this.ulog = lg ? JSON.parse(lg) : [];
      const cd = this.kvGet('cooldown');
      this.cooldownUntil = cd ? Number(cd) : 0;
    });
  }

  kvGet(k) { const r = this.sql.exec('SELECT v FROM kv WHERE k = ?', k).toArray(); return r.length ? r[0].v : null; }
  kvSet(k, v) { this.sql.exec('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v', k, v); }

  // ───── 中韓對照（PHP cache/dict/ko.json）─────
  loadDict() {
    const d = { ids: new Map(), ko: new Map(), zh: new Map() };
    this.dictSeq = 0;
    for (const r of this.sql.exec('SELECT kind, k, v, seq FROM dict ORDER BY seq').toArray()) {
      this.dictSeq = Math.max(this.dictSeq, r.seq);
      d[r.kind]?.set(r.k, r.v);
    }
    // 舊資料裡學錯的對照讀進來時就略過（同 PHP dict_get）
    for (const [zh, ko] of [...d.zh]) if (!dictPairOk(zh, ko)) d.zh.delete(zh);
    for (const [ko, zh] of [...d.ko]) if (!dictRevOk(zh, ko)) d.ko.delete(ko);
    this.dict = d;
  }
  dictPut(kind, k, v) {
    // 寫入時才複製（copy-on-write）：已經開始的請求手上還是舊的那份，和 PHP 每個請求只讀一次 ko.json 的行為一樣
    if (!this.dictOwned) { this.dict = { ids: new Map(this.dict.ids), ko: new Map(this.dict.ko), zh: new Map(this.dict.zh) }; this.dictOwned = true; }
    const m = this.dict[kind];
    if (m.has(k)) this.sql.exec('UPDATE dict SET v = ? WHERE kind = ? AND k = ?', v, kind, k);
    else this.sql.exec('INSERT OR REPLACE INTO dict (kind, k, v, seq) VALUES (?, ?, ?, ?)', kind, k, v, ++this.dictSeq);
    m.set(k, v);
  }
  /** @param pairs [[id|null, zh, ko], …]（PHP dict_learn） */
  async dictLearn(pairs) {
    pairs = pairs.filter(p => p[1] !== '' && p[2] !== '' && p[1] !== p[2]);
    if (!pairs.length) return;
    const d = this.dict;
    let changed = false;
    for (let [id, zh, ko] of pairs) {
      zh = stripBr(zh); ko = stripBr(ko);
      if (zh === '' || ko === '' || !dictRevOk(zh, ko)) continue;
      if (id && d.ids.get(String(id)) !== zh) { this.dictPut('ids', String(id), zh); changed = true; }
      if (d.ko.get(ko) !== zh) { this.dictPut('ko', ko, zh); changed = true; }
      if (dictPairOk(zh, ko) && d.zh.get(zh) !== ko) { this.dictPut('zh', zh, ko); changed = true; }
    }
    if (!changed) return;
    this.dictOwned = false;   // 這次的修改完成，之後再改要另外複製
    for (const kind of ['ids', 'ko', 'zh']) {
      const m = d[kind];
      if (m.size <= 8000) continue;
      const drop = [...m.keys()].slice(0, m.size - 6000);
      for (const k of drop) { m.delete(k); this.sql.exec('DELETE FROM dict WHERE kind = ? AND k = ?', kind, k); }
    }
  }

  // ───── 熱門搜尋（PHP hot_record／hot_top）─────
  loadHot() {
    this.hot = new Map();
    this.hotSeq = 0;
    for (const r of this.sql.exec('SELECT q, s, t, seq FROM hot ORDER BY seq').toArray()) { this.hot.set(r.q, { s: r.s, t: r.t }); this.hotSeq = Math.max(this.hotSeq, r.seq); }
  }
  hotRecord(q) {
    q = normName(q);
    if (mbLen(q) < 2 || mbLen(q) > this.cfg.hot_max_len) return;
    const half = this.cfg.hot_half_life, t = now();
    const cur = this.hot.get(q) ?? { s: 0, t };
    const s = cur.s * Math.pow(0.5, (t - cur.t) / half) + 1;
    const isNew = !this.hot.has(q);
    this.hot.set(q, { s: round(s, 4), t });
    if (isNew) this.sql.exec('INSERT INTO hot (q, s, t, seq) VALUES (?, ?, ?, ?)', q, round(s, 4), t, ++this.hotSeq);
    else this.sql.exec('UPDATE hot SET s = ?, t = ? WHERE q = ?', round(s, 4), t, q);
    if (this.hot.size > 300) {
      const score = v => v.s * Math.pow(0.5, (t - v.t) / half);
      const keep = [...this.hot].sort((a, b) => score(b[1]) - score(a[1])).slice(0, 200);
      this.hot = new Map(keep);
      this.sql.exec('DELETE FROM hot');
      this.hotSeq = 0;
      for (const [k, v] of keep) this.sql.exec('INSERT INTO hot (q, s, t, seq) VALUES (?, ?, ?, ?)', k, v.s, v.t, ++this.hotSeq);
    }
  }
  hotTop(n = 10) {
    const t = now(), half = this.cfg.hot_half_life;
    const scored = [...this.hot].map(([k, v]) => [k, (v.s ?? 0) * Math.pow(0.5, (t - (v.t ?? t)) / half)]);
    scored.sort((a, b) => b[1] - a[1]);
    return scored.filter(x => x[1] >= 0.5).slice(0, n).map(x => String(x[0]));
  }

  // ───── 快取（PHP cache_read／cache_write，存在 SQLite）─────
  cacheRead(ns, key) {
    const r = this.sql.exec('SELECT data FROM cache WHERE k = ?', ns + '\u0000' + key).toArray();
    if (!r.length) return null;
    try { const d = JSON.parse(r[0].data); return d && typeof d === 'object' ? d : null; } catch { return null; }
  }
  cacheWrite(ns, key, data) {
    try {
      this.sql.exec('INSERT INTO cache (k, ns, data, at) VALUES (?, ?, ?, ?) ON CONFLICT(k) DO UPDATE SET data = excluded.data, at = excluded.at',
        ns + '\u0000' + key, ns, JSON.stringify(data), now());
    } catch (e) { console.log('cache write failed', ns, String(e)); }
    // 取代 cron/cleanup.php：每寫 200 次清一次超過 1 天的查價快取
    if (++this.cacheWrites % 200 === 0) this.sql.exec("DELETE FROM cache WHERE ns IN ('market', 'history') AND at < ?", now() - 86400);
  }

  // ───── 限流、名額、節奏（PHP rate_allow／upstream_budget／upstream_slots_*／upstream_pace／upstream_backoff）─────
  rateAllow(ip, cli = false) {
    if (cli) return true;
    const t = now(), lim = this.cfg.rate_limit_per_min;
    const d = (this.rl.get(ip) ?? []).filter(x => t - x < 60);
    if (d.length >= lim) { this.rl.set(ip, d); return false; }
    d.push(t); this.rl.set(ip, d);
    if (this.rl.size > 5000) for (const [k, v] of this.rl) if (!v.length || t - v[v.length - 1] >= 60) this.rl.delete(k);
    return true;
  }
  upstreamBudget(pages) {
    const m = Math.floor(now() / 60);
    const used = this.budget.m === m ? this.budget.n : 0;
    if (used + pages > this.cfg.upstream_pages_per_min) { this.budget = { m, n: used }; return false; }
    this.budget = { m, n: used + pages };
    return true;
  }
  async slotsAcquire(want, timeoutSec) {
    if (this.cfg.no_limits) return 0;
    const deadline = Date.now() + timeoutSec * 1000;
    while (true) {
      const got = Math.min(want, this.slotsFree);
      if (got > 0) { this.slotsFree -= got; return got; }
      if (Date.now() > deadline) return 0;
      await sleep(150);
    }
  }
  slotsRelease(n) { this.slotsFree = Math.min(this.cfg.upstream_slots, this.slotsFree + n); }
  async pace(n, maxWaitSec) {
    if (this.cfg.no_limits) return true;
    const t = Date.now();
    const start = Math.max(t, this.paceNext);
    if (start - t > maxWaitSec * 1000) return false;
    this.paceNext = start + this.cfg.upstream_gap * 1000 * n;
    const wait = start - Date.now();
    if (wait > 0) await sleep(wait);
    return true;
  }
  async backoff(sec) {
    if (this.cfg.no_limits) { await sleep(sec * 1000); return; }
    this.paceNext = Math.max(this.paceNext, Date.now() + sec * 1000);
  }
  cooldown() { return Math.max(0, this.cooldownUntil - now()); }
  cooldownSet(sec) { this.cooldownUntil = Math.max(this.cooldownUntil, now() + sec); this.kvSet('cooldown', String(this.cooldownUntil)); }
  ulogAdd(stage, code, err, body) {
    const b = toStr(body).replace(/<[^>]*>/g, '').replace(/\s+/gu, ' ');
    this.ulog.push({ t: now(), s: stage, c: code, e: mbSub(err, 0, 80), b: mbSub(b, 0, 80) });
    this.ulog = this.ulog.slice(-60);
    this.kvSet('upstream-log', JSON.stringify(this.ulog));
  }

  /** 並行 GET（PHP http_multi）。每次被呼叫時有子請求額度（rq.sub），用完的當成連線失敗 */
  async httpMulti(rq, urls, concurrency, timeout, extraHeaders = {}) {
    const cfg = this.cfg;
    const headers = { 'Accept': 'application/json, text/plain, */*', 'Accept-Language': 'zh-TW,zh;q=0.9,en;q=0.6', 'X-Requested-With': 'XMLHttpRequest',
      'User-Agent': cfg.user_agent, 'Referer': cfg.referer, ...extraHeaders };
    const out = {};
    const queue = [...new Set(urls)];
    const one = async url => {
      if (rq.sub <= 0) { out[url] = { code: 0, body: null, err: 'subrequest budget exhausted' }; return; }
      rq.sub--;
      try {
        const r = await fetch(url, { headers, redirect: 'follow', signal: AbortSignal.timeout((timeout ?? cfg.timeout) * 1000) });
        out[url] = { code: r.status, body: await r.text(), err: null };
      } catch (e) { out[url] = { code: 0, body: null, err: String(e?.message || e) }; }
    };
    const workers = Array.from({ length: Math.max(1, Math.min(concurrency ?? cfg.concurrency, queue.length)) }, async () => {
      while (queue.length) await one(queue.shift());
    });
    await Promise.all(workers);
    return out;
  }

  /** 抓一批頁面（PHP fetch_pages，規則與註解見 static/api/_market.php） */
  async fetchPages(rq, urlOf, pages) {
    rq.deadline ??= Date.now() + (rq.deadlineSec ?? this.cfg.fetch_deadline) * 1000;
    const got = {};
    let todo = [...pages];
    const cool = this.cooldown();
    if (cool > 3) return [got, todo];
    if (cool > 0) await sleep(cool * 1000);
    let conc = Math.max(1, this.cfg.concurrency);
    for (let round_ = 0; round_ < 6 && todo.length; round_++) {
      if (!this.upstreamBudget(todo.length)) { this.ulogAdd('budget', 0, 'site page budget exhausted', ''); break; }
      const next = []; let limited = 0, waited = false;
      for (let i = 0; i < todo.length; i += conc) {
        const chunk = todo.slice(i, i + conc);
        const left = (rq.deadline - Date.now()) / 1000;
        if (limited || left < 2 || !(await this.pace(chunk.length, Math.min(8, left - 2)))) { next.push(...chunk); continue; }
        const slots = await this.slotsAcquire(chunk.length, Math.min(8, left - 2));
        if (!slots && !this.cfg.no_limits) { next.push(...chunk); continue; }
        const urls = {};
        for (const p of chunk) urls[p] = urlOf(p);
        let res;
        try { res = await this.httpMulti(rq, Object.values(urls), Math.max(1, Math.min(chunk.length, slots || 1))); }
        finally { this.slotsRelease(slots); }
        let wait = 0;
        for (const p of chunk) {
          const r = res[urls[p]] ?? null;
          const d = r && r.code === 200 ? parseJsonBody(r.body) : null;
          if (d !== null) { got[p] = d; continue; }
          next.push(p);
          const code = toInt(r?.code ?? 0);
          let j = null; try { j = JSON.parse(toStr(r?.body ?? '')); } catch {}
          const after = toInt(j && typeof j === 'object' ? (j.retry_after ?? 0) : 0);
          if ((code === 429 || code === 503) && after > 5) limited = Math.max(limited, after);
          else if (code === 429 || code === 503) wait = Math.max(wait, after || 2);
          this.ulogAdd(`round${round_}`, code, toStr(r?.err ?? ''), toStr(r?.body ?? ''));
        }
        if (wait) { await this.backoff(wait); conc = 1; waited = true; }
      }
      todo = next;
      if (limited) { this.cooldownSet(Math.min(120, limited)); break; }
      if (!todo.length || rq.deadline - Date.now() < 3000) break;
      if (!waited) await sleep(500);
      conc = 1;
    }
    return [got, todo];
  }

  /** 交給 market.js 的介面 */
  ctxFor(rq) {
    return { cfg: this.cfg, dict: rq.dict, fetchPages: (u, p) => this.fetchPages(rq, u, p), learn: pairs => this.dictLearn(pairs) };
  }

  /** 有快取就用快取，沒有就抓（同查詢合併成一次抓取）（PHP cached_get） */
  async cachedGet(rq, ns, key, ttl, fresh, fetchFn, checkRate = true) {
    const cached = this.cacheRead(ns, key);
    const t = now();
    const minAge = fresh ? this.cfg.fresh_min_age : ttl;
    const stale = this.cfg.stale_max_age;
    if (cached && t - toInt(cached.fetchedAt) < minAge) return [{ ...cached, cached: true }, 200];
    if (checkRate && !this.rateAllow(rq.ip)) {
      if (cached && t - toInt(cached.fetchedAt) < stale) return [{ ...cached, cached: true, stale: true }, 200];
      return [null, 429];
    }
    const ik = ns + '\u0000' + key;
    let timedOut = false, res = null;
    const lockDeadline = Date.now() + 12000;   // 同一個查詢有人正在抓：最多等 12 秒
    while (this.inflight.has(ik)) {
      const left = lockDeadline - Date.now();
      if (left <= 0) { timedOut = true; break; }
      await Promise.race([this.inflight.get(ik).catch(() => null), sleep(left)]);
    }
    if (!timedOut) {
      const c = this.cacheRead(ns, key);   // 等待期間別人可能已經抓好了
      if (c && now() - toInt(c.fetchedAt) < minAge) res = { ...c, cached: true };
      else {
        const p = (async () => {
          const d = await fetchFn();
          if (d !== null) this.cacheWrite(ns, key, d);
          return d;
        })();
        this.inflight.set(ik, p);
        try { res = await p; } finally { this.inflight.delete(ik); }
      }
    }
    if (res) return [res, 200];
    if (timedOut) {
      if (cached && t - toInt(cached.fetchedAt) < stale) return [{ ...cached, cached: true, stale: true }, 200];
      rq.retryAfter = 6; return [null, 503];
    }
    if (cached && t - toInt(cached.fetchedAt) < stale) return [{ ...cached, cached: true, stale: true }, 200];
    return [null, this.cooldown() > 0 ? 503 : 502];
  }

  failUpstream(req, rq, code) {
    if (code === 503) return jsonOut(req, { ok: false, error: 'upstream busy', retryAfter: Math.max(3, this.cooldown(), rq.retryAfter ?? 0) }, 503);
    return fail(req, code === 429 ? 'too many requests, please wait a minute' : 'upstream unavailable', code === 429 ? 429 : 502);
  }

  // ───── 入口：Worker 轉進來的 /api/*.php ─────
  async fetch(req) {
    const url = new URL(req.url);
    const G = phpGet(url);
    const rq = { ip: req.headers.get('x-client-ip') || '0.0.0.0', sub: this.cfg.subrequest_budget, deadline: null, dict: this.dict };
    const lang = G.lang === 'ko' ? 'ko' : 'zh';
    const sfx = lang === 'ko' ? '|ko' : '';
    const cfg = this.cfg;
    switch (url.pathname) {
      case '/market': {
        const q = normName(mbSub(toStr(G.q ?? ''), 0, 40));
        let type = toStr(G.type ?? 'all'); if (!['all', 'item', 'pet'].includes(type)) type = 'all';
        const exact = G.exact === '1', fresh = G.fresh === '1';
        const browse = q === '' && type === 'pet';
        if (q === '' && !browse) return fail(req, 'missing q');
        const x = this.ctxFor(rq);
        const [data, code] = browse
          ? await this.cachedGet(rq, 'market', 'm|pet|all' + sfx, cfg.pet_browse_ttl, fresh, () => marketFetch(x, '', 'pet', false, cfg.pet_browse_max_pages, lang))
          : await this.cachedGet(rq, 'market', `m|${type}|${exact ? 1 : 0}|${q}${sfx}`, cfg.market_ttl, fresh, () => marketFetch(x, q, type, exact, null, lang));
        if (!data) return this.failUpstream(req, rq, code);
        if (!browse && lang === 'zh' && (data.items?.length || data.pets?.length)) this.hotRecord(q);
        return jsonOut(req, withAge(data), 200, 15);
      }
      case '/history': {
        const q = normName(mbSub(toStr(G.q ?? ''), 0, 40));
        let type = toStr(G.type ?? 'all'); if (!['all', 'item', 'pet'].includes(type)) type = 'all';
        let range = toStr(G.range ?? '30d'); if (!['7d', '30d', '90d', 'all'].includes(range)) range = '30d';
        const pages = Math.max(1, Math.min(cfg.history_max_pages, toInt(G.pages ?? 2)));
        if (q === '') return fail(req, 'missing q');
        // 同一商品已經有「抓更多頁」的新鮮快取就直接用
        for (let n = cfg.history_max_pages; n > pages; n--) {
          const c = this.cacheRead('history', `h|${type}|${range}|${n}|${q}${sfx}`);
          if (c && now() - toInt(c.fetchedAt) < cfg.history_ttl) return jsonOut(req, withAge({ ...c, cached: true }), 200, 60);
        }
        const x = this.ctxFor(rq);
        const [data, code] = await this.cachedGet(rq, 'history', `h|${type}|${range}|${pages}|${q}${sfx}`, cfg.history_ttl, false,
          () => historyFetch(x, q, type, pages, range, lang));
        if (!data) return this.failUpstream(req, rq, code);
        return jsonOut(req, withAge(data), 200, 60);
      }
      case '/batch-check': {
        // 批次查價：全部都有快取就不扣次數；需要向官方抓取時才算一次（回傳 {ok, rate}）
        const names = JSON.parse(url.searchParams.get('names') || '[]');
        const type = toStr(G.type), fresh = G.fresh === '1';
        let needFetch = false;
        for (const n of names) {
          const c = this.cacheRead('market', `m|${type}|1|${n}${sfx}`);
          if (!c || now() - toInt(c.fetchedAt) >= (fresh ? cfg.fresh_min_age : cfg.market_ttl)) { needFetch = true; break; }
        }
        const ok = !(needFetch && !this.rateAllow(rq.ip));
        // 整批共用批次開始時的中韓對照（PHP 一批是一個請求，中途學到的要下一個請求才用得到）
        const snap = crypto.randomUUID();
        const t = Date.now();
        for (const [k, v] of this.snaps) if (t - v.at > 300000) this.snaps.delete(k);
        this.snaps.set(snap, { dict: this.dict, at: t });
        return Response.json({ ok, cooldown: this.cooldown(), snap });
      }
      case '/batch-one': {
        const n = toStr(G.n), type = toStr(G.type), fresh = G.fresh === '1';
        rq.deadline = Number(G.deadline) || null;
        rq.dict = this.snaps.get(toStr(G.snap))?.dict ?? this.dict;
        const x = this.ctxFor(rq);
        const [d] = await this.cachedGet(rq, 'market', `m|${type}|1|${n}${sfx}`, cfg.market_ttl, fresh,
          () => marketFetch(x, n, type, true, cfg.batch_max_pages, lang), false);
        if (!d) return new Response(null, { status: 204, headers: { 'x-cooldown': String(this.cooldown()) } });
        return new Response(JSON.stringify(withAge(d)), { headers: { 'content-type': 'application/json', 'x-cooldown': String(this.cooldown()) } });
      }
      case '/hot': {
        let items = this.hotTop(12);
        if (lang === 'ko') items = items.map(n => ({ n, kn: dictKo(this.dict, n) }));
        return jsonOut(req, { ok: true, items }, 200, 300);
      }
      case '/dict': {
        return jsonOut(req, { ok: true, zh: Object.fromEntries(this.dict.zh) }, 200, 3600);
      }
      case '/status': {
        const t = now();
        const recent = this.ulog.filter(x => x && t - toInt(x.t) < 3600);
        const by = {};
        for (const x of recent) { const k = (x.s ?? '?') + ' ' + (x.c ?? 0); by[k] = (by[k] ?? 0) + 1; }
        return jsonOut(req, { ok: true, now: t, failsLastHour: recent.length, byStageCode: Object.keys(by).length ? by : [],
          last: recent.slice(-10).map(x => ({ ago: t - toInt(x.t), s: x.s ?? '', c: x.c ?? 0 })) }, 200, 0);
      }
    }
    return new Response('not found', { status: 404 });
  }
}

/** 解析官方 JSON，失敗回 null（PHP parse_json_body） */
function parseJsonBody(body) {
  if (body === null || body === undefined) return null;
  const t = String(body).replace(/^[﻿ \t\r\n]+/, '');
  if (t === '' || (t[0] !== '{' && t[0] !== '[')) return null;
  try { const d = JSON.parse(t); return d && typeof d === 'object' ? d : null; } catch { return null; }
}
