import type Database from 'better-sqlite3';
import { currentPrincipal } from './actor.js';
import { principalUser, teamAuthConfig } from './identity.js';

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

export function forgetPushOwner(db: Database.Database, endpoint: string): void {
  if (hasTable(db)) db.prepare('DELETE FROM push_owners WHERE endpoint = ?').run(endpoint);
}

export function pushRecipients(
  db: Database.Database,
  payload: { pane_id?: string | undefined; tab_id?: string | undefined; tag?: string | undefined },
): (endpoint: string) => boolean {
  if (teamAuthConfig().mode !== 'proxy' || !hasTable(db)) return () => true;
  const owners = new Map(
    (
      db.prepare('SELECT endpoint, user_id FROM push_owners').all() as {
        endpoint: string;
        user_id: string | null;
      }[]
    ).map((r) => [r.endpoint, r.user_id]),
  );
  const userOf = (endpoint: string) => owners.get(endpoint) ?? null;
  const roleOf = db.prepare('SELECT role FROM users WHERE id = ?');
  const isAdminId = (id: string | null) =>
    !!id && (roleOf.get(id) as { role: string } | undefined)?.role === 'admin';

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
  if (tab.owner_id) return (e) => userOf(e) === tab.owner_id;
  const isPrivate = tab.visibility === 'private' || tab.wvis === 'private';
  return (e) => {
    const u = userOf(e);
    return !!u && (!isPrivate || isAdminId(u));
  };
}
