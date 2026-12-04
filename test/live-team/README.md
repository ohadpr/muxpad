# Live black-box harness (team mode)

Boots ONE isolated team-mode instance from `src` and attacks it the way a
browser person, an attacker with no proxy proof, and an agent with its pane
key would. Ported from the review-R3 live test (`docs/team/REVIEW-R3.md`).

```sh
test/live-team/run-all.sh          # fresh instance → fixture → 15 attack scripts → summary → stop
KEEP=1 test/live-team/run-all.sh   # leave the instance up afterwards (stop.sh stops it)
```

- Isolated: port `LIVE_PORT` (default 7811; 7777 is refused), data dir, HOME
  and ptyd socket under `LIVE_ROOT` (default `/tmp/muxpad-live-team`),
  `env -i`, `MUXPAD_NO_FUNNEL=1`. It plants DECOY secrets in that HOME only.
  `stop.sh` stops only the pids `start.sh` recorded.
- Each check prints `PASS|FAIL id what | expected | actual`; the full log is
  `$LIVE_ROOT/results.txt`.
- Exit 0 means no FAIL beyond the KNOWN open findings, which the summary
  names: L1 (a member's terminal is the service account — TM1–TM5) and L6
  (terminals are unmetered — CAP8). A `NEW` line is a regression.
- Needs `pnpm install` done (it runs `server/node_modules/.bin/tsx`).

Run it after every upstream merge (`docs/team/UPSTREAM.md`).
