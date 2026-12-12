import type Database from 'better-sqlite3';
import { type Context, Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import {
  type PeerConfig,
  type PeerResult,
  peerGet,
  peerPost,
  readPeers,
} from '../federation/peers.js';
import {
  checkPeer,
  normalizePeerInput,
  readPeerSettings,
  removePeer,
  savePeer,
} from '../install/peers.js';
import { recordAudit } from '../team/audit.js';
import { isSignedInAdmin, principalOf } from '../team/identity.js';

/**
 * /api/peers — the personal muxpad's view of other muxpad INSTANCES (the team
 * VM). See federation/peers.ts for what a peer is and why it is not a node.
 *
 * Mounted ONLY in solo mode (server.ts). A team instance's users must never be
 * able to read through it as whoever that machine's tailnet identity is.
 *
 * Every answer about a peer's chats comes from the peer, already filtered
 * there for the person the peer's whois names. Nothing here widens, narrows
 * or caches it.
 *
 * SETTINGS (Settings → Other muxpads) lives here too, not under
 * /api/install: it configures something that must exist only in solo mode,
 * so it rides this solo-only mount. Same shape as install.ts — a GET for the
 * view, a POST /check that DIALS the peer, writes that a signed-in owner
 * makes (an agent acting for the owner does not reconfigure what the rail reads).
 */

const WORKSPACE_ID = /^[A-Za-z0-9_-]{1,64}$/;

export interface PeersRouteDeps {
  dataDir: string;
  /** For the audit row a settings change writes. Optional in tests. */
  db?: Database.Database;
  /** Test seam. */
  fetch?: typeof fetch;
}

function relay(c: { json: (b: unknown, s: ContentfulStatusCode) => Response }, r: PeerResult) {
  if (r.ok) return c.json(r.body, 200);
  // A peer's 401/403 is THE PEER refusing the person (not this server
  // refusing the browser), so it is reported as a 502-class answer with the
  // peer's own words — a 401 here would read to the web app as "you are
  // signed out of THIS muxpad".
  return c.json(
    { error: { code: r.code, message: r.message, peerStatus: r.status } },
    r.status === 404 ? 404 : 502,
  );
}

export function peersRoutes(deps: PeersRouteDeps) {
  const app = new Hono();
  const find = (id: string): PeerConfig | null =>
    readPeers(deps.dataDir).find((p) => p.id === id) ?? null;
  const opts = deps.fetch ? { fetch: deps.fetch } : {};
  const missing = (c: { json: (b: unknown, s: 404) => Response }, id: string) =>
    c.json({ error: { code: 'not_found', message: `no peer "${id}" in peers.json` } }, 404);

  const bad = (c: Context, message: string) =>
    c.json({ error: { code: 'invalid_request', message } }, 400);
  const audit = (verb: string, target: string) => {
    if (deps.db) recordAudit(deps.db, { verb, target });
  };

  // Writes need the owner himself, as install.ts does. An agent (pane
  // principal) is refused on every non-GET route here — including `/check`
  // (which dials a caller-supplied URL) and solo-mode settings writes (where
  // isSignedInAdmin treats panes as admins unless checked explicitly).
  app.use('*', async (c, next) => {
    const write = c.req.method !== 'GET' && c.req.method !== 'HEAD';
    const path = new URL(c.req.url).pathname;
    const principal = principalOf(c);
    if (write && principal?.kind === 'pane')
      return c.json(
        {
          error: {
            code: 'forbidden',
            message: 'the owner must make this change in person, not an agent',
          },
        },
        403,
      );
    const isCheck = c.req.method === 'POST' && path.endsWith('/check');
    // The one write INTO a peer (a new chat) is the peer's to judge; agents
    // were already refused above.
    const isCreate = c.req.method === 'POST' && /\/workspaces\/[^/]+\/chats$/.test(path);
    if (write && !isCheck && !isCreate && !isSignedInAdmin(principal))
      return c.json(
        {
          error: {
            code: 'forbidden',
            message: 'the owner must make this change in person, not an agent',
          },
        },
        403,
      );
    return next();
  });

  // ── Settings ────────────────────────────────────────────────────────────
  app.get('/settings', (c) => c.json(readPeerSettings(deps.dataDir)));

  /**
   * `{ url, webUrl? }` checks a draft; `{ id }` checks a saved peer. Either way
   * it dials the peer from here, now — the answer is what the rail will get.
   */
  app.post('/check', async (c) => {
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    let url: string;
    let webUrl: string | null;
    if (typeof body?.id === 'string') {
      const peer = find(body.id);
      if (!peer) return missing(c, body.id);
      url = peer.url;
      webUrl = peer.webUrl;
    } else {
      const n = normalizePeerInput({ label: 'check', url: body?.url, webUrl: body?.webUrl });
      if (!n.ok) return bad(c, n.why);
      url = n.peer.url;
      webUrl = n.peer.webUrl;
    }
    return c.json(await checkPeer(url, webUrl, deps.fetch ? { fetchImpl: deps.fetch } : {}));
  });

  app.post('/', async (c) => {
    const n = normalizePeerInput(await c.req.json().catch(() => null));
    if (!n.ok) return bad(c, n.why);
    const r = savePeer(deps.dataDir, null, n.peer);
    if (!r.ok) return bad(c, r.why);
    audit('peers.add', r.id);
    return c.json({ id: r.id, settings: readPeerSettings(deps.dataDir) });
  });

  app.put('/:id', async (c) => {
    const id = c.req.param('id');
    const n = normalizePeerInput(await c.req.json().catch(() => null));
    if (!n.ok) return bad(c, n.why);
    const r = savePeer(deps.dataDir, id, n.peer);
    if (!r.ok) return r.notFound ? missing(c, id) : bad(c, r.why);
    audit('peers.edit', id);
    return c.json({ id, settings: readPeerSettings(deps.dataDir) });
  });

  app.delete('/:id', (c) => {
    const id = c.req.param('id');
    if (!removePeer(deps.dataDir, id)) return missing(c, id);
    audit('peers.remove', id);
    return c.json({ settings: readPeerSettings(deps.dataDir) });
  });

  // ── Reading a peer ──────────────────────────────────────────────────────
  app.get('/', (c) =>
    c.json({
      peers: readPeers(deps.dataDir).map((p) => ({ id: p.id, label: p.label, webUrl: p.webUrl })),
    }),
  );

  app.get('/:id/whoami', async (c) => {
    const peer = find(c.req.param('id'));
    if (!peer) return missing(c, c.req.param('id'));
    return relay(c, await peerGet(peer, '/federation/v1/whoami', opts));
  });

  app.get('/:id/chats', async (c) => {
    const peer = find(c.req.param('id'));
    if (!peer) return missing(c, c.req.param('id'));
    const scope = c.req.query('scope') ?? 'mine';
    if (scope !== 'mine' && scope !== 'team')
      return c.json({ error: { code: 'bad_request', message: 'scope is "mine" or "team"' } }, 400);
    return relay(c, await peerGet(peer, `/federation/v1/chats?scope=${scope}`, opts));
  });

  // THE PEER'S RAIL, verbatim: its own workspace and tab lists for this person.
  app.get('/:id/rail', async (c) => {
    const peer = find(c.req.param('id'));
    if (!peer) return missing(c, c.req.param('id'));
    return relay(c, await peerGet(peer, '/federation/v1/rail', opts));
  });

  // CREATE a chat in one of the peer's workspaces, as its own "+" does. The
  // peer decides; the only local rule is the send's: no agent does this.
  app.post('/:id/workspaces/:wsId/chats', async (c) => {
    if (principalOf(c)?.kind === 'pane')
      return c.json(
        {
          error: {
            code: 'forbidden',
            message: 'only you can create chats on another muxpad, not an agent',
          },
        },
        403,
      );
    const peer = find(c.req.param('id'));
    if (!peer) return missing(c, c.req.param('id'));
    const wsId = c.req.param('wsId');
    if (!WORKSPACE_ID.test(wsId))
      return c.json({ error: { code: 'not_found', message: 'no such workspace' } }, 404);
    const r = await peerPost(
      peer,
      `/federation/v1/workspaces/${wsId}/chats`,
      {},
      {
        ...opts,
        timeoutMs: 15000,
      },
    );
    return r.ok ? c.json(r.body, 201) : relay(c, r);
  });

  return app;
}
