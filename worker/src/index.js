// starcg.online Worker：/api/*.php 由程式處理（網址和 PHP 版一樣，前端不用改），其他交給靜態檔
import { cfgFrom } from './config.js';
import { normName, jsonOut, fail, phpGet } from './lib.js';
import { mbSub, toStr } from './php.js';
import { stats, statsCleanup, statsImport } from './stats.js';
import { fx } from './fx.js';
export { Upstream } from './upstream.js';

const UPSTREAM_ROUTES = { '/api/market.php': '/market', '/api/history.php': '/history', '/api/hot.php': '/hot', '/api/dict.php': '/dict', '/api/status.php': '/status',
  '/api/daily.php': '/daily', '/api/pets.php': '/pets' };

function upstreamStub(env) {
  return env.UPSTREAM.get(env.UPSTREAM.idFromName('global'), { locationHint: 'apac' });
}
function toDO(env, req, path, qs) {
  const headers = { 'x-client-ip': req.headers.get('CF-Connecting-IP') || '0.0.0.0' };
  const inm = req.headers.get('If-None-Match'); if (inm) headers['If-None-Match'] = inm;
  return upstreamStub(env).fetch('https://upstream' + path + (qs ? '?' + qs : ''), { headers, redirect: 'manual' });   // 302（讓瀏覽器直接向來源取圖）要原樣轉給瀏覽器
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const path = url.pathname;
    // 寵物圖、道具圖延遲快取（PHP .htaccess：檔案不存在時交給 petimg.php／itemimg.php）
    let m;
    if ((m = /^\/img\/(pets|items)\/(\d{1,9})\.gif$/.exec(path))) return image(req, env, ctx, m[1], m[2]);
    if (!path.startsWith('/api/')) return env.ASSETS.fetch(req);
    // 內部檔與設定檔不對外（同 tools/router.php）
    if (/^\/api\/(_.*|config.*)\.php$/.test(path)) return new Response('Forbidden', { status: 403 });
    // 價格提醒：POST JSON（PHP alerts.php）
    if (path === '/api/alerts.php') {
      if (req.method !== 'POST') return fail(req, 'method', 405);
      return upstreamStub(env).fetch('https://upstream/alerts', { method: 'POST', body: await req.text(), headers: { 'x-client-ip': req.headers.get('CF-Connecting-IP') || '0.0.0.0' } });
    }
    // 一次性搬資料：只有設了 Worker secret IMPORT_KEY、而且帶對金鑰才收，否則當作不存在
    if (path === '/api/__import') return importData(req, env);
    if (req.method !== 'GET') return fail(req, 'method', 405);

    if (UPSTREAM_ROUTES[path]) return toDO(env, req, UPSTREAM_ROUTES[path], url.search.slice(1));
    if (path === '/api/batch.php') return batch(req, env, url);
    if (path === '/api/stats.php') return stats(req, env, url);
    if (path === '/api/fx.php') return fx(req, env, cfgFrom(env));
    return new Response('Not Found', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  },

  // 排程：每 10 分鐘收成交＋學韓文（S4 加價格提醒），每天台灣 05:10 同步寵物圖鑑＋清理
  async scheduled(event, env, ctx) {
    const daily = event.cron === '10 21 * * *';
    // 每 10 分鐘：收成交 → 價格提醒 → 學韓文（順序同 PHP stats.php 的例行工作），每段各一次 Durable Object 請求
    const steps = daily ? ['/cron/daily'] : ['/cron/tick', '/cron/alerts', '/cron/learn'];
    const out = [];
    for (const s of steps) {
      try { const r = await upstreamStub(env).fetch('https://upstream' + s, { headers: { 'x-client-ip': 'cron' } }); out.push(await r.text()); }
      catch (e) { out.push(s + ' 失敗：' + e); }
    }
    console.log(out.join('\n'));
    try { await statsCleanup(env); } catch (e) { console.log('stats cleanup failed', String(e)); }
  },
};

async function importData(req, env) {
  const key = env.IMPORT_KEY || '';
  const got = req.headers.get('x-import-key') || '';
  const enc = new TextEncoder();
  const a = enc.encode(key), b = enc.encode(got);
  let same = key.length >= 32 && a.length === b.length && req.method === 'POST';
  if (same) { let r = 0; for (let i = 0; i < a.length; i++) r |= a[i] ^ b[i]; same = r === 0; }
  if (!same) return new Response('Not Found', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  const body = await req.text();
  let kind = '';
  try { kind = JSON.parse(body)?.kind; } catch {}
  if (kind === 'stats' || kind === 'stats-status') return statsImport(env, body);
  return upstreamStub(env).fetch('https://upstream/import', { method: 'POST', body });
}

/** /img/pets/{id}.gif、/img/items/{id}.gif：先看靜態檔，再看邊緣快取，都沒有才請 Durable Object 向來源抓一次 */
async function image(req, env, ctx, kind, id) {
  const a = await env.ASSETS.fetch(req);
  if (a.status === 200) return a;
  if (kind === 'items' && (!/^\d{1,7}$/.test(id) || Number(id) < 1)) return new Response(null, { status: 404 });   // 道具圖編號最多 7 位數
  const cache = caches.default;
  const u = new URL(req.url);
  const key = new Request(u.origin + u.pathname);
  const hit = await cache.match(key);
  if (hit) return hit;
  const r = await toDO(env, req, kind === 'pets' ? '/petimg' : '/itemimg', 'id=' + id);
  if (r.status === 200 || r.status === 404) {
    const res = new Response(r.body, r);
    ctx.waitUntil(cache.put(key, res.clone()));
    return res;
  }
  return r;
}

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
