import type { MuxpadEvent, Tab } from '@muxpad/shared';
import type Database from 'better-sqlite3';
import { type PtydCache, decoratePane, decorateTab, decorateWorkspace } from '../ptyd-cache.js';
import {
  canActOnPane,
  canActOnTab,
  canSeePane,
  canSeeTab,
  canSeeWorkspace,
  visibleTabIds,
  visibleWorkspaceIds,
} from './access.js';
import { runAs } from './actor.js';
import { type Principal, isAdmin } from './identity.js';
import { freshPrincipal } from './live-access.js';
import { sessionAccessFilter } from './session-access.js';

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

/** Kept for tests that used to reset the "anything private?" cache. The
 *  cache is gone (review R1, V14): it let a row that turned private within
 *  its 500ms window reach everyone unfiltered. */
export function resetEventFilterCache(): void {}

/**
 * What ONE subscriber has been shown (review R1, V14). Seeded with every row
 * visible to it when it subscribed, then kept current as events pass. Lets the
 * filter turn "this row is now hidden from you" into a removal ONLY for a
 * subscriber who had the row — a never-authorized one learns no id at all —
 * and lets a real deletion (whose access row is already gone) reach exactly
 * those who saw it.
 */
export interface SubscriberView {
  tabs: Set<string>;
  workspaces: Set<string>;
}

export function subscriberView(db: Database.Database, p: Principal | null): SubscriberView {
  const tabOk = visibleTabIds(db, p);
  const wsOk = visibleWorkspaceIds(db, p);
  const tabs = new Set(
    (db.prepare('SELECT id FROM tabs').all() as { id: string }[]).map((r) => r.id).filter(tabOk),
  );
  const workspaces = new Set(
    (db.prepare('SELECT id FROM workspaces').all() as { id: string }[])
      .map((r) => r.id)
      .filter(wsOk),
  );
  return { tabs, workspaces };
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

/** Review R2 (W5): a private schedule targets one of this tab's panes. */
function hasPrivateCron(db: Database.Database, tabId: string): boolean {
  try {
    return !!db
      .prepare(
        `SELECT 1 FROM crons c JOIN panes p ON p.id = c.target_pane
          WHERE p.tab_id = ? AND c.visibility = 'private' LIMIT 1`,
      )
      .get(tabId);
  } catch {
    return false;
  }
}

/** The tab row without the emitter's view of its schedules. */
function withoutCrons(tab: Tab): Tab {
  const {
    crons: _c,
    next_cron: _n,
    ...rest
  } = tab as Tab & { crons?: unknown; next_cron?: unknown };
  return rest as Tab;
}

function perViewer(
  db: Database.Database,
  p: Principal,
  e: MuxpadEvent,
  cache: PtydCache | undefined,
): MuxpadEvent {
  // Review R2 (W5): a tab row is decorated once, as whoever emitted it — with
  // THEIR schedules on its badge. Where a private schedule is involved,
  // re-decorate as this subscriber from the database (stripping the
  // emitter's fields first: decorateTab spreads its input and only ADDS cron
  // fields), or with no cache to decorate with, drop the badge.
  if ((e.type === 'tab.updated' || e.type === 'tab.added') && hasPrivateCron(db, e.tab.id)) {
    if (!cache) return { ...e, tab: withoutCrons(e.tab) };
    try {
      return { ...e, tab: runAs(p, () => decorateTab(cache, db, withoutCrons(e.tab))) };
    } catch {
      return { ...e, tab: withoutCrons(e.tab) };
    }
  }
  if (!cache) return e;
  try {
    if (e.type === 'workspace.updated' && hasPrivateTab(db, e.workspace.id))
      return { ...e, workspace: runAs(p, () => decorateWorkspace(cache, db, e.workspace)) };
    // Review R1 (V15): a row's status and agent count include its sub-chats,
    // so where one of them is private, count again as this subscriber.
    if (e.type === 'tab.updated' && hasPrivateChild(db, e.tab.id))
      return { ...e, tab: runAs(p, () => decorateTab(cache, db, withoutCrons(e.tab))) };
    if (e.type === 'pane.updated' && hasPrivateChild(db, e.tab_id))
      return { ...e, pane: runAs(p, () => decoratePane(cache, e.pane, db)) };
  } catch {
    return e;
  }
  return e;
}

function hasPrivateChild(db: Database.Database, tabId: string): boolean {
  return !!db
    .prepare(
      `SELECT 1 FROM tabs t LEFT JOIN workspaces w ON w.id = t.workspace_id
        WHERE t.spawned_by = ? AND (t.visibility = 'private' OR w.visibility = 'private') LIMIT 1`,
    )
    .get(tabId);
}

export function filterEventFor(
  db: Database.Database,
  p: Principal | null,
  e: MuxpadEvent,
  cache?: PtydCache,
  view?: SubscriberView,
): MuxpadEvent | null {
  // Who this subscriber is NOW — a demoted admin or a deleted person stops
  // hearing what they no longer may (review R1, I3).
  const now = freshPrincipal(db, p);
  if (!now) return null;
  const out = filterVisibility(db, now, e, view);
  return out ? perViewer(db, now, out, cache) : null;
}

function filterVisibility(
  db: Database.Database,
  p: Principal,
  e: MuxpadEvent,
  view: SubscriberView | undefined,
): MuxpadEvent | null {
  if (p.kind === 'system' || isAdmin(p)) return e;
  const tabExists = (id: string) => !!db.prepare('SELECT 1 FROM tabs WHERE id = ?').get(id);
  /** Visible now; for a tab that no longer exists, "did they have it". */
  const tabOk = (id: string) =>
    tabExists(id) ? canSeeTab(db, p, id) : view ? view.tabs.has(id) : true;
  const saw = (set: Set<string> | undefined, id: string) => (set ? set.has(id) : true);
  switch (e.type) {
    case 'tab.added':
      if (!canSeeTab(db, p, e.tab.id)) return null;
      view?.tabs.add(e.tab.id);
      return e;
    case 'tab.updated': {
      if (canSeeTab(db, p, e.tab.id)) {
        view?.tabs.add(e.tab.id);
        return e;
      }
      if (!saw(view?.tabs, e.tab.id)) return null;
      view?.tabs.delete(e.tab.id);
      const ws =
        e.workspace_id ??
        (
          db.prepare('SELECT workspace_id FROM tabs WHERE id = ?').get(e.tab.id) as
            | { workspace_id: string }
            | undefined
        )?.workspace_id;
      return ws ? { type: 'tab.removed', workspace_id: ws, tab_id: e.tab.id } : null;
    }
    case 'tab.removed': {
      if (tabExists(e.tab_id) ? !canSeeTab(db, p, e.tab_id) : !saw(view?.tabs, e.tab_id))
        return null;
      view?.tabs.delete(e.tab_id);
      return e;
    }
    case 'pane.added':
    case 'pane.updated':
    case 'pane.removed':
    case 'cards.updated':
      return tabOk(e.tab_id) ? e : null;
    case 'agent_session.updated':
    case 'agent_turn':
      // Review R2 (W4): a pane that no longer exists is NOT "visible" by
      // default — a parked turn end can fire after its private chat was
      // deleted. Decide from the access it had at deletion (tombstone);
      // with no record at all, nobody but the install and admins hear it.
      if (!db.prepare('SELECT 1 FROM panes WHERE id = ?').get(e.pane_id))
        return sessionAccessFilter(db, p)(e.pane_id) ? e : null;
      return canSeePane(db, p, e.pane_id) ? e : null;
    case 'workspace.added':
      if (!canSeeWorkspace(db, p, e.workspace.id)) return null;
      view?.workspaces.add(e.workspace.id);
      return e;
    case 'workspace.updated':
      if (canSeeWorkspace(db, p, e.workspace.id)) {
        view?.workspaces.add(e.workspace.id);
        return e;
      }
      if (!saw(view?.workspaces, e.workspace.id)) return null;
      view?.workspaces.delete(e.workspace.id);
      return { type: 'workspace.removed', workspace_id: e.workspace.id };
    case 'workspace.removed':
      if (!saw(view?.workspaces, e.workspace_id)) return null;
      view?.workspaces.delete(e.workspace_id);
      return e;
    case 'tabs.reordered':
      return canSeeWorkspace(db, p, e.workspace_id) ? e : null;
    case 'external_url.open':
      // A toast that opens a link: for whoever may ACT on the chat, not for
      // everyone watching it. When only pane_id is carried (no tab_id), check
      // pane act-permission rather than broadcasting to everyone.
      return e.tab_id
        ? canActOnTab(db, p, e.tab_id)
          ? e
          : null
        : e.pane_id
          ? canActOnPane(db, p, e.pane_id)
            ? e
            : null
          : isAdmin(p)
            ? e
            : null;
    default:
      return e;
  }
}
