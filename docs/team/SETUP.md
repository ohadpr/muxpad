# team-muxpad — setup a human has to do

Everything here needs an account, a console or a secret that the code cannot
create for itself. Do the steps in order. Each step names the env var it ends in;
all of them go in `~muxpad/.config/muxpad/env` on the VM (see `LINUX.md`), then
`systemctl --user restart muxpad`.

| step | who | result |
|---|---|---|
| 0. VM + shared account + units | VM admin | `LINUX.md` |
| 1. Tailscale on the VM | tailnet admin | `https://<vm>.<tailnet>.ts.net` |
| 2. Google OAuth client | Google Workspace admin | client id + secret |
| 3. oauth2-proxy | VM admin | Google sign-in in front of muxpad |
| 4. Slack bot | Slack workspace admin | `MUXPAD_SLACK_BOT_TOKEN` |
| 5. GitHub App | GitHub org owner (trayoai) | `MUXPAD_GITHUB_APP_*` |
| 6. Publish domain | DNS owner | `MUXPAD_PUBLIC_BASE_URL` |
| 7. Admins | anyone in `MUXPAD_ADMINS` | Settings → Team, audit log |
| 8. Cost caps | an admin | `MUXPAD_COST_CAP_*` |
| 9. The agent CLIs | VM admin | a chat that can actually start |

**Check it from Settings → Installation** (admins only). Every step that ends in
a value can be checked there against the real thing: the publish domain (DNS,
certificate, whether muxpad's public server answers, same bytes as here), the
remote browser provider (and whether it hands back a real Chrome), msgvault's
declaration and draft settings, and the env vars above as the server read them
(secrets show only "set"). Env vars are shown, not edited: they are read at
startup, and changing them is still the edit-and-restart above.

---

## 0b. The agent CLIs are not optional, and nothing warns you

MEASURED on a real VM: a correctly configured team server with none of
`claude`, `codex`, `cursor-agent` or `agy` on PATH comes up clean, signs
people in, draws the whole cockpit — and offers no way to start an agent.
Nothing in the logs says why, because nothing is wrong: the cockpit shows the
harnesses it can find, and it found none.

So install them on the VM, as the shared account that runs muxpad, before
anyone is told the server is ready:

```sh
sudo -u muxpad -i        # the account from LINUX.md
# then each harness's own installer; `claude`, `codex`, `cursor-agent`, `agy`
which claude codex cursor-agent agy      # all four, or know which you skipped
```

Each one signs in as ITSELF, on that account, once — the same login the person
would do on a laptop. That login is the shared account's, which is the whole
point of §"What a shared account means" below: `claude` there bills the shared
plan, and anyone with a terminal on that VM is inside that session.

**Tailnet-only deployment? Skip steps 2 and 3.** `MUXPAD_AUTH_MODE=tailscale`
takes the person from `tailscale serve`'s identity headers. You need no Google
client and no oauth2-proxy. See `TAILSCALE-AUTH.md`, including what that mode
does not protect against on a multi-account Linux box.

---

## 1. Tailscale

```sh
curl -fsSL https://tailscale.com/install.sh | sh
sudo tailscale up --hostname=muxpad-team
```

Only tailnet members can reach the VM's ts.net name. muxpad itself listens on
`127.0.0.1:7777` and is never exposed directly.

## 2. Google OAuth client (Trayo Google accounts only)

In Google Cloud console, in a project owned by the Trayo Workspace:

1. **APIs & Services → OAuth consent screen**: User type **Internal** (this alone
   restricts sign-in to Trayo Workspace accounts). App name "team-muxpad".
   Scopes: `openid`, `email`, `profile`.
2. **Credentials → Create credentials → OAuth client ID**: type **Web
   application**. Authorized redirect URI:
   `https://muxpad-team.<tailnet>.ts.net/oauth2/callback`
3. Keep the client ID and secret for step 3.

## 3. oauth2-proxy (the auth proxy)

Install the static binary (https://github.com/oauth2-proxy/oauth2-proxy/releases)
to `/usr/local/bin/oauth2-proxy`.

**Do all of §3 before muxpad is reachable from the tailnet.** Since review R1,
`MUXPAD_AUTH_MODE=proxy` refuses to start without a proxy secret, an allowed
domain or email list, and a known mode spelling — a half-configured install
stops instead of running open.

First make the shared proxy secret (the proof that a request came through the
proxy). You need it twice: plain for muxpad, base64 for oauth2-proxy.

```sh
S=$(openssl rand -hex 24)
echo "MUXPAD_AUTH_PROXY_SECRET=$S"           # → ~/.config/muxpad/env
printf %s "$S" | base64                      # → the alpha config below
```

As the `muxpad` user, create `~/.config/muxpad/oauth2-proxy.cfg` (mode 600):

```toml
email_domains = ["trayo.ai"]
redirect_url = "https://muxpad-team.<tailnet>.ts.net/oauth2/callback"
cookie_secret = "<run: openssl rand -base64 32 | tr -- '+/' '-_'>"
cookie_secure = true
cookie_expire = "168h"
reverse_proxy = true
skip_provider_button = true
```

and `~/.config/muxpad/oauth2-proxy.alpha.yaml` (mode 600). The alpha config is
what lets the proxy inject a STATIC header; the legacy flags cannot:

```yaml
server:
  BindAddress: 127.0.0.1:4180
upstreamConfig:
  upstreams:
    - id: muxpad
      path: /
      uri: http://127.0.0.1:7777/
      passHostHeader: true
providers:
  - id: google
    provider: google
    clientID: <from step 2>
    clientSecret: <from step 2>
injectRequestHeaders:
  - name: X-Forwarded-Email
    values:
      - claim: email
  - name: X-Muxpad-Proxy-Secret
    values:
      - value: <the base64 line from above>   # alpha `value` is base64-encoded
```

Check both files against the oauth2-proxy version you installed
(`oauth2-proxy --version`; the alpha schema has moved between releases).

Run it as a user unit next to muxpad, `~/.config/systemd/user/oauth2-proxy.service`:

```ini
[Unit]
Description=oauth2-proxy (Google sign-in in front of team-muxpad)
After=network-online.target muxpad.service

[Service]
ExecStart=/usr/local/bin/oauth2-proxy --config=%h/.config/muxpad/oauth2-proxy.cfg --alpha-config=%h/.config/muxpad/oauth2-proxy.alpha.yaml
Restart=always
RestartSec=2

[Install]
WantedBy=default.target
```

Then in `~/.config/muxpad/env` (mode 600 — it now holds a secret):

```sh
MUXPAD_AUTH_MODE=proxy
MUXPAD_AUTH_ALLOWED_DOMAIN=trayo.ai
MUXPAD_ADMINS=first.admin@trayo.ai          # comma list; promoted on sign-in
MUXPAD_AUTH_PROXY_SECRET=<the hex value from above>
```

Only now expose it:

```sh
systemctl --user daemon-reload && systemctl --user restart muxpad
systemctl --user enable --now oauth2-proxy
sudo tailscale serve --bg --https=443 http://127.0.0.1:4180
```

`systemctl --user restart muxpad`, open the ts.net URL, sign in with Google.
Your account is created on first sign-in; Settings → General shows who you are
and a Sign out link (`/oauth2/sign_out`).

**What the server trusts.** In `proxy` mode muxpad accepts the email in
`X-Forwarded-Email` (or `X-Auth-Request-Email`) ONLY on a request that also
carries `X-Muxpad-Proxy-Secret` equal to `MUXPAD_AUTH_PROXY_SECRET`, and only
for an address in an allowed domain (`MUXPAD_AUTH_ALLOWED_DOMAIN`, comma list)
or listed in `MUXPAD_AUTH_ALLOWED_EMAILS`. oauth2-proxy overwrites all three
headers, so browsers cannot forge them. A process on the VM that READS the
secret (env file, `/proc/<muxpad pid>/environ`) can — that is the agreed
"trusted team on one shared account" limit; panes do not inherit it in their
environment.

**Members get no terminal (review R3, L1 — a mitigation).** Every pane runs
as the server's own Linux account, so a terminal could read the env file, the
install key and the pane-key secret and act as anyone. In team mode only
ADMINS get terminals: a member cannot open a shell tab or pane, turn a chat
into a terminal, attach to a terminal, type into any pane's pty (an agent
chat's pane is a shell underneath; its pty stays watchable read-only), give a
pane its own command, shell or environment, or define an app's command — over
HTTP, the pty socket or the CLI; the UI does not offer it. Agent chats work
as before. **Residual: a member can still ask their own agent to read the
server's secrets** (an agent runs commands as that same account). The real
fix is the server/agent account split (`docs/team/UID-SPLIT-PLAN.md`),
deferred until the Linux VM exists; until then, add as members only people
you would trust with the server's credentials.

**Agents and the CLI.** Inside a pane, the `muxpad` CLI sends
`x-muxpad-pane` + `x-muxpad-pane-key` (the per-pane key every pane already
has), so what an agent does is attributed to the chat's owner. Scripts on the VM
shell outside a pane use the install secret (`~/.muxpad/api-secret`) and act as
"system" (admin). Inside a pane the CLI always names its pane: a missing or
wrong pane key is refused, never promoted to the install. An agent's socket to
its chat (`/ws/agent-runner/<pane>`) is accepted only for its own pane.

**Switching an existing install to team mode.** If the install ever ran in
single-user mode with a browser, that browser holds the install key as a
cookie. The first boot in proxy mode rotates the key
(`api-secret`), so the cookie stops working. Scripts re-read the file.

**Cross-origin errors.** If the browser gets `cross-origin … refused`, add the
ts.net origin: `MUXPAD_ALLOWED_ORIGINS=https://muxpad-team.<tailnet>.ts.net`.

**Local testing without Google.** `MUXPAD_AUTH_MODE` unset (the default) is
upstream single-user behaviour; `MUXPAD_DEV_USER=you@trayo.ai` makes every
unauthenticated request act as that person.

## 4. Slack bot (one bot for the team)

A Slack workspace admin creates the app; nobody's personal token is used.

1. https://api.slack.com/apps → **Create New App → From scratch**, name
   "team-muxpad", the Trayo workspace.
2. **OAuth & Permissions → Bot Token Scopes**:
   - `chat:write`: post
   - `channels:read`, `groups:read`: resolve `#name` and list channels
   - `channels:history`, `groups:history`: `muxpad slack read`
   - `reactions:write`: `muxpad slack react`
   - optional `chat:write.customize`: lets a post show as "Ana's agent" (set
     `MUXPAD_SLACK_CUSTOMIZE=1`)
   - `users:read`, `users:read.email`: a private channel is usable only by an
     agent whose owner is a member of it (the server looks the owner up by
     email and checks the channel's members). Without these scopes private
     channels are refused.
   - do NOT add `im:history`/`mpim:history`: DMs are refused in team mode.
3. **Install to Workspace**, then copy the **Bot User OAuth Token** (`xoxb-…`).
4. In `~/.config/muxpad/env`:

   ```sh
   MUXPAD_SLACK_BOT_TOKEN=xoxb-…
   #MUXPAD_SLACK_CUSTOMIZE=1
   ```

5. `systemctl --user restart muxpad`. To check it, run `muxpad slack status` from a pane
   (`{"configured":true}`), then `muxpad slack channels`.
6. `/invite @team-muxpad` in each channel agents may read or post in. The
   bot cannot see anything else. That list is the union of what everyone may
   reach, so in team mode the server also enforces (review R2): only agents
   read, list and react (a signed-in person may only post, as themselves); a
   private channel only for agents whose owner is a member; no DMs;
   `@channel`/`@here` escaped; 30 posts/minute and 300/day per person.

Every post carries a context line, "Sent by <person>'s agent (chat: …) via
team-muxpad". Each post is recorded as a card in the chat and in the audit log.
Posts need no approval (DECISIONS).

## 5. GitHub App (one App for the trayoai org)

A GitHub org owner creates it at **github.com/organizations/trayoai/settings/apps
→ New GitHub App**:

1. Name "trayo-muxpad" (it must be unique on GitHub). Homepage: the ts.net URL.
   **Webhook: uncheck Active** (muxpad does not receive webhooks).
2. **Repository permissions**:
   - Contents: **Read and write** (push branches)
   - Pull requests: **Read and write**
   - Issues: **Read and write** (PR comments go through the issues API)
   - Metadata: Read (mandatory)

   No organization or account permissions.
3. "Where can this GitHub App be installed?" **Only on this account**. Create.
4. On the App page, note the **App ID**. Under **Private keys → Generate a
   private key**, download the `.pem` file and copy it to the VM as
   `~muxpad/.config/muxpad/github-app.pem` (mode 600).
5. **Install App** → trayoai → choose the repositories agents may touch. The
   URL you land on ends in `/installations/<id>`: that is the installation id.
6. In `~/.config/muxpad/env`:

   ```sh
   MUXPAD_GITHUB_APP_ID=123456
   MUXPAD_GITHUB_APP_INSTALLATION_ID=7890123
   MUXPAD_GITHUB_APP_PRIVATE_KEY_FILE=/home/muxpad/.config/muxpad/github-app.pem
   # or inline: MUXPAD_GITHUB_APP_PRIVATE_KEY="-----BEGIN RSA PRIVATE KEY-----\n…"
   ```

7. Restart muxpad. To check it, run `muxpad github status` from a pane; then, in a repo,
   `muxpad github setup-git` followed by `git push` of a scratch branch.

**What a pane gets (review R2).** The git credential handed to `git` inside a
pane is minted per repository with `contents: write` only: no pull-request,
issue or review rights, and no other repository. PRs and comments go through
the server (`muxpad github pr|comment`), which keeps the full token to itself.
`muxpad github setup-git` sets `credential.useHttpPath` so git names the repo;
checkouts set up before this change must re-run `muxpad github setup-git`.
Review R3: the repository is resolved by owner AND name against the App's
installation and the token is minted by its repository id, so a repository the
App is not installed on is refused (403) rather than matched by name.

**Branch protection is the merge gate.** muxpad offers no merge verb. On each
repo, protect `main` (require a PR and one approving review) so that the App's
write access cannot reach `main` without a person. Also make sure the App's own
approval can never count as that review (the server never calls `/reviews`,
but the App has Pull requests write): require review from **code owners**, or
use a ruleset whose required-approval list excludes `trayo-muxpad[bot]`. Check
it once by hand: an App-approved PR must still show "review required".
Protect any release branches the same way: a pane's token can push (and
force-push) unprotected branches of its repository. Commits and PRs appear as
`trayo-muxpad[bot]`. The PR body names whose agent opened it.

## Risky actions: owner approval (no setup)

`muxpad approval request "…"` shows Approve / Deny in the chat for its owner or
an admin, and the agent blocks until someone decides. Only a signed-in person
can decide. In `MUXPAD_AUTH_MODE=off` (single-user/dev), the install itself
decides, so approvals there are a prompt, not a gate.

## 6. Publish domain (artifacts on a Trayo-owned domain)

`muxpad publish` copies an artifact into `~/.muxpad/public/` and serves it
from a separate **static-only** listener, `127.0.0.1:7778`. That listener has
no API and no WebSocket, and every response is sandboxed. The main app on
:7777 must never be exposed this way. The links use the domain in
`MUXPAD_PUBLIC_BASE_URL`.

With Cloudflare (Trayo's DNS owner), on the VM as `muxpad`:

```sh
# cloudflared: https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/
cloudflared tunnel login                      # pick the trayo zone
cloudflared tunnel create muxpad-pub
cloudflared tunnel route dns muxpad-pub pub.trayo.ai
cat > ~/.cloudflared/config.yml <<'YML'
tunnel: muxpad-pub
credentials-file: /home/muxpad/.cloudflared/<tunnel-id>.json
ingress:
  - hostname: pub.trayo.ai
    service: http://127.0.0.1:7778          # the PUBLIC port, never 7777
  - service: http_status:404
YML
```

Run it as a user unit like oauth2-proxy (`ExecStart=/usr/local/bin/cloudflared
tunnel run muxpad-pub`), then in `~/.config/muxpad/env`:

```sh
MUXPAD_PUBLIC_BASE_URL=https://pub.trayo.ai
MUXPAD_NO_FUNNEL=1          # never fall back to a Tailscale Funnel on the ts.net name
```

Restart muxpad. To check it, publish a file from a pane
(`echo hi > "$MUXPAD_ARTIFACTS_DIR/x.html"; muxpad publish "$MUXPAD_ARTIFACTS_DIR/x.html"`);
the link should start with `https://pub.trayo.ai/`.

**What may be published or attached by path (reviews R2, R3).** In team
mode the server reads a file on someone's behalf only from a folder IT
assigned: the owner's artifacts folder (`$MUXPAD_ARTIFACTS_DIR` in every pane,
`<tmp>/muxpad-artifacts/<user-id>`), or an admin's shared roots
(`MUXPAD_PUBLISH_ROOTS=/srv/a:/srv/b`). A chat's working folder is NOT a root
(a member chooses it). `muxpad publish` and an agent's `show_files` copy the
file into the artifacts folder first, so agents publish anything they can
read. A browser cannot attach by path at all (it uploads). Never the data dir,
any dot-folder in the home dir, the service env file or the GitHub key; only
regular files with one name (no hard links); never a file named like a
credential (`.env`, `*.pem`, `id_rsa`…); and the staged copy is scanned
before it goes public — anything that cannot be fully inspected (over 8 MB,
a zip/tar/gz/7z archive, unreadable) is refused. A missing path and a
forbidden one get the same 403.
Artifacts with no recorded publisher (published before this change, or
restored from an older database) can be managed by admins only.

**Who published what.** Every publish records its publisher (the person, or
the chat owner when an agent publishes). Settings → Team shows it in the audit
log, and `GET /api/publish` lists a `publisher` per artifact. Only the
publisher or an admin can delete an artifact or change its lifespan. Only
admins can change the publish base or tunnel.

**Upgrading from a build before review R2.** Older builds' browser viewer
forwarded signed-in requests' headers, including `X-Muxpad-Proxy-Secret`, to
the app being viewed. If anyone could have run an app and opened it in the
viewer, rotate the secret: generate a new value as in §3, put it in both
oauth2-proxy's config and `MUXPAD_AUTH_PROXY_SECRET`, and restart both. The
install key (`~/.muxpad/api-secret`) rotates by itself on the first team-mode
boot of this build; machine clients re-read it from disk.

## 7. Admins and the audit log (no setup)

People listed in `MUXPAD_ADMINS` become admins on their next sign-in. An admin
can promote others in Settings → Team. That same page holds the audit log:
- sign-ins are not logged
- chat sends, pane spawns, cron, app and tab changes, visibility changes,
  publishes, Slack and GitHub actions, approvals, and refused attempts are
  logged

`muxpad audit [--user=email] [--verb=slack.]` prints the same log.
The SQLite triggers refuse UPDATE and DELETE on `audit_log`. To keep a copy
off the VM, back up `~/.muxpad/db.sqlite` (`sqlite3 ~/.muxpad/db.sqlite ".backup /path"`).

**When someone leaves (review R2).** There is no Google group: anyone in an
allowed domain who can reach the tailnet URL can sign in. Suspending their
Google Workspace account or removing them from the tailnet stops new sign-ins
and nothing else. Also press **Disable** next to their name in
Settings → Team (or `PATCH /api/users/<id> {"disabled":true}` as a signed-in
admin). That refuses their sign-in and every one of their agents' pane keys,
closes their open sockets, stops their schedules from firing, switches their
apps off and denies their pending approvals. Their chats keep their owner and
visibility; an admin can hand rows to someone else with
`PUT /api/{tabs,workspaces,apps,crons}/<id>/owner {"email":"…"}`. People are
never deleted (the database refuses it): a delete would leave their rows
unowned. **Enable** gives the access back; apps stay off until started.

## Who is who (no setup)

A team server shows who is who everywhere:

- **Branding.** The server serves the page as **muxpad team**, with a green
  mark and favicon and a "Trayo team" pill by the logo, so nobody mistakes it
  for a personal muxpad. Set `MUXPAD_TEAM_NAME` to change the name on the
  pill (default `Trayo`). Only the page changes: the code, the CLI and the
  env vars keep their names.
- **You.** The foot of the sidebar names the signed-in person, with an
  initials chip. Clicking it opens Settings → General. Sign out is next to it.
- **Rows.** Every sidebar row carries its owner's initials chip. A private row
  also shows a lock. Team-shared rows with no owner show no chip.
- **Messages.** Every human message in a chat names its author. The author is
  the signed-in identity at send time, recorded by the server; anything the
  browser claims is ignored. Names show on every message, the owner's too,
  so a viewer can tell who said what. An admin sending into someone else's
  chat is named the same way. A schedule's fire shows as `⏱ <schedule>`, and
  another chat's message as a card naming that chat. Neither looks like a
  person. Authors also appear on archive search hits.
- **What the agent sees.** When someone other than the chat's owner sends a
  message, the agent gets it as `[from alice] …`. The owner's own messages
  arrive unprefixed. Text that starts like a tag (`[from …]`) or a muxpad
  machine marker (`<muxpad-cron …>`) always gets the real sender's tag in
  front, so nobody, owner included, can pass words off as someone else's or
  as a schedule.

## 8. Cost caps (one shared model account)

Every agent bills the one Trayo model account. Caps are in USD over a
**rolling 24 hours**. They use the Claude SDK's cost estimate; Codex and
Cursor chats are not counted.

```sh
MUXPAD_COST_CAP_USER_USD=50     # per person, across all their chats
MUXPAD_COST_CAP_AGENT_USD=20    # per agent TREE: a chat plus every sub-agent it spawned
MUXPAD_MAX_ACTIVE_TURNS_PER_USER=8  # turns one person may have running at once (0 = no limit)
```

Spend is only known when a turn ends, so a running turn is invisible to the
caps; the turn limit is what bounds how far past a cap a burst can go. Work
over the limit waits in its chat's queue and starts when one of the same
person's turns finishes. A sub-agent (`muxpad agent new`) shares its
spawner's agent cap (review R2).

Unset or 0 = no cap. An admin can give one person a different cap in Settings
→ Team (blank returns them to the default).

What happens over a cap:
- the chat refuses new messages, with a message naming the cap and the spend
- the owner's crons that would spend against the cap are switched off
  (`muxpad cron resume <name>` once there is room)
- a card appears in the chat and a `cost.cap` line in the audit log

A turn already running is not stopped. `muxpad usage` and Settings → Team show
spend per person and per chat.

**What the caps do NOT cover (review R3, L6).** An ADMIN's terminal: running
`claude` there bills the shared account unmetered. Members have no terminal
(see "Members get no terminal" above), so their spend goes through metered
agent chats — except what their agent chooses to run as a shell command.

**Schedules (review R3).** A member may have `MUXPAD_MAX_CRONS_PER_USER`
schedules (default 25), none firing more often than every
`MUXPAD_CRON_MIN_INTERVAL_MIN` minutes (default 5). A schedule that touches a
private chat is private. A `--watch` command runs inside the SERVER process,
so only a signed-in admin can create one, and it runs only while its owner is
still an active admin.
