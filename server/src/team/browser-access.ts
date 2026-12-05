import type Database from 'better-sqlite3';
import { BrowserOwner } from '../browser/BrowserOwner.js';
import { browserAppSlug } from '../browser/BrowserProfile.js';
import { canActOnApp, canActOnTab, canSeeTab } from './access.js';
import { type Principal, isAdmin, teamAuthConfig } from './identity.js';

/**
 * WHO MAY LOOK AT, AND WHO MAY DRIVE, A HEADLESS BROWSER (review R1, V11).
 *
 * A browser profile belongs to the chat that registered it (BrowserOwner) and
 * to its app row's owner. Its screenshots, history, viewer and DevTools proxy
 * used to be reachable by profile name alone, so a teammate could watch a
 * private chat's browser or take the wheel from its owner.
 *
 *   see — the owning chat is visible to you (no owning chat: team-visible)
 *   act — you may act on the owning chat AND on the app row
 *
 * The install key, admins and solo mode keep upstream behaviour.
 */
export type BrowserVerdict = 'ok' | 'hidden' | 'forbidden';

export function browserAccess(
  db: Database.Database,
  p: Principal | null,
  profile: string,
  write: boolean,
): BrowserVerdict {
  if (teamAuthConfig().mode === 'off') return 'ok';
  if (!p) return 'hidden';
  if (p.kind === 'system' || isAdmin(p)) return 'ok';
  const tab = new BrowserOwner(db).get(profile);
  // A binding whose chat is GONE is revoked, not "no owner" (review R2): the
  // deleted chat may have been private, and its browser still holds its state.
  if (tab && !db.prepare('SELECT 1 FROM tabs WHERE id = ?').get(tab)) return 'hidden';
  if (tab && !canSeeTab(db, p, tab)) return 'hidden';
  if (!write) return 'ok';
  let slug: string;
  try {
    slug = browserAppSlug(profile);
  } catch {
    return 'hidden';
  }
  if (!canActOnApp(db, p, slug)) return 'forbidden';
  if (tab && !canActOnTab(db, p, tab)) return 'forbidden';
  return 'ok';
}
