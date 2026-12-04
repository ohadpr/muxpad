import type Database from 'better-sqlite3';
import { canSeePane } from './access.js';
import { type Principal, isAdmin, principalUser, teamAuthConfig } from './identity.js';

/**
 * MAY THIS CALLER READ A CONVERSATION'S ARCHIVED TEXT (review R1, V4)?
 *
 * Search hits and archive rows outlive their chat: the transcript archive and
 * session history keep a pane id after the chat is deleted, and with the pane
 * gone the old filter could no longer tell a private chat from a team one — so
 * it let the row through. Now:
 *
 *   · the pane exists       → the live rule (canSeePane)
 *   · the pane was deleted  → the access it had at deletion, recorded by a
 *                             trigger in pane_access_tombstones (team v7)
 *   · no pane, no record    → no provenance: hidden from members
 *
 * The install, admins and solo mode see everything, as upstream.
 */
export function sessionAccessFilter(
  db: Database.Database,
  p: Principal | null,
): (paneId: string | null | undefined) => boolean {
  if (teamAuthConfig().mode === 'off') return () => true;
  if (!p) return () => false;
  if (p.kind === 'system' || isAdmin(p)) return () => true;
  const me = principalUser(p)?.id ?? null;
  const exists = db.prepare('SELECT 1 FROM panes WHERE id = ?');
  const tomb = db.prepare('SELECT owner_id, private FROM pane_access_tombstones WHERE pane_id = ?');
  const memo = new Map<string, boolean>();
  return (paneId) => {
    if (!paneId) return false;
    const hit = memo.get(paneId);
    if (hit !== undefined) return hit;
    let ok: boolean;
    if (exists.get(paneId)) ok = canSeePane(db, p, paneId);
    else {
      const t = tomb.get(paneId) as { owner_id: string | null; private: number } | undefined;
      ok = !!t && (!t.private || (!!me && t.owner_id === me));
    }
    memo.set(paneId, ok);
    return ok;
  };
}
