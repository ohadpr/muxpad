# Splitting the server from the agents' account: size estimate (review R3, live #1)

**Goal (decided).** The server, its secrets and its data dir run as `muxpad`.
ptyd, panes and agents run as `muxpad-agents`, which cannot read the server's
env file, data dir, install key or pane-key secret. Panes reach the server
only with their pane key over HTTP. Walls between teammates' agents are out
of scope. Single-user (Mac/dev) mode stays unchanged.

**Estimate: 5–7 working days, plus a Linux VM to verify it.** That is about
twice "a few days", so per the instruction it is NOT started. What makes it
that size, from the code:

## 1. One data dir is shared by both sides today (2–3 days)

The runner (`agent-runner/`), the CLI (`scripts/muxpad`) and the server all
use `MUXPAD_DATA_DIR`. They would need three homes with different owners:

| what | written by | read by | needs to live in |
|---|---|---|---|
| `db.sqlite`, `archive.sqlite`, `api-secret`, `pane-key` secret, `say-key`, `vapid.json`, `public/`, env file | server | server | **server-private**: `muxpad`, 0700/0600 |
| `agent-instructions.md`, `chat-mode.md`, `help/`, `agent-notes.md`, `attachments/` | server | agents | **agent-readable**: `muxpad:muxpad-agents`, 0750/0640 |
| `agent-logs/`, `agent-sessions/`, codex/cursor normalized transcripts | runner | server | **agent-written**: `muxpad-agents:muxpad`, 2750/0640 |

About 30 call sites (server, runner, CLI, node-agent) pick these paths up
from one `MUXPAD_DATA_DIR` and need a second and third root, with the
single-user default still one directory.

## 2. The server reads the agents' home (1 day)

Twenty server files use `homedir()`. The ones that matter here are Claude
transcripts in `~/.claude/projects` (TranscriptReader, the archive indexer,
search), the Claude account pool (`claude-accounts/`, which reads and writes
`~/.claude*`), Codex models and sessions, recent folders, and `safe-cwd`.
Under the split these are the AGENTS' home, read by the server through group
permissions and a new `MUXPAD_AGENT_HOME` setting. The account pool also
WRITES there.

## 3. Member-controlled code the server runs as itself today (0.5–1 day)

- **Cron `--watch` commands** (`cron/watch.ts`) run a member's shell command
  with `exec` in the SERVER process. That already lets any member read the
  server's secrets without a terminal. Under the split they must run as
  `muxpad-agents` (through ptyd, or `sudo -n -u muxpad-agents` with a fixed
  sudoers rule).
- Everything else that executes runs in panes (apps, browser hosts) and so
  moves with ptyd.

## 4. Packaging (1 day)

Today: two systemd USER units for one account (`muxpad service install`).
Needed: system units and two system users. ptyd runs as `muxpad-agents` with
no EnvironmentFile (its env would reach every pane). The ptyd socket lives in
a directory the server's group can reach. umask 077. A sudoers line for cron
watches. Migration of an existing single-account install: chown and split of
the data dir, and moving `~/.claude` to the agents' home. Rewrite LINUX.md
and SETUP.md.

## 5. Verification (needs a VM)

None of this can be shown to work on this Mac: it needs two real Linux users,
systemd system units and the permissions in place. The live harness
(`test/live-team/`) would gain the reviewer's terminal checks (TM1–TM5) and
must run on that VM.

## Tailscale sign-in needs one more piece (0.5–1 day)

`MUXPAD_AUTH_MODE=tailscale` (TAILSCALE-AUTH.md) trusts `tailscale-user-*`
headers on loopback. The split stops agents reading the proxy secret, but
`muxpad-agents` could still connect to `127.0.0.1:<port>` and send a login
header, so the split alone does not protect this mode. The missing piece: the
server listens on a unix socket as well (`muxpad:muxpad`, 0660 or so,
reachable by tailscaled as root), `tailscale serve` points at
`unix:<path>`, and identity headers are honoured only on connections that
came in through that socket. Panes keep using TCP with their pane key. The
WebSocket upgrade path needs the same marker.

## What stays exposed even after the split

All agents share one UID, so one person's terminal can read another's agent
process (`/proc/<pid>/environ` holds that agent's pane key) and connect to
ptyd. A member can therefore act as a teammate's AGENT (read that chat,
including a private one) but not as the teammate (no approvals, no admin, no
proxy secret, no bot tokens). That is the per-person walls question, which
stays out of scope.

## Cheaper options if 5–7 days is too much

1. **Members get no terminal in team mode** (agents and chats only; admins
   keep terminals). About half a day. It closes the one-click browser route
   (TM1–TM5), but not a prompt-injected agent with shell access.
   **Chosen and shipped (R3, L1 = MITIGATED).** The split above stays the
   real fix, deferred until the Linux VM exists.
2. **Cron watch commands run in a pane, not in the server.** About half a
   day, and needed in every option.
3. **Say it plainly in SETUP/DECISIONS** that a member with a terminal is
   trusted like an admin.
