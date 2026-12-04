import type Database from 'better-sqlite3';
import type { MiddlewareHandler } from 'hono';
import {
  canActOnApp,
  canActOnCron,
  canActOnPane,
  canActOnTab,
  canActOnWorkspace,
  canSeeCron,
  canSeePane,
  canSeeTab,
  canSeeWorkspace,
} from './access.js';
import { type Principal, isAdmin, principalOf } from './identity.js';

/**
 * ONE place that enforces "watch read-only, act only if it is yours"
 * (milestone 4), keyed on the URL rather than sprinkled through ~60 route
 * handlers — so a route added upstream later is covered by the pattern its
 * path already follows. A read of something you cannot see is a 404 (its
 * existence is not leaked); an action on something you can see but do not
 * own is a 403.
 */

type Kind = 'tab' | 'pane' | 'workspace' | 'cron' | 'app' | 'admin';

/** Literal sub-paths that sit where an id would and are not ids. */
const NOT_AN_ID = new Set([
  'all',
  'unread',
  'lookup',
  'previews',
  'reorder',
  'register',
  'hook',
  'attachments',
  'by-pane',
]);

/** Actions the UI fires on its own when anyone opens a chat. A viewer's are
 *  allowed through the visibility check but never change state (see below). */
const VIEWER_ACTIONS = /\/(seen|unread)$/;

export function targetOf(path: string): { kind: Kind; ref: string } | null {
  const parts = path.split('/').filter(Boolean); // ['api', 'tabs', id, ...]
  if (parts[0] !== 'api' || parts.length < 3) {
    if (parts[0] === 'api' && parts[1] === 'nodes') return { kind: 'admin', ref: '' };
    return null;
  }
  const [, area, a, b] = parts;
  if (!area || !a) return null;
  switch (area) {
    case 'tabs':
      return NOT_AN_ID.has(a) ? null : { kind: 'tab', ref: a };
    case 'panes':
      return NOT_AN_ID.has(a) ? null : { kind: 'pane', ref: a };
    case 'agent-sessions':
      if (a === 'by-pane' && b) return { kind: 'pane', ref: b };
      return NOT_AN_ID.has(a) ? null : { kind: 'pane', ref: a };
    case 'workspaces':
      return NOT_AN_ID.has(a) ? null : { kind: 'workspace', ref: a };
    case 'crons':
      return { kind: 'cron', ref: a };
    case 'apps':
      return { kind: 'app', ref: a };
    case 'nodes':
      return { kind: 'admin', ref: '' };
    default:
      return null;
  }
}

function allowed(
  db: Database.Database,
  p: Principal | null,
  t: { kind: Kind; ref: string },
  write: boolean,
): 'ok' | 'hidden' | 'forbidden' {
  const see = (): boolean => {
    switch (t.kind) {
      case 'tab':
        return canSeeTab(db, p, t.ref);
      case 'pane':
        return canSeePane(db, p, t.ref);
      case 'workspace':
        return canSeeWorkspace(db, p, t.ref);
      case 'cron':
        return canSeeCron(db, p, t.ref);
      default:
        return true;
    }
  };
  const act = (): boolean => {
    switch (t.kind) {
      case 'tab':
        return canActOnTab(db, p, t.ref);
      case 'pane':
        return canActOnPane(db, p, t.ref);
      case 'workspace':
        return canActOnWorkspace(db, p, t.ref);
      case 'cron':
        return canActOnCron(db, p, t.ref);
      case 'app':
        return canActOnApp(db, p, t.ref);
      case 'admin':
        return isAdmin(p);
    }
  };
  if (!see()) return 'hidden';
  if (write && !act()) return 'forbidden';
  return 'ok';
}

export function teamGuard(deps: { db: Database.Database }): MiddlewareHandler {
  return async (c, next) => {
    const p = principalOf(c);
    // Auth off: every caller is `system`, so this is a no-op by construction;
    // short-circuit anyway so upstream behaviour costs nothing.
    if (!p || p.kind === 'system') return next();
    const path = new URL(c.req.url).pathname;
    const t = targetOf(path);
    if (!t) return next();
    const method = c.req.method;
    const write = method !== 'GET' && method !== 'HEAD' && !VIEWER_ACTIONS.test(path);
    const verdict = allowed(deps.db, p, t, write);
    if (verdict === 'hidden') {
      return c.json({ error: { code: 'not_found', message: 'not found' } }, 404);
    }
    if (verdict === 'forbidden') {
      return c.json(
        {
          error: {
            code: 'forbidden',
            message:
              t.kind === 'admin'
                ? 'admins only'
                : 'read-only: only the owner (or an admin) can change this',
          },
        },
        403,
      );
    }
    // A VIEWER marking seen/unread is acknowledged and dropped. Unread is ONE
    // flag per chat, not one per person, so letting a teammate's glance clear
    // it would erase the owner's "there is something here for you" (Upstream
    // merge 1; the M4 assumption that this was the viewer's own state was
    // wrong). 204 is what the real routes answer, so the UI is unchanged.
    if (method === 'POST' && VIEWER_ACTIONS.test(path) && allowed(deps.db, p, t, true) !== 'ok') {
      return c.body(null, 204);
    }
    return next();
  };
}
