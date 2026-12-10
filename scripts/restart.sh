#!/usr/bin/env bash
# Rebuild and restart the day-to-day server (:8787, packages/server/data) in the background.
# `pnpm dev` (:8788, data-dev) is left alone apart from the one restart its watcher does on rebuild.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"

pnpm --filter @pibot/protocol --filter @pibot/core --filter @pibot/server --filter @pibot/web build

pattern="node --env-file-if-exists=../../.env dist/main.js"
if pkill -f "$pattern"; then
  for _ in $(seq 1 50); do
    pgrep -f "$pattern" > /dev/null || break
    sleep 0.2
  done
fi

cd packages/server
# setsid puts the server in its own session so a closing terminal does not take it down. macOS has
# no setsid; there nohup alone keeps it running. Without this fallback the script stopped here with
# the old server already killed.
if command -v setsid > /dev/null; then
  setsid nohup node --env-file-if-exists=../../.env dist/main.js >> pibot-daily.log 2>&1 &
else
  nohup node --env-file-if-exists=../../.env dist/main.js >> pibot-daily.log 2>&1 &
fi
echo "pibot restarted (pid $!), log: packages/server/pibot-daily.log"
