import type Database from 'better-sqlite3';
import { UserStore, isDisabled } from './UserStore.js';
import { canActOnPane, canActOnTab, canSeeWorkspace } from './access.js';
import { type Principal, teamAuthConfig } from './identity.js';

/**
 * A SCHEDULE ACTS WITH ITS OWNER'S RIGHTS, at every step (review R1, V9).
 *
 * Creating or editing a cron checks the caller may drive what it names; the
 * fire and the result delivery check it again AS THE PERSISTED OWNER, because
 * the chat may have moved, changed hands or turned private since. Without an
 * owner (solo mode, rows from before the fork) a cron is the install's.
 */
export function cronOwner(db: Database.Database, ownerId: string | null | undefined): Principal {
  const user = ownerId ? new UserStore(db).get(ownerId) : null;
  return user ? { kind: 'user', user } : { kind: 'system' };
}

const off = () => teamAuthConfig().mode === 'off';

/** Effective privacy of a chat: its own flag or its workspace's. */
export function tabIsPrivate(db: Database.Database, tabId: string): boolean {
  return !!db
    .prepare(
      `SELECT 1 FROM tabs t LEFT JOIN workspaces w ON w.id = t.workspace_id
        WHERE t.id = ? AND (t.visibility = 'private' OR w.visibility = 'private')`,
    )
    .get(tabId);
}

/** Why `p` may not point a schedule at these targets, or null. */
export function cronTargetRefusal(
  db: Database.Database,
  p: Principal | null,
  t: {
    target_pane?: string | null | undefined;
    workspace_id?: string | null | undefined;
    result_tab?: string | null | undefined;
  },
): string | null {
  if (off()) return null;
  if (t.target_pane && !canActOnPane(db, p, t.target_pane))
    return 'that chat is not yours to schedule';
  if (t.workspace_id && !canSeeWorkspace(db, p, t.workspace_id)) return 'no such workspace';
  if (t.result_tab && !canActOnTab(db, p, t.result_tab))
    return 'that result destination is not yours';
  return null;
}

/** Review R2 (D3): the owner's access was taken away. */
function ownerDisabled(db: Database.Database, ownerId: string): boolean {
  return isDisabled(new UserStore(db).get(ownerId));
}

/**
 * Team mode, no owner: the schedule does not run until an admin adopts it.
 * A disabled owner's schedules do not run either (R2, D3).
 */
export function cronSuspended(
  cron: { owner_id?: string | null | undefined },
  db?: Database.Database,
): boolean {
  if (off()) return false;
  if (!cron.owner_id) return true;
  return !!db && ownerDisabled(db, cron.owner_id);
}

/** At fire time: may this cron's owner still drive its chat? */
export function cronMayDrivePane(
  db: Database.Database,
  ownerId: string | null | undefined,
  paneId: string,
  visibility?: string | null,
): boolean {
  if (off()) return true;
  // An UNOWNED schedule (imported from solo, or whose owner was removed) is
  // suspended until an admin assigns it one (review R2, D2): it used to run
  // with the install's authority — into chats that have since been claimed
  // and made private.
  if (!ownerId) return false;
  if (ownerDisabled(db, ownerId)) return false;
  if (!canActOnPane(db, cronOwner(db, ownerId), paneId)) return false;
  // A PRIVATE schedule's prompt does not go into a team-visible chat (F6).
  if (visibility === 'private') {
    const tab = (
      db.prepare('SELECT tab_id FROM panes WHERE id = ?').get(paneId) as
        | { tab_id: string }
        | undefined
    )?.tab_id;
    if (!tab || !tabIsPrivate(db, tab)) return false;
  }
  return true;
}

/**
 * At delivery time: may this owner still write into the destination, and does
 * the result not leave a private schedule for a team-visible chat?
 */
export function cronMayDeliver(
  db: Database.Database,
  cron: { owner_id?: string | null | undefined; visibility?: string | null | undefined },
  tabId: string,
): boolean {
  if (off()) return true;
  if (!cron.owner_id) return false; // suspended until adopted (R2, D2)
  if (ownerDisabled(db, cron.owner_id)) return false; // R2, D3
  if (!canActOnTab(db, cronOwner(db, cron.owner_id), tabId)) return false;
  return cron.visibility !== 'private' || tabIsPrivate(db, tabId);
}
