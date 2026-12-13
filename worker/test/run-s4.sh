#!/bin/sh
# S4 本機測試：價格提醒 PHP vs Worker 比對、搬資料、價格提醒排程
# 需要 PHP 假官方 API 先在 127.0.0.1:8091 跑（php -S 127.0.0.1:8091 -t tools/mock）
T=$(cd "$(dirname "$0")" && pwd); W="$T/.."; R="$W/.."
powershell -NoProfile -ExecutionPolicy Bypass -File "$T/reset.ps1" >/dev/null
cp "$T/php-config.local.php" "$R/dist/api/config.local.php"
rm -rf "$R/dist/cache/alerts"
(cd "$T" && node fixture-server.mjs 8092 > "$T/fixture.log" 2>&1) &
(cd "$R" && php -S 127.0.0.1:8090 -t dist tools/router.php > "$T/php.log" 2>&1) &
(cd "$W" && WRANGLER_HIDE_BANNER=true WRANGLER_SEND_METRICS=false npx -y wrangler@4 dev --port 8787 --ip 127.0.0.1 --test-scheduled --show-interactive-dev-session=false > "$T/wrangler.log" 2>&1) &
for i in $(seq 1 60); do grep -q "Ready on" "$T/wrangler.log" 2>/dev/null && break; sleep 1; done
echo "== 價格提醒 PHP vs Worker =="
(cd "$T" && node alerts-compare.mjs)
rm -rf "$R/dist/cache/alerts"
echo; (cd "$T" && node import-test.mjs)
grep -E "價格提醒|成交|韓文|Error|error" "$T/wrangler.log" | tail -6
powershell -NoProfile -ExecutionPolicy Bypass -File "$T/reset.ps1" >/dev/null
rm -rf "$R/dist/cache/alerts"
