// 排程上線（取代 SiteGround 時期「GitHub 每天台灣 00:10 重新建置」）：
// 部署時就先把「之後哪幾天網站內容會變」各建置一份：日期排在未來的心得、置頂到期隔天。
// 跟今天的 dist/ 不一樣的檔案放在 dist/__v/<日期>/，清單寫在 dist/__v/manifest.json；
// Worker 依台灣今天的日期，挑「日期 ≤ 今天」最新的那份來回應（worker/src/index.js 的 scheduled 頁面處理）。
// 新增的圖片這類二進位檔直接放進 dist/（網址沒有人知道，提早存在不影響）。
// 用法：node worker/scripts/schedule-variants.mjs（先跑過 node build.mjs）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseFrontMatter } from '../../tools/markdown.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const DIST = path.join(ROOT, 'dist');
const POSTS = path.join(ROOT, 'src', 'posts');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'starcg-variants-'));
const MAX_DATES = 12;   // 最多預先建置 12 個日期（每份約十幾秒）；更後面的等下次部署
const isDate = d => /^\d{4}-\d{2}-\d{2}$/.test(d || '');
const today = isDate(process.env.SV_TODAY) ? process.env.SV_TODAY : new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);   // SV_TODAY 只給本機測試用
const nextDay = d => { const t = new Date(d + 'T00:00:00Z'); t.setUTCDate(t.getUTCDate() + 1); return t.toISOString().slice(0, 10); };

// 1. 找出之後會變的日期
const dates = new Set();
for (const f of fs.existsSync(POSTS) ? fs.readdirSync(POSTS) : []) {
  if (!f.endsWith('.md') || f.startsWith('_')) continue;
  const { meta } = parseFrontMatter(fs.readFileSync(path.join(POSTS, f), 'utf8'));
  if (/^(true|yes|1)$/i.test(meta.draft || '')) continue;
  if (isDate(meta.date) && meta.date > today) dates.add(meta.date);                       // 心得上線那天
  if (isDate(meta.pinuntil) && nextDay(meta.pinuntil) > today) dates.add(nextDay(meta.pinuntil));   // 置頂到期隔天
}
const list = [...dates].sort().slice(0, MAX_DATES);

// 2. 每個日期各建置一份，和今天的比
const walk = (dir, base = dir, out = []) => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, base, out); else out.push(path.relative(base, p).split(path.sep).join('/'));
  }
  return out;
};
const SKIP = /^(api|cron|cache|__v)\//;
const TEXT = /\.(html|xml|json|txt|webmanifest|js|css)$/i;
// rss.xml 每次建置的 lastBuildDate 都不同，比較時忽略
const norm = (rel, buf) => (/\.xml$/i.test(rel) ? Buffer.from(buf.toString('utf8').replace(/<lastBuildDate>[^<]*<\/lastBuildDate>/g, '')) : buf);
const manifest = { built: today, dates: {} };
fs.rmSync(path.join(DIST, '__v'), { recursive: true, force: true });
for (const d of list) {
  const out = path.join(TMP, d);
  fs.rmSync(out, { recursive: true, force: true });
  const r = spawnSync('node', ['build.mjs', '--today=' + d, '--out=' + out], { cwd: ROOT, encoding: 'utf8' });
  if (r.status !== 0) { console.error(`✗ ${d} 建置失敗\n` + (r.stderr || r.stdout).slice(-800)); process.exit(1); }
  const files = [];
  let binNew = 0;
  for (const rel of walk(out)) {
    if (SKIP.test(rel)) continue;
    const a = path.join(DIST, rel), b = path.join(out, rel);
    const nb = fs.readFileSync(b);
    if (fs.existsSync(a) && norm(rel, fs.readFileSync(a)).equals(norm(rel, nb))) continue;
    if (!TEXT.test(rel) && !fs.existsSync(a)) { fs.mkdirSync(path.dirname(a), { recursive: true }); fs.copyFileSync(b, a); binNew++; if (process.env.SV_DEBUG && binNew <= 5) console.log('  新檔：' + rel); continue; }
    const dst = path.join(DIST, '__v', d, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(b, dst);
    files.push(rel);
  }
  manifest.dates[d] = files;
  console.log(`排程上線 ${d}：${files.length} 個頁面不同${binNew ? `，新增 ${binNew} 個圖片等檔案` : ''}`);
  fs.rmSync(out, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
fs.mkdirSync(path.join(DIST, '__v'), { recursive: true });
fs.writeFileSync(path.join(DIST, '__v', 'manifest.json'), JSON.stringify(manifest));
if (!list.length) console.log('排程上線：沒有排在未來的心得或置頂到期');
if (dates.size > MAX_DATES) console.log(`排程上線：還有 ${dates.size - MAX_DATES} 個更後面的日期，下次部署再建`);
