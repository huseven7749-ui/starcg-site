// 價格提醒（對應 static/api/_alerts.php、alerts.php、cron/alerts.php）
// 會員資料存在「官方連線」Durable Object 的 kv 'members'（同 PHP 的 cache/alerts/members.json，格式不變，雜湊不變，會員不必重新開通）。
// Durable Object 一次只處理一件事，讀改寫不會互相蓋掉（PHP 用檔案鎖）。
import { normName, nameMatch, jsonOut, fail } from './lib.js';
import { mbSub, toInt, toStr, phpTrim, now, sleep, rawurlencode } from './php.js';
import { marketFetch } from './market.js';
import CODES_PHP from '../../static/api/_alert_codes.php';   // 名冊（由 tools/alert-code.py 維護），部署時一起打包

const MAX_ITEMS = 3;
const COOLDOWN = 6 * 3600;   // 同一個商品 6 小時內不重複通知（除非價格更低）
const ABC = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

const enc = new TextEncoder();
export async function alertsHash(s) {
  const b = await crypto.subtle.digest('SHA-256', enc.encode('sc-alert|' + s));
  return [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
}
/** hash_equals：長度不同直接 false，其餘逐字元比完 */
function hashEquals(a, b) {
  a = String(a); b = String(b);
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
const randHex = n => [...crypto.getRandomValues(new Uint8Array(n))].map(x => x.toString(16).padStart(2, '0')).join('');
function newCode() {
  const b = crypto.getRandomValues(new Uint8Array(12));   // 256 是 32 的倍數，取餘數沒有偏差
  const s = [...b].map(x => ABC[x % 32]).join('');
  return s.slice(0, 4) + '-' + s.slice(4, 8) + '-' + s.slice(8, 12);
}
function normCode(c) {
  c = String(c).replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  return c.length === 12 ? c.slice(0, 4) + '-' + c.slice(4, 8) + '-' + c.slice(8, 12) : '';
}
export const validWebhook = u => /^https:\/\/(?:ptb\.|canary\.)?discord(?:app)?\.com\/api\/webhooks\/\d{5,30}\/[\w-]{20,120}$/.test(u);
// PHP FILTER_VALIDATE_EMAIL 的近似：本地部分不含空白和 @，網域至少一個點、每段英數字與連字號
const validEmail = e => e.length <= 254 && /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/.test(e) && !/\.\.|^\.|\.@/.test(e);
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const numFmt = n => Math.round(Number(n)).toLocaleString('en-US');

let registry = null;
/** 名冊：id → {id, code, no, created, revoked?, reset?} */
export function alertsRegistry() {
  if (registry) return registry;
  registry = {};
  const m = /<<<'JSON'\r?\n([\s\S]*?)\r?\nJSON/.exec(CODES_PHP);
  let list = [];
  try { list = m ? JSON.parse(m[1]) : []; } catch { list = []; }
  for (const e of Array.isArray(list) ? list : []) if (e?.id && e?.code) registry[String(e.id)] = e;
  return registry;
}
/** 把名冊的狀態套到會員資料：會員編號當標籤、停用、解除裝置綁定 */
function sync(all) {
  for (const [id, e] of Object.entries(alertsRegistry())) {
    const m = all[id];
    if (!m) continue;
    m.label = String(e.no ?? m.label ?? '');
    m.revoked = !!e.revoked;
    const reset = toInt(e.reset ?? 0);
    if (reset > toInt(m.resetSeen ?? 0)) { delete m.device; delete m.token; delete m.boundAt; m.resetSeen = reset; }
  }
  return all;
}
export const alertsKey = it => normName(toStr(it?.n ?? '')) + (it?.x ? '|=' : '');

function pub(m) {
  return { label: toStr(m.label ?? ''), items: m.items ?? [], discord: toStr(m.discord ?? ''), email: toStr(m.email ?? ''),
    enabled: !!m.enabled, last: m.last ?? [], checkedAt: toInt(m.checkedAt ?? 0), boundAt: toInt(m.boundAt ?? 0) };
}

export class Alerts {
  constructor(o) { this.o = o; this.attempts = new Map(); }

  read() {
    let d = {};
    try { d = JSON.parse(this.o.kvGet('members') || '{}'); } catch { d = {}; }
    return sync(isObj(d) ? d : {});
  }
  write(all) { if (!this.o.kvSet('members', JSON.stringify(all))) throw new Error('members write failed'); }   // 沒存進去就整個請求失敗，免得回給會員「已存好」
  /** 讀 → fn 改 → 寫（Durable Object 單執行緒，等同 PHP 的檔案鎖）；fn 回傳 [新資料, 回傳值] */
  mutate(fn) { const [all, ret] = fn(this.read()); this.write(all); return ret; }

  adminKey() { const k = toStr(this.o.env.ALERT_ADMIN_KEY ?? ''); return k.length >= 12 ? k : ''; }

  /** 每個 IP 每 10 分鐘最多嘗試 N 次 */
  attemptAllow(kind, ip, max) {
    const t = now(), k = kind + '|' + ip;
    const d = (this.attempts.get(k) ?? []).filter(x => t - x < 600);
    if (this.attempts.size > 5000) for (const [kk, v] of this.attempts) if (!v.length || t - v[v.length - 1] >= 600) this.attempts.delete(kk);
    if (d.length >= max) { this.attempts.set(k, d); return false; }
    d.push(t); this.attempts.set(k, d); return true;
  }

  async sendDiscord(url, title, text, link = '') {
    if (!validWebhook(url)) return false;
    const embed = { title: mbSub(title, 0, 250), description: mbSub(text, 0, 3500), color: 0xD9654A };
    if (link !== '') embed.url = link;
    try {
      const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'User-Agent': this.o.cfg.user_agent },
        body: JSON.stringify({ username: '魔力寶貝小工具', embeds: [embed] }), signal: AbortSignal.timeout(10000) });
      return r.status >= 200 && r.status < 300;
    } catch { return false; }
  }
  /** 寄 Email：PHP 用主機的 mail()，這裡改用 Resend（要設 Worker secret RESEND_API_KEY，沒設就不寄） */
  async sendMail(to, title, text) {
    const key = this.o.env.RESEND_API_KEY;
    if (!key || !validEmail(to)) return false;
    const from = this.o.cfg.alerts_mail_from || 'noreply@starcg.online';
    try {
      const r = await fetch('https://api.resend.com/emails', { method: 'POST', headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: `魔力寶貝小工具 <${from}>`, to: [to], subject: title, text }), signal: AbortSignal.timeout(10000) });
      return r.status >= 200 && r.status < 300;
    } catch { return false; }
  }
  async notify(m, title, text, link = '') {
    const ok = [];
    if (m.discord && await this.sendDiscord(toStr(m.discord), title, text + (link ? '\n' + link : ''), link)) ok.push('discord');
    if (m.email && await this.sendMail(toStr(m.email), title, text + (link ? '\n\n' + link : '') + '\n\n— starcg.online 價格提醒（到網站的「價格提醒」頁可以修改或停用）')) ok.push('email');
    return ok;
  }

  /** 每 10 分鐘：檢查所有會員的提醒，同一個商品只抓一次（PHP alerts_run） */
  async run(rq) {
    const all = this.read();
    const want = new Map();
    for (const m of Object.values(all)) {
      if (m.revoked || !m.enabled || !m.token) continue;
      if (!m.discord && !m.email) continue;
      for (const it of (m.items ?? [])) if ((it?.n ?? '') !== '') want.set(alertsKey(it), [normName(toStr(it.n)), !!it.x]);
    }
    if (!want.size) return '價格提醒：沒有啟用中的提醒';
    const best = {};
    for (const [key, [n, x]] of want) {
      const xi = x ? 1 : 0;
      const [d] = await this.o.cachedGet(rq, 'market', `m|item|${xi}|${n}`, this.o.cfg.market_ttl, false, () => marketFetch(this.o.ctxFor(rq), n, 'item', x, 5), false);
      if (d) {
        for (const row of (d.items ?? [])) {
          const c = toInt(row.c ?? 0), p = toInt(row.p ?? 0);
          if (p <= 0) continue;
          const rn = toStr(row.n ?? '');
          if (rn !== '' && (x ? !nameMatch(rn, n, true) : !normName(rn).includes(n))) continue;
          best[key] ??= {};
          if (!best[key][c] || p < best[key][c].p) best[key][c] = { p, q: toInt(row.q ?? 1), nm: rn || n, st: d.stalls?.[row.s] ?? {} };
        }
      }
      await sleep(400);
    }
    // 先算好要送哪些，送完再一次寫回（送信要等網路，期間別的請求可能改了會員設定：寫回前重新讀一次）
    const t = now();
    const site = (this.o.cfg.site_url || 'https://starcg.online').replace(/\/+$/, '');
    const jobs = [];
    for (const [k, m] of Object.entries(all)) {
      if (m.revoked || !m.enabled || !m.token) continue;
      for (const it of (m.items ?? [])) {
        const n = normName(toStr(it?.n ?? '')), c = toInt(it?.c ?? 0), max = toInt(it?.max ?? 0);
        if (n === '' || max <= 0) continue;
        const key = alertsKey(it);
        const b = best[key]?.[c] ?? null;
        jobs.push({ k, key, c, last: b ? { p: b.p, c, nm: b.nm, at: t } : { p: null, c, at: t } });
        if (!b || b.p > max) continue;
        const prev = isObj(m.sent) ? m.sent[key + '|' + c] : undefined;
        if (prev && t - toInt(prev.at) < COOLDOWN && b.p >= toInt(prev.p)) continue;
        const cur = c === 1 ? '魔晶' : '魔幣';
        const st = b.st ?? {};
        const where = phpTrim((st.sv !== undefined && st.sv !== null ? '分流 ' + st.sv + '　' : '') + toStr(st.loc ?? ''));
        const nm = toStr(b.nm);
        const title = `【價格提醒】${nm} 只要 ${numFmt(b.p)} ${cur}`;
        const text = `你設定的「${n}」低於 ${numFmt(max)} ${cur} 了！\n商品：${nm}\n目前最低：${numFmt(b.p)} ${cur}（數量 ${b.q}）\n攤位：` + (toStr(st.n ?? '') || '—') + (where ? `　${where}` : '') + '\n攤位到期：' + (toStr(st.exp ?? '') || '—');
        const ok = await this.notify(m, title, text, site + '/market/?q=' + rawurlencode(nm));
        if (ok.length) jobs[jobs.length - 1].sent = { p: b.p, at: t };
      }
    }
    let sent = 0;
    this.mutate(fresh => {
      for (const j of jobs) {
        const m = fresh[j.k];
        if (!m) continue;
        m.checkedAt = t;
        if (!isObj(m.last)) m.last = {};
        m.last[j.key] = j.last;
        if (j.sent) { if (!isObj(m.sent)) m.sent = {}; m.sent[j.key + '|' + j.c] = j.sent; sent++; }
      }
      for (const m of Object.values(fresh)) if (!m.revoked && m.enabled && m.token) m.checkedAt = t;
      return [fresh, true];
    });
    return `價格提醒：檢查 ${want.size} 個商品，送出 ${sent} 則通知`;
  }

  /** POST /api/alerts.php */
  async handle(req, ip) {
    let inp = null;
    try { const txt = (await req.text()).slice(0, 20000); inp = JSON.parse(txt); } catch { inp = null; }
    if (!isObj(inp)) return fail(req, 'bad json');
    const action = toStr(inp.action ?? '');
    const out = d => jsonOut(req, d);

    if (action.startsWith('admin_')) {
      const key = this.adminKey();
      if (key === '') return fail(req, 'admin key not configured', 503);
      if (!this.attemptAllow('admin', ip, 30)) return fail(req, 'too many attempts', 429);
      if (!hashEquals(key, toStr(inp.key ?? ''))) return fail(req, 'wrong key', 403);
      const view = all => Object.entries(all).map(([k, m]) => ({ id: k, label: toStr(m.label ?? ''), created: toInt(m.created ?? 0), bound: !!m.device,
        boundAt: toInt(m.boundAt ?? 0), revoked: !!m.revoked, enabled: !!m.enabled, items: (m.items ?? []).length, checkedAt: toInt(m.checkedAt ?? 0), email: toStr(m.email ?? '') }));
      if (action === 'admin_list') return out({ ok: true, members: view(this.read()) });
      if (action === 'admin_new') {
        const n = Math.max(1, Math.min(20, toInt(inp.n ?? 1)));
        const label = mbSub(phpTrim(toStr(inp.label ?? '')), 0, 40);
        const codes = [];
        for (let i = 0; i < n; i++) codes.push(newCode());
        const hashes = await Promise.all(codes.map(c => alertsHash('c|' + c)));
        this.mutate(all => { for (const h of hashes) all[h.slice(0, 16)] = { code: h, label, created: now(), items: [], enabled: true }; return [all, true]; });
        return out({ ok: true, codes, members: view(this.read()) });
      }
      if (action === 'admin_reset' || action === 'admin_revoke' || action === 'admin_clear_email') {
        const id = toStr(inp.id ?? '');
        const done = this.mutate(all => {
          if (!all[id]) return [all, false];
          if (action === 'admin_reset') { delete all[id].device; delete all[id].token; delete all[id].boundAt; }
          else if (action === 'admin_clear_email') all[id].email = '';
          else all[id].revoked = !!inp.on;
          return [all, true];
        });
        if (!done) return fail(req, 'not found', 404);
        return out({ ok: true, members: view(this.read()) });
      }
      return fail(req, 'unknown action');
    }

    if (action === 'activate') {
      const code = normCode(toStr(inp.code ?? ''));
      const dev = toStr(inp.device ?? '');
      if (code === '') return fail(req, 'bad format', 400);
      if (!this.attemptAllow('act', ip, 10)) return fail(req, 'too many attempts', 429);
      if (!/^[a-z0-9]{8,40}$/i.test(dev)) return fail(req, 'bad device', 400);
      const ch = await alertsHash('c|' + code), dh = await alertsHash('d|' + dev);
      const id = ch.slice(0, 16);
      const token = randHex(24), th = await alertsHash('t|' + token);
      const r = this.mutate(all => {
        const reg = alertsRegistry()[id];
        if (!all[id] && reg && hashEquals(toStr(reg.code), ch)) {
          all[id] = { code: toStr(reg.code), label: toStr(reg.no ?? ''), created: now(), items: [], enabled: true };
          all = sync(all);
        }
        const m = all[id];
        if (!m || !hashEquals(toStr(m.code), ch)) return [all, 'bad code'];
        if (m.revoked) return [all, 'revoked'];
        if (m.device && !hashEquals(toStr(m.device), dh)) return [all, 'bound'];
        m.device = dh; m.token = th; m.boundAt ??= now();
        return [all, 'ok'];
      });
      if (r !== 'ok') return fail(req, r, r === 'bad code' ? 404 : 409);
      return out({ ok: true, token, me: pub(this.read()[id]) });
    }

    const token = toStr(inp.token ?? '');
    const all = this.read();
    let id = null;
    if (token.length >= 20) {
      const h = await alertsHash('t|' + token);
      for (const [k, m] of Object.entries(all)) if ((m.token ?? '') === h && !m.revoked) { id = k; break; }
    }
    if (id === null) return fail(req, 'not activated', 401);

    if (action === 'me') return out({ ok: true, me: pub(all[id]) });

    if (action === 'save') {
      const items = [];
      for (const it of (Array.isArray(inp.items) ? inp.items : []).slice(0, MAX_ITEMS)) {
        const n = normName(mbSub(phpTrim(toStr(it?.n ?? '')), 0, 40));
        const max = toInt(it?.max ?? 0), c = toInt(it?.c ?? 0) === 1 ? 1 : 0;
        if (n === '' || max <= 0) continue;
        items.push({ n, max: Math.min(max, 2000000000), c, x: it?.x ? 1 : 0 });
      }
      const discord = phpTrim(toStr(inp.discord ?? ''));
      const email = phpTrim(toStr(inp.email ?? ''));
      if (discord !== '' && !validWebhook(discord)) return fail(req, 'bad webhook', 400);
      if (email !== '' && !validEmail(email)) return fail(req, 'bad email', 400);
      const enabled = !!inp.enabled;
      this.mutate(all => {
        const m = all[id];
        if (!m) return [all, false];
        m.items = items; m.discord = discord; m.email = mbSub(email, 0, 120); m.enabled = enabled;
        // 改了商品就清掉舊的「已通知」紀錄，讓新設定立刻生效
        const keep = new Set(items.map(x => alertsKey(x) + '|' + x.c));
        const sent = {};
        for (const [k, v] of Object.entries(isObj(m.sent) ? m.sent : {})) if (keep.has(k)) sent[k] = v;
        m.sent = sent;
        return [all, true];
      });
      return out({ ok: true, me: pub(this.read()[id]) });
    }

    if (action === 'test') {
      const m = all[id];
      if (!m.discord && !m.email) return fail(req, 'no channel', 400);
      const okRate = this.mutate(all => {
        const t = now();
        const arr = (Array.isArray(all[id].testAt) ? all[id].testAt : []).filter(x => Number.isInteger(x) && t - x < 3600);
        if (arr.length >= 3) return [all, false];
        arr.push(t); all[id].testAt = arr; return [all, true];
      });
      if (!okRate) return fail(req, 'too many tests', 429);
      const ok = await this.notify(m, '【價格提醒】測試通知', '這是魔力寶貝小工具的測試通知。看到這則訊息，代表價格提醒的通知管道設定成功了！', (this.o.cfg.site_url || 'https://starcg.online').replace(/\/+$/, '') + '/alerts/');
      return out({ ok: true, sent: ok });
    }
    return fail(req, 'unknown action');
  }
}
