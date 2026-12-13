#!/bin/sh
# 只測排程：起假上游＋wrangler dev，跑每 10 分鐘和每天那兩個排程，印出結果
T=$(cd "$(dirname "$0")" && pwd); W="$T/.."
powershell -NoProfile -ExecutionPolicy Bypass -File "$T/reset.ps1" >/dev/null
(cd "$T" && node fixture-server.mjs 8092 > "$T/fixture.log" 2>&1) &
(cd "$W" && WRANGLER_HIDE_BANNER=true WRANGLER_SEND_METRICS=false npx -y wrangler@4 dev --port 8787 --ip 127.0.0.1 --test-scheduled --show-interactive-dev-session=false > "$T/wrangler.log" 2>&1) &
for i in $(seq 1 60); do grep -q "Ready on" "$T/wrangler.log" 2>/dev/null && break; sleep 1; done
curl -s "http://127.0.0.1:8787/cdn-cgi/handler/scheduled?cron=*/10+*+*+*+*"; echo
curl -s "http://127.0.0.1:8787/cdn-cgi/handler/scheduled?cron=10+21+*+*+*"; echo
sleep 2
curl -s "http://127.0.0.1:8787/api/daily.php" | head -c 300; echo
grep -E "成交|韓文|圖鑑|Error|error" "$T/wrangler.log" | tail -12
powershell -NoProfile -ExecutionPolicy Bypass -File "$T/reset.ps1" >/dev/null
