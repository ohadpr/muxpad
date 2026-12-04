# Review round 1: decisions

Five read-only reviews (Codex, static analysis) of `4d4a3bd7`. The reports are
`identity`, `visibility`, `connectors`, `audit-costs` and `linux-merge`. I
checked every finding against the code before deciding anything. Each one gets
one of three decisions:

- **FIX**: a regression test was written first and seen to fail on the old
  code, then the fix went in.
- **ACCEPTED**: the finding is inherent to the agreed model in DECISIONS.md:
  one trusted team sharing one Linux account. The reason is given, and any
  cheap mitigation was still done.
- **NOT A BUG**: the code shows why.

The threat model follows the brief. An agent running under the same Linux
account can read anything on disk, and that is accepted. A browser user (a
teammate over the web UI) must never cross an ownership or privacy boundary.
Identity must never be spoofable from the network or from another pane's
credentials.

**Totals.** The reports list 60 findings, of which 5 are the same issue
reported twice: I1=C2, I2=V1, I3=V3, C1=L1 and A3=V13. That leaves 55 distinct
issues.

- 54 are FIXED. 7 of these keep a small leftover part that is ACCEPTED, and
  the leftover is stated in the row.
- 1 is ACCEPTED as a whole: A9.
- 0 are NOT A BUG.

**Labels.** I = identity, V = visibility, C = connectors, A = audit/costs,
L = linux/merge. The number is the finding's position in its report.

## Commits

| commit | chunk |
|---|---|
| `30c4119a` | identity: proxy proof required, runner bound to its own pane, auth fails closed |
| `d2a1f374` | secrets: connector and proxy secrets never reach a pane; env file is 600 |
| `98e5ca4d` | guard: `/api` denied by default; attachments, reorders and browsers authorized |
| `0fbfc352` | live access: sockets, events, rollups and push re-check access when it changes |
| `595281b9` | leaks: search/archive, activity, boot, usage and publishing respect ownership |
| `6ed3bb36` | approvals and connectors: atomic decisions, honest audit, validated GitHub paths |
| `c0d94dbf` | ownership: move, merge, workspace delete, spawn and session registration |
| `04873cd5` | crons: the owner's rights are checked at every step; private schedules stay private |
| `ebd82abc` | costs: caps hold through moves, queue drain, `/compact` and unmetered backends; usage writes are atomic |
| `b78dcbf2` | apps: the runtime tab belongs to the app's owner; private origin chats are hidden |
| `87a12ed5` | linux: unit defaults to proxy sign-in, socket override, graceful ptyd stop, linger check |
| `1698e4f5` | merge gate: `scripts/team-policy-check.mjs` |
| `ee8a3512` | data reuse: old personal notes and retired help pages are kept out of agents' view |

Unless a row names another file, the regression tests live in
`server/src/team/*-r1.test.ts`.

## Identity

| # | finding | decision | test → commit |
|---|---|---|---|
| I1 (Critical) | Proxy identity was accepted from a direct connection | **FIX.** In proxy mode, a person is only recognised when the request carries `x-muxpad-proxy-secret`, which oauth2-proxy injects and the server refuses to start without. SETUP §3 gives the alpha-config injection and says to expose the server last. *Residual ACCEPTED:* an agent on the same account can read the secret from the env file or from `/proc` of the proxy, which DECISIONS puts out of scope. Panes never inherit the secret (C1). | identity-r1 → 30c4119a |
| I2 (Critical) | A pane credential could attach a runner for another pane | **FIX.** `runnerUpgradeRefusal(p, paneId)` makes a pane principal attach only its own runner. The runner now sends its pane key. | identity-r1 → 30c4119a |
| I3 | Open streams kept access after an admin was demoted | **FIX.** Every frame resolves the principal again (`freshPrincipal`). Sockets are tracked and closed when access is lost. | live-r1 → 0fbfc352 |
| I4 | The CLI fell back to install-admin rights when a pane's key was missing | **FIX.** Inside a pane, the CLI always names the pane, and a named pane with a bad key is refused. It also accepts `MUXPAD_PANE_PROOF`. | cli-pane-identity → 30c4119a |
| I5 | Install secrets issued to the browser stayed valid after switching to proxy mode | **FIX.** These secrets are marked when issued to a browser and rotated at the first boot in proxy mode. | identity-r1 → 30c4119a |
| I6 | An invalid auth mode silently switched identity off | **FIX.** Startup refuses to run (exit 78) on an unknown mode, or on proxy mode without its secret or domain. | identity-r1 → 30c4119a |
| I7 | A malformed pane proof could throw out of the upgrade handler | **FIX.** `verifyPaneKey` checks for hex of the right length, and `principalForNodeHeaders` is wrapped in try/catch. | identity-r1 → 30c4119a |
| I8 | The role API could report a demotion that the next request undid | **FIX.** A configured admin (`MUXPAD_ADMINS`) gets 409 instead of a false success. Changing roles requires a signed-in admin. | identity-r1 → 30c4119a |
| I9 | The legacy WebSocket gate blocked valid OAuth WebSockets | **FIX.** The legacy key gate is skipped in proxy mode, where team identity decides. | identity-r1 (test added with this doc) → 30c4119a |

## Visibility and ownership

| # | finding | decision | test → commit |
|---|---|---|---|
| V1 (Critical) | Runner not bound to its pane | **FIX.** Same as I2. | identity-r1 → 30c4119a |
| V2 | Session registration and fork accepted foreign pane claims | **FIX.** register and hook require the caller's own pane (or one it may act on). A session id already bound to a chat the caller cannot read cannot be rebound. | ownership-r1 → c0d94dbf |
| V3 | Sockets survived revocation | **FIX.** Same as I3. A change to visibility, owner or role triggers a re-check of open sockets. | live-r1 → 0fbfc352 |
| V4 | Search served private snippets and lost visibility on deletion | **FIX.** Search filters before applying its limit. Deleted panes leave tombstones (team migration v7), so a deleted private chat stays private. | leaks-r1 → 595281b9 |
| V5 | Activity and spawn views exposed private data | **FIX.** Previews, spawn rounds and grouped envelopes are filtered per viewer, and inbound senders are anonymized. | leaks-r1 → 595281b9 |
| V6 | Move and merge only authorized the source, and could reset privacy | **FIX.** The guard also authorizes the destination: same owner, never private→team, workspace visible to the caller. A tab move keeps the chat's effective privacy. A pane moved to a new tab keeps its owner and privacy. | ownership-r1 → c0d94dbf |
| V7 | A workspace owner could delete other people's chats | **FIX.** Deleting a workspace is refused while it holds chats the caller cannot act on. Admins may still delete. | ownership-r1 → c0d94dbf |
| V8 | Spawn and visibility changes crossed boundaries | **FIX.** Spawning under someone else's chat is refused, and a worker belongs to its parent's owner. Making a chat private now applies to sub-chats at every depth. Sharing a chat no longer unshares a child someone made private on purpose. | ownership-r1 → c0d94dbf |
| V9 | Cron ownership did not authorize the destination | **FIX.** Create and edit authorize the target chat, the workspace and the result destination. Each fire re-checks the stored owner before sending, compacting or reading carryover. Rotation out of a private chat lands in a private chat. Delivery re-checks the owner and refuses private→team. | crons-r1 → 04873cd5 |
| V10 | Private cron data leaked, and cron lookup disagreed with authorization | **FIX.** The guard and the handler now look up a cron the same way (by id, else the oldest case-insensitive name match). A visibility change touches exactly that row. The cron list and tab badges are filtered per viewer. | crons-r1 → 04873cd5 |
| V11 | App runtime ownership and browser access bypassed the app's owner | **FIX.** Browser routes, the proxy and the viewer socket follow the chat's access (98e5ca4d). The runtime tab is stamped with the app's owner, including in background repair, so the pane's identity and environment are the owner's. A private origin chat is not named to others. *Residual ACCEPTED:* there is no private mode for apps. An app is a server on the shared tailnet that anyone on it can reach by URL, so hiding its listing would not create a real boundary. | guard-r1, apps-r1 → 98e5ca4d, b78dcbf2 |
| V12 | Attachment downloads ignored the owning pane | **FIX.** Downloads are checked against the chat's current visibility, with `no-cache` in team mode. A file with no recorded chat is refused. *Residual ACCEPTED:* the runner's attachment frames can read any attachment by name, but that is a same-account process. | guard-r1 → 98e5ca4d |
| V13 | Named republish bypassed ownership | **FIX.** Same as A3. | leaks-r1 → 595281b9 |
| V14 | Event filtering raced visibility changes | **FIX.** The filter no longer caches. Each subscriber gets a view that tracks what it has seen. A removal is sent only to subscribers who saw the row. | live-r1 → 0fbfc352 |
| V15 | Unread and activity rollups counted private children | **FIX.** Child counts and the workspace `tab_count` are computed per viewer, and the event path decorates per viewer too. | live-r1 → 0fbfc352 |
| V16 | Push presence and subscriptions were install-wide | **FIX.** Presence is tracked per person, and the chat owner's presence is what holds a push back. Endpoints have owners. | live-r1 → 0fbfc352 |
| V17 | With auth off, team restrictions still applied to keyed CLI calls | **FIX.** In solo mode with auth off, a pane is the install. | identity-r1 → 30c4119a |
| V18 | Bulk reorder updated rows owned by others | **FIX.** A reorder batch containing a row the caller does not own is refused, and nothing moves. | guard-r1 → 98e5ca4d |

## Slack, GitHub and approvals

| # | finding | decision | test → commit |
|---|---|---|---|
| C1 (Critical) | Connector secrets were inherited by terminals | **FIX.** `service-secrets.ts` captures the Slack token, the GitHub key and the proxy secret at server boot. ptyd drops them at start, and `sanitizeEnv` strips them from every pane. | service-secrets → d2a1f374 |
| C2 | Approvals trusted an unauthenticated proxy header | **FIX.** Same as I1. | identity-r1 → 30c4119a |
| C3 | The GitHub credential route accepted system callers and browsers with auth off | **FIX.** Only an existing pane principal can use it, and the response is `no-store`. | identity-r1 → 30c4119a |
| C4 | GitHub comment requests could escape the API path | **FIX.** The payload is validated at runtime: the issue number must be a positive safe integer, and the URL is built from validated parts. | connectors-r1 → 6ed3bb36 |
| C5 | Concurrent decisions could overwrite each other | **FIX.** The body is validated first. The update is conditional, inside a transaction, and the first writer wins; the other gets 409. | connectors-r1 → 6ed3bb36 |
| C6 | Deleting a private chat made its approvals visible | **FIX.** `approvalVisible` reads tombstones, so a deleted private chat's approvals stay with its owner. | connectors-r1 → 6ed3bb36 |
| C7 | An expired request was still decidable | **FIX.** Expiry is checked inside the atomic transition and includes the deadline itself. | connectors-r1 → 6ed3bb36 |
| C8 | Unowned and pane-less requests broke the owner model | **FIX.** In team mode a request requires an owned chat. A legacy unowned request can only be decided by an admin. | connectors-r1 → 6ed3bb36 |
| C9 | Refusals disappeared from the audit | **FIX.** Refused decisions and credential requests are audited. A failed GitHub comment gets an audit entry and a failure card. A failed Slack reaction is audited. | connectors-r1 → 6ed3bb36 |
| C10 | Slack channel listing stopped at the first page | **FIX.** Listing follows the cursors. | connectors-r1 → 6ed3bb36 |
| C11 | Direct human actions were labelled as agent actions | **FIX.** Attribution says "by person" when no chat is involved. | connectors-r1 → 6ed3bb36 |

## Audit and costs

| # | finding | decision | test → commit |
|---|---|---|---|
| A1 | A teammate could replace a public artifact and take over its attribution | **FIX.** The owner of an existing name is checked before publish, using the canonical slug. | leaks-r1 → 595281b9 |
| A2 | Delete and lifespan authorized a different artifact than the one changed | **FIX.** The canonical slug is resolved before authorizing. | leaks-r1 → 595281b9 |
| A3 | Publish accepted an untrusted origin pane and exposed private chat ids | **FIX.** `body.pane` must be a pane the caller may act on, and the origin tab is redacted for other viewers. | leaks-r1 → 595281b9 |
| A4 | Moving the pane reset its per-agent cap | **FIX.** A chat's spend includes its current panes' history. Moving into another owner's tab, or an unowned one, is refused (V6). | costs-r1 → ebd82abc |
| A5 | Queue drain and `/compact` started paid work after a breach | **FIX.** The cap is checked at dispatch. Queued work stays queued, and `/compact` is refused both from the socket and from the cron bridge. | costs-r1 → ebd82abc |
| A6 | The usage endpoint exposed private chats before filtering | **FIX.** Results are filtered before the top-50 cut, using the caller's view unless they are an admin. | leaks-r1 → 595281b9 |
| A7 | Selectable backends did not affect the ledger | **FIX.** Codex, Cursor and Antigravity panes are refused at admission while any cap is set ("usage unavailable" is not zero spend). | costs-r1 → ebd82abc |
| A8 | Usage could be lost in a restart or a partial write | **FIX.** The baseline and the ledger row are written in one transaction. *Residual ACCEPTED:* a usage frame dropped while the server is down is not replayed. The SDK reports a running total per session, so the next result on that session recovers the difference. Only a session that never reports again loses its last turn, at most one turn of spend. | costs-r1 → ebd82abc |
| A9 | The first result from a resumed pre-M7 session charges its old spend | **ACCEPTED.** This happens once per upgrade, only for sessions that started before M7 was deployed. It errs toward over-charging, never toward letting spend past a cap. It clears as the 24-hour window rolls, and an admin can raise the cap meanwhile. An honest opening balance would need the SDK to report it, and it does not. | — |
| A10 | Real refusals were missing from the audit, and some looked successful | **FIX.** agent-sessions send/stop, pane input/move and tab move are audited. A response with `ok:false` is audited as refused. A refused watcher send is audited. `chat.send` is audited after the outcome is known. A cron hitting its cap is audited as its owner, as a refusal. | connectors-r1 → 6ed3bb36 |
| A11 | An admin-owned pane could change spending limits | **FIX.** Changing limits requires a signed-in admin, not a pane. | identity-r1 → 30c4119a |
| A12 | `INSERT OR REPLACE` could rewrite an audit row | **FIX.** The `audit_no_replace` trigger (team v7) blocks it. *Residual ACCEPTED:* an agent on the same account can still write the DB file directly. | leaks-r1 → 595281b9 |
| A13 | Audit byte counts were wrong for Unicode | **FIX.** Counts are UTF-8 bytes, and HTTP hashes the raw bytes. | connectors-r1 → 6ed3bb36 |

## Linux and merge

| # | finding | decision | test → commit |
|---|---|---|---|
| L1 (Critical) | Both units loaded server-only credentials into panes | **FIX.** Same as C1. | service-secrets → d2a1f374 |
| L2 | Route authorization allowed by default | **FIX.** `API_POLICY` gives every namespace a policy, and an unknown one is refused (403, logged once). A test fails if any mounted namespace has no policy. | guard-r1 → 98e5ca4d |
| L3 | The recipe exposed the server before team auth was on | **FIX.** SETUP §3 exposes the server last, and an invalid mode refuses to start (30c4119a). `muxpad.service` now sets `MUXPAD_AUTH_MODE=proxy`, so an unconfigured team service refuses to start. Ordinary launches keep upstream's default. | cli-systemd → 87a12ed5 |
| L4 | The merge procedure did not enforce removal of personal features | **FIX.** `scripts/team-policy-check.mjs` scans the whole staged tree for retired paths, retired CLI verbs and personal-identity instruction text. It is a mandatory step in UPSTREAM.md, and its test covers a clean new `broker/` file and an untouched topic. | policy-check → 1698e4f5 |
| L5 | A reused data dir showed personal notes and retired help to agents | **FIX.** On the first boot of the fork, a pre-team `agent-notes.md` is moved to `agent-notes.imported-*.md`, outside every prompt. Help pages for topics this build does not ship are deleted on every boot, on both the server and nodes. LINUX.md says to start with fresh data. | data-adopt → ee8a3512 |
| L6 | A socket override broke ptyd's readiness check | **FIX.** ExecStartPre and ExecStartPost read `$MUXPAD_PTYD_SOCKET` at run time. | cli-systemd → 87a12ed5 |
| L7 | Install accepted a world-readable credentials file | **FIX.** Symlinks and files owned by someone else are refused. An existing file is tightened to 600 with its contents untouched. A new file is created under umask 077. | cli-systemd → d2a1f374 |
| L8 | ptyd exited before panes could shut down cleanly | **FIX.** On SIGTERM, ptyd stops accepting connections, hangs up every pane and waits up to `MUXPAD_PTYD_STOP_GRACE_MS` (10 s, below systemd's 15 s limit). A second signal exits at once. | ptyd/index.test (serial) → 87a12ed5 |
| L9 | A failed linger request still reported success | **FIX.** Install checks whether linger is actually on. If it is off, install exits 3 and prints the command to fix it. | cli-systemd → 87a12ed5 |

## Extra tests the reviewers suggested

Added because they were cheap:

- Pane credentials: wrong key, a ghost pane, and a pane deleted after its key was issued (identity-r1).
- An admin demoted while streams are open: the socket and the event stream both lose access (live-r1).
- A guard test that every mounted namespace has a policy, plus solo-mode parity (guard-r1).
- Concurrent opposite decisions, and expiry without a read in between (connectors-r1).
- Cron owner vs. target ownership through create, edit, fire, rotate and deliver (crons-r1).
- Cap enforcement across dispatch: a runner that reconnects with a backlog, `/compact`, and the cron compact-first path (costs-r1).
- Systemd unit rendering for the socket override and the auth default (cli-systemd).

Not added, because they need infrastructure the brief rules out on this Mac
(no deploys, no GitHub or Slack apps, no live services):

- An end-to-end oauth2-proxy deployment checking header parity on the wire.
- `systemd-analyze verify` and cold-boot or logout runs in a disposable Linux user manager.
- Real Claude SDK usage across resume, clear and cancel.
- Checking against a real GitHub App installation that it has no ruleset bypass.

These are listed in PROGRESS.md as manual checks for the first VM bring-up.
