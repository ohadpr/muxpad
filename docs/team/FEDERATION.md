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
- Refused: a browser request carrying `Origin`, `Referer`, or `Sec-Fetch-*`
  headers (403), a source whois cannot name (401), a tagged device (401), a
  login with invisible/control characters (401), a login the instance does not
  admit (403), a disabled person (403), any non-GET/HEAD other than workspace
  chat creation (405).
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
2. `rail` — the workspaces and chats the sidebar will draw.
3. the web address, from this machine — a warning only, since the browser that
   opens the frame may reach what the server cannot.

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

## Visibility: a mirror of the team app (decided on the team instance)

THE TEST: open the team muxpad in a browser as yourself and look at its rail.
The peer section of the personal rail shows the same workspaces, the same
chats, the same names, in the same order — nothing extra, nothing renamed.

So the rail is not computed by federation at all. `GET /federation/v1/rail`
(`railFor` in `federation/scope.ts`) returns the team app's OWN two lists for
the caller: `/api/workspaces` (WorkspaceStore + decorateWorkspace) and, per
workspace, `/api/tabs?workspaceId=` (orderedTabsForWorkspace, the
server-owned order), read under `runAs(caller)` and passed through the same
list filter (`team/list-filter.ts`) the main listener applies. It adds the
owners of the listed chats (id, email, name) and the caller's id there, so
the owner chip is the one the team app draws.

- **The caller's real account, not a member lens.** An earlier rule judged
  everyone as a member ("admin is a capability, not a lens"). The owner
  replaced it with the mirror: an admin sees here what the team app shows an
  admin — which includes other people's private chats, as it does there.
- Older clients can still request the summary at `GET /federation/v1/chats?scope=`.
  Current clients use `/federation/v1/rail` for the sidebar and the Settings check.

## The UI (personal side)

- Each peer is one heading (its label, one quiet "team" chip). Under it,
  every one of its workspaces is an ordinary WorkspaceNode, and its chats are
  the ordinary TabList and TabRow fed the peer's own Tab rows (NavTree.tsx,
  `remote`): the same grouping, the same "older chats" drawer, the same owner
  chip and lock. Nothing on this side names, sorts or groups. On the phone it
  is the same, in the sheet, first.
- Each peer workspace heading has the local "+": it creates a chat ON THE
  PEER in that workspace, owned by you, and opens it (see Writes). A refusal
  is a notice with the peer's words.
- Opening one stays in the app: `/peer/<peer>/<tab>` is a shell route. The
  rail and rows around it are this app's; the chat BODY is the peer's own.
- **The body is the peer's own chat, framed** (`PeerChatView.tsx`): an iframe
  of `<peer web address>/w/<ws>/t/<tab>?embed=1&theme=<this window's theme>`.
  It is not a re-drawing: ChatPane binds to ~60 same-origin `/api/*` routes
  and two sockets with no transport seam, so the only way a peer chat behaves
  exactly like a local one — streaming, Stop, working state, attachments,
  seen-marking — is to be one. The browser talks to the peer directly, over
  the tailnet, signed in as you by the peer's own whois; nothing on the Mac
  relays it. Needs the peer's web address (Settings → Other muxpads); without
  it the view says so and frames nothing.
- **Theme.** The theme is install-wide, so a framed peer would draw ITS
  theme. In embed mode only, `?theme=<id>` (validated against the known list,
  read once at load — `embedThemeRequested`, `settings.ts` `guestTheme`)
  overrides the install theme for that document, which then ignores live
  theme pushes: it is a guest. Without `embed=1` the param does nothing, so a
  link cannot repaint somebody's muxpad. Fonts come with the theme.
- **Theme switches reload the frame** (the url carries the theme; a new url is
  a new document). Chosen over postMessage: a switch is rare, drafts persist
  across loads, and a reload cannot leave the two documents disagreeing; a
  message channel would be a second live path to keep honest.
- The phone's top bar shows the chat's name — the peer's name for it,
  verbatim. The rail refreshes every 20 s.
- Failures go through one wording (`peerProblem` in `web/src/lib/peers.ts`).

## Writes: one — create a chat

The listener refuses every non-GET with 405 except ONE path
(`fedWriteAllowed` in `server/src/federation/writes.ts`). It is not a proxy.
Sending, stopping and everything else a chat does happen inside the frame,
against the peer's own `/api`, under its own guard.

- `POST /federation/v1/workspaces/:wsId/chats` — create, as the team app's
   own "+" does (`POST /api/tabs` with HOUSE_CHAT_CREATE). The gate is
   guard.ts's for that request: the workspace must be one the caller can see
   (404 otherwise). Then `bootstrapTab` under `runAs(caller)` — the shared
   door the route, the CLI and the cron scheduler use: name "New chat",
   owner the caller, agent bootstrap, claude, Chat mode, on whichever machine
   that workspace sends new chats to (paneRouter, as the route has it). It
   emits the events the team app's rail listens to and starts the runner.
   No backend or model choice is offered: those are the team app's own
   defaults for its "+", which has no picker either.

- **Who:** the whois-named caller. No header, no second credential.
- **The Mac:** `POST /api/peers/:id/workspaces/:wsId/chats` relays (`peerPost`: no
  credentials, no redirects, 15 s timeout) and pre-authorise nothing, except
  that a pane principal is refused — an agent on the Mac must not act on the
  team instance under the owner's tailnet identity.

## Not covered yet

- The rail is polled (20 s), not pushed.
- Search, unread and Activity do not include peer chats.
