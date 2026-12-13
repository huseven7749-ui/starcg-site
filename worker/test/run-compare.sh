#!/bin/sh
# 一次跑完：清空狀態 → 起假上游、PHP 網站、wrangler dev → 比對 → 全部關掉
# 需要 PHP 假官方 API 先在 127.0.0.1:8091 跑（php -S 127.0.0.1:8091 -t tools/mock）
T=$(cd "$(dirname "$0")" && pwd); W="$T/.."; R="$W/.."
powershell -NoProfile -ExecutionPolicy Bypass -File "$T/reset.ps1" >/dev/null
cp "$T/php-config.local.php" "$R/dist/api/config.local.php"
LOG=${LOGDIR:-$T}
(cd "$T" && node fixture-server.mjs 8092 > "$LOG/fixture.log" 2>&1) &
(cd "$R" && php -S 127.0.0.1:8090 -t dist tools/router.php > "$LOG/php.log" 2>&1) &
(cd "$W" && WRANGLER_HIDE_BANNER=true WRANGLER_SEND_METRICS=false npx -y wrangler@4 dev --port 8787 --ip 127.0.0.1 --test-scheduled --show-interactive-dev-session=false > "$LOG/wrangler.log" 2>&1) &
for i in $(seq 1 60); do grep -q "Ready on" "$LOG/wrangler.log" 2>/dev/null && break; sleep 1; done
(cd "$T" && node compare.mjs "$@")
# 排程：每 10 分鐘那一個、每天那一個，各跑一次，印出 Durable Object 回的結果
echo; echo "== 排程測試 =="
curl -s "http://127.0.0.1:8787/cdn-cgi/handler/scheduled?cron=*/10+*+*+*+*"; echo
curl -s "http://127.0.0.1:8787/cdn-cgi/handler/scheduled?cron=10+21+*+*+*"; echo
sleep 3; grep -E "成交|韓文|圖鑑|清理|cleanup|Error|error" "$LOG/wrangler.log" | tail -12
powershell -NoProfile -ExecutionPolicy Bypass -File "$T/reset.ps1" >/dev/null
