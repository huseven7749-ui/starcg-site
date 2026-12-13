// 瀏覽／在線人數（PHP stats.php），存在 D1。排程（收成交、價格提醒、學韓文）改由 Cron Trigger 跑，不再掛在這支。
import { jsonOut, fail } from './lib.js';
import { twDay } from './records.js';

const SCHEMA = [
  'CREATE TABLE IF NOT EXISTS stats_kv (k TEXT PRIMARY KEY, v INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS stats_days (day TEXT PRIMARY KEY, views INTEGER NOT NULL DEFAULT 0, uv INTEGER NOT NULL DEFAULT 0)',
  'CREATE TABLE IF NOT EXISTS stats_online (id TEXT PRIMARY KEY, t INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS stats_seen (id TEXT PRIMARY KEY, day TEXT NOT NULL, t INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS stats_ip (ip TEXT NOT NULL, t INTEGER NOT NULL)',
  'CREATE INDEX IF NOT EXISTS stats_ip_ip ON stats_ip(ip, t)',
  'CREATE INDEX IF NOT EXISTS stats_online_t ON stats_online(t)',
];
let ready = null;
export function statsInit(db) { return (ready ??= db.batch(SCHEMA.map(s => db.prepare(s))).catch(e => { ready = null; throw e; })); }

async function sha1hex(s) {
  const b = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
}
const BOT = /bot|crawl|spider|slurp|preview|curl|wget|python|headless|lighthouse|monitor|facebookexternalhit/i;

export async function stats(req, env, url) {
  const db = env.DB;
  await statsInit(db);
  const ua = req.headers.get('User-Agent') || '';
  const bot = ua === '' || BOT.test(ua);
  const c = url.searchParams.get('c') || '';
  const valid = /^[a-z0-9]{8,32}$/i.test(c);
  let view = url.searchParams.get('v') === '1';
  const now = Math.floor(Date.now() / 1000);
  const today = twDay(now), yesterday = twDay(now - 86400);
  const id = valid ? (await sha1hex(c + '|' + (env.STATS_SALT || 'sc'))).slice(0, 12) : '';
  const write = !bot && valid;
  const ip = (await sha1hex(req.headers.get('CF-Connecting-IP') || '0.0.0.0')).slice(0, 12);

  try {
    if (write) {
      // 每個 IP 每小時最多計 120 次瀏覽，避免被灌水
      const [ipn, seen] = await db.batch([
        db.prepare('SELECT COUNT(*) AS n FROM stats_ip WHERE ip = ? AND t > ?').bind(ip, now - 3600),
        db.prepare('SELECT day FROM stats_seen WHERE id = ?').bind(id),
      ]);
      if (view && ipn.results[0].n >= 120) view = false;
      const w = [db.prepare('INSERT INTO stats_online (id, t) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET t = excluded.t').bind(id, now)];
      if (view) {
        w.push(db.prepare('INSERT INTO stats_ip (ip, t) VALUES (?, ?)').bind(ip, now));
        w.push(db.prepare("INSERT INTO stats_kv (k, v) VALUES ('total', 1) ON CONFLICT(k) DO UPDATE SET v = v + 1"));
        w.push(db.prepare('INSERT INTO stats_days (day, views) VALUES (?, 1) ON CONFLICT(day) DO UPDATE SET views = views + 1').bind(today));
      }
      const prevDay = seen.results[0]?.day;
      if (prevDay !== today) {
        if (prevDay === undefined) w.push(db.prepare("INSERT INTO stats_kv (k, v) VALUES ('visitors', 1) ON CONFLICT(k) DO UPDATE SET v = v + 1"));
        w.push(db.prepare('INSERT INTO stats_seen (id, day, t) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET day = excluded.day, t = excluded.t').bind(id, today, now));
        w.push(db.prepare('INSERT INTO stats_days (day, uv) VALUES (?, 1) ON CONFLICT(day) DO UPDATE SET uv = uv + 1').bind(today));
      }
      await db.batch(w);
    }
    const [on, days, kv] = await db.batch([
      db.prepare('SELECT COUNT(*) AS n FROM stats_online WHERE t > ?').bind(now - 120),
      db.prepare('SELECT day, views FROM stats_days WHERE day IN (?, ?)').bind(today, yesterday),
      db.prepare("SELECT k, v FROM stats_kv WHERE k IN ('total', 'visitors')"),
    ]);
    const dv = Object.fromEntries(days.results.map(r => [r.day, r.views]));
    const k = Object.fromEntries(kv.results.map(r => [r.k, r.v]));
    return jsonOut(req, { ok: true, online: Math.max(on.results[0].n, 1), today: dv[today] ?? 0, yesterday: dv[yesterday] ?? 0, total: k.total ?? 0, visitors: k.visitors ?? 0 });
  } catch (e) {
    console.log('stats failed', String(e));
    return fail(req, 'busy', 503);
  }
}

/** 每日清理（PHP 是每次請求順便修剪）：在線 5 分鐘、每日數字 60 天、訪客代碼最多 2 萬個、IP 計數 1 小時 */
export async function statsCleanup(env) {
  const db = env.DB; await statsInit(db);
  const now = Math.floor(Date.now() / 1000);
  await db.batch([
    db.prepare('DELETE FROM stats_online WHERE t < ?').bind(now - 300),
    db.prepare('DELETE FROM stats_ip WHERE t < ?').bind(now - 3600),
    db.prepare('DELETE FROM stats_days WHERE day NOT IN (SELECT day FROM stats_days ORDER BY day DESC LIMIT 60)'),
    db.prepare('DELETE FROM stats_seen WHERE id NOT IN (SELECT id FROM stats_seen ORDER BY t DESC LIMIT 10000) AND (SELECT COUNT(*) FROM stats_seen) > 20000'),
  ]);
}

/**
 * 一次性搬資料：SiteGround 的 cache/stats/stats.json → D1。
 * {kind:'stats', data:{total, visitors, days, uv, seen}}：總數以 SiteGround 為準；seen 很多時由搬資料工具分批送（只送 seen 的那幾批不帶 total）
 * {kind:'stats-status'}：只回數量
 */
export async function statsImport(env, body) {
  const db = env.DB; await statsInit(db);
  let b; try { b = JSON.parse(body); } catch { return Response.json({ ok: false, error: 'bad json' }, { status: 400 }); }
  const d = b.data ?? {};
  const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
  if (b.kind === 'stats') {
    const w = [];
    if (Number.isInteger(d.total)) w.push(db.prepare("INSERT INTO stats_kv (k, v) VALUES ('total', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").bind(d.total));
    if (Number.isInteger(d.visitors)) w.push(db.prepare("INSERT INTO stats_kv (k, v) VALUES ('visitors', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").bind(d.visitors));
    const days = new Set([...Object.keys(isObj(d.days) ? d.days : {}), ...Object.keys(isObj(d.uv) ? d.uv : {})]);
    for (const day of days) {
      if (!/^\d{4}-\d\d-\d\d$/.test(day)) continue;
      w.push(db.prepare('INSERT INTO stats_days (day, views, uv) VALUES (?, ?, ?) ON CONFLICT(day) DO UPDATE SET views = excluded.views, uv = excluded.uv')
        .bind(day, Math.trunc(Number(d.days?.[day]) || 0), Math.trunc(Number(d.uv?.[day]) || 0)));
    }
    const seen = Object.entries(isObj(d.seen) ? d.seen : {}).filter(([id, day]) => /^[0-9a-f]{12}$/.test(id) && /^\d{4}-\d\d-\d\d$/.test(String(day)));
    for (let i = 0; i < seen.length; i += 30) {
      const part = seen.slice(i, i + 30);
      w.push(db.prepare('INSERT INTO stats_seen (id, day, t) VALUES ' + part.map(() => '(?, ?, ?)').join(', ') + ' ON CONFLICT(id) DO UPDATE SET day = MAX(day, excluded.day), t = MAX(t, excluded.t)')
        .bind(...part.flatMap(([id, day]) => { const [y, m, dd] = String(day).split('-').map(Number); return [id, day, Math.floor(Date.UTC(y, m - 1, dd, 4) / 1000)]; })));
    }
    for (let i = 0; i < w.length; i += 50) await db.batch(w.slice(i, i + 50));
    return Response.json({ ok: true, statements: w.length, days: days.size, seen: seen.length });
  }
  const [kv, days, seen] = await db.batch([
    db.prepare('SELECT k, v FROM stats_kv'),
    db.prepare('SELECT COUNT(*) AS n, MIN(day) AS a, MAX(day) AS b FROM stats_days'),
    db.prepare('SELECT COUNT(*) AS n FROM stats_seen'),
  ]);
  return Response.json({ ok: true, kv: Object.fromEntries(kv.results.map(r => [r.k, r.v])), days: days.results[0], seen: seen.results[0].n });
}
