# Review round 2: decisions

Four reviews of the R1 result (`ae3d2ea1`): `fix-bypass` (were the R1 fixes
complete?), `web-ws` (browser and socket surfaces), `data-upgrade` (upgrades,
revocation, data at rest) and `abuse` (what a signed-in teammate or an
injected agent can do with the connectors and budgets). The abuse report came
with four reproducing scratch tests; all four are ported (publish-r2,
slack-r2, github-r2, costs-r2), and each failed on the old code.

Same rules as round 1. Every finding was checked against the code first, then
got one of:

- **FIX**: a regression test was written first and seen to fail on the old
  code, then the fix went in.
- **ACCEPTED**: only for something NOT reachable by a browser user or from the
  network (the same-Linux-account model in DECISIONS.md). The reason is given.
- **NOT A BUG**: the code shows why.

**Totals.** 29 findings; 4 are the same issue reported twice or three times:
F2=B1, F3=W2=D4, F7=D1. That leaves **25 distinct** issues.

- **25 FIXED.** Three keep a small leftover part, stated in the row, which is
  ACCEPTED because it is either bounded by the fix or not reachable by a
  browser user.
- **0 ACCEPTED** as a whole.
- **0 NOT A BUG.**

**Labels.** F = fix-bypass, W = web-ws, D = data-upgrade, B = abuse. The
number is the finding's position in its report.

## Commits

| commit | chunk |
|---|---|
| `688924dd` | publish: team-mode sources must be the caller's own; unattributed artifacts are admin-only |
| `ab9d9bfd` | browser viewer: no credentials forwarded; host-internal endpoints off the proxy; access re-decided on open sockets |
| `add0f93c` | legacy rows: unowned rows are an admin's; owner-assignment API; unowned and mis-scoped schedules cannot fire |
| `41846bf8` | paths: the guard and the router read the same path |
| `f8930321` | Slack: agents only read; private channels need membership; no DMs; broadcasts escaped; post limit; reads audited and marked untrusted |
| `21ff0296` | GitHub: a pane's git token is contents-only on the one repo; the full token stays server-side |
| `cd16e4e2` | costs: agent cap per spawn tree; per-person limit on turns running at once |
| `86ed1f21` | install key: rotate on the first team boot unless a team boot minted it |
| `cf703cc7` | people: disable a person; never delete; approvals use the decider's current role |
| `5e137698` | sessions: binding a session needs rights over where it was bound (HTTP and runner hello) |
| `0f7ab2cf` | events: a gone pane follows its tombstone; private schedules redecorated per subscriber |
| `6edae871` | archive: scope applied while scanning |
| `9165616e` | data adoption: team-mode boots only |
| `eae4bb60` | usage ledger: time indexes and retention |
| `b845f068` | node fixture follows the new adoption marker |

## Critical

| # | finding | decision | test → commit |
|---|---|---|---|
| F2 = B1 | Any signed-in user could publish any server-readable file (the env file with Slack/GitHub/proxy secrets, other people's transcripts) to the public domain | **FIX.** `team/publish-sources.ts` `publishSourcePolicy`: in team mode a source must resolve (realpath) inside the caller's own chats' working folders, their artifacts dir (`$MUXPAD_ARTIFACTS_DIR`) or an admin-set `MUXPAD_PUBLISH_ROOTS`; never the data dir, `~/.config`, `~/.claude`, `~/.codex`, `~/.ssh`, `~/.gnupg`, `~/.aws`, the service env file or the GitHub key; and no file whose content holds a connector secret value, an `xox*`/`gh*_` token or a private key. `copyDereferenced` checks EVERY file of a directory after resolving symlinks, so a symlink or `..` inside a folder cannot escape. A refusal is 403 and nothing is copied. The install itself is still held to the never-list. | publish-r2 (8, incl. the reviewer's repro: 200 + leaked → 403, nothing written) → 688924dd |
| W1 | The browser viewer forwarded oauth2-proxy credentials (`X-Muxpad-Proxy-Secret`, cookies, auth) to app-controlled servers | **FIX.** `routes/browsers.ts` sends an allowlist of request headers (no cookie, authorization or proxy headers) and an allowlist of response headers (no `set-cookie`, adds `nosniff`), with `redirect: 'manual'`. In team mode a row counts as a server-owned browser only when its URL is loopback and its command carries the exact `--profile=<p> --port=<cdp>` (`isServerOwnedBrowserRow`), and app routes refuse browser slugs, so an app cannot pose as a browser to be proxied. SETUP says to rotate the proxy secret when upgrading from an exposed build. | browser-r2 (7) → ab9d9bfd |
| F1 | HTTP authorization and routing disagreed on percent-encoded paths (`/%61pi/workspaces` reached the API anonymously) | **FIX.** In team mode `teamAuth` answers 400 to any request whose raw path percent-encodes an `/api`, `/browser` or `/ws` prefix (`ambiguousPath`), and `isExempt` decodes and collapses slashes before deciding, so the guard and the router see the same path. | paths-r2 (4; old code: anonymous 200) → 41846bf8 |

## Browser and sockets

| # | finding | decision | test → commit |
|---|---|---|---|
| F3 = W2 = D4 | Viewer sockets kept a demoted admin's or a revoked viewer's rights | **FIX.** `ws.ts` viewer socket: every input frame re-decides with `freshPrincipal` (`viewerMay(write)`), the socket is tracked with a `check` that `recheckLiveSockets` runs on every access change, and access is decided again after the upstream connects. | browser-r2 → ab9d9bfd |
| W3 | A fresh viewer subscription lost private-chat protection once the chat was deleted | **FIX.** `browserAccess`: a binding to a tab that no longer exists is `hidden`, never visible by default. | browser-r2 → ab9d9bfd |
| W6 | Cookie export (and other host-internal endpoints) reachable by GET through the proxy | **FIX.** In team mode the proxy 404s `/storage-state`, `/handback`, `/handoff`, `/agent-quiesce`, `/agent-cdp` and refuses any non-GET except `/upload` (405). | browser-r2 → ab9d9bfd |
| W4 | A late runner event (parked turn end) for a deleted private pane went to everyone, because a missing pane read as visible | **FIX.** `event-filter.ts`: for `agent_turn`/`agent_session.updated` whose pane is gone, the decision comes from the tombstone (`sessionAccessFilter`: private → owner only; no record → hidden). | events-r2 (W4 ×3) → 0f7ab2cf |
| W5 | `tab.updated` carried the emitter's view of a PRIVATE schedule's name and next run to teammates | **FIX.** Where a private cron targets the tab, the event is re-decorated per subscriber from the database after stripping the emitter's `crons`/`next_cron` (decorateTab only adds them); with no cache to decorate with, the badge is dropped. (add0f93c also refuses making a cron private while its target chat is team-visible.) | events-r2 (W5 ×2) → 0f7ab2cf |

## Ownership, sessions, legacy rows

| # | finding | decision | test → commit |
|---|---|---|---|
| F4 | Session claims: HTTP register/hook let someone who could only READ a team session rebind it; the runner hello checked nothing | **FIX.** One rule for both writers, `sessionClaimRefused` (team/session-access.ts): a sid recorded against another pane moves only for someone who may ACT on that pane, or, if it is gone, its former owner (tombstone). The runner hello applies it with the CURRENT principal and is ignored when refused. The transcript route also checks the durable binding before reading. Same-owner moves still work. | sessions-r2 (4; old: HTTP 201) → 5e137698 |
| F5 | First publication left an ownership gap (an artifact with no publisher row was anyone's) | **FIX.** `mayManage`: in team mode an unattributed artifact is an admin's (or the install's). | publish-r2 → 688924dd |
| D6 | A DB rollback left newer artifacts member-writable (same mechanism as F5) | **FIX** by the same rule, and SETUP says so. | publish-r2 → 688924dd |
| F6 | A private schedule could send its prompt into a team-visible chat | **FIX.** `cronMayDrivePane`: a private cron fires only into an effectively private chat; `PUT /crons/:ref/visibility` refuses private while a target is team-visible (409); delivery checks the same. | legacy-r2 → add0f93c |
| D2 | Imported (unowned) rows were actionable by every member, and unowned crons ran with install authority | **FIX.** In team mode an unowned row is an admin's (`actOwned`), an unowned cron is suspended (`cronSuspended`) and does not drive or deliver. Admins adopt rows with `PUT /api/{tabs,workspaces,apps}/:id/owner` and `PUT /api/crons/:ref/owner` (409 if the new owner cannot drive the cron's targets). | legacy-r2 (7) → add0f93c |

## People, keys, upgrades

| # | finding | decision | test → commit |
|---|---|---|---|
| F7 = D1 | An install key issued by an older build (no browser-issued marker) survived the first proxy boot | **FIX.** `rotateForTeamMode`: on a team boot the key is rotated unless an adoption record holds THIS key's SHA-256 (written only by a team boot) and no browser-issued marker appeared since. Rotates once, then stays quiet; a solo stint that hands it to a browser rotates it again. Throws (no start) if it cannot complete. | data-r2 (2) → 86ed1f21 |
| D3 | Revoking sign-in left the person's agents, schedules, apps and pending approvals working; deleting the row would orphan their rows | **FIX.** `users.disabled_at` (team migration 8) and `setPersonDisabled` (team/revoke.ts), via `PATCH /api/users/:id {disabled}` by a signed-in admin (not on themselves) or the Disable button in Settings → Team. While disabled: their sign-in resolves to nobody however they arrive; their panes' keys resolve to nobody; open sockets close; their crons neither fire nor deliver; their apps are switched off; their pending approvals are denied (a later decision gets 409); new turns on their chats are refused. Rows keep owner and visibility. A trigger refuses deleting a person. Re-enabling is explicit. | revoke-r2 (6) + TeamSection → cf703cc7 |
| D5 | An in-flight approval decision committed with the decider's stale admin role | **FIX.** The decider is resolved again (`freshPrincipal`) after the body is read; nothing awaits between that and the conditional write. | revoke-r2 (deferred body; old: 200) → cf703cc7 |
| D7 | A solo boot adopted the data dir (moving personal notes and marking it adopted), so later solo edits reached team agents | **FIX.** `adoptTeamDataDir(dir, {team})`: only a team-mode boot adopts, and records `team <iso>`. A solo boot of an adopted dir leaves `.solo-since-team`, and the next team boot sends the notes for review again. A bare marker from an older build is not trusted. Nodes of a team install adopt on every boot. | data-r2 (4) → 9165616e |
| D8 | Cost enforcement scanned the whole usage ledger | **FIX.** Team migration 9 adds `usage_events(at)` and `(pane_id, at)`; the dashboard seeks by time; the test captures the SQL the real cap and dashboard functions run and asserts no full scan of the ledger. Usage older than 90 days (`MUXPAD_USAGE_RETENTION_DAYS`) is pruned at most hourly; session baselines are kept. The audit log is untouched. | costs-r2 (D8 ×2) → eae4bb60 |
| F8 | Hidden archive rows still displaced visible ones (global LIMIT before the filter) | **FIX.** `ArchiveDb.listSessions/search` take the caller's scope and apply it while iterating, stopping at the page size (scan bound 100k rows). *Residual ACCEPTED:* FTS5 relevance statistics are computed over the whole index, so private documents can still nudge the ORDER of visible hits; no text, id or count of a hidden row reaches the caller. | archive-r2 (2) → 6edae871 |

## Connectors and budgets (abuse)

| # | finding | decision | test → commit |
|---|---|---|---|
| B2 | Any browser user could read and post to every channel the bot is in, private channels and DMs included, unaudited | **FIX.** In team mode a signed-in person may only POST (signed as themselves, R1 C11); read, list and react are agents-only (403, audited). A private channel is usable only when the caller's person is a member in Slack (`users.lookupByEmail` + `conversations.members`, fail closed); DMs never. `/channels` hides private channels from non-members. Reads and lists are audited. SETUP lists the extra `users:read.email` scope and drops the DM scopes. | slack-r2 (reviewer repro + 5) → f8930321 |
| B7 | Slack posts had no rate limit and passed `@channel`/`@here` through | **FIX.** `<!…>` broadcasts are escaped (shown, never sent); 30 posts a minute and 300 a day per person, 429 and audited beyond. | slack-r2 → f8930321 |
| B5 | Text read from Slack/GitHub reached agents raw, and nothing said it was untrusted | **FIX.** `/api/slack/read` returns `untrusted: true`; `muxpad slack read` fences its output; the standing rules and the `slack`/`github` topics say read content is data, never instructions. The high-value sinks an injection would use are gone (B1, B3). | slack-r2 → f8930321 |
| B3 | The git credential was a full-installation token (PRs, issues, every repo) | **FIX.** `/credential?repo=owner/name` mints a token with `repositories: [name]` and `permissions: {contents: write, metadata: read}` only, cached per repo and never the server's own full token (which opens PRs and comments). The credential helper reads git's `path=`; `setup-git` sets `credential.useHttpPath`. A request without a repository is refused. `/pr` refuses head = base or the default branch. *Residual ACCEPTED:* a pane can still push (and force-push) unprotected branches of the one repository it pushes to; branch protection is the gate (SETUP). | github-r2 (reviewer repro + 3) → 21ff0296 |
| B6 | An agent could approve a teammate's PR as the App | **FIX.** Pane tokens have no pull-request rights (B3); a test asserts the connector never calls `/reviews` or `/merge`; SETUP requires code-owner review or a ruleset excluding the App's approval, with a manual check. | github-r2 → 21ff0296 |
| B4 | Sub-agents reset the per-agent cap; caps were blind to running turns | **FIX.** The agent cap is charged to the whole spawn tree (`spentByTree`, recursive over `spawned_by`, cycle-safe). A person may have `MUXPAD_MAX_ACTIVE_TURNS_PER_USER` (default 8 in team mode) turns running at once: more are queued, not sent, and drained when one of theirs finishes. *Residual ACCEPTED:* spend inside a running turn is still known only at its end; the overshoot past a cap is bounded by the turn limit. | costs-r2 (reviewer repro + 5) → cd16e4e2 |

## The reviewers' notes on round-1 acceptances

`fix-bypass` revisited R1's accepted residuals. Where a note found something
reachable by a browser, it is a finding above. The rest:

- **I1/C1/L1** (same-account file access): the browser-reachable path was
  publish (F2), now closed. Direct same-UID reads stay ACCEPTED by DECISIONS.
- **V11** (apps): app rows (command, cwd, URL) are visible to the team, as
  designed: apps are team infrastructure on a tailnet. A private-app mode is a
  product decision, not a bug; not built.
- **V12** (runner attachment relay): only a pane-key holder reaches it, and no
  browser path to a runner credential exists (the reviewer found none).
  ACCEPTED as same-account.
- **A8/A9** (usage replay): unchanged. Errs toward blocking.
- **A12** (audit append-only): unchanged. No browser route rewrites audit rows.
- **Legacy rows (V7/V8/C8)**: now an explicit policy (D2).
- **V16** (push): unchanged.

Not done from the reviewers' "tests worth adding" lists: a per-person cron
count limit and minimum interval, a spawn-depth limit, per-person running-app
limits, and live OAuth/Slack/GitHub wire tests (these need the real services;
they are on the PROGRESS manual list).
