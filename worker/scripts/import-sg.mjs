// 一次性搬資料：把從 SiteGround 下載的 cache 資料夾搬進 Worker（中韓對照、學韓文紀錄、熱門搜尋、成交紀錄、價格提醒會員、瀏覽統計）
// 只印數量，不印內容（會員資料有 Email、Discord Webhook）。
//
// 用法（在 worker/ 底下）：
//   node scripts/import-sg.mjs --setup                 產生一次性的搬資料金鑰，存到 worker/.import-key，並設成 Worker secret IMPORT_KEY（不印出）
//   node scripts/import-sg.mjs <cache 資料夾> [網址] [--days N]   搬資料（網址預設 https://starcg.tseklegit.workers.dev）
//        --days N：成交只搬最近 N 天（切換當天用 --days 14 補差額就好：Worker 自己的排程一直在收，只缺停擺那幾小時）
//        每天的寫入額度：Worker 寫到 4 萬列就回「budget」，這裡會停下來，明天再跑同一個指令接著搬（重搬不會重複）
//   node scripts/import-sg.mjs --status [網址]          只看 Worker 上現在有多少資料
//   node scripts/import-sg.mjs --admin-key <cache 資料夾>   把 alerts/admin.key 設成 Worker secret ALERT_ADMIN_KEY（不印出）
//   node scripts/import-sg.mjs --remove                搬完後刪掉 Worker secret IMPORT_KEY 和本機的 .import-key
import { readFileSync, writeFileSync, existsSync, readdirSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const W = fileURLToPath(new URL('..', import.meta.url));
const KEYFILE = join(W, '.import-key');
const DEFAULT_BASE = 'https://starcg.tseklegit.workers.dev';
const args = process.argv.slice(2);

function wranglerSecret(cmd, name, value) {
  const r = spawnSync('npx', ['-y', 'wrangler@4', 'secret', cmd, name], { cwd: W, input: value ?? 'y\n', encoding: 'utf8', shell: true, env: { ...process.env, WRANGLER_HIDE_BANNER: 'true' } });
  const ok = r.status === 0;
  console.log(`${cmd === 'put' ? '設定' : '刪除'} Worker secret ${name}：${ok ? '完成' : '失敗'}`);
  if (!ok) console.log((r.stderr || r.stdout || '').split('\n').filter(l => !/token/i.test(l)).slice(-5).join('\n'));
  return ok;
}
const readJson = f => { try { return JSON.parse(readFileSync(f, 'utf8').replace(/^﻿/, '')); } catch { return null; } };

if (args[0] === '--setup') {
  const key = randomBytes(32).toString('hex');
  writeFileSync(KEYFILE, key);
  wranglerSecret('put', 'IMPORT_KEY', key);
  process.exit(0);
}
if (args[0] === '--remove') {
  wranglerSecret('delete', 'IMPORT_KEY');
  if (existsSync(KEYFILE)) rmSync(KEYFILE);
  console.log('本機 .import-key 已刪除');
  process.exit(0);
}
if (args[0] === '--admin-key') {
  const f = join(args[1] || '', 'alerts', 'admin.key');
  const k = existsSync(f) ? readFileSync(f, 'utf8').trim() : '';
  if (k.length < 12) { console.log('找不到 alerts/admin.key（或太短），沒有設定'); process.exit(1); }
  wranglerSecret('put', 'ALERT_ADMIN_KEY', k);
  process.exit(0);
}

const KEY = process.env.IMPORT_KEY || (existsSync(KEYFILE) ? readFileSync(KEYFILE, 'utf8').trim() : '');
if (!KEY) { console.log('沒有搬資料金鑰：先跑 node scripts/import-sg.mjs --setup'); process.exit(1); }
async function post(base, kind, data) {
  const r = await fetch(base.replace(/\/+$/, '') + '/api/__import', { method: 'POST', headers: { 'x-import-key': KEY, 'Content-Type': 'application/json' }, body: JSON.stringify({ kind, data }) });
  const t = await r.text();
  try { return JSON.parse(t); } catch { return { ok: false, error: `HTTP ${r.status}` }; }
}
async function status(base) {
  console.log('Worker 上的資料：');
  console.log('  官方連線：', JSON.stringify(await post(base, 'status')));
  console.log('  瀏覽統計：', JSON.stringify(await post(base, 'stats-status')));
}

if (args[0] === '--status') { await status(args[1] || DEFAULT_BASE); process.exit(0); }

if (args[0] === '--took') {   // --took <從幾點（台灣時間 ISO）> [到幾點]：真實查詢的耗時分布
  const from = Date.parse(args[1] + '+08:00') / 1000, to = args[2] ? Date.parse(args[2] + '+08:00') / 1000 : Infinity;
  const r = await post(DEFAULT_BASE, 'took', from);
  const show = (n, x) => { const t = x.map(a => a[2] / 1000).sort((a, b) => a - b), q = p => t[Math.min(t.length - 1, Math.floor(t.length * p))];
    console.log(t.length ? `${n}：${t.length} 筆 中位 ${q(.5).toFixed(1)}s 75% ${q(.75).toFixed(1)}s 90% ${q(.9).toFixed(1)}s 最慢 ${t.at(-1).toFixed(1)}s 不完整 ${x.filter(a => a[4] > 0).length}` : `${n}：無`); };
  if (!r.ok) { console.log('失敗', r.error); process.exit(1); }
  const R = r.rows.filter(a => a[1] >= from && a[1] < to), m = R.filter(a => a[0] === 'market');
  show('查價', m); show('  1 頁', m.filter(a => a[3] + a[4] <= 1)); show('  2～4 頁', m.filter(a => a[3] + a[4] > 1 && a[3] + a[4] < 5)); show('  5 頁以上', m.filter(a => a[3] + a[4] >= 5)); show('成交紀錄', R.filter(a => a[0] === 'history')); show('只查道具（價格提醒排程為主）', R.filter(a => a[0] === 'alert'));
  process.exit(0);
}

const di = args.indexOf('--days');
const DAYS = di >= 0 ? Number(args.splice(di, 2)[1]) : 0;
const dir = args[0];
const base = args[1] || DEFAULT_BASE;
if (!dir || !existsSync(dir)) { console.log('找不到 cache 資料夾：' + dir); process.exit(1); }
console.log('搬到：' + base);

// 1. 中韓對照
const dict = readJson(join(dir, 'dict', 'ko.json'));
if (dict) {
  const n = k => Object.keys(dict[k] ?? {}).length;
  console.log(`中韓對照（ids ${n('ids')}、ko ${n('ko')}、zh ${n('zh')}）→`, JSON.stringify(await post(base, 'dict', dict)));
} else console.log('中韓對照：沒有 dict/ko.json，略過');

// 2. 學韓文紀錄
const learn = readJson(join(dir, 'dict', 'learn.json'));
if (learn?.tried) console.log(`學韓文紀錄（${Object.keys(learn.tried).length} 個）→`, JSON.stringify(await post(base, 'learn', learn)));
else console.log('學韓文紀錄：沒有 dict/learn.json，略過');

// 3. 熱門搜尋
const hot = readJson(join(dir, 'hot.json'));
if (hot) console.log(`熱門搜尋（${Object.keys(hot).length} 個）→`, JSON.stringify(await post(base, 'hot', hot)));
else console.log('熱門搜尋：沒有 hot.json，略過');

// 4. 成交紀錄（一天一個 ndjson，分批送）
const rdir = join(dir, 'records');
if (existsSync(rdir)) {
  const state = readJson(join(rdir, 'state.json')) ?? {};
  const since = DAYS > 0 ? new Date(Date.now() + 8 * 3600e3 - (DAYS - 1) * 86400e3).toISOString().slice(0, 10) : '';
  const files = readdirSync(rdir).filter(f => /^\d{4}-\d\d-\d\d\.ndjson$/.test(f) && f.slice(0, 10) >= since).sort();
  let stopped = false;
  let rows = [], total = 0, added = 0, bad = 0;
  const flush = async () => {
    if (!rows.length || stopped) { rows = []; return; }
    const r = await post(base, 'records', { rows, lastId: Number(state.lastId) || 0 });
    if (r.error === 'budget') { stopped = true; console.log(`  今天的寫入額度用到 ${r.written} 列，先停。明天台灣 08:00 以後再執行同一個指令，會接著搬（已搬的會略過）`); }
    else if (!r.ok) console.log('  一批失敗：', JSON.stringify(r));
    added += r.added || 0; rows = [];
  };
  for (const f of files) {
    for (const line of readFileSync(join(rdir, f), 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try { const r = JSON.parse(line); if (Array.isArray(r) && r.length >= 6) { rows.push(r); total++; } else bad++; } catch { bad++; }
      if (rows.length >= 1000) await flush();
    }
  }
  await flush();
  console.log(`成交紀錄${stopped ? '（沒搬完）' : ''}：${files.length} 天（${files[0] ?? '-'}～${files.at(-1) ?? '-'}），讀到 ${total} 筆，新增 ${added} 筆，壞掉的行 ${bad}，SiteGround 最新 id ${state.lastId ?? '-'}`);
} else console.log('成交紀錄：沒有 records/，略過');

// 5. 價格提醒會員（只印人數）
const members = readJson(join(dir, 'alerts', 'members.json'));
if (members && typeof members === 'object' && !Array.isArray(members)) {
  const ms = Object.values(members);
  console.log(`價格提醒會員（${ms.length} 位，其中 ${ms.filter(m => m?.email).length} 位填了 Email、${ms.filter(m => m?.discord).length} 位填了 Discord）→`, JSON.stringify(await post(base, 'members', members)));
} else console.log('價格提醒會員：沒有 alerts/members.json，略過');

// 6. 瀏覽統計（seen 可能上萬筆，分批送）
const st = readJson(join(dir, 'stats', 'stats.json'));
if (st) {
  const seen = Object.entries(st.seen ?? {});
  const first = await post(base, 'stats', { total: st.total, visitors: st.visitors, days: st.days ?? {}, uv: st.uv ?? {}, seen: Object.fromEntries(seen.slice(0, 1500)) });
  let ok = first.ok;
  for (let i = 1500; i < seen.length; i += 1500) { const r = await post(base, 'stats', { seen: Object.fromEntries(seen.slice(i, i + 1500)) }); ok &&= r.ok; }
  console.log(`瀏覽統計（總瀏覽 ${st.total}、訪客 ${st.visitors}、${Object.keys(st.days ?? {}).length} 天、${seen.length} 個訪客代碼）→ ${ok ? '完成' : '有失敗'}`);
} else console.log('瀏覽統計：沒有 stats/stats.json，略過');

await status(base);
