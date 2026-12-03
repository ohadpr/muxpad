# muxpad as a multiplayer Trayo team instance — read-only assessment

Assessed 2026-12-03 from the repo at `~/Dropbox/Computer/MyDev/2026/muxpad` (HEAD 3a8dea24). Nothing built, installed or run.

**Bottom line:** muxpad is built, deliberately and in writing, as a *one-person* cockpit: "reachability IS authorization, and the boundary is the tailnet" (`server/src/same-origin.ts:14`). There is no user concept anywhere in the data model, and every agent runs as the same OS user with the same home dir. It *does* mostly run on Linux already (remote "nodes" run ptyd + `muxpad-node` under systemd today). A **trusted-team MVP** (everyone shares one VM, Tailscale identity as login, owner/visibility on rows, shared Trayo bot credentials, an audit log) is roughly **4–6 engineer-weeks**. A **properly isolated** instance (per-user OS separation, team approval flow in the broker, per-user model accounts, cost caps) is **~2–3 months**, and the hardest part is the security model, not the UI.

---

## 1. What is single-user today

| Area | State today | Evidence |
|---|---|---|
| **Login / API auth** | None by default. Optional shared bearer secret (`MUXPAD_API_AUTH=off\|observe\|enforce`, default `off`). One secret per install = one identity. | `server/src/api-auth.ts:1-130` (file note says it explicitly: "muxpad has had no answer to [who is calling]"); `server/src/same-origin.ts:1-30` (CSRF guard only) |
| **What an unauthenticated caller gets** | "not a subset of the UI; it is the machine": `POST /api/tabs/:id/panes` takes a shell `startup_cmd`, `/api/apps` autostarts a command on boot, `/api/crons` schedules agent work, `/api/publish` puts any readable path on the internet, `/ws/agent-runner/:paneId` newest-socket-wins can hijack a live chat. | `server/src/api-auth.ts:24-32` |
| **Identity on agents / crons / apps** | No `owner`/`user_id`/`created_by` column in any table. `crons` has name/schedule/prompt/target/cwd/model/backend but no owner. | `server/src/store/migrations.ts:373-400` (crons), table list at `:37-2006` (workspaces, tabs, panes, agent_sessions, crons, cron_runs, apps, nodes, chat_actions, tasks, push_subscriptions — none carry a user) |
| **Pane identity** | Per-pane HMAC key from one install secret; self-described as a bearer token that leaks via env, "against an adversary neither version works — same uid, same home directory". | `server/src/pane-key.ts:1-40` |
| **Approvals** | Broker pairs **one** human browser (`humanPaired` flag, single `__Host-muxpad-human` cookie). Multi-member approval mode exists only as an undeployed candidate whose trust prerequisites "have NOT been established". | `broker/human-session.mjs:11-25`; `broker/NODE-AUTH.md:1-30`; `broker/README.md` ("Do not run this unreleased installer yet") |
| **Credential broker** | Slack and msgvault are wired to *Ohad's* accounts: Slack posts go out **as the user** (user token), msgvault is his personal mail/calendar, connectors are host-scoped ("Email will be the mini's, Slack the work VM's"). Broker install is macOS LaunchDaemon + `/Library/muxpad-broker`. No GitHub / logs / DB connector exists. | `server/src/connectors/scope.ts:6-16`; `server/src/connectors/registry.ts` (verbs: slack.*, msgvault/calendar.*); `server/src/slack-broker.ts:2-20` (darwin-only discovery of `/Library/muxpad-broker/setup-public.json`); `broker/install.sh:135`, `broker/install-tsnet.sh:68` (`process.platform !== 'darwin'` → abort) |
| **Agent backends / model accounts** | Claude (Agent SDK, uses the local `claude` login), Codex, Cursor. Multiple Claude accounts are a *failover pool* that **shares one `projects` dir** — every transcript visible to every account. No per-user account routing. | `server/src/agent-runner/backends/{claude,codex,cursor}.ts`; `docs/claude-accounts.md` ("sharing `projects` means sharing every transcript") |
| **ptyd** | No authentication by design; its unix socket's file perms are the whole security. Every pane is a shell as the one UID. | `server/src/node-agent/index.ts:24-32` (quotes ptyd's own stance) |
| **Browser UI** | One sidebar, one set of workspaces, one prefs table (`app_prefs`, `globals`), one push-subscription list, one unread state. No notion of "mine vs team". | `server/src/store/{PrefStore,GlobalsStore,WorkspaceStore}.ts`; migrations `push_subscriptions` (`:250`) |
| **Headless browser** | Per-session Chromium profiles all under the same UID — agents can read each other's cookie jars. | `server/src/browser/{BrowserProfile,CookieJar,SessionBrowser}.ts` |
| **Publish** | Public internet via cloudflared quick/named tunnel, any path the server can read, no per-user attribution. | `server/src/tunnel/{run,named,cloudflared}.ts`; `server/src/routes/publish.ts` |
| **Cost / quota** | A quota *card* (reads Claude usage %) and account failover. No per-user or per-agent spend cap. | `scripts/quota-card.mjs`, `scripts/quota-probe.mjs`, `server/src/claude-accounts/pool.ts` |
| **Agent instructions** | Generated instructions assume one owner ("Slack goes out AS THE USER", "the user's own mail") and personal territory. | `server/src/agent-instructions.ts`, `server/src/agent-modes.ts` |

## 2. Does it run on Linux?

**Mostly yes, but the main server has never been the control plane on Linux in production.**

- **Already Linux today:** remote nodes — ptyd + `muxpad-node` as systemd user units with `loginctl enable-linger` (`scripts/muxpad:5060-5095`). That is how the Trayo VM is attached now. Code explicitly handles Linux shells (`server/src/agent-tab.ts:228`), Playwright Chromium (`server/src/browser/findChrome.ts:28,185`), loopback quirks (`server/src/url-health.ts:154`). Broker code itself supports Linux paths (`broker/broker-paths.mjs:10,22` → `/opt/muxpad-broker`, systemd), and `broker/main.mjs:22-29` accepts linux.
- **macOS-only bits you'd have to replace or skip:**
  - `scripts/muxpad` start/stop/restart route through `launchctl` for the default install (`:109-160, 263, 421-464`); the pid-file/`setsid` path exists and is what isolated instances use, so Linux works but needs systemd units for the *main* server (only `node` has a generated unit). Size S.
  - Broker installers are LaunchDaemon-only (`broker/install.sh:135`, `install-tsnet.sh:68`, `update-code.sh:185-224`); a Linux systemd installer does not exist. Size M (security-reviewed root install).
  - `slack-broker.ts:5` discovers the broker only on darwin (env var `MUXPAD_SLACK_BROKER_URL` works elsewhere).
  - `KeepAwake` (`caffeinate`) no-ops off darwin — fine on a server. `archive/Reclone.ts:190` APFS clone → falls back. Tailscale binary lookup prefers `/Applications/Tailscale.app` (`server/src/tailscale-bin.ts:33`) but has a PATH path.
  - Keychain mentions are guidance text only (`agent-instructions.ts:808`).
- **Unverified:** a full main-server + web + broker stack booting on a clean Linux VM. I did not run it. The serial test suite spawns real ptyd/server processes and is run on macOS.

## 3. Minimal plan to make it multiplayer (ordered by effort)

Assumption: Trayo's 5–10 engineers trust each other with shell on one VM (same as sharing a dev box). If they don't, step 9 moves to the front and the estimate roughly doubles.

| # | Step | Size | Notes |
|---|---|---|---|
| 1 | **Linux control-plane packaging**: systemd units for ptyd + main server + (later) broker; data dir on local disk; build once. | S (2–3 d) | Node units already templated in `scripts/muxpad:5060`; copy the pattern. |
| 2 | **Login = Tailscale identity.** Serve via `tailscale serve` and trust `Tailscale-User-Login` headers (or `tsnet` WhoIs), bind server to 127.0.0.1 only; flip `MUXPAD_API_AUTH=enforce` for non-browser callers (panes keep pane-keys). Google SSO via oauth2-proxy is the alternative if not everyone is on the tailnet. | S–M (3–5 d) | The `observe` mode in `api-auth.ts` is exactly the tool for finding callers that would break. |
| 3 | **`users` table + owner columns**: add `owner` to workspaces, tabs/panes, agent_sessions, crons, cron_runs, apps, tasks, chat_actions, publish index, push_subscriptions; stamp from request identity; crons/apps fire "as" owner. | M (1–1.5 wk) | ~10 tables, ~60 routes in `server/src/routes/`. Mostly mechanical but wide. |
| 4 | **Visibility**: per-row `visibility = private\|team`; sidebar filters to mine + team; "team" workspaces for shared jobs (use case A/B crons). Everyone can see team agents' transcripts; only owner (or admin) can kill/edit/respawn. | M (1 wk) | Touches `tab-list.ts`, `ws.ts` broadcast filtering, web `NavTree`. WS fan-out filtering is where leaks would hide. |
| 5 | **Audit log**: append-only table of (who, verb, target, payload hash, time) for pane spawn, send, cron CRUD, publish, connector calls, approvals. Read-only page. | S (2–3 d) | `chat_actions` is already a per-act record; generalise it. |
| 6 | **Team-scoped connectors as BOT identities**, not users: Slack *app/bot* token (not a user token), GitHub App (PR creation from use case A), log/analytics read tokens. Inject per-workspace via env or a small server-side secret store; keep "write needs approval" from `connectors/registry.ts`. | M (1–2 wk) | Requires *reversing* a deliberate rule ("no bot identity", standing rules + `slack-broker.ts`). Approval UI must accept *any team member* (or the job's owner) as approver — today it is one paired browser. |
| 7 | **Model credentials**: start with ONE shared Trayo Claude/Codex org API key (or Team/Enterprise seat used as service account) per instance; optional per-user override = per-user `CLAUDE_CONFIG_DIR` chosen by owner at spawn. Note the account pool shares `projects` — must split per user if per-user accounts are used. | M (1 wk) | Check Anthropic/OpenAI ToS on sharing a subscription login across people; API keys are the clean path. **Unverified** which Trayo plan they're on. |
| 8 | **Cost caps**: per-agent and per-user daily $ budget from SDK usage events; cron auto-disable on breach; card in UI. | M (1 wk) | Nothing exists beyond the quota card. |
| 9 | **Real isolation**: per-user OS user (or container/VM) for panes; ptyd per user; broker under its own UID on Linux; split browser profiles. Without this any member's agent can read every other member's transcripts, env (pane keys), cookies and the API secret. | L (4–6 wk) | ptyd/node-link already support "many hosts"; a per-user ptyd behind `muxpad-node` is the natural seam. |
| 10 | **Instructions/agent prompt rewrite** for team context (who "the user" is per chat; Slack goes out as bot). | S (2 d) | `agent-instructions.ts`, `agent-modes.ts`. |
| 11 | **Webhook triggers** (no inbound webhook route exists; triggers are cron + `--watch`). Not required for A/B (5-min cron covers both). | S–M | Optional. |

**Totals:** steps 1–5, 7, 10 (trusted team, shared VM, bot connectors without the broker's passkey ceremony) ≈ **4–6 eng-weeks**. Adding 6 with a team-capable approval broker, 8, and 9 ≈ **2–3 months**.

## 4. Hardest unknowns

1. **Same-UID is the whole security model.** Every comment in the codebase says the real fix is "a broker under a second OS user" and that same-uid agents can read everything. Multiplayer turns "a helpful agent reaching for a tool" into "a colleague's prompt-injected agent reading your transcripts and tokens". Whether Trayo accepts shared-shell trust decides whether step 9 is optional or first.
2. **The approval broker is single-human and macOS-installed**, and its multi-member mode is an undeployed candidate with unestablished prerequisites (`broker/NODE-AUTH.md`). A team approval story (who may approve an outward Slack post / PR; can the job owner approve their own cron's action at 3 a.m.?) is a design question, not a port.
3. **Philosophy reversal on Slack identity.** muxpad deliberately removed bot identity; team use wants exactly a bot. Low code cost, but it cuts against a lot of encoded rules/tests.
4. **Model account licensing & attribution.** Sharing a Claude subscription login among 10 people vs. API-key billing; per-user cost attribution depends on which.
5. **WS broadcast and transcript fan-out leakage.** The server pushes tab/pane state to every socket; retrofitting per-user filtering into `ws.ts`, `tab-list.ts`, transcript subscriptions and search (`muxpad search` over the session archive) is where private rows would leak.
6. **Operational maturity on Linux as the hub** — unverified; it's a one-person, fast-moving codebase (huge test suite, but tuned to one Mac, ~120 live panes). Upgrades today are "never restart ptyd"; a team instance needs a deploy story that doesn't kill 10 people's agents.
7. **Maintenance owner.** muxpad's velocity comes from one owner shaping it to himself; a team fork either diverges or forces every feature to carry an owner/visibility dimension.
