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
to `/usr/local/bin/oauth2-proxy`. As the `muxpad` user, create
`~/.config/muxpad/oauth2-proxy.cfg` (mode 600):

```toml
provider = "google"
client_id = "<from step 2>"
client_secret = "<from step 2>"
cookie_secret = "<run: openssl rand -base64 32 | tr -- '+/' '-_'>"
email_domains = ["trayo.ai"]
http_address = "127.0.0.1:4180"
upstreams = ["http://127.0.0.1:7777/"]
redirect_url = "https://muxpad-team.<tailnet>.ts.net/oauth2/callback"
reverse_proxy = true
pass_user_headers = true      # X-Forwarded-Email / X-Forwarded-Preferred-Username
pass_host_header = true
cookie_secure = true
cookie_expire = "168h"
skip_provider_button = true
```

Run it as a user unit next to muxpad, `~/.config/systemd/user/oauth2-proxy.service`:

```ini
[Unit]
Description=oauth2-proxy (Google sign-in in front of team-muxpad)
After=network-online.target muxpad.service

[Service]
ExecStart=/usr/local/bin/oauth2-proxy --config=%h/.config/muxpad/oauth2-proxy.cfg
Restart=always
RestartSec=2

[Install]
WantedBy=default.target
```

```sh
systemctl --user daemon-reload && systemctl --user enable --now oauth2-proxy
sudo tailscale serve --bg --https=443 http://127.0.0.1:4180
```

Then in `~/.config/muxpad/env`:

```sh
MUXPAD_AUTH_MODE=proxy
MUXPAD_AUTH_ALLOWED_DOMAIN=trayo.ai
MUXPAD_ADMINS=first.admin@trayo.ai          # comma list; promoted on sign-in
# Optional hardening, see below:
#MUXPAD_AUTH_PROXY_SECRET=<random>
```

`systemctl --user restart muxpad`, open the ts.net URL, sign in with Google.
Your account is created on first sign-in; Settings → General shows who you are
and a Sign out link (`/oauth2/sign_out`).

**What the server trusts.** In `proxy` mode muxpad accepts the email in
`X-Forwarded-Email` (or `X-Auth-Request-Email`) from any request that reaches
127.0.0.1:7777, provided the address is in an allowed domain
(`MUXPAD_AUTH_ALLOWED_DOMAIN`, comma list) or listed in
`MUXPAD_AUTH_ALLOWED_EMAILS`. With neither set, nobody gets in (fails closed).
oauth2-proxy overwrites those headers, so browsers cannot forge them; a process
on the VM can, which is inside the agreed "trusted team on one shared account"
model. To stop a stray local client from claiming an email, set
`MUXPAD_AUTH_PROXY_SECRET` and have the proxy inject it — that needs
oauth2-proxy's alpha config (`injectRequestHeaders` with a static value for
`X-Muxpad-Proxy-Secret`, plus `X-Forwarded-Email` from the `email` claim).

**Agents and the CLI.** Inside a pane, the `muxpad` CLI sends
`x-muxpad-pane` + `x-muxpad-pane-key` (the per-pane key every pane already
has), so what an agent does is attributed to the chat's owner. Scripts on the VM
shell outside a pane use the install secret (`~/.muxpad/api-secret`) and act as
"system" (admin).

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
   - optional `im:history`, `mpim:history`: only if the bot should read DMs it is in
3. **Install to Workspace**, then copy the **Bot User OAuth Token** (`xoxb-…`).
4. In `~/.config/muxpad/env`:

   ```sh
   MUXPAD_SLACK_BOT_TOKEN=xoxb-…
   #MUXPAD_SLACK_CUSTOMIZE=1
   ```

5. `systemctl --user restart muxpad`. To check it, run `muxpad slack status` from a pane
   (`{"configured":true}`), then `muxpad slack channels`.
6. `/invite @team-muxpad` in each channel agents may read or post in. **That
   invitation list is the access control**: the bot cannot see anything else.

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

**Branch protection is the merge gate.** muxpad offers no merge verb. On each
repo, protect `main` (require a PR and one approving review) so that the App's
write access cannot reach `main` without a person. Commits and PRs appear as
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

Restart muxpad. To check it, publish a file from a pane (`muxpad publish /tmp/x.html`); the link
should start with `https://pub.trayo.ai/`.

**Who published what.** Every publish records its publisher (the person, or
the chat owner when an agent publishes). Settings → Team shows it in the audit
log, and `GET /api/publish` lists a `publisher` per artifact. Only the
publisher or an admin can delete an artifact or change its lifespan. Only
admins can change the publish base or tunnel.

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

## 8. Cost caps (one shared model account)

Every agent bills the one Trayo model account. Caps are in USD over a
**rolling 24 hours**. They use the Claude SDK's cost estimate; Codex and
Cursor chats are not counted.

```sh
MUXPAD_COST_CAP_USER_USD=50     # per person, across all their chats
MUXPAD_COST_CAP_AGENT_USD=20    # per chat (one agent and its own panes)
```

Unset or 0 = no cap. An admin can give one person a different cap in Settings
→ Team (blank returns them to the default).

What happens over a cap:
- the chat refuses new messages, with a message naming the cap and the spend
- the owner's crons that would spend against the cap are switched off
  (`muxpad cron resume <name>` once there is room)
- a card appears in the chat and a `cost.cap` line in the audit log

A turn already running is not stopped. `muxpad usage` and Settings → Team show
spend per person and per chat.
