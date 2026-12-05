#!/bin/bash
# Stop ONLY what start.sh started (by recorded pid → its process group).
source "$(dirname "$0")/env.sh"
for f in server ptyd; do
  p=$(cat "$R3/inst/$f.pid" 2>/dev/null) || continue
  kill -TERM -- -"$p" 2>/dev/null || kill -TERM "$p" 2>/dev/null
done
sleep 1
lsof -nP -iTCP:$PORT -sTCP:LISTEN || echo "port $PORT free"
