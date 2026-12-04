import type Database from 'better-sqlite3';
import { UserStore } from './UserStore.js';
import { recordAudit } from './audit.js';
import { recheckLiveSockets } from './live-access.js';

/**
 * Review R2 (D3): TAKING SOMEONE'S ACCESS AWAY.
 *
 * Removing a person from the Google group stops new sign-ins, but nothing
 * they already set going: their agents kept authenticating with pane keys,
 * their schedules fired, their apps were repaired and restarted, and an
 * admin could still release an agent waiting on one of their approvals.
 *
 * Disabling is a state on the person (`users.disabled_at`), never a delete —
 * a delete would null `owner_id` on everything they owned, which in team
 * mode makes those rows an admin's and, before R2, everyone's. While
 * disabled:
 *   - their sign-in resolves to nobody (identity.ts), however they arrive;
 *   - their panes' keys resolve to nobody, so their agents can call nothing;
 *   - open sockets re-decide and close (live-access.ts freshPrincipal);
 *   - their schedules do not fire or deliver (cron-access.ts);
 *   - their apps are switched off here (the reconciler tears them down);
 *   - their pending approvals are DENIED here, so a waiting agent stops.
 * Their rows keep their owner and visibility. Re-enabling is the explicit
 * admin act that gives it all back (apps stay off until started).
 */
export function setPersonDisabled(
  db: Database.Database,
  userId: string,
  disabled: boolean,
  byUserId: string | null,
): void {
  const now = Date.now();
  db.transaction(() => {
    new UserStore(db).setDisabled(userId, disabled ? now : null);
    if (disabled) {
      const approvals = db
        .prepare(
          `UPDATE approvals SET state = 'denied', decided_at = ?, decided_by = ?, note = 'owner disabled'
            WHERE state = 'pending' AND owner_id = ?`,
        )
        .run(now, byUserId, userId).changes;
      const apps = db
        .prepare('UPDATE apps SET enabled = 0 WHERE owner_id = ? AND enabled = 1')
        .run(userId).changes;
      recordAudit(db, {
        verb: 'user.disable',
        target: userId,
        detail: { approvals_denied: approvals, apps_stopped: apps },
      });
    } else {
      recordAudit(db, { verb: 'user.enable', target: userId });
    }
  })();
  recheckLiveSockets();
}

/** Is the owner of this pane's chat disabled? (Admission of new turns.) */
export function paneOwnerDisabled(db: Database.Database, paneId: string): boolean {
  return !!db
    .prepare(
      `SELECT 1 FROM panes p JOIN tabs t ON t.id = p.tab_id JOIN users u ON u.id = t.owner_id
        WHERE p.id = ? AND u.disabled_at IS NOT NULL`,
    )
    .get(paneId);
}
