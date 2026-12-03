import type Database from 'better-sqlite3';
import { Hono } from 'hono';
import { UserStore } from './UserStore.js';
import { isAdmin, principalOf, principalUser, teamAuthConfig } from './identity.js';

/**
 * `GET /api/me`, `GET /api/users`, `PATCH /api/users/:id` — the people part
 * of team-muxpad. Mounted under `/api`.
 */
export function teamUserRoutes(deps: { db: Database.Database }): Hono {
  const app = new Hono();
  const users = new UserStore(deps.db);

  app.get('/me', (c) => {
    const p = principalOf(c);
    const cfg = teamAuthConfig();
    return c.json({
      mode: cfg.mode,
      kind: p?.kind ?? null,
      user: principalUser(p),
      admin: isAdmin(p),
      // oauth2-proxy's own endpoint; the web UI links to it in proxy mode.
      signOutUrl: cfg.mode === 'proxy' ? '/oauth2/sign_out' : null,
    });
  });

  app.get('/users', (c) => c.json({ users: users.list() }));

  app.patch('/users/:id', async (c) => {
    if (!isAdmin(principalOf(c))) {
      return c.json({ error: { code: 'forbidden', message: 'admins only' } }, 403);
    }
    const body = (await c.req.json().catch(() => null)) as { role?: unknown } | null;
    const role = body?.role;
    if (role !== 'member' && role !== 'admin') {
      return c.json(
        { error: { code: 'invalid_request', message: 'role must be member|admin' } },
        400,
      );
    }
    const row = users.setRole(c.req.param('id'), role);
    return row
      ? c.json(row)
      : c.json({ error: { code: 'not_found', message: 'no such user' } }, 404);
  });

  return app;
}
