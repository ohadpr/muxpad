import { type PaneStatus, type Tab, type Workspace, fallbackTabIcon } from '@muxpad/shared';
import { Link, useNavigate, useRouterState } from '@tanstack/react-router';
import { Fragment, Suspense, lazy, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { api } from '../api';
import { HOUSE_CHAT_CREATE } from '../lib/agent-backend';
import { activityChats, unreadByWorkspace } from '../lib/chat-sections';
import { openClaudeConnect } from '../lib/claude-onboarding';
import { openCommandPalette, paletteChordLabel } from '../lib/command-palette';
import { railViewFor } from '../lib/desktop-destinations';
import { createDragOrigin } from '../lib/drag-origin';
import { clearFollowTarget, setFollowTarget } from '../lib/follow-tab';
import { displayName } from '../lib/me';
import { pushUndo } from '../lib/move-undo-store';
import { isExpanded, setExpanded, toggleExpanded, useNavExpansion } from '../lib/nav-expansion';
import { tabRowAffordances } from '../lib/nav-row-affordances';
import { nextCronLabel, railCronLabel } from '../lib/next-cron-label';
import { noticeFromError } from '../lib/notice-store';
import {
  PEERS_CHANGED_EVENT,
  type Peer,
  type PeerRail,
  createPeerChat,
  listPeers,
  peerProblem,
  peerRail,
} from '../lib/peers';
import { useRailView } from '../lib/rail-view';
import { activeAge } from '../lib/short-age';
import { setTabVisibility } from '../lib/tab-access';
import { initials, isTeamShell, useTeamMe, useTeamUsers } from '../lib/team';

const REPO_URL = 'https://github.com/trayoai/muxpad-team';
import { useChatCorpus } from '../lib/use-all-chats';
import { PreviewList } from './ChatPreviewList';

import { reorderByDrop } from '../lib/reorder';
import { orderAfterDrop } from '../lib/tab-drag';
import { tabRowActions } from '../lib/tab-row-actions';
import { useAllChats } from '../lib/use-all-chats';
import { useArmed } from '../lib/use-armed';
import { useDismissable } from '../lib/use-dismissable';
import { useRailUnreadRows } from '../lib/use-unread';
import { applyTabOrder, insertTabRow, refreshTabs, useTabs } from '../tabs';
import { useLongPress } from '../use-long-press';
import {
  applyWorkspaceOrder,
  refreshWorkspaces,
  useWorkspaces,
  visibleWorkspaces,
} from '../workspaces';
import { ChatChip, chatTooltip, isChatDone, isChatRetired } from './ChatChip';
import { NewTabButton } from './NewTabButton';
import { StateChip } from './StateChip';
import { SwipeRow } from './SwipeRow';
import { SvgClose } from './icons';
import './NavTree.css';
// After NavTree.css: these re-scale the shared rows inside the rail.
import './RailViews.css';
// The flat 'recent' view's own rules. A separate sheet because it is a distinct surface with its own budget (the
// workspace label's max width, the rail's view switch), and NavTree.css is
// already the longest stylesheet here. It adds no geometry — the row is still
// the row, pinned by NavTree.spacing.test.ts — so nothing in the two can drift.

// Lazy so emoji-mart + its dataset load only when the picker is opened.
const EmojiMartPicker = lazy(() => import('./EmojiMartPicker'));

/** Match emoji-mart's light/dark skin to the active muxpad theme via --bg luminance. */
function pickerTheme(): 'light' | 'dark' {
  try {
    // Resolve --bg through a hidden probe: the browser normalizes whatever
    // format the theme uses (hex, rgb(), oklch, named) into rgb() on the
    // computed `color`, so we don't depend on --bg being hex.
    const probe = document.createElement('span');
    probe.style.color = 'var(--bg)';
    probe.style.display = 'none';
    document.body.appendChild(probe);
    const rgb = getComputedStyle(probe).color;
    probe.remove();
    const m = /(\d+(?:\.\d+)?)[\s,]+(\d+(?:\.\d+)?)[\s,]+(\d+(?:\.\d+)?)/.exec(rgb);
    if (m) {
      const r = Number(m[1]);
      const g = Number(m[2]);
      const b = Number(m[3]);
      return (0.299 * r + 0.587 * g + 0.114 * b) / 255 < 0.5 ? 'dark' : 'light';
    }
  } catch {
    /* fall through */
  }
  return 'dark';
}

export type NavTreeVariant = 'sidebar' | 'sheet';

type Editing = { kind: 'workspace' | 'tab'; id: string } | null;

// Custom drag MIME for "this drag is a tab being moved across workspaces".
// Distinct from the plain-text id that useListReorder sets, so a workspace
// row can tell a cross-workspace tab drop apart from a workspace-reorder drag
// (only `dataTransfer.types` is readable during dragover — hence a dedicated
// type rather than sniffing the payload).
const TAB_DRAG_MIME = 'application/x-muxpad-tab';

interface TabDragPayload {
  tabId: string;
  tabName: string;
  fromWorkspaceId: string;
}

// Origin of the in-flight tab drag, set on dragstart / cleared on dragend.
// `dataTransfer.getData` is unreadable during dragover (only `types` is
// exposed), so a workspace row can't tell from the event alone whether a
// hovering tab came from ITSELF (a reorder) or another workspace (a move).
// This module-level mirror lets the drop target make that call during
// dragover — used only to gate the cross-workspace drop affordance, never as
// the source of truth for the move itself (the drop reads the real payload).
const tabDragOrigin = createDragOrigin<TabDragPayload>();

/**
 * Move a tab to another workspace and offer an undo. Refreshes both
 * workspaces' tab caches (the global event router does too, but doing it
 * here makes the sidebar update feel immediate) plus the workspace rollup.
 * Shared by the tab context menu and the drag-onto-workspace-row gesture.
 */
async function moveTabToWorkspace(args: {
  tabId: string;
  tabName: string;
  fromWorkspaceId: string;
  toWorkspaceId: string;
  toWorkspaceName: string;
}): Promise<void> {
  const refresh = () =>
    Promise.all([
      refreshTabs(args.fromWorkspaceId),
      refreshTabs(args.toWorkspaceId),
      refreshWorkspaces(),
    ]);
  try {
    await api.moveTabToWorkspace(args.tabId, args.toWorkspaceId);
    await refresh();
    pushUndo({
      message: `Moved “${args.tabName}” to “${args.toWorkspaceName}”`,
      run: async () => {
        try {
          await api.moveTabToWorkspace(args.tabId, args.fromWorkspaceId);
          await refresh();
        } catch (err) {
          console.error('undo tab→workspace move failed', err);
        }
      },
    });
  } catch (err) {
    console.error('move tab→workspace failed', err);
  }
}

/** Props spread onto a draggable row to make it reorderable. */
interface DragItemProps {
  draggable: boolean;
  onDragStart: (e: React.DragEvent) => void;
  onDragOver: (e: React.DragEvent) => void;
  onDragLeave: (e: React.DragEvent) => void;
  onDrop: (e: React.DragEvent) => void;
  onDragEnd: () => void;
  'data-dragging'?: 'true';
  /** Which edge of this row the drop line renders on — where the dragged row
   *  will land (top = before this row, bottom = after). Absent when not a
   *  current drop target. */
  'data-drop-edge'?: 'top' | 'bottom';
}

/**
 * Native HTML5 drag-to-reorder for a flat list. `orderedIds` is the current
 * order; on drop it computes the new order (dragging downward drops AFTER the
 * target so an item can reach the end) and calls `persist`. Returns a function
 * giving the props to spread on each row. Touch never starts an HTML5 drag, so
 * this is inert on mobile — reorder is a desktop-sidebar affordance.
 */
function useListReorder(
  orderedIds: string[],
  /** `draggedId` / `targetId` are the two rows the gesture actually named —
   *  the new order alone can't identify them (moving A past B changes both
   *  their indices), and the tab list needs them to decide whether the drop
   *  is a legal pinned-block reorder at all. */
  persist: (ids: string[], draggedId: string, targetId: string) => void,
  opts?: {
    /** Return false to decline an otherwise-valid dragover (e.g. tab rows
     *  cede their middle band to the merge-into affordance); a declined row
     *  also clears its own drop-edge highlight so the two never coexist. */
    claimOver?: (e: React.DragEvent) => boolean;
    /**
     * Would a drop of `draggedId` onto `overId` actually be ACCEPTED?
     *
     * The list may hold rows the persist step will refuse — the tab list
     * holds every chat, and a drop across a block boundary (pinned ↔
     * unpinned, live ↔ done) is turned down by `orderAfterDrop`. Without
     * this the row still lit a drop line and then nothing happened, which is
     * the interface offering a gesture it will not honour. Caught by dragging
     * `security` over a pinned row in a real browser: the line appeared, the
     * drop did nothing.
     */
    canDrop?: (draggedId: string, overId: string) => boolean;
  },
): (id: string) => DragItemProps {
  const [dragId, setDragId] = useState<string | null>(null);
  const [overId, setOverId] = useState<string | null>(null);
  return (id: string) => {
    // Direction-aware drop edge: dragging downward lands AFTER the target
    // (line on its bottom), upward lands BEFORE it (top) — matches
    // reorderByDrop so the line shows exactly where the row will go.
    let dropEdge: 'top' | 'bottom' | null = null;
    if (overId === id && dragId !== null && dragId !== id) {
      const from = orderedIds.indexOf(dragId);
      const to = orderedIds.indexOf(id);
      // Guard against a mid-drag list reconcile (refresh) dropping dragId out of
      // the order — indexOf -1 would otherwise force a wrong 'bottom' edge.
      if (from >= 0 && to >= 0) dropEdge = from < to ? 'bottom' : 'top';
    }
    return {
      draggable: true,
      onDragStart: (e: React.DragEvent) => {
        setDragId(id);
        e.dataTransfer.effectAllowed = 'move';
        // Some browsers won't start a drag unless dataTransfer carries data.
        try {
          e.dataTransfer.setData('text/plain', id);
        } catch {
          /* noop */
        }
      },
      onDragOver: (e: React.DragEvent) => {
        if (!dragId || dragId === id) return;
        // A DROP THAT WOULD BE REFUSED GETS NO LINE AND NO CURSOR. Declining
        // the dragover (rather than accepting and doing nothing) is also what
        // makes the browser show "no drop" instead of a move cursor.
        if (opts?.canDrop && !opts.canDrop(dragId, id)) {
          if (overId === id) setOverId(null);
          return;
        }
        if (opts?.claimOver && !opts.claimOver(e)) {
          if (overId === id) setOverId(null);
          return;
        }
        e.preventDefault(); // allow drop
        e.dataTransfer.dropEffect = 'move';
        if (overId !== id) setOverId(id);
      },
      onDragLeave: (e: React.DragEvent) => {
        // Clear the highlight only when leaving the row entirely (not when the
        // pointer crosses into a child element), so dragging off the list onto
        // empty space / the +button doesn't leave a stuck accent.
        if (overId === id && !e.currentTarget.contains(e.relatedTarget as Node | null)) {
          setOverId(null);
        }
      },
      onDrop: (e: React.DragEvent) => {
        e.preventDefault();
        const from = dragId;
        setDragId(null);
        setOverId(null);
        if (!from || from === id) return;
        const next = reorderByDrop(orderedIds, from, id);
        if (next !== orderedIds) persist(next, from, id);
      },
      onDragEnd: () => {
        setDragId(null);
        setOverId(null);
      },
      ...(dragId === id ? { 'data-dragging': 'true' as const } : {}),
      ...(dropEdge ? { 'data-drop-edge': dropEdge } : {}),
    };
  };
}

interface NavTreeProps {
  activeWorkspaceSlug: string;
  activeTabSlug: string | null;
  variant: NavTreeVariant;
  /** Called right before any row navigation — the sheet uses it to dismiss. */
  onNavigate?: () => void;
  /**
   * The sheet only: leave out its own bar ("Chats", search). On the phone's
   * list that bar's jobs moved — the title to the list's muxpad header, search
   * to its own tab — and two strips of chrome above one list is the thing the
   * header exists to avoid (see MobileChatList).
   */
  hideBar?: boolean;
}

/**
 * The navigator — ONE entry point, TWO deliberately different surfaces.
 *
 *   variant="sidebar" — the desktop left rail (SidebarTree below). A dense
 *     file navigator: collapsible workspace groups, indented tab rows carrying
 *     a headline, a schedule and a state word, hover-revealed pin/close,
 *     double-click rename, drag-to-reorder.
 *   variant="sheet"   — the phone's full-screen list (SheetRail below). NOT the
 *     same tree at thumb height: a flat, one-line-per-chat rail whose only
 *     permanent mark is a dot on the chats that are waiting on you.
 *
 * ─── Why these two forked, on purpose ────────────────────────────────────
 * They shared a component and a stylesheet for a long time, and the sheet
 * inherited every channel the rail had room for. A shipped sheet row carried
 * twelve: emoji, name, headline, state bar, state tint, state dot, state word,
 * unread weight, pin glyph, pane count, cron time, chevron. Twelve is busy at
 * any weight in any palette — the fix is not weight or palette, it is deletion,
 * and what a 390px thumb surface can afford to delete is not what a 280px
 * pointer surface can. So the sheet's row shape, its spacing scale and its
 * state encoding are its own, and the desktop rail below is untouched.
 *
 * The sheet's whole rule is in SheetRail's header. The short version: five
 * states collapse to one bit, the headline leaves the list, pinning is order
 * rather than a glyph, and nothing lives in the scroller that is not a chat.
 */
export function NavTree({
  activeWorkspaceSlug,
  activeTabSlug,
  variant,
  onNavigate,
  hideBar,
}: NavTreeProps) {
  if (variant === 'sheet') {
    return (
      <SheetRail
        activeWorkspaceSlug={activeWorkspaceSlug}
        activeTabSlug={activeTabSlug}
        {...(onNavigate ? { onNavigate } : {})}
        hideBar={hideBar === true}
      />
    );
  }
  return (
    <SidebarTree
      activeWorkspaceSlug={activeWorkspaceSlug}
      activeTabSlug={activeTabSlug}
      {...(onNavigate ? { onNavigate } : {})}
    />
  );
}

/**
 * The DESKTOP rail. Hierarchy is carried by STRUCTURE (disclosure + indent)
 * and by two channels that never share an encoding — a solid accent block for
 * "you are here", a left bar + faint tint + word for "what this chat is doing"
 * (see StateChip.tsx) — not by type-size escalation.
 *
 * Every workspace is collapsible, including the active one. Expansion state
 * persists across sessions (lib/nav-expansion.ts); untouched workspaces
 * default to "expanded iff active", so the dominant flow — switching tabs
 * inside the current workspace — is always one click.
 */
function SidebarTree({
  activeWorkspaceSlug,
  activeTabSlug,
  onNavigate,
}: Omit<NavTreeProps, 'variant'>) {
  const variant = 'sidebar' as const;
  const navigate = useNavigate();
  // EVERY visible workspace, as sections — the rail is the map. (Hidden
  // workspaces are plumbing; nothing routes there by default.) A one-workspace
  // rail beside a strip of workspace icons was tried in d9012ed7 and reversed:
  // "icon rail for workspaces is waste. keep workspaces in the list."
  const { workspaces: allWorkspaces } = useWorkspaces();
  const workspaces = visibleWorkspaces(allWorkspaces);
  const expansion = useNavExpansion();
  // Single edit slot hoisted here so only one rename can be in flight
  // across the whole tree.
  const [editing, setEditing] = useState<Editing>(null);
  const [creatingWs, setCreatingWs] = useState(false);
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  // The ROUTE owns the view while you stand on /unread or /activity — see
  // railViewFor. Without that the rail marked one entry current and showed
  // another entry's list beside it.
  const view = railViewFor(pathname, useRailView());
  // Activity reads the live corpus, mounted lazily only while `view === 'activity'`
  // (see RailActivityList below) so the default Home rail neither fires an eager
  // `/api/tabs/all` before first paint nor re-renders on every corpus publish.
  // Unread reads the inbox (lib/unread-tabs), which still holds finished chats
  // nobody has looked at.
  // The chat you are on — resolved from its workspace's own list, so a
  // finished one is found too — stays in the Unread list while you read it.
  const unread = useRailUnreadRows(activeWorkspaceSlug, activeTabSlug);
  const activeTabId = unread.activeTabId;
  // Per-workspace unread counts: the badge a COLLAPSED section carries for
  // the chats it is hiding. (The total is the destination rail's.)
  const unreadByWs = unreadByWorkspace(unread.corpus);

  // Drag-to-reorder workspaces (desktop sidebar). Persist the new order, then
  // refresh; on failure refresh anyway to snap back to the server's truth.
  const wsDnd = useListReorder(
    workspaces.map((w) => w.id),
    (ids) => {
      applyWorkspaceOrder(ids); // move immediately; refresh below reconciles
      void (async () => {
        try {
          await api.reorderWorkspaces(ids);
        } catch (err) {
          console.error('reorder workspaces failed', err);
        }
        await refreshWorkspaces();
      })();
    },
  );

  const createWorkspace = async () => {
    if (creatingWs) return;
    setCreatingWs(true);
    try {
      onNavigate?.();
      await createWorkspaceAndGo(navigate);
    } catch (err) {
      console.error('createWorkspace failed', err);
    } finally {
      setCreatingWs(false);
    }
  };

  return (
    <nav className="navtree" data-variant={variant} aria-label="Workspaces and tabs">
      {/* NO SWITCHER HERE. Which view this list shows — Home (the tree),
          Unread or Activity (lists across every workspace, each row naming
          its own) — is chosen from the destination rail to its left
          (components/DestinationRail), with Artifacts and Apps. */}
      <div className="navtree-scroll">
        {view === 'home' && (
          <>
            {/* NO CREATE CONTROL HERE, and none in the list either. It is on
                each WORKSPACE HEADER — see WorkspaceNode — the row the action
                is about. */}
            {workspaces.map((w) => (
              <WorkspaceNode
                key={w.id}
                workspace={w}
                isActive={w.slug === activeWorkspaceSlug}
                expanded={isExpanded(expansion, w.slug, activeWorkspaceSlug)}
                activeWorkspaceSlug={activeWorkspaceSlug}
                activeTabSlug={activeTabSlug}
                variant={variant}
                editing={editing}
                setEditing={setEditing}
                onNavigate={onNavigate}
                rowDnd={wsDnd(w.id)}
                unreadCount={unreadByWs.get(w.id) ?? 0}
              />
            ))}
            {/* Other muxpad INSTANCES (federation). Each is a WORKSPACE HEADING
                — the same WorkspaceNode, carrying the instance's name and one
                quiet "remote" chip — with its chats as ordinary rows under it.
                Nothing at all without peers. */}
            <RemoteInstances variant={variant} onNavigate={onNavigate} />
            {/* The one create action that is still a ROW, and it has to be: a
                new WORKSPACE belongs to no workspace, so there is no header to
                hang it on. LAST in the list, under a rule, so it reads as the
                list's own action and not as part of whatever group is above it
                — a remote instance's, now that those come after the local ones. */}
            <div className="navtree-new-workspace-foot">
              <button
                type="button"
                className="navtree-add navtree-new-workspace"
                onClick={() => void createWorkspace()}
                disabled={creatingWs}
              >
                {creatingWs ? 'Creating…' : '+ New workspace'}
              </button>
            </div>
          </>
        )}
        {/* UNREAD and ACTIVITY are LISTS — the phone's rows, name over last
            message — not the tree with rows taken out. Both GLOBAL: every
            visible workspace. Unread keeps the rail's own order
            (railUnreadRows: workspace order, then each workspace's stored
            order); Activity is recency by definition, and is a separate view
            for exactly that reason. */}
        {view === 'unread' && (
          <div className="rail-view-list">
            <PreviewList
              rows={unread.rows}
              active={true}
              explainAbsent={true}
              activeTabId={activeTabId}
              empty={
                <div className="mcl-empty">
                  <p className="mcl-empty-title">You’re all caught up</p>
                  <p className="mcl-empty-sub">Nothing unread in any workspace.</p>
                </div>
              }
            />
          </div>
        )}
        {view === 'activity' && <RailActivityList activeTabId={activeTabId} />}
        {/* No Artifacts / Apps foot on the desktop: they are entries of the
            destination rail now. The phone's sheet keeps its own. */}
      </div>
      <IdentityFoot />
    </nav>
  );
}

// ─── OTHER MUXPAD INSTANCES (federation) ───────────────────────────────────
//
// A MIRROR, NOT A SUMMARY. The test: open the peer in a browser as yourself and
// look at its own rail — this section shows the same workspaces, the same
// chats, the same names, in the same order, and nothing else. So it draws the
// peer's OWN lists (`GET /federation/v1/rail` = its `/api/workspaces` and
// `/api/tabs?workspaceId=` for you, decorated, ordered and filtered there)
// through the SAME components a local workspace uses: WorkspaceNode for each
// heading, TabList for its chats (groupChats, the "older chats" drawer, the
// owner chip), TabRow for each row. Nothing here names, sorts or groups.
//
// The instance itself is one heading above them (its label and a quiet
// "remote"), so its workspaces nest one step in. Each workspace heading has
// the same "+" a local one has: it creates a chat ON THE PEER, there, owned by
// you, and opens it.

const PEER_POLL_MS = 20_000;
const noop = () => {};

function instanceHeading(id: string, name: string): Workspace {
  return {
    id,
    slug: id,
    name,
    position: 0,
    created_at: 0,
    updated_at: 0,
    tab_count: 0,
    status: 'idle',
  } as Workspace;
}

/** What a peer's rows need to draw the owner chip the peer would draw. */
export interface PeerOwners {
  me: string;
  users: ReadonlyMap<string, { id: string; email: string; name: string | null }>;
}

function safeDecodeURIComponent(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export function RemoteInstances({
  variant,
  onNavigate,
}: {
  variant: NavTreeVariant;
  onNavigate?: (() => void) | undefined;
}) {
  const [peers, setPeers] = useState<Peer[]>([]);
  const [reloadGen, setReloadGen] = useState(0);
  useEffect(() => {
    let live = true;
    let seq = 0;
    // Through a resolved promise, so a synchronous failure (a test's module
    // mock without this export) is a quiet "no peers", never a crash.
    const load = () => {
      const id = ++seq;
      return Promise.resolve()
        .then(listPeers)
        .then((r) => {
          if (live && id === seq) setPeers(Array.isArray(r?.peers) ? r.peers : []);
        })
        .catch(() => {
          // An older server without /api/peers, or a team install: no peers.
        });
    };
    const onChanged = () => {
      setReloadGen((n) => n + 1);
      void load();
    };
    void load();
    window.addEventListener(PEERS_CHANGED_EVENT, onChanged);
    return () => {
      live = false;
      window.removeEventListener(PEERS_CHANGED_EVENT, onChanged);
    };
  }, []);
  if (!peers.length) return null;
  return (
    <>
      {peers.map((p) => (
        <RemoteInstance
          key={p.id}
          peer={p}
          reloadGen={reloadGen}
          variant={variant}
          onNavigate={onNavigate}
        />
      ))}
    </>
  );
}

function RemoteInstance({
  peer,
  reloadGen,
  variant,
  onNavigate,
}: {
  peer: Peer;
  reloadGen: number;
  variant: NavTreeVariant;
  onNavigate?: (() => void) | undefined;
}) {
  const expansion = useNavExpansion();
  const navigate = useNavigate();
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const [rail, setRail] = useState<PeerRail | null>(null);
  const [failure, setFailure] = useState<unknown>(null);
  const loadRef = useRef<() => Promise<void>>(async () => {});

  // biome-ignore lint/correctness/useExhaustiveDependencies: reloadGen refreshes when Settings edits this peer's url.
  useEffect(() => {
    let live = true;
    let seq = 0;
    const load = () => {
      const id = ++seq;
      return Promise.resolve()
        .then(() => peerRail(peer.id))
        .then((r) => {
          if (!live || id !== seq) return;
          setRail(r && Array.isArray(r.workspaces) ? r : null);
          setFailure(null);
        })
        .catch((e: unknown) => {
          if (!live || id !== seq) return;
          const err = e ?? new Error('failed');
          setFailure(err);
          const kind = peerProblem(err, peer.label).kind;
          if (kind === 'unknown-you' || kind === 'refused' || kind === 'gone') setRail(null);
        });
    };
    const onVisibility = () => {
      if (!document.hidden) void load();
    };
    loadRef.current = load;
    void load();
    const t = setInterval(() => {
      if (!document.hidden) void load();
    }, PEER_POLL_MS);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      live = false;
      clearInterval(t);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [peer.id, peer.label, reloadGen]);

  const owners = useMemo<PeerOwners | null>(
    () => (rail ? { me: rail.me, users: new Map((rail.users ?? []).map((u) => [u.id, u])) } : null),
    [rail],
  );
  const activeTabId = pathname.startsWith(`/peer/${peer.id}/`)
    ? safeDecodeURIComponent(pathname.slice(`/peer/${peer.id}/`.length).replace(/\/$/, ''))
    : null;

  /** The peer's own "+": a chat there, in that workspace, owned by you — then open it. */
  const createIn = async (w: Workspace) => {
    try {
      const t = await createPeerChat(peer.id, w.id);
      void loadRef.current();
      await navigate({ to: '/peer/$peerId/$tabId', params: { peerId: peer.id, tabId: t.id } });
      onNavigate?.();
    } catch (err) {
      noticeFromError(`Couldn’t create a chat on ${peer.label}.`, err);
    }
  };

  const key = `peer:${peer.id}`;
  const body = (
    <>
      {failure !== null ? (
        <p className="navtree-remote-note" data-problem="true">
          {peerProblem(failure, peer.label).text}
        </p>
      ) : null}
      {rail && owners
        ? rail.workspaces.map((w) => {
            const k = `${key}:${w.id}`;
            return (
              <WorkspaceNode
                key={w.id}
                workspace={w}
                isActive={false}
                expanded={expansion[k] ?? true}
                activeWorkspaceSlug=""
                activeTabSlug={null}
                variant={variant}
                editing={null}
                setEditing={noop}
                onNavigate={onNavigate}
                remote={{
                  expandKey: k,
                  nested: true,
                  onCreate: () => createIn(w),
                  children: (
                    <TabList
                      workspace={w}
                      isActiveWorkspace={false}
                      activeTabSlug={null}
                      variant={variant}
                      editing={null}
                      setEditing={noop}
                      onNavigate={onNavigate}
                      remote={{
                        peerId: peer.id,
                        tabs: rail.tabs[w.id] ?? [],
                        owners,
                        activeTabId,
                      }}
                    />
                  ),
                }}
              />
            );
          })
        : null}
    </>
  );
  return (
    <WorkspaceNode
      workspace={instanceHeading(key, peer.label)}
      isActive={false}
      expanded={expansion[key] ?? true}
      activeWorkspaceSlug=""
      activeTabSlug={null}
      variant={variant}
      editing={null}
      setEditing={noop}
      onNavigate={onNavigate}
      remote={{
        expandKey: key,
        chip: 'team',
        title: `${peer.label} — another muxpad`,
        children: body,
      }}
    />
  );
}

/** Mounted only when the rail is showing Activity, keeping `/api/tabs/all`
 *  off the Home view's cold-boot path and isolating corpus updates here. */
function RailActivityList({ activeTabId }: { activeTabId: string | null }) {
  const corpus = useChatCorpus();
  const rows = useMemo(() => activityChats(corpus), [corpus]);
  return (
    <div className="rail-view-list">
      <PreviewList
        rows={rows}
        active={true}
        explainAbsent={true}
        activeTabId={activeTabId}
        empty={
          <div className="mcl-empty">
            <p className="mcl-empty-title">Nothing recent</p>
            <p className="mcl-empty-sub">Chats you open show up here.</p>
          </div>
        }
      />
    </div>
  );
}

/**
 * Make a workspace and go there — the rail's "+ New workspace" row.
 *
 * IT NO LONGER MAKES A CHAT. "Creating new workspace extremely slow and force
 * creates new chat not needed ideally." Both halves of that are the same
 * line: it created a HOUSE CHAT, which is a tab, a pane and an agent runner
 * spawning a process. Measured against the live server: 92 ms to create the
 * workspace, 422 ms to create the chat — four fifths of the wait, spent on
 * something the person had not asked for and might not want here.
 *
 * An empty workspace is a destination that already works: `/w/$wsSlug` draws
 * "… has no tabs yet" with "+ New tab" and "or close this workspace", so
 * landing there offers both the thing they came to do and the undo. The
 * workspace header's "+" still makes a house chat, which is where that
 * decision belongs.
 */
export async function createWorkspaceAndGo(
  navigate: ReturnType<typeof useNavigate>,
): Promise<void> {
  const w = await api.createWorkspace();
  // THIS await STAYS: the route we are about to navigate to resolves `wsSlug`
  // out of the workspaces cache, and a workspace created this instant is in
  // no cache anywhere, so the list has to land first.
  await refreshWorkspaces();
  void navigate({ to: '/w/$wsSlug', params: { wsSlug: w.slug } });
}

/**
 * team-muxpad (identity batch): WHO YOU ARE, at the foot of the sidebar — a
 * chip and a name that open Settings → Account, and Sign out. Nothing on a
 * single-user install, where there is nobody to name.
 */
export function IdentityFoot() {
  const me = useTeamMe();
  if (!me || me.mode === 'off' || !me.user) return null;
  return <IdentityMenu me={me} />;
}

/**
 * ── THE FOOT IS ONE CONTROL, NOT FIVE ───────────────────────────────────
 *
 * It was an avatar, a name, a build stamp and a permanent "Sign out", beside
 * a theme swatch and a gear: five things, three unrelated purposes, no
 * grouping — "every round takes you ages… this is still bad", and the rounds
 * were spent aligning the five rather than asking why there were five.
 *
 * Two of them had no business being there at all. The build stamp was moved
 * here to make the RAIL shorter, which is a problem of mine and not of the
 * person reading it. And a sign-out given the same weight as your own name,
 * permanently, is a door marked EXIT in the middle of a room — it is used
 * twice a year.
 *
 * So the avatar IS the menu, which is what every app that has solved this
 * does. The row holds one object; what is rare lives inside it.
 */
function IdentityMenu({ me }: { me: NonNullable<ReturnType<typeof useTeamMe>> }) {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => {
      if (!wrap.current?.contains(e.target as Node)) setOpen(false);
    };
    const esc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('click', away);
    document.addEventListener('keydown', esc);
    return () => {
      document.removeEventListener('click', away);
      document.removeEventListener('keydown', esc);
    };
  }, [open]);
  if (!me.user) return null;
  const name = displayName(me.user);
  return (
    <div className="navtree-identity" ref={wrap}>
      <button
        type="button"
        className="navtree-identity-who"
        aria-haspopup="true"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="person-chip person-chip-lg" aria-hidden="true">
          {initials(me.user)}
        </span>
        <span className="navtree-identity-name" dir="auto">
          {name}
        </span>
        <SvgChevron />
      </button>
      {open && (
        <div className="navtree-identity-pop" aria-label="Account">
          {/* The address is the thing a team server makes ambiguous, so it
              leads — and it is the one place it belongs, rather than on a row
              that has to hold it forever. */}
          <div className="navtree-identity-pop-head">
            <span className="navtree-identity-pop-email" dir="auto">
              {me.user.email}
            </span>
            {me.admin ? <span className="navtree-identity-role">admin</span> : null}
          </div>
          {/* Where the welcome told you to come back to: connecting (or
              reconnecting) your Claude subscription to the team pool. */}
          {me.mode !== 'off' && me.kind === 'user' ? (
            <button
              type="button"
              className="navtree-identity-pop-item"
              onClick={() => {
                setOpen(false);
                openClaudeConnect();
              }}
            >
              Claude subscription
            </button>
          ) : null}
          {me.signOutUrl ? (
            <a className="navtree-identity-pop-item" href={me.signOutUrl}>
              Sign out
            </a>
          ) : null}
          <a
            className="navtree-identity-pop-build"
            href={REPO_URL}
            target="_blank"
            rel="noopener noreferrer"
          >
            muxpad {__MUXPAD_VERSION__}
          </a>
        </div>
      )}
    </div>
  );
}

function SvgChevron() {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 12 12"
      aria-hidden="true"
      className="navtree-identity-chev"
    >
      <path
        d="M3 7.5L6 4.5L9 7.5"
        stroke="currentColor"
        strokeWidth="1.5"
        fill="none"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/**
 * team-muxpad (identity batch): a row's OWNER, as an initials chip, and a lock
 * on a private row. Team servers only; a row nobody owns (team-shared) gets
 * no chip.
 */
export function OwnerMarks({
  tab,
  peer,
}: {
  tab: Pick<Tab, 'owner_id' | 'visibility'>;
  /** A peer's row: the chip the PEER would draw, from its users and its "me". */
  peer?: PeerOwners | undefined;
}) {
  const teamUsers = useTeamUsers();
  const teamMe = useTeamMe();
  if (!peer && !isTeamShell()) return null;
  const users = peer ? peer.users : teamUsers;
  const me = peer ? { user: { id: peer.me } } : teamMe;
  // ── A MARK EVERY ROW WEARS IS NOT A MARK ──────────────────────────────
  //
  // The rule above was "a row nobody owns gets no chip", which assumed
  // team-shared rows are the common case. They are not: every chat anybody
  // creates is owned by its creator, so every row in your own sidebar wore
  // your own initials and the column told you nothing — asked as "why owner
  // indicator on chats? aren't chats owned by everyone?".
  //
  // Chats are NOT owned by everyone — ownership is what decides who may act
  // on one, and the lock beside it is what decides who may see it. But YOUR
  // OWN name is the default, and a default does not need saying. So the chip
  // now means exactly one thing: this row is somebody else's.
  const mine = !!me?.user && tab.owner_id === me.user.id;
  const owner = tab.owner_id && !mine ? users.get(tab.owner_id) : undefined;
  const ownerName = owner ? displayName(owner) : null;
  const priv = tab.visibility === 'private';
  if (!owner && !priv) return null;
  return (
    <span className="navtree-owner-marks">
      {priv ? (
        <span
          className="navtree-lock"
          role="img"
          aria-label="Private"
          title="Private — only its owner and admins see it"
        >
          <SvgLock />
        </span>
      ) : null}
      {owner ? (
        <span
          className="person-chip"
          role="img"
          aria-label={`Owner: ${ownerName}`}
          title={`Owner: ${ownerName}`}
          data-owner={ownerName ?? undefined}
        >
          {initials(owner)}
        </span>
      ) : null}
    </span>
  );
}

function SvgLock() {
  return (
    <svg width="11" height="11" viewBox="0 0 16 16" aria-hidden="true">
      <rect x="3" y="7" width="10" height="7" rx="1.5" fill="currentColor" />
      <path d="M5 7V5a3 3 0 0 1 6 0v2" fill="none" stroke="currentColor" strokeWidth="1.6" />
    </svg>
  );
}

/**
 * ARTIFACTS and APPS — two entries, not one called "Hosted".
 *
 * There was one, and its label named the only property the two kinds share:
 * having a URL. That is not a question anybody arrives with. The two that are
 * — "where is the thing I made" and "is that server up" — want different
 * pages, and the single page already admitted it by listing them under
 * separate headers with separate actions. The reasoning in full is in
 * pages/HostedView.
 *
 * ARTIFACTS FIRST. It is the one reached by the question people actually ask
 * ("link to the thing I made" — the same portal was asked for three times in
 * five days), and the one whose contents expire, which is a reason to meet the
 * list rather than remember it.
 */
function HostedFoot({ onNavigate }: { onNavigate?: (() => void) | undefined }) {
  return (
    <div className="navtree-foot">
      <Link
        className="navtree-foot-link"
        to="/artifacts"
        activeProps={{ 'data-active': 'true' }}
        onClick={() => onNavigate?.()}
      >
        <SvgArtifacts />
        <span className="navtree-name-text">Artifacts</span>
      </Link>
      <Link
        className="navtree-foot-link"
        to="/apps"
        activeProps={{ 'data-active': 'true' }}
        onClick={() => onNavigate?.()}
      >
        <SvgApps />
        <span className="navtree-name-text">Apps</span>
      </Link>
    </div>
  );
}

/** Stacked layers — "things I have put somewhere and can point a browser at".
 *  Same 1.5px lucide-ish geometry as the rest of the nav's glyphs. */
function SvgArtifacts() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M12 3 2 8l10 5 10-5-10-5z" />
      <path d="M2 16l10 5 10-5" />
      <path d="M2 12l10 5 10-5" />
    </svg>
  );
}

/** Two racked boxes with a light each — a server, which is what an app is.
 *  Deliberately nothing like the layers above: the two entries sit on
 *  consecutive rows, so the glyphs are the fastest thing that tells them
 *  apart at a glance. */
function SvgApps() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="3" y="4" width="18" height="7" rx="1.5" />
      <rect x="3" y="13" width="18" height="7" rx="1.5" />
      <path d="M7 7.5h.01M7 16.5h.01" />
    </svg>
  );
}

/**
 * THE DOOR TO THE PALETTE, AND IT DOES NOT GET A ROW.
 *
 * This was an inline field that swapped the tree for its own result list —
 * the same engine as ⌘K in a second surface with its own query state,
 * keyboard contract and focus rules. One search is enough, so it became a
 * button that opens the palette.
 *
 * Then it kept the field's clothes for a while, and then a field-sized row of
 * its own: "search chats feels weird because you don't search there, it's
 * just a hotkey reminder — maybe it doesn't need to take up so much space."
 * It does not. A reminder belongs beside the thing it is a reminder about, so
 * it rides the BRAND ROW, which already exists and has nothing in its left
 * third. Zero rows, and the chord is still printed where a pointer can find
 * it — in the tooltip, which is where a reminder you have already learned
 * should live.
 */
export function RailSearchButton() {
  return (
    <button
      type="button"
      className="navtree-search"
      onClick={openCommandPalette}
      aria-label={`Search chats (${paletteChordLabel()})`}
      title={`Search chats — ${paletteChordLabel()}`}
    >
      <SvgSearchGlyph size={15} />
    </button>
  );
}

/** Make a new Chat in `workspace` and go there. Shared by the sheet's bar
 *  "+" and the desktop rail's "+ New tab" so the two cannot disagree about
 *  what a new chat is. */
export async function createHouseTab(
  workspace: Workspace,
  navigate: ReturnType<typeof useNavigate>,
  onNavigate?: (() => void) | undefined,
): Promise<void> {
  // Tabs-first creation: one server call makes the tab AND its single
  // full-size pane atomically, already running in Chat mode. No "what do you
  // want to open?" screen — the alternatives live in the empty chat's own
  // "open instead:" strip, where they cost nothing until you want one.
  const t = await api.createTab(workspace.id, { ...HOUSE_CHAT_CREATE });
  // ─── ONE ROUND TRIP, THEN GO ───────────────────────────────────────────────
  // This used to `await refreshTabs()` and `await refreshWorkspaces()` here,
  // and only then navigate — so the sidebar's button sat in `Creating…` for
  // the create PLUS two more round trips, and the user watched a disabled
  // button instead of the thing they made. Both of those refreshes are already
  // fired by main.tsx's `tab.added` handler, from the event the server emits
  // during this very create; awaiting our own duplicates only moved the wait
  // in front of the navigation.
  //
  // The create itself is now the only thing on the path, and the server no
  // longer holds it open for the pty spawn (see EAGER_SPAWN_WAIT_MS). What the
  // user waits for is one POST.
  //
  // The tab we just got back is spliced into the cache BEFORE navigating,
  // because TabView resolves this slug through `freshTabs` and a
  // still-fresh pre-create list would answer "tab not found" and bounce out of
  // the new chat. See insertTabRow.
  insertTabRow(workspace.id, t);
  onNavigate?.();
  void navigate({
    to: '/w/$wsSlug/t/$tabSlug',
    params: { wsSlug: workspace.slug, tabSlug: t.slug },
  });
  // Reconciliation, off the critical path. The `tab.added` push normally gets
  // here first and makes these no-ops; they are the fallback for a socket that
  // is down, where otherwise the workspace rollup (tab_count, the corpus) would
  // lag until the 5s poll. Deliberately not awaited and deliberately last: the
  // user is already looking at the new chat.
  void refreshTabs(workspace.id);
  void refreshWorkspaces();
}

/**
 * The MOBILE RAIL — a flat list of chats, and one bar above it.
 *
 * ─── The rule, in one paragraph ──────────────────────────────────────────
 * Five states collapse to ONE BIT: wants-you, or not. Only `blocked` earns a
 * permanent mark (a dot). `working` keeps only the spinner, because it is
 * transient by definition. `ready` is carried by the name's WEIGHT, a channel
 * the row already has. `dead` gets nothing. There are no row tints, no left
 * state bars, no word chips and no marks at all on an idle row — a mark on
 * every row is not a signal. The headline leaves the list (it is what made
 * every row two lines, and it already exists in search results and in the
 * chat). Pinning is ORDER, not a glyph. The emoji stays, because it is the
 * fastest recognition token in the list — faster than reading a Hebrew name —
 * but it loses the plate behind it. Most rows are therefore an emoji and a
 * name and nothing else, and the two or three that want you are the only other
 * ink on screen.
 *
 * ─── Nothing lives in the scroller that is not a chat ────────────────────
 * That is the structural half, and it is what this component exists to do.
 * The workspace header and the search field used to be rows in the list; both
 * are now controls in the ONE bar above it. So is "+ New chat". The workspace
 * button swaps the list for a workspace picker (which also owns "+ New
 * workspace", Hosted, and closing a workspace); the magnifier opens the ⌘K
 * palette, so the resting rail is one bar and a column of chats.
 *
 * ─── Order is frozen while this is open ──────────────────────────────────
 * With the marks gone, the rail's information lives almost entirely in order —
 * and order is server-computed and re-derived every 5s. See lib/sheet-order:
 * the list snapshots its order on open and holds it until close, while every
 * row's live status keeps updating in place.
 */
function SheetRail({
  activeWorkspaceSlug,
  activeTabSlug,
  onNavigate,
  hideBar,
}: Omit<NavTreeProps, 'variant'>) {
  const navigate = useNavigate();
  const { workspaces: allWorkspaces } = useWorkspaces();
  const workspaces = visibleWorkspaces(allWorkspaces);
  const [editing, setEditing] = useState<Editing>(null);
  /**
   * Which surface the scroller is showing. `null` — the chats — is the resting
   * state and by far the common one; the picker is a detour you come straight
   * back from. ONE list answers two questions:
   *   'switch'  the bar's `Name ⌄` — show me THAT workspace's chats.
   *   'create'  the bar's "+", in the flat view only — put the new chat THERE.
   */
  const [picking, setPicking] = useState<'switch' | null>(null);
  const [busy, setBusy] = useState(false);
  // Which workspace's chats are listed. Follows the URL, until you pick
  // another one from the bar — looking at another workspace's chats must not
  // require navigating into it first. A picked workspace that then disappears
  // falls back to the active one via the lookup below.
  // Same store the rail uses, so a workspace you opened on one surface is
  // open on the other.
  const expansion = useNavExpansion();
  const [picked, setPicked] = useState<string | null>(null);
  const shown =
    workspaces.find((w) => w.slug === (picked ?? activeWorkspaceSlug)) ??
    workspaces.find((w) => w.slug === activeWorkspaceSlug) ??
    workspaces[0];

  // The bar says which workspace you are looking at, and that is also where its
  // "+" creates — one answer, already on screen, so the button never has to ask.
  const barLabel = shown?.name ?? 'Workspaces';
  const newChatIn = shown;

  const newChat = async (target: Workspace) => {
    if (busy) return;
    setBusy(true);
    try {
      await createHouseTab(target, navigate, onNavigate);
      setPicking(null);
    } catch (err) {
      console.error('createTab failed', err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <nav className="navtree" data-variant="sheet" aria-label="Chats">
      {/* THE bar. One row, and it is the only chrome above the list. */}
      <div className="navtree-bar" hidden={hideBar}>
        {/* A LABEL, not a control. The bar used to open a workspace PICKER,
              because the sheet showed one workspace at a time and getting to
              another meant choosing it first. The list below now holds every
              workspace, so there is nothing left to pick — and a button that
              swapped the whole list for a different list was the thing that
              made this surface feel like clicking in and out of a folder. */}
        <span className="navtree-bar-wsname" dir="auto">
          Chats
        </span>
        {/* The palette, not a field of our own — and on a phone this is the
              ONLY way to it, since there is no ⌘K. The sheet steps aside first:
              a result navigates, and a sheet left open over the chat you just
              picked is one more tap to get rid of. */}
        <button
          type="button"
          className="navtree-bar-icon"
          onClick={() => {
            onNavigate?.();
            openCommandPalette();
          }}
          aria-label="Search chats"
        >
          <SvgSearchGlyph />
        </button>
        {/* NO "+" HERE EITHER. It created in "the workspace the bar names",
              and the bar no longer names one — every workspace is on screen,
              and each header carries its own, exactly as on the rail. A single
              bar button would have had to pick one of them on your behalf,
              which is the guess this navigator keeps being redesigned to
              avoid. */}
      </div>
      <div className="navtree-scroll">
        {/* NO BAND HERE EITHER — see the rail. The sheet's argument for
            keeping one was that hunting for a chat costs more on a phone,
            where the list is the whole screen "and there is no ⌘K chord on a
            thumb". That premise no longer holds: the sheet's magnifier opens
            the same palette (lib/command-palette), so the recents list is one
            tap away rather than a chord. */}
        {/* EVERY WORKSPACE, like the desktop rail. The sheet used to render one
            workspace's TabList and reach the others through a picker that
            replaced the whole list — so moving between them was a mode change,
            and you had to remember which one you were in. Reported as clicking
            in and out of the workspace name.
            Same WorkspaceNode the rail uses, so the two surfaces cannot drift
            about what a workspace row is, what collapses, or where the done
            drawer lives. Collapsed-by-default keeps the scroller short: only
            the workspace you are in is open (isExpanded). */}
        {/* ─── OTHER MUXPADS, FIRST ON A PHONE ───────────────────────────
            The rail puts a peer LAST, after the local workspaces, and that is
            right there: the rail is a fixed-height column you take in at a
            glance. This is a scroller, and the bottom of it is past every
            chat of the workspace you are in (expanded, often 25+ rows), past
            every collapsed workspace, and past the Artifacts/Apps foot — the
            furthest point on the surface. The top is one flick or one tap on
            the status bar away. And it costs your own chats nothing on open:
            the list's first showing centres the chat you are in (KeptScroll),
            not row one. Same component as the rail — only the order differs.
            It was missing here entirely: RemoteInstances was rendered by the
            rail's tree and never by this one. */}
        <RemoteInstances variant="sheet" onNavigate={onNavigate} />
        {workspaces.map((w) => (
          <WorkspaceNode
            key={w.id}
            workspace={w}
            isActive={w.slug === activeWorkspaceSlug}
            expanded={isExpanded(expansion, w.slug, activeWorkspaceSlug)}
            activeWorkspaceSlug={activeWorkspaceSlug}
            activeTabSlug={activeTabSlug}
            variant="sheet"
            editing={editing}
            setEditing={setEditing}
            onNavigate={onNavigate}
          />
        ))}
        {/* ─── ARTIFACTS AND APPS, ON THE SURFACE YOU ARE ACTUALLY ON ──────
            They were reachable on a phone only through the WORKSPACE PICKER —
            tap the workspace name, scroll past every workspace, and there
            they were at the bottom. Two taps deep, inside a list whose
            question is "which workspace", for the two destinations that
            belong to NO workspace. (That predates the Artifacts/Apps split;
            the single `Hosted` entry was in the same wrong place, and the
            comment on the rail's copy claimed "rendered in both variants, so
            the mobile sheet reaches them too" — it reached the picker.)

            Here instead: the foot of the sheet's own list, past the same
            hairline as the rail's, one tap from where you already are. */}
        <HostedFoot {...(onNavigate ? { onNavigate } : {})} />
      </div>
      <IdentityFoot />
    </nav>
  );
}

/**
 * THE WORKSPACE PICKER — one list, two questions, both surfaces.
 *
 * It began as the sheet's: what the bar's `Name ⌄` button swaps the chat list
 * for, holding everything that used to be a workspace-level row IN the chat
 * list — switching, renaming (long-press), closing, "+ New workspace", and the
 * Hosted destination. Rows speak the rail's own language — 44px, full-bleed
 * selection, one trailing mark carrying the workspace's rolled-up state — so
 * the surface reads as the same list showing a different thing, not as a
 * second kind of navigator.
 *
 * ONE question now, and one only: show me THAT workspace's chats. It briefly
 * answered a second — "put the new chat THERE", for a top create button that had
 * no workspace on screen to create in — and that button is gone: creating is on
 * each workspace's own header row, where the destination is the thing you
 * clicked. A picker is the right shape for a question whose answer you have to
 * choose; it was always the wrong shape for one already on screen.
 *
 * Gone with it: the "Recent" row at the head, which was the mobile half of the
 * flat cross-workspace view. That view is removed entirely — see NavTree's
 * header.
 *
 * The one row both keep is "+ New workspace": "somewhere new" is a legitimate
 * answer to "where", and it already makes the workspace AND its house chat in
 * one go — which is precisely what picking an existing one does.
 */
function WorkspacePickList({
  workspaces,
  shownId,
  editing,
  setEditing,
  onPick,
  onNavigate,
}: {
  workspaces: Workspace[];
  /** The row drawn as current — the workspace whose chats are on screen. */
  shownId: string | null;
  editing: Editing;
  setEditing: (e: Editing) => void;
  onPick: (w: Workspace) => void;
  onNavigate?: (() => void) | undefined;
}) {
  const navigate = useNavigate();
  const [creating, setCreating] = useState(false);

  const createWorkspace = async () => {
    if (creating) return;
    setCreating(true);
    try {
      // Bootstrap workspace + first Chat in one go so you land somewhere
      // usable — identical to what the bar's "+" makes inside a workspace.
      const w = await api.createWorkspace();
      await createHouseTab(w, navigate, onNavigate);
    } catch (err) {
      console.error('createWorkspace failed', err);
    } finally {
      setCreating(false);
    }
  };

  const closeWorkspace = async (e: React.MouseEvent, w: Workspace) => {
    e.stopPropagation();
    e.preventDefault();
    // The confirmation is the × itself (ArmedClose), not a dialog: this row
    // lives on the sheet, where `window.confirm` is silently a no-op — which
    // is why a thumb used to be able to delete a workspace in one tap.
    try {
      await api.deleteWorkspace(w.id);
      await refreshWorkspaces();
    } catch (err) {
      console.error('deleteWorkspace failed', err);
      noticeFromError(`Couldn't close "${w.name}".`, err);
    }
  };

  return (
    // No focus trap and no tabIndex: this is a column of buttons in the
    // document flow, so Tab walks into it and Tab walks back out. It used to
    // catch Escape too, for the create surface — a detour you could cancel back
    // to the chats. The switch surface has no "before" to go back to (picking a
    // workspace IS the navigation), and it is the only surface left.
    <div className="navtree-tab-list">
      {workspaces.map((w) => (
        <WorkspacePickRow
          key={w.id}
          workspace={w}
          choosing={false}
          isShown={w.id === shownId}
          isEditing={editing?.kind === 'workspace' && editing.id === w.id}
          setEditing={setEditing}
          onPick={() => onPick(w)}
          onClose={(e) => void closeWorkspace(e, w)}
        />
      ))}
      <button
        type="button"
        className="navtree-add navtree-new-workspace"
        onClick={() => void createWorkspace()}
        disabled={creating}
      >
        {creating ? 'Creating…' : '+ New workspace'}
      </button>
      {/* NO ARTIFACTS/APPS FOOT HERE ANY MORE — see the sheet's own list, which
          is where it moved to. This list answers "which workspace", and it is
          a detour you come straight back from; two destinations that belong to
          no workspace were the one thing on it that was not an answer to its
          question, and putting them here is what made them two taps deep on a
          phone. */}
    </div>
  );
}

function WorkspacePickRow({
  workspace,
  choosing,
  isShown,
  isEditing,
  setEditing,
  onPick,
  onClose,
}: {
  workspace: Workspace;
  /** Answering "where does the new chat go" rather than "show me that
   *  workspace". Strips the row to a destination — no ×, no long-press
   *  rename, no state mark; see the list's header for why each one goes. */
  choosing: boolean;
  isShown: boolean;
  isEditing: boolean;
  setEditing: (e: Editing) => void;
  onPick: () => void;
  onClose: (e: React.MouseEvent) => void;
}) {
  // Long-press renames, exactly as it did on the row this replaces.
  const { pressing, handlers } = useLongPress({
    onLongPress: () => setEditing({ kind: 'workspace', id: workspace.id }),
    fireOnTimer: true,
  });
  if (isEditing) {
    return (
      <div className="navtree-wspick-row">
        <RenameInput
          initial={workspace.name}
          onCommit={async (name) => {
            setEditing(null);
            if (!name || name === workspace.name) return;
            try {
              await api.patchWorkspace(workspace.id, { name });
            } catch (err) {
              console.error('rename workspace failed', err);
            }
            await refreshWorkspaces();
          }}
          onCancel={() => setEditing(null)}
        />
      </div>
    );
  }
  if (choosing) {
    return (
      <div className="navtree-wspick-row" data-active={isShown ? 'true' : undefined}>
        <button type="button" className="navtree-wspick-name" onClick={onPick}>
          <span className="navtree-name-text" dir="auto">
            {workspace.name}
          </span>
        </button>
        {/* The default is NAMED, not merely tinted. The band alone is the same
            mark this list's other purpose uses for "you are here", and here it
            has to survive being read at a glance, before a click. */}
        {isShown ? <span className="navtree-wspick-note">default</span> : null}
      </div>
    );
  }
  return (
    <div
      className="navtree-wspick-row"
      data-active={isShown ? 'true' : undefined}
      data-pressing={pressing ? 'true' : undefined}
    >
      <button
        type="button"
        className="navtree-wspick-name"
        {...handlers}
        onClick={(e) => {
          handlers.onClick(e);
          if (e.defaultPrevented) return; // long-press consumed the tap
          onPick();
        }}
      >
        <span className="navtree-name-text" dir="auto">
          {workspace.name}
        </span>
      </button>
      {/* The same one-bit mark the chat rows use, rolled up by the server. A
          workspace you are not looking at is exactly the case that mark is
          for. */}
      <StateChip status={workspace.status} mode="mark" className="navtree-rail-mark" />
      <ArmedClose
        onConfirm={onClose}
        title="Close workspace"
        armedTitle="Tap again — this ends every chat and terminal in it"
        label={`Close workspace ${workspace.name}`}
        armedLabel={`Tap again to close ${workspace.name} and all its tabs`}
      />
    </div>
  );
}

interface WorkspaceNodeProps {
  workspace: Workspace;
  isActive: boolean;
  expanded: boolean;
  activeWorkspaceSlug: string;
  activeTabSlug: string | null;
  variant: NavTreeVariant;
  editing: Editing;
  setEditing: (e: Editing) => void;
  onNavigate?: (() => void) | undefined;
  rowDnd?: DragItemProps | undefined;
  /**
   * The desktop rail: how many of this workspace's chats are unread
   * (chat-sections `unreadByWorkspace`). Shown on a COLLAPSED header, where
   * those chats are otherwise out of sight.
   */
  unreadCount?: number | undefined;
  /**
   * A group that is NOT one of this muxpad's workspaces: another instance
   * (federation), or one of ITS workspaces nested under it. Same node, same
   * markup, same typography — minus everything that writes (rename, reorder,
   * create, close, tab drops), which a read-only remote cannot take. Its
   * expansion is its own key, open by default.
   */
  remote?: RemoteGroup | undefined;
}

interface RemoteGroup {
  /** The nav-expansion key; remote groups default to OPEN. */
  expandKey: string;
  /** One quiet word after the name — "remote" on an instance, none on a
   *  sub-workspace. */
  chip?: string | undefined;
  /** Nested one level under an instance heading. */
  nested?: boolean | undefined;
  title?: string | undefined;
  /** The heading's "+": a new chat in this workspace, on the peer. */
  onCreate?: (() => Promise<void>) | undefined;
  children: React.ReactNode;
}

function WorkspaceNode({
  workspace,
  isActive,
  expanded,
  activeWorkspaceSlug,
  activeTabSlug,
  variant,
  editing,
  setEditing,
  onNavigate,
  rowDnd,
  unreadCount = 0,
  remote,
}: WorkspaceNodeProps) {
  const navigate = useNavigate();
  const isEditing = editing?.kind === 'workspace' && editing.id === workspace.id;
  // Touch rename: long-press the row (the hook ignores mouse/pen, so
  // this never trips on desktop, where double-click does it).
  const { pressing, handlers: pressHandlers } = useLongPress({
    onLongPress: () => setEditing({ kind: 'workspace', id: workspace.id }),
    fireOnTimer: true, // in-page rename — see the hook's iOS note
  });

  // Accept a tab dragged from ANOTHER workspace, dropped anywhere on this
  // group (header row OR — when expanded — the tab list below it; the handlers
  // live on the whole .navtree-group so an expanded workspace's body isn't a
  // dead zone). Gated on the tab-drag origin mirror originating elsewhere, so dragging a
  // tab to reorder it WITHIN its own workspace never lights this up or steals
  // the drop. Workspace-reorder dnd stays on the ws-row (rowDnd) and is a
  // different drag type, so it's unaffected.
  const [tabDropOver, setTabDropOver] = useState(false);
  const isCrossWsTabDrag = (e: React.DragEvent) =>
    e.dataTransfer.types.includes(TAB_DRAG_MIME) &&
    tabDragOrigin.get()?.fromWorkspaceId !== workspace.id;
  const onGroupDragOver = (e: React.DragEvent) => {
    if (!isCrossWsTabDrag(e)) return; // workspace reorder / same-ws tab reorder
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    if (!tabDropOver) setTabDropOver(true);
  };
  const onGroupDragLeave = (e: React.DragEvent) => {
    if (tabDropOver && !e.currentTarget.contains(e.relatedTarget as Node | null)) {
      setTabDropOver(false);
    }
  };
  const onGroupDrop = (e: React.DragEvent) => {
    const raw = e.dataTransfer.getData(TAB_DRAG_MIME);
    if (!raw) return;
    setTabDropOver(false);
    try {
      const payload = JSON.parse(raw) as TabDragPayload;
      if (payload.fromWorkspaceId === workspace.id) return; // same-ws → reorder owns it
      e.preventDefault();
      void moveTabToWorkspace({
        tabId: payload.tabId,
        tabName: payload.tabName,
        fromWorkspaceId: payload.fromWorkspaceId,
        toWorkspaceId: workspace.id,
        toWorkspaceName: workspace.name,
      });
    } catch {
      // malformed payload — ignore
    }
  };

  // Reorder dnd for the header row — dropped while renaming (an input owns the
  // row then, and dragging text inside it must not start a row drag).
  const wsRowDnd = rowDnd && !isEditing ? rowDnd : undefined;

  /**
   * "+ New chat", ON THE HEADER. The destination is the row the button is drawn
   * on, so there is nothing to ask and nothing to label.
   */
  // The sheet's "⋯" menu, anchored under the button that opened it.
  const [moreAt, setMoreAt] = useState<{ x: number; y: number } | null>(null);
  const [creating, setCreating] = useState(false);
  const createHere = async (e: React.MouseEvent) => {
    e.stopPropagation();
    e.preventDefault();
    if (creating) return;
    setCreating(true);
    try {
      // Creating in a COLLAPSED workspace opens it: you are about to be taken
      // to the new chat, and coming back to a workspace still folded shut over
      // the thing you just made is the one outcome nobody wants.
      if (!expanded) toggleExpanded(workspace.slug, activeWorkspaceSlug);
      await createHouseTab(workspace, navigate, onNavigate);
    } catch (err) {
      console.error('createTab failed', err);
    } finally {
      setCreating(false);
    }
  };

  // NO PANE DROPS. The header used to accept a pane dragged off the tab strip
  // and turn it into a new tab here. It is gone with the rest of the
  // drag-a-thing-into-a-thing family: the gesture had no visible target
  // vocabulary (a workspace header means "this group", not "extract that pane
  // into a fresh tab inside it") and the same move is a context-menu item that
  // says what it does. The ONE drop this tree still takes is a TAB, below.
  const closeWorkspace = async (e?: React.MouseEvent) => {
    e?.stopPropagation();
    e?.preventDefault();
    // NO CONFIRMATION HERE ANY MORE, and that is not the same as no
    // confirmation: closing cascade-kills every tab and pane, so both callers
    // ask first — the × arms in place (ArmedClose) and the menu row arms in
    // place (MenuItem.confirm). It moved out of this function because the two
    // surfaces could not share a `window.confirm`: it is a silent no-op in the
    // iOS PWA, so the sheet had to skip it entirely and the one surface where
    // a thumb can hit × by accident was the one with no guard at all.
    try {
      await api.deleteWorkspace(workspace.id);
      await refreshWorkspaces();
      if (isActive) {
        onNavigate?.();
        void navigate({ to: '/' });
      }
    } catch (err) {
      console.error('deleteWorkspace failed', err);
      noticeFromError(`Couldn't close "${workspace.name}".`, err);
    }
  };

  if (remote) {
    const toggle = () => setExpanded(remote.expandKey, !expanded);
    const createRemote = async (e: React.MouseEvent) => {
      e.stopPropagation();
      e.preventDefault();
      if (creating || !remote.onCreate) return;
      setCreating(true);
      try {
        if (!expanded) setExpanded(remote.expandKey, true);
        await remote.onCreate();
      } finally {
        setCreating(false);
      }
    };
    return (
      <div
        className="navtree-group"
        data-remote="true"
        data-depth={remote.nested ? '1' : undefined}
        data-expanded={expanded ? 'true' : undefined}
      >
        <div className="navtree-ws-row" data-remote="true">
          <button
            type="button"
            className="navtree-disclosure"
            onClick={toggle}
            aria-expanded={expanded}
            aria-label={expanded ? `Collapse ${workspace.name}` : `Expand ${workspace.name}`}
            data-expanded={expanded ? 'true' : undefined}
          >
            <SvgChevronRight />
          </button>
          {/* The name toggles, exactly as a local heading's plain click does. */}
          <button
            type="button"
            className="navtree-ws-name"
            onClick={toggle}
            title={remote.title ?? workspace.name}
          >
            <span className="navtree-name-text">{workspace.name}</span>
            {remote.chip ? <span className="navtree-remote-chip">{remote.chip}</span> : null}
          </button>
          {remote.onCreate ? (
            <span className="navtree-tab-controls">
              <button
                type="button"
                className="navtree-close navtree-ws-add"
                onClick={(e) => void createRemote(e)}
                disabled={creating}
                title={`New chat in ${workspace.name}`}
                aria-label={`New chat in ${workspace.name}`}
              >
                <SvgPlus {...(variant === 'sheet' ? { size: 15 } : {})} />
              </button>
            </span>
          ) : null}
          <RowMark status={expanded ? 'idle' : workspace.status} />
        </div>
        {expanded && remote.children}
      </div>
    );
  }

  return (
    <div
      className="navtree-group"
      data-active={isActive ? 'true' : undefined}
      data-expanded={expanded ? 'true' : undefined}
      onDragOver={onGroupDragOver}
      onDragLeave={onGroupDragLeave}
      onDrop={onGroupDrop}
    >
      <div
        className="navtree-ws-row"
        data-active={isActive ? 'true' : undefined}
        // No `data-state`, for the same reason the chat rows below dropped it
        // (see RowMark): it is what painted the left bar and the row tint, and
        // both are gone from the desktop rail. A workspace header that washed
        // amber while its chats did not would be the loudest thing in a rail
        // whose chats now whisper.
        data-unread={workspace.unread ? 'true' : undefined}
        data-pressing={pressing ? 'true' : undefined}
        data-tab-drop={tabDropOver ? 'true' : undefined}
        {...wsRowDnd}
        // Pane drops are layered ON TOP of workspace-reorder dnd: a pane drag
        // is claimed here and goes no further, anything else falls through to
        // the reorder handlers spread above (hence the explicit chaining —
        // these props would otherwise just replace them).
      >
        <button
          type="button"
          className="navtree-disclosure"
          onClick={() => toggleExpanded(workspace.slug, activeWorkspaceSlug)}
          aria-expanded={expanded}
          aria-label={expanded ? `Collapse ${workspace.name}` : `Expand ${workspace.name}`}
          data-expanded={expanded ? 'true' : undefined}
        >
          <SvgChevronRight />
        </button>
        {isEditing ? (
          <RenameInput
            initial={workspace.name}
            onCommit={async (name) => {
              setEditing(null);
              if (!name || name === workspace.name) return;
              try {
                await api.patchWorkspace(workspace.id, { name });
              } catch (err) {
                console.error('rename workspace failed', err);
              }
              await refreshWorkspaces();
            }}
            onCancel={() => setEditing(null)}
          />
        ) : (
          <Link
            to="/w/$wsSlug"
            params={{ wsSlug: workspace.slug }}
            className="navtree-ws-name"
            // The row owns drag-to-reorder; stop the anchor's native
            // drag-the-URL from hijacking it.
            draggable={false}
            title={variant === 'sidebar' ? 'Double-click to rename' : workspace.name}
            onDoubleClick={
              // ANY workspace row, not just the active one. The restriction
              // was there to avoid "navigate then edit" on an inactive row —
              // and a plain left-click stopped navigating when it became the
              // collapse/expand gesture (see onClick below), so the hazard it
              // guarded against no longer exists. What remained was a rename
              // you could only reach from inside the workspace being renamed,
              // which reads as no rename at all: "there's no way to rename
              // workspaces". Touch still renames any row via long-press.
              variant === 'sidebar'
                ? (e: React.MouseEvent) => {
                    e.preventDefault();
                    setEditing({ kind: 'workspace', id: workspace.id });
                  }
                : undefined
            }
            {...pressHandlers}
            onClick={(e) => {
              // Long-press consumes the tap (rename, not toggle).
              pressHandlers.onClick(e);
              if (e.defaultPrevented) return;
              // Modified / middle click falls through to the native anchor
              // (href below) so ⌘/Ctrl-click and right-click → "open in new
              // tab" still open the whole workspace in a new browser tab.
              if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
              // Plain left-click minimizes/expands the workspace in place —
              // it does NOT navigate. You navigate by clicking a tab inside
              // it. (Collapsing collides with navigating on one click; the
              // new-browser-tab affordance is preserved via the modified
              // clicks handled above.)
              e.preventDefault();
              toggleExpanded(workspace.slug, activeWorkspaceSlug);
            }}
          >
            <span className="navtree-name-text">{workspace.name}</span>
          </Link>
        )}
        {/* Everything from here down stands down while the row is being
            renamed — the same rule TabRow follows. The editing template is two
            tracks wide, so a chip or a button left rendered resolves into an
            IMPLICIT column and takes the width the input needs (measured: a
            22px rename box). */}
        {!isEditing && !expanded && unreadCount > 0 ? (
          // ── A COLLAPSED SECTION SAYS WHAT UNREAD IT IS HIDING ────────────
          // The header's own mark is the workspace's status ROLLUP, and the
          // rollup ranks `working` (and `blocked`) above `ready` — so a
          // workspace with one agent running and three chats waiting to be
          // read showed a spinner and nothing about the three. The count is
          // the honest signal, and it takes the tab count's place rather than
          // sitting beside it: one number per header, the one worth reading.
          <span
            className="navtree-ws-count rail-ws-unread"
            role="img"
            aria-label={`${unreadCount} unread`}
            title={`${unreadCount} unread`}
          >
            {unreadCount > 99 ? '99+' : unreadCount}
          </span>
        ) : null}
        {!isEditing && !expanded && unreadCount === 0 && workspace.tab_count > 0 && (
          // Collapsed rows surface what they're hiding — a quiet tab
          // count, file-navigator style.
          <span className="navtree-ws-count" aria-hidden="true">
            {workspace.tab_count}
          </span>
        )}
        {/* D2 — the workspace row's own status, and the whole reason the
            server computes it. The per-tab marks live in TabList, which mounts
            only while this row is EXPANDED, and the default expansion is
            active-workspace-only: on a fresh profile every agent working in a
            collapsed workspace was invisible, its 5s poll stopped, and the
            live-refresh path skipped it for want of a cache entry.
            Collapsed-ONLY, for the same reason the tab-count chip is: once the
            tabs are listed they carry their own marks, and a rollup on top of
            them would just double-signal. */}
        {/* THE SHEET'S PAIR: "+" and "⋯", nothing else. Three controls at a
            real 44px touch target would take 132px of a phone-width row, and
            the desktop's 20px squares are too small for a thumb AND put the
            "+" 6px from the × that deletes the workspace. So the row keeps the
            action you take all day, and the rare ones — settings, rename, and
            the destructive close — go one tap deeper, where close is a labelled
            red row rather than a glyph beside "+". */}
        {!isEditing && variant === 'sheet' && (
          <span className="navtree-tab-controls">
            <button
              type="button"
              className="navtree-close navtree-ws-add"
              onClick={(e) => void createHere(e)}
              disabled={creating}
              aria-label={`New chat in ${workspace.name}`}
            >
              <SvgPlus size={15} />
            </button>
            <button
              type="button"
              className="navtree-close navtree-ws-more"
              onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
                const r = e.currentTarget.getBoundingClientRect();
                setMoreAt({ x: r.right, y: r.bottom });
              }}
              aria-label={`More for ${workspace.name}`}
              aria-haspopup="menu"
              aria-expanded={moreAt !== null}
            >
              <SvgMore />
            </button>
          </span>
        )}
        {!isEditing && variant === 'sidebar' && (
          <span className="navtree-tab-controls">
            {/* ALWAYS VISIBLE, unlike the × beside it. The two are opposites:
                one makes a thing and one destroys a workspace and everything in
                it, and a destructive control that is only there when you are
                already pointing at the row is exactly right. Reported twice
                about the old top button — "it's hard to see" — so this one does
                not hide, it just sits at the weight of the rest of the row's
                chrome and comes up on hover. */}
            <button
              type="button"
              className="navtree-close navtree-ws-add"
              onClick={(e) => void createHere(e)}
              disabled={creating}
              title={`New chat in ${workspace.name}`}
              aria-label={`New chat in ${workspace.name}`}
            >
              <SvgPlus />
            </button>
            <ArmedClose
              onConfirm={(e) => void closeWorkspace(e)}
              title="Close workspace"
              armedTitle={`Click again — ${workspace.tab_count} ${
                workspace.tab_count === 1 ? 'tab' : 'tabs'
              } and everything running in them will be ended`}
              label={`Close workspace ${workspace.name}`}
              armedLabel={`Click again to close ${workspace.name} and all its tabs`}
            />
          </span>
        )}
        {/* LAST cell, always — same rule as the tab rows.
            An EXPANDED workspace says nothing here: its tabs carry their own
            state and a rollup on top of them would double-signal. It still
            renders an `idle` chip rather than nothing, so the cell exists in
            the grid either way. */}
        {/* Same 10px mark, same slot, one track back from the chat rows' —
            a collapsed workspace speaks for the chats it is hiding, and an
            expanded one has nothing to add over the rows now visible below. */}
        {!isEditing && <RowMark status={expanded ? 'idle' : workspace.status} />}
      </div>
      {moreAt && (
        <NavContextMenu
          x={moreAt.x}
          y={moreAt.y}
          touch={true}
          alignEnd={true}
          onDismiss={() => setMoreAt(null)}
          items={[
            {
              label: 'Rename',
              onSelect: () => setEditing({ kind: 'workspace', id: workspace.id }),
            },
            // LAST, and red: the one item here that cannot be taken back.
            {
              label: 'Close workspace',
              danger: true,
              confirm: 'Tap again to close it and all its tabs',
              onSelect: () => void closeWorkspace(),
            },
          ]}
        />
      )}
      {expanded && (
        <TabList
          workspace={workspace}
          isActiveWorkspace={isActive}
          activeTabSlug={activeTabSlug}
          variant={variant}
          editing={editing}
          setEditing={setEditing}
          onNavigate={onNavigate}
        />
      )}
    </div>
  );
}

interface TabListProps {
  workspace: Workspace;
  isActiveWorkspace: boolean;
  activeTabSlug: string | null;
  variant: NavTreeVariant;
  editing: Editing;
  setEditing: (e: Editing) => void;
  onNavigate?: (() => void) | undefined;
  /**
   * A workspace ON ANOTHER muxpad: its tabs are the peer's own list (handed in,
   * not fetched), drawn by exactly this code, with nothing that writes here —
   * no drag, no row menu. Rows open the peer chat route.
   */
  remote?: RemoteList | undefined;
}

interface RemoteList {
  peerId: string;
  tabs: Tab[];
  owners: PeerOwners;
  activeTabId: string | null;
}

/**
 * Mounted only while its workspace is expanded, so useTabs polls (and
 * keeps attention dots live) for exactly the workspaces you can see.
 *
 * EXPORTED for one reason, and it is the same reason `groupChats` is: what this
 * renders decides what you can SEE. `groupChats` is the grouping rule and is
 * unit-tested; this is the HANDOFF from that rule to the rows, and the handoff
 * is where the child's dot and indent went missing for three reviews — a bug
 * invisible to both a grouping test and a stylesheet test, because each was
 * right about its own half. See NavTree.rows.test.tsx.
 */
export function TabList({
  workspace,
  isActiveWorkspace,
  activeTabSlug,
  variant,
  editing,
  setEditing,
  onNavigate,
  remote,
}: TabListProps) {
  // A peer's list is handed in; `useTabs('')` is the no-op form.
  const { tabs: localTabs } = useTabs(remote ? '' : workspace.id);
  const serverTabs = remote ? remote.tabs : localTabs;
  // Archive / delete / unread / icon / pin, shared verbatim with the flat
  // 'recent' list (lib/tab-row-actions) so the two lists cannot drift about
  // what a write is or which caches it has to refresh.
  const actions = tabRowActions(workspace);

  // ── THE LIST, AND IT HOLDS STILL ────────────────────────────────────────
  // The SERVER owns the order and the client never re-ranks it: pinned block
  // first in its manual order, then the rest in their stored position, new
  // chats appended (shared/tab-order). Nothing about what a chat is DOING can
  // move its row.
  //
  // A FREEZE USED TO SIT HERE, and its removal is the same change. The
  // unpinned block was auto-sorted by attention then recency, which made the
  // row you were standing on slide up the list under your cursor — being in a
  // chat is itself activity — so `useFrozenTabOrder` held that one row where
  // you found it and let the rest re-sort around it. Two mechanisms pulling in
  // opposite directions to make a moving list pointable at. With the sort gone
  // the freeze has nothing to protect against, and leaving it in would be a
  // second, silent authority over an order that already holds still.
  //
  // (The sheet had a THIRD one — lib/sheet-order froze the whole list for as
  // long as the sheet was open, and was deleted earlier for its own reason:
  // on a phone the document is hidden most of the time, so the 5s poll is
  // stopped, and the sheet snapshotted a cache that could be minutes old.
  // "If I go to mobile the sort order of the tabs is not right." The list was
  // not slow; it was frozen at the wrong moment.)
  const sheet = variant === 'sheet';
  const activeTabId =
    (isActiveWorkspace && serverTabs.find((t) => t.slug === activeTabSlug)?.id) || null;
  const tabs = serverTabs;

  // ── The live list, the done group, and the nesting ──────────────────────
  // groupChats is pure and unit-tested (NavTree.chats.test.tsx) — it decides
  // what is a child, what has decayed out of the live list, and where the pin
  // seam falls once the decayed rows are gone.
  //
  // BOTH VARIANTS GROUP. The sheet used to map every chat to `{children: []}`
  // and drop `done` entirely, on the reasoning that "the mobile rail is one
  // flat line per chat by design". The consequence, reported from the phone:
  // a spawned sub-chat came out as a TOP-LEVEL row sorted by recency, which
  // put it ABOVE its own parent with a full tile and no mark — and every
  // retired agent and every decayed chat stayed in the live list forever,
  // because the one surface that files them away was switched off on the one
  // device this user actually reads the list on.
  //
  // The hierarchy is not a desktop ornament; it is what keeps the list short.
  // A flat line per chat is a statement about the ROW's density — no headline,
  // no pane count, no tint — and it survives intact: a child is still one
  // line, it just knows whose line it is under.
  const grouped = useMemo(() => groupChats(tabs), [tabs]);
  const liveGroups = grouped.live;
  const doneGroups = grouped.done;
  // COLLAPSED by default. A chat crossing into done should be something you
  // notice leaving the live list, not something that re-opens a drawer of
  // fourteen finished chats under it.
  const [doneOpen, setDoneOpen] = useState(false);
  // ── NOTHING TO FOLD ANY MORE ────────────────────────────────────────────
  // There was a remembered set of expanded sub-chat groups here (lib/rail-folds
  // still holds the store, and the done drawer still uses its own). It existed
  // because collapsing forty workers by default is only tolerable if opening
  // sticks across the remounts a sidebar sees all day. There are no workers in
  // this list to fold: they are in their parent chat's work drawer.

  // DRAG-TO-REORDER, FOR EVERY ROW — not just the pinned ones.
  //
  // It was pinned-only, and that was a CONSEQUENCE rather than a choice: the
  // unpinned block was auto-sorted by attention then recency and re-derived on
  // every poll, so an order dragged into it evaporated seconds later. The
  // block is stable now (shared/tab-order), and without the gesture the order
  // was two-thirds of a design — no recency, no drag, therefore permanently
  // oldest-first with no way to arrange it.
  //
  // THE HOOK IS FED EVERY ID, in display order, and `orderAfterDrop` refuses a
  // drop whose two ends are in different blocks (pinned ↔ unpinned, live ↔
  // done). That is deliberate: dropping an unpinned row onto a pinned one is
  // the old "it silently pins it" gesture coming back, and dropping a live
  // chat into the done drawer is a retirement performed by accident.
  //
  // Reorder claims only the EDGE bands of a row; the middle band belonged to
  // merge-into, which is gone, so the whole row is a target — which is also
  // what it looks like.
  const tabIds = useMemo(() => tabs.map((t) => t.id), [tabs]);
  const tabDnd = useListReorder(
    tabIds,
    (_ids, draggedId, targetId) => {
      const next = orderAfterDrop(tabs, draggedId, targetId);
      if (!next) return; // a drop across a block boundary, or a stale id
      applyTabOrder(workspace.id, next.ids); // move now; the refresh reconciles
      void (async () => {
        try {
          await api.reorderTabs(next.ids);
        } catch (err) {
          console.error('reorder tabs failed', err);
        }
        await refreshTabs(workspace.id);
      })();
    },
    {
      // Ask the SAME rule the drop will apply, so a line never appears where
      // the gesture would be turned down.
      canDrop: (draggedId, overId) => orderAfterDrop(tabs, draggedId, overId) !== null,
    },
  );
  // `moveOnlyDnd` lived here: a drag-only variant for unpinned rows, which
  // could be moved to another workspace but not reordered. Both halves of its
  // reason are gone. Reordering is allowed now, and the cross-workspace MOVE
  // was never its doing — `TabRow` stamps the typed payload on top of
  // whichever dnd it is handed, so the reorder dnd has always carried it too.

  /**
   * The event is OPTIONAL because three surfaces archive and only one of them
   * has a click to stop: the desktop ×, the long-press menu, and the sheet's
   * swipe tray. The menu used to hand in a hand-made `{stopPropagation(){}}`
   * cast to a MouseEvent to satisfy the signature, which is a note saying the
   * signature was wrong.
   */
  const archiveTab = async (e: React.MouseEvent | undefined, tab: Tab) => {
    e?.stopPropagation();
    e?.preventDefault();
    await actions.archive(tab);
  };

  /** One chat's row. `parent` is set for the chats spawned under it: it is what
   *  switches the row's mark from a tile to a dot in its parent's chip column,
   *  and what puts the one indent step on the row. Nothing about a clock — a
   *  sub-chat has none, and the row reads its own. */
  const renderRow = (t: Tab, worker?: true) => (
    <TabRow
      {...(worker ? { worker } : {})}
      key={t.id}
      tab={t}
      // WHICH CHILD ENDS THE RUN, from the only place that knows without
      // guessing. The trunk used to find it in CSS —
      // `[data-child]:has(+ [data-child])` — which is a claim about DOM
      // ADJACENCY, and on the sheet it is false: every row there is wrapped in
      // a `.swiperow`, so no two child rows are ever siblings. The rule never
      // matched, every child's trunk stopped at its own middle, and the group
      // drew N separate brackets instead of one line. It had been that way
      // since the trunk landed and was simply too faint to see until the ink
      // went up. React knows the index; CSS was being asked to infer it.
      // The whole reason `renderGroup` knows the parent. Forwarding it was
      // missed, and because every OTHER prop here is spelled out explicitly
      // there was nothing to notice: `TabRow.parent` was simply `undefined` on
      // every row ever rendered, so `data-child` was never emitted, every child
      // drew a tile, and the child dot, the indent and the shared name x were
      // all dead in the product while their CSS and their grouping rule were
      // both correct. Pinned by NavTree.rows.test.tsx.
      // THE FAMILY READS AS ONE BLOCK. Reported: "you stand on a chat that has
      // sub-chats, then the sub-chats don't get a semi-selected background".
      // They are the same piece of work and looked like strangers who happen
      // to be adjacent. Set in both directions — stand on a child and the
      // parent takes it too, so you can always see what a worker belongs to.
      workspace={workspace}
      isActiveTab={
        remote ? remote.activeTabId === t.id : isActiveWorkspace && t.slug === activeTabSlug
      }
      {...(remote ? { remote: { peerId: remote.peerId, owners: remote.owners } } : {})}
      variant={variant}
      isEditing={editing?.kind === 'tab' && editing.id === t.id}
      setEditing={setEditing}
      onNavigate={onNavigate}
      onArchive={(e) => void archiveTab(e, t)}
      onDelete={() => void actions.remove(t)}
      onSetUnread={(want) => actions.setUnread(t, want)}
      onSetIcon={(icon) => void actions.setIcon(t, icon)}
      onSetPinned={(want) => void actions.setPinned(t, want)}
      // A CHILD is not draggable: its place in the list is its parent, not an
      // order you arranged, so there is nothing for a drop to mean.
      rowDnd={
        // `&& !parent` used to sit here, from when a row could be a nested
        // child. Nothing nests in the rail any more, so the gate was always
        // open — and `parent` is now a DIFFERENT variable in an enclosing
        // scope, which is how deleting the prop silently changed behaviour.
        variant === 'sidebar' && !remote ? tabDnd(t.id) : undefined
      }
    />
  );
  /**
   * ─── ONE ROW PER CONVERSATION, AND NOTHING NESTED UNDER IT ────────────────
   *
   * A group used to be a parent plus its sub-chats: a disclosure, a count
   * pill, a rollup of the family's loudest state, and a row per child. A
   * fan-out is the normal shape of work here — this install has a chat with 65
   * children — so the rail was mostly workers, and the collapse, the pill and
   * the sticky folds all existed to make that survivable.
   *
   * It is not survivable; it is the wrong place. The rail is a list of
   * CONVERSATIONS, and a worker is a detail of one of them. A chat's workers
   * now live in that chat's own work drawer, beside the conversation that
   * started them, with the running ones counted on its badge. See
   * `groupChats` for the four attempts at this and why that is the one with
   * somewhere real to put them.
   *
   * What is left is a row. `ChatGroup` survives as the shape the list is built
   * from — `done` and `live` are still two lists of chats — and everything
   * that was about children is gone with the children.
   */
  const renderGroup = (g: ChatGroup) => (
    <Fragment key={g.chat.id}>{renderRow(g.chat, g.worker)}</Fragment>
  );

  return (
    <div className="navtree-tab-list">
      {liveGroups.map((g, i) => (
        <Fragment key={g.chat.id}>
          {/* NOTHING BETWEEN THE BLOCKS. A seam here was drawn as a rule
              (flush, then inset, then a 40px stub), then as pure air, then as
              a `height: 0` div that rendered nothing — an element kept alive
              by edits each taking one more thing away from it. Then the mark
              went onto the NAME as a hue and lost to unread; then back here as
              a gap the renderer had to flag, because the row above the seam is
              usually a pinned chat's SUB-CHAT and no selector can see that it
              belongs to the block above.
              It is on the ROWS now, as an edge (--accent, 2px) that selection
              does not paint over and unread cannot overrule — which is what a
              seam could never do anyway: it said "something changes here" from
              between two blocks, legible only to someone who already knew the
              list was sorted. */}
          {renderGroup(g)}
        </Fragment>
      ))}
      {/* ─── The done group ────────────────────────────────────────────────
          Chats whose clock ran out. They LEFT the live list; they were not
          deleted, and nothing here deletes them — sending one a message
          restarts its clock and it walks straight back up into the list above.
          Shaped like the workspace header one step quieter: a section head,
          not a third kind of label, and no count badge (the number is the
          label). */}
      {doneGroups.length > 0 ? (
        <>
          <OlderChatsHead open={doneOpen} onToggle={() => setDoneOpen((o) => !o)} />
          {doneOpen ? doneGroups.map((g) => renderGroup(g)) : null}
        </>
      ) : null}
    </div>
  );
}

/**
 * "older chats" — the done drawer's head. ONE component for every list that
 * has one, local workspaces and remote instances alike, so the two cannot
 * drift apart in words or spacing.
 */
function OlderChatsHead({ open, onToggle }: { open: boolean; onToggle: () => void }) {
  return (
    <button type="button" className="navtree-done-head" onClick={onToggle} aria-expanded={open}>
      {/* "older chats", AND NO NUMBER.
                Two corrections, a day apart. "done" first: a chat leaves the
                live list when its clock runs out — days of nobody touching it
                — which is a fact about WHEN it was last used, not about
                whether it finished, and "82 done" read as a pile of completed
                work that invited being emptied.
                Then the count. "82" is a quantity of the thing you are least
                interested in, printed at the top of the thing you are most
                interested in, and it grows forever — so the one number on the
                rail belongs to the archive. It is a door, not a report; what
                is behind it is counted by scrolling it. */}
      older chats
      {/* ─── THE CARET GOES AFTER THE WORDS ────────────────────────
                It led, in the chat-icon column, so that the label would line
                up with the chat names under it. That put a chevron directly
                above the NEXT workspace header's chevron, one row apart and
                in very nearly the same column — "put the caret after the
                words so it doesn't collide with the caret for the next
                workspace."
                They are different controls: a workspace's opens a workspace,
                this one opens the archive. Reading as a pair of the same
                thing was the whole problem, and trailing it fixes that
                without moving the label, which stays in the name column via
                the head's padding. */}
      <SvgCaret open={open} />
    </button>
  );
}

interface TabRowProps {
  /**
   * A worker some chat spawned, still running.
   *
   * The row says so by being QUIETER, not by being indented: the rail stopped
   * nesting when sub-chats moved into the work drawer, and a second visual
   * language for depth is what that removal was for. One rung down in the ink
   * is enough to separate "something I am doing" from "something being done
   * for me", and it costs no column.
   */
  worker?: true | undefined;
  tab: Tab;
  /** The chat that spawned this one, when it is a child. Supplies the clock
   *  they share, and switches the row's leading mark from tile to dot. */

  /**
   * This is the LAST child in its parent's run, so its trunk segment stops at
   * the elbow instead of carrying on into whatever follows.
   *
   * A prop rather than a CSS sibling test, because the sibling test was a
   * claim about DOM adjacency that the mobile sheet makes false — see
   * `renderRow`.
   */
  /**
   * The state mark to draw INSTEAD of this tab's own.
   *
   * Set on a parent whose sub-chats are collapsed, where it carries the
   * loudest state among its children (see `subsStatus`). Absent everywhere else,
   * and absent means "draw your own" — an override that defaulted to the
   * rolled-up value would make every row's mark depend on a list the row
   * cannot see.
   */

  workspace: Workspace;
  isActiveTab: boolean;
  /**
   * The workspace's name, drawn as a quiet trailing label — set ONLY by the
   * flat 'recent' list, and there only on a row that leaves the workspace the
   * surface is naming or shares its name with another workspace's row in the
   * same list (`needsWorkspaceLabel`).
   *
   * Absent is the overwhelmingly common case and means "say nothing": in the
   * grouped view the workspace is a header above the row, and in the flat view
   * most rows are in the workspace you are already in and uniquely named. It is
   * a WIDTH decision as much as a noise one — on the sheet the label can take
   * up to 84px of a 336px name cell, which is affordable only while the rows
   * that do not need it are not charged for it.
   */
  workspaceLabel?: string | undefined;
  variant: NavTreeVariant;
  isEditing: boolean;
  setEditing: (e: Editing) => void;
  onNavigate?: (() => void) | undefined;
  /** Retire to the done group. The row's ×, and reversible. */
  onArchive: (e?: React.MouseEvent) => void;
  /** Permanent. Context menu only — never a one-click affordance on the row. */
  onDelete: () => void;
  /** Toggle the manual unread mark — true flags the dot, false clears it. */
  onSetUnread: (want: boolean) => void;
  /** Set this tab's leading icon (emoji). */
  onSetIcon: (icon: string) => void;
  /** Pin/unpin — hold this tab at the top of its workspace block, above the
   *  rest, in the order you drag it into. */
  onSetPinned: (pinned: boolean) => void;
  rowDnd?: DragItemProps | undefined;
  /**
   * A chat on ANOTHER muxpad (federation). The same row — chip, name, marks,
   * active treatment — drawn from the peer's own Tab, linking to the peer chat
   * route. No menu, rename, icon picker or drag: those write to the row.
   */
  remote?: RemoteRow | undefined;
}

interface RemoteRow {
  peerId: string;
  /** The peer's users and your id there, for the owner chip it would draw. */
  owners: PeerOwners;
}

/** A top-level chat and the chats spawned under it, in the server's order. */
/**
 * One entry in one of the rail's two lists.
 *
 * A wrapper around a single chat, and it USED to be a parent plus its
 * sub-chats — hence the name. The nesting is gone (see `groupChats`), and the
 * type stayed because `live` and `done` are still two lists built and rendered
 * the same way, and because a struct is where the next per-entry fact will go.
 */
export interface ChatGroup {
  chat: Tab;
  /**
   * This row is a WORKER some chat spawned, and it is still going.
   *
   * Set only for the sub-chats the rail shows (see `groupChats`). The row reads
   * as subordinate because of it, and it sorts to the top.
   */
  worker?: true;
}

/**
 * The sidebar's two lists, and the parent→child nesting inside them.
 *
 * Pure, and exported for its test: this is the rule that decides what you can
 * SEE, so it is the one piece of this file that must not be checked by eye.
 *
 * Three things it settles:
 *
 *   1. A chat with a `spawned_by` that resolves IN THIS LIST is a child. It
 *      renders under its parent and never also as a top-level row.
 *   2. A `spawned_by` that does NOT resolve — the parent lives in another
 *      workspace, or was closed — makes the chat a TOP-level row rather than
 *      an orphan that vanishes. A chat is never invisible because of a dangling
 *      pointer.
 *   THE AGENT INSTRUCTIONS DESCRIBE THIS RULE IN PROSE. muxpad tells every
 *   agent, in server/src/agent-instructions.ts ("Delegating work"), where a
 *   sub-agent becomes visible to the user — because agents are asked "where
 *   did it go?" and answer from that document. It said "its own row" for weeks
 *   after this function stopped giving it one, and users went looking for a
 *   row, a card and a transcript that were not there. If you change what this
 *   returns, change that paragraph in the same commit.
 *
 *   3. A SUB-CHAT RETIRES ON ITS OWN, on delivery — it has no clock and it does
 *      not read its parent's. The moment its work finishes it leaves the live
 *      list, because its result has already come back to the parent as a card.
 *      This is what keeps a workspace that spawned forty agents from showing
 *      forty rows: they are gone as they report, and their cards remain.
 *
 *      And once retired it is not shown AT ALL: the done drawer holds
 *      top-level chats only. A live parent nests its still-working children
 *      under it up top and contributes nothing to the drawer; a done parent
 *      goes in alone. The forty that reported are reachable where you would
 *      look for them — the cards in the parent's conversation — and by `@`.
 *
 * Order is the server's throughout — pinned block first, then the rest in
 * their stored position, and nothing here re-ranks either. It used to also
 * return `livePinned`, the index the pin divider was drawn at; the divider is gone (a pinned chat's NAME carries the mark now) and the
 * count went with it rather than being left for a future caller to rediscover.
 *
 * It takes no `now`, and that is the point: nothing in here is time-dependent
 * any more. `done` is read off the row and `spawned_by` is a pointer, so this
 * function cannot disagree with the server about what has expired.
 */
export function groupChats(tabs: Tab[]): {
  /**
   * ── NO SUB-CHAT IS A ROW IN THIS RAIL ANY MORE ─────────────────────────
   *
   * `children` is always empty, and the field stays only because a group is
   * the shape the rows are rendered from. This is the FOURTH answer to where
   * a spawned chat belongs, and the first one with somewhere real to put it:
   *
   *   1. a second-level row under its parent, always     — 65 rows under one
   *      chat, and the rail stopped being a list of conversations
   *   2. delivered ones in the done drawer               — 104 machine-named
   *      errands burying the 28 chats actually abandoned
   *   3. a disclosure inside that drawer                 — findable, but two
   *      clicks into a place you go for something else
   *   4. THIS: its parent's work drawer, beside the conversation that started
   *      it, where both the running ones and the finished ones are listed and
   *      the parent's own badge counts what is still going.
   *
   * The rail is a list of places you go. A worker that answered twenty
   * minutes ago is not one — it is a detail OF a chat, and now it lives with
   * that chat. `@` still finds it by name, and its result already came back
   * as a card in the parent's log.
   *
   * ── THE ONE EXCEPTION, AND IT IS A RULE, NOT A CORNER ──────────────────
   * A sub-chat is hidden from the rail only when it HAS a home to be found
   * in — i.e. its parent resolves in this list. Two cases promote it to a
   * top-level row instead, both already handled above: a `spawned_by` that
   * does not resolve here (another workspace, deleted), and a parent that
   * retired out from under a child still working. A chat is never invisible
   * because of a pointer.
   */
  live: ChatGroup[];
  done: ChatGroup[];
} {
  const byId = new Map(tabs.map((t) => [t.id, t]));
  /**
   * The TOP-LEVEL ancestor of a chat — walk `spawned_by` up until it runs out.
   *
   * It used to be one hop: a chat's group was keyed on its immediate parent, and
   * only the tops were ever read back out. So a GRANDCHILD — a chat spawned by a
   * chat that was itself spawned — went into `childrenOf[itsParent.id]`, which
   * no loop below ever reads, and it appeared in NEITHER list. Not mis-nested:
   * gone from the sidebar, and uncounted by the done header.
   *
   * That was survivable while the sheet rendered a flat list, because a
   * grandchild still reached the DOM as a top-level row. Turning grouping on for
   * both surfaces made it a disappearance on the phone — which is the device the
   * grouping was turned on for. A chain of handoffs is exactly a chain of
   * grandchildren, so this is the common case on this branch, not a corner.
   *
   * Resolving to the ROOT rather than rendering a second indent level is
   * deliberate: the design is ONE level — a child's mark sits in its parent's
   * mark column and every child name lands on one shared x, and neither survives
   * arbitrary depth. So the tree is FLATTENED to one level rather than truncated
   * at one level. Everything a chat spawned, however deep, is listed under it.
   *
   * Cycle-safe, and the degradation is chosen rather than incidental: an A→B→A
   * `spawned_by` loop has NO top in it, so returning the nearest ancestor would
   * make every member a child of another member and leave `tops` empty — the
   * whole cycle would vanish, which is the bug this function was just fixed for,
   * wearing a different hat. On a cycle the chat is its OWN root, so the members
   * come out as plain top-level rows. Unnested, but every one of them on screen.
   * This should be impossible; a function that decides whether a row renders at
   * all is not the place to find out that it wasn't.
   */
  const rootCache = new Map<string, Tab>();
  const rootOf = (t: Tab): Tab => {
    const cached = rootCache.get(t.id);
    if (cached) return cached;
    const firstParentId = t.spawned_by ?? null;
    if (firstParentId === null || firstParentId === t.id) {
      rootCache.set(t.id, t);
      return t;
    }
    const firstParent = byId.get(firstParentId);
    if (!firstParent) {
      rootCache.set(t.id, t);
      return t;
    }
    // Common case (1-hop worker under a top-level parent): avoid allocating a Set.
    if (!firstParent.spawned_by) {
      rootCache.set(t.id, firstParent);
      return firstParent;
    }
    let cur = firstParent;
    const seen = new Set<string>([t.id, firstParent.id]);
    for (;;) {
      const parentId = cur.spawned_by ?? null;
      if (parentId === null || parentId === cur.id) {
        rootCache.set(t.id, cur);
        return cur;
      }
      if (seen.has(parentId)) return t;
      const hit = rootCache.get(parentId);
      if (hit) {
        rootCache.set(t.id, hit);
        return hit;
      }
      const parent = byId.get(parentId);
      if (!parent) {
        rootCache.set(t.id, cur);
        return cur; // a dangling `spawned_by` promotes — see below
      }
      seen.add(parentId);
      cur = parent;
    }
  };
  const childrenOf = new Map<string, Tab[]>();
  const tops: Tab[] = [];
  for (const t of tabs) {
    // A chat whose `spawned_by` does not resolve in THIS list is a top-level row
    // (it is in another workspace, or gone) — a dot with no parent above it
    // belongs to nothing. `rootOf` returning the chat itself is that same rule.
    const root = rootOf(t);
    if (root.id === t.id) {
      tops.push(t);
      continue;
    }
    const siblings = childrenOf.get(root.id);
    if (siblings) siblings.push(t);
    else childrenOf.set(root.id, [t]);
  }
  const live: ChatGroup[] = [];
  const done: ChatGroup[] = [];
  /**
   * ── NO SUB-CHAT IS A ROW ON THE RAIL ──────────────────────────────────
   *
   * This has been answered five different ways. The one that holds is the
   * simplest, and it is the owner's: a sub-chat is a sub-chat. It lives in
   * its parent's work drawer, in every state, and the rail lists
   * CONVERSATIONS.
   *
   * The version this replaces listed every RUNNING child as a top-level row,
   * sorted first. That was reasoned from a real case — a child still working
   * under a parent that had been filed away, which would otherwise render
   * nowhere — and then applied to every parent, including the overwhelming
   * majority whose drawer is one click away in the rail. A narrow rescue
   * became a general flattening: a spawned errand drawn as prominently as a
   * conversation, and a chat that moved between two places depending on when
   * you looked at it.
   *
   * The orphan case it was protecting is not lost and never was: a done
   * parent is still in the done drawer, and its own drawer still lists the
   * child. Two clicks, not invisible. Paying for that with a rule that
   * flattens the hierarchy for every other chat was the wrong trade.
   *
   * WHAT IS GENUINELY GIVEN UP, so the next person does not rediscover it as
   * a bug: a worker running under a chat you are not looking at has no mark
   * in the rail, because the PARENT's row will not spin — its own pane is
   * idle while its child works. If that wants fixing, the fix is a mark on
   * the parent's row that opens the drawer, not a row for the child. A
   * child row answers "where is it" with "somewhere else entirely".
   */
  for (const chat of tops) {
    // THE DONE DRAWER HOLDS TOP-LEVEL CHATS ONLY. A sub-chat retires the moment
    // it delivers, so with forty spawned agents the drawer was forty rows of
    // finished errands under a label, and the chats you actually abandoned were
    // somewhere underneath them. Nothing is lost by dropping them: the result
    // already came back to the parent as a card in its conversation, which is
    // where you would look for it, and `@` still finds the chat by name.
    //
    // `contextOnly` groups are built above, for the drawer's own sub-chat
    // disclosure — not for this list. Nothing here lists a sub-chat.
    if (isChatDone(chat)) {
      done.push({ chat });
      // …BUT A CHILD THAT IS STILL WORKING OUTLIVES IT, as a top-level row.
      // Dropping the whole family was right for the DELIVERED ones and wrong
      // for this case: a sub-chat that has not reported yet is live work, and
      // sending it down with its parent while also emptying the drawer left it
      // rendering NOWHERE — gone from the rail with a turn still running.
      //
      // This is rule 2 above arriving from a second direction. A chat whose
      // `spawned_by` does not resolve is promoted rather than orphaned, for the
      // stated reason that a chat is never invisible because of a pointer; a
      // parent that has retired out from under a running child is the same
      // situation with the pointer still intact.
      //
      // Position is safe: a pinned chat never decays, so a done parent is never
      // in the pinned block, and a row promoted at its place therefore always
      // lands after the pinned rows.
      // Its children — running or not — stay in this chat's own drawer. A
      // done parent is still reachable in the done drawer, so nothing here
      // renders nowhere.
      continue;
    }
    // NO CHILDREN ON THE ROW. See the note on the return type: a sub-chat is
    // listed in its parent's work drawer, and its parent is right here.
    live.push({ chat });
  }
  return { live, done };
}

/* ─── AND THE ARCHIVE'S COUNT IS GONE TOO ──────────────────────────────────
   `doneChatCount` existed to put a number in the archive's header, and the
   invariant it encoded was a real one: the header's number has to be what you
   find when you open it. It had been wrong twice by counting rows that were
   not there (children, and a parent rendered as a label).

   The header has no number now. "82 older" is a quantity of the thing you are
   least interested in, printed at the top of the thing you are most interested
   in, and it only ever grows — so the one number on the rail belonged to the
   archive. It is a door; what is behind it is counted by scrolling it. A
   function that cannot be read wrong is better than one that was. */

/* ─── THE SUB-CHAT PILL AND ITS ARITHMETIC ARE GONE ────────────────────────
   `subChatCounts`, `subsStatus`, `subChatChip`, `subChatChipTitle` and the
   status ranking they shared described one row's family: how many workers it
   had, how many were running, and the loudest state among them, rolled up so a
   COLLAPSED group still reached the glance. Every one of them existed because
   the rail listed a chat's workers under it.

   It does not. The work is in the chat's own drawer (see `groupChats`), the
   count that matters is on that drawer's control, and the rail is back to one
   row per conversation carrying that conversation's own state. Deleted rather
   than left exported-and-unused: an unused rollup of a relationship that no
   longer exists is a trap for the next person who needs one. */

/** This row's own state, separate from the child-count pill. Idle renders
 * nothing; running is the only animated mark. Settled states have distinct
 * shapes (unread a filled dot, needs input !, stopped ×), so color is not the
 * legend. Keep this outside the chat link so status updates do not rename it.
 *
 * ── THE UNREAD MARK WAS A TICK, WHICH MEANS THE OPPOSITE ────────────────
 *
 * Reported as "read/unread status not visually clear/differentiated enough",
 * with a screenshot of the rail. Weight is half the answer, but the louder
 * problem is in it: `ready` drew `✓`, in green, on exactly the rows that have
 * something waiting for you — and its own title is "Unread reply in this
 * chat". A green tick is the universal mark for HANDLED. So the biggest,
 * most saturated thing on an unread row was telling your eye there was
 * nothing to do there, and the bold name had to argue with it.
 *
 * It is a filled dot now, which is what every other surface in muxpad
 * already uses for this exact state: StatusMark draws `ready` as a filled
 * disc, the swipe tray's Unread action is ●, and so is the chat header's
 * mark-unread button. One idea, one shape, four places.
 *
 * Painted by CSS on the mark's own 10px round box rather than set as a glyph:
 * a `●` character is sized by the font and would not match the disc the rest
 * of the chrome draws. `blocked` and `dead` keep their glyphs, so the three
 * settled states still differ in SHAPE and not only in hue. */
function RowMark({
  status,
  unread,
  className,
}: { status: PaneStatus | undefined; unread?: boolean; className?: string }) {
  // ── A DOT MEANS THERE IS SOMETHING HERE FOR YOU ───────────────────────
  //
  // "Visual treatment like bold of unread chats sucks, I can't tell the
  // difference", with a screenshot of the rail: fourteen white names on
  // saturated blue, three of them unread, and nothing but weight telling
  // them apart. At 17px, white on that ground, bold blooms and 500-vs-700
  // closes up to almost nothing.
  //
  // Weight is the only channel the row has, because COLOUR was deliberately
  // taken away from it: dimming read names measured under AA on four themes
  // and was reported as a contrast bug (see --nt-ink-read). So the answer
  // cannot be to dim anything again — it has to be a mark that is either
  // there or not.
  //
  // `unread` and `ready` are not the same field but they are the same NEWS:
  // `ready` is "a turn finished here", `unread` is that OR you marked it by
  // hand. The rail already draws a disc for the first. Drawing the same disc
  // for the second makes the column answer one question — is there anything
  // here for me — instead of two that happen to overlap.
  //
  // Status wins when there is one: `working`, `blocked` and `dead` say more
  // than "unread" does, and a row that is working is already bold.
  const s = status && status !== 'idle' ? status : unread ? 'ready' : 'idle';
  // A genuinely absent element, not an empty one: the grid's last track is
  // `auto`, so nothing here means no width and no gutter for the majority of
  // rows, and the name gets it instead.
  if (s === 'idle') return null;
  // `working` is aria-hidden for the same reason it is everywhere else: it
  // toggles at whatever rate the agent does, and announcing it churns.
  const announced = s !== 'working';
  return (
    <span
      className={`navtree-mark${className ? ` ${className}` : ''}`}
      data-state={s}
      title={MARK_TITLES[s]}
      {...(announced
        ? { role: 'img' as const, 'aria-label': MARK_TITLES[s] }
        : { 'aria-hidden': 'true' as const })}
    >
      {/* `ready` draws no glyph — the CSS paints the disc. */}
      {s === 'blocked' ? '!' : s === 'dead' ? '×' : null}
    </span>
  );
}

const MARK_TITLES: Record<Exclude<PaneStatus, 'idle'>, string> = {
  blocked: 'This chat needs your input',
  working: 'This chat is running',
  ready: 'Unread reply in this chat',
  dead: 'This chat’s agent stopped',
};

/**
 * "This chat runs on a schedule, and next at —." The nav row's META column.
 *
 * NOT a status. The state channel (StateChip) holds exactly one transient,
 * mutually-exclusive state, and it is scanned down the rows' left edge —
 * putting a standing PROPERTY of the chat in it would both break that scan and
 * lose to `working` the moment the cron actually fired, which is precisely
 * when you'd want to know a schedule exists. It gets its own column instead,
 * between the name and the state chip.
 *
 * It used to be a bare ⏱ beside the name, which said a schedule EXISTS but
 * never when — so the one thing you actually want from a rail glance ("does
 * anything run before I go out?") still cost a hover. The answer was a clock
 * plus a monospace time, in three shapes: `07:00`, `Sun 09:00`, `12 Sep`.
 *
 * It is now the clock plus a time TODAY ONLY, and the glyph alone otherwise —
 * see `railCronLabel`. The glance question is a question about today, and the
 * nine-character shape was a third of the rail's width on rows whose names were
 * already ellipsising. The tooltip carries every other case in full.
 *
 * The server folds `crons` + `next_cron` into the tab row (decorateTab), so
 * this costs no request — and no per-row query on the server either.
 */
function CronMark({ tab }: { tab: Tab }) {
  const next = tab.next_cron;
  const count = tab.crons ?? 0;
  const label = next ? railCronLabel(next.next_due_at) : null;
  // The tooltip is where the cases the row declines to spell out still live, so
  // it carries the FULL label as well as the absolute date — a row showing a
  // bare glyph has to be able to answer "when, then?" without opening the chat.
  const title = next
    ? `${next.name} · next ${nextCronLabel(next.next_due_at)} (${new Date(
        next.next_due_at,
      ).toLocaleString()})${count > 1 ? ` (+${count - 1} more)` : ''}`
    : `${count} scheduled job${count === 1 ? '' : 's'}`;
  return (
    <span className="navtree-cron" title={title} aria-label={title}>
      {/* Set BACK from the time (opacity + a 5px gap) so the eye lands on the
          digits, which are the information; the glyph only says what kind of
          number it is. */}
      <span className="navtree-cron-glyph" aria-hidden="true">
        ◷
      </span>
      {/* Wrapped, so the row can drop the TIME on hover and keep the GLYPH.
          The glyph is the part that says a schedule exists at all, and losing
          it while you point at the row meant the one row you were looking at
          was the one row that stopped saying so. It is 11px; the buttons have
          the space. Hovering the glyph itself still opens this span's title,
          which is where the full answer lives. */}
      {label ? <span className="navtree-cron-time">{label}</span> : null}
    </span>
  );
}

/**
 * PANES — a split, drawn. One box divided, which is what a pane layout is and
 * what the rail already shows when you open it. Deliberately NOT the agent
 * glyph the sub-chat pill wears: the two pills are the same object and the
 * glyph is the only thing saying which hierarchy you are about to open.
 */
/**
 * THE GROUP CONTROL, as the parent row receives it.
 *
 * `status` is present only while the group is SHUT: that is when the pill is
 * speaking for children you cannot see. Open, they draw their own marks and
 * the pill goes quiet — the same rule `rollupStatus` already had, moved from a
 * separate 10px mark onto the one object.
 */
/* ─── SubsGroup AND SubsPill ARE GONE ──────────────────────────────────────
   One pill at the end of a parent's row: the number of workers under it, the
   breakdown in words ("2 running · 1 ready"), the loudest state among them as
   its hue, and the disclosure that opened the group. It replaced a whole row
   of chrome under the parent and was the right answer to "forty workers is
   the list not working" — given that the workers had to be in the list.

   They do not. A chat's work is in that chat's drawer, which has the count on
   its control and a row per worker inside it, each carrying its own state. */

/** The row's one control: three dots, the universal "more actions". */
function SvgRowMenu() {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" aria-hidden="true" fill="currentColor">
      <circle cx="3.2" cy="8" r="1.35" />
      <circle cx="8" cy="8" r="1.35" />
      <circle cx="12.8" cy="8" r="1.35" />
    </svg>
  );
}

function TabRow({
  worker,
  tab,
  workspace,
  isActiveTab,
  workspaceLabel,
  variant,
  isEditing,
  setEditing,
  onNavigate,
  rowDnd,
  onArchive,
  onDelete,
  onSetUnread,
  onSetIcon,
  onSetPinned,
  remote,
}: TabRowProps) {
  // Right-click context menu (desktop sidebar). Anchored at the cursor.
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  // Touch long-press opens the SAME context menu (mark unread, rename,
  // change icon, move, close) — mobile previously jumped straight to rename
  // and had no path to the other actions at all. Anchored at the touch
  // point, captured on pointerdown (the long-press hook doesn't carry
  // coordinates through to its callback).
  const touchPoint = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const { pressing, handlers: longPressHandlers } = useLongPress({
    onLongPress: () => setMenu({ x: touchPoint.current.x, y: touchPoint.current.y }),
    fireOnTimer: true, // in-page menu — see the hook's iOS note
  });
  const pressHandlers = {
    ...longPressHandlers,
    onPointerDown: (e: React.PointerEvent) => {
      touchPoint.current = { x: e.clientX, y: e.clientY };
      longPressHandlers.onPointerDown(e);
    },
  };
  // Icon picker, anchored under the clicked icon.
  const [picker, setPicker] = useState<{ x: number; y: number } | null>(null);
  // Workspaces other than this tab's own — both the "Move to workspace…"
  // menu targets and the legal drop targets for the drag gesture. Visible
  // only: the hidden system workspace is never a move target.
  const { workspaces } = useWorkspaces();
  const otherWorkspaces = visibleWorkspaces(workspaces).filter((w) => w.id !== workspace.id);

  // Which controls this row offers — one pure, unit-tested rule set rather
  // than variant checks scattered across the JSX (see lib/nav-row-affordances).
  const affords = tabRowAffordances({ variant, isEditing });
  const sheet = variant === 'sheet';

  // ─── A TAB ROW IS A DRAG SOURCE, AND NOTHING LANDS ON IT ─────────────────
  // It used to accept two drops: a PANE dragged off the tab strip (which became
  // a pane in this tab) and another TAB dropped on its middle band (which MERGED
  // the two chats, dissolving one). Both are gone.
  //
  // They were removable because they were unaskable-for. A merge is destructive
  // and irreversible from the sidebar — one of the two chats stops existing —
  // and it was armed by the middle third of a row that otherwise means reorder,
  // so the difference between "put this above that" and "destroy one of these"
  // was twenty pixels of vertical aim. Nothing on screen said which band you
  // were in until the drop had happened.
  //
  // What survives is the one drag with an obvious meaning and an obvious target:
  // a tab onto a WORKSPACE. See WorkspaceNode's group handlers.

  // Reuse the row's reorder dnd, but also stamp a typed payload on dragstart
  // so a workspace row can recognise this as a cross-workspace tab move.
  const baseDnd = rowDnd && !isEditing ? rowDnd : undefined;
  const tabRowDnd: Partial<DragItemProps> = baseDnd
    ? {
        ...baseDnd,
        onDragStart: (e: React.DragEvent) => {
          baseDnd.onDragStart(e);
          const payload: TabDragPayload = {
            tabId: tab.id,
            tabName: tab.name,
            fromWorkspaceId: workspace.id,
          };
          // Mirror the origin so workspace rows can gate their drop affordance
          // during dragover (when the payload itself is unreadable).
          tabDragOrigin.set(payload);
          try {
            e.dataTransfer.setData(TAB_DRAG_MIME, JSON.stringify(payload));
          } catch {
            // some browsers restrict custom MIME during dragstart — the
            // context-menu path still covers the move.
          }
        },
        onDragEnd: () => {
          tabDragOrigin.set(null);
          baseDnd.onDragEnd();
        },
      }
    : {};

  // No composition left to do: reorder is the only gesture a row takes part in.
  const dropDnd: Partial<DragItemProps> = tabRowDnd;

  /** The row's full action set. On TOUCH this menu (reached by a long press)
   *  is the only route to rename and to "New pane"; pin, mark-unread and close
   *  also live in the swipe tray. */
  const menuItems = (at: { x: number; y: number }): MenuItem[] => [
    tab.pinned
      ? { label: 'Unpin', onSelect: () => onSetPinned(false) }
      : { label: 'Pin to top', onSelect: () => onSetPinned(true) },
    tab.unread
      ? { label: 'Mark as read', onSelect: () => onSetUnread(false) }
      : { label: 'Mark as unread', onSelect: () => onSetUnread(true) },
    { label: 'Change icon…', onSelect: () => setPicker({ x: at.x, y: at.y }) },
    { label: 'Rename', onSelect: () => setEditing({ kind: 'tab', id: tab.id }) },
    // team-muxpad: team-visible by default; the owner (or an admin) can hide
    // a chat from the team. The server refuses anyone else with a 403.
    //
    // ON A TEAM SERVER ONLY. A single-person install has no team to share
    // with, and the route persists the change anyway — so "Make private"
    // there silently set a flag that nothing reads and "Share with team"
    // offered to share with nobody. Both landed on the owner's own menu after
    // the merge, two items down from Rename.
    ...(isTeamShell()
      ? [
          tab.visibility === 'private'
            ? { label: 'Share with team', onSelect: () => void setTabVisibility(tab.id, 'team') }
            : {
                label: 'Make private',
                onSelect: () => void setTabVisibility(tab.id, 'private'),
              },
        ]
      : []),
    // "New pane" only for a tab that takes panes (terminals, web views, an
    // empty tab). A chat's second pane was never a second chat — no parent, no
    // ── "Another chat here" IS GONE, AND SO IS THE SPLIT ──────────────────
    //
    // It put a SECOND chat inside the tab you were looking at, and that was
    // the whole trouble: with two chats in one tab, every question of the
    // form "which one is this tab's chat" had no answer and the server
    // guessed the first one created. A sub-chat's 77KB report was delivered
    // into the left half of a split while its owner was reading the right
    // half, so a chat had no record of work it had itself dispatched.
    //
    // A new chat is a NEW CHAT now — the `+` on a workspace row, or
    // `muxpad agent new`. The server refuses a second pane in a layout
    // (routes/panes.ts) and migration 54 split the two that existed, so this
    // entry had nothing left to do but fail.
    // "Move to workspace ▸" with the workspaces in a hover flyout, so the main
    // menu stays short. Omitted entirely when there's nowhere to move to.
    // (Dragging the tab onto a workspace row also works, on desktop.)
    ...(otherWorkspaces.length > 0
      ? [
          {
            label: 'Move to workspace',
            submenu: otherWorkspaces.map((w) => ({
              label: w.name,
              onSelect: () =>
                void moveTabToWorkspace({
                  tabId: tab.id,
                  tabName: tab.name,
                  fromWorkspaceId: workspace.id,
                  toWorkspaceId: w.id,
                  toWorkspaceName: w.name,
                }),
            })),
          },
        ]
      : []),
    // Archive is here TOO, not only on the ×: the menu is the one surface that
    // touch can reach (long press), and it is where a user goes looking for
    // "what can I do to this row". Not danger-styled — it undoes with a message.
    // onArchive expects a MouseEvent for stopPropagation; the menu has already
    // dismissed, so a lightweight stub is enough.
    {
      label: 'Archive',
      onSelect: () => onArchive({ stopPropagation() {}, preventDefault() {} } as React.MouseEvent),
    },
    // PERMANENT, and this menu is the only way to reach it. It used to be the
    // row's ×, one click from every row in the rail — which is exactly why the
    // rail never got tidied.
    //
    // IT NO LONGER ASKS AGAIN. Reaching this costs a right-click or a long
    // press, then choosing the one red item in the list: two deliberate acts
    // already, on a control nobody lands on by accident. A third — "click
    // again" on the item you just chose — was the one the owner met and
    // called a double confirmation, and a confirmation people learn to
    // click through protects nothing. The rail's × keeps ITS arming,
    // because that one IS one click from every row.
    {
      label: 'Delete permanently',
      danger: true,
      onSelect: () => onDelete(),
    },
  ];

  /** Clicking the leading cell opens the icon picker under it. Both surfaces'
   *  cells do this and it is the only thing either does. */
  const openPicker = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    setPicker({ x: r.left, y: r.bottom + 4 });
  };
  /** Don't let a fast double-click on the mark trip the row's
   *  rename-on-doubleclick. */
  const swallowDoubleClick = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
  };
  /**
   * The DESKTOP rail's leading cell — the chip, which is the clock.
   *
   * It keeps the one job the emoji cell it replaced had: clicking it opens the
   * icon picker. A span rather than a button so the row can still be dragged by
   * it, and mouse-only by design — the keyboard path is the context menu's
   * "Change icon…", exactly as before.
   *
   * For a CHILD row this same component draws a 6px dot instead of a tile, in a
   * box the width of the tile. That is what puts a child's mark in the very
   * same column its parent's chip occupies, and every child name in the tree on
   * one shared x — before this they were words floating at an arbitrary indent,
   * which is the thing the indent was hiding.
   */
  const chipCell = (
    <ChatChip
      density="row"
      chat={{ ...tab, icon: tab.icon ?? fallbackTabIcon(tab.id) }}
      // The shape is told, not inferred. A chat whose `spawned_by` dangles is
      // a TOP-level row in this list (see groupChats), and it must draw a tile
      // like one — a dot with no parent row above it belongs to nothing. The
      // dot was for a NESTED row, and the rail stopped nesting when sub-chats
      // moved into the work drawer, so every row here is a tile.
      shape="tile"
      className="navtree-tab-chip"
      title={remote ? undefined : 'Change icon'}
      onClick={remote ? undefined : openPicker}
      onDoubleClick={swallowDoubleClick}
    />
  );
  /**
   * The SHEET's leading cell — THE SAME CHIP, in this surface's own box.
   *
   * It was a bare emoji, and the two surfaces were one drawing apart: the sheet
   * deleted the desktop's plate on purpose (a plate on every row is a mark on
   * every row, which is the rule this rail is built on), so the phone drew the
   * glyph on the row's own ground while the rail drew it in a tile. A2 deletes
   * that tile on the desktop too — a `tile` now IS a glyph on the row's own
   * ground — so the difference the fork existed to protect is gone, and keeping
   * it would only mean the phone never gets the clock. It never had one: a
   * top-level chat one day from leaving the live list looked exactly like one
   * talked to a minute ago, on the one device this list is actually read on.
   *
   * The CELL is unchanged — same class, so the sheet's own geometry still owns
   * it: a fixed 20px box at 14px from the edge, lifted 1px optically, with no
   * plate behind it (NavTree.css). The chip is sized BY that cell rather than
   * bringing its 24px box along, which is what keeps every name on this list
   * starting at 42px. A CHILD still gets the 6px dot — a sub-chat has no clock,
   * and nothing here changes that.
   */
  // The CHILD branch is gone with the nesting: it drew a 6px dot for a row
  // under another row, and the rail has none.
  const sheetLeadCell = (
    <ChatChip
      density="row"
      // No stored icon yet — a stable, per-tab stand-in rather than one shared
      // default, so a list of not-yet-labelled rows is still scannable by shape.
      // Derived from the id, never persisted.
      chat={{ ...tab, icon: tab.icon ?? fallbackTabIcon(tab.id) }}
      shape="tile"
      className="navtree-tab-icon"
      title={remote ? undefined : 'Change icon'}
      onClick={remote ? undefined : openPicker}
      onDoubleClick={swallowDoubleClick}
    />
  );
  /** Name · headline · where the clock stands. The one-line row's whole
   *  second line, moved to where it costs nothing until you ask for it.
   *  Read off the tab's OWN row: the server already publishes a child's
   *  effective (parent's) clock there, so there is no parent to consult. */
  const rowTitle = chatTooltip(tab);
  const renameInput = (
    <RenameInput
      initial={tab.name}
      onCommit={async (name) => {
        setEditing(null);
        if (!name || name === tab.name) return;
        try {
          await api.patchTab(tab.id, { name });
        } catch (err) {
          console.error('rename tab failed', err);
        }
        await refreshTabs(workspace.id);
      }}
      onCancel={() => setEditing(null)}
    />
  );
  const overlays = (
    <>
      {menu && (
        <NavContextMenu
          x={menu.x}
          y={menu.y}
          onDismiss={() => setMenu(null)}
          items={menuItems(menu)}
        />
      )}
      {picker && (
        <IconPicker
          x={picker.x}
          y={picker.y}
          onPick={(icon) => {
            setPicker(null);
            onSetIcon(icon);
          }}
          onDismiss={() => setPicker(null)}
        />
      )}
    </>
  );

  // ─── The MOBILE row ────────────────────────────────────────────────────
  //
  // One flex line, 44px — exactly the touch floor, no more. Emoji, name, and
  // (only if there is something to say) a trailing mark. No headline, no
  // schedule, no state word, no pane count, no state bar, no tint, no
  // permanent per-row control: pin, mark-unread and close are one left swipe
  // away, and rename is a long press.
  //
  // ─── The bidi fix, which is the whole reason this row is a flex line ────
  // Every name carries dir="auto", and it must: that attribute is the only
  // thing that gets the glyph ORDER inside a Hebrew name right, and the only
  // thing that puts its ellipsis at the name's own logical end (the visual
  // LEFT) when it is too long for the row.
  //
  // But `dir` also sets the CSS `direction`, and `direction` is what
  // `text-align`'s initial `start` resolves against. Give that name a box with
  // SLACK in it — `flex: 1`, or a grid track — and a five-character Hebrew
  // name settles against the box's TRAILING edge, a quarter of a metre of
  // screen from the emoji it belongs to. Measured on the shipped sheet: the
  // first glyphs of sixteen names were spread over 280px of a 390px rail, so
  // there was no column for the eye to run down.
  //
  // The fix is NOT the obvious one, and that was established by measuring:
  // `unicode-bidi: plaintext` + `text-align: start` does NOT pin it in Chrome
  // (`start` resolves against the plaintext-derived direction, not the
  // `direction` property), and the two mechanisms that DO pin it both force
  // the box to `direction: ltr` — which fixes alignment and moves a long
  // Hebrew name's ellipsis to the wrong end.
  //
  // So: keep dir="auto", and take the box's ABILITY to misplace it away. The
  // name is `flex: 0 1 auto` (NavTree.css), so its box is the width of its own
  // text and there is no slack for alignment to spend; the trailing marks push
  // themselves to the row's end with `margin-inline-start: auto` on THEM. That
  // margin must never live on the name: `margin-inline-end: auto` on a name
  // whose dir="auto" resolved to rtl maps to margin-LEFT and re-creates the
  // original bug wearing a logical property.
  //
  // The name's box therefore stops at its text, which would leave most of the
  // row untappable — so the link is STRETCHED over the whole row by a
  // pseudo-element (NavTree.css), and the icon and the trailing controls are
  // lifted above it. The hit target is the row; the BOX is the text.
  const sheetRow = (
    <div
      className="navtree-tab-row"
      data-active={isActiveTab ? 'true' : undefined}
      data-worker={worker ? 'true' : undefined}
      // The sheet's half of the nesting. It was missing here while the desktop
      // row had it, so even once the grouping reached this surface a child
      // would have rendered as an ordinary line — indistinguishable from the
      // chat that spawned it, sitting directly beneath it.
      // THE LAST ONE STOPS THE TRUNK. See renderRow for why this is an
      // attribute and not a CSS sibling test — on THIS surface the sibling
      // test could never have worked.
      // PINNED, the same way the desktop row says it — and missing here for
      // the same reason `data-child` above was: a mark gets designed on one
      // surface and the other is left behind. Reported as "mobile sidebar
      // render doesn't include many recent changes to desktop, for example I
      // don't see pinned chat indicators".
      //
      // It matters MORE here than on desktop, not less: the sidebar also says
      // pinned with a hover-revealed pin button, and the sheet deliberately
      // has no permanent per-row controls at all (nav-row-affordances.ts), so
      // without this nothing on a touch row says it. Position cannot: the pin
      // divider was deleted when the edge was introduced.
      data-pinned={tab.pinned ? 'true' : undefined}
      // No `data-state` here, and that is the design rather than an omission:
      // the left bar and the row tint in StateChip.css are keyed off it, and
      // the mobile rail has neither. Its state is one bit, drawn by the
      // trailing mark below and by the name's own weight.
      data-unread={tab.unread ? 'true' : undefined}
      // ── A CHAT THAT IS STILL GOING KEEPS THE WEIGHT ────────────────────
      // Bold means "this row has something for you". A finished turn you have
      // not read qualifies; so does a turn still running, because it is about
      // to. The rail's mark says WHICH of the two, and the weight is what
      // survives a glance down a long sidebar — "it's a good indicator".
      // Not on the row you are sitting on: bold reads as "come back to this",
      // and you are already here.
      data-working={tab.status === 'working' && !isActiveTab ? 'true' : undefined}
      data-pressing={pressing ? 'true' : undefined}
    >
      {/* THE PINNED MARK, same channel as the desktop row's: a 2px accent bar
          on the leading rim, which nothing else on this surface paints in. The
          sheet needs it MORE than the sidebar does — the sidebar also shows
          pinned through its hover-revealed pin button, and a touch row has no
          permanent controls at all by design. */}
      {tab.pinned && <span className="navtree-pin-edge" aria-hidden="true" />}
      {sheetLeadCell}
      {remote ? (
        // A PEER'S ROW: the same line, pointing at the read-only peer route.
        // No long-press — its menu is all writes (rename, unread, move,
        // archive), none of which a remote chat takes.
        <Link
          to="/peer/$peerId/$tabId"
          params={{ peerId: remote.peerId, tabId: tab.id }}
          className="navtree-tab-link"
          draggable={false}
          onClick={(e) => {
            if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
            onNavigate?.();
          }}
        >
          <span className="navtree-name-text" dir="auto">
            {tab.name}
          </span>
          <OwnerMarks tab={tab} peer={remote.owners} />
        </Link>
      ) : isEditing ? (
        renameInput
      ) : (
        <Link
          to="/w/$wsSlug/t/$tabSlug"
          params={{ wsSlug: workspace.slug, tabSlug: tab.slug }}
          className="navtree-tab-link"
          draggable={false}
          title={tab.name}
          {...pressHandlers}
          onClick={(e) => {
            // Long-press consumes the tap (opens the menu, not navigate).
            pressHandlers.onClick(e);
            if (e.defaultPrevented) return;
            if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
            onNavigate?.();
          }}
        >
          <span className="navtree-name-text" dir="auto">
            {tab.name}
          </span>
          <OwnerMarks tab={tab} />
        </Link>
      )}
      {/* THE trailing group, and it renders only when it has something in it —
          an idle row has no element here at all. One wrapper
          rather than an auto margin per mark: two auto margins on one flex
          line share the free space between them and the marks drift apart. */}
      {!isEditing &&
      (workspaceLabel || tab.unread === true || (tab.status && tab.status !== 'idle')) ? (
        <span className="navtree-rail-tail">
          {/* WHERE THIS ROW GOES, when it is not where you already are. It sits
              INSIDE the trailing group rather than after the name, which is
              what makes it safe on a 390px row: the group is pushed to the
              row's end by one auto margin, so the label eats into the name's
              box from the right and the name ellipsises to fit — instead of the
              label being pushed off the row by a long name. And it stays ahead
              of the state mark, so the mark keeps its column.
              `dir="auto"` like every other name on this surface; aria-hidden
              because the row's accessible name is the chat, and a workspace
              read out on every second row is noise a screen reader cannot
              skip. */}
          {workspaceLabel ? (
            <span className="navtree-rail-ws" dir="auto" aria-hidden="true">
              {workspaceLabel}
            </span>
          ) : null}
          {/* The same plain-language child count on desktop and mobile. */}
          {/* Outside the link, as everywhere else: its visually-hidden state
              text would otherwise join the link's ACCESSIBLE NAME and rename
              the control every time an agent started or stopped.
              ALWAYS DRAWN — see the desktop row for why suppressing it beside
              a pill made one object speak for two subjects. */}
          <RowMark status={tab.status} unread={tab.unread === true} className="navtree-rail-mark" />
        </span>
      ) : null}
      {overlays}
    </div>
  );

  // A peer's row on the phone is the phone's row, minus the swipe shell: pin,
  // mark-unread and archive are all writes a read-only remote cannot take.
  if (sheet && remote) return sheetRow;
  if (sheet) {
    return (
      <>
        {/* The swipe shell wraps every row: pin, mark-unread and archive live
            UNDER it, and they are the sheet's only per-row actions. Not while
            EDITING — a rename input you can swipe out from under is a way to
            lose what you typed.

            IT ARCHIVES NOW, matching the desktop ×. It used to delete, which
            cost three deliberate acts to tidy one row: the swipe, an armed
            "Sure?" inside SwipeRow, and a window.confirm inside deleteTab. The
            label and the confirm were the reason not to repoint it before —
            a button saying Close that asks twice and then does something
            reversible would be worse than a truthful one — so they went with
            it. Delete is still reachable, from the long-press menu, where the
            rare and irreversible thing belongs. */}
        {isEditing ? (
          sheetRow
        ) : (
          <SwipeRow
            id={tab.id}
            label={`chat ${tab.name}`}
            pinned={tab.pinned === true}
            unread={tab.unread === true}
            onPin={() => onSetPinned(!tab.pinned)}
            onSetUnread={onSetUnread}
            onArchive={onArchive}
          >
            {sheetRow}
          </SwipeRow>
        )}
      </>
    );
  }

  // ─── The DESKTOP row ───────────────────────────────────────────────────
  const row = (
    <div
      className="navtree-tab-row"
      data-active={isActiveTab ? 'true' : undefined}
      data-worker={worker ? 'true' : undefined}
      // NO `data-state`, and its absence is the mechanism rather than an
      // oversight: the 3px left bar and the row tint in StateChip.css are both
      // keyed off that attribute, so not writing it is what removes them. Both
      // went deliberately — see RowMark. The row's state is now told exactly
      // once, by the 10px mark at its right edge.
      // Pinned is a 2px accent EDGE on the row's leading rim — see NavTree.css.
      // Off the ink entirely, because the name's colour already says
      // read-vs-unread: a hue there was a second meaning on one channel, and it
      // lost, so a pinned row going unread dropped its mark exactly when it
      // became interesting.
      data-pinned={tab.pinned ? 'true' : undefined}
      data-unread={tab.unread ? 'true' : undefined}
      // ── A CHAT THAT IS STILL GOING KEEPS THE WEIGHT ────────────────────
      // Bold means "this row has something for you". A finished turn you have
      // not read qualifies; so does a turn still running, because it is about
      // to. The rail's mark says WHICH of the two, and the weight is what
      // survives a glance down a long sidebar — "it's a good indicator".
      // Not on the row you are sitting on: bold reads as "come back to this",
      // and you are already here.
      data-working={tab.status === 'working' && !isActiveTab ? 'true' : undefined}
      data-pressing={pressing ? 'true' : undefined}
      {...(!isEditing && !remote
        ? {
            onContextMenu: (e: React.MouseEvent) => {
              e.preventDefault();
              setMenu({ x: e.clientX, y: e.clientY });
            },
          }
        : {})}
      {...dropDnd}
    >
      {/* Leading mark — its OWN grid cell, not the first inline-flex child of
            the link. The row is a strict four-track grid
            (mark | name | meta | status), and the only way every status mark
            lands on one vertical line is if nothing in front of it is free to
            size itself. This cell is also the column a CHILD row's dot sits
            in, which is what gives the children one shared x. */}
      {chipCell}
      {remote ? (
        <Link
          to="/peer/$peerId/$tabId"
          params={{ peerId: remote.peerId, tabId: tab.id }}
          className="navtree-tab-link"
          draggable={false}
          onClick={(e) => {
            if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
            onNavigate?.();
          }}
        >
          <span className="navtree-tab-titleline">
            <span className="navtree-name-text" dir="auto">
              {tab.name}
            </span>
          </span>
        </Link>
      ) : isEditing ? (
        renameInput
      ) : (
        <Link
          to="/w/$wsSlug/t/$tabSlug"
          params={{ wsSlug: workspace.slug, tabSlug: tab.slug }}
          className="navtree-tab-link"
          // The row owns drag-to-reorder; don't let the anchor drag its URL.
          draggable={false}
          title={isActiveTab ? 'Double-click to rename' : rowTitle}
          onDoubleClick={
            isActiveTab
              ? (e) => {
                  e.preventDefault();
                  setEditing({ kind: 'tab', id: tab.id });
                }
              : undefined
          }
          {...pressHandlers}
          onClick={(e) => {
            // Long-press consumes the tap (opens the menu, not navigate).
            pressHandlers.onClick(e);
            if (e.defaultPrevented) return;
            if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
            onNavigate?.();
          }}
        >
          {/* Line one: the name, and the chip that qualifies it. */}
          <span className="navtree-tab-titleline">
            {/* dir="auto" on the TEXT, never on the row — see
                .navtree-name-text in NavTree.css for why alignment stays
                pinned left while direction follows the string.
                No `title` of its own any more: it would shadow the row's
                composed tooltip on exactly the part of the row you hover, and
                that tooltip already opens with the full name. */}
            <span className="navtree-name-text" dir="auto">
              {tab.name}
            </span>
          </span>
          {/* THE ROW IS ONE LINE — name only.
                The machine-written headline that used to sit here as line two
                is NOT deleted: it moved into the row's `title` (see `rowTitle`
                above) and it is shown in the `@` picker, which is where you are
                actually choosing between chats. On the rail it was a second
                line of dim text on every row that had one, and it made the list
                a paragraph to read rather than a column to scan — the rows
                changed height between one-line and two-line neighbours, so
                there was no rhythm to run an eye down. One line, one height,
                one glance; the sentence is a hover away. */}
        </Link>
      )}
      {/* ─── THE FUNNEL, AS A REAL ELEMENT ──────────────────────────────────
          The two concave fillets that flare the pane's surface into the active
          row. They lived in `::after` — and so does the tree elbow on a
          SUB-CHAT row, at higher specificity. An active sub-chat therefore got
          one box carrying half of each rule: the elbow's `left`/`top`/`width`
          over the fillet's `right`, `bottom: -18px` and radial gradients,
          which painted the blob hanging below and left of the row.
          Reported as "the active chat rounded indicator thing is bust".

          A row has two pseudo-elements and three decorations wanting them —
          `::before` is the state track and the child's trunk, `::after` is the
          elbow. The third one gets a node of its own rather than a fourth
          qualifier in a cascade that has already produced this bug twice (see
          the fillet comment in NavTree.css for the first). It renders only on
          the row you are in. */}
      {isActiveTab && variant === 'sidebar' && (
        <span className="navtree-tab-funnel" aria-hidden="true" />
      )}
      {/* THE PINNED EDGE, and it is a node for the SAME reason the funnel is:
          both pseudos of a tab row are spoken for — `::before` is StateChip's
          state track, `::after` is the sub-chat elbow — and styling either one
          from here has produced the same bug twice. Ownership, not geometry.
          It is a mark on the row's rim rather than an ink on its name because
          the name's colour already carries read-vs-unread; see NavTree.css. */}
      {tab.pinned && variant === 'sidebar' && (
        <span className="navtree-pin-edge" aria-hidden="true" />
      )}
      {/* ─── THE TRAILING RAIL — ONE CELL, ONE COLUMN ──────────────────────
          Everything a row says on its right, in one flex box, right-aligned,
          in a fixed order. It used to be TWO grid tracks — hover controls in
          one, the schedule in another — which meant the pin and the clock could
          not land on the same x no matter what: different tracks, different
          edges. Reported as horizontal "balagan", and it is exactly that: a pin
          at 550 and a clock at 597 down the same list.

          ORDER, left to right, never varies:
            workspace label · schedule · pin · archive
          Each is absent when it does not apply, and the box is right-aligned,
          so whatever a row does show ends flush against the state mark's track.
          Two rows showing different things still agree about where the rail
          begins on the right.

          WHY THE PIN AND THE ARCHIVE SIT TOGETHER NOW: they are both buttons on
          the same row, and the only thing that ever separated them was which
          grid track they happened to be in. What distinguishes them is not
          position but PERSISTENCE — a pin is a state you set and keeps its
          width always; an archive is a control you reach for and has none until
          you do. That rule is in the CSS, where it belongs, instead of being
          smuggled in as a layout fact.

          Touch renders no buttons: the sheet's pin, mark-unread and close live
          under the row, behind a left swipe. */}
      {!isEditing ? (
        <span className="navtree-tab-rail">
          {workspaceLabel ? (
            <span className="navtree-tab-ws" dir="auto" aria-hidden="true">
              {workspaceLabel}
            </span>
          ) : null}
          {/* THE SCHEDULE YIELDS. A chat with live workers has something more
              urgent to say than when its cron next fires, and both will not
              fit beside a name on a 240px row — measured, the name drops to
              55px and `Orbit Builder` truncates. The time is still on the
              row's own title. Only on a row that HAS sub-chats: a chat
              without them keeps its `◷ 09:00` exactly as before. */}
          <OwnerMarks tab={tab} {...(remote ? { peer: remote.owners } : {})} />
          {tab.crons ? <CronMark tab={tab} /> : null}
          {/* ONE control, and it opens the menu that already had everything.
              See TabRowAffordances.menuButton for the measurement that
              collapsed the pin and the archive into it. Keyboard reaches it by
              tab — the rail reveals via :where(:root[data-kbd]) :focus-within
              (lib/keyboard-modality) — and touch never renders it, using
              long-press instead. */}
          {affords.menuButton && !remote ? (
            <button
              type="button"
              className="navtree-close navtree-rowmenu"
              onClick={(e) => {
                e.stopPropagation();
                e.preventDefault();
                const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
                setMenu({ x: r.right, y: r.bottom });
              }}
              title="Chat actions"
              aria-label={`Actions for ${tab.name}`}
              aria-haspopup="menu"
            >
              <SvgRowMenu />
            </button>
          ) : null}
        </span>
      ) : null}
      {/* The state mark — the LAST track, so nothing in front of it can push
            it off the row's right edge. Rendered on the ACTIVE row too, and
            deliberately: agent panes work quietly for minutes on their chat
            face, and the one chat whose progress you are actually waiting on
            must not be the single row that goes dark.
            IT IS ALWAYS THIS ROW'S OWN STATE, and it is always drawn. It was
            suppressed while a shut group's pill was present, back when the
            pill carried `rollupStatus` — the parent's state folded together
            with its children's. That made one object speak for two subjects
            and produced a pill whose dot said `working` (the parent) beside a
            title saying `1 ready` (the child). The pill answers for the
            workers now; this answers for the chat, and the two no longer
            overlap. */}
      {!isEditing && <RowMark status={tab.status} unread={tab.unread === true} />}
      {overlays}
    </div>
  );

  // Desktop renders the row bare and keeps its hover-revealed controls — a
  // mouse has hover, so there is nothing to fix there and a gesture would only
  // be in the way.
  return row;
}

/**
 * A × that ASKS, in place.
 *
 * Closing a workspace cascade-kills every tab and pane under it, so it cannot
 * be a single click on a 20px glyph that sits two pixels from "new chat". It
 * used to be guarded by `window.confirm`, which bought the guarantee on
 * desktop and NOTHING on the sheet — the dialog is a silent no-op in an
 * installed iOS PWA, so the surface driven by a thumb was the unguarded one.
 *
 * So the question lives in the button: one click arms it (red, and the
 * tooltip/label say what the next click does), the second click acts. It
 * disarms on a timer, on leaving the row, and on blur — a button left armed
 * behind you is the trap this is supposed to prevent.
 *
 * Same shape as the sheet's swipe tray, which has always armed its destructive
 * action rather than opening anything.
 */
function ArmedClose({
  title,
  armedTitle,
  label,
  armedLabel,
  onConfirm,
}: {
  title: string;
  armedTitle: string;
  label: string;
  armedLabel: string;
  onConfirm: (e: React.MouseEvent) => void;
}) {
  const { armed, press, disarm } = useArmed();
  return (
    <button
      type="button"
      className={`navtree-close${armed ? ' -armed' : ''}`}
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        if (press()) onConfirm(e);
      }}
      onMouseLeave={disarm}
      onBlur={disarm}
      title={armed ? armedTitle : title}
      aria-label={armed ? armedLabel : label}
      aria-pressed={armed}
    >
      <SvgClose size={13} />
    </button>
  );
}

/**
 * Portal target for the row overlays.
 *
 * The menu and the icon picker are viewport-positioned (`position: fixed`),
 * and they are rendered as children of a nav ROW. On the sheet that row is
 * wrapped in a SwipeRow whose face always carries a `transform` — a
 * transformed element becomes the containing block for its fixed descendants,
 * and the swipe shell's `overflow: hidden` then clips them to one 46px row.
 * Measured: `fixed; inset: 0` resolved to the row's own box. Portalling to
 * <body> puts them back in the viewport's coordinate space, which is what
 * their arithmetic above already assumes.
 */
function Overlay({ children }: { children: React.ReactNode }) {
  return createPortal(children, document.body);
}

/** One row in a NavContextMenu. With `submenu`, the row opens a flyout of
 *  child rows on hover instead of acting on click. With `confirm`, the row
 *  ARMS on first click and acts on the second — see NavContextMenu. */
export interface MenuItem {
  label: string;
  onSelect?: () => void;
  danger?: boolean;
  /** The armed label — what the row says once it is one click from doing
   *  something irreversible. Replaces `window.confirm`, which took the whole
   *  window for a decision about a 20px row, could not be styled, and is a
   *  silent no-op in the iOS PWA (which is why the sheet's destructive rows
   *  had no confirmation AT ALL). State in the row that asked means the two
   *  surfaces can finally behave the same way. */
  confirm?: string;
  submenu?: { label: string; onSelect: () => void }[];
}

/**
 * Cursor-anchored context menu for a nav row (desktop right-click), used by
 * both tab and workspace rows. A full-viewport backdrop catches the
 * outside-click / right-click-elsewhere dismissal; Escape also closes. Kept
 * inside NavTree since it's the only consumer and shares its chrome tokens.
 */
export function NavContextMenu({
  x,
  y,
  items,
  onDismiss,
  touch = false,
  alignEnd = false,
}: {
  x: number;
  y: number;
  items: MenuItem[];
  onDismiss: () => void;
  /** Thumb-sized rows (44px) — for a menu opened by a tap on the sheet. */
  touch?: boolean;
  /** `x` is the menu's RIGHT edge rather than its left: it opens from a
   *  button at the end of a row and must not run off the screen's edge. */
  alignEnd?: boolean;
}) {
  const [openSub, setOpenSub] = useState<string | null>(null);
  // At most one row is armed, and arming one disarms the other: two live
  // "click again" rows in a six-row menu is a trap, not a safeguard.
  const [armed, setArmed] = useState<string | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  // Backdrop mousedown already covers outside-click; the hook adds Escape
  // and keeps this menu on the ONE shared dismissal implementation.
  useDismissable(true, menuRef, onDismiss);
  // Clamp so the menu never spills past the viewport edge (approx size —
  // exact enough to keep all items reachable near the bottom/right).
  const MENU_W = 200;
  const MENU_H = 44 + items.length * (touch ? 44 : 34);
  const left = Math.max(4, Math.min(alignEnd ? x - MENU_W : x, window.innerWidth - MENU_W - 4));
  const top = Math.max(4, Math.min(y, window.innerHeight - MENU_H - 4));
  // Flyout side: open to the left when the menu sits in the right half of the
  // viewport, so the submenu doesn't run off-screen.
  const flyoutLeft = left > window.innerWidth / 2;
  return (
    <Overlay>
      <div
        className="navtree-menu-backdrop"
        onMouseDown={onDismiss}
        onContextMenu={(e) => {
          e.preventDefault();
          onDismiss();
        }}
      >
        <div
          ref={menuRef}
          className={touch ? 'navtree-menu -touch' : 'navtree-menu'}
          style={{ left, top }}
          onMouseDown={(e) => e.stopPropagation()}
          role="menu"
        >
          {items.map((it) =>
            it.submenu ? (
              <div
                key={it.label}
                className="navtree-menu-sub"
                onMouseEnter={() => setOpenSub(it.label)}
                onMouseLeave={() => setOpenSub(null)}
              >
                <button
                  type="button"
                  className="navtree-menu-item navtree-menu-item-parent"
                  role="menuitem"
                  aria-haspopup="menu"
                  aria-expanded={openSub === it.label}
                  onClick={() => setOpenSub((cur) => (cur === it.label ? null : it.label))}
                >
                  <span>{it.label}</span>
                  <span className="navtree-menu-caret" aria-hidden="true">
                    ›
                  </span>
                </button>
                {openSub === it.label && (
                  <div className={`navtree-submenu${flyoutLeft ? ' -left' : ''}`} role="menu">
                    {it.submenu.map((sub) => (
                      <button
                        key={sub.label}
                        type="button"
                        className="navtree-menu-item"
                        role="menuitem"
                        onClick={() => {
                          onDismiss();
                          sub.onSelect();
                        }}
                      >
                        {sub.label}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            ) : (
              <button
                key={it.label}
                type="button"
                className={`navtree-menu-item${it.danger ? ' -danger' : ''}${
                  armed === it.label ? ' -armed' : ''
                }`}
                role="menuitem"
                // The armed row is the menu's current question, so it says so
                // for a screen reader too — otherwise the second click is an
                // unannounced change of meaning.
                {...(it.confirm ? { 'aria-pressed': armed === it.label } : {})}
                onClick={() => {
                  // FIRST click on a confirming row arms it and keeps the menu
                  // open. Nothing has happened yet, and the row now says what
                  // the second click will do.
                  if (it.confirm && armed !== it.label) {
                    setArmed(it.label);
                    return;
                  }
                  onDismiss();
                  it.onSelect?.();
                }}
                // Moving to ANOTHER row disarms: a menu you have moved on in
                // is a menu you are no longer answering.
                onMouseEnter={() => {
                  if (armed && armed !== it.label) setArmed(null);
                }}
              >
                {armed === it.label ? (it.confirm ?? it.label) : it.label}
              </button>
            ),
          )}
        </div>
      </div>
    </Overlay>
  );
}

/**
 * Anchor-positioned emoji picker (full searchable emoji-mart keyboard).
 * Same backdrop dismissal contract as NavContextMenu (outside-click /
 * right-click / Escape). Picking an emoji calls onPick and closes.
 */
function IconPicker({
  x,
  y,
  onPick,
  onDismiss,
}: {
  x: number;
  y: number;
  onPick: (icon: string) => void;
  onDismiss: () => void;
}) {
  const pickerRef = useRef<HTMLDivElement>(null);
  useDismissable(true, pickerRef, onDismiss);
  // emoji-mart's default picker is ~352×435; clamp so it stays on-screen.
  const W = 360;
  const H = 440;
  const left = Math.max(4, Math.min(x, window.innerWidth - W - 4));
  const top = Math.max(4, Math.min(y, window.innerHeight - H - 4));
  return (
    <Overlay>
      <div
        className="navtree-menu-backdrop"
        onMouseDown={onDismiss}
        onContextMenu={(e) => {
          e.preventDefault();
          onDismiss();
        }}
      >
        <div
          ref={pickerRef}
          className="navtree-emoji-popover"
          style={{ left, top }}
          onMouseDown={(e) => e.stopPropagation()}
        >
          <Suspense fallback={<div className="navtree-emoji-loading">Loading…</div>}>
            <EmojiMartPicker theme={pickerTheme()} onPick={onPick} />
          </Suspense>
        </div>
      </div>
    </Overlay>
  );
}

function RenameInput({
  initial,
  onCommit,
  onCancel,
}: {
  initial: string;
  onCommit: (name: string) => void;
  onCancel: () => void;
}) {
  const [draft, setDraft] = useState(initial);
  const ref = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  return (
    <input
      ref={ref}
      className="navtree-rename"
      value={draft}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={() => onCommit(draft.trim())}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          onCommit(draft.trim());
        } else if (e.key === 'Escape') {
          e.preventDefault();
          onCancel();
        }
      }}
    />
  );
}

/**
 * Pin glyph — a classic push-pin, outlined when the tab is unpinned (an
 * offer) and filled when pinned (a state). Same silhouette either way, so
 * toggling reads as one control changing rather than two different icons.
 */
function SvgPin({ size = 12, filled = false }: { size?: number; filled?: boolean }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" aria-hidden="true">
      <path
        d="M9.5 1.8 14.2 6.5l-1.6.5a2 2 0 0 0-1 .6l-1.9 2.2.6 1.3-1 1L4 7.7l1-1 1.3.6 2.2-1.9a2 2 0 0 0 .6-1l.4-1.6ZM6.9 9.1 3.2 12.8"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
        fill={filled ? 'currentColor' : 'none'}
        fillOpacity={filled ? 0.35 : 0}
      />
    </svg>
  );
}

/** Horizontal ellipsis — the universal "more actions here" mark. Used on the
 *  mobile sheet, where the row's actions can't hide behind a hover or a
 *  gesture and need a control you can simply see and tap. */

/**
 * ARCHIVE — a box with a lid. Reported: "the archive icon can easily be clicked
 * thinking it's the pin."
 *
 * The previous glyph was an arrow going down into a tray, and the note here
 * argued against the box because "at 13px the lid and body collapse into two
 * stacked bars and it reads as a hamburger". That was true of THAT box: two
 * outlined bars of equal weight, at 13px. The fix is not to avoid the shape,
 * it is to draw it so the two parts cannot read as equals — a FILLED lid sitting
 * on an outlined body, with a handle notch in the middle. Filled-on-outline is
 * legible at this size in a way outline-on-outline is not.
 *
 * And the shape has to be maximally unlike a PIN, because that is the actual
 * complaint: the pin is a thin diagonal needle, so the archive is a wide
 * horizontal solid. Two marks that differ in weight, axis and silhouette do not
 * get confused for each other at a glance — which the old pair, both thin
 * strokes of the same colour two pixels apart, demonstrably did.
 */
function SvgArchive({ size = 15 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {/* The LID: solid, full width, unmistakably the heavy part. */}
      <rect x="1.75" y="2.75" width="12.5" height="3.25" rx="1" fill="currentColor" stroke="none" />
      {/* The BODY: outlined, narrower, clearly hanging under the lid. */}
      <path d="M3 6.75v5.5a1.25 1.25 0 0 0 1.25 1.25h7.5A1.25 1.25 0 0 0 13 12.25v-5.5" />
      {/* The HANDLE: the detail that stops the two edges reading as bars. */}
      <path d="M6.5 9.25h3" />
    </svg>
  );
}

function SvgChevronRight() {
  return (
    <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
      <path
        d="M3 2 L7 5 L3 8"
        stroke="currentColor"
        strokeWidth="1.5"
        fill="none"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/* ─── The sheet bar's three glyphs ───────────────────────────────────────
   Same 1.8px lucide-ish geometry as the rest of the nav's icons, so the bar
   reads as one set rather than three borrowed marks. */

function SvgCaret({ open }: { open: boolean }) {
  return (
    <svg
      className="navtree-bar-caret"
      data-open={open ? 'true' : undefined}
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="m6 9 6 6 6-6" />
    </svg>
  );
}

function SvgSearchGlyph({ size = 19 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="11" cy="11" r="7" />
      <path d="m20 20-3.2-3.2" />
    </svg>
  );
}

function SvgPlus({ size = 19 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M12 5v14M5 12h14" />
    </svg>
  );
}

/** "More" — three dots on one line, at the sheet's 15px glyph size. Filled
 *  dots rather than a stroke, so they hold their weight next to the "+". */
function SvgMore() {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <circle cx="3.2" cy="8" r="1.3" />
      <circle cx="8" cy="8" r="1.3" />
      <circle cx="12.8" cy="8" r="1.3" />
    </svg>
  );
}
