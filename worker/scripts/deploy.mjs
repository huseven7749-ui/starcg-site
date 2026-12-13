// 部署 starcg.online（Cloudflare Worker）：單元測試 → 建置 → 準備靜態檔 → wrangler deploy
// 用這台電腦已登入的 wrangler（帳號 aajiace2），不需要 API Token，也不經過 GitHub。
// 用法（在倉庫根目錄）：node worker/scripts/deploy.mjs [--dry-run]
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const W = fileURLToPath(new URL('../', import.meta.url));
const dry = process.argv.includes('--dry-run');
const run = (label, cmd, args, cwd) => {
  console.log(`\n▶ ${label}`);
  const r = spawnSync(cmd, args, { cwd, stdio: 'inherit', shell: process.platform === 'win32', env: { ...process.env, WRANGLER_HIDE_BANNER: 'true', WRANGLER_SEND_METRICS: 'false' } });
  if (r.status !== 0) { console.log(`✗ ${label}失敗，停止部署`); process.exit(r.status || 1); }
};
run('單元測試', 'node', ['tests/unit.mjs'], ROOT);
run('建置', 'node', ['build.mjs'], ROOT);   // 不帶參數就是 GitHub 部署用的同一組預設值（贊助、影片、Naver 驗證碼都在 build.mjs 裡）
run('排程上線：預先建置之後會變的日期', 'node', ['worker/scripts/schedule-variants.mjs'], ROOT);
run('準備靜態檔（_headers、.assetsignore）', 'node', ['scripts/prep-assets.mjs'], W);
run(dry ? '試部署（不上線）' : '部署到 Cloudflare', 'npx', ['-y', 'wrangler@4', 'deploy', ...(dry ? ['--dry-run'] : [])], W);
console.log(dry ? '\n✓ 試部署完成（沒有上線）' : '\n✓ 部署完成');
