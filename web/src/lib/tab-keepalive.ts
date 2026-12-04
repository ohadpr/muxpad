import { createContext, useContext, useEffect, useSyncExternalStore } from 'react';

/**
 * ── WHICH VISITED TABS STAY MOUNTED ─────────────────────────────────────────
 *
 * Every tab you open used to stay mounted, hidden, for the life of the page
 * (`visitedTabSlugs` in WorkspaceLayout only grew and never evicted). For a
 * terminal that is the point: xterm's scrollback and its live pty attachment
 * are expensive to rebuild. For a chat, keeping every visited conversation
 * mounted meant keeping its transcript DOM, its `/ws/chat` socket, and its
 * React tree alive indefinitely — in a long session (and especially in an
 * installed iOS PWA) renderer memory grew monotonically until iOS jetsamed the
 * app.
 *
 * So chats are a GLOBAL (cross-workspace) LRU: the {@link KEEP_ALIVE_CHATS}
 * most recently active chats stay mounted across every WorkspaceShell, and
 * older chats are unmounted. Because eviction is global across workspaces, an
 * inactive WorkspaceShell with no kept or held tabs renders an empty host div
 * (zero sockets, zero transcript DOM) — AppLayout's `visitedWsSlugs` therefore
 * does not need its own LRU cap, which would otherwise risk unmounting held
 * terminals or chats in an inactive workspace.
 *
 * Re-opening an evicted chat is a cold mount, which restores the reader's place
 * from the durable scroll store (`lib/chat-scroll`) — the same path a reload
 * takes. The active tab is always rendered synchronously on commit 1 by
 * WorkspaceShell (preserving the zero-blank-frame mount fix) and moved to the
 * front of the LRU by `KeptTabSlot`.
 *
 * A tab is HELD — kept mounted whatever its age, and not counted against the
 * cap — while unmounting it would lose live work or reader state:
 *
 *  - `terminal` — any non-chat pane (terminal, web face, or url pane). Xterm
 *    scrollback, live pty attachments, and embedded web iframes keep their old
 *    forever-mounted behaviour.
 *  - `draft` — the composer has text or attachment chips. Text and mention
 *    picks survive in localStorage, but `UploadQueue` holds in-flight uploads
 *    and finished/failed attachment chips in memory only and aborts/clears on
 *    unmount.
 *  - `question` — an unanswered `ask_user` prompt is waiting for the user.
 *  - `blocked` — the tab's status rollup is `blocked` (approval, question,
 *    BEL, or a crashed app): the user is coming back to it.
 *  - `history` — the reader is anchored in PAGED-IN history outside the
 *    server's opening snapshot. Cold restore does not page to reach an older
 *    anchor (`canSeek` only seeks for search hits), so evicting would drop the
 *    reader back to the bottom.
 *  - `voice` — a live WebRTC Realtime voice session (`connecting`, `listening`,
 *    `thinking`, `speaking`); unmounting hangs up the call and drops the mic.
 *  - `review` — an active screen+mic review recording or unsent in-memory
 *    review notes (`useReview` stops capture on unmount and does not persist
 *    notes to storage).
 *  - `browser` — the user has a live browser viewer modal open (holding a
 *    wheel lease and renewal timer).
 *
 * Module state rather than React state because the LRU is GLOBAL across every
 * WorkspaceShell, and holds are reported from deep inside the tab (TabView,
 * ShellPaneBody, ChatPane, and nested sub-chats in ChatDrawer) without
 * threading props through every intermediate layer.
 */

export const KEEP_ALIVE_CHATS = 8;

export type HoldReason =
  | 'terminal'
  | 'draft'
  | 'question'
  | 'blocked'
  | 'history'
  | 'voice'
  | 'review'
  | 'browser';

/**
 * The pure eviction policy. `order` is most-recent-first; a held id is always
 * kept and does not consume one of the `cap` chat slots.
 */
export function keptTabIds(
  order: readonly string[],
  holds: ReadonlyMap<string, { readonly size: number }>,
  cap: number,
): Set<string> {
  const kept = new Set<string>();
  let slots = cap;
  for (const id of order) {
    if ((holds.get(id)?.size ?? 0) > 0) kept.add(id);
    else if (slots > 0) {
      kept.add(id);
      slots--;
    }
  }
  return kept;
}

/** Most recent first. Only tabs currently mounted (or mounting) live here. */
let order: string[] = [];
const holds = new Map<string, Map<HoldReason, number>>();
const listeners = new Set<() => void>();
let snapshot: ReadonlySet<string> = new Set();

/**
 * The cap, overridable for tests and tuning via
 * `localStorage['muxpad.keepAliveChats']` (so tests can evict with 2 chats
 * instead of 9).
 */
function cap(): number {
  try {
    const raw = localStorage.getItem('muxpad.keepAliveChats');
    const n = raw == null ? Number.NaN : Number.parseInt(raw, 10);
    if (Number.isFinite(n) && n >= 1) return n;
  } catch {
    // storage unavailable — default
  }
  return KEEP_ALIVE_CHATS;
}

function publish(): void {
  const next = keptTabIds(order, holds, cap());
  if (next.size === snapshot.size && [...next].every((id) => snapshot.has(id))) return;
  snapshot = next;
  for (const l of listeners) l();
}

/** This tab just became the active one: move it to the front of the LRU. */
export function touchTab(tabId: string): void {
  if (order[0] === tabId) return;
  order = [tabId, ...order.filter((id) => id !== tabId)];
  publish();
}

/**
 * A tab slot mounted. Registered at the BACK if not yet known (a tab mounted
 * hidden is not "most recent"); its order is otherwise unchanged.
 */
export function registerTab(tabId: string): void {
  if (order.includes(tabId)) return;
  order = [...order, tabId];
  publish();
}

/** A tab slot unmounted — evicted or deleted. Forget it entirely. */
export function forgetTab(tabId: string): void {
  const had = order.includes(tabId) || holds.has(tabId);
  order = order.filter((id) => id !== tabId);
  holds.delete(tabId);
  if (had) publish();
}

/**
 * Hold a tab mounted for `reason` until the returned release callback runs.
 * Reference-counted per `(tabId, reason)`, so two holders of the same reason
 * (e.g. a parent chat and a sub-chat open in its drawer, both with drafts, or
 * TabView and ShellPaneBody both reporting a terminal face) cannot release
 * each other prematurely.
 */
export function holdTab(tabId: string, reason: HoldReason): () => void {
  let byReason = holds.get(tabId);
  if (!byReason) {
    byReason = new Map();
    holds.set(tabId, byReason);
  }
  byReason.set(reason, (byReason.get(reason) ?? 0) + 1);
  publish();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const cur = holds.get(tabId);
    const n = cur?.get(reason) ?? 0;
    if (!cur || n === 0) return;
    if (n > 1) cur.set(reason, n - 1);
    else cur.delete(reason);
    if (cur.size === 0) holds.delete(tabId);
    publish();
  };
}

function subscribe(l: () => void): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}

/** The tab ids allowed to stay mounted. Re-renders only when the set changes. */
export function useKeptTabs(): ReadonlySet<string> {
  return useSyncExternalStore(subscribe, () => snapshot);
}

/** Which tab slot a component is rendered inside (provided by WorkspaceShell). */
export const KeepAliveTabContext = createContext<string | null>(null);

/**
 * Hold the enclosing tab slot mounted while `on` is true. A no-op outside a
 * tab slot; a nested sub-chat inside ChatDrawer inherits its parent's slot id,
 * which is the tree that would actually be unmounted.
 */
export function useKeepAliveHold(reason: HoldReason, on: boolean): void {
  const tabId = useContext(KeepAliveTabContext);
  useEffect(() => {
    if (!tabId || !on) return;
    return holdTab(tabId, reason);
  }, [tabId, reason, on]);
}

/** Test-only: reset module-level LRU and hold state. */
export function __resetKeepAlive(): void {
  order = [];
  holds.clear();
  snapshot = new Set();
  listeners.clear();
}
