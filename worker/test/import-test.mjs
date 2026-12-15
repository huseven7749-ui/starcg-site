// 搬資料＋價格提醒排程的本機測試（假資料）：
// 1. 做一個長得像 SiteGround cache/ 的資料夾 → 用 scripts/import-sg.mjs 搬進本機 Worker → 檢查各 API 看得到
// 2. 同一份會員資料也放給 PHP → PHP 跑 cron/alerts.php、Worker 跑排程 → 比對兩邊記下的「目前最低價」
// 用法：node import-test.mjs（本機 Worker 8787 要用 --test-scheduled 起，PHP 網站 8090，假上游 8092）
import { mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const T = fileURLToPath(new URL('.', import.meta.url));
const R = fileURLToPath(new URL('../../', import.meta.url));
const WK = 'http://127.0.0.1:8787', PHP = 'http://127.0.0.1:8090';
const dir = join(T, 'fixtures', 'sg-cache');
rmSync(dir, { recursive: true, force: true });
for (const d of ['dict', 'records', 'alerts', 'stats']) mkdirSync(join(dir, d), { recursive: true });
const h = s => createHash('sha256').update('sc-alert|' + s).digest('hex');
const TOKEN = 'a'.repeat(48);

writeFileSync(join(dir, 'dict', 'ko.json'), JSON.stringify({ ids: { 9001: '測試甲' }, ko: { '테스트 갑': '測試甲', '테스트 을': '測試乙' }, zh: { '測試甲': '테스트 갑', '測試乙': '테스트 을' } }));
writeFileSync(join(dir, 'dict', 'learn.json'), JSON.stringify({ tried: { '偷竊之飾': 1797000000 } }));
const now = Math.floor(Date.now() / 1000);
writeFileSync(join(dir, 'hot.json'), JSON.stringify({ '測試熱門甲': { s: 50, t: now - 60 }, '測試熱門乙': { s: 20, t: now - 60 } }));
const rows = [];
for (let i = 0; i < 40; i++) rows.push([5000 + i, Date.UTC(2026, 11, 12, 4, i) / 1000, i % 2 ? '測試甲' : '[測試乙]', 1 + (i % 3), 100 + i, i % 4 === 0 ? 1 : 0]);
writeFileSync(join(dir, 'records', '2026-12-12.ndjson'), rows.map(r => JSON.stringify(r)).join('\n') + '\n' + JSON.stringify(rows[0]) + '\n壞掉的一行\n');
writeFileSync(join(dir, 'records', 'state.json'), JSON.stringify({ lastId: 5039, at: now - 100 }));
const members = {
  mem1aaaaaaaaaaaa: { code: h('c|TEST-TEST-TEST'), label: 'T1', created: now - 86400, items: [{ n: '水晶', max: 999999999, c: 0, x: 0 }, { n: '水的水晶碎片', max: 1, c: 0, x: 1 }, { n: '硬皮靴', max: 999999999, c: 1, x: 0 }],
    enabled: true, device: h('d|dev12345'), token: h('t|' + TOKEN), boundAt: now - 3600, email: 'test@example.com', discord: 'https://discord.com/api/webhooks/10000/xxxxxxxxxxxxxxxxxxxxxxxx' },
  mem2bbbbbbbbbbbb: { code: h('c|TEST-TEST-TES2'), label: 'T2', created: now - 86400, items: [{ n: '水晶', max: 5, c: 0, x: 0 }], enabled: false, email: '', discord: '' },
};
writeFileSync(join(dir, 'alerts', 'members.json'), JSON.stringify(members));
const seen = {}; for (let i = 0; i < 2000; i++) seen[i.toString(16).padStart(12, '0')] = i % 2 ? '2026-12-12' : '2026-12-11';
writeFileSync(join(dir, 'stats', 'stats.json'), JSON.stringify({ total: 12345, visitors: 2000, days: { '2026-12-11': 300, '2026-12-12': 400 }, uv: { '2026-12-11': 100, '2026-12-12': 120 }, online: {}, seen }));

// 1. 搬資料
console.log('== 搬資料 ==');
console.log(execFileSync('node', [join(T, '..', 'scripts', 'import-sg.mjs'), dir, WK], { encoding: 'utf8', env: { ...process.env, IMPORT_KEY: '0'.repeat(64) } }));
const checks = [];
const get = async p => (await fetch(WK + p, { headers: { 'User-Agent': 'import-test' } })).json();
const d = await get('/api/dict.php');
checks.push(['中韓對照有搬過來的', d.zh?.['測試甲'] === '테스트 갑']);
const hot = await get('/api/hot.php');
checks.push(['熱門搜尋第一名是搬過來的', hot.items?.[0] === '測試熱門甲']);
const day = await get('/api/daily.php?day=2026-12-12');
checks.push([`2026-12-12 每日動態：${day.totals?.trades} 筆（應為 40）`, day.totals?.trades === 40]);
const st = await get('/api/stats.php?c=importtest01');
checks.push([`瀏覽統計總數 ${st.total}（應為 12345）`, st.total === 12345]);
checks.push([`訪客數 ${st.visitors}（應為 2001：搬來的 2000＋剛剛這一位）`, st.visitors === 2001]);
const bad = await fetch(WK + '/api/__import', { method: 'POST', headers: { 'x-import-key': 'wrong' }, body: '{"kind":"status"}' });
checks.push([`金鑰錯 → ${bad.status}（應為 404）`, bad.status === 404]);
// 再搬一次：不會重複
const again = execFileSync('node', [join(T, '..', 'scripts', 'import-sg.mjs'), dir, WK], { encoding: 'utf8', env: { ...process.env, IMPORT_KEY: '0'.repeat(64) } });
checks.push(['再搬一次成交新增 0 筆', /新增 0 筆/.test(again)]);

// 2. 價格提醒排程：同一份會員資料給 PHP
console.log('== 價格提醒排程 ==');
mkdirSync(join(R, 'dist', 'cache', 'alerts'), { recursive: true });
writeFileSync(join(R, 'dist', 'cache', 'alerts', 'members.json'), JSON.stringify(members));
console.log('PHP：' + execFileSync('php', [join(R, 'dist', 'cron', 'alerts.php')], { encoding: 'utf8' }).trim());
await fetch(WK + '/cdn-cgi/handler/scheduled?cron=*/10+*+*+*+*');
const me = async base => (await (await fetch(base + '/api/alerts.php', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'me', token: TOKEN }) })).json()).me;
const a = await me(PHP), b = await me(WK);
const strip = m => JSON.stringify(Object.fromEntries(Object.entries(m?.last ?? {}).map(([k, v]) => [k, { p: v.p, c: v.c, nm: v.nm }])));
console.log('PHP    last：' + strip(a));
console.log('Worker last：' + strip(b));
checks.push(['兩邊記下的目前最低價一樣', strip(a) === strip(b) && strip(a) !== '{}']);
checks.push(['兩邊都有更新檢查時間', a?.checkedAt > 0 && b?.checkedAt > 0]);
const pm = JSON.parse(readFileSync(join(R, 'dist', 'cache', 'alerts', 'members.json'), 'utf8'));
checks.push(['PHP 沒送出通知（測試環境不寄信）', !pm.mem1aaaaaaaaaaaa.sent]);

console.log('\n== 檢查 ==');
for (const [n, ok] of checks) console.log(`${ok ? '✓' : '✗'} ${n}`);
console.log(`${checks.filter(c => c[1]).length} / ${checks.length} 通過`);
rmSync(dir, { recursive: true, force: true });
