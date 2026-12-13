// 部署前整理 dist/：不上傳 PHP、排程、快取，並把 .htaccess 的標頭規則寫成 _headers
import { writeFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
const dist = fileURLToPath(new URL('../../dist/', import.meta.url));
if (!existsSync(dist + 'index.html')) { console.error('找不到 dist/，先跑 node build.mjs'); process.exit(1); }
writeFileSync(dist + '.assetsignore', ['api/', 'cron/', 'cache/', '.htaccess', '_worker.js', '*.php', '*.prev', '*.lock', '*.tmp', '*.log', '*.md', '*.mjs', '*.py', 'data/pets.seed.json', ''].join('\n'));
writeFileSync(dist + '_headers', `/*
  X-Content-Type-Options: nosniff
  Referrer-Policy: strict-origin-when-cross-origin
  X-Frame-Options: SAMEORIGIN
  Permissions-Policy: camera=(), microphone=(), geolocation=(), interest-cohort=()
  Strict-Transport-Security: max-age=31536000
/assets/*
  Cache-Control: public, max-age=31536000, immutable
/icons/*
  Cache-Control: public, max-age=2592000
/img/*
  Cache-Control: public, max-age=2592000
/sw.js
  Cache-Control: no-cache
  Service-Worker-Allowed: /
/data/pets.json
  Cache-Control: public, max-age=3600, stale-while-revalidate=86400
`);
console.log('dist/ 已整理：.assetsignore、_headers');
