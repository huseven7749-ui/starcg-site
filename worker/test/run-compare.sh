#!/bin/sh
# 一次跑完：清空狀態 → 起假上游、PHP 網站、wrangler dev → 比對 → 全部關掉
# 需要 PHP 假官方 API 先在 127.0.0.1:8091 跑（php -S 127.0.0.1:8091 -t tools/mock）
T=$(cd "$(dirname "$0")" && pwd); W="$T/.."; R="$W/.."
powershell -NoProfile -ExecutionPolicy Bypass -File "$T/reset.ps1" >/dev/null
LOG=${LOGDIR:-$T}
(cd "$T" && node fixture-server.mjs 8092 > "$LOG/fixture.log" 2>&1) &
(cd "$R" && php -S 127.0.0.1:8090 -t dist tools/router.php > "$LOG/php.log" 2>&1) &
(cd "$W" && WRANGLER_HIDE_BANNER=true WRANGLER_SEND_METRICS=false npx -y wrangler@4 dev --port 8787 --ip 127.0.0.1 --show-interactive-dev-session=false > "$LOG/wrangler.log" 2>&1) &
for i in $(seq 1 60); do grep -q "Ready on" "$LOG/wrangler.log" 2>/dev/null && break; sleep 1; done
(cd "$T" && node compare.mjs "$@")
powershell -NoProfile -ExecutionPolicy Bypass -File "$T/reset.ps1" >/dev/null
