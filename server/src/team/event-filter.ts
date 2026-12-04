import type { MuxpadEvent } from '@muxpad/shared';
import type Database from 'better-sqlite3';
import { type PtydCache, decorateWorkspace } from '../ptyd-cache.js';
import { canSeePane, canSeeTab, canSeeWorkspace } from './access.js';
import { runAs } from './actor.js';
import { type Principal, isAdmin } from './identity.js';

/**
 * WHAT ONE SOCKET MAY HEAR (milestone 4).
 *
 * The event bus fans every structural change out to every connected browser
 * (/ws/events) and SSE subscriber (/api/events). With private rows, that
 * fan-out is exactly where they would leak — so each subscriber's listener
 * passes events through here first. A row that just turned private arrives
 * at everyone else as a REMOVAL, so their sidebar drops it instead of keeping
 * a stale copy.
 */

let cachedAt = 0;
let cachedAny = false;
/** "Is anything private at all?" — re-asked at most every 500ms per process. */
function anyPrivate(db: Database.Database): boolean {
  const now = Date.now();
  if (now - cachedAt > 500) {
    cachedAny = !!db
      .prepare(
        `SELECT 1 FROM tabs WHERE visibility = 'private'
         UNION ALL SELECT 1 FROM workspaces WHERE visibility = 'private' LIMIT 1`,
      )
      .get();
    cachedAt = now;
  }
  return cachedAny;
}

/** Test seam: forget the cached answer. */
export function resetEventFilterCache(): void {
  cachedAt = 0;
}

/**
 * A workspace's rollups (unread, attention, status, agents) are per VIEWER
 * (ptyd-cache.ts `decorateWorkspace`), but a `workspace.updated` is decorated
 * once, in whatever context emitted it. Where the workspace holds a private
 * chat, re-decorate it as this subscriber, so nobody gets a dot for a chat
 * they cannot see — and the owner does not lose one because a teammate's
 * action emitted the event.
 */
function hasPrivateTab(db: Database.Database, workspaceId: string): boolean {
  return !!db
    .prepare(
      `SELECT 1 FROM tabs t JOIN workspaces w ON w.id = t.workspace_id
        WHERE t.workspace_id = ? AND (t.visibility = 'private' OR w.visibility = 'private') LIMIT 1`,
    )
    .get(workspaceId);
}

function perViewer(
  db: Database.Database,
  p: Principal,
  e: MuxpadEvent,
  cache: PtydCache | undefined,
): MuxpadEvent {
  if (!cache || e.type !== 'workspace.updated' || !hasPrivateTab(db, e.workspace.id)) return e;
  try {
    return { ...e, workspace: runAs(p, () => decorateWorkspace(cache, db, e.workspace)) };
  } catch {
    return e;
  }
}

export function filterEventFor(
  db: Database.Database,
  p: Principal | null,
  e: MuxpadEvent,
  cache?: PtydCache,
): MuxpadEvent | null {
  if (!p) return null;
  const out = filterVisibility(db, p, e);
  return out ? perViewer(db, p, out, cache) : null;
}

function filterVisibility(db: Database.Database, p: Principal, e: MuxpadEvent): MuxpadEvent | null {
  if (p.kind === 'system' || isAdmin(p)) return e;
  if (!anyPrivate(db)) return e;
  switch (e.type) {
    case 'tab.added':
      return canSeeTab(db, p, e.tab.id) ? e : null;
    case 'tab.updated':
      if (canSeeTab(db, p, e.tab.id)) return e;
      return e.workspace_id
        ? { type: 'tab.removed', workspace_id: e.workspace_id, tab_id: e.tab.id }
        : null;
    case 'pane.added':
    case 'pane.updated':
    case 'pane.removed':
    case 'cards.updated':
      return canSeeTab(db, p, e.tab_id) ? e : null;
    case 'agent_session.updated':
    case 'agent_turn':
      return canSeePane(db, p, e.pane_id) ? e : null;
    case 'workspace.added':
      return canSeeWorkspace(db, p, e.workspace.id) ? e : null;
    case 'workspace.updated':
      return canSeeWorkspace(db, p, e.workspace.id)
        ? e
        : { type: 'workspace.removed', workspace_id: e.workspace.id };
    case 'tabs.reordered':
      return canSeeWorkspace(db, p, e.workspace_id) ? e : null;
    case 'external_url.open':
      return !e.tab_id || canSeeTab(db, p, e.tab_id) ? e : null;
    default:
      return e;
  }
}
