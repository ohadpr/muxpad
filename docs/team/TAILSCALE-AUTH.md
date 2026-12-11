# Tailscale sign-in (`MUXPAD_AUTH_MODE=tailscale`)

For a team muxpad that is reachable **only over the tailnet**. Tailscale has
already signed the person in (with Google or whatever the tailnet uses), and
the tailnet admin decides who is invited. So **being on the tailnet is the
authorisation**, and the person is whoever Tailscale says they are. You do
not need a Google OAuth client, oauth2-proxy, a cookie secret or
`MUXPAD_AUTH_ALLOWED_DOMAIN`.

`proxy` mode (SETUP.md §2–3) stays as it is. Use it for any deployment that
is NOT tailnet-only.

## Setup

```sh
# the server: loopback only (it refuses to start otherwise; see below)
MUXPAD_AUTH_MODE=tailscale
MUXPAD_HOST=127.0.0.1
MUXPAD_PORT=7821
MUXPAD_ADMINS=you@example.com           # tailscale login names, comma-separated
# optional extra filters. If you set them, they are enforced:
# MUXPAD_AUTH_ALLOWED_DOMAIN=trayo.ai
# MUXPAD_AUTH_ALLOWED_EMAILS=friend@gmail.com

# publish it on the tailnet (tailnet only, NOT funnel)
tailscale serve --bg --https=7821 http://127.0.0.1:7821
```

Then open `https://<machine>.<tailnet>.ts.net:7821/`. You land in muxpad with
no sign-in step, shown as your login's local part (`owner`, not "Olivia"; see
below for why).

## Who you are

Every request that `tailscale serve` forwards carries these headers (measured
on 2026-12-10, Tailscale 1.104.1):

```
tailscale-user-login:       owner@example.com
tailscale-user-name:        Olivia
tailscale-user-profile-pic: https://lh3.googleusercontent.com/...
tailscale-headers-info:     https://tailscale.com/s/serve-headers
```

`tailscale-user-login` is the account. It goes through the same
`UserStore.upsertSeen` path as proxy mode's email, so the account is created
the first time it is seen and `MUXPAD_ADMINS` promotes it. Nothing after
identity knows which mode produced the person. A non-ASCII login arrives
RFC 2047-encoded (`=?utf-8?q?jos=C3=A9@…?=`) and is decoded.

The login is an account key, so it is never altered. It is decoded and
lowercased, and that is all. Some logins are refused: any longer than 254
characters, and any that contain a control character (Cc: C0, DEL, C1
including CSI), a format character (Cf: zero-width characters, BiDi
overrides such as U+202E, soft hyphen, BOM), or any separator (NBSP, U+2028,
U+2029). They are never shortened or cleaned. A shortened login could merge
two people into one account or make the wrong one admin, and an invisible
character would make one person look like another wherever the login is
shown. `MUXPAD_ADMINS` and the allowlists are compared against the full
login. The same character rule applies to proxy mode's email
(`emailAllowed`).

### `tailscale-user-name` is NOT used: a decision

**The display name is ignored. A person is their login, shown as its local
part, exactly as in proxy mode.** Proxy mode stopped taking a name from a
header after review R3 (live #5), when Bob signed Slack posts and PRs as
"boss@trayo.ai". A first version of this mode took
`tailscale-user-name`, reasoning that serve overwrites whatever the browser
sends. That only stops a forged *request header*. It does not stop **the
member editing their own IdP profile**: on a Google, GitHub or OIDC tailnet,
Bob can rename himself "Olivia", or "owner@example.com", and serve forwards
that unchanged. `personName()` (`[from …]` tags) and connector attribution
both prefer `user.name`, so Bob's messages would reach agents as
`[from Olivia]`. That is the attack already closed once (adversarial review
#4). The login is the part Tailscale actually vouches for: it comes from
WhoIs on the connection, and the member cannot set it. A name stored by an
earlier build of this mode is forgotten on the person's next request.

If a friendlier name is wanted later, it has to come from somewhere the
member cannot write: an admin setting it, or a mapping in config. Never
from a header.

Some requests carry no identity, and they are refused:

- **Tagged devices.** Tailscale sends no user headers for a tagged node.
- **Funnel.** A request from the public internet carries
  `tailscale-funnel-request`. In tailscale mode it is refused before any
  credential is checked, on HTTP (`teamAuth`) and on the WebSocket upgrade
  (the first check in `ws.ts`'s upgrade handler). A login header does not get
  it in, and neither does a valid pane key or the install key (as
  `x-muxpad-key` or `Bearer`). The app shell and `/api/health` are refused
  too. Outside tailscale mode the marker has no meaning and is ignored.
- **Anything that did not come through serve**, such as
  `http://127.0.0.1:7821` or the raw port.

When nobody is named, the app does not spin any more. It shows a page that
says who the server thinks you are, what was missing and what to do. The text
comes from the 401 body (`team/identity.ts explainUnauthenticated`).

## Security: what makes a header worth trusting

A header is only as good as the path that set it. Each check below was made,
not assumed.

1. **`tailscale serve` removes forged identity headers.** In
   `ipn/ipnlocal/serve.go` (v1.104.1), `addTailscaleIdentityHeaders` deletes
   any incoming `Tailscale-User-Login`, `-Name`, `-Profile-Pic`,
   `Tailscale-Funnel-Request` and `Tailscale-Headers-Info`, then sets them from
   `WhoIs` on the real tailnet source address. **Verified live:** a request sent
   through serve with `Tailscale-User-Login: evil@example.com`,
   `Tailscale-User-Name: Evil` and `Tailscale-Funnel-Request: ?1` reached the
   backend as `owner@example.com` / `Olivia`, with no funnel marker. A forged
   `X-Forwarded-For` was also overwritten with the real tailnet address.

2. **The server only listens on loopback, and it enforces that.** If
   `MUXPAD_HOST` is not a literal IPv4 loopback address (`127.x.x.x`),
   `MUXPAD_AUTH_MODE=tailscale` refuses to boot. `localhost` is refused too:
   it is a name, and `/etc/hosts` decides what it resolves to. IPv6 binds,
   loopback included (`::1`, `[::1]`), are refused as *not supported*. The
   rest of the server cannot run on them: `listen` rejects `[::1]`, and other
   code builds `http://127.0.0.1:<port>`, or `http://::1:<port>`, which is not
   a valid URL. Approving a bind the server then only half-runs on would be
   worse than refusing it. Bound to the tailnet IP or `0.0.0.0`, any tailnet peer or
   LAN host could connect directly and send `tailscale-user-login: <admin>`.
   On loopback, only two kinds of caller can reach the server: `tailscale serve`,
   and processes on this machine.

3. **Each mode reads only its own headers.** Proxy mode never reads
   `tailscale-user-*`. Tailscale mode reads only `tailscale-user-login` and
   the funnel marker. Tailscale mode never reads `x-forwarded-email` or
   `x-muxpad-proxy-secret`. Single-user mode reads neither. Tests cover all
   three (`identity-tailscale.test.ts`).

4. **The dev server is not a way around this.** `web/vite.config.ts` proxies
   `/api` and `/ws` to the server, and accepts `.ts.net` hosts. Started with
   `--host`, it would be a second hop that carries a forged
   `tailscale-user-login` from any tailnet peer onto loopback, while the
   loopback check still passes. The dev proxy therefore removes every
   tailscale identity header on HTTP and on the WebSocket upgrade
   (`web/src/vite-proxy-identity.test.ts`, run against the real config). As a
   result, team mode cannot sign anyone in through vite. That is intended.

### Why not the LocalAPI `whois`?

**It cannot help here.** Checked. serve opens a fresh connection to the
backend from `127.0.0.1:<ephemeral>`, and tailscaled cannot identify that:
`tailscale whois 127.0.0.1:7821` → `peer not found`. The tailnet address that
whois could resolve only reaches us in `X-Forwarded-For`. That header is set
by the same serve code as the user headers, and anyone who can forge one can
forge the other. whois would only add something if the server accepted
tailnet connections directly (its own TLS on the tailnet IP), and then it
would be replacing serve, not checking it.

Does serve pass the originating address on in some form you could whois?
Yes, in two ways. Neither is better than trusting the login header:

- **HTTP serve** (what we use) sets `X-Forwarded-For` to the real tailnet
  source. It overwrites a forged value: we sent `1.2.3.4` and it arrived as
  `100.64.0.1`. But serve already sets `tailscale-user-login` from that
  same address. On the serve path the two are equally good. On a direct
  loopback connection both are forgeable.
- **TCP serve** (`--tcp` / `--tls-terminated-tcp`) can send a PROXY-protocol
  header with the source address (serve.go `forwardTCPWithProxyProtocol`). A
  local process that connects to the loopback port can write a PROXY header
  of its own. That is the same forgeability as the login header, and the
  server would also have to do TLS and HTTP parsing itself. serve.go also
  refuses PROXY protocol to a unix-socket backend, so it cannot be combined
  with the socket fix below.

**Conclusion.** For traffic that comes through serve, the headers are the
only identity available, and they are only as good as "nothing but serve
can reach the port".

**Federation (built: see FEDERATION.md).** whois is the right tool for a *direct* tailnet
connection, such as a Mac dialling the VM. It is authoritative because tailscaled
derives it from the socket's source address. Nothing here gets in the way of
that. One rule does apply: the loopback check only covers the main HTTP
listener in tailscale mode. So a federation endpoint must be its own
listener on the tailnet IP, and it must take identity from whois on that
socket, never from `tailscale-user-*`.

### Why not check which process connected?

On this Mac, Tailscale is the App Store build. Its `IPNExtension` runs as the
same user as everything else, so "the connection came from tailscaled" does
not separate it from an agent. Even with that check, a local process can
just make its request through serve.

### What is NOT covered (the residual)

- **A process on the box can claim to be anyone.** It connects to
  `127.0.0.1:<port>` and sends `tailscale-user-login: <whoever>`. This is the
  same residual the project already documents: in proxy mode, a same-account
  process reads `MUXPAD_AUTH_PROXY_SECRET` off disk and does the same thing
  (identity.ts "TRUST MODEL"; DECISIONS: "trusted team on one shared Linux
  account").
- **A process on the box that goes through serve becomes the box's own
  tailnet user.** Measured: `curl https://<this-mac>.ts.net:…` from this Mac
  arrived as `owner@example.com`. On a dedicated server, tag the node
  (`tailscale up --advertise-tags=tag:server`). Tailscale then sends no user
  headers for traffic from it, so this path names nobody.
- **Two ways this is wider than proxy mode on a Linux box with more than one
  OS account:**
  - *Other OS accounts.* Any local account can connect to a TCP loopback
    port. In proxy mode they still need the secret, which is in a 0600 file.
    In tailscale mode they need nothing.
  - *After the UID split* (`UID-SPLIT-PLAN.md`). The split stops agents
    reading the proxy secret, which closes the hole in proxy mode. It does
    not close it here, because agents can still reach loopback.

  The fix for both is the same, and it is listed in UID-SPLIT-PLAN.md: serve
  to a unix socket that only the server's account and tailscaled can open
  (`tailscale serve --https=7821 unix:/run/muxpad/serve.sock`, supported in
  1.104), and trust `tailscale-user-*` only on connections that came in through
  that socket. It is not built yet. The App Store Tailscale on macOS is
  sandboxed, and it is unclear whether it can reach a socket under the user's
  home. Single-account Macs are not affected. **On a multi-account Linux box,
  use proxy mode until it is built.**
