#!/bin/bash
# ── A TEAM-MODE MUXPAD YOU CAN ACTUALLY CLICK ────────────────────────────
#
# Boots ONE isolated instance of THIS checkout — its own data dir, HOME,
# ptyd socket and port, under `env -i` — so nothing it does can reach the
# live muxpad in ~/.muxpad. Isolation copied from test/live-team/start.sh,
# which is the arrangement the review harness already trusts.
#
#   scripts/team-playground.sh team      # sign-in on, you are the admin
#   scripts/team-playground.sh team you@trayo.ai member   # be somebody else
#   scripts/team-playground.sh solo      # auth off — today's behaviour
#   scripts/team-playground.sh stop
#   scripts/team-playground.sh status
#
# ── WHY THERE IS A PROXY IN FRONT ────────────────────────────────────────
#
# Team mode trusts an EMAIL HEADER, and only when the request also carries
# the proxy secret — in production that is oauth2-proxy, which no browser
# can impersonate because the secret never leaves the server. A browser
# pointed straight at the port is therefore nobody, forever, which is
# correct and unplayable. So this starts a 40-line proxy that injects one
# email, and switching WHO YOU ARE means restarting it with another. That
# is also the demo: change the email, reload, watch what the UI stops
# offering you.
set -euo pipefail
REPO=$(cd "$(dirname "$0")/.." && pwd)
ROOT=${TEAM_PLAY_ROOT:-$HOME/Developer/muxpad-team}
PORT=${TEAM_PLAY_PORT:-7820}          # the proxy; what you open
APP=$((PORT + 1))                     # the server itself, behind it
PUB=$((PORT + 2))
DATA=$ROOT/data
INST=$ROOT/inst
SECRET=playground-proxy-secret-not-a-real-one
cmd=${1:-status}

stop_one() { # pidfile
  [ -f "$1" ] || return 0
  local p; p=$(cat "$1")
  # The pid file holds a SESSION leader (setsid), so the group is what dies.
  kill -TERM -- "-$p" 2>/dev/null || kill -TERM "$p" 2>/dev/null || true
  rm -f "$1"
}
stop_all() {
  stop_one "$INST/proxy.pid"; stop_one "$INST/server.pid"; stop_one "$INST/ptyd.pid"
  echo "stopped"
}

case "$cmd" in
  stop) stop_all; exit 0 ;;
  status)
    for n in ptyd server proxy; do
      if [ -f "$INST/$n.pid" ] && kill -0 "$(cat "$INST/$n.pid")" 2>/dev/null
        then echo "$n: running ($(cat "$INST/$n.pid"))"; else echo "$n: down"; fi
    done
    curl -fsS "http://127.0.0.1:$APP/api/health" 2>/dev/null && echo || echo "health: no answer"
    exit 0 ;;
  solo|team) ;;
  *) echo "usage: $0 [solo|team [email] [member|admin]|stop|status]"; exit 2 ;;
esac

WHO=${2:-admin@trayo.ai}
ROLE=${3:-admin}
stop_all >/dev/null 2>&1 || true
mkdir -p "$DATA" "$INST/home"
NODEDIR=$(dirname "$(command -v node)")
TSX=$REPO/server/node_modules/.bin/tsx
[ -x "$TSX" ] || { echo "run pnpm install in $REPO first"; exit 1; }

common=(env -i PATH="$NODEDIR:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin"
  HOME="$INST/home" USER="$USER" TMPDIR=/tmp/
  MUXPAD_DATA_DIR="$DATA" MUXPAD_PTYD_SOCKET="$DATA/ptyd.sock"
  MUXPAD_PORT=$APP MUXPAD_HOST=127.0.0.1
  MUXPAD_PUBLIC_PORT=$PUB MUXPAD_PUBLIC_HOST=127.0.0.1 MUXPAD_NO_FUNNEL=1)
if [ "$cmd" = team ]; then
  admins=admin@trayo.ai
  [ "$ROLE" = admin ] && admins="$admins,$WHO"
  common+=(MUXPAD_AUTH_MODE=proxy MUXPAD_AUTH_PROXY_SECRET=$SECRET
           MUXPAD_AUTH_ALLOWED_DOMAIN=trayo.ai MUXPAD_ADMINS="$admins")
fi

spawn() { # pidfile logfile cmd...
  local pidf=$1 logf=$2; shift 2
  python3 -c 'import os,sys; os.setsid(); os.execvp(sys.argv[1], sys.argv[1:])' "$@" \
    >"$logf" 2>&1 &
  echo $! > "$pidf"
}

cd "$REPO/server"
spawn "$INST/ptyd.pid" "$INST/ptyd.log" "${common[@]}" "$TSX" src/ptyd/index.ts
for _ in $(seq 1 60); do [ -S "$DATA/ptyd.sock" ] && break; sleep 0.2; done
spawn "$INST/server.pid" "$INST/server.log" "${common[@]}" "$TSX" src/index.ts
for _ in $(seq 1 120); do curl -fsS "http://127.0.0.1:$APP/api/health" >/dev/null 2>&1 && break; sleep 0.3; done
curl -fsS "http://127.0.0.1:$APP/api/health" >/dev/null 2>&1 || {
  echo "server did not come up — $INST/server.log"; tail -20 "$INST/server.log"; exit 1; }

if [ "$cmd" = team ]; then
  cat > "$INST/proxy.mjs" <<'JS'
// Stands in for oauth2-proxy: adds the two headers team mode believes, and
// NOTHING else. 127.0.0.1 only — this injects an identity, so it must not be
// reachable from the tailnet.
//
// `http.request` for ordinary traffic and a RAW socket only for the upgrade.
// The first version wrote the request by hand and piped the upstream socket
// into `res.socket`, which served the HTML and then truncated the first real
// asset to zero bytes: the response object has its own state and does not
// take kindly to somebody else writing down its socket.
import { createServer, request } from 'node:http';
import { connect } from 'node:net';
const [, , listen, upstream, email, secret] = process.argv;
const PORT = Number(upstream);
const inject = (h) => ({ ...h, 'x-forwarded-email': email, 'x-muxpad-proxy-secret': secret });

const server = createServer((req, res) => {
  const up = request(
    { host: '127.0.0.1', port: PORT, method: req.method, path: req.url, headers: inject(req.headers) },
    (upRes) => {
      res.writeHead(upRes.statusCode ?? 502, upRes.headers);
      upRes.pipe(res);
    },
  );
  up.on('error', () => {
    if (!res.headersSent) res.writeHead(502);
    res.end('proxy: upstream error');
  });
  req.pipe(up);
});

// The chat is a websocket: an upgrade is forwarded raw, headers and all.
server.on('upgrade', (req, socket, head) => {
  const up = connect(PORT, '127.0.0.1', () => {
    const h = inject(req.headers);
    up.write(`${req.method} ${req.url} HTTP/1.1\r\n`);
    for (const [k, v] of Object.entries(h))
      for (const one of Array.isArray(v) ? v : [v]) up.write(`${k}: ${one}\r\n`);
    up.write('\r\n');
    if (head?.length) up.write(head);
    socket.pipe(up).pipe(socket);
  });
  up.on('error', () => socket.destroy());
  socket.on('error', () => up.destroy());
});
server.listen(Number(listen), '127.0.0.1', () => console.log('proxy up as', email));
JS
  spawn "$INST/proxy.pid" "$INST/proxy.log" \
    env -i PATH="$NODEDIR:/usr/bin:/bin" node "$INST/proxy.mjs" "$PORT" "$APP" "$WHO" "$SECRET"
  sleep 0.5
  echo "TEAM mode — you are $WHO ($ROLE)"
  echo "open  http://127.0.0.1:$PORT/"
else
  echo "SOLO mode — auth off, exactly today's behaviour"
  echo "open  http://127.0.0.1:$APP/"
fi
echo "data  $DATA   (the live install in ~/.muxpad is untouched)"
echo "logs  $INST/{ptyd,server,proxy}.log"
