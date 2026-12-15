#!/bin/sh
T=$(cd "$(dirname "$0")" && pwd); W="$T/.."
powershell -NoProfile -ExecutionPolicy Bypass -File "$T/reset.ps1" >/dev/null
(cd "$T" && node fixture-server.mjs 8092 > "$T/fixture.log" 2>&1) &
(cd "$W" && WRANGLER_HIDE_BANNER=true WRANGLER_SEND_METRICS=false npx -y wrangler@4 dev --port 8787 --ip 127.0.0.1 --test-scheduled --var CFG_WRITE_SOFT:3000 --var CFG_WRITE_HARD:5000 --var CFG_WRITE_IMPORT:7000 --show-interactive-dev-session=false > "$T/wrangler.log" 2>&1) &
for i in $(seq 1 60); do grep -q "Ready on" "$T/wrangler.log" 2>/dev/null && break; sleep 1; done
(cd "$T" && node guard-test.mjs)
grep -E "Error|error" "$T/wrangler.log" | tail -3
powershell -NoProfile -ExecutionPolicy Bypass -File "$T/reset.ps1" >/dev/null
