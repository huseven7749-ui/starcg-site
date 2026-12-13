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
