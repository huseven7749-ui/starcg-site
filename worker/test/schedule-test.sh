#!/bin/sh
# 排程上線本機測試：假裝「昨天部署」，一篇心得排今天、一篇排明天 → 今天那篇要出現、明天那篇不能出現
T0=$(cd "$(dirname "$0")" && pwd); W="$T0/.."; R="$W/.."
Y=$(node -e "console.log(new Date(Date.now()+8*3600e3-86400e3).toISOString().slice(0,10))")
D=$(node -e "console.log(new Date(Date.now()+8*3600e3).toISOString().slice(0,10))")
M=$(node -e "console.log(new Date(Date.now()+8*3600e3+86400e3).toISOString().slice(0,10))")
P="$R/src/posts"
printf -- "---\ntitle: 排程測試今天\ndate: $D\ndesc: 測試\ntags: 測試\n---\n今天上線的測試文章。\n" > "$P/zz-schedule-today.md"
printf -- "---\ntitle: 排程測試明天\ndate: $M\ndesc: 測試\ntags: 測試\n---\n明天才上線的測試文章。\n" > "$P/zz-schedule-tomorrow.md"
(cd "$R" && node build.mjs --today=$Y > /dev/null && SV_TODAY=$Y node worker/scripts/schedule-variants.mjs && cd worker && node scripts/prep-assets.mjs > /dev/null)
rm -f "$P/zz-schedule-today.md" "$P/zz-schedule-tomorrow.md"
powershell -NoProfile -ExecutionPolicy Bypass -File "$T0/reset.ps1" >/dev/null
(cd "$W" && WRANGLER_HIDE_BANNER=true WRANGLER_SEND_METRICS=false npx -y wrangler@4 dev --port 8787 --ip 127.0.0.1 --show-interactive-dev-session=false > "$T0/wrangler.log" 2>&1) &
for i in $(seq 1 60); do grep -q "Ready on" "$T0/wrangler.log" 2>/dev/null && break; sleep 1; done
B=http://127.0.0.1:8787
chk() { if [ "$2" = "$3" ]; then echo "✓ $1（$3）"; else echo "✗ $1：應為 $2，實際 $3"; fi; }
code() { curl -s -o /dev/null -w "%{http_code}" "$B$1"; }
chk "今天的心得頁" 200 $(code /posts/zz-schedule-today/)
chk "明天的心得頁" 404 $(code /posts/zz-schedule-tomorrow/)
chk "沒有斜線轉到有斜線" 307 $(code /posts/zz-schedule-today)
chk "心得列表有今天那篇" 1 $(curl -s $B/posts/ | grep -c "zz-schedule-today/")
chk "心得列表沒有明天那篇" 0 $(curl -s $B/posts/ | grep -c "zz-schedule-tomorrow")
chk "sitemap 有今天那篇" 1 $(curl -s $B/sitemap.xml | grep -c "zz-schedule-today/" | sed 's/[2-9]/1/')
chk "sitemap 沒有明天那篇" 0 $(curl -s $B/sitemap.xml | grep -c "zz-schedule-tomorrow")
chk "預先建好的版本不能直接看（manifest）" 404 $(code /__v/manifest.json)
chk "預先建好的版本不能直接看（明天）" 404 $(code /__v/$M/posts/zz-schedule-tomorrow/)
chk "首頁" 200 $(code /)
chk "韓文首頁" 200 $(code /ko/)
chk "CSS 等靜態檔照常" 200 $(code "$(grep -oE '/assets/css/[^"]+\.css' "$R/dist/index.html" | head -1)")
chk "API 照常" 200 $(code /api/hot.php)
chk "不存在的頁面" 404 $(code /no-such-page/)
powershell -NoProfile -ExecutionPolicy Bypass -File "$T0/reset.ps1" >/dev/null
(cd "$R" && node build.mjs > /dev/null && node worker/scripts/schedule-variants.mjs && cd worker && node scripts/prep-assets.mjs > /dev/null)
