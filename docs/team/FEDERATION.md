# Federation: the personal muxpad reads the team muxpad

The owner keeps ONE UI. His personal muxpad (the Mac, solo mode, its own
database) shows his chats on the team muxpad (the VM, tailscale mode, its own
database, its own users) and opens them.

## Not a node

A node (`server/src/node-link/`) is a machine whose ptys this server drives;
this server owns every tab row. A **peer** is a whole second muxpad server. It
keeps every row, every owner and every visibility decision. The personal side
never writes a peer's chat into its own database: it asks, and shows the
answer.

## Transport and identity

```
Mac (solo)                                   VM (team, tailscale mode)
 /api/peers/...  ── GET over the tailnet ──▶  federation listener
 (no credentials sent)                        MUXPAD_FEDERATION_HOST=<tailnet IP>
                                              who = tailscaled whois(socket source)
```

- **The Mac dials out; nothing dials in.** Same posture as `NodeLinks.ts`.
- **The caller is whoever tailscaled says owns the connection's source
  address** (LocalAPI `whois` on `/var/run/tailscale/tailscaled.sock`, falling
  back to `tailscale whois --json` only if the socket is not there). It is
  derived from the WireGuard peer map; the peer cannot choose it. The owner's
  rule: "the VM would see me as myself not my mac because i'm me via my mac."
- **No header is read for identity on this listener** — not
  `tailscale-user-*`, not the install key, not a pane key. Tests send all of
  them and get the whois answer back (`federation/listener.test.ts`).
- **Its own listener, on the tailnet IP.** The main listener stays
  loopback-only in tailscale mode, unchanged; the two never share identity
  rules. The federation listener refuses to boot unless the mode is
  `tailscale` and `MUXPAD_FEDERATION_HOST` is a literal `100.64.0.0/10`
  address, and refuses any connection whose source is not one.
- Refused: a source whois cannot name (401), a tagged device (401), a login
  with invisible/control characters (401), a login the instance does not
  admit (403), a disabled person (403), anything but GET (405).
- The account is the same one a browser sign-in creates (`upsertSeen`,
  `MUXPAD_ADMINS` promotes, no display name kept).

## Setup

On the team VM (needs a server restart to take effect):

```sh
MUXPAD_FEDERATION_HOST=$(tailscale ip -4)   # literal tailnet IPv4
MUXPAD_FEDERATION_PORT=7830                 # default; must differ from MUXPAD_PORT
```

The service user must be able to read tailscaled's LocalAPI (on Linux any
local user can, for whois), and tailnet ACLs must let the Mac reach that port.

On the Mac, `~/.muxpad/peers.json` (read per request, no restart):

```json
{ "peers": [ { "id": "team", "label": "Team",
               "url": "http://100.64.0.10:7830",
               "webUrl": "https://muxpad.example.ts.net/" } ] }
```

The `url` must be a tailnet IPv4 or a `*.ts.net` name. No file = solo muxpad
exactly as before. `/api/peers` exists only in solo mode.

## Visibility (decided on the team instance)

The team instance filters in its own SQL (`federation/scope.ts`); the
personal side relays the answer and never receives a wider list to trim.

- **The caller is judged as a member, whatever their role.** Admin is a
  capability, not a lens: an admin's federated view is computed exactly as a
  member's (tested by demoting the admin and comparing).
- **Private stays private.** Another person's private chat, or any chat in
  another person's private workspace, never crosses — in any scope, to anyone,
  admin included. Opening one by id is a 404, the same as a chat that does
  not exist.
- **`scope=mine` (default):** the chats you own, your private ones included.
- **`scope=team` (the widen switch):** mine plus every chat a member may
  watch — team-visible chats in team-visible workspaces (or in your own
  private workspace), and install-made chats.

Why `mine` is the default rather than the member view: team mode is
team-visible BY DEFAULT, so the member view is every colleague's chat — the
"i dont want to pull alona's views" the owner ruled out. There is no
per-person "shared with me" in team mode yet; when there is, it belongs in
`mine`. If the owner wants the member view as the default instead, it is one
line (`parseScope`).

Terminals and retired chats are not listed. Opening a chat returns its recent
tail (256 KB, at most 600 events), read through the same transcript chokepoint
the team app uses.

## The UI (personal side)

- Each peer is its own section at the bottom of the desktop rail's Home view,
  below every local workspace, with its own colour stripe, the instance's
  name as a badge, and that badge on every row. Other people's chats (widened
  scope) show the owner's login. The widen switch is the pill on the section
  header (`mine` / `mine + team`), remembered per device, off by default.
- A peer chat opens at `/peer/<peer>/<tab>`: a banner naming the instance,
  whose chat it is, and who the peer thinks you are; the transcript (tool
  calls folded to a count); a footer saying nothing typed here reaches it.
  It refreshes every 5 s; the list every 20 s.

## Writes: none

Federation is **read-only** in both directions. The listener serves only
GET (anything else is 405), and the peer chat view has no composer. To write,
the banner's "Write in <peer>" link opens the team muxpad's own UI. Sending
from the personal UI into a team chat would need a POST route on the
listener, gated by the same `canActOnTab` member-lens rule — deliberately
not built until the owner decides it is wanted.

## Not covered yet

- The phone's sheet rail does not show peers (desktop rail only).
- No live updates over a socket; polling only.
- Search, unread and Activity do not include peer chats.
