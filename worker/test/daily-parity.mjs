// 每日市場動態：同一批假成交紀錄（8 天）分別丟給 PHP daily_summary 和 Worker dailySummary，逐欄比對
// 用法：node daily-parity.mjs（需要 php 在 PATH；會暫時寫入 ../../dist/cache/records-parity/）
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dailySummary, twDay, twNoon } from '../src/records.js';

let seed = 12345;
const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
const names = ['水的水晶碎片', '[火的水晶碎片]', ' 硬皮靴 ', '年獸', '[風的水晶碎片] ', '地的水晶碎片', '魔石', '布', '麵包', '蘋果', '[魔石]', '藥草', '銅', '鐵'];
const day = '2026-12-10';
const byDay = {};
let id = 1000;
for (let i = 7; i >= 0; i--) {
  const d = twDay(twNoon(day) - i * 86400);
  const rows = [];
  const n = i === 0 ? 400 : 120 + Math.floor(rnd() * 80);
  for (let j = 0; j < n; j++) {
    const name = names[Math.floor(rnd() * rnd() * names.length)];
    const base = 100 + names.indexOf(name) * 37;
    const drift = i === 0 ? (names.indexOf(name) % 3 - 1) * 0.3 : 0;
    rows.push({ id: id++, t: twNoon(d) - 4 * 3600 + Math.floor(rnd() * 86000), n: name, q: 1 + Math.floor(rnd() * 20), p: Math.max(1, Math.round(base * (1 + drift + (rnd() - 0.5) * 0.2))), c: rnd() < 0.3 ? 1 : 0 });
  }
  rows.push({ ...rows[0] });   // 重複的 id 要被忽略
  byDay[d] = rows;
}
const dir = new URL('../../dist/cache/records-parity/', import.meta.url);
const dirPath = decodeURIComponent(dir.pathname).replace(/^\/([A-Z]:)/, '$1');
mkdirSync(dirPath + 'records', { recursive: true });
for (const [d, rows] of Object.entries(byDay)) writeFileSync(dirPath + `records/${d}.ndjson`, rows.map(r => JSON.stringify([r.id, r.t, r.n, r.q, r.p, r.c])).join('\n') + '\n');

const php = `<?php
$SC_CONFIG_OVERRIDE = true;
require ${JSON.stringify(decodeURIComponent(new URL('../../dist/api/_records.php', import.meta.url).pathname).replace(/^\/([A-Z]:)/, '$1'))};
$GLOBALS['SC_CONFIG']['cache_dir'] = ${JSON.stringify(dirPath)};
echo json_encode(daily_summary('${day}'), JSON_UNESCAPED_UNICODE);`;
writeFileSync(dirPath + 'h.php', php);
const P = JSON.parse(execFileSync('php', [dirPath + 'h.php'], { encoding: 'utf8' }));
const seen = d => { const s = new Set(); return (byDay[d] || []).filter(r => !s.has(r.id) && s.add(r.id)); };
const J = JSON.parse(JSON.stringify(dailySummary(day, seen, P.fetchedAt)));
rmSync(dirPath, { recursive: true, force: true });

let fields = 0; const diffs = [];
(function walk(a, b, p) {
  if (a && typeof a === 'object' && b && typeof b === 'object') { for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) walk(a[k], b[k], p + '.' + k); return; }
  fields++;
  if (!(a === b || (typeof a === 'number' && typeof b === 'number' && Math.abs(a - b) < 1e-9))) diffs.push(`${p}: PHP ${JSON.stringify(a)} / Worker ${JSON.stringify(b)}`);
})(P, J, '');
console.log(`daily_summary：${fields} 個欄位，${diffs.length} 處不同；熱門 ${P.hot.length}、漲 ${P.up.length}、跌 ${P.down.length}、交易 ${P.totals.trades}`);
diffs.slice(0, 20).forEach(d => console.log('  ' + d));
process.exit(diffs.length ? 1 : 0);
