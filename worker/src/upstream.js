// 「官方連線」Durable Object：全站唯一一個。取代 PHP 版的檔案鎖與快取檔：
// 全站 2 條連線名額、0.6 秒節奏、限流冷卻、每分鐘頁數預算、每 IP 限流、同查詢合併、快取（SQLite）、中韓對照、熱門搜尋、失敗紀錄。
// 抓取與解析都在這裡做（DO 每次請求 CPU 上限 30 秒；一般 Worker 只有 10 毫秒）。
import { DurableObject } from 'cloudflare:workers';
import { cfgFrom } from './config.js';
import { normName, stripBr, jsonOut, fail, phpGet } from './lib.js';
import { mbLen, mbSub, toInt, toStr, now, sleep, round } from './php.js';
import { marketFetch, historyFetch, historyUrl, parseLog, withAge, dictZh, dictKo, dictPairOk, dictRevOk } from './market.js';
import { twDay, dailySummary } from './records.js';
import { Alerts } from './alerts.js';
import { phpTrim, isNumeric } from './php.js';
import EQUIPMENT from '../../static/data/equipment.json';
import CRAFTING from '../../static/data/crafting.json';
import PETS_SEED from '../../static/data/pets.json';   // 跟網站一起部署的圖鑑（PHP 版的 data/pets.json），第一次啟動時當作現有資料

const isGif = b => b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38;
const isPng = b => b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4E && b[3] === 0x47;
const isImgResp = (r, max) => !!(r && r.code === 200 && r.bodyBytes && r.bodyBytes.length > 40 && r.bodyBytes.length < max && (isGif(r.bodyBytes) || isPng(r.bodyBytes)));
const phpTrimStr = v => phpTrim(v == null ? '' : String(v));
const isNumericV = v => isNumeric(v);

const SCHEMA = `
CREATE TABLE IF NOT EXISTS cache (k TEXT PRIMARY KEY, ns TEXT NOT NULL, data TEXT NOT NULL, at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS cache_ns_at ON cache(ns, at);
CREATE TABLE IF NOT EXISTS dict (kind TEXT NOT NULL, k TEXT NOT NULL, v TEXT NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY (kind, k));
CREATE TABLE IF NOT EXISTS hot (q TEXT PRIMARY KEY, s REAL NOT NULL, t INTEGER NOT NULL, seq INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS records (id INTEGER PRIMARY KEY, t INTEGER NOT NULL, n TEXT NOT NULL, q INTEGER NOT NULL, p INTEGER NOT NULL, c INTEGER NOT NULL, day TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS records_day ON records(day, id);
`;

export class Upstream extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.cfg = cfgFrom(env);
    // 包一層 sql：每次執行都記下寫了幾列、讀了幾列（免費版每天的上限是算列數）
    const raw = ctx.storage.sql, meter = this.meter = { day: '', w: 0, r: 0, savedW: 0 };
    const roll = () => { const d = new Date().toISOString().slice(0, 10); if (meter.day !== d) { meter.day = d; meter.w = 0; meter.r = 0; meter.savedW = 0; } };
    this.sql = {
      exec(q, ...a) {
        roll();
        const c = raw.exec(q, ...a);
        meter.w += c.rowsWritten; meter.r += c.rowsRead;
        return {
          get rowsWritten() { return c.rowsWritten; },
          toArray() { const b = c.rowsRead, out = c.toArray(); meter.r += c.rowsRead - b; return out; },
        };
      },
    };
    this.slotsFree = Math.max(1, this.cfg.upstream_slots);
    this.paceNext = 0;           // 全站下一個請求最早的時間（毫秒）
    this.tok = this.cfg.upstream_burst; this.tokAt = Date.now();   // 官方給每個 IP 的額度桶（12/15 量到約每 4 秒補 1 次、最多存 8～9 次），自己先照著排隊
    this.userFly = 0;            // 正在向官方抓資料的使用者查詢數：排程看到有人在查就讓路
    this.broad = new Map();      // 官方說「範圍太大」的關鍵字 → 時間（1 小時內不再問官方）
    this.cooldownUntil = 0;      // 官方要求長時間等待時的冷卻（秒）
    this.budget = { m: 0, n: 0 };
    this.rl = new Map();         // IP → 最近一分鐘觸發抓取的時間
    this.inflight = new Map();   // 快取鍵 → 進行中的抓取
    this.cacheWrites = 0;
    this.snaps = new Map();      // 批次查價的中韓對照快照
    this.dictOwned = false;
    this.alerts = new Alerts(this);
    ctx.blockConcurrencyWhile(async () => {
      // 免費版每天寫入列數用完時寫入會失敗：建表失敗不擋讀取（表早就建好了）
      for (const s of SCHEMA.split(';').map(x => x.trim()).filter(Boolean)) { try { this.sql.exec(s); } catch (e) { console.log('schema', String(e)); } }
      this.loadDict();
      this.loadHot();
      // 這個 DO 今天已經寫了幾列（上次存的；DO 被系統收掉再叫醒時接著算）
      try { const m = JSON.parse(this.kvGet('meter') || '{}'); const d = new Date().toISOString().slice(0, 10);
        if (m.day === d) { this.meter.day = d; this.meter.w = Math.max(this.meter.w, toInt(m.w)); this.meter.r = Math.max(this.meter.r, toInt(m.r)); } } catch {}
      const lg = this.kvGet('upstream-log');
      this.ulog = lg ? JSON.parse(lg) : [];
      const cd = this.kvGet('cooldown');
      this.cooldownUntil = cd ? Number(cd) : 0;
    });
  }

  kvGet(k) { const r = this.sql.exec('SELECT v FROM kv WHERE k = ?', k).toArray(); return r.length ? r[0].v : null; }
  /** 寫入失敗（例如免費版每天寫入列數用完）只記 log、不讓整個請求失敗：查價照樣能用，只是這次沒存起來 */
  /** 今天寫入用到哪一級：0 正常、1 省著用（停次要寫入）、2 只留必要的 */
  writeLevel() { const w = this.meter.w; return w >= this.cfg.write_hard ? 2 : w >= this.cfg.write_soft ? 1 : 0; }
  /** 把今天的讀寫列數存起來：每個請求結束時，多寫了 20 列以上就存（存一次算 1 列）。DO 閒置會被收掉，沒存的會少算，所以不能隔太久 */
  meterSave(force = false) {
    if (!force && this.meter.w - this.meter.savedW < 20) return;
    this.meter.savedW = this.meter.w;
    this.kvSet('meter', JSON.stringify({ day: this.meter.day, w: this.meter.w, r: this.meter.r }));
  }
  kvSet(k, v) {
    try { this.sql.exec('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v', k, v); return true; }
    catch (e) { console.log('kv write failed', k, String(e)); return false; }
  }

  // ───── 中韓對照（PHP cache/dict/ko.json）─────
  // 存成 kv 'dict' 一列 JSON（[[k, v], …] 保留學到的順序）：Durable Object 每次醒來只讀 1 列（免費版每天讀 500 萬列），學到新的也只寫 1 列。
  // 舊的 dict 表（S2～S4 試搬前）只在沒有 kv 'dict' 時讀一次。
  loadDict() {
    const d = { ids: new Map(), ko: new Map(), zh: new Map() };
    const blob = this.kvGet('dict');
    let ok = false;
    if (blob) { try { const j = JSON.parse(blob); for (const k of ['ids', 'ko', 'zh']) for (const [a, v] of (j[k] ?? [])) d[k].set(String(a), String(v)); ok = true; } catch {} }
    if (!ok) for (const r of this.sql.exec('SELECT kind, k, v FROM dict ORDER BY seq').toArray()) d[r.kind]?.set(r.k, r.v);
    // 舊資料裡學錯的對照讀進來時就略過（同 PHP dict_get）
    for (const [zh, ko] of [...d.zh]) if (!dictPairOk(zh, ko)) d.zh.delete(zh);
    for (const [ko, zh] of [...d.ko]) if (!dictRevOk(zh, ko)) d.ko.delete(ko);
    this.dict = d;
    if (!ok && (d.ids.size || d.ko.size || d.zh.size)) this.dictSave();   // 舊表轉成一列，之後醒來只讀這一列
  }
  dictSave() { if (this.writeLevel() >= 1) return; this.kvSet('dict', JSON.stringify({ ids: [...this.dict.ids], ko: [...this.dict.ko], zh: [...this.dict.zh] })); }
  dictPut(kind, k, v) {
    // 寫入時才複製（copy-on-write）：已經開始的請求手上還是舊的那份，和 PHP 每個請求只讀一次 ko.json 的行為一樣
    if (!this.dictOwned) { this.dict = { ids: new Map(this.dict.ids), ko: new Map(this.dict.ko), zh: new Map(this.dict.zh) }; this.dictOwned = true; }
    const m = this.dict[kind];
    m.set(k, v);   // 已有的鍵改值時位置不變（同 PHP 陣列）
  }
  /** @param pairs [[id|null, zh, ko], …]（PHP dict_learn） */
  async dictLearn(pairs) {
    pairs = pairs.filter(p => p[1] !== '' && p[2] !== '' && p[1] !== p[2]);
    if (!pairs.length) return;
    let changed = false;
    for (let [id, zh, ko] of pairs) {
      zh = stripBr(zh); ko = stripBr(ko);
      if (zh === '' || ko === '' || !dictRevOk(zh, ko)) continue;
      const d = this.dict;
      if (id && d.ids.get(String(id)) !== zh) { this.dictPut('ids', String(id), zh); changed = true; }
      if (this.dict.ko.get(ko) !== zh) { this.dictPut('ko', ko, zh); changed = true; }
      if (dictPairOk(zh, ko) && this.dict.zh.get(zh) !== ko) { this.dictPut('zh', zh, ko); changed = true; }
    }
    if (!changed) return;
    this.dictOwned = false;   // 這次的修改完成，之後再改要另外複製
    for (const kind of ['ids', 'ko', 'zh']) {
      const m = this.dict[kind];
      if (m.size <= 8000) continue;
      for (const k of [...m.keys()].slice(0, m.size - 6000)) m.delete(k);
    }
    this.dictSave();
  }

  // ───── 熱門搜尋（PHP hot_record／hot_top）─────
  // 熱門搜尋也存成 kv 'hot' 一列 JSON（醒來只讀 1 列）；舊的 hot 表只在沒有 kv 'hot' 時讀一次
  loadHot() {
    this.hot = new Map();
    const blob = this.kvGet('hot');
    if (blob) { try { for (const [q, v] of JSON.parse(blob)) this.hot.set(q, { s: Number(v.s) || 0, t: toInt(v.t) }); return; } catch {} }
    for (const r of this.sql.exec('SELECT q, s, t FROM hot ORDER BY seq').toArray()) this.hot.set(r.q, { s: r.s, t: r.t });
    if (this.hot.size) this.hotSave();
  }
  // 每次都存、不要節流：Durable Object 閒置就會被收掉，記憶體裡沒存的次數會丟（12/15 比對抓到）
  hotSave() { if (this.writeLevel() >= 1) return; this.kvSet('hot', JSON.stringify([...this.hot])); }
  hotRecord(q) {
    q = normName(q);
    if (mbLen(q) < 2 || mbLen(q) > this.cfg.hot_max_len) return;
    const half = this.cfg.hot_half_life, t = now();
    const cur = this.hot.get(q) ?? { s: 0, t };
    const s = cur.s * Math.pow(0.5, (t - cur.t) / half) + 1;
    this.hot.set(q, { s: round(s, 4), t });
    if (this.hot.size > 300) {
      const score = v => v.s * Math.pow(0.5, (t - v.t) / half);
      this.hot = new Map([...this.hot].sort((a, b) => score(b[1]) - score(a[1])).slice(0, 200));
    }
    this.hotSave();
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
    if (this.writeLevel() >= 1) return;   // 省寫入：不存快取（下一位查同樣東西會再向官方抓一次）
    try {
      this.sql.exec('INSERT INTO cache (k, ns, data, at) VALUES (?, ?, ?, ?) ON CONFLICT(k) DO UPDATE SET data = excluded.data, at = excluded.at',
        ns + '\u0000' + key, ns, JSON.stringify(data), now());
    } catch (e) { console.log('cache write failed', ns, String(e)); }
    // 取代 cron/cleanup.php：每寫 200 次清一次超過 1 天的查價快取
    if (++this.cacheWrites % 200 === 0) { try { this.sql.exec("DELETE FROM cache WHERE ns IN ('market', 'history') AND at < ?", now() - 86400); } catch {} }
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
  /** 額度桶現在剩幾次 */
  tokens() {
    const t = Date.now();
    this.tok = Math.min(this.cfg.upstream_burst, this.tok + (t - this.tokAt) / 1000 / this.cfg.upstream_refill);
    this.tokAt = t;
    return this.tok;
  }
  /**
   * 排隊等額度。keep：要留幾次給更急的人（使用者查詢的第 1 頁 0、後面的頁 1、排程 4），
   * 所以排程不會把額度用光，大查詢也不會卡住別人的小查詢。等太久回 false。
   */
  async pace(n, maxWaitSec, keep = 0, bg = false) {
    if (this.cfg.no_limits) return true;
    const t0 = Date.now(), end = t0 + maxWaitSec * 1000;
    while (true) {
      const t = Date.now(), lack = n + keep - this.tokens();
      const at = bg && this.userFly > 0 && t - t0 < 8000 ? t + 250 : Math.max(t, this.paceNext, lack > 0 ? t + lack * this.cfg.upstream_refill * 1000 : 0);
      if (at <= t) { this.tok -= n; this.paceNext = t + this.cfg.upstream_gap * 1000 * n; return true; }
      if (t >= end || (!bg && at > end)) return false;
      await sleep(Math.min(at - t, 400));
    }
  }
  async backoff(sec, limited = true) {
    if (this.cfg.no_limits) { await sleep(sec * 1000); return; }
    this.paceNext = Math.max(this.paceNext, Date.now() + sec * 1000);
    // 429：桶空了，官方說幾秒後會有 1 次，就剛好等到那時（Cloudflare 的對外 IP 是共用的，多等額度會被別人用掉）。503 是官方整體忙，不影響額度
    if (limited) { this.tokens(); this.tok = 1 - sec / this.cfg.upstream_refill; }
  }
  cooldown() { return Math.max(0, this.cooldownUntil - now()); }
  cooldownSet(sec) { this.cooldownUntil = Math.max(this.cooldownUntil, now() + sec); this.kvSet('cooldown', String(this.cooldownUntil)); }
  ulogAdd(stage, code, err, body) {
    const b = toStr(body).replace(/<[^>]*>/g, '').replace(/\s+/gu, ' ');
    this.ulog.push({ t: now(), s: stage, c: code, e: mbSub(err, 0, 80), b: mbSub(b, 0, 80) });
    this.ulog = this.ulog.slice(-60);
    if (this.writeLevel() === 0) this.kvSet('upstream-log', JSON.stringify(this.ulog));   // 省寫入時只留在記憶體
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
      const t0 = Date.now(), off = url.startsWith(cfg.upstream_market.split('/').slice(0, 3).join('/'));
      const gap = this.lastUp ? t0 - this.lastUp : -1;
      if (off) { this.lastUp = t0; this.upFly = (this.upFly || 0) + 1; }
      const fly = this.upFly;
      try {
        const r = await fetch(url, { headers, redirect: 'follow', signal: AbortSignal.timeout((timeout ?? cfg.timeout) * 1000) });
        const bytes = new Uint8Array(await r.arrayBuffer());
        out[url] = { code: r.status, body: new TextDecoder().decode(bytes), bodyBytes: bytes, err: null };
        // 診斷用：只記來源（哪支 API）、距離上一個請求幾毫秒、狀態、官方的理由；不記查了什麼
        if (off) console.log('UP ' + JSON.stringify({ v: 6, tok: Math.round(this.tok * 10) / 10, t: t0, k: rq.kind, gap, fly, c: r.status, ms: Date.now() - t0, ...(r.status === 200 ? {} : { sv: r.headers.get('server'), ra: r.headers.get('retry-after'), b: out[url].body.replace(/\s+/g, ' ').slice(0, 110) }) }));
      } catch (e) { out[url] = { code: 0, body: null, err: String(e?.message || e) }; if (off) console.log('UP ' + JSON.stringify({ t: t0, k: rq.kind, gap, fly, c: 0, ms: Date.now() - t0, b: String(e?.message || e).slice(0, 80) })); }
      finally { if (off) this.upFly--; }
    };
    const workers = Array.from({ length: Math.max(1, Math.min(concurrency ?? cfg.concurrency, queue.length)) }, async () => {
      while (queue.length) await one(queue.shift());
    });
    await Promise.all(workers);
    return out;
  }

  /** 抓一批頁面（PHP fetch_pages，規則與註解見 static/api/_market.php） */
  async fetchPages(rq, urlOf, pages) {
    if (rq.bg) return this.fetchPagesRun(rq, urlOf, pages);
    this.userFly++;
    try { return await this.fetchPagesRun(rq, urlOf, pages); } finally { this.userFly--; }
  }
  async fetchPagesRun(rq, urlOf, pages) {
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
      for (let i = 0; i < todo.length;) {
        const chunk = todo.slice(i, i + (this.cfg.no_limits || this.tokens() >= 4 ? conc : 1));   // 額度不多時一次只送一個
        i += chunk.length;
        const left = (rq.deadline - Date.now()) / 1000;
        if (limited || left < 2 || !(await this.pace(chunk.length, left - 2, rq.bg ? Math.max(0, 4 - Math.floor((Date.now() - rq.t0) / 30000)) : chunk[0] > 1 ? 1 : 0, rq.bg))) { next.push(...chunk); continue; }
        const slots = await this.slotsAcquire(chunk.length, Math.min(8, left - 2));
        if (!slots && !this.cfg.no_limits) { next.push(...chunk); continue; }
        const urls = {};
        for (const p of chunk) urls[p] = urlOf(p);
        let res;
        try { res = await this.httpMulti(rq, Object.values(urls), Math.max(1, Math.min(chunk.length, slots || 1))); }
        finally { this.slotsRelease(slots); }
        let wait = 0, slow = false;
        for (const p of chunk) {
          const r = res[urls[p]] ?? null;
          const d = r && r.code === 200 ? parseJsonBody(r.body) : null;
          if (d !== null) { got[p] = d; continue; }
          next.push(p);
          const code = toInt(r?.code ?? 0);
          let j = null; try { j = JSON.parse(toStr(r?.body ?? '')); } catch {}
          // 官方看過關鍵字後拒絕（例如 search_too_broad）：重試也一樣，直接停
          if (code === 400 && j && typeof j.error === 'string') { rq.refused = j.error; this.ulogAdd(`round${round_}`, code, j.error, ''); return [got, todo]; }
          const after = toInt(j && typeof j === 'object' ? (j.retry_after ?? 0) : 0);
          if ((code === 429 || code === 503) && after > 5) limited = Math.max(limited, after);
          else if (code === 429 || code === 503) { wait = Math.max(wait, after || 2); slow ||= code === 429; }
          this.ulogAdd(`round${round_}`, code, toStr(r?.err ?? ''), toStr(r?.body ?? ''));
        }
        if (wait) { await this.backoff(wait, slow); conc = 1; waited = true; }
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
    return { cfg: this.cfg, dict: rq.dict, fetchPages: (u, p) => this.fetchPages(rq, u, p), learn: pairs => this.dictLearn(pairs),
      refused: () => rq.refused ?? null, clearRefused: () => { rq.refused = null; },
      isBroad: k => now() - (this.broad.get(k) ?? 0) < 3600, setBroad: k => { if (this.broad.size > 500) this.broad.clear(); this.broad.set(k, now()); },
      refuse: e => { rq.refused = e; } };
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
        const done = p.finally(() => this.inflight.delete(ik));
        // 有 30 分鐘內的舊結果、官方又慢：等 4 秒就先回舊的（畫面會標示幾分鐘前），新的在背景抓完存快取
        if (cached && !fresh && checkRate && t - toInt(cached.fetchedAt) < 1800) {
          const slow = Symbol();
          const r = await Promise.race([done, sleep(4000).then(() => slow)]);
          if (r === slow) { this.ctx.waitUntil(done.catch(() => null)); return [{ ...cached, cached: true, stale: true }, 200]; }
          res = r;
        } else res = await done;
      }
    }
    if (res) return [res, 200];
    if (timedOut) {
      if (cached && t - toInt(cached.fetchedAt) < stale) return [{ ...cached, cached: true, stale: true }, 200];
      rq.retryAfter = 6; return [null, 503];
    }
    if (cached && t - toInt(cached.fetchedAt) < stale) return [{ ...cached, cached: true, stale: true }, 200];
    if (rq.refused) return [null, 400];
    return [null, this.cooldown() > 0 ? 503 : 502];
  }

  failUpstream(req, rq, code) {
    if (code === 400) return jsonOut(req, { ok: false, error: rq.refused }, 400);
    if (code === 503) return jsonOut(req, { ok: false, error: 'upstream busy', retryAfter: Math.max(3, this.cooldown(), rq.retryAfter ?? 0) }, 503);
    return fail(req, code === 429 ? 'too many requests, please wait a minute' : 'upstream unavailable', code === 429 ? 429 : 502);
  }

  // ───── 全市場成交收集（PHP records_ingest）─────
  /** 某一天的成交。今天以前的那幾天不會再變，整天存成一列（cache 'rday'），每日動態每 10 分鐘重算時只讀 1 列，不用讀幾千列 */
  recordsDay(day) {
    const past = day < twDay(now());
    if (past) {
      const c = this.cacheRead('rday', day);
      if (c && Array.isArray(c.rows)) return c.rows.map(([id, t, n, q, p, cc]) => ({ id, t, n, q, p, c: cc }));
    }
    const rows = this.sql.exec('SELECT id, t, n, q, p, c FROM records WHERE day = ? ORDER BY id', day).toArray();
    if (past) this.cacheWrite('rday', day, { rows: rows.map(r => [r.id, r.t, r.n, r.q, r.p, r.c]) });
    return rows;
  }
  recordsDayDrop(day) { try { this.sql.exec('DELETE FROM cache WHERE k = ?', 'rday\u0000' + day); } catch {} }
  async recordsIngest(rq, maxPages, skipIfBusy = false) {
    // 同一時間只跑一份（PHP 用檔案鎖）；訪客觸發的補抓遇到正在跑就算了
    if (this.ingesting) { if (skipIfBusy) return { added: 0, pages: 0, lastId: 0 }; try { await this.ingesting; } catch {} }
    if (this.writeLevel() >= 2) return { added: 0, pages: 0, lastId: 0, paused: true };   // 今天快寫滿了：明天 08:00 再收（官方最多往回 20 頁）
    const run = (async () => {
      const state = JSON.parse(this.kvGet('records-state') || '{"lastId":0,"at":0}');
      if (skipIfBusy && now() - toInt(state.at) <= 600) return { added: 0, pages: 0, lastId: toInt(state.lastId) };
      const lastId = toInt(state.lastId);
      const fresh = new Map(); let pages = 0, maxSeen = lastId, done = false;
      for (let page = 1; page <= maxPages && !done; page++) {
        const [got] = await this.fetchPages(rq, p => historyUrl(this.cfg, 'all', p, '', '30d'), [page]);
        pages++;
        const logs = got[page]?.logs;
        if (!Array.isArray(logs) || !logs.length) break;
        for (const l of logs) {
          let row;
          if (!l || typeof l !== 'object' || !(row = parseLog(l)) || row.id === null) continue;
          if (row.id <= lastId) { done = true; continue; }
          fresh.set(row.id, row); maxSeen = Math.max(maxSeen, row.id);
        }
        if (lastId === 0 && page >= 3) done = true;   // 第一次只回補最近幾頁
        if (!done) await sleep(250);
      }
      if (fresh.size) {
        // 順便學中韓名稱對照：第 1 頁再用韓文抓一次，依紀錄 id 配對
        const [ko] = await this.fetchPages(rq, p => historyUrl(this.cfg, 'all', p, '', '30d', 'ko'), [1]);
        const pairs = [];
        for (const l of (ko[1]?.logs ?? [])) { let r; if (l && typeof l === 'object' && (r = parseLog(l)) && r.id !== null && fresh.has(r.id)) pairs.push([null, fresh.get(r.id).n, r.n]); }
        if (pairs.length) await this.dictLearn(pairs);
        const today = twDay(now()), late = new Set();
        for (const id of [...fresh.keys()].sort((a, b) => a - b)) {
          const r = fresh.get(id), day = twDay(r.t);
          this.sql.exec('INSERT OR IGNORE INTO records (id, t, n, q, p, c, day) VALUES (?, ?, ?, ?, ?, ?, ?)', r.id, r.t, r.n, r.q, r.p, r.c, day);
          if (day < today) late.add(day);
        }
        for (const day of late) this.recordsDayDrop(day);   // 半夜剛過時收到前一天的成交：那天整天的快取作廢
      }
      this.kvSet('records-state', JSON.stringify({ lastId: maxSeen, at: now() }));
      this.sql.exec('DELETE FROM records WHERE day < ?', twDay(now() - 120 * 86400));   // 只保留 120 天
      return { added: fresh.size, pages, lastId: maxSeen };
    })();
    this.ingesting = run;
    try { return await run; } finally { if (this.ingesting === run) this.ingesting = null; }
  }

  // ───── 主動學韓文名（PHP learn_ko）─────
  learnNames() {
    const names = [];
    for (const e of (EQUIPMENT.items ?? [])) if (e?.[0]) names.push(String(e[0]));
    for (const list of Object.values(CRAFTING.cats ?? {})) for (const it of (Array.isArray(list) ? list : Object.values(list ?? {}))) {
      if (it?.n) names.push(String(it.n));
      for (const m of (it?.m ?? [])) if (m?.[0]) names.push(String(m[0]).replace(/^[一二三四五六七八九十]+級/u, ''));
    }
    for (const p of this.petsList()) if (p?.name) names.push(String(p.name));
    return [...new Set(names.filter(Boolean))];
  }
  async learnKo(rq, max = 4) {
    const state = JSON.parse(this.kvGet('learn-state') || '{"tried":{}}');
    const t = now(); const todo = [];
    for (const n of this.learnNames()) {
      if (this.dict.zh.has(n)) continue;
      if (t - toInt(state.tried[n] ?? 0) < 7 * 86400) continue;
      todo.push(n);
      if (todo.length >= max) break;
    }
    for (const n of todo) {
      state.tried[n] = t;
      try { await historyFetch(this.ctxFor({ ...rq, dict: this.dict }), n, 'all', 1, '30d', 'ko'); } catch {}
      await sleep(300);
    }
    const got = todo.filter(n => this.dict.zh.has(n)).length;
    const keys = Object.keys(state.tried);
    if (keys.length > 5000) state.tried = Object.fromEntries(keys.slice(-5000).map(k => [k, state.tried[k]]));
    this.kvSet('learn-state', JSON.stringify(state));
    const missing = this.learnNames().filter(n => !this.dict.zh.has(n)).length;
    return `韓文名：查 ${todo.length} 個，學到 ${got} 個，名錄還缺 ${missing} 個`;
  }

  // ───── 寵物圖鑑（PHP _pets.php）─────
  /** 第一次啟動：把跟網站一起部署的圖鑑當成現有資料（PHP 版 data/pets.json 的修改時間就是部署時間） */
  petsSeed() {
    if (this.petsSeeded) return;
    this.petsSeeded = true;
    if (this.kvGet('pets') === null && Array.isArray(PETS_SEED) && PETS_SEED.length) { this.kvSet('pets', JSON.stringify(PETS_SEED)); this.kvSet('pets-mtime', String(now())); }
  }
  petsList() {
    this.petsSeed();
    if (this.petsCache === undefined) { const s = this.kvGet('pets'); try { this.petsCache = s ? JSON.parse(s) : []; } catch { this.petsCache = []; } }
    return this.petsCache;
  }
  petsState() { try { return JSON.parse(this.kvGet('pets-state') || '{}'); } catch { return {}; } }
  async petsSync(rq, timeout = 30) {
    const done = (ok, msg, count = 0, changed = false) => {
      this.kvSet('pets-state', JSON.stringify({ ...this.petsState(), at: now(), ok, count, msg, mtime: toInt(this.kvGet('pets-mtime')) }));
      return { ok, msg, count, changed };
    };
    const src = this.cfg.upstream_pets;
    const r = (await this.httpMulti(rq, [src], 1, timeout))[src];
    let list = null;
    if (r && r.code === 200) { try { list = JSON.parse(String(r.body).replace(/^﻿/, '')); } catch {} }
    if (!Array.isArray(list)) return done(false, `下載失敗（HTTP ${r?.code ?? 0}），保留現有資料`);
    const clean = list.filter(p => p && typeof p === 'object' && !Array.isArray(p) && phpTrimStr(p.name) !== ''
      && ['hp', 'power', 'defense', 'speed', 'magic'].every(k => isNumericV(p[k])));
    this.petsSeed();
    const oldText = this.kvGet('pets');
    const oldCount = oldText ? this.petsList().length : 0;
    if (clean.length < 100 || clean.length < oldCount * 0.8) return done(false, `資料筆數異常（${clean.length} / 原本 ${oldCount}），不覆寫`, clean.length);
    const json = JSON.stringify(clean);
    if (oldText !== null && json === oldText) {
      this.kvSet('pets-mtime', String(now()));      // 記住「確認過是最新的」時間
      return done(true, `圖鑑無變動（${clean.length} 筆）`, clean.length);
    }
    if (oldText !== null) this.kvSet('pets-prev', oldText);
    this.kvSet('pets', json); this.kvSet('pets-mtime', String(now())); this.petsCache = clean; this.petIds = null;
    return done(true, `已更新圖鑑：${clean.length} 筆（原本 ${oldCount} 筆）`, clean.length, true);
  }
  async petsSyncIfStale(rq, maxAge = 86400, retry = 21600, timeout = 8) {
    const mtime = toInt(this.kvGet('pets-mtime'));
    if (mtime && now() - mtime < maxAge) return null;
    if (now() - toInt(this.petsState().at) < retry) return null;
    if (this.petsSyncing) return null;
    this.petsSyncing = true;
    try { return await this.petsSync(rq, timeout); } finally { this.petsSyncing = false; }
  }
  petImageIds() {
    if (!this.petIds) {
      const ids = new Set();
      for (const p of this.petsList()) {
        ids.add(String(p.imageId ?? '').replace(/\D/g, ''));
        for (const s of (p.skins ?? [])) ids.add(String(s?.imageId ?? '').replace(/\D/g, ''));
      }
      ids.delete(''); this.petIds = ids;
    }
    return this.petIds;
  }

  // ───── 圖片延遲快取（PHP petimg.php、itemimg.php）：圖片由 Worker 存在 Cloudflare 邊緣快取 ─────
  async petImg(rq, id) {
    const remote = this.cfg.upstream_pet_img.replace('%s', id);
    const redirect = () => new Response(null, { status: 302, headers: { Location: remote } });
    if (!this.petImageIds().has(id) || !this.rateAllow(rq.ip)) return redirect();   // 只允許圖鑑裡有的編號，避免被當成開放代理
    const r = (await this.httpMulti(rq, [remote], 1, 10, { Accept: 'image/*' }))[remote];
    const b = r?.bodyBytes;
    const ok = r && r.code === 200 && b && b.length > 40 && b.length < 2_000_000 && (isGif(b) || isPng(b) || (b[0] === 0xFF && b[1] === 0xD8));
    if (!ok) return redirect();
    return new Response(b, { headers: { 'Content-Type': 'image/gif', 'Cache-Control': 'public, max-age=2592000' } });
  }
  async itemImg(rq, id) {
    const sources = [`https://member.starcg.net/metamo/item/${id}.gif`, `https://member.starcg.net/metamo/png/${id}.png`];
    const t = now();
    this.img404 ??= new Map();
    if (t - (this.img404.get(id) ?? 0) < 86400) return new Response(null, { status: 404, headers: { 'Cache-Control': 'public, max-age=3600' } });
    // 每個 IP 每分鐘最多讓伺服器向官方取 60 張新圖
    this.imgRl ??= new Map();
    const d = (this.imgRl.get(rq.ip) ?? []).filter(x => t - x < 60);
    if (d.length >= this.cfg.item_img_per_ip) { this.imgRl.set(rq.ip, d); return new Response(null, { status: 429, headers: { 'Retry-After': '30' } }); }
    d.push(t); this.imgRl.set(rq.ip, d);
    if (this.imgRl.size > 5000) for (const [k, v] of this.imgRl) if (!v.length || t - v[v.length - 1] >= 60) this.imgRl.delete(k);
    // 全站每分鐘取圖上限；超過就讓瀏覽器直接向官方取
    const m = Math.floor(t / 60);
    this.imgBudget ??= { m: 0, n: 0 };
    const used = this.imgBudget.m === m ? this.imgBudget.n : 0;
    if (used >= this.cfg.item_img_per_min) return new Response(null, { status: 302, headers: { Location: sources[0] } });
    this.imgBudget = { m, n: used + 1 };
    // 和查價共用全站 2 條連線名額
    const slots = await this.slotsAcquire(1, 4);
    if (!slots && !this.cfg.no_limits) return new Response(null, { status: 302, headers: { Location: sources[0] } });
    let r = null;
    try {
      for (const u of sources) {
        r = (await this.httpMulti(rq, [u], 1, 10, { Accept: 'image/*' }))[u];
        if (isImgResp(r, 500_000)) break;
      }
    } finally { this.slotsRelease(slots); }
    if (!isImgResp(r, 500_000)) {
      const missing = r?.code === 404;
      if (missing) this.img404.set(id, t);
      return new Response(null, { status: missing ? 404 : 502, headers: { 'Cache-Control': missing ? 'public, max-age=3600' : 'no-store' } });
    }
    return new Response(r.bodyBytes, { headers: { 'Content-Type': isGif(r.bodyBytes) ? 'image/gif' : 'image/png', 'Cache-Control': 'public, max-age=2592000' } });
  }

  // ───── 一次性搬資料（SiteGround 的 cache/ → 這裡）：只有 Worker 驗過 IMPORT_KEY 才會轉進來 ─────
  async importData(req) {
    let b;
    try { b = await req.json(); } catch { return Response.json({ ok: false, error: 'bad json' }, { status: 400 }); }
    const kind = b?.kind, d = b?.data;
    const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
    // 搬資料也算在每天的寫入額度裡：寫到 write_import 就停，剩下的明天再搬（成交是 INSERT OR IGNORE，重搬不會重複）
    if (kind !== 'status' && this.meter.w >= this.cfg.write_import) {
      return Response.json({ ok: false, error: 'budget', written: this.meter.w, limit: this.cfg.write_import, resetsAt: '00:00 UTC' }, { status: 429 });
    }
    switch (kind) {
      case 'dict': {
        // SiteGround 學了好幾個月的為主，Worker 自己學到、SiteGround 沒有的接在後面
        if (!isObj(d)) return Response.json({ ok: false, error: 'bad dict' }, { status: 400 });
        const cur = this.dict, next = { ids: new Map(), ko: new Map(), zh: new Map() };
        for (const k of ['ids', 'ko', 'zh']) {
          const src = isObj(d[k]) ? d[k] : {};
          for (const [a, v] of Object.entries(src)) next[k].set(String(a), String(v));
          for (const [a, v] of cur[k]) if (!next[k].has(a)) next[k].set(a, v);
        }
        this.dict = next; this.dictOwned = false; this.dictSave(); this.loadDict();
        return Response.json({ ok: true, ids: this.dict.ids.size, ko: this.dict.ko.size, zh: this.dict.zh.size });
      }
      case 'hot': {
        if (!isObj(d)) return Response.json({ ok: false, error: 'bad hot' }, { status: 400 });
        const merged = new Map();
        for (const [q, v] of Object.entries(d)) if (isObj(v)) merged.set(q, { s: Number(v.s) || 0, t: toInt(v.t) });
        for (const [q, v] of this.hot) if (!merged.has(q)) merged.set(q, v);
        this.hot = merged; this.hotSave();
        return Response.json({ ok: true, hot: this.hot.size });
      }
      case 'records': {
        // d = {rows: [[id, t, n, q, p, c], …], lastId}；重複的 id 略過
        const rows = Array.isArray(d?.rows) ? d.rows : [];
        let added = 0;
        const days = new Set();
        for (const r of rows) {
          if (!Array.isArray(r) || r.length < 6) continue;
          const [id, t, n, q, p, c] = r;
          if (!Number.isInteger(id) || !Number.isInteger(t)) continue;
          const cur = this.sql.exec('INSERT OR IGNORE INTO records (id, t, n, q, p, c, day) VALUES (?, ?, ?, ?, ?, ?, ?)', id, t, String(n), toInt(q), toInt(p), toInt(c), twDay(t));
          if (cur.rowsWritten > 0) { added++; days.add(twDay(t)); }
        }
        for (const day of days) this.recordsDayDrop(day);
        const st = JSON.parse(this.kvGet('records-state') || '{"lastId":0,"at":0}');
        if (toInt(d?.lastId) > toInt(st.lastId)) { st.lastId = toInt(d.lastId); this.kvSet('records-state', JSON.stringify(st)); }
        return Response.json({ ok: true, added, lastId: toInt(st.lastId) });
      }
      case 'members': {
        if (!isObj(d)) return Response.json({ ok: false, error: 'bad members' }, { status: 400 });
        this.kvSet('members', JSON.stringify(d));
        return Response.json({ ok: true, members: Object.keys(d).length });
      }
      case 'learn': {
        if (!isObj(d) || !isObj(d.tried)) return Response.json({ ok: false, error: 'bad learn' }, { status: 400 });
        const cur = JSON.parse(this.kvGet('learn-state') || '{"tried":{}}');
        const tried = { ...d.tried };
        for (const [k, v] of Object.entries(cur.tried ?? {})) if (toInt(v) > toInt(tried[k])) tried[k] = v;
        this.kvSet('learn-state', JSON.stringify({ tried }));
        return Response.json({ ok: true, tried: Object.keys(tried).length });
      }
      case 'took': {
        // 每筆快取的耗時（毫秒）、抓了幾頁、缺幾頁；不含查了什麼
        const out = [];
        for (const r of this.sql.exec("SELECT k, ns, data FROM cache WHERE ns IN ('market', 'history') AND at >= ?", toInt(d)).toArray()) {
          try { const d = JSON.parse(r.data); out.push([r.k.startsWith('market\u0000m|item|') ? 'alert' : r.ns, d.fetchedAt, d.tookMs, d.pages?.fetched ?? 1, d.pages?.failed?.length ?? 0]); } catch {}
        }
        return Response.json({ ok: true, rows: out });
      }
      case 'status': {
        // 只回數量，不回內容
        const all = this.alerts.read();
        const ms = Object.values(all);
        // 分開問才會走索引、各讀 1 列；寫在同一句（MIN＋MAX）會把整張表掃過一遍（26 萬列）
        const one = q => this.sql.exec(q).toArray()[0] ?? {};
        const rc = { a: one('SELECT MIN(day) AS v FROM records').v, b: one('SELECT MAX(day) AS v FROM records').v, m: one('SELECT MAX(id) AS v FROM records').v };
        return Response.json({ ok: true, today: { day: this.meter.day, written: this.meter.w, read: this.meter.r, level: this.writeLevel() }, dict: { ids: this.dict.ids.size, ko: this.dict.ko.size, zh: this.dict.zh.size }, hot: this.hot.size,
          records: { from: rc.a, to: rc.b, maxId: rc.m, lastId: toInt(JSON.parse(this.kvGet('records-state') || '{}').lastId) },
          members: { n: ms.length, bound: ms.filter(m => m.token).length, enabled: ms.filter(m => m.enabled && m.token && !m.revoked).length,
            discord: ms.filter(m => m.discord).length, email: ms.filter(m => m.email).length, emailRevoked: ms.filter(m => m.email && m.revoked).length, emailOnlyRevoked: ms.filter(m => m.email && !m.discord && m.revoked).length,
            // 通知管道組合與發送紀錄，只有數字和日期（每個商品＋條件只留最後一次發送的時間，沒記走哪個管道）
            channels: { emailOnly: ms.filter(m => m.email && !m.discord).length, discordOnly: ms.filter(m => m.discord && !m.email).length,
              both: ms.filter(m => m.email && m.discord).length, none: ms.filter(m => !m.email && !m.discord).length },
            sends: (() => {
              const t30 = now() - 30 * 86400, all = [];
              for (const m of ms) for (const v of Object.values(isObj(m.sent) ? m.sent : {})) if (isObj(v) && toInt(v.at) > 0) all.push({ at: toInt(v.at), e: !!m.email, d: !!m.discord });
              const r = all.filter(x => x.at >= t30), day = t => twDay(t);
              return { kept: all.length, latest: all.length ? day(Math.max(...all.map(x => x.at))) : null, earliest: all.length ? day(Math.min(...all.map(x => x.at))) : null,
                last30: r.length, last30Email: r.filter(x => x.e).length, last30Discord: r.filter(x => x.d).length,
                watching: new Set(ms.filter(m => m.enabled && m.token && !m.revoked).flatMap(m => (m.items ?? []).map(it => toStr(it?.n ?? '') + (it?.x ? '|=' : '')))).size,
                last30Days: [...new Set(r.map(x => day(x.at)))].sort(), membersWithSends: ms.filter(m => isObj(m.sent) && Object.keys(m.sent).length).length };
            })() },
          learn: Object.keys(JSON.parse(this.kvGet('learn-state') || '{"tried":{}}').tried ?? {}).length });
      }
    }
    return Response.json({ ok: false, error: 'unknown kind' }, { status: 400 });
  }

  // ───── 入口：Worker 轉進來的 /api/*.php ─────
  async fetch(req) { try { return await this.route(req); } finally { this.meterSave(); } }
  async route(req) {
    const url = new URL(req.url);
    const G = phpGet(url);
    const rq = { ip: req.headers.get('x-client-ip') || '0.0.0.0', sub: this.cfg.subrequest_budget, deadline: null, dict: this.dict, kind: url.pathname, bg: url.pathname.startsWith('/cron/') };
    if (rq.bg) { rq.deadlineSec = 400; rq.t0 = Date.now(); }   // 排程不趕時間：先留 4 次額度給使用者，每過 30 秒少留 1 次，免得人多時一直排不到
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
      case '/daily': {
        let day = toStr(G.day ?? '');
        if (!/^\d{4}-\d\d-\d\d$/.test(day) || day > twDay(now()) || day < twDay(now() - 120 * 86400)) day = twDay(now());
        // 沒設定排程時的保險：距離上次收集超過 10 分鐘就順便補抓最新 2 頁
        const st = JSON.parse(this.kvGet('records-state') || '{}');
        if (now() - toInt(st.at) > 600 && this.rateAllow(rq.ip)) await this.recordsIngest(rq, 2, true);
        const [data] = await this.cachedGet(rq, 'daily', 'd|' + day, 600, false, async () => dailySummary(day, d => this.recordsDay(d), now()), false);
        if (!data) return fail(req, 'unavailable', 502);
        if (lang === 'ko') for (const k of ['hot', 'up', 'down']) for (const row of (data[k] ?? [])) { if (row.n !== undefined) { const kn = dictKo(this.dict, String(row.n)); if (kn !== '') row.kn = kn; } }
        return jsonOut(req, withAge(data), 200, 120);
      }
      case '/pets': {
        this.petsSeed();
        if (!this.kvGet('pets')) await this.petsSync(rq, 15);
        else await this.petsSyncIfStale(rq, 'refresh' in G ? 0 : 86400);
        const body = this.kvGet('pets') || '';
        const mtime = toInt(this.kvGet('pets-mtime'));
        const etag = '"' + mtime.toString(16) + '-' + new TextEncoder().encode(body).length.toString(16) + '"';
        if ((req.headers.get('If-None-Match') || '').trim() === etag) return new Response(null, { status: 304, headers: { ETag: etag } });
        if (body === '' || body[0] !== '[') return fail(req, 'no data', 503);
        return new Response(body, { headers: { 'Content-Type': 'application/json; charset=utf-8', 'X-Content-Type-Options': 'nosniff', 'X-Robots-Tag': 'noindex',
          'Cache-Control': 'public, max-age=3600, stale-while-revalidate=86400', 'Last-Modified': new Date(mtime * 1000).toUTCString(), ETag: etag } });
      }
      case '/petimg': return this.petImg(rq, toStr(G.id));
      case '/itemimg': return this.itemImg(rq, toStr(G.id));
      // 每 10 分鐘的排程分三段，各自是一次 Durable Object 請求（免費版每次請求最多 50 個子請求）
      case '/cron/tick': {
        this.meterSave(true);
        try { const r = await this.recordsIngest(rq, 20); return new Response(`成交：新增 ${r.added} 筆，抓取 ${r.pages} 頁，最新 id ${r.lastId}`); } catch (e) { return new Response('成交失敗：' + e); }
      }
      case '/cron/alerts': {
        if (this.env.ALERTS_ENABLED !== '1') return new Response('價格提醒：並行期間暫停（ALERTS_ENABLED 不是 1）');
        if (this.writeLevel() >= 2) return new Response(`價格提醒：今天寫入快滿（${this.meter.w} 列），先暫停`);
        try { return new Response(await this.alerts.run(rq)); } catch (e) { return new Response('價格提醒失敗：' + e); }
      }
      case '/cron/learn': {
        if (this.writeLevel() >= 1) return new Response(`學韓文名：今天寫入偏多（${this.meter.w} 列），先暫停`);
        try { return new Response(await this.learnKo(rq, 4)); } catch (e) { return new Response('學韓文失敗：' + e); }
      }
      case '/alerts': try { return await this.alerts.handle(req, rq.ip); } catch (e) { console.log('alerts', String(e)); return fail(req, 'busy', 503); }
      case '/import': return this.importData(req);
      case '/cron/daily': {
        const out = [];
        try { out.push((await this.petsSync(rq, 30)).msg); } catch (e) { out.push('圖鑑同步失敗：' + e); }
        this.sql.exec('DELETE FROM records WHERE day < ?', twDay(now() - 120 * 86400));
        this.sql.exec("DELETE FROM cache WHERE (ns IN ('market', 'history') AND at < ?) OR (ns = 'daily' AND at < ?) OR (ns = 'rday' AND k < ?)", now() - 86400, now() - 3 * 86400, 'rday\u0000' + twDay(now() - 9 * 86400));
        return new Response(out.join('\n'));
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
