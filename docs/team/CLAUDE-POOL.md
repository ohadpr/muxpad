# Each person's Claude subscription in the pool

On a team muxpad, the agents run on Claude subscriptions that the people on
the team contribute. muxpad keeps them in one pool (`claude-accounts.json`,
`server/src/claude-accounts/pool.ts`) and moves new work down the list when
one is refused by a usage window. This page covers how a person connects
theirs from a browser, what they are told when it drops out, and what the
arrangement exposes.

## How a person connects, with no terminal

Members have no terminal (review R3, L1), so the CLI path
(`muxpad claude-account add`, which prints a `claude /login` line for a human
to run) is not available to them. The server drives the login itself.

**Mechanism (checked against the installed Claude Code 2.1.337, 2026-12-10):**

- `claude auth login` builds two authorise URLs for every sign-in. One
  redirects to a listener on `localhost:<port>`, which is useless across a
  network. The other redirects to `https://platform.claude.com/oauth/code/callback`,
  and that page shows the person a `code#state` string to copy
  (`MANUAL_REDIRECT_URL` in the bundle; `bxi({isManual:true})`).
- The CLI prints the manual URL ("If the browser didn't open, visit: …",
  shortened to `https://claude.ai/oauth/authorize?<packed>`). It then reads
  lines from stdin with `readline.createInterface({terminal: isTTY})`. **A pipe
  works.** We measured this with a scratch profile: the link was printed, and
  a malformed paste was answered "That doesn't look like the full code. Copy
  all of it, including the # in the middle." while the process kept waiting.
- The browser the CLI opens comes from `$BROWSER`, falling back to `open`.
  We run it with `BROWSER=/usr/bin/true`, so no window appears on the server's
  screen.

**Flow** (`claude-accounts/connect.ts`, `team/claude-onboarding.ts`):

1. The person clicks Connect. `POST /api/me/claude/connect` creates their
   profile directory (`<data>/claude-accounts/<id>`, mode 0700), links it to
   the pool's shared `projects`/skills/settings, and spawns
   `claude auth login --claudeai` with `CLAUDE_CONFIG_DIR` and
   `CLAUDE_SECURESTORAGE_CONFIG_DIR` set to that directory. Every other
   credential variable is removed. The CLI's link is returned, but only if it
   points at `claude.ai`, `claude.com` or `platform.claude.com`.
2. The person opens the link in a new tab, signs in to their **own**
   Anthropic account and approves. Anthropic's page shows them the code.
3. They paste the code into muxpad. `POST /api/me/claude/connect/:id/code`
   checks its shape and writes it to the CLI's stdin. The CLI exchanges it,
   using the PKCE verifier only it holds, and saves the credential into the
   profile.
4. On exit 0 with "Login successful.", the account is enrolled in
   `claude-accounts.json` with `owner: <users.id>` and
   `label: <display name>`, and any signed-out mark is cleared. It is enrolled
   only after the sign-in succeeds, so a half-finished attempt never enters
   the rotation. A reconnect keeps the same row, id and place in the list.

Only a signed-in **person** (`principal.kind === 'user'`) can start or finish
a sign-in. An agent's pane key is refused, so the link and the code never pass
through an agent's context or a transcript. Unfinished sign-ins are killed
after 10 minutes.

## Falling out, and being told

| state | what it means | who is told |
|---|---|---|
| full | a usage window refused it; it ends by itself; the pool routes around it | nobody. It shows as "full until …" in the admin table |
| signed out | an auth failure benched it (`CREDENTIAL_RETRY_MS`). This includes a mark whose retry window has passed but which has not succeeded since | **its owner only**: a reminder pill, "Reconnect" |
| never connected | the person has no account in the pool | **that person only**: a reminder pill, "Connect" |
| switched off | an admin set `enabled: false` | nobody. That was the admin's decision |

Each person dismisses the reminder separately for each kind. A dismissal ends
when its condition ends. So hiding "your login died" does not hide the next
time it dies after a reconnect. `/api/me/claude` only ever describes the
caller's own account.

## Who sees what

- **Admins** see Settings → Team → Claude subscriptions
  (`GET /api/team/claude-pool`): each account's owner, health and per-window
  utilisation, and the people who have not connected yet. It contains no
  profile paths and no tokens. muxpad never reads a token at all.
- **The audit log** records `claude.connect.start` and `claude.connect`. Like
  every other audited body, the code submission is kept only as a sha256 and
  a byte count. The code is single-use and bound to the CLI's PKCE verifier.

## `assertSharedHistory` with several people

`assertSharedHistory` requires every enabled account's `projects` to be one
directory. It was written for one person's several logins. With several
people, every contributed profile's `projects` links to the FIRST account's.
On a typical install that is the owner's own `~/.claude/projects`.

What that does and does not mean:

- **It is not each person's personal history.** A person's profile on the
  server is a fresh directory that muxpad created. Their laptop's Claude Code
  history never comes here. The transcripts in the shared root are the team
  server's own agent sessions.
- **It is required for the pool to work.** A session that fails over
  mid-conversation from Alice's subscription to Bob's is resumed from the same
  transcript file. Separate roots would make every failover start an empty
  conversation, and that is exactly what the check prevents. **We kept the
  check unchanged.**
- **But a session's turns go to Anthropic under more than one person's
  account.** After a failover, Bob's subscription is sent the whole
  conversation so far, including what an agent did on Alice's. Each
  subscription holder's account processes prompts that other people wrote.
  This is inherent to pooling, not to the shared directory.
- **If the first account is the owner's real `~/.claude`**, the shared root
  is also where the owner's own non-muxpad Claude Code sessions on this
  machine live. Agents could already read it (same OS user). The link adds no
  file access, but it mixes the team's transcripts into the owner's personal
  history. **Recommendation:** on a dedicated team server, make the first
  account a profile created for the server (`--dir=` under the data dir), not
  a person's everyday `~/.claude`.

## The residual: a person's credential on a shared box

What is covered:

- The pasted code goes browser → server → CLI stdin only. It is not logged,
  not echoed and not stored. Agents cannot start or finish a sign-in.
- muxpad itself never reads, returns or displays a token.
- The account belongs to the person who contributed it. Only they are
  prompted about it, and they can revoke it at any time from their own Claude
  account settings. muxpad then marks it signed out and asks them, and they
  can dismiss that.

What is **not** covered:

1. **Every agent on the box can use it.** That is the point of the pool. Any
   person's agent spends Alice's quota. Per-person spend caps (M7) count
   dollars per person, not whose subscription paid.
2. **Every process running as the server's OS user can take it.** Agents run
   as that user until the UID split (`UID-SPLIT-PLAN.md`) lands.
   - On **Linux** the credential is `<profile>/.credentials.json` (0600, owned
     by that user), so any agent can read it.
   - On **macOS** it is a login-keychain item named from a hash of the profile
     path. Whether another same-user process can read it without a keychain
     prompt depends on the item's ACL, which **was not verified**.
   - A stolen refresh token is a full Claude Code login, not an
     inference-only key. The CLI requests `user:inference`, `user:profile`,
     `user:sessions:claude_code`, `user:mcp_servers`, `user:file_upload`,
     `user:plugins`, `org:create_api_key` and `user:privacy_consents:write`
     (read from the 2.1.337 bundle). It is valid until the person revokes it.
3. **Admins can read everything on the box** (the TAILSCALE-AUTH.md and proxy
   trust model), and that includes these credentials.
4. **Terms of use.** Using one person's consumer subscription to serve other
   people's work may conflict with Anthropic's consumer terms on account
   sharing. We have not checked this here. **The owner should read the
   current terms before inviting people to contribute.**

**A narrower option, not built:** `claude setup-token` mints a one-year token
with only `user:inference` (`inferenceOnly`). That would shrink item 2 to
"can run inference as Alice", instead of a full login with profile and
API-key scopes. It costs three things:

- muxpad would hold the token itself.
- The runner would inject `CLAUDE_CODE_OAUTH_TOKEN` per account. Today
  `accountEnv` deliberately strips it.
- setup-token is an Ink TUI, so it would need a pty rather than a pipe.

Worth doing before this runs anywhere with untrusted agents.

## Not built / known gaps

- **Rotation is failover, not load spreading.** New work goes to `preferred`,
  then down the list in priority order. The first subscriptions drain first,
  and later contributors' accounts sit idle until those are full.
- **A person cannot disconnect their own account from the UI.** Revoking at
  Anthropic works (it then shows as signed out). Removing the row is still
  `muxpad claude-account remove <id>`, run by an admin.
- **The install's own accounts have no owner.** Accounts added with the CLI,
  including the owner's `primary`, show as "install (no owner)". The owner
  sees the "connect yours" prompt like everyone else, and can dismiss it.
- **People who were already on the team see the welcome once too.** The
  "seen it" mark (`users.onboarded_at`, team migration 12) did not exist
  before, so it is empty for everyone.
- **The server needs a rebuild and a restart** to serve the new routes and
  run migration 12. Nothing here restarts it.
