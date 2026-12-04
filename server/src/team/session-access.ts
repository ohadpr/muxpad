import type Database from 'better-sqlite3';
import { canActOnPane, canSeePane } from './access.js';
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

/**
 * MAY THIS CALLER BIND `sid` TO `paneId` (review R2, F4)?
 *
 * Reading a conversation is not owning it. A session id already recorded
 * against ANOTHER pane moves only for someone who may act on that pane — or,
 * when that pane is gone, only for the person who owned it. Otherwise a
 * teammate who can merely read a team chat could rebind its session to their
 * own pane and keep reading it through there after the owner makes the
 * original private. Shared by the HTTP register/hook routes and the runner's
 * hello (ws.ts), so the two writers cannot disagree.
 */
export function sessionClaimRefused(
  db: Database.Database,
  p: Principal | null,
  paneId: string,
  sid: string | null | undefined,
): boolean {
  if (teamAuthConfig().mode === 'off') return false;
  if (!sid) return false;
  if (p?.kind === 'system') return false;
  const prev = (
    db.prepare('SELECT pane_id FROM session_history WHERE sid = ?').get(sid) as
      | { pane_id: string | null }
      | undefined
  )?.pane_id;
  if (!prev || prev === paneId) return false;
  if (!p) return true;
  if (db.prepare('SELECT 1 FROM panes WHERE id = ?').get(prev)) return !canActOnPane(db, p, prev);
  if (isAdmin(p) && p.kind === 'user') return false;
  const t = db.prepare('SELECT owner_id FROM pane_access_tombstones WHERE pane_id = ?').get(prev) as
    | { owner_id: string | null }
    | undefined;
  const me = principalUser(p)?.id ?? null;
  return !(t?.owner_id && me && t.owner_id === me);
}
