// PHP 版 vs Worker 版逐欄比對：同一串查詢輪流打兩邊（上游都是 fixture-server），比 HTTP 狀態、Content-Type、Cache-Control 和 JSON 每一個欄位
// 用法：node compare.mjs [PHP 網址] [Worker 網址]
import { writeFileSync } from 'node:fs';
const PHP = process.argv[2] || 'http://127.0.0.1:8090';
const WK = process.argv[3] || 'http://127.0.0.1:8787';
const VOLATILE = new Set(['fetchedAt', 'tookMs', 'age', 'now', 'ago']);   // 每次都不一樣的時間欄位，不比

const enc = encodeURIComponent;
const cases = [
  ['market', 'M1 一般關鍵字', '/api/market.php?q=' + enc('硬皮靴')],
  ['market', 'M2 同一查詢第二次（快取）', '/api/market.php?q=' + enc('硬皮靴')],
  ['market', 'M3 完整名稱', '/api/market.php?exact=1&q=' + enc('水的水晶碎片')],
  ['market', 'M4 第 2 頁官方壞掉（重試後標示不完整）', '/api/market.php?q=' + enc('碎片')],
  ['market', 'M5 官方整個壞掉', '/api/market.php?q=' + enc('壞掉')],
  ['market', 'M6 沒給關鍵字', '/api/market.php?q='],
  ['market', 'M7 寵物全攤位瀏覽（真官方資料）', '/api/market.php?type=pet&q='],
  ['market', 'M8 水晶（真官方資料，新格式）', '/api/market.php?q=' + enc('水晶')],
  ['market', 'M9 水晶 韓文站（真官方資料，中韓配對）', '/api/market.php?lang=ko&q=' + enc('水晶')],
  ['market', 'M10 韓文關鍵字', '/api/market.php?lang=ko&q=' + enc('물의 수정 조각')],
  ['market', 'M11 全形括號', '/api/market.php?q=' + enc('【硬皮靴】')],
  ['market', 'M12 寵物關鍵字', '/api/market.php?type=pet&q=' + enc('年獸')],
  ['market', 'M13 寵物瀏覽 韓文站（真官方資料）', '/api/market.php?type=pet&lang=ko&q='],
  ['market', 'M14 重新整理（fresh=1，20 秒內）', '/api/market.php?fresh=1&q=' + enc('硬皮靴')],
  ['market', 'M15 type 亂填、關鍵字超過 40 字', '/api/market.php?type=zzz&q=' + enc('硬皮靴'.repeat(20))],
  ['history', 'H1 成交 一般', '/api/history.php?q=' + enc('硬皮靴')],
  ['history', 'H2 水晶（真官方資料）', '/api/history.php?pages=2&q=' + enc('水晶')],
  ['history', 'H3 水晶 韓文站（真官方資料）', '/api/history.php?pages=2&lang=ko&q=' + enc('水晶')],
  ['history', 'H4 少抓一頁時沿用多頁快取', '/api/history.php?pages=1&q=' + enc('硬皮靴')],
  ['history', 'H5 寵物 7 天', '/api/history.php?type=pet&range=7d&q=' + enc('年獸')],
  ['history', 'H6 沒給關鍵字', '/api/history.php?q='],
  ['history', 'H7 pages 亂填', '/api/history.php?pages=abc&q=' + enc('硬皮靴')],
  ['history', 'H8 range 亂填', '/api/history.php?range=1y&q=' + enc('皮靴')],
  ['history', 'H9 韓文關鍵字', '/api/history.php?lang=ko&q=' + enc('가죽 부츠')],
  ['batch', 'B1 三個名稱', '/api/batch.php?type=item&' + ['水的水晶碎片', '硬皮靴', '年獸'].map(n => 'n[]=' + enc(n)).join('&')],
  ['batch', 'B2 同一批第二次（快取）', '/api/batch.php?type=item&' + ['水的水晶碎片', '硬皮靴', '年獸'].map(n => 'n[]=' + enc(n)).join('&')],
  ['batch', 'B3 真官方資料＋部分失敗', '/api/batch.php?' + ['水晶', '碎片', '壞掉'].map(n => 'n[]=' + enc(n)).join('&')],
  ['batch', 'B4 超過 30 個', '/api/batch.php?' + Array.from({ length: 31 }, (_, i) => 'n[]=x' + i).join('&')],
  ['batch', 'B5 沒給名稱', '/api/batch.php'],
  ['batch', 'B6 韓文站', '/api/batch.php?lang=ko&n[]=' + enc('硬皮靴') + '&n[]=' + enc('火的水晶碎片')],
  ['batch', 'B7 單一名稱（n=，不是 n[]=）', '/api/batch.php?n=' + enc('硬皮靴')],
  ['batch', 'B8 全部失敗', '/api/batch.php?n[]=' + enc('壞掉')],
  ['hot', 'T1 熱門搜尋', '/api/hot.php'],
  ['hot', 'T2 熱門搜尋 韓文站', '/api/hot.php?lang=ko'],
  ['dict', 'D1 中韓對照', '/api/dict.php'],
  ['status', 'S1 最近一小時失敗統計', '/api/status.php'],
  ['daily', 'Y1 每日市場動態（順便收最新 2 頁成交）', '/api/daily.php'],
  ['daily', 'Y2 每日市場動態 韓文站', '/api/daily.php?lang=ko'],
  ['daily', 'Y3 日期亂填（改回今天）', '/api/daily.php?day=1999-01-01'],
  ['pets', 'P1 寵物圖鑑', '/api/pets.php'],
  ['stats', 'V1 瀏覽人數（開新頁）', '/api/stats.php?c=abcdef1234&v=1'],
  ['stats', 'V2 心跳', '/api/stats.php?c=abcdef1234'],
  ['stats', 'V3 代碼不合法（不計）', '/api/stats.php?c=x&v=1'],
  ['fx', 'F1 匯率', '/api/fx.php'],
  ['market', 'M16 官方一直回 503 忙碌（等 2 秒重試，最後放棄）', '/api/market.php?q=' + enc('忙碌')],
  ['market', 'M17 官方回 429 要等 10 秒（全站冷卻）', '/api/market.php?q=' + enc('限流')],
  ['market', 'M18 冷卻中查別的（直接回 503，不打官方）', '/api/market.php?q=' + enc('皮靴')],
  ['status', 'S2 限流後的失敗統計', '/api/status.php'],
];

function diff(a, b, path, out, cnt) {
  if (a && typeof a === 'object' && b && typeof b === 'object' && Array.isArray(a) === Array.isArray(b)) {
    if (Array.isArray(a)) {
      if (a.length !== b.length) out.push(`${path}: 陣列長度 PHP ${a.length} / Worker ${b.length}`);
      for (let i = 0; i < Math.min(a.length, b.length); i++) diff(a[i], b[i], `${path}[${i}]`, out, cnt);
      return;
    }
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    for (const k of keys) {
      if (VOLATILE.has(k)) continue;
      if (!(k in a)) { out.push(`${path}.${k}: PHP 沒有，Worker = ${JSON.stringify(b[k]).slice(0, 80)}`); continue; }
      if (!(k in b)) { out.push(`${path}.${k}: Worker 沒有，PHP = ${JSON.stringify(a[k]).slice(0, 80)}`); continue; }
      diff(a[k], b[k], `${path}.${k}`, out, cnt);
    }
    return;
  }
  cnt.n++;
  if (a !== b) out.push(`${path}: PHP ${JSON.stringify(a)?.slice(0, 80)} / Worker ${JSON.stringify(b)?.slice(0, 80)}`);
}

async function get(base, p) {
  const r = await fetch(base + p, { headers: { 'User-Agent': 'compare-test' } });
  const txt = await r.text();
  let json = null; try { json = JSON.parse(txt); } catch {}
  return { status: r.status, ct: r.headers.get('content-type'), cc: r.headers.get('cache-control'), etag: r.headers.get('etag'), json, txt };
}

const rows = [];
for (const [ep, name, p] of cases) {
  const a = await get(PHP, p);
  const b = await get(WK, p);
  const out = [], cnt = { n: 0 };
  for (const [k, l] of [['status', 'HTTP 狀態'], ['ct', 'Content-Type'], ['cc', 'Cache-Control']]) { cnt.n++; if (a[k] !== b[k]) out.push(`${l}: PHP ${a[k]} / Worker ${b[k]}`); }
  if (a.json === null || b.json === null) { cnt.n++; if (a.txt !== b.txt) out.push(`內容不是 JSON：PHP ${a.txt.slice(0, 60)} / Worker ${b.txt.slice(0, 60)}`); }
  else diff(a.json, b.json, '', out, cnt);
  // 304：帶上剛拿到的 ETag 再要一次
  let n304 = '';
  if (b.status === 200 && b.etag && ep !== 'batch' && ep !== 'stats') {   // stats 每打一次就記一次，不重打
    const r = await fetch(WK + p, { headers: { 'If-None-Match': b.etag } });
    n304 = r.status === 304 ? '304 正常' : `回 ${r.status}`;
  }
  const s = a.json ? `PHP ${a.status}${a.json.items ? ` 道具${a.json.items.length}` : ''}${a.json.pets ? ` 寵物${a.json.pets.length}` : ''}${a.json.logs ? ` 成交${a.json.logs.length}` : ''}` : `PHP ${a.status}`;
  if (process.env.DICT_TRACE) {
    const da = (await get(PHP, '/api/dict.php')).json?.zh ?? {}, db = (await get(WK, '/api/dict.php')).json?.zh ?? {};
    const bad = [...new Set([...Object.keys(da), ...Object.keys(db)])].filter(k => da[k] !== db[k]);
    if (bad.length) console.log('    [字典分歧] ' + bad.slice(0, 6).map(k => k + ': PHP ' + da[k] + ' / Worker ' + db[k]).join('；'));
  }
  rows.push({ ep, name, fields: cnt.n, diffs: out, summary: s, n304 });
  console.log(`${out.length ? '✗' : '✓'} ${name}（${cnt.n} 欄，${s}${n304 ? '，' + n304 : ''}）`);
  for (const d of out.slice(0, 12)) console.log('    ' + d);
  if (out.length > 12) console.log(`    …共 ${out.length} 處不同`);
}
writeFileSync('compare-result.json', JSON.stringify(rows, null, 1));
const byEp = {};
for (const r of rows) { const e = byEp[r.ep] ??= { cases: 0, fields: 0, diffs: 0 }; e.cases++; e.fields += r.fields; e.diffs += r.diffs.length; }
console.log('\n總計'); for (const [k, v] of Object.entries(byEp)) console.log(`${k}: ${v.cases} 個情境、${v.fields} 個欄位、${v.diffs} 處不同`);
