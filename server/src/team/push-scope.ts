import type Database from 'better-sqlite3';
import { currentPrincipal } from './actor.js';
import { isAdmin, principalUser, teamAuthConfig } from './identity.js';

/**
 * WHO A PUSH NOTIFICATION GOES TO (Upstream merge 1).
 *
 * Upstream sends every notification to every subscribed device — right for one
 * person, a leak for a team: "turn finished in <private chat>: <first line of
 * the reply>" on every teammate's lock screen. So each subscription records the
 * person who made it, and a notification about a chat goes to that chat's
 * OWNER's devices only. A chat with no owner (made before M4) goes to everyone
 * who can see it; a notification about no chat at all (a cron disabled, a
 * test) goes to admins. With team sign-in off, upstream behaviour: everyone.
 */
const hasTable = (db: Database.Database) =>
  !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'push_owners'").get();

export function recordPushOwner(db: Database.Database, endpoint: string): void {
  if (!hasTable(db)) return;
  const user = principalUser(currentPrincipal());
  db.prepare(
    'INSERT INTO push_owners (endpoint, user_id) VALUES (?, ?) ON CONFLICT(endpoint) DO UPDATE SET user_id = excluded.user_id',
  ).run(endpoint, user?.id ?? null);
}

/** Who an endpoint belongs to: a user id, null (made with sign-in off), or
 *  undefined (unknown endpoint). */
export function pushEndpointOwner(
  db: Database.Database,
  endpoint: string,
): string | null | undefined {
  if (!hasTable(db)) return undefined;
  const r = db.prepare('SELECT user_id FROM push_owners WHERE endpoint = ?').get(endpoint) as
    | { user_id: string | null }
    | undefined;
  return r ? r.user_id : undefined;
}

/**
 * May the current caller register or remove this endpoint (review R1, V16)?
 * In team mode an endpoint someone else registered is theirs: another member
 * can neither take it over nor delete it. Admins and solo mode: anything.
 */
export function mayManagePushEndpoint(db: Database.Database, endpoint: string): boolean {
  if (teamAuthConfig().mode === 'off') return true;
  const p = currentPrincipal();
  if (!p || p.kind === 'system' || isAdmin(p)) return true;
  const owner = pushEndpointOwner(db, endpoint);
  const me = principalUser(p)?.id ?? null;
  return owner === undefined || owner === null || owner === me;
}

/** The caller's own endpoints, in team mode (everyone's otherwise). */
export function ownPushEndpoints(db: Database.Database): (endpoint: string) => boolean {
  if (teamAuthConfig().mode === 'off' || !hasTable(db)) return () => true;
  const me = principalUser(currentPrincipal())?.id ?? null;
  return (endpoint) => !!me && pushEndpointOwner(db, endpoint) === me;
}

/** Whose presence holds back a push about this pane: the chat owner's in
 *  team mode; anyone's (undefined) otherwise or for an unowned chat. */
export function pushPresenceUser(db: Database.Database, paneId: string): string | undefined {
  if (teamAuthConfig().mode === 'off') return undefined;
  const r = db
    .prepare('SELECT t.owner_id FROM panes p JOIN tabs t ON t.id = p.tab_id WHERE p.id = ?')
    .get(paneId) as { owner_id: string | null } | undefined;
  return r?.owner_id ?? undefined;
}

export function forgetPushOwner(db: Database.Database, endpoint: string): void {
  if (hasTable(db)) db.prepare('DELETE FROM push_owners WHERE endpoint = ?').run(endpoint);
}

export function pushRecipients(
  db: Database.Database,
  payload: { pane_id?: string | undefined; tab_id?: string | undefined; tag?: string | undefined },
): (endpoint: string) => boolean {
  if (teamAuthConfig().mode === 'off' || !hasTable(db)) return () => true;
  const owners = new Map(
    (
      db.prepare('SELECT endpoint, user_id FROM push_owners').all() as {
        endpoint: string;
        user_id: string | null;
      }[]
    ).map((r) => [r.endpoint, r.user_id]),
  );
  const userOf = (endpoint: string) => owners.get(endpoint) ?? null;
  const userQ = db.prepare('SELECT role, disabled_at FROM users WHERE id = ?');
  const activeUser = (id: string | null) => {
    if (!id) return null;
    const row = userQ.get(id) as { role: string; disabled_at: number | null } | undefined;
    return row && row.disabled_at === null ? row : null;
  };
  const isActiveId = (id: string | null) => activeUser(id) !== null;
  const isAdminId = (id: string | null) => activeUser(id)?.role === 'admin';

  const paneId = payload.pane_id ?? payload.tag;
  const tab = (
    payload.tab_id
      ? db
          .prepare(
            `SELECT t.id, t.owner_id, t.visibility, w.visibility AS wvis FROM tabs t
              LEFT JOIN workspaces w ON w.id = t.workspace_id WHERE t.id = ?`,
          )
          .get(payload.tab_id)
      : paneId
        ? db
            .prepare(
              `SELECT t.id, t.owner_id, t.visibility, w.visibility AS wvis FROM panes p
                JOIN tabs t ON t.id = p.tab_id LEFT JOIN workspaces w ON w.id = t.workspace_id
               WHERE p.id = ?`,
            )
            .get(paneId)
        : undefined
  ) as { id: string; owner_id: string | null; visibility: string; wvis: string | null } | undefined;

  if (!tab) return (e) => isAdminId(userOf(e));
  if (tab.owner_id) return (e) => userOf(e) === tab.owner_id && isActiveId(tab.owner_id);
  const isPrivate = tab.visibility === 'private' || tab.wvis === 'private';
  return (e) => {
    const u = userOf(e);
    return isActiveId(u) && (!isPrivate || isAdminId(u));
  };
}
