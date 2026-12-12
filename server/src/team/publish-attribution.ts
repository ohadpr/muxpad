import type Database from 'better-sqlite3';
import type { MiddlewareHandler } from 'hono';
import { findExistingSlug, publicDirOf } from '../routes/publish.js';
import { accessReader, canActOnPane, canSeeTab } from './access.js';
import { currentPrincipal } from './actor.js';
import { recordAudit } from './audit.js';
import { type Principal, isAdmin, principalOf, principalUser, teamAuthConfig } from './identity.js';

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

export function recordPublisher(
  db: Database.Database,
  slug: string,
  url: string | null,
  /** A pane the caller named and was verified to act on (review R1, A3). */
  verifiedPane: string | null = null,
): void {
  const p = currentPrincipal();
  const user = principalUser(p);
  const paneId = p?.kind === 'pane' ? p.paneId : verifiedPane;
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

/** The attribution row for EXACTLY this slug (review R1, A2: the handler acts
 *  on one canonical slug, so the check must look at that one and no other). */
export function publisherOfSlug(db: Database.Database, slug: string): PublishRecord | null {
  return (
    (db.prepare('SELECT * FROM publishes WHERE slug = ?').get(slug) as PublishRecord | undefined) ??
    null
  );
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

/**
 * May the caller change this artifact?
 *
 * In team mode an artifact with NO publisher on record is an admin's to
 * manage (review R2): that state is a publish still in flight (the tree is
 * live before its attribution is written), a pre-M6 legacy artifact, or a
 * database restored to before it was published — and in none of them is
 * "anyone may replace or delete it" the right answer.
 */
function mayManage(rec: PublishRecord | null, p: Principal | null): boolean {
  if (teamAuthConfig().mode === 'off' || p?.kind === 'system' || isAdmin(p)) return true;
  if (!rec) return false;
  const me = principalUser(p)?.id ?? null;
  const owner = rec.last_by ?? rec.first_by ?? null;
  return !!owner && !!me && (owner === me || rec.first_by === me);
}

export function publishAttribution(deps: {
  db: Database.Database;
  dataDir?: string;
}): MiddlewareHandler {
  const canonical = (asked: string): string => {
    if (!deps.dataDir) return asked;
    try {
      return findExistingSlug(publicDirOf(deps.dataDir), asked) ?? asked;
    } catch {
      return asked;
    }
  };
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
      // The SAME slug the handler will act on (findExistingSlug), looked up
      // exactly — not "the newest row whose name starts like it".
      const slug = canonical(decodeURIComponent(slugAct[1] as string));
      const rec = deps.dataDir
        ? publisherOfSlug(deps.db, slug)
        : publisherOf(deps.db, decodeURIComponent(slugAct[1] as string));
      if (!mayManage(rec, p)) {
        recordAudit(deps.db, { verb: 'publish.change', target: slug, outcome: 'refused' });
        return forbidden(
          `published by ${rec?.last_email ?? rec?.first_email ?? 'someone else'} — only they or an admin can change it`,
        );
      }
      return next();
    }
    if (path === '/api/publish' && method === 'POST') {
      // Review R1 (A1/A3): decided BEFORE the handler rotates anything.
      const req = (await c.req.json().catch(() => null)) as {
        name?: unknown;
        pane?: unknown;
      } | null;
      let verifiedPane: string | null = null;
      if (typeof req?.pane === 'string' && p && p.kind !== 'system' && !isAdmin(p)) {
        // A publish card lands in the named chat: it must be one you may act on.
        if (!canActOnPane(deps.db, p, req.pane)) {
          recordAudit(deps.db, { verb: 'publish', target: req.pane, outcome: 'refused' });
          return forbidden('you can only publish into a chat you may act on');
        }
        verifiedPane = req.pane;
      } else if (typeof req?.pane === 'string') verifiedPane = req.pane;
      if (typeof req?.name === 'string' && deps.dataDir) {
        // A name that already exists REPUBLISHES it in place (same URL). That
        // is the publisher's — or an admin's — to do, not a teammate's.
        const existing = findExistingSlug(publicDirOf(deps.dataDir), req.name);
        if (existing && !mayManage(publisherOfSlug(deps.db, existing), p)) {
          const rec = publisherOfSlug(deps.db, existing);
          recordAudit(deps.db, { verb: 'publish', target: existing, outcome: 'refused' });
          return forbidden(
            `${existing} was published by ${rec?.last_email ?? rec?.first_email ?? 'someone else'} — pick another name`,
          );
        }
      }
      await next();
      if (c.res.status >= 300) return;
      try {
        const body = (await c.res.clone().json()) as { slug?: string; url?: string };
        if (body.slug) recordPublisher(deps.db, body.slug, body.url ?? null, verifiedPane);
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
        // Review R1 (A3/V13): an artifact is public, the chat that made it is
        // not — its id is shown only to someone who can see that chat.
        const sees = (tab: unknown) =>
          typeof tab !== 'string' ||
          !p ||
          p.kind === 'system' ||
          isAdmin(p) ||
          (accessReader(deps.db).tab(tab) !== null && canSeeTab(deps.db, p, tab));
        const publishes = (body.publishes as Array<{ slug: string; origin_tab?: unknown }>).map(
          (row) => ({
            ...row,
            ...(row.origin_tab !== undefined && !sees(row.origin_tab) ? { origin_tab: null } : {}),
            publisher: by.get(row.slug) ?? null,
          }),
        );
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
