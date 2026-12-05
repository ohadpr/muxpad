import type Database from 'better-sqlite3';
import { actorUserId, privateByDefault } from './actor.js';

export type Visibility = 'team' | 'private';

export function isVisibility(v: unknown): v is Visibility {
  return v === 'team' || v === 'private';
}

/**
 * Stamp a freshly inserted row with its owner (milestone 4).
 *
 * Called by each store's `create` right after its INSERT. A row created with
 * no person behind it (system, a legacy pane) keeps `owner_id` NULL, which
 * the access rules treat as team-shared: anyone may act on it. A tab spawned
 * by a PRIVATE chat is private too — a sub-agent must not publish its
 * parent's work to the team.
 */
type Table = 'tabs' | 'workspaces' | 'crons' | 'apps';

/** Does this DB have the team columns yet? (A test can build a deliberately
 *  OLD schema with `runMigrations(db, {upTo})`.) Cached per connection. */
const columns = new WeakMap<Database.Database, Map<string, boolean>>();
function hasOwnerColumn(db: Database.Database, table: Table): boolean {
  let m = columns.get(db);
  if (!m) {
    m = new Map();
    columns.set(db, m);
  }
  let v = m.get(table);
  if (v === undefined) {
    v = (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).some(
      (c) => c.name === 'owner_id',
    );
    if (v) m.set(table, v);
  }
  return v;
}

/** The owner fields of one row, for a `create` that returns a built object. */
export function readOwnerFields(
  db: Database.Database,
  table: Table,
  id: string,
): { owner_id: string | null; visibility: Visibility } {
  if (!hasOwnerColumn(db, table)) return { owner_id: null, visibility: 'team' };
  const cols = table === 'apps' ? "owner_id, 'team' AS visibility" : 'owner_id, visibility';
  const r = db.prepare(`SELECT ${cols} FROM ${table} WHERE id = ?`).get(id) as
    | { owner_id: string | null; visibility: string }
    | undefined;
  return ownerFields(r ?? {});
}

export function stampNewRow(
  db: Database.Database,
  table: Table,
  id: string,
  opts: { parentTabId?: string | null | undefined } = {},
): void {
  if (!hasOwnerColumn(db, table)) return;
  const owner = actorUserId();
  if (owner) db.prepare(`UPDATE ${table} SET owner_id = ? WHERE id = ?`).run(owner, id);
  if (table === 'tabs' && privateByDefault()) {
    db.prepare("UPDATE tabs SET visibility = 'private' WHERE id = ?").run(id);
  } else if (table === 'tabs' && opts.parentTabId) {
    const parent = db.prepare('SELECT visibility FROM tabs WHERE id = ?').get(opts.parentTabId) as
      | { visibility: string }
      | undefined;
    if (parent?.visibility === 'private') {
      db.prepare("UPDATE tabs SET visibility = 'private' WHERE id = ?").run(id);
    }
  }
}

/**
 * Give `to` the visibility of `from` — for a tab that is a PEER of another,
 * not a child of it.
 *
 * `stampNewRow` already makes a child of a private tab private, and that is
 * the right rule for a sub-chat. A FORK is deliberately not a sub-chat (it
 * gets its own row in the rail, and a test pins that), so it took the default
 * instead: forking your own private chat on a team server published its whole
 * transcript to everyone. Found independently by two reviewers.
 *
 * Only ever narrows in practice — a fork of a team-visible chat is
 * team-visible — but it is written as "the same as its source", because that
 * is the rule a reader can check.
 */
export function inheritVisibility(
  db: Database.Database,
  fromTabId: string,
  toTabId: string,
): Visibility {
  if (!hasOwnerColumn(db, 'tabs')) return 'team';
  const src = db.prepare('SELECT visibility FROM tabs WHERE id = ?').get(fromTabId) as
    | { visibility: string }
    | undefined;
  if (!src) return 'team';
  const v: Visibility = src.visibility === 'private' ? 'private' : 'team';
  db.prepare('UPDATE tabs SET visibility = ? WHERE id = ?').run(v, toTabId);
  // RETURNED, because the caller is holding the row it created a moment ago
  // and would otherwise answer the HTTP request with the stale value — a
  // response that says `team` about a tab this function just made private.
  return v;
}

/** The two columns as a row mapper publishes them. */
export function ownerFields(r: { owner_id?: string | null; visibility?: string | null }): {
  owner_id: string | null;
  visibility: Visibility;
} {
  return {
    owner_id: r.owner_id ?? null,
    visibility: r.visibility === 'private' ? 'private' : 'team',
  };
}
