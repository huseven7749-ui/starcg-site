// 測試用上游：錄好的真官方回應（fixtures/）優先，沒有的轉給 PHP 假官方 API（tools/mock，127.0.0.1:8091）
// 錄好的資料把 totalFiltered 限制在 2 頁，免得去要沒錄的頁
import http from 'node:http';
import { readFileSync, existsSync, appendFileSync } from 'node:fs';
const PORT = Number(process.argv[2] || 8092);
const memo = new Map();   // 假官方 API 的攤位到期時間是照當下時間算的：同一個網址在一次測試裡固定回同一份，PHP 和 Worker 才看到一樣的資料
http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const path = u.pathname.replace(/^\//, '');
  const g = k => u.searchParams.get(k) ?? '';
  appendFileSync('fixture-hits.log', req.url + '\n');
  // 模擬官方限流：「忙碌」一律回 503 service_busy（建議等 2 秒），「限流」一律回 429（建議等 10 秒 → 全站冷卻）
  if (g('search') === '忙碌' || g('search') === '限流') {
    const busy = g('search') === '忙碌';
    res.writeHead(busy ? 503 : 429, { 'Content-Type': 'application/json; charset=utf-8', 'Retry-After': busy ? '2' : '10' });
    return res.end(JSON.stringify({ status: 'error', error: busy ? 'service_busy' : 'rate_limited', message: 'mock', retry_after: busy ? 2 : 10 }));
  }
  if (path === 'market.php' || path === 'marketrecord.php') {
    const key = [path, g('type'), g('search'), g('page'), g('lang') || 'zh', path === 'marketrecord.php' ? g('range') : ''].join('|');
    const file = 'fixtures/' + Buffer.from(key).toString('base64url') + '.json';
    if (existsSync(file)) {
      const d = JSON.parse(readFileSync(file, 'utf8'));
      const per = Number(d.perPage) || 20;
      if (Number(d.totalFiltered) > per * 2) d.totalFiltered = per * 2;
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify(d));
    }
  }
  try {
    if (!memo.has(req.url)) {
      const r = await fetch('http://127.0.0.1:8091' + req.url);
      memo.set(req.url, { status: r.status, ct: r.headers.get('content-type') || 'application/octet-stream', buf: Buffer.from(await r.arrayBuffer()) });
    }
    const m = memo.get(req.url);
    res.writeHead(m.status, { 'Content-Type': m.ct });
    res.end(m.buf);
  } catch (e) { res.writeHead(502); res.end('mock down'); }
}).listen(PORT, '127.0.0.1', () => console.log('fixture server on', PORT));
