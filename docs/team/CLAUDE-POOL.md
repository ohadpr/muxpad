# Each person's Claude subscription in the pool

On a team muxpad, the agents run on a pool of Claude subscriptions. Anyone
on the team MAY add theirs, and one person may add several (an owner can
simply buy more subscriptions for the machine). **Adding one is optional.**
The welcome suggests it and offers an equal Skip. Somebody who skips gets a
fully working muxpad on whatever the pool already has, and is never reminded.
muxpad keeps the subscriptions in one pool (`claude-accounts.json`,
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
| signed out | an auth failure benched it (`CREDENTIAL_RETRY_MS`). This includes a mark whose retry window has passed but which has not succeeded since | **its owner only**: a reminder pill naming that subscription, "Reconnect" |
| switched off | an admin set `enabled: false` | nobody. That was the admin's decision |
| never added | the person did not add one | **nobody, ever.** It is optional and nothing is broken |

There is one prompt kind (`signed_out`). It is dismissible, and a dismissal
ends when none of the person's subscriptions is signed out any more. So the
next failure, after a reconnect, is shown again. `/api/me/claude` only ever
describes the caller's own subscriptions.

**Several per person.** `POST /api/me/claude/connect` with no body adds
another subscription: a new id and profile, labelled "Ana", then "Ana (2)",
and so on. With `{"accountId": …}` it reconnects exactly that one, and only
if it is the caller's. Enrolment matches rows by id, never by owner, so
adding a second subscription can never sign over the first. Settings →
General → Claude subscriptions lists each one with its state and offers
"Add another".

## Who sees what

- **Admins** see Settings → Team → Claude subscriptions
  (`GET /api/team/claude-pool`): each account's owner, health and per-window
  utilisation, and the people who have not connected yet. It contains no
  profile paths and no tokens. muxpad never reads a token at all.
- **The audit log** records `claude.connect.start` and `claude.connect`. Like
  every other audited body, the code submission is kept only as a sha256 and
  a byte count. The code is single-use and bound to the CLI's PKCE verifier.

## Whose profile the accounts share: a muxpad-owned pool root

Every account in the pool links `projects`, `skills`, `plugins`, `commands`
and `settings.json` to one shared place. `assertSharedHistory` requires the
`projects` to resolve to one root: a session that fails over mid-conversation
is resumed from the same transcript file. That check is a real safety
property and **is unchanged**.

The question is who owns that shared place.

- **Before:** `add` shared from `accounts[0]`, the implicit default login
  (`CLAUDE_CONFIG_DIR` or `~/.claude`). On a team server that is the
  operator's **personal** profile. So pooling people would have linked every
  contributor's account into one person's history, skills, plugins, commands
  and settings.json (hooks, permissions, env).
- **Now:** a file with `"shared": "pool"` links every account to
  `<dataDir>/claude-pool/`. muxpad creates and owns it (0700, an empty
  `settings.json`, empty skills, plugins and commands). The default login is
  **not** a pool member. A contributor supplies a credential and nothing
  else. `assertSharedHistory` passes because every enabled account's
  `projects` resolves to the pool root.

**How solo is kept exactly as it was:**

- A file without `shared` (every file that existed before this change) means
  "share the first account's profile", as before. Nothing reads it
  differently.
- With no file, the CLI writes the old shape, unless the DATA DIRECTORY
  belongs to a team server or `--pool` is passed. "Team server" means a
  team-mode boot wrote `.team-adopted` and no solo boot has written
  `.solo-since-team` since (`install-mode.ts`). The caller's environment does
  **not** count. It used to (`MUXPAD_AUTH_MODE`), and on the team VM an admin's
  SSH shell lacked the systemd unit's variable, so `add` linked a new account
  into `/home/muxpad/.claude`. The one window left is a CLI run before the
  first team boot of a fresh data dir; `--pool` covers it.
- A personal-sharing file on a team data dir is **reported, not converted**:
  - `status` prints a WARNING, and `--json` reports
    `personalProfileShared: true`.
  - A team boot logs the same.
  - `add` refuses to extend it.
  - `muxpad claude-account pool-convert` prints the plan and its consequences
    and changes nothing without `--yes`.
  - The admin route in Settings → Team does the same repair, and also copies
    the chats' transcripts at once. After the CLI repair, each chat's
    transcript is copied when it next resumes.
- An existing solo file on a personal data dir stays solo.
- `use` and `remove` keep whatever `shared` says.
- Team onboarding only ever writes pool files, and only runs in team mode.

**Transcripts follow the root.** In pool mode, sessions write under
`claude-pool/projects`. So `projectsDir()` (the chat mirror, and the archive
at boot) returns that directory. Lookups still find files from before the
switch under the server's own login. When the runner is about to **resume**
such a session under a pooled account, it first copies that one transcript
into the pool, since a pooled account can only resume from there. The
original stays where it was.

**An existing personal-sharing file is detected and never rewritten on its
own.**

- Onboarding refuses to connect anyone into it, with a sentence saying why.
  This is information in Settings, not a reminder.
- Admins see the plan in Settings → Team → Claude subscriptions:
  - which accounts are **relinked** (profiles muxpad created; their links
    move to the pool root);
  - which **leave the pool**, switched off with their files untouched.
    Detected as personal profiles: the source itself, or any profile that
    holds its own shared entries;
  - what is lost.
- The repair runs only on an explicit, confirmed
  `POST /api/team/claude-pool/convert {"confirm": true}` from a signed-in
  admin. It copies the transcripts of muxpad's own Claude chats (the sids in
  `agent_sessions`) into the pool and nothing else of the personal history.
- It refuses if no account would remain.

Consequences the admin confirms:

- Agents lose the personal profile's skills, plugins, commands and settings.
  The pool profile starts empty; team-wide ones are put there deliberately.
- New work runs on a different subscription.
- The archive follows the new root after a restart.

**Still true with a neutral root:** after a failover, the next subscription
is sent the whole conversation so far. Each contributor's account processes
prompts other people wrote. That is inherent to pooling.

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
  `muxpad claude-account remove <id>`, run by an admin. Until then the person
  sees the signed-out prompt for it, and can dismiss it.
- **CLI-added accounts have no owner.** They show as "install (no owner)".
  In pool mode the operator's own default login is not in the pool at all.
  To contribute their own subscription, the operator connects it through
  onboarding like anyone else.
- **With no subscriptions added, a team server runs on its default login.**
  That is the operator's, exactly as today. Skipping changes nothing for
  anyone.
- **The first contribution switches a team server from the default login to
  the pool.** New chats run on contributed subscriptions from then on. A chat
  that started earlier has its transcript copied into the pool when it next
  resumes.
- **People who were already on the team see the welcome once too.** The
  "seen it" mark (`users.onboarded_at`, team migration 12) did not exist
  before, so it is empty for everyone.
- **The server needs a rebuild and a restart** to serve the new routes and
  run migration 12. Nothing here restarts it.
