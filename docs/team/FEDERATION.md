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

On the Mac: **Settings → Other muxpads** — add (name, federation address,
optional web address), edit, remove. Every saved peer is DIALLED when the
section opens, and Check dials a draft before it is saved. The check runs the
rail's own requests and reports each step:

1. `whoami` — reachable, and who the peer says you are (login and role), or
   why not: connection REFUSED (nothing on that port — listener off or wrong
   port), no answer in 8 s (ACL, machine down), not a federation listener
   (usually the web port), 401 (the peer cannot name you — a tagged machine),
   403 (named, not admitted).
2. `chats?scope=mine` — the list the rail shows, and how many are yours.
3. the web address, from this machine — a warning only, since the browser that
   follows the link may reach what the server cannot.

A refused url is refused with the reason (`peerUrlProblem`). Edits keep any
entry or key Settings does not understand, and a file that is not JSON is
reported, never overwritten. The settings routes live on `/api/peers`
(`/settings`, `/check`, `POST /`, `PUT|DELETE /:id`), so they too exist only in
solo mode. Changes reach the rail without a reload.

The file is `~/.muxpad/peers.json` (read per request, no restart), and can still
be written by hand:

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

- Each peer is a WORKSPACE HEADING in the desktop rail, after the local
  workspaces: the same WorkspaceNode and TabRow as local ones (`remote` mode in
  NavTree.tsx), named by the peer's label with one quiet "remote" chip. Its
  chats are ordinary rows saying WHO (you / a login / "shared" for an
  install-made chat) and WHEN (the peer's clock, never negative). There is no
  mine/team filter: the rail always asks for `scope=team`, which is yours plus
  everything shared with you. When the peer's chats span more than one of its
  workspaces, each gets a nested heading. Chats whose clock ran out (the
  peer's own `done`, same rule as local) go under the same "older chats"
  drawer. "+ New workspace" closes the whole list, under a rule.
- Opening one stays in the app: `/peer/<peer>/<tab>` is a shell route, so the
  rail does not change except for the active row, and the chat loads in the
  pane.
- A peer chat opens at `/peer/<peer>/<tab>` as an ORDINARY chat: no header
  of its own (a local chat has none; the rail row, and on a phone the top
  bar, names it), the transcript with tool runs folded to their names ("Ran
  Bash ×2, Read"), and the ordinary composer. If the peer becomes
  unreachable mid-read, the loaded copy stays under one line; if the chat is
  deleted or made private, the copy stays and polling stops. It refreshes
  every 5 s (1.5 s for a minute after you send); the list every 20 s.
- Failures everywhere go through one wording (`peerProblem` in
  `web/src/lib/peers.ts`): unreachable, can't tell who you are, won't let you
  in, gone.

## Writes: one — sending a message

The listener refuses every non-GET with 405 except ONE path:
`POST /federation/v1/chats/:tabId/messages` with `{text}`
(`server/src/federation/writes.ts`). Nothing else writes; it is not a proxy.

- **Who:** the whois-named caller, exactly as for reads. No header, no
  second credential.
- **May they:** decided by the TEAM instance, with the rule a browser
  session of that person meets: `canActOnTab` on their real account. The
  chat must also be visible under the member lens federation lists with, so
  a send never reaches a chat the list hides — not visible is 404, visible
  but not theirs to act on is 403. The Mac does not pre-authorise.
- **What:** the HTTP send route's path — `stampSend` (a non-owner is tagged
  `[from <name>]`), `agentBridge.send`, `recordAuthor` on acceptance. 202, or
  409 with the runner's reason.
- **The Mac:** `POST /api/peers/:id/chats/:tabId/messages` relays it
  (`peerPost`: no credentials, no redirects, 15 s timeout). Its one local
  rule: a pane principal is refused — an agent on the Mac must not post into
  team chats under the owner's tailnet identity.
- **In the UI:** the message shows at once, goes when the transcript has it,
  and a failure (unreachable, refused, timed out, declined) puts the words
  back in the composer with one "Not sent — …" line, as a local send does.
- **Not the same as local:** the reply is not streamed. The link is
  request/response, so the agent's answer lands whole on the next poll, and
  there is no working indicator or Stop for a peer chat.

## Not covered yet

- The phone's sheet rail does not show peers (desktop rail only).
- No live updates over a socket; polling only.
- Search, unread and Activity do not include peer chats.
