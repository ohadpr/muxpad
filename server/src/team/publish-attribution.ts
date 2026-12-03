import type Database from 'better-sqlite3';
import type { MiddlewareHandler } from 'hono';
import { currentPrincipal } from './actor.js';
import { isAdmin, principalOf, principalUser } from './identity.js';

/**
 * WHO PUBLISHED WHAT (milestone 6; DECISIONS: "published under a Trayo-owned
 * domain, with who-published-what logged").
 *
 * Wraps the upstream publish routes rather than editing them:
 *
 *   POST   /api/publish          → records the publisher of the slug it made
 *   GET    /api/publish          → each row gains `publisher` (email or null)
 *   DELETE /api/publish/:slug    → only its publisher or an admin
 *   POST   /api/publish/:slug/lifespan → likewise
 *   PUT/DELETE /api/publish/base, /api/publish/tunnel → admins only; the base
 *                                 is the install's public domain, not a person's
 *
 * An artifact published before M6 has no recorded publisher, and anyone may
 * manage it (the same rule as an unowned chat).
 *
 * The domain itself is `MUXPAD_PUBLIC_BASE_URL` (docs/team/SETUP.md §6).
 */
export interface PublishRecord {
  slug: string;
  first_by: string | null;
  first_email: string | null;
  last_by: string | null;
  last_email: string | null;
  pane_id: string | null;
  tab_id: string | null;
  url: string | null;
  created_at: number;
  updated_at: number;
}

export function recordPublisher(db: Database.Database, slug: string, url: string | null): void {
  const p = currentPrincipal();
  const user = principalUser(p);
  const paneId = p?.kind === 'pane' ? p.paneId : null;
  const tab = paneId
    ? ((
        db.prepare('SELECT tab_id FROM panes WHERE id = ?').get(paneId) as
          | { tab_id: string }
          | undefined
      )?.tab_id ?? null)
    : null;
  const now = Date.now();
  db.prepare(
    `INSERT INTO publishes (slug, first_by, first_email, last_by, last_email, pane_id, tab_id, url, created_at, updated_at)
     VALUES (@slug, @by, @email, @by, @email, @pane, @tab, @url, @now, @now)
     ON CONFLICT(slug) DO UPDATE SET last_by = @by, last_email = @email, pane_id = @pane,
       tab_id = @tab, url = @url, updated_at = @now`,
  ).run({
    slug,
    by: user?.id ?? null,
    email: user?.email ?? null,
    pane: paneId,
    tab,
    url,
    now,
  });
}

export function publisherOf(db: Database.Database, asked: string): PublishRecord | null {
  // Either half of the name, like the publish routes: `report-7k3mqp2x` or `report`.
  return (
    (db
      .prepare(
        "SELECT * FROM publishes WHERE slug = ? OR slug GLOB ? || '-*' ORDER BY updated_at DESC LIMIT 1",
      )
      .get(asked, asked) as PublishRecord | undefined) ?? null
  );
}

const hasTable = (db: Database.Database) =>
  !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'publishes'").get();

export function publishAttribution(deps: { db: Database.Database }): MiddlewareHandler {
  return async (c, next) => {
    const path = new URL(c.req.url).pathname.replace(/\/+$/, '');
    if (!path.startsWith('/api/publish') || !hasTable(deps.db)) return next();
    const method = c.req.method;
    const p = principalOf(c);
    const forbidden = (message: string) => c.json({ error: { code: 'forbidden', message } }, 403);

    if (/^\/api\/publish\/(base|tunnel)$/.test(path) && method !== 'GET') {
      if (!isAdmin(p)) return forbidden('only an admin can change the publish domain or tunnel');
      return next();
    }
    const slugAct = /^\/api\/publish\/([^/]+)(\/lifespan)?$/.exec(path);
    if (slugAct && (method === 'DELETE' || (slugAct[2] && method === 'POST'))) {
      const rec = publisherOf(deps.db, decodeURIComponent(slugAct[1] as string));
      const me = principalUser(p)?.id ?? null;
      const owner = rec?.last_by ?? rec?.first_by ?? null;
      if (owner && !isAdmin(p) && owner !== me && rec?.first_by !== me) {
        return forbidden(
          `published by ${rec?.last_email ?? rec?.first_email ?? 'someone else'} — only they or an admin can change it`,
        );
      }
      return next();
    }
    if (path === '/api/publish' && method === 'POST') {
      await next();
      if (c.res.status >= 300) return;
      try {
        const body = (await c.res.clone().json()) as { slug?: string; url?: string };
        if (body.slug) recordPublisher(deps.db, body.slug, body.url ?? null);
      } catch {
        /* attribution never fails a publish */
      }
      return;
    }
    if (path === '/api/publish' && method === 'GET') {
      await next();
      if (c.res.status !== 200) return;
      try {
        const body = (await c.res.clone().json()) as { publishes?: { slug: string }[] };
        if (!Array.isArray(body.publishes)) return;
        const rows = deps.db
          .prepare('SELECT slug, last_email, first_email FROM publishes')
          .all() as {
          slug: string;
          last_email: string | null;
          first_email: string | null;
        }[];
        const by = new Map(rows.map((r) => [r.slug, r.last_email ?? r.first_email]));
        const publishes = body.publishes.map((row) => ({
          ...row,
          publisher: by.get(row.slug) ?? null,
        }));
        c.res = new Response(JSON.stringify({ ...body, publishes }), {
          status: 200,
          headers: { 'content-type': 'application/json; charset=utf-8' },
        });
      } catch {
        /* leave the listing as it was */
      }
      return;
    }
    return next();
  };
}
