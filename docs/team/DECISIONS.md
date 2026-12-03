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
