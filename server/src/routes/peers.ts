import { Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { type PeerConfig, type PeerResult, peerGet, readPeers } from '../federation/peers.js';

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
 */

const TAB_ID = /^[A-Za-z0-9_-]{1,64}$/;

export interface PeersRouteDeps {
  dataDir: string;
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

  app.get('/:id/chats/:tabId/events', async (c) => {
    const peer = find(c.req.param('id'));
    if (!peer) return missing(c, c.req.param('id'));
    const tabId = c.req.param('tabId');
    if (!TAB_ID.test(tabId))
      return c.json({ error: { code: 'not_found', message: 'no such chat' } }, 404);
    return relay(c, await peerGet(peer, `/federation/v1/chats/${tabId}/events`, opts));
  });

  return app;
}
