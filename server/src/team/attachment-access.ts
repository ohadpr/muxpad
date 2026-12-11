import type Database from 'better-sqlite3';
import { canSeePane } from './access.js';
import { type Principal, isAdmin, teamAuthConfig } from './identity.js';

/**
 * May this caller read an attachment's bytes (review R1, V12)? Resolved at
 * READ time from the row that recorded which chat it was attached to:
 *
 *   'open'      — solo mode, the install, an admin: as upstream (cacheable)
 *   'revocable' — visible now, but a visibility change could take it away;
 *                 served with `no-cache` so browsers re-ask
 *   'hidden'    — the chat is not visible to the caller, or the file has no
 *                 recorded chat at all (provenance unknown: refuse)
 */
export function attachmentAccess(
  db: Database.Database,
  p: Principal | null,
  path: string,
  name: string,
): 'open' | 'revocable' | 'hidden' {
  if (teamAuthConfig().mode === 'off') return 'open';
  if (!p) return 'hidden';
  if (p.kind === 'system' || isAdmin(p)) return 'open';
  const rows = db
    .prepare(
      `SELECT pane_id FROM attachments
        WHERE path = ? OR path LIKE '%/attachments/' || ? ESCAPE '\\'`,
    )
    .all(
      path,
      name.replace(/[\\%_]/g, (ch) => `\\${ch}`),
    ) as { pane_id: string | null }[];
  if (!rows.length) return 'hidden';
  // The same file can be on record for more than one chat (names are
  // content-unique); seeing any of them is enough.
  return rows.some((r) => r.pane_id && paneExists(db, r.pane_id) && canSeePane(db, p, r.pane_id))
    ? 'revocable'
    : 'hidden';
}

function paneExists(db: Database.Database, paneId: string): boolean {
  return !!db.prepare('SELECT 1 FROM panes WHERE id = ?').get(paneId);
}
