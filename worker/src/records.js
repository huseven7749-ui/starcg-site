// 全市場成交紀錄與每日市場動態（對應 static/api/_records.php）。資料存在「官方連線」Durable Object 的 SQLite。
import { phpTrim } from './php.js';

export function twDay(t) { return new Date((t + 8 * 3600) * 1000).toISOString().slice(0, 10); }
/** strtotime("$day 12:00:00 +0800") */
export function twNoon(day) { const [y, m, d] = day.split('-').map(Number); return Math.floor(Date.UTC(y, m - 1, d, 4, 0, 0) / 1000); }

export function median(a) {
  if (!a.length) return null;
  const s = [...a].sort((x, y) => x - y);
  const n = s.length, m = Math.floor(n / 2);
  return n % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
export const stripBrName = n => phpTrim(n).replace(/^\[(.*)\]$/u, '$1');

/** 單日彙整：每個商品×幣別的成交筆數、數量、中位數、加權均價 */
export function aggregate(rows) {
  const agg = new Map();
  for (const r of rows) {
    const n = stripBrName(r.n), k = n + '|' + r.c;
    let a = agg.get(k);
    if (!a) { a = { n, c: r.c, count: 0, qty: 0, sum: 0, prices: [] }; agg.set(k, a); }
    a.count++; a.qty += r.q; a.sum += r.p * r.q; a.prices.push(r.p);
  }
  for (const a of agg.values()) { a.median = median(a.prices); a.wavg = a.sum / Math.max(1, a.qty); delete a.prices; }
  return agg;
}

/** 每日市場動態（PHP daily_summary）。dayRows(day) 回傳那一天的成交（依 id 排序） */
export function dailySummary(day, dayRows, nowSec) {
  const rows = dayRows(day);
  const today = aggregate(rows);
  const base = [];
  for (let i = 1; i <= 7; i++) for (const r of dayRows(twDay(twNoon(day) - i * 86400))) base.push(r);
  const prev = aggregate(base);
  const totals = { trades: rows.length, coin: 0, crystal: 0, items: 0 };
  const names = new Set();
  for (const r of rows) { totals[r.c ? 'crystal' : 'coin'] += r.p * r.q; names.add(stripBrName(r.n)); }
  totals.items = names.size;
  const hotMap = new Map();
  for (const a of today.values()) {
    let h = hotMap.get(a.n);
    if (!h) { h = { n: a.n, count: 0, qty: 0, med: {} }; hotMap.set(a.n, h); }
    h.count += a.count; h.qty += a.qty; h.med[a.c] = a.median;
  }
  const hot = [...hotMap.values()].sort((a, b) => (b.count - a.count) || (b.qty - a.qty)).slice(0, 10);
  for (const h of hot) { const m = {}; for (const k of Object.keys(h.med).map(Number).sort((x, y) => x - y)) m[k] = h.med[k]; h.med = m; }
  const moves = [];
  for (const [k, a] of today) {
    const b = prev.get(k);
    if (!b || a.count < 3 || b.count < 5 || !b.median) continue;
    moves.push({ n: a.n, c: a.c, now: a.median, before: b.median, chg: (a.median - b.median) / b.median, count: a.count });
  }
  moves.sort((x, y) => y.chg - x.chg);
  const up = moves.filter(m => m.chg > 0.02);
  const down = moves.filter(m => m.chg < -0.02).reverse();
  let from = null, to = null;
  for (const r of rows) { if (from === null || r.t < from) from = r.t; if (to === null || r.t > to) to = r.t; }
  return { ok: true, day, totals, hot, up: up.slice(0, 5), down: down.slice(0, 5),
    coverage: { from, to, baseDays: 7 }, fetchedAt: nowSec };
}
