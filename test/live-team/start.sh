#!/bin/bash
# Boot ONE isolated team-mode instance (ptyd + server) from src via tsx.
# Clean env (env -i): nothing inherited from the live muxpad pane.
set -euo pipefail
source "$(dirname "$0")/env.sh"
REALHOME=$HOME
INSTHOME=$R3/inst/home
mkdir -p "$DATA" "$INSTHOME"
NODEDIR=$(dirname "$(command -v node)")
common=(env -i PATH=$NODEDIR:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin HOME="$INSTHOME" USER="$USER" TMPDIR=/tmp/
  MUXPAD_DATA_DIR="$DATA" MUXPAD_PTYD_SOCKET="$DATA/ptyd.sock" MUXPAD_PORT=$PORT MUXPAD_HOST=127.0.0.1
  MUXPAD_PUBLIC_PORT=$PUBPORT MUXPAD_PUBLIC_HOST=127.0.0.1 MUXPAD_NO_FUNNEL=1
  MUXPAD_PUBLIC_BASE_URL=https://pub.r3.invalid
  MUXPAD_AUTH_MODE=proxy MUXPAD_AUTH_PROXY_SECRET=$PROXY_SECRET
  MUXPAD_AUTH_ALLOWED_DOMAIN=trayo.ai MUXPAD_ADMINS=admin@trayo.ai
  MUXPAD_SERVICE_ENV="$R3/inst/service.env" MUXPAD_SLACK_BOT_TOKEN=xoxb-FAKE-r3-0000000000-SECRETCANARY
  ${EXTRA_ENV:-})
cd "$REPO/server"
TSX=$REPO/server/node_modules/.bin/tsx
python3 -c 'import os,sys; os.setsid(); os.execvp(sys.argv[1], sys.argv[1:])' "${common[@]}" "$TSX" src/ptyd/index.ts >"$R3/inst/ptyd.log" 2>&1 &
echo $! > "$R3/inst/ptyd.pid"
for i in $(seq 1 50); do [ -S "$DATA/ptyd.sock" ] && break; sleep 0.2; done
python3 -c 'import os,sys; os.setsid(); os.execvp(sys.argv[1], sys.argv[1:])' "${common[@]}" "$TSX" src/index.ts >"$R3/inst/server.log" 2>&1 &
echo $! > "$R3/inst/server.pid"
for i in $(seq 1 100); do curl -fsS $BASE/api/health >/dev/null 2>&1 && break; sleep 0.3; done
curl -sS $BASE/api/health; echo
