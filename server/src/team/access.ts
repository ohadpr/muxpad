import type Database from 'better-sqlite3';
import { setPaneOwnerEnv } from '../pane-key.js';
import { UserStore } from './UserStore.js';
import { currentPrincipal } from './actor.js';
import { type Principal, isAdmin, principalUser, setPaneUserResolver } from './identity.js';
import { artifactsDirFor } from './publish-sources.js';

/**
 * WHO MAY SEE AND WHO MAY ACT (milestone 4).
 *
 * The agreed rule (DECISIONS.md, Visibility): team-visible by default, opt out
 * to private. Everyone can watch every chat/agent read-only; only the owner
 * or an admin can send to, edit, stop or delete it.
 *
 *   see   system, admins, the owner, or anyone when the row is team-visible.
 *         A tab is private when it OR its workspace is private.
 *   act   system, admins, the owner, or anyone when the row has no owner
 *         (rows from before the fork, or created by the install itself).
 *
 * "Private" hides a row from the team UI and API. It is not secrecy from the
 * shared Linux account or from admins — see SETUP.md on the trust model.
 */

interface Owned {
  owner_id: string | null;
  visibility: string;
}

export interface Access {
  /** null when the row does not exist — callers let the route 404. */
  tab(id: string): (Owned & { workspace_id: string; ws_visibility: string }) | null;
  paneTab(paneId: string): string | null;
}

export function accessReader(db: Database.Database): Access {
  const tabQ = db.prepare(
    `SELECT t.owner_id, t.visibility, t.workspace_id, COALESCE(w.visibility, 'team') AS ws_visibility
       FROM tabs t LEFT JOIN workspaces w ON w.id = t.workspace_id
      WHERE t.id = ? OR t.slug = ?`,
  );
  const paneQ = db.prepare('SELECT tab_id FROM panes WHERE id = ?');
  return {
    tab: (id) =>
      (tabQ.get(id, id) as (Owned & { workspace_id: string; ws_visibility: string }) | undefined) ??
      null,
    paneTab: (paneId) => (paneQ.get(paneId) as { tab_id: string } | undefined)?.tab_id ?? null,
  };
}

const uid = (p: Principal | null) => principalUser(p)?.id ?? null;

function seeOwned(p: Principal | null, row: Owned, extraPrivate = false): boolean {
  if (!p) return false;
  if (p.kind === 'system' || isAdmin(p)) return true;
  if (row.visibility !== 'private' && !extraPrivate) return true;
  // A private row with no owner (should not happen) is admin-only.
  return !!row.owner_id && row.owner_id === uid(p);
}

/**
 * Acting on a row. A row with NO owner — imported from a solo install, or
 * left behind when its owner's account was removed (owner FKs null out) —
 * is an ADMIN's to act on in team mode (review R2, D2/D3), not "anyone's":
 * otherwise the first member to touch an imported chat or schedule decides
 * for everyone. An admin assigns it an owner (PUT …/owner). The one
 * exception is an agent acting on its OWN chat (canActOnTab), so a legacy
 * chat's agent keeps working until it is adopted.
 */
function actOwned(p: Principal | null, row: Owned): boolean {
  if (!p) return false;
  if (p.kind === 'system' || isAdmin(p)) return true;
  if (!row.owner_id) return false;
  return row.owner_id === uid(p);
}

export function canSeeTab(db: Database.Database, p: Principal | null, tabId: string): boolean {
  const t = accessReader(db).tab(tabId);
  if (!t) return true;
  if (
    t.ws_visibility === 'private' &&
    p?.kind !== 'system' &&
    !isAdmin(p) &&
    !ownsWorkspace(db, p, t.workspace_id)
  )
    return false;
  return seeOwned(p, t, false);
}

export function canActOnTab(db: Database.Database, p: Principal | null, tabId: string): boolean {
  const t = accessReader(db).tab(tabId);
  if (!t) return true;
  if (p?.kind === 'pane' && !t.owner_id && accessReader(db).paneTab(p.paneId) === tabId)
    return true;
  return canSeeTab(db, p, tabId) && actOwned(p, t);
}

function ownsWorkspace(db: Database.Database, p: Principal | null, wsId: string): boolean {
  const w = db.prepare('SELECT owner_id FROM workspaces WHERE id = ?').get(wsId) as
    | { owner_id: string | null }
    | undefined;
  return !!w?.owner_id && w.owner_id === uid(p);
}

export function paneTabId(db: Database.Database, paneId: string): string | null {
  return accessReader(db).paneTab(paneId);
}

export function canSeePane(db: Database.Database, p: Principal | null, paneId: string): boolean {
  const tab = paneTabId(db, paneId);
  return tab ? canSeeTab(db, p, tab) : true;
}

export function canActOnPane(db: Database.Database, p: Principal | null, paneId: string): boolean {
  const tab = paneTabId(db, paneId);
  return tab ? canActOnTab(db, p, tab) : true;
}

function workspaceRow(db: Database.Database, ref: string): Owned | null {
  return (
    (db
      .prepare('SELECT owner_id, visibility FROM workspaces WHERE id = ? OR slug = ?')
      .get(ref, ref) as Owned | undefined) ?? null
  );
}

export function canSeeWorkspace(db: Database.Database, p: Principal | null, ref: string): boolean {
  const w = workspaceRow(db, ref);
  return w ? seeOwned(p, w) : true;
}

export function canActOnWorkspace(
  db: Database.Database,
  p: Principal | null,
  ref: string,
): boolean {
  const w = workspaceRow(db, ref);
  return w ? seeOwned(p, w) && actOwned(p, w) : true;
}

/**
 * The ONE cron a reference names, by the store's own rule (CronStore.resolve):
 * an exact id, else the OLDEST case-insensitive name match. The guard and the
 * handler must agree on the row, or a case variant is checked against nothing
 * and acts on something (review R1, V10).
 */
export function resolveCronId(db: Database.Database, ref: string): string | null {
  const byId = db.prepare('SELECT id FROM crons WHERE id = ?').get(ref) as
    | { id: string }
    | undefined;
  if (byId) return byId.id;
  return (
    (
      db
        .prepare('SELECT id FROM crons WHERE name = ? COLLATE NOCASE ORDER BY created_at ASC')
        .get(ref) as { id: string } | undefined
    )?.id ?? null
  );
}

function cronRow(db: Database.Database, ref: string): Owned | null {
  const id = resolveCronId(db, ref);
  if (!id) return null;
  return (
    (db.prepare('SELECT owner_id, visibility FROM crons WHERE id = ?').get(id) as
      | Owned
      | undefined) ?? null
  );
}

/** Whether `p` may see a cron row it already holds (lists, rollups). */
export function cronVisibleTo(p: Principal | null): (row: {
  owner_id?: string | null | undefined;
  visibility?: string | null | undefined;
}) => boolean {
  return (row) =>
    seeOwned(p, { owner_id: row.owner_id ?? null, visibility: row.visibility ?? 'team' });
}

/** The cron filter for whoever is asking right now (see viewerTabFilter). */
export function viewerCronFilter(): (row: {
  owner_id?: string | null | undefined;
  visibility?: string | null | undefined;
}) => boolean {
  const p = currentPrincipal();
  if (!p || p.kind === 'system' || isAdmin(p)) return () => true;
  return cronVisibleTo(p);
}

export function canSeeCron(db: Database.Database, p: Principal | null, ref: string): boolean {
  const c = cronRow(db, ref);
  return c ? seeOwned(p, c) : true;
}

export function canActOnCron(db: Database.Database, p: Principal | null, ref: string): boolean {
  const c = cronRow(db, ref);
  return c ? seeOwned(p, c) && actOwned(p, c) : true;
}

export function canActOnApp(db: Database.Database, p: Principal | null, ref: string): boolean {
  const a = db.prepare('SELECT owner_id FROM apps WHERE id = ? OR slug = ?').get(ref, ref) as
    | { owner_id: string | null }
    | undefined;
  return a ? actOwned(p, { owner_id: a.owner_id, visibility: 'team' }) : true;
}

/** Bulk visibility for list filtering: one query, then a Set lookup per row. */
export function visibleTabIds(db: Database.Database, p: Principal | null): (id: string) => boolean {
  if (!p) return () => false;
  if (p.kind === 'system' || isAdmin(p)) return () => true;
  const me = uid(p);
  const hidden = new Set(
    (
      db
        .prepare(
          `SELECT t.id FROM tabs t LEFT JOIN workspaces w ON w.id = t.workspace_id
            WHERE (t.visibility = 'private' AND (t.owner_id IS NULL OR t.owner_id IS NOT ?))
               OR (w.visibility = 'private' AND (w.owner_id IS NULL OR w.owner_id IS NOT ?))`,
        )
        .all(me, me) as { id: string }[]
    ).map((r) => r.id),
  );
  return (id) => !hidden.has(id);
}

/**
 * The tab filter for WHOEVER IS ASKING right now (the request's actor), for
 * code deep in a route that rolls tabs up — workspace unread/attention/status.
 * Outside a request, or for the install/admins, everything counts.
 */
export function viewerTabFilter(db: Database.Database): (id: string) => boolean {
  const p = currentPrincipal();
  if (!p || p.kind === 'system' || isAdmin(p)) return () => true;
  return visibleTabIds(db, p);
}

/** The workspace filter for whoever is asking right now (see viewerTabFilter). */
export function viewerWorkspaceFilter(db: Database.Database): (id: string) => boolean {
  const p = currentPrincipal();
  if (!p || p.kind === 'system' || isAdmin(p)) return () => true;
  return visibleWorkspaceIds(db, p);
}

export function visibleWorkspaceIds(
  db: Database.Database,
  p: Principal | null,
): (id: string) => boolean {
  if (!p) return () => false;
  if (p.kind === 'system' || isAdmin(p)) return () => true;
  const me = uid(p);
  const hidden = new Set(
    (
      db
        .prepare(
          `SELECT id FROM workspaces WHERE visibility = 'private' AND (owner_id IS NULL OR owner_id IS NOT ?)`,
        )
        .all(me) as { id: string }[]
    ).map((r) => r.id),
  );
  return (id) => !hidden.has(id);
}

/** A pane principal acts for the owner of the pane's tab. */
/** M8: name the chat's owner in every pane's spawn env (see pane-key.ts). */
export function installPaneOwnerEnv(db: Database.Database): void {
  setPaneOwnerEnv((paneId) => {
    const row = db
      .prepare('SELECT t.owner_id FROM panes p JOIN tabs t ON t.id = p.tab_id WHERE p.id = ?')
      .get(paneId) as { owner_id: string | null } | undefined;
    const u = row?.owner_id ? new UserStore(db).get(row.owner_id) : null;
    if (!u) return {};
    const name = u.name?.trim() || u.email.split('@')[0] || u.email;
    // Where this owner's agents stage anything they mean to publish (R2).
    return {
      MUXPAD_OWNER_EMAIL: u.email,
      MUXPAD_OWNER_NAME: name,
      MUXPAD_ARTIFACTS_DIR: artifactsDirFor(u.id),
    };
  });
}

export function installPaneOwnerResolver(): void {
  setPaneUserResolver((db, paneId) => {
    const row = db
      .prepare('SELECT t.owner_id FROM panes p JOIN tabs t ON t.id = p.tab_id WHERE p.id = ?')
      .get(paneId) as { owner_id: string | null } | undefined;
    return row?.owner_id ? new UserStore(db).get(row.owner_id) : null;
  });
}
