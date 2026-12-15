// 量每種動作在 Durable Object 寫幾列（免費版每天 10 萬列）。用法：sh measure-writes.sh
const WK = 'http://127.0.0.1:8787', KEY = '0'.repeat(64);
const enc = encodeURIComponent, sleep = ms => new Promise(r => setTimeout(r, ms));
const st = async () => (await (await fetch(WK + '/api/__import', { method: 'POST', headers: { 'x-import-key': KEY }, body: '{"kind":"status"}' })).json()).today;
const imp = (kind, data) => fetch(WK + '/api/__import', { method: 'POST', headers: { 'x-import-key': KEY }, body: JSON.stringify({ kind, data }) }).then(r => r.json());
const out = [];
async function step(name, fn) { const a = (await st()).written; const info = await fn(); const b = (await st()).written; out.push([name, b - a - 0, info ?? '']); }
const get = p => fetch(WK + p).then(r => r.text().then(t => r.status));
await step('第一次 cron tick（成交、學韓文、提醒）', async () => (await fetch(WK + '/cdn-cgi/handler/scheduled?cron=*/10+*+*+*+*')).status);
await step('第二次 cron tick（沒有新成交）', async () => (await fetch(WK + '/cdn-cgi/handler/scheduled?cron=*/10+*+*+*+*')).status);
await step('查價 新關鍵字（存快取＋熱門）', () => get('/api/market.php?q=' + enc('硬皮靴')));
await step('查價 同一個（用快取，只記熱門）', () => get('/api/market.php?q=' + enc('硬皮靴')));
await sleep(21000);
await step('查價 重新整理（快取改寫＋熱門）', () => get('/api/market.php?q=' + enc('硬皮靴') + '&fresh=1'));
await step('成交查詢 新關鍵字', () => get('/api/history.php?q=' + enc('硬皮靴')));
await step('每日動態', () => get('/api/daily.php'));
await step('每日動態 第二次（快取）', () => get('/api/daily.php'));
const t0 = Math.floor(Date.now() / 1000) - 3 * 86400;
const rows = Array.from({ length: 1000 }, (_, i) => [900000000 + i, t0 + i, '測試品', 1, 100, 0]);
await step('搬 1000 筆成交（新的）', () => imp('records', { rows, lastId: 0 }).then(r => 'added ' + r.added));
await step('搬同樣 1000 筆（已存在）', () => imp('records', { rows, lastId: 0 }).then(r => 'added ' + r.added));
const old = Array.from({ length: 1000 }, (_, i) => [800000000 + i, t0 - 200 * 86400 + i, '測試舊', 1, 100, 0]);
await step('搬 1000 筆 200 天前的成交', () => imp('records', { rows: old, lastId: 0 }).then(r => 'added ' + r.added));
await step('每日排程（含刪 120 天前的 1000 筆）', async () => (await fetch(WK + '/cdn-cgi/handler/scheduled?cron=10+21+*+*+*')).status);
await step('每日排程 第二次（沒東西可刪）', async () => (await fetch(WK + '/cdn-cgi/handler/scheduled?cron=10+21+*+*+*')).status);
for (const [n, w, i] of out) console.log(`${String(w).padStart(6)} 列  ${n}  ${i}`);
console.log('今天合計：', JSON.stringify(await st()));
