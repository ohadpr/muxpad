# Merging upstream muxpad into team-muxpad — CLOSED

> **There is no upstream any more.** The fork was merged back into
> `ohadpr/muxpad` and team mode is now a MODE of that one codebase, selected
> by `MUXPAD_AUTH_MODE` and expressed through `server/src/personal-features.ts`
> / `server/src/team/team-connectors.ts`. Nobody runs the recipe below.
>
> It is kept because it records WHY: the measurement in it is the argument for
> unifying. One day of divergence cost 25 conflicts, twelve of them
> modify/delete on the single-person features the fork had deleted rather than
> gated — a bill that arrives again every single merge, forever, and that
> resolving teaches nobody anything.

## How it used to work

`upstream` = `ohadpr/muxpad` (main). `origin` = `trayoai/muxpad-team` (main).
We **merge** with a real merge commit and never rebase, so the fork's history
and upstream's stay intact and the next merge only sees new commits.

## Recipe

```sh
# 0. Clean tree, up to date.
git status --short                  # must be empty
git checkout main && git pull --ff-only origin main
git fetch upstream
git log --oneline main..upstream/main          # what is coming
git diff --stat main...upstream/main           # where it lands

# 1. Merge without committing, so the result can be checked before it exists.
git merge --no-ff --no-commit upstream/main
```

### 2. Resolve conflicts with DECISIONS.md, not with "theirs"

| Upstream touches… | Do |
|---|---|
| `broker/`, `server/src/connectors/`, `routes/slack*.ts`, `slack-*.ts`, msgvault, passkey/approval UI (`web/src/lib/slack-*`, `SlackPasskey*`), `scripts/msgvault-*` | **Keep deleted**: `git rm -r <path>`. If upstream's other changes import them, cut the import. |
| `scripts/muxpad` `cmd_slack` / `cmd_msgvault` | Keep ours: team `cmd_slack` talks to `/api/slack` (the bot), and msgvault stays gone. |
| `agent-instructions.ts` | Keep the TEAM `STANDING_RULES`, the owner section, and the slack/github/approvals topics. Take upstream's wording only for topics we did not rewrite. Re-run the budget tests (`agent-instructions-budget`, `agent-runner/preamble`). |
| Owner-specific text: names, his machine/tailnet, `@Investing`-style examples, "the owner's words" | Don't take it into injected instructions or user-facing UI; neutral wording. Upstream code COMMENTS are left alone. |
| `server.ts` middleware order | Keep: `teamAuth` → `auditMutations` → `teamGuard` → team routes → … `jsonCache` → `teamListFilter` → `publishAttribution`. |
| Store `create` methods, row mappers | Keep `stampNewRow` / `ownerFields` (owner_id, visibility). |
| A new `/api/<namespace>` | **Refused to people and agents until it has a policy** (review R1: the guard is default-deny). Read the handlers, then add the namespace to `API_POLICY` in `team/guard.ts` as `scoped`, `team` (the handler authorizes) or `admin`. `team/guard-r1.test.ts` fails while any mounted namespace lacks one. |
| New routes under `/api/tabs|panes|workspaces|crons|apps/:id/...` | The guard covers them by URL. If the new segment is not an id (like `/api/tabs/unread`), add it to `NOT_AN_ID` in `team/guard.ts`. If it MUTATES a row and should be on record, add it to `RULES` in `team/audit-hooks.ts`. |
| New list endpoints | `teamListFilter` drops rows by shape (`id+slug+layout` tab, `tab_id`, `pane_id`, `workspace_id`). Check that the new JSON uses those keys. |
| New EVENT types (`MuxpadEventSchema` in shared) | Add a case to `team/event-filter.ts`. The default passes the event through, so a new tab-scoped event leaks unless it gets a case. |
| New **rollups** (anything summarising many tabs: counts, dots, status) | Must be per viewer: skip tabs that `viewerTabFilter(db)` rejects, and make sure the event path re-decorates (see `perViewer` in event-filter). |
| New `unread`/`seen` writers | Viewers must not clear shared state (see the 204 drop in `team/guard.ts`). |
| Push / notifications | Every send goes through `PushService.send`, which filters by `pushRecipients`. A new sender that bypasses it is a leak. |
| Migrations | Upstream's `store/migrations.ts` and our `team/migrations.ts` are separate tracks; take upstream's as-is. Never renumber team versions. |

### 3. Check, then commit

```sh
# MANDATORY gate (review R1, L4): the whole STAGED tree, not just conflicts —
# retired paths (broker/, msgvault, passkey UI), retired CLI verbs, and
# personal-identity text in anything agents read. Must print "clean".
node scripts/team-policy-check.mjs

# Then READ every surface the merge adds or changes, conflicted or not —
# a clean merge is not a reviewed one:
git diff --cached --name-status HEAD -- server/src/routes server/src/team \
  server/src/agent-instructions.ts server/src/agent-files.ts scripts/muxpad \
  shared/src/events.ts web/src/lib

pnpm -s typecheck
pnpm --filter @muxpad/shared test
cd server && npx vitest run --project unit --reporter=dot && cd ..
pnpm --filter web test
# serial: ~10 min, in the background, before committing
cd server && npx vitest run --project serial --no-file-parallelism --reporter=dot > /tmp/serial.log 2>&1; echo EXIT $? >> /tmp/serial.log

# MANDATORY (review R3): the live black-box harness against an ISOLATED
# team-mode instance (port 7811, /tmp/muxpad-live-team; never :7777). It boots
# its own ptyd + server from src, attacks them as a browser person, an
# attacker and an agent, and stops only what it started. Exit 0 = no FAIL
# beyond the known open ones it names (KNOWN lines); any NEW line is a
# regression the merge brought in. ~3 min.
test/live-team/run-all.sh

git commit            # keep the default "Merge remote-tracking branch 'upstream/main'" subject;
                      # list conflicts and how each was resolved in the body
```

Fixes the merge forces on team code (a new rollup that needs filtering, a new
event type) go in a **separate commit right after the merge**, so the merge
commit stays a merge. Then write a `PROGRESS.md` entry ("Upstream merge N")
and `git push origin main`.

### 4. Never

- `git rebase` onto upstream, or `--squash` (it loses the merge base, and the
  next merge re-conflicts on everything).
- `git checkout --theirs` across the board.
- Pushing with a red suite.
