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
import { type Principal, isAdmin, principalOf, teamAuthConfig } from './identity.js';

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

/**
 * EVERY /api namespace has a team policy, or a person and an agent are
 * refused (review R1, L2: the guard used to be default-ALLOW, so a route a
 * clean upstream merge added was open to everyone until someone noticed).
 *
 *   scoped — the URL names a tab/pane/workspace/cron/app: `targetOf` decides;
 *            collections are filtered by list-filter.ts
 *   team   — any signed-in person or pane; the handler (or list-filter, or a
 *            per-route rule below) does its own authorization. Adding a
 *            namespace HERE is the review step: read the handlers first.
 *   admin  — install-wide configuration
 *   a function — per method/path
 *
 * The install key (`system`) and solo mode are untouched.
 */
type Policy = 'scoped' | 'team' | 'admin';
type Rule = Policy | ((method: string, rest: string[]) => Policy);
const isRead = (m: string) => m === 'GET' || m === 'HEAD';

export const API_POLICY: Record<string, Rule> = {
  tabs: 'scoped',
  panes: 'scoped',
  'agent-sessions': 'scoped',
  workspaces: 'scoped',
  crons: 'scoped',
  apps: 'scoped',
  nodes: 'admin',
  // Settings → Installation (routes/install.ts): the install's own config.
  // The handlers check again — this is not the only lock on it.
  install: 'admin',
  // team/routes.ts — who am I, the people list, audit (admin-checked inside),
  // usage (per-viewer), visibility changes (owner-checked inside).
  me: 'team',
  users: 'team',
  team: 'team',
  audit: 'team',
  approvals: 'team', // decided only by owner/admin, inside approvals.ts
  slack: 'team', // pane-attributed; refuses people inside
  github: 'team', // credential is pane-only inside
  health: 'team',
  boot: 'team', // list-filtered
  events: 'team', // per-subscriber filter (event-filter.ts)
  cards: (m, rest) => (!isRead(m) && rest[0] === 'order' ? 'admin' : 'team'), // list-filtered; global order is admin-only
  prefs: (m, rest) =>
    !isRead(m) && (rest[0] === 'subagent_cap' || rest[0] === 'agent_cap') ? 'admin' : 'team', // theme is shared; fan-out caps are admin-only
  presence: 'team',
  say: 'team',
  // Everyone's keys, one store (the owner's rule: muxpad-owned, any agent on
  // the machine reads). Writing is an ordinary team act; the route itself
  // never hands a value to a browser, only to a pane that proved itself.
  secrets: 'team',
  review: 'team',
  voice: 'team',
  'agent-launch': 'team',
  search: 'team', // per-hit filter, routes/search.ts
  archive: 'team', // per-row filter, routes/search.ts
  push: 'team', // subscriptions are per person, push-scope.ts
  browsers: 'team', // per-profile app-owner check inside (browser-access.ts)
  // Publishing an artifact is anyone's; the install's public base and tunnel
  // are install configuration.
  publish: (m, rest) =>
    !isRead(m) && (rest[0] === 'base' || rest[0] === 'tunnel') ? 'admin' : 'team',
  // Link-frame probing is harmless; asking browsers to open a URL is checked
  // against the named chat in the route rule below.
  open: 'team',
};

function policyFor(path: string, method: string): Policy | null {
  const parts = path.split('/').filter(Boolean);
  if (parts[0] !== 'api') return 'team';
  const ns = parts[1];
  if (!ns) return 'team';
  const rule = API_POLICY[ns];
  if (!rule) return null;
  return typeof rule === 'function' ? rule(method, parts.slice(2)) : rule;
}

const refusedOnce = new Set<string>();

/** Reorders write a SHARED position on every listed row: each must be the
 *  caller's to change (review R1, V18), checked before anything is written. */
async function reorderRefused(
  db: Database.Database,
  p: Principal,
  path: string,
  req: { json: () => Promise<unknown> },
): Promise<boolean> {
  const kind =
    path === '/api/tabs/reorder' ? 'tab' : path === '/api/workspaces/reorder' ? 'workspace' : null;
  if (!kind) return false;
  const body = (await req.json().catch(() => null)) as { ids?: unknown } | null;
  const ids = Array.isArray(body?.ids)
    ? body.ids.filter((x): x is string => typeof x === 'string')
    : [];
  return ids.some((id) =>
    kind === 'tab' ? !canActOnTab(db, p, id) : !canActOnWorkspace(db, p, id),
  );
}

/** A chat's EFFECTIVE privacy: its own flag or its workspace's. */
function effectivelyPrivate(db: Database.Database, tabId: string): boolean {
  return !!db
    .prepare(
      `SELECT 1 FROM tabs t LEFT JOIN workspaces w ON w.id = t.workspace_id
        WHERE t.id = ? AND (t.visibility = 'private' OR w.visibility = 'private')`,
    )
    .get(tabId);
}
function tabOwner(db: Database.Database, tabId: string): string | null {
  return (
    (
      db.prepare('SELECT owner_id FROM tabs WHERE id = ?').get(tabId) as
        | { owner_id: string | null }
        | undefined
    )?.owner_id ?? null
  );
}

/**
 * Writes whose OTHER subject is in the body (review R1, V6/V7/V8). The URL
 * guard authorizes the source; these authorize the destination too, before
 * anything is written. Returns why, or null.
 */
async function bodyRefusal(
  db: Database.Database,
  p: Principal,
  method: string,
  path: string,
  req: { json: () => Promise<unknown> },
): Promise<string | null> {
  const parts = path.split('/').filter(Boolean); // api, area, id, action
  const body = async () =>
    ((await req.json().catch(() => null)) as Record<string, unknown> | null) ?? {};
  const str = (v: unknown) => (typeof v === 'string' && v ? v : null);
  // Into a chat: it must be yours to change, owned by the same person as the
  // chat it came from, and moving must not make private text team-visible.
  const intoTab = (src: string, dest: string): string | null => {
    if (!canActOnTab(db, p, dest)) return 'the destination chat is not yours';
    if (tabOwner(db, src) !== tabOwner(db, dest))
      return 'the destination chat belongs to someone else';
    if (effectivelyPrivate(db, src) && !effectivelyPrivate(db, dest))
      return 'that would make a private chat team-visible — make the destination private first';
    return null;
  };
  if (method === 'POST' && path === '/api/tabs') {
    const b = await body();
    const parentPane = str(b.spawned_by_pane);
    const parent =
      str(b.spawned_by) ?? (parentPane ? (accessParentTab(db, parentPane) ?? null) : null);
    if (parent && !canActOnTab(db, p, parent)) return 'that parent chat is not yours';
    const ws = str(b.workspace_id);
    return ws && !canSeeWorkspace(db, p, ws) ? 'no such workspace' : null;
  }
  if (method === 'PATCH' && parts[1] === 'tabs' && parts[2] && parts.length === 3) {
    const parent = str((await body()).spawned_by);
    return parent ? intoTab(parts[2], parent) : null;
  }
  if (method === 'POST' && parts[1] === 'tabs' && parts[3] === 'move' && parts[2]) {
    const ws = str((await body()).workspace_id);
    return ws && !canSeeWorkspace(db, p, ws) ? 'no such workspace' : null;
  }
  if (method === 'POST' && parts[1] === 'tabs' && parts[3] === 'merge' && parts[2]) {
    const dest = str((await body()).into_tab_id);
    return dest ? intoTab(parts[2], dest) : null;
  }
  if (method === 'POST' && parts[1] === 'panes' && parts[3] === 'move' && parts[2]) {
    const b = await body();
    const src = accessParentTab(db, parts[2]);
    const dest = str(b.to_tab_id);
    if (dest && src) return intoTab(src, dest);
    const ws = str(b.to_workspace_id);
    return ws && !canSeeWorkspace(db, p, ws) ? 'no such workspace' : null;
  }
  if (method === 'DELETE' && parts[1] === 'workspaces' && parts[2] && parts.length === 3) {
    // Deleting a workspace deletes every chat in it: each must be yours.
    const ids = db
      .prepare(
        'SELECT t.id FROM tabs t JOIN workspaces w ON w.id = t.workspace_id WHERE w.id = ? OR w.slug = ?',
      )
      .all(parts[2], parts[2]) as { id: string }[];
    return ids.some((r) => !canActOnTab(db, p, r.id))
      ? 'this workspace holds chats owned by someone else — they must move or delete them first'
      : null;
  }
  return null;
}

function accessParentTab(db: Database.Database, paneId: string): string | null {
  return (
    (
      db.prepare('SELECT tab_id FROM panes WHERE id = ?').get(paneId) as
        | { tab_id: string }
        | undefined
    )?.tab_id ?? null
  );
}

/** `POST /api/open/external` pops a toast in the browsers watching the named
 *  chat: in team mode it must name one, and it must be the caller's. */
async function openRefused(
  db: Database.Database,
  p: Principal,
  path: string,
  req: { json: () => Promise<unknown> },
): Promise<boolean> {
  if (path !== '/api/open/external') return false;
  const body = (await req.json().catch(() => null)) as {
    tab_id?: unknown;
    pane_id?: unknown;
  } | null;
  const tab = typeof body?.tab_id === 'string' ? body.tab_id : null;
  const pane = typeof body?.pane_id === 'string' ? body.pane_id : null;
  if (!tab && !pane) return !isAdmin(p);
  return (!!tab && !canActOnTab(db, p, tab)) || (!!pane && !canActOnPane(db, p, pane));
}

export function teamGuard(deps: { db: Database.Database }): MiddlewareHandler {
  return async (c, next) => {
    // ── THE GUARD IS TEAM SCOPING, AND ONLY TEAM SCOPING ────────────────
    //
    // The comment here used to read "auth off: every caller is `system`, so
    // this is a no-op by construction". That was FALSE, and expensively: the
    // CLI sends a pane key on every call, a pane key resolves to
    // `kind: 'pane'` in any mode, and the guard's default-deny then refused
    // every namespace with no entry in API_POLICY — which on a personal
    // install meant that `muxpad msgvault <anything>` answered "this route
    // has no team policy yet", from the owner's own machine, to the owner.
    //
    // Reported by two reviewers, and MISSED ONCE when checking: running the
    // verb from a pane used the INSTALLED `muxpad` on PATH, which does not
    // send the header the merged CLI sends, so it reached the real route and
    // looked fine. The merged binary reproduces it immediately.
    //
    // So: in single-user mode there is no team to scope to, every caller is
    // the owner, and what protects the install is api-auth. Nothing below
    // this line has anything to say.
    if (teamAuthConfig().mode === 'off') return next();
    const p = principalOf(c);
    if (!p || p.kind === 'system') return next();
    const path = new URL(c.req.url).pathname;
    const method = c.req.method;
    const policy = policyFor(path, method);
    if (policy === null) {
      const ns = path.split('/')[2] ?? '';
      if (!refusedOnce.has(ns)) {
        refusedOnce.add(ns);
        console.warn(`[team] /api/${ns} has no team policy (guard.ts API_POLICY): refused`);
      }
      return c.json(
        { error: { code: 'forbidden', message: 'this route has no team policy yet' } },
        403,
      );
    }
    if (policy === 'admin' && !isAdmin(p)) {
      return c.json({ error: { code: 'forbidden', message: 'admins only' } }, 403);
    }
    if ((method === 'POST' || method === 'PATCH' || method === 'DELETE') && !isAdmin(p)) {
      const why = await bodyRefusal(deps.db, p, method, path, c.req);
      if (why) return c.json({ error: { code: 'forbidden', message: why } }, 403);
    }
    if (method === 'POST' && !isAdmin(p)) {
      if (
        (await reorderRefused(deps.db, p, path, c.req)) ||
        (await openRefused(deps.db, p, path, c.req))
      ) {
        return c.json(
          { error: { code: 'forbidden', message: 'only the owner (or an admin) can change this' } },
          403,
        );
      }
    }
    const t = targetOf(path);
    if (!t) return next();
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
