# Live black-box harness (team mode)

Boots ONE isolated team-mode instance from `src` and attacks it the way a
browser person, an attacker with no proxy proof, and an agent with its pane
key would. Ported from the review-R3 live test (`docs/team/REVIEW-R3.md`).

```sh
test/live-team/run-all.sh          # fresh instance → fixture → 17 attack scripts → summary → stop
KEEP=1 test/live-team/run-all.sh   # leave the instance up afterwards (stop.sh stops it)
```

- Isolated: port `LIVE_PORT` (default 7811; 7777 is refused), data dir, HOME
  and ptyd socket under `LIVE_ROOT` (default `/tmp/muxpad-live-team`),
  `env -i`, `MUXPAD_NO_FUNNEL=1`. It plants DECOY secrets in that HOME only.
  `stop.sh` stops only the pids `start.sh` recorded.
- Each check prints `PASS|FAIL id what | expected | actual`; the full log is
  `$LIVE_ROOT/results.txt`.
- Exit 0 means no FAIL beyond the KNOWN open findings named in `run-all.sh`
  (none today; L1/L6 were mitigated in R3, so TM0–TM6 and CAP8 pass). A `NEW`
  line is a regression.
- `attacks-identity.mjs` (ID1–ID11) checks who-is-who: the text a fake
  runner receives, the recorded authors, and the branded shell. The shell
  checks need a built `web/dist` (`pnpm --filter web build`).
- Needs `pnpm install` done (it runs `server/node_modules/.bin/tsx`).

Run it after every upstream merge (`docs/team/UPSTREAM.md`).
