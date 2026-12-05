# team-muxpad — progress log

One entry per milestone from `DECISIONS.md`. Each says what changed, how it was
verified, what is left, and the assumptions made without asking.

Verification vocabulary: **verified** = a test or a run on this Mac exercised it;
**untested** = written but never executed (usually Linux-only).

---

## M1 — Fork + strip personal features

**What changed**

- Deleted the credential broker (`broker/`, its macOS LaunchDaemon installers,
  passkey/WebAuthn approvals, timed grants, msgvault runner) — ~100 files.
- Deleted the server connector layer: `server/src/connectors/` (host-scoped
  policy, registry, preflight), `routes/slack*.ts` (`/api/slack`,
  `/api/msgvault`, passkey + setup + notice-diagnostic routes),
  `slack-actions.ts`, `slack-broker.ts`, `slack-setup.ts`, and the per-pane
  `MUXPAD_CAPS` computation that came from the broker policy (the generic
  `<!--cap:x-->` fence mechanism in the instructions is kept for M5).
- Removed the `/api/slack/*` shapes from the remote-host allowlist
  (`node-link/host-api.ts`) and the `signOrigin` wiring in `server.ts`/`index.ts`.
- Deleted the CLI verbs `muxpad slack …` and `muxpad msgvault …` (~1,000 lines
  of `scripts/muxpad`) and `scripts/msgvault-*.sh`.
- Web: removed the Slack passkey approval dialog/alert/settings, setup guide,
  notice diagnostic, source marks, approval-request lib, and Settings →
  Integrations. Action cards keep the Slack glyph (the M5 bot posts reuse it);
  msgvault glyph and read-kinds removed from `shared/src/chat-actions.ts`.
- Agent instructions: dropped the "Slack goes out AS THE USER, with passkey
  approval" standing rule and the `msgvault`/`slack` help topics; kept a
  generic "never read credentials off disk" rule.
- Owner references: repo links now point at `trayoai/muxpad-team`; a personal
  example in `.design/` replaced; README gains a "Team fork" section and loses
  the connectors section; connector/broker/msgvault design reviews in
  `docs/plans/` deleted (they quoted the owner's VM account and machines).
- Personal agent notes / territory, personal crons and apps live only in the
  owner's `~/.muxpad` data dir, never in the repo — nothing to strip there.
  The `agent-notes.md` *mechanism* is kept (it becomes team notes in M8).

**Verified**: `pnpm typecheck` clean; server unit project 243 files / 4,115
tests green; shared 332 green; web suite (see commit). Leftover grep:
`git grep -i -e msgvault -e passkey -e ohadpr -e "slack-broker"` outside
`docs/team` only hits inert CSS / historical comments listed below.

**Left / known**

- `node-link` still has the host "origin proof" signing plumbing
  (`HostLink#signOrigin`, `node-agent/origin-proof.ts`). Nothing calls it now;
  its broker conformance test was removed. Safe to delete later.
- Dead `.settings-passkey` CSS in `SettingsMenu.css`; the `workspaces.slack`
  column stays in migrations (DB history; unused).
- `docs/plans/` still holds upstream design history that mentions the old
  broker in passing (`2026-11-06-implicit-state-machines.md`).

**Assumptions**: upstream history is kept (no history rewrite) — the earlier
anonymisation commits already removed owner identifiers from it.

---

## M2 — Linux systemd packaging (main server + ptyd)

**What changed**

- `scripts/muxpad service install|print|status|uninstall` renders two systemd
  **user** units for the shared account (`muxpad-ptyd.service`,
  `muxpad.service`), writes a commented `~/.config/muxpad/env` template (mode
  600, never overwritten), enables both and turns on lingering. The server unit
  `Wants=` ptyd (not `Requires=`), so a deploy restarts the server without
  killing panes. Units capture the installer's `PATH` so agents find
  `node`/`claude`; bind `127.0.0.1:7777` unless the env file says otherwise.
- `muxpad status|start|stop|restart` detect the units on Linux and route
  through `systemctl --user` (the launchd code path, generalised via
  `svc_kickstart/svc_bootout/svc_restart`). Same isolation rule as launchd:
  only the default data dir consults the service manager; isolated instances
  keep using pid files.
- `docs/team/LINUX.md`: packages, shared account, install, upgrade, logs.

**Verified (on macOS)**: `server/src/cli-systemd.test.ts` runs the real CLI with
`uname`/`systemctl` stubbed to a Linux host — status asks systemd for the
default install only, restart touches `muxpad.service` and never ptyd,
`service install` refuses an isolated data dir, and the rendered units have the
expected `Wants=`/`KillMode`/paths. `cli-launchd-isolation.test.ts` still green.

**Untested**: everything that needs a real Linux box — systemd accepting the
units (`systemd-analyze --user verify`), `loginctl enable-linger`, the
`ExecStartPost` socket wait, node-pty compiling on the VM, Playwright's
Chromium deps, and a full boot of server + web on Linux. First thing to do on
the VM: follow LINUX.md and record the result here.

**Assumptions**: user units under one shared `muxpad` account (matches the
"one shared Linux account" decision and needs no root after the one-time
`useradd`/linger); `KillMode=process` for the server mirrors the Mac, where a
server restart leaves its detached helpers alone.

---

## M3 — Google sign-in behind Tailscale (auth proxy), users table

**What changed**

- `server/src/team/`: its own schema track (`team_schema_version`, so upstream
  migrations can still be merged), a `users` table + `UserStore`, and
  `identity.ts` — one resolver used by the HTTP middleware and the WebSocket
  upgrade. Callers resolve to a **user** (email from oauth2-proxy's
  `X-Forwarded-Email`, created on first sign-in, domain-checked, admins from
  `MUXPAD_ADMINS`), a **pane** (CLI/agent inside a pane, proven by the existing
  per-pane key), or **system** (install secret).
- `MUXPAD_AUTH_MODE=proxy` refuses anything it cannot name (401 / upgrade
  refused); health and the static shell stay open. Default `off` keeps upstream
  behaviour exactly (every caller is `system`); `MUXPAD_DEV_USER` simulates a
  person locally.
- In proxy mode browsers no longer receive the install-secret cookie, and the
  legacy cookie is never accepted as the install.
- `GET /api/me`, `GET /api/users`, `PATCH /api/users/:id {role}` (admin only).
- CLI: every `curl` to the daemon (not only `http_request`) now carries the
  install key plus `x-muxpad-pane` / `x-muxpad-pane-key`, only when the URL is
  the daemon's own.
- Web: Settings → General shows "Signed in as …" and a Sign out link.
- `docs/team/SETUP.md`: Google OAuth client, oauth2-proxy config + unit,
  Tailscale Serve, env vars, what is trusted.

**Verified**: `team/identity.test.ts` (12 cases: off/dev-user, 401 without
identity, first-sign-in creation, header spellings, domain refusal, fail-closed
with no domain, admin promotion, proxy secret, pane key, install key, legacy
cookie refused, admin-only role change). Server unit project green (244 files).
**Live run** of an isolated instance (`MUXPAD_DATA_DIR=/tmp/tm-inst`, port 7801,
`MUXPAD_AUTH_MODE=proxy`): health 200, `/api/me` 401 without identity, 200 as
`ana@trayo.ai`, 401 for `gmail.com`, `system` with the install key, app shell
200 with no Set-Cookie, `/ws/events` upgrade refused without identity and
accepted (101) with it, CLI with no key → 401. Instance torn down.

**Untested**: real oauth2-proxy + Google + Tailscale Serve chain (needs the
OAuth client); WebSocket proxying through oauth2-proxy (supported upstream, not
exercised here).

**Assumptions**: auth proxy = oauth2-proxy (the build order says "auth proxy");
header trust on loopback is acceptable under the shared-account decision, with
`MUXPAD_AUTH_PROXY_SECRET` as optional hardening; `MUXPAD_API_AUTH` (shared
secret gate) is skipped when team auth is on, since it would refuse browsers.

---

## M4 — Owner + visibility on everything; filtered broadcasts

**What changed**

- Team schema v2: `owner_id` on workspaces, tabs, crons and apps; `visibility`
  (`team` default | `private`) on workspaces, tabs and crons. Panes, agent
  sessions and tasks inherit from their tab, so there are no extra columns.
  (Schema v3, the `audit_log` and `approvals` tables, landed in the same file
  ahead of M5/M6 and is unused until then.)
- `team/actor.ts`: an AsyncLocalStorage "who is acting", set by the auth
  middleware and by cron fires. Store `create`s stamp `owner_id` from it. A
  child chat of a private chat is private, and a private cron's fires are
  private.
- `team/access.ts` holds one rule: **see** = system, admin, owner, or team-visible
  (a tab is private if it OR its workspace is); **act** = system, admin, owner,
  or an unowned row. Enforced in three places:
  - `team/guard.ts`: URL-pattern middleware on `/api/*` for tabs, panes,
    agent sessions, workspaces, crons, apps and nodes. A hidden row is 404; a
    read-only row is 403 for mutations. `/seen` and `/unread` stay allowed for
    viewers.
  - `team/list-filter.ts` drops private rows from every JSON list response.
  - `team/event-filter.ts` filters `/ws/events` and SSE per socket. A tab that
    turns private becomes `tab.removed` for anyone who can no longer see it.
- WebSockets: a chat socket on an unseeable pane is refused; a viewer's chat
  socket is read-only (sends answer `read-only`); a viewer's terminal socket
  drops all input (`proxyAttach` `readOnly`); the agent-runner socket refuses
  people.
- `PUT /api/tabs/:id/visibility` (it cascades to sub-chats, and claims an
  unowned tab), `PUT /api/workspaces/:id/visibility`,
  `PUT /api/crons/:ref/visibility`, and `GET /api/team/access/tab/:id`.
- Web: a teammate's chat shows "Read-only — Ana's chat" and hides the
  composer. The sidebar menu has "Make private" / "Share with team".

**Verified**: `team/visibility.test.ts` (10 cases through the real app with
three users: stamping, private sub-chats/cron fires, 404 vs 403, list
filtering, event filtering incl. the removed-on-hide case, visibility cascade,
admin override). Typecheck clean. Server unit project (245 files / 4,142 tests),
web suite (252 files / 4,223 tests) and the serial project (41 files) are green.
The one serial failure was a transform error from an M5 file that was
mid-edit; it passed on rerun.

**Left / known**: no lock icon for private tabs in the sidebar yet; no CLI verb
for visibility (use the menu or `PUT …/visibility`). Rows created before M4
have `owner_id = NULL`. Anyone can act on them until someone claims them;
"Make private" claims a row for whoever runs it. `apps` have an owner but no
visibility (DECISIONS: apps are tailnet-private anyway).

**Assumptions**: watchers can still mark a chat seen/unread (that is their own
state); admin = see and act on everything (the "admin override"). In
`MUXPAD_AUTH_MODE=off` everything behaves as before, because every caller is
the system.

---

## M5 — Slack bot + GitHub App connectors; approval only for risky actions

**What changed**

- `team/connectors/slack-bot.ts` (`/api/slack`): one bot token
  (`MUXPAD_SLACK_BOT_TOKEN`) held by the server. `post` (`#name` resolved to an
  id; a context line "Sent by Ana's agent (chat: …) via team-muxpad"; optional
  `username` override behind `MUXPAD_SLACK_CUSTOMIZE=1`; permalink), `read`,
  `react`, `channels`, `status`. Slack refusals are translated into
  instructions an agent can act on ("a human must /invite the bot").
- `team/connectors/github-app.ts` (`/api/github`): App JWT (RS256), then an
  installation token cached until 5 minutes before expiry. `pr` (base defaults
  to the repo's default branch; attribution appended to the body), `comment`,
  `credential` (a short-lived token for git, served to panes and the install
  only, never to a browser). **No merge endpoint**; branch protection is the gate.
- Every outbound action leaves a card in the chat (`slack.post`, `github.pr`,
  `github.comment`) and a line in the append-only `audit_log` (`team/audit.ts`;
  the DB triggers refuse UPDATE and DELETE).
- `team/approvals.ts` (`/api/approvals`): an agent files a request against its
  chat's owner. Only a signed-in person who owns the chat, or an admin, can
  decide; never the agent's pane key or the install secret. Pending requests
  expire after 24h. Web: an Approve/Deny banner in the chat (viewers see
  "Waiting for the owner").
- CLI: `muxpad slack post|read|react|channels|status`,
  `muxpad github pr|comment|setup-git|credential|status` (`setup-git` installs a
  repo-local git credential helper), and `muxpad approval request "…"`, which
  blocks with exit 0 approved, 1 denied, 2 timeout.
- Agent help topics `slack`, `github`, `approvals`, listed in the injected
  manual index.
- `SETUP.md` §4 (Slack app scopes, install, invite = access control) and §5
  (GitHub App permissions, key, installation id, branch protection).

**Verified**: `team/connectors.test.ts`, 10 cases with Slack and GitHub
stubbed at `fetch`:
- not-configured 503
- post signed with the owner's name, plus card and audit line
- `not_in_channel` hint and failure recorded
- JWT shape
- PR body attribution and no merge call
- git credential served to a pane, not a person
- malformed / `../` repo refused before any call. This test caught a real
  traversal hole in the repo regex, now fixed.
- an agent cannot approve its own request; a teammate cannot; the owner can,
  once; an admin can deny
- the audit log refuses UPDATE and DELETE

Server unit project: 246 files / 4,152 tests green. ChatPane web tests green.
**Live run** on an isolated instance (:7801, auth off):
- `muxpad slack status` → `configured:false`
- `slack post` → readable 503
- `approval request` blocked until it was decided over HTTP, then exited 0

**Untested**: real Slack and GitHub (needs the app and the App from
SETUP.md §4–5); `git push` through the credential helper against github.com.

**Assumptions**:
- Safe actions = Slack posts, reactions, PRs, comments and branch pushes. Risky
  actions are whatever the agent instructions call risky (deploys, prod
  writes). The server cannot tell a deploy from a test run, so the approval is
  a sanctioned, audited path, not a sandbox (shared-account trust model).
- With `MUXPAD_AUTH_MODE=off` (single-user/dev), the install itself may decide,
  so there an approval is a prompt, not a gate.
- The banner polls every 5s while the page is visible; it is not on the
  event bus yet.

---

## M6 — Audit log; publish attribution on a Trayo domain

**What changed**

- `team/audit-hooks.ts`: one middleware on `/api/*`, mounted before the
  visibility guard, records every act that changes who-runs-what:
  - workspaces, tabs and panes: create, delete, archive, merge, spawn,
    respawn, send, stop
  - agent launch
  - crons: CRUD and run
  - apps: CRUD, start and stop
  - visibility changes, role changes
  - publish: create, delete, lifespan, base

  A 2xx is `ok`; the guard's 403/404 is `refused`, so attempts on someone
  else's private chat are visible. Request bodies are stored only as
  sha256 + size, never content.
- A person typing into a chat over the WebSocket is recorded as `chat.send`
  (hash + size). M5's Slack, GitHub and approval lines go in the same table.
- `GET /api/audit` (admins and the install; `?user=`, `?verb=` prefix,
  `?before=`, `?limit=`), `muxpad audit`, and a new admin-only **Settings → Team** page:
  people with a role switch, plus the audit log with a verb filter. Refusals
  and failures are shown in red.
- Publish attribution (`team/publish-attribution.ts`, team schema v4
  `publishes`):
  - each publish records its publisher (the person, or the owner of the
    publishing chat) and the chat it came from
  - `GET /api/publish` gains `publisher`
  - only the publisher or an admin can delete an artifact or change its
    lifespan
  - only admins can change the publish base or tunnel

  Upstream's publish routes are wrapped, not edited.
- Trayo domain: no code was needed. `MUXPAD_PUBLIC_BASE_URL` already outranks
  every discovered base. `SETUP.md` §6 is the Cloudflare named-tunnel recipe
  (`pub.trayo.ai` → the static-only public port 7778, `MUXPAD_NO_FUNNEL=1`). §7
  covers admins and the audit log.

**Verified**:
- `team/audit.test.ts`: audit rule mapping; ok and refused lines through the
  real app; body hashed, not stored; audit readable by admins only; publish
  with `publicBaseUrl=https://pub.trayo.ai`; publisher listed; a teammate's
  delete refused by both full and short name; a member refused on the base
  PUT; the publisher's delete accepted.
- `TeamSection.test.tsx`: people + log render, refusals marked, role PATCH.
- Server unit (247 files / 4,155), web (253 / 4,225) and serial (41 files /
  453) suites are green.
- **Live** isolated instance (:7801, public port 7802,
  `MUXPAD_PUBLIC_BASE_URL=https://pub.trayo.ai`, `MUXPAD_NO_FUNNEL=1`):
  `muxpad publish` printed `https://pub.trayo.ai/audit-check-…/`, `--rm`
  removed it, and `muxpad audit` showed both lines.

**Note**: an earlier live check here ran without `MUXPAD_NO_FUNNEL=1`, and its
publish may have issued `tailscale funnel --bg --https=8443
http://127.0.0.1:7778`. That is identical to the live install's existing mapping
(an idempotent no-op), and the file went to the isolated data dir, not the live
public dir. Isolated checks now always set `MUXPAD_NO_FUNNEL=1` and their own
`MUXPAD_PUBLIC_PORT`.

**Untested**: the Cloudflare tunnel itself; the Team page against a real
oauth2-proxy session.

**Assumptions**:
- Sign-ins are not logged (oauth2-proxy logs them).
- Reads are not logged (watching is the team default).
- The audit log has no retention limit and no export beyond backing up
  `db.sqlite`.

---

## M7 — Per-agent and per-user cost caps

**What changed**

- Runner: after every SDK `result`, the Claude backend emits
  `{t:'usage', session, total_usd}`. The SDK's `total_cost_usd` is a
  **running total per session** (per `sdk.d.ts`), so the server takes deltas
  against the last total it saw for that session (team schema v5:
  `usage_sessions`). A total that drops (a `/clear`) counts as new spend;
  a zeroed crash result counts as nothing.
- `team/costs.ts`:
  - each turn's spend is attributed to the chat and its owner at that moment
    (`usage_events`)
  - caps over a rolling 24h: `MUXPAD_COST_CAP_USER_USD` (per person),
    `MUXPAD_COST_CAP_AGENT_USD` (per chat), and a per-person override
    `users.daily_cap_usd` that only admins can set (`PATCH /api/users/:id`)
- Enforcement:
  - `submitSend` refuses new work for a chat over either cap, with a message
    naming the cap and the spend
  - the cron scheduler switches off (and notifies about) a cron whose owner
    or target chat is over a cap, instead of firing it into a refusal
  - the first breach in a window leaves a `cost.cap` card in the chat and a
    line in the audit log, and switches off the crons that would keep
    spending against it
- `GET /api/team/usage` (the whole team can see it), `muxpad usage`, and a
  spend table with per-person cap inputs on Settings → Team.
  `SETUP.md` §8.

**Verified**: `team/costs.test.ts` (7):
- deltas, repeats, crash zeros and `/clear` resets
- the 24h window
- no cap when unconfigured
- the agent cap blocks only that chat
- the user cap spans chats, with a per-person override
- a breach leaves one card and one audit line per window and disables the
  owner's crons
- the usage route; the cap PATCH is admin-only and validated

`chat-voice.test.ts` now asserts that the runner emits the `usage` frame with
session and total. `TeamSection.test.tsx` covers the spend table.

Suites: server unit (248 files), web (253) and serial (41 files / 453) green.

**Untested**: real SDK cost numbers end to end (needs a live model call on an
isolated instance — not spent here); the cron-scheduler cap branch is covered
by `capBreach` unit tests, not a scheduler e2e.

**Assumptions**:
- A rolling 24h window rather than calendar days: no timezone to agree on, no
  midnight stampede.
- "Per-agent" means per chat (a tab and its panes); sub-chats count
  separately.
- Queued messages accepted before a breach still drain.
- Codex and Cursor report no cost and are not capped.

---

## M8 — Agent instructions rewritten for team context

**What changed**

- `STANDING_RULES` (resident in every session, re-sent every turn for
  Codex/Cursor) rewritten for a team:
  - "the user" is the chat's OWNER, and the team can watch: no secrets or
    customer personal data in chats; hands off other people's chats,
    worktrees, crons and processes
  - Slack and GitHub go out as the team's bot and App, signed, with no
    approval; no personal tokens, no merges, no pushes to default branches
  - risky actions go through `muxpad approval request`
  - one shared model account under caps (`muxpad usage`)
  - a shared server rather than a workstation (no screen, headless
    browsers, 127.0.0.1)

  The delegate, cron, publish, never-respawn and setsid rules are kept,
  shortened to stay inside the per-turn budget (≤ 2,800 chars).
- **Whose chat this is**: every pane is spawned with `MUXPAD_OWNER_EMAIL` /
  `MUXPAD_OWNER_NAME` (`withPaneKey` → `installPaneOwnerEnv`). The runner
  injects a short section naming the owner between the generated instructions
  and the notes, on every backend (Claude system prompt; preamble for the
  others).
- Publish topic: the upstream owner's personal "always public, no agent
  deciding" stance becomes the team's. Publishing is still the default for a
  deliverable; an agent asks first only for an artifact holding credentials or
  customer personal data. Personal example slugs were replaced.
- Personal examples and voice removed from the help pages:
  - `@Investing` → `@billing-fix`
  - "the owner's words", "his sidebar" → the team
  - the browser page's "somebody's live workstation" → the team's shared
    server
- `agent-notes.md` seed → **team notes**: repos, conventions, channels,
  owners, on-call; nothing personal, no secrets.
- The slack, github and approvals help topics came in M5.

**Verified**: `team/instructions.test.ts` (5):
- the rules name owner, bot identities, approvals and caps, with none of the
  personal or macOS wording left
- the team-notes seed
- the owner section is absent without an owner and present with one, in
  injection order
- a pane spawns with its owner's name and email, and an unowned pane gets
  none

Budget tests (`agent-instructions-budget`, `preamble`) pass after the rewrite.
The truth tests (every verb named exists) pass. Full suites green: server
unit 249 files / 4,167, web 253 / 4,225, serial 41 / 453.

**Assumptions**:
- The owner section is written at pane spawn: a chat whose owner changes
  (e.g. "Make private" claiming an unowned chat) shows the new owner after
  its next respawn.
- `chat-mode.md` / `agent-modes.ts` needed no change; they speak of "the user",
  which the owner section now defines.

---

## Status after M8

All eight milestones are built and pushed. What a human still has to do is in
`SETUP.md` §0–8:
- the VM and its units
- Tailscale
- the Google OAuth client
- oauth2-proxy
- the Slack app
- the GitHub App
- the publish tunnel
- admins
- caps

Untested on this Mac:
- everything Linux/systemd
- the real Google / Slack / GitHub / Cloudflare integrations
- real SDK cost numbers

Known leftovers:
- the node-link origin-proof plumbing and dead `.settings-passkey` CSS (M1)
- no sidebar lock icon or CLI verb for visibility (M4)
- the approval banner polls rather than riding the event bus (M5)
- upstream code comments still carry the original owner's anecdotes (not
  injected into agents; left to avoid churn against upstream merges)

---

## Upstream merge 1

**What**: merged 9 upstream commits (`ohadpr/muxpad` main, through `fd7be479`)
with a real merge commit, `f992c868`. They were all web: the unread dot on rail
rows, the bottom-bar Unread control, the swipe surface, and keyboard inset. No
conflicts, and nothing re-adds what M1 stripped (the incoming diff was
grepped for broker, msgvault, passkey, Slack-as-user and owner identifiers).
Recipe for next time: `docs/team/UPSTREAM.md`.

**Visibility fixes it surfaced** (separate commit after the merge). The new
dots draw from signals that already ignored M4:
- **Workspace rollups** (`unread`, `attention`, `status`, `agents`) counted
  every tab, so a teammate's private unread chat lit a shared workspace for
  everyone.
  - `decorateWorkspace` now skips tabs the requesting viewer cannot see
    (`viewerTabFilter`, from the request's actor).
  - The event path re-decorates `workspace.updated` per subscriber when the
    workspace holds a private chat. A teammate's action can no longer hide
    the owner's dot, and a viewer never gets one for a chat they can't see.
- **Unread is one flag per chat, not per person**, so a viewer opening a
  teammate's chat cleared the owner's unread. A viewer's `POST …/seen` and
  `…/unread` now answer 204 and change nothing. This corrects my M4
  assumption that it was the viewer's own state.
- **Push notifications went to every device**, including turn summaries from
  private chats.
  - Subscriptions now record their person (team schema v6, `push_owners`).
  - A notification about a chat reaches its owner's devices only. An unowned
    chat goes to the people who can see it; a notification about no chat
    (cron disabled, test) goes to admins.
  - With sign-in off, upstream behaviour is unchanged.

**Verified**: `team/viewer-signals.test.ts` (5):
- the rollup per viewer over HTTP, for owner, admin and teammate
- the rollup per viewer over the event stream, when decorated in someone
  else's context
- a viewer's seen is dropped (tab and pane routes); the owner's is applied
- push routing to owner, admins and unowned chats, and off-mode passthrough

Typecheck clean. Suites: shared 332, server unit 250 files / 4,172, web
255 / 4,236, serial 41 / 453 — all green.

**Left / known**:
- Unread is still a single shared flag. The owner's view is now right, but an
  admin who opens a chat still clears it for the owner, since admins can act.
  Per-person read state would need its own table.
- A tab's own `agents` count includes live child chats even when a child is
  private (a count, no names).
- Devices subscribed before this change have no recorded person and receive
  nothing in proxy mode until they re-subscribe. The web app re-subscribes on
  its next enable/boot check.

## Review round 1

**What**: five adversarial reviews (identity, visibility, connectors,
audit/costs, linux/merge) listed 60 findings, 55 of them distinct. Each one was
checked against the code. Every fix began with a regression test that was seen
to fail on the old code. The decision for each finding (finding → decision →
test → commit) is in `docs/team/REVIEW-R1.md`.

- **Fixed:** 54. Seven of these keep a small leftover part that is accepted
  under the same-account trust model, and REVIEW-R1.md says what each one is.
- **Accepted:** 1. A9: a session started before M7 is charged its old spend
  once, on its first result after the upgrade. It errs toward blocking, never
  toward letting spend past a cap.
- **Not a bug:** 0.

The highlights:

- **Identity.** Proxy mode needs the injected proxy secret. A runner can attach
  only to its own pane. The auth mode fails closed, and the systemd unit
  defaults to proxy.
- **Secrets.** Connector secrets never reach a pane.
- **Route guard.** `/api` is denied by default. A namespace without a policy is
  refused, and a test fails if one is mounted without a policy.
- **Revocation.** Open sockets, the event stream, rollups and push decide access
  again whenever it changes.
- **Ownership.** Move, merge, workspace delete, spawn, session registration,
  crons, apps and publishing all authorize their destination.
- **Cost caps.** Caps are checked at dispatch, including the queue drain and
  `/compact`, and they follow a pane when it moves. Unmetered backends are
  refused while a cap is set.
- **Merge gate.** `node scripts/team-policy-check.mjs` checks the whole tree for
  personal features after a merge.

This also fixes an item left open by Upstream merge 1: a tab's `agents` count
no longer counts private child chats (V15).

**Verified**: typecheck is clean, and every suite passes:

| suite | files | tests |
|---|---|---|
| shared | 22 | 332 |
| server unit | 263 | 4,283 |
| server serial | 41 | 454 |
| web | 255 | 4,236 |

**Left / manual at VM bring-up** (these need infrastructure that can't be used
from this Mac):

- an end-to-end oauth2-proxy run checking the headers on the wire
- `systemd-analyze verify` and a cold-boot and logout run
- real Claude SDK usage across resume, clear and cancel
- confirming the GitHub App has no ruleset bypass

## Review round 2

**What**: four reviews of the round-1 result (fix-bypass, web-ws,
data-upgrade, abuse) listed 29 findings, 25 of them distinct. The abuse
review's four reproducing tests are ported and failed on the old code. Each
decision (finding → decision → test → commit) is in `docs/team/REVIEW-R2.md`.

- **Fixed:** 25. Three keep a bounded leftover, accepted and stated there.
- **Accepted:** 0. **Not a bug:** 0.

The highlights:

- **Publish** takes sources only from the caller's own chats' folders, their
  `$MUXPAD_ARTIFACTS_DIR` or admin-set roots; never config, keys or the data
  dir; every file checked after symlinks; secret-bearing files refused.
- **Browser viewer** forwards no credentials and hides host-internal
  endpoints. Rotate the proxy secret when upgrading from an exposed build.
- **Paths**: percent-encoded API prefixes are refused (they reached the API
  anonymously).
- **Legacy rows** are an admin's until assigned an owner; their schedules do
  not run.
- **People** can be disabled (sign-in, pane keys, sockets, schedules, apps,
  approvals), never deleted.
- **Slack**: agents read, people only post; private channels need
  membership; no DMs; rate limit; broadcasts escaped; reads marked untrusted.
- **GitHub**: a pane's git token is contents-only on one repo.
- **Costs**: the agent cap covers the spawn tree; a per-person limit on
  turns running at once.
- **Upgrades**: the install key rotates on the first team boot; only team
  boots adopt a data dir; usage queries are indexed and the ledger pruned.

**Verified**: typecheck is clean, `node scripts/team-policy-check.mjs` is
clean, and every suite passes:

| suite | files | tests |
|---|---|---|
| shared | 22 | 332 |
| server unit | 275 | 4,356 |
| server serial | 41 | 454 |
| web | 255 | 4,237 |

**Left / manual at VM bring-up**, added to the list above:

- the Slack app needs `users:read.email` (private-channel membership checks)
- existing checkouts re-run `muxpad github setup-git` (repo-scoped tokens)
- check an App-approved PR still shows "review required" on `main`

## Review round 3

**What**: two reviews of the round-2 result. `fix-bypass` (static) found 11
issues and `live` (a black-box run against an isolated team instance) found
11. One more was found while fixing: X1, a schedule's `--watch` command ran
in the server process. That makes 22 distinct issues. Each decision (finding
→ decision → test → commit) is in `docs/team/REVIEW-R3.md`.

- **Fixed:** 19. **Not a bug:** 1 (L11, members creating chats in a
  teammate's team workspace, by decision).
- **Mitigated:** 2 (L1, L6 — see "L1 mitigation" below). Originally: L1 (a member's terminal runs as the server's account) is
  sized at 5–7 days plus a Linux VM (`docs/team/UID-SPLIT-PLAN.md`), so it was
  stopped and reported per the instruction. L6 (terminals not metered) has the
  same fix. SETUP now says a member with a terminal is trusted like an admin.

The highlights:

- **Publish / attach by path**: roots are the artifacts dir or an admin
  allowlist, never a working folder; a missing path gets the same 403 as a
  forbidden one; the copy goes through one pinned handle; the staged bytes are
  scanned and refused unless fully inspected. The CLI and `show_files` stage
  into the artifacts dir first.
- **Schedules**: `--watch` is admin-only; suspended schedules do nothing;
  queued schedule work is re-authorized; a private chat's schedules are
  private; per-person count and minimum interval.
- **Identity**: the name comes from the verified email only; the say key is
  not given to browsers.
- **Data dir**: umask 077, 0700/0600, `UMask=0077` in both units.
- **GitHub** mints by repository ID. **Costs**: the spawn tree has a durable
  root. **Turn limit** covers /compact and reconnects. **Archive** scope is
  applied in SQL, also on nodes. **Browser proxy** uses an exact allowlist,
  and viewers are re-checked per frame.
- **Live harness** is in `test/live-team/` and is a mandatory step in
  UPSTREAM.md. On this commit it reports 261 PASS, 6 FAIL, 0 new; all 6 are
  the known L1/L6 terminal findings.

**Verified**: typecheck is clean, `node scripts/team-policy-check.mjs` is
clean, and every suite passes:

| suite | files | tests |
|---|---|---|
| shared | 22 | 332 |
| server unit | 285 | 4,415 |
| server serial | 41 | 454 |
| web | 255 | 4,237 |
| live harness | 16 scripts | 261 PASS, 6 known-open FAIL, 0 new (before the L1 mitigation) |

**Upgrade notes**: on the first team boot the data dir is tightened once (the
`.perms-0700` marker). Display names stored from headers are cleared. Agents
publish through `$MUXPAD_ARTIFACTS_DIR` (the CLI does this itself). A
publish script that passed a working-folder path from a browser now gets 403.

### L1 mitigation: members get no terminal

**Decision**: the half-day option from `UID-SPLIT-PLAN.md`. In team mode only
admins get terminals. A member cannot create a terminal, attach to one, type
into any pane's pty, or choose a pane's or an app's command. This holds over
HTTP, the pty socket and the CLI, and the UI hides the offer. Agent chats are
unchanged. **Residual:** a member can still ask their own agent to read the
server's secrets. The account split is the real fix, deferred until the
Linux VM exists. Recorded in REVIEW-R3.md (L1 and L6 = MITIGATED) and
SETUP.md.

**Verified**: `terminal-r3` (6 tests, including one showing an admin still gets a working
terminal) failed on the old code. Web tests `me.terminal` and
`ChatStart.terminal` were added. Live harness: **268 PASS, 0 FAIL**, including
TM0–TM6 and CAP8.

## Identity batch: who is who

1. **Sidebar identity.** The signed-in person's chip and name sit at the
   sidebar's foot (desktop and phone sheet). Clicking them opens
   Settings → General, with Sign out beside them.
2. **Message authorship.** `team/authorship.ts`: the chat socket and
   `POST /agent-sessions/:id/send` stamp the VERIFIED identity
   (`message_authors`, team migration v11), which `GET /api/tabs/:id/authors`
   serves. The transcript names the author on every human message. Archive
   search hits carry `author`.
3. **Agent prefix.** Non-owners reach the agent as `[from <name>]`. Forged
   tags and markers get the real sender's tag. The decision is recorded in
   DECISIONS.md.
4. **Rows.** Each sidebar row has an owner initials chip, and private rows
   have a lock (the M4 leftover).
5. **Branding.** The shell (title, favicon, manifest, `data-team`) is
   rewritten server-side in team mode (`team/brand.ts`). The UI adds the
   pill, the green mark, the sidebar strip and "muxpad team" in titles.

**Tests.**
- Server `authorship` (9), which covers client-author spoofing on HTTP and
  the socket, the agent prefix, and forged tags and markers. 4 of these fail
  with the routes stashed.
- Server `brand` (3).
- Web `message-authors`, `ChatTranscript.authors` (viewer rendering),
  `NavTree.identity` and `team`.
- Live harness `attacks-identity.mjs` (ID1–ID11): the agent text over a fake
  runner, the recorded authors seen by a viewer, the HTTP spoof, a private
  chat's authors refused, and the branded shell.
