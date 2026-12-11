# team-muxpad — decisions (agreed with Ohad 2026-12-03)

Goal: a multiplayer fork of muxpad for the Trayo engineering team: spin up/edit/stop agents
(scheduled, triggered, ad hoc), watch them in the cockpit UI, have them report to Slack and open PRs.
General-purpose, not coding-only. Reference jobs: (A) 5-min prod log anomaly watcher → Slack + PR;
(B) onboarding/session-log review → Slack.

| Topic | Decision |
|---|---|
| Repo | Private repo under the **trayoai** GitHub org (so others can be invited). Forked from muxpad AFTER the current muxpad work is committed, anonymized and pushed. |
| Host | A Linux VM on Trayo's existing big VM server. |
| Sign-in | **Google sign-in (Trayo Google accounts), and the app is reachable only over Tailscale.** Accounts are created on first Google login. |
| Visibility | **Team-visible by default, opt out to private.** Everyone can watch every chat/agent read-only; only the owner (or an admin) can send to, edit, stop, or delete it. |
| Isolation | **Trusted team on one shared Linux account** (like a shared dev server). Per-person walls deferred. |
| Model billing | One shared Trayo-paid Claude subscription/account powers all agents. |
| Slack / GitHub identity | **One Trayo bot** (Slack app) and **one GitHub App**; posts/PRs say which person's agent sent them. No personal tokens. |
| Approvals | **None for safe actions** (Slack posts, opening PRs). Agents must interact with Slack freely, no passkey approval flow. Risky actions (deploys, prod writes) need the owner's approval. |
| Publishing | Keep, published under a Trayo-owned domain, with who-published-what logged. |
| Personal features | **Strip** from the fork: msgvault (mail/calendar), Slack-as-user broker + passkey approvals, Ohad's agent-notes/territory, personal crons/apps. |

## Build order (from /tmp/team-agents-eval/muxpad-multiplayer.md)
1. Fork + strip personal features
2. Linux systemd packaging for the main server + ptyd
3. Google login behind Tailscale (auth proxy), users table
4. Owner + visibility on workspaces/tabs/panes/sessions/crons/apps/tasks; WS broadcast filtering
5. Slack bot + GitHub App connectors, no approval for safe actions
6. Audit log; publish attribution on Trayo domain
7. Per-agent/per-user cost caps
8. Agent instructions rewritten for team context

## Identity batch (2026-12-04): everyone always knows who is who

| Topic | Decision |
|---|---|
| Message author | Stamped server-side from the verified identity at send time (`message_authors`: tab, time, text key, user id; no text). Client-supplied author fields are ignored. Shown on every human message in team mode, the owner's included. |
| What the agent sees | A non-owner's message arrives as `[from <name>] …` (name = display name, else the email local part). **The owner's messages stay unprefixed**, because every prompt in the agent's own chat would otherwise carry noise. That makes the tag forgeable, so any text that STARTS like a tag or a muxpad machine marker always gets the real sender's tag in front, owner included. An agent's (pane-key) message that starts like a tag gets `[from agent: <chat>]`. The tag goes after a leading `@` direction block, so its card still renders. |
| Non-human labels | Schedules keep their `⏱ <name>` notice and chat-to-chat sends their "from <chat>" card. In team mode the sending chat comes from the caller's pane key, not from the request's `from_pane`. |
| Branding | Team mode serves the shell as "muxpad team", with a green favicon and mark and a "<MUXPAD_TEAM_NAME, default Trayo> team" pill. The accent is a brand colour layered over the themes (mark, pill, sidebar strip, people chips), not a replacement for the eleven themes' `--accent`. No code, CLI or env renames. |

---

## Corrections and later decisions (2026-12-10)

Everything above was agreed on 2026-12-03 and 12-04 and then **stopped being
updated**, while the two largest decisions in it were reversed. A record that
is wrong about the big things is worse than no record, because it is still
quoted. What follows is what is actually true.

### Reversed

| Topic | Said above | Actually decided |
|---|---|---|
| Repo | A fork into a private repo under the **trayoai** org | **NOT a fork. Team is a MODE of the one muxpad repo**, gated on `MUXPAD_AUTH_MODE` (unset = solo). The fork was abandoned after measuring ~25 conflicts/day of divergence: two codebases meant every solo fix needed porting for ever. Measured at merge time: 268 files changed, of which **149 are new files** — team mode is overwhelmingly additive, which is why it can be a mode at all. |
| Personal features | **Strip** msgvault and the Slack-as-user broker + passkey approvals | **The broker stays**, as the single-user path. It is not stripped, it is *not mounted* in team mode. Solo keeps msgvault, Slack-as-the-user and passkey approvals exactly as before. |

### Added since

| Topic | Decision |
|---|---|
| Sign-in | **Tailscale, not Google/oauth2-proxy.** The app is tailnet-only, and Tailscale has already signed the person in — `tailscale serve` passes a verified `tailscale-user-login`. Being on the tailnet IS the authorisation; the tailnet invite is the gate. No Google OAuth client, no oauth2-proxy, no cookie secret, no domain allowlist required. `proxy` mode remains for any deployment that is not tailnet-only. See `TAILSCALE-AUTH.md`. |
| Identity shown | **The login, not the display name.** `tailscale-user-name` is editable by the person at their own IdP, so trusting it reopened the attack proxy mode had already closed (Review R3 live #5): a member renames themselves to a colleague and signs Slack posts as them. People are shown by their login. |
| Secrets | **Not a vault, and not called one.** A 0600 file beside the database that any agent on the machine can read. It exists to keep keys out of chat logs, not to withstand an attacker with machine access, and the code says so. Versioned: a write adds a version, `history` shows lengths and authors (never values), `revert` restores one as a new version. Values arrive by `muxpad secret set NAME --stdin`, so a key on disk can be piped in without passing through an agent's context. Storage could later move (GCP) — the **interface** must not. |
| Model billing | **Subscriptions, pooled, and contributing is OPTIONAL.** The welcome screen suggests connecting a personal Claude subscription and explains why; skipping it costs nothing and is never nagged about. One person may contribute several. `AccountPool` already does priority-ordered failover on quota. Pooled accounts share a **muxpad-owned** profile root (`<dataDir>/claude-pool`), never anyone's personal `~/.claude`. See `CLAUDE-POOL.md`. |
| Approvals | Team is **approve-by-default** for safe actions, as above. The passkey approval flow is solo-only (it belongs to the broker). |
| Federation | The owner's own muxpad will federate to the team instance so he keeps one UI. **The host dials out and a node only ever listens**, which fits the one-way tailnet and needs no inbound hole in his Mac. Identity across that link comes from **`tailscale whois` on the direct connection** — authoritative, derived by tailscaled from the source address, unforgeable by the peer — never from `tailscale-user-*` headers, which are a serve-path mechanism. A federation endpoint must therefore be its own listener on the tailnet IP. |
| Federated visibility | **Admin is a capability, not a lens.** The federated view defaults to what that person would see browsing the app — their own chats plus what is shared or public — with a switch to widen it. Being an admin does not put everyone's chats in front of you, and private stays private. |
| Host | A **new** VM on Trayo's existing hardware, not the existing work VM and not the owner's Mac. Team muxpad gives admins terminals and runs agents that execute arbitrary commands, with other people on it. |

### Still open

- Whether pooling personal subscriptions across people fits Anthropic's terms.
  Raised, and the owner's call was to proceed with subscriptions and buy more
  for the machine if needed. Worth re-checking before the team grows.
- The UID split (`UID-SPLIT-PLAN.md`) remains deferred. Until it lands, a
  process on the box can impersonate anyone — in tailscale mode this is
  *wider* than proxy mode on a multi-account Linux host, because there is no
  secret to read. One shared account is the assumption; if that changes, read
  `TAILSCALE-AUTH.md` § residual first.
