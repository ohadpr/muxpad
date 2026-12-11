# Review round 3: decisions

Two reviews of the R2 result (`8bd1d40c`):

- **`fix-bypass`**: a static review of the R2 fixes. It found 11 issues: 6 high and 5 medium.
- **`live`**: a black-box run against an isolated team-mode instance. It found 11 issues and came with a re-runnable harness.

The harness is now in the repo as `test/live-team/` (see "The live harness" below).

Same rules as rounds 1 and 2. Every finding was checked against the code first, then got one of:

- **FIX**: a regression test was written first and seen to fail on the old code, then the fix went in.
- **ACCEPTED**: only for something NOT reachable by a browser user or from the network. The reason is given.
- **NOT A BUG**: the code (or a decision) shows why.

**Totals.** 22 findings plus 1 found while fixing (X1), so 23 in all. One is reported twice: live #3 = F1. That leaves **22 distinct** issues.

- **19 FIXED.**
- **2 MITIGATED: live #1 and live #6** (your decision after the sizing below): in team mode, members get no terminal. The residual is stated in the L1 row.
- **1 NOT A BUG** (live #11, by decision).
- The account split first decided for #1 was sized before being built: **5–7 working days plus a Linux VM**. It was stopped and reported (`UID-SPLIT-PLAN.md`). You then chose the half-day option: members get no terminal in team mode. The split stays the real fix, deferred until the VM exists.

**Labels.** F = fix-bypass, L = live. The number is the finding's position in its report.

## Commits

| commit | chunk |
|---|---|
| `297852e1` | schedules: watch commands admin-only (they run as the server); suspended schedules do no work; queued schedule work re-authorized; private chats' schedules private; per-person count and minimum interval |
| `9e8452f2` | publish and attachments: roots are the artifacts dir or an admin allowlist; one 403 for missing and forbidden; by-path attachments use the same policy; pinned copy; staged bytes scanned, failing closed |
| `07ac1e3f` | identity: name from the verified email only; the say key is refused to browsers |
| `a5fe8319` | data dir: umask 077, 0700/0600, `UMask=0077` in both units |
| `061d63df` | GitHub: owner/name resolved against the installation, minted by repository id |
| `84f870b3` | costs: a durable budget root per spawn tree |
| `98cccf94` | turn limit: /compact and reconnecting turns hold a slot |
| `92254a99` | archive: hidden panes dropped in SQL, locally and on nodes |
| `9dbff2b6` | browser proxy: exact allowlist; host matches whole paths |
| `89a46919` | browser viewer: outbound frames re-checked; a rebind re-decides viewers |
| (this commit) | the live harness in `test/live-team/`, this write-up, SETUP/LINUX/UPSTREAM |

## The critical one: the browser terminal is the service account (L1)

| # | decision | what |
|---|---|---|
| L1 | **MITIGATED** — members get no terminal | A member's terminal is a shell running as the account the server runs as. It can read the env file, the install key and the pane-key secret, and from there act as anyone. The agreed fix is to run the server, its secrets and its data dir as `muxpad`, and ptyd, panes and agents as `muxpad-agents`. Sizing it in the code (`docs/team/UID-SPLIT-PLAN.md`): (1) the data dir is shared by server, runner and CLI, and would need three owners; about 30 call sites. (2) The server reads the agents' home: transcripts, the Claude account pool, Codex. (3) Cron watch commands run in the server. (4) Packaging: system units, two users, ptyd with no env file, socket group, migration. (5) It can only be shown working on a Linux VM. **Estimate: 5–7 days.** Stopped per the instruction. Done meanwhile, because every option needs it: item (3), as X1 below. The cheaper options are in the plan. **What was done (your decision):** in team mode a non-admin person cannot open a shell tab or pane, convert a chat to a terminal, attach to a terminal over the pty socket, type into ANY pane's pty (HTTP `/input` or the socket; an agent chat's pane is an interactive shell underneath, so its pty is read-only for members), set a pane's command, shell or env beyond a plain `muxpad agent …` (no shell metacharacters), or define an app's command (the CLI goes through the same HTTP routes). The UI hides the Terminal offers. Admins keep terminals; agent chats are unaffected; agents (pane key) and the install keep their reach. Tests: `terminal-r3` (6, incl. an admin still gets a terminal), web `me.terminal`, `ChatStart.terminal`; harness TM0–TM6 (TM6 = an admin's terminal runs a command), W7a (a member cannot watch a terminal). **Residual (explicit): a member can still ask their own agent to read the server's secrets** — the agent runs as the same Linux account, and with the env file, install key or pane-key secret it can act as anyone. **The full account split (`UID-SPLIT-PLAN.md`) is the real fix, deferred until the Linux VM exists.** |
| L6 | **MITIGATED** with L1 | Cost caps did not meter a member's own terminal (`claude -p` in a shell). Members no longer have one (harness CAP8 passes: the input is refused). Residual: an admin's terminal, and what a member's agent runs as a shell command, are unmetered; both close with the account split. |
| X1 | **FIX** `297852e1` (found while sizing L1) | A schedule's `--watch` command runs `exec` **in the server process**, so any member who could create a schedule could read the server's secrets without a terminal. Fixed: in team mode a watch command can only be created by a signed-in admin. At fire time it runs only if its owner is still an active admin; otherwise it is recorded as `watch:refused`. Test: `cron-r3` "watch commands run as the server". |

## Publish and attachments (L2, L3 = F1, L7, F2, F3)

| # | decision | what |
|---|---|---|
| L3 = F1 | **FIX** `9e8452f2` | The roots were "every working directory of a pane you own", and you choose that directory yourself. A shell chat opened in a teammate's worktree made it publishable. The roots are now only folders the server assigned or an admin listed: the owner's `$MUXPAD_ARTIFACTS_DIR` (a real directory this process owns, not a link) and `MUXPAD_PUBLISH_ROOTS`. Paths resolve with `realpath.native`, so a case-insensitive spelling collapses to one name. `muxpad publish` (the CLI) and the runner's `show_files` copy the source into the artifacts dir first, with the agent's own rights, so agents publish exactly as before. Test: `publish-r3` "a working directory you chose is not a publish root" (3). |
| L2 | **FIX** `9e8452f2` | `attachments/by-path` read any file the server could read. In team mode a signed-in person is refused (a browser uploads instead), and an agent gets the publish source policy. The staged copy is inspected before it is kept. Large media skips only the content scan. Test: `publish-r3` "attachments by path" (2). |
| L7 | **FIX** `9e8452f2` | Publish ran `stat` on the path before deciding, which answered "does this file exist?" for any path. The policy now decides first, and a missing path gets the same 403 and message as a forbidden one. Test: `publish-r3` "no existence oracle". |
| F2 | **FIX** `9e8452f2` | The scan let through bytes it never read: files above the limit, archives, read errors and other encodings. Now the STAGED copy is scanned, and anything not fully inspected is refused: over 8 MB, an archive (zip, gzip, tar, 7z, rar, xz, zstd, bzip2, by magic bytes), or a read error. Text is read as latin1 and as UTF-16 in both byte orders. More credential shapes are matched: AWS keys, `sk-ant-`, OpenAI, Google API keys, `scheme://user:pass@`, docker `auth`, GitHub PATs. Files are also refused by name: `.env*`, `*.pem`/`*.key`, `id_rsa*`, `credentials*.json`, `.npmrc`/`.netrc`/`.pgpass`. One bad file refuses the whole directory. Test: `publish-r3` F2 table (8). The scan is a seatbelt, not the wall: an agent can encode anything its account can read, so the wall is the roots plus L1. |
| F3 | **FIX** `9e8452f2` | The check looked at a path string and copied a different read. Now each file is opened with `O_NOFOLLOW`, its device and inode are checked against what was authorized, and it must have exactly one link. It is copied through that same handle into private staging, and the scan runs on that copy. A hard link and any non-regular file are refused. Test: `publish-r3` "a hard link…". **Residual, ACCEPTED:** if a writer in the SAME account swaps a parent directory between `realpath` and `open`, the swap is not caught. Only a same-account process can do that (an agent or a terminal, which is L1). A browser cannot. |

## Schedules (L4, L8, F10, F11)

| # | decision | what |
|---|---|---|
| L4 | **FIX** `297852e1` | A schedule on a private chat was created team-visible. Now a schedule that touches a private chat (its target, its result tab, or a private workspace) is private on create and on edit. Making the chat private makes its schedules private. Asking for team visibility while it touches a private chat gets 409. Test: `cron-r3` (2). |
| L8 | **FIX** `297852e1` | There was no per-person schedule count and no minimum interval. Now `MUXPAD_MAX_CRONS_PER_USER` (default 25) gets 429, and `MUXPAD_CRON_MIN_INTERVAL_MIN` (default 5) gets 400. Both apply to members on create, edit and enable. Test: `cron-r3`. |
| F10 | **FIX** `297852e1` | A suspended schedule (legacy ownerless, or with a disabled owner) still ran its watch command. Now a suspended schedule records `suspended` and does no work at all, and the row is read again after the watch before anything else happens. Test: `cron-r3` (2). |
| F11 | **FIX** `297852e1` | Queued schedule work outlived the authorization that admitted it. Queued text that carries a schedule marker is now re-authorized when it drains and on every access change, and dropped if the schedule may no longer drive that chat. That covers a deleted schedule, a disabled owner, and a private schedule whose chat is now shared. Test: `cron-r3` (2). |

## People and keys (L5, L9, L10)

| # | decision | what |
|---|---|---|
| L5 | **FIX** `07ac1e3f` | The display name came from `X-Forwarded-User`, which oauth2-proxy passes through from the browser. Bob signed Slack posts as `admin@trayo.ai`. Now no name header is read: a person is their verified email, shown as its local part. Names stored by older builds are forgotten on the next request. The SETUP proxy config no longer injects a name header. Test: `identity-r3` (2). |
| L9 | **FIX** `07ac1e3f` | `GET /api/say/key` (the install-wide `muxpad say` marker) was readable by any browser. In team mode a person now gets 403. Agents (pane key) and the install still get the key. Test: `identity-r3`. |
| L10 | **FIX** `a5fe8319` | The data dir and its contents were created 0644/0755. Now the team server runs under umask 077 and the data dir is 0700. Existing contents lose their group and other bits once, recorded by a marker. Both systemd units set `UMask=0077`, and a team-mode ptyd started any other way sets it itself. The runner's agent logs are 0600 whatever the umask. The live harness caught that last one with its new `DP2` check. Single-user mode is unchanged. Tests: `data-perms`, `cli-systemd` "both units…", harness DP1/DP2. |
| L11 | **NOT A BUG** (decision) | Members creating chats in a teammate's team-visible workspace is intended. |

## Connectors, budgets, archive, browser (F4–F9)

| # | decision | what |
|---|---|---|
| F4 | **FIX** `061d63df` | The git credential minted by repository NAME only, so `evil/fixture` got a token for the installation's own `fixture`. Now owner/name is resolved against the installation (a repository it does not have gets 403), the token is minted by repository ID, and the audit records the canonical name and ID. A token minted while the pane's owner was disabled is withheld. Test: `github-r3` (3). |
| F5 | **FIX** `84f870b3` | Deleting a parent chat dropped its spend from the surviving children's tree. Now every chat records the root of its spawn tree when it is created (a trigger, so every creation path is covered), and every spend records that root. Deleting a parent no longer refunds the tree. Existing rows are backfilled. Test: `costs-r3` (3). |
| F6 | **FIX** `98cccf94` | The running-turn limit covered only sends. Now `/compact`, from the chat or from a schedule's compact-first, takes a slot (only Claude runs it as a turn). A turn whose runner's socket dropped keeps its slot until the runner comes back idle or the reconnect grace gives it up, and queued work elsewhere then drains. Test: `turns-r3` (3, with real runner sockets). |
| F7 | **FIX** `92254a99` | Hidden archive rows used up the scan budget, and a remote node filtered only after its own limit. Now hidden panes are dropped in SQL, before the budget and the page boundary, for browse and search. Nodes receive the caller's scope and filter in their own SQL, including sessions with no pane. An older node ignores the scope and the primary still filters its rows. Test: `archive-r3` (3; one with 100,001 hidden rows). |
| F8 | **FIX** `9dbff2b6` | The proxy denied internal names at the START of the path, while the host matched the LAST segment, so `/x/storage-state` reached the cookie export. In team mode the proxy now forwards an exact allowlist: the viewer page (`/`, `/index.html`) and `POST /upload`. The host matches whole paths, and the cookie export is POST-only. Test: `browser-r3` (16). |
| F9 | **FIX** `89a46919` | A viewer socket kept receiving frames after the profile was rebound to a private chat (a database write, with no access event). Now every outbound frame re-checks the current binding, a rebind re-decides open viewers, and access is checked again after an HTTP wake. Test: `browser-r3` F9. |

## Left open from the reviewers' extra notes

- **Legacy schedules marked team-visible.** The cron read helpers still admit legacy (ownerless) rows marked team-visible, and the detail route returns their history. This is an existing R2 decision: unowned rows are an admin's to adopt, and they cannot fire. It is listed here so the next round decides it explicitly.
- **Ranking noise.** Visible rankings can still shift with hidden-only term frequencies (FTS5 statistics are per index). This was accepted in R2 and is unchanged.

## The live harness

`test/live-team/run-all.sh` starts ONE isolated team-mode instance and attacks it. The instance has its own port (7811 by default, and 7777 is refused), its own data dir, HOME and ptyd socket under `/tmp/muxpad-live-team`, and `env -i`. The run plants decoy secrets, builds the fixture, runs 15 attack scripts, prints `PASS n FAIL m` with each FAIL line, and stops only the processes it started. Re-run it after every upstream merge (UPSTREAM.md).

**Result after the L1 mitigation: 268 PASS, 0 FAIL.** No known-open findings remain. Before it, the run was 261 PASS / 6 FAIL: TM1–TM5 and CAP8. To build the fixture, alice and bob are admins only while their terminals are created; every attack then runs against two plain members. The reviewers' last run on `8bd1d40c` was 237 PASS / 27 FAIL. The new checks are PB9b (a working folder is not a root) and DP1/DP2 (data-dir modes). The positive controls PB9/PB15 now publish from the artifacts dir.
