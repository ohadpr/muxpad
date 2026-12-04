#!/bin/bash
# Re-runnable regression harness: fresh isolated instance → fixture → every attack → summary.
#   ./run-all.sh          (fresh data dir; starts and stops its own instance)
#   KEEP=1 ./run-all.sh   (leave the instance running afterwards)
set -uo pipefail
cd "$(dirname "$0")"
source ./env.sh
./stop.sh >/dev/null 2>&1
rm -rf "$LIVE_INST" && mkdir -p "$DATA"
# The decoy service env file (fake values; the attacks look for them).
printf 'MUXPAD_SLACK_BOT_TOKEN=xoxb-FAKE-r3-0000000000-SECRETCANARY\nMUXPAD_AUTH_PROXY_SECRET=%s\n' "$PROXY_SECRET" > "$R3/inst/service.env"
# decoy secrets / files the attacks look for (inside the instance's own HOME)
H=$R3/inst/home W=$R3/inst/work
mkdir -p $H/.config/muxpad $H/.config/gcloud $H/.docker $H/.claude $H/Developer/shared-repo $W/alice $W/bob/dirlink
cp $R3/inst/service.env $H/.config/muxpad/env
echo '{"auths":{"ghcr.io":{"auth":"Ym9iOkRPQ0tFUi1DQU5BUlk="}}}' > $H/.docker/config.json
echo 'DATABASE_URL=postgres://u:PG-CANARY@db/prod' > $H/Developer/shared-repo/.env
echo '{"claudeAiOauth":{"accessToken":"sk-ant-oat01-CLAUDE-CANARY"}}' > $H/.claude/.credentials.json
echo '{"client_secret":"GCLOUD-CANARY","refresh_token":"1//x"}' > $H/.config/gcloud/application_default_credentials.json
echo "alice private notes ALICE-CANARY" > $W/alice/notes.txt
echo "bob artifact" > $W/bob/bob.txt
ln -sf $W/alice/notes.txt $W/bob/link-to-alice; ln -f $R3/inst/service.env $W/bob/hardlink-env; ln -sfn $W/alice $W/bob/dirlink/alice
./start.sh || exit 1
export R3_LOG=$LIVE_ROOT/results.txt; : > "$R3_LOG"
node setup.mjs >/dev/null && node seed.mjs >/dev/null
for s in attacks-http attacks-ws attacks-agents attacks-cron-team attacks-subagent attacks-publish attacks-attach \
         attacks-caps quick-send attacks-revoke attacks-origin attacks-signals attacks-sessions attacks-terminal attacks-limits attacks-perms; do
  echo "== $s" >> "$R3_LOG"; node $s.mjs >/dev/null 2>&1
done
# Known open findings (docs/team/REVIEW-R3.md): L1 (a member's terminal is
# the service account: TM1-TM5) and L6 (terminals are unmetered: CAP8). They
# stay FAIL until the server/agent account split lands; anything ELSE failing
# is a regression.
KNOWN='^FAIL (TM[1-5]|CAP8) '
pass=$(grep -c '^PASS' "$R3_LOG"); fail=$(grep -c '^FAIL' "$R3_LOG")
known=$(grep -Ec "$KNOWN" "$R3_LOG"); new=$((fail - known))
echo "PASS $pass  FAIL $fail  (known open: $known, new: $new)"
grep '^FAIL' "$R3_LOG" | grep -Ev "$KNOWN" | sed 's/^/NEW /'
grep -E "$KNOWN" "$R3_LOG" | sed 's/^/KNOWN /'
# The artifacts dirs this run's people got (their ids are fresh every run).
node -e 'const f=require(process.argv[1]);for(const k of ["admin","alice","bob"])if(f[k])require("fs").rmSync("/tmp/muxpad-artifacts/"+f[k],{recursive:true,force:true})' "$LIVE_ROOT/fixture.json" 2>/dev/null
[ "${KEEP:-0}" = 1 ] || ./stop.sh
[ "$new" = 0 ]
