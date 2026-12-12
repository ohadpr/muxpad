# Running team-muxpad on a Linux VM (systemd)

Status: **written on macOS, not yet run on Linux.** The unit files are generated
by `scripts/muxpad service install`; on this Mac only the generator itself was
exercised (`muxpad service print` via a test). Everything below that touches
systemd, `loginctl`, apt or a real VM is **untested** until someone runs it —
please record what happened in `PROGRESS.md`.

## Shape

One shared Linux account (call it `muxpad`) runs everything — this is the
"trusted team, one shared account" decision. Two systemd **user** units under
that account, lingering enabled so they survive logout and reboot:

| unit | runs | restart cost |
|---|---|---|
| `muxpad-ptyd.service` | `node server/dist/ptyd/index.js` — owns every pane's pty | **kills every chat and terminal** |
| `muxpad.service` | `node server/dist/index.js` — HTTP + WebSocket on `127.0.0.1:7777` | none for panes; browsers reconnect |

`muxpad.service` has `Wants=muxpad-ptyd.service` (not `Requires=`): starting the
server starts ptyd, but stopping/restarting/crashing the server never touches
ptyd. Deploys therefore restart `muxpad.service` only.

Data lives in `~muxpad/.muxpad` (sqlite DB, ptyd socket, transcripts archive,
published artifacts). In team mode it is 0700 and everything in it 0600/0700:
both units set `UMask=0077`, and the server tightens anything older once on
boot (review R3, L10). The account split that would keep panes away from it
entirely is sized in `UID-SPLIT-PLAN.md` and NOT built: today a terminal or an
agent runs as `muxpad` and can read it. Keep it on local disk, and START IT FRESH: do not copy
a personal muxpad's `~/.muxpad` onto the VM. If one is reused anyway, the
first boot moves its `agent-notes.md` aside to `agent-notes.imported-*.md`
(out of every agent's prompt) and deletes help pages for retired topics;
review the imported file before copying anything back (review R1, L5).

## One-time setup (as root / a sudoer)

```sh
# 1. packages: Node 22+, pnpm, a compiler for node-pty, git, tailscale
sudo apt-get update
sudo apt-get install -y build-essential python3 git curl jq
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs
sudo corepack enable            # provides pnpm (packageManager pins the version)

# 2. the shared account
sudo useradd --create-home --shell /bin/bash muxpad
sudo loginctl enable-linger muxpad   # user units run without a login session
```

`jq` is required by the `muxpad` CLI.

**Chromium for the headless browser is NOT installed on first use.** Nothing
downloads it automatically; this said otherwise, and the first team server ran
for weeks with the whole browser stack present and no binary under it, so its
agents reported having no browser at all. Install it explicitly, as part of
setup:

```sh
sudo npx --yes playwright@1.64.1 install-deps chromium   # system libraries
sudo -u muxpad bash -lc 'cd ~/muxpad && npx playwright install \
  chromium chromium-headless-shell'
```

It lands in `~muxpad/.cache/ms-playwright`, which is where `findChrome` looks
on Linux (`server/src/browser/findChrome.ts` — the root is per-platform, and
being macOS-only is the other half of why this never worked here). Confirm
with `muxpad browser probe https://example.com --eval=document.title`.

## Install / upgrade (as `muxpad`)

```sh
sudo -iu muxpad
git clone https://github.com/trayoai/muxpad-team.git ~/muxpad-team
cd ~/muxpad-team
pnpm install --frozen-lockfile
pnpm build
./scripts/muxpad service install     # writes ~/.config/systemd/user/muxpad*.service,
                                     # ~/.config/muxpad/env (template, mode 600),
                                     # enables + starts both units
```

Then edit `~/.config/muxpad/env` (see `SETUP.md` for every variable) and
`systemctl --user restart muxpad`.

`systemctl --user` needs `XDG_RUNTIME_DIR`; `sudo -iu muxpad` gives a login
shell where it is set when lingering is on. If it says "Failed to connect to
bus", run `export XDG_RUNTIME_DIR=/run/user/$(id -u)`.

Upgrade:

```sh
cd ~/muxpad-team && git pull && pnpm install --frozen-lockfile && pnpm build
systemctl --user restart muxpad          # NOT muxpad-ptyd — that kills every pane
```

Logs: `journalctl --user -u muxpad -u muxpad-ptyd -f`. The `muxpad
status|stop|restart` verbs detect the units and route through `systemctl
--user` (same rule as launchd on a Mac: only the default data dir does).

## Agent model login

Agents run the `claude` CLI / Agent SDK as the `muxpad` user, so log in once
as that user with the shared Trayo account (`claude login`), or set
`ANTHROPIC_API_KEY` in `~/.config/muxpad/env`. Codex/Cursor likewise if used.

## Front door

`MUXPAD_HOST` stays `127.0.0.1`. Reachability comes from Tailscale + the auth
proxy described in `SETUP.md` (milestone 3). Do not bind `0.0.0.0`.

## What differs from macOS

- No `caffeinate` (KeepAwake no-ops), no APFS clone in the archive (falls back
  to a copy) — both already handled in code.
- The removed credential broker was macOS-only; nothing replaces it (the team
  connectors are server-side bot tokens, `SETUP.md`).
- Tailscale binary lookup falls back to `PATH` on Linux.
