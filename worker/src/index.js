// starcg.online Worker：/api/*.php 由程式處理（網址和 PHP 版一樣，前端不用改），其他交給靜態檔
import { cfgFrom } from './config.js';
import { normName, jsonOut, fail, phpGet } from './lib.js';
import { mbSub, toStr } from './php.js';
export { Upstream } from './upstream.js';

const UPSTREAM_ROUTES = { '/api/market.php': '/market', '/api/history.php': '/history', '/api/hot.php': '/hot', '/api/dict.php': '/dict', '/api/status.php': '/status' };

function upstreamStub(env) {
  return env.UPSTREAM.get(env.UPSTREAM.idFromName('global'), { locationHint: 'apac' });
}
function toDO(env, req, path, qs) {
  const headers = { 'x-client-ip': req.headers.get('CF-Connecting-IP') || '0.0.0.0' };
  const inm = req.headers.get('If-None-Match'); if (inm) headers['If-None-Match'] = inm;
  return upstreamStub(env).fetch('https://upstream' + path + (qs ? '?' + qs : ''), { headers });
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const path = url.pathname;
    if (!path.startsWith('/api/')) return env.ASSETS.fetch(req);
    // 內部檔與設定檔不對外（同 tools/router.php）
    if (/^\/api\/(_.*|config.*)\.php$/.test(path)) return new Response('Forbidden', { status: 403 });
    if (req.method !== 'GET') return fail(req, 'method', 405);   // 目前這幾支都只收 GET（價格提醒在 S4）

    if (UPSTREAM_ROUTES[path]) return toDO(env, req, UPSTREAM_ROUTES[path], url.search.slice(1));
    if (path === '/api/batch.php') return batch(req, env, url);
    return new Response('Not Found', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  },
};

/** 批次查價（PHP batch.php）：每個名稱各自呼叫一次 Durable Object（免費版每次呼叫最多 50 個子請求），回應直接拼字串、不重新解析 */
async function batch(req, env, url) {
  const cfg = cfgFrom(env);
  const G = phpGet(url);
  let names = G.n ?? [];
  if (typeof names !== 'object' || names === null) names = [names];
  names = Object.values(names).map(n => normName(mbSub(toStr(n), 0, 40))).filter(n => n !== '');
  names = [...new Set(names)];
  if (!names.length) return fail(req, 'missing n');
  if (names.length > cfg.batch_max_names) return fail(req, `too many names (max ${cfg.batch_max_names})`);
  let type = toStr(G.type ?? 'all'); if (!['all', 'item', 'pet'].includes(type)) type = 'all';
  const fresh = G.fresh === '1' ? '1' : '';
  const lang = G.lang === 'ko' ? 'ko' : '';
  const common = new URLSearchParams({ type, fresh, lang });

  const chk = await (await toDO(env, req, '/batch-check', common + '&names=' + encodeURIComponent(JSON.stringify(names)))).json();
  if (!chk.ok) return fail(req, 'too many requests, please wait a minute', 429);

  const deadline = Date.now() + 75000;          // 一批多個名稱，給長一點的抓取時間（前端等 90 秒）
  const parts = [], failed = [];
  let cooldown = 0;
  for (const n of names) {
    const r = await toDO(env, req, '/batch-one', common + '&deadline=' + deadline + '&snap=' + chk.snap + '&n=' + encodeURIComponent(n));
    cooldown = Number(r.headers.get('x-cooldown') || 0);
    if (r.status === 200) parts.push(JSON.stringify(n) + ':' + (await r.text()));
    else failed.push(n);
  }
  if (!parts.length) {
    if (cooldown > 0) return jsonOut(req, { ok: false, error: 'upstream busy', retryAfter: Math.max(3, cooldown) }, 503);
    return fail(req, 'upstream unavailable', 502);
  }
  const body = `{"ok":true,"fetchedAt":${Math.floor(Date.now() / 1000)},"results":{${parts.join(',')}},"failed":${JSON.stringify(failed)}}`;
  return jsonOut(req, null, 200, 15, body);
}
