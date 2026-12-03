#!/bin/bash
#
# KEEP THE DRAFTS GRANT ALIVE.
#
# Installed as /usr/local/libexec/muxpad/msgvault-drafts-guard.sh and run by
# /Library/LaunchDaemons/org.muxpad.msgvault-drafts-guard.plist every 15
# minutes. Silent when healthy; one line per heal.
#
# ── WHY THIS EXISTS ──────────────────────────────────────────────────────
# Drafting worked from 2026-11-10, stopped between 11-13 and 11-14, and was
# broken for eighteen days before anybody noticed — because the only way to
# find out was a chat failing in front of the owner. The daemon knew exactly
# what was wrong the whole time:
#
#   cause="source 1 has no enabled [[gmail.drafts]] grant"
#
# The block was genuinely absent. config.toml.bak is owned by _msgvault, and
# nothing muxpad installs writes that file, so msgvault rewrote its own
# config and the grant did not survive it. Whatever triggers that rewrite, it
# has happened at least four times, and a grant re-added by hand is one
# rewrite away from being gone again.
#
# So this does not diagnose. It asserts: the grant is present and enabled, or
# it is put back.
#
# ── AND IT PROVES DRAFTING, not just the config ──────────────────────────
# Once an hour it writes a real draft and deletes it again. The config being
# right is not the same as drafting working — the eighteen-day outage would
# have been caught by either check, but the next one might not be a config
# problem at all, and "the file looks right" is exactly the kind of green
# light that let this run for eighteen days.
set -uo pipefail

HOME_DIR=/usr/local/var/msgvault
BIN=/usr/local/libexec/msgvault/msgvault
CFG=$HOME_DIR/config.toml
LOG=/var/log/muxpad-msgvault-drafts.log
HEAL_STAMP=/var/run/muxpad-msgvault-drafts.healed
CANARY_STAMP=/var/run/muxpad-msgvault-drafts.canary
# One heal an hour at most. If something is actively deleting the grant, a
# guard that re-adds it every 15 minutes and restarts the daemon each time is
# a worse problem than the one it is fixing.
MIN_HEAL_GAP=3600
CANARY_GAP=3600

AS=(sudo -u _msgvault env "MSGVAULT_HOME=$HOME_DIR" "HOME=$HOME_DIR")
say() { printf '%s %s\n' "$(date -u +%FT%TZ)" "$*" >> "$LOG"; }
gap_ok() { # $1 stamp, $2 seconds
  local last; last=$(cat "$1" 2>/dev/null || echo 0)
  (( $(date +%s) - last >= $2 ))
}
stamp() { date +%s > "$1"; }

curl -sf -m 5 -o /dev/null http://127.0.0.1:8787/api/ping || exit 0
[ -r "$CFG" ] || { say "FAIL config unreadable at $CFG"; exit 1; }

# ── WHICH SOURCE. Not hardcoded: the id is msgvault's to assign, and a guard
#    that asserts a constant is a guard that lies after a re-add.
SRC=$("${AS[@]}" "$BIN" --local --log-level=error list-accounts --json 2>/dev/null | python3 -c '
import json,sys
raw=sys.stdin.read()
raw=raw[raw.index("["):] if "[" in raw else "[]"
gmail=[a for a in json.loads(raw) if a.get("type")=="gmail" and not a.get("merged_into_source_id")]
print(gmail[0]["id"] if gmail else "")' 2>/dev/null)
[ -n "${SRC:-}" ] || { say "FAIL no gmail source in list-accounts"; exit 1; }

# ── 1 · IS THE GRANT THERE?
has_grant() {
  python3 - "$CFG" "$SRC" <<'PY'
import re,sys
cfg,sid=open(sys.argv[1]).read(),sys.argv[2]
for body in re.findall(r'^\[\[gmail\.drafts\]\]\s*$((?:\n(?!\[).*)*)',cfg,re.M):
    if re.search(rf'^\s*source_id\s*=\s*{sid}\b',body,re.M) and \
       not re.search(r'^\s*enabled\s*=\s*false',body,re.M):
        raise SystemExit(0)
raise SystemExit(1)
PY
}

if ! has_grant; then
  if ! gap_ok "$HEAL_STAMP" "$MIN_HEAL_GAP"; then
    say "grant missing again within the hour — NOT re-adding; something is removing it"
    exit 1
  fi
  stamp "$HEAL_STAMP"
  cp -p "$CFG" "$CFG.pre-guard-$(date +%Y%m%d%H%M%S)"
  printf '\n[[gmail.drafts]]\nsource_id = %s\nenabled = true\n' "$SRC" >> "$CFG"
  chown _msgvault:staff "$CFG"; chmod 600 "$CFG"
  say "HEALED: [[gmail.drafts]] source_id=$SRC was missing; re-added and restarting the daemon"
  # The daemon reads config at startup, so the file alone changes nothing.
  launchctl kickstart -k system/org.muxpad.msgvault || say "FAIL daemon restart"
  exit 0
fi

# ── 2 · AND DOES IT ACTUALLY DRAFT? Hourly, because it writes.
gap_ok "$CANARY_STAMP" "$CANARY_GAP" || exit 0
stamp "$CANARY_STAMP"
LAST=$("${AS[@]}" "$BIN" --local --log-level=error search --json --limit 1 'in:inbox' 2>/dev/null \
       | python3 -c 'import json,sys
raw=sys.stdin.read(); raw=raw[raw.index("["):] if "[" in raw else "[]"
rows=json.loads(raw); print(rows[0]["id"] if rows else "")' 2>/dev/null)
[ -n "${LAST:-}" ] || { say "canary skipped: no message to reply to"; exit 0; }
OUT=$("${AS[@]}" "$BIN" --local --log-level=error draft-reply --json \
        --body "muxpad drafting canary - deleted immediately" -- "$LAST" 2>&1)
DID=$(printf '%s' "$OUT" | grep -o 'draft-[0-9a-f]\{16,\}' | head -1)
if [ -z "$DID" ]; then
  say "CANARY FAILED: drafting is broken even though the grant is present: $(printf '%s' "$OUT" | tail -1 | cut -c1-200)"
  exit 1
fi
REV=$(printf '%s' "$OUT" | grep -o 'revision [0-9]\{1,\}' | head -1 | tr -dc 0-9)
"${AS[@]}" "$BIN" --local --log-level=error draft-delete --json --revision "${REV:-1}" -- "$DID" >/dev/null 2>&1 \
  || say "canary draft $DID could not be deleted — delete it in Gmail"
