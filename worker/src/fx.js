// 以台幣為基準的各國匯率（PHP fx.php）：12 小時更新一次，存在 Cloudflare 邊緣快取；來源掛掉時回上次結果或內建備援值
import { jsonOut } from './lib.js';

const FIATS = ['TWD', 'HKD', 'CNY', 'KRW', 'USD'];
const FALLBACK = { TWD: 1, HKD: 0.245745, CNY: 0.2099, KRW: 41.940143, USD: 0.031285, date: '2026-10-12' };
const KEY = 'https://starcg-internal.cache/fx/twd';

export async function fx(req, env, cfg) {
  const cache = caches.default;
  const now = Math.floor(Date.now() / 1000);
  const hit = await cache.match(KEY);
  const cached = hit ? await hit.json().catch(() => null) : null;
  if (cached && now - cached.fetchedAt < 12 * 3600) return jsonOut(req, { ...cached, cached: true }, 200, 3600);
  const save = d => cache.put(KEY, new Response(JSON.stringify(d), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=604800' } }));
  let res = null;
  try {
    const r = await fetch(cfg.upstream_fx, { headers: { 'User-Agent': cfg.user_agent, Accept: 'application/json' }, signal: AbortSignal.timeout(10000) });
    const d = r.status === 200 ? await r.json() : null;
    if (d && d.result === 'success' && d.rates && typeof d.rates === 'object') {
      const rates = {};
      for (const f of FIATS) { const v = Number(d.rates[f] ?? 0); if (!(v > 0)) throw 0; rates[f] = v; }
      res = { ok: true, base: 'TWD', rates, date: new Date(((Number(d.time_last_update_unix) || now)) * 1000).toISOString().slice(0, 10),
        source: 'https://www.exchangerate-api.com', fetchedAt: now };
    }
  } catch { res = null; }
  if (res) { await save(res); return jsonOut(req, res, 200, 3600); }
  if (cached) return jsonOut(req, { ...cached, stale: true }, 200, 600);
  const rates = Object.fromEntries(FIATS.map(f => [f, FALLBACK[f]]));
  // 備援值也存起來，一小時後再重試，避免來源掛掉時每個請求都等逾時
  await save({ ok: true, base: 'TWD', rates, date: FALLBACK.date, source: 'https://www.exchangerate-api.com', fallback: true, fetchedAt: now - 11 * 3600 });
  return jsonOut(req, { ok: true, base: 'TWD', rates, date: FALLBACK.date, source: 'https://www.exchangerate-api.com', fallback: true, fetchedAt: now }, 200, 600);
}
