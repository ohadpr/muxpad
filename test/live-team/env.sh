# Shared settings for the isolated live-team instance. Source me.
# Never the live install: its own port, data dir, HOME and ptyd socket.
LIVE_HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
export REPO=$(cd "$LIVE_HERE/../.." && pwd)
export LIVE_ROOT=${LIVE_ROOT:-/tmp/muxpad-live-team}
export R3=$LIVE_ROOT
export LIVE_INST=$LIVE_ROOT/inst
export PORT=${LIVE_PORT:-7811}
export PUBPORT=$((PORT + 1))
export BASE=http://127.0.0.1:$PORT
export PROXY_SECRET=r3-test-proxy-secret-0123456789abcdef
export DATA=$LIVE_INST/data
if [ "$PORT" = 7777 ] || [ "$PUBPORT" = 7777 ] || [ "$DATA" = "$HOME/.muxpad" ]; then
  echo "live-team: refusing to touch the live install (port $PORT, data $DATA)" >&2
  exit 1
fi
