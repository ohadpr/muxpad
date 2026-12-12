import type Database from 'better-sqlite3';
import { UserStore, isDisabled } from './UserStore.js';
import { canActOnPane, canSeePane } from './access.js';
import { type Principal, currentPaneUser, principalUser, teamAuthConfig } from './identity.js';

/**
 * ACCESS IS DECIDED AGAIN, NOT ONCE (review R1, I3/V3).
 *
 * A chat or terminal socket used to capture "may see" and "may type" at
 * upgrade time. Making a chat private, moving it, or demoting a person did not
 * touch sockets that were already open: a former viewer kept receiving output
 * and a former owner kept typing.
 *
 * Now every live socket is registered here with its principal. Input is
 * checked against CURRENT access on every frame (`mayAct`), and whenever
 * something that decides access changes (tab/workspace/pane events, a role
 * change), `recheckLiveSockets` closes the ones that may no longer see.
 */
interface Live {
  db: Database.Database;
  principal: Principal | null;
  paneId: string;
  close: () => void;
  /** A socket that is not a pane's (the browser viewer) brings its own test. */
  check?: () => boolean;
}

const live = new Set<Live>();

/** The principal as of NOW: a person's current row (role, existence), an
 *  agent's pane's current owner. Null when the person is gone. */
export function freshPrincipal(db: Database.Database, p: Principal | null): Principal | null {
  if (!p || p.kind === 'system') return p;
  if (p.kind === 'user') {
    const user = new UserStore(db).get(p.user.id);
    // Review R2 (D3): a disabled person keeps nothing they had open.
    return user && !isDisabled(user) ? { kind: 'user', user } : null;
  }
  if (teamAuthConfig().mode !== 'off') {
    const exists = db.prepare('SELECT 1 FROM panes WHERE id = ?').get(p.paneId);
    if (!exists) return null;
  }
  const owner = currentPaneUser(db, p.paneId);
  if (isDisabled(owner)) return null;
  return { kind: 'pane', paneId: p.paneId, user: owner };
}

export function maySee(db: Database.Database, p: Principal | null, paneId: string): boolean {
  const now = freshPrincipal(db, p);
  return !!now && canSeePane(db, now, paneId);
}

/** Event subscribers need a new baseline when their identity or role changes. */
export function sameEventViewer(db: Database.Database, principal: Principal): boolean {
  const current = freshPrincipal(db, principal);
  if (!current) return false;
  const before = principalUser(principal);
  const after = principalUser(current);
  return before?.id === after?.id && before?.role === after?.role;
}

export function mayAct(db: Database.Database, p: Principal | null, paneId: string): boolean {
  const now = freshPrincipal(db, p);
  return !!now && canActOnPane(db, now, paneId);
}

/** Track a socket; returns the unregister function. */
export function trackLiveSocket(entry: Live): () => void {
  live.add(entry);
  return () => {
    live.delete(entry);
  };
}

/** Close every tracked socket whose principal may no longer see its pane. */
export function recheckLiveSockets(): number {
  let closed = 0;
  for (const e of [...live]) {
    let ok = true;
    try {
      ok = e.check ? e.check() : maySee(e.db, e.principal, e.paneId);
    } catch {
      ok = false;
    }
    if (!ok) {
      live.delete(e);
      closed++;
      try {
        e.close();
      } catch {
        /* already closing */
      }
    }
  }
  return closed;
}

export function liveSocketCount(): number {
  return live.size;
}
