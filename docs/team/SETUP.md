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
