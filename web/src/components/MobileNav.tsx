import type { PaneStatus, Tab, Workspace } from '@muxpad/shared';
import { Link, useNavigate, useRouter, useRouterState } from '@tanstack/react-router';
import {
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { flushSync } from 'react-dom';
import { CHAT_SECTIONS, type ChatSection, activityChats, unreadChats } from '../lib/chat-sections';
import { trackKeyboardInset } from '../lib/keyboard-inset';
import { CHAT_LIST_PATH, backToList, trackListEntry } from '../lib/mobile-nav';
import {
  readSection,
  requestSearchFocus,
  subscribeSection,
  takeSearchFocus,
  writeSection,
} from '../lib/mobile-section';
import { toSearchableTabs } from '../lib/nav-search';
import { isListDestination } from '../lib/shell-routes';
import { tabRowActions } from '../lib/tab-row-actions';
import { useAllChats } from '../lib/use-all-chats';
import { useUnreadCorpus } from '../lib/use-unread';
import { useTabs } from '../tabs';
import { useDocumentTitle } from '../use-document-title';
import { useWorkspaces, visibleWorkspaces } from '../workspaces';
import { Brand } from './Brand';
import { PreviewList, type SwipeAction } from './ChatPreviewList';
import { ChatSearch } from './CommandPalette';
import { NavGlyph } from './NavGlyphs';
import { NavContextMenu, NavTree, createHouseTab } from './NavTree';
import { SettingsMenu } from './SettingsMenu';
import { StatusMark } from './StatusMark';
import './MobileNav.css';

/** Activity's swipe tray: Read/Unread only — see ChatPreviewList's `swipe`. */
const ACTIVITY_SWIPE: readonly SwipeAction[] = ['unread'];

/**
 * THE LIST, on a phone: the root of the mobile layout. See lib/mobile-nav for
 * why it is a route and not a panel.
 *
 * ONE header row (muxpad, new chat, settings), the section's content, and a
 * BOTTOM tab bar — Home · Activity · Cards · Search — the way Slack's mobile
 * app switches Home · DMs · Mentions/Activity (the references are on the
 * published mobile-nav page). Bottom, not a row under the header: that is
 * where Slack puts it, where a thumb is, and it costs the list no row at the
 * top.
 *
 * MOUNTED ONCE AND KEPT. AppLayout renders this beside the workspace hosts and
 * only HIDES it while you are in a chat; each section is kept the same way
 * once visited, so switching tabs and going into a chat and back lose nothing
 * — not the expanded workspaces, not a typed search, not a scroll position.
 * The scroll needs one more step than "stay mounted": `hidden` is
 * `display: none`, and a scroller loses its offset when its box goes away, so
 * each section records its offset and gets it back (KeptScroll).
 */
export function MobileChatList({
  visible,
  activeWorkspaceSlug,
  activeTabSlug,
}: {
  visible: boolean;
  activeWorkspaceSlug: string;
  activeTabSlug: string | null;
}) {
  const [section, setSection] = useState<ChatSection>(readSection);
  const listRef = useRef<HTMLDivElement>(null);
  const [visited, setVisited] = useState<ReadonlySet<ChatSection>>(() => new Set([section]));
  const searchInput = useRef<HTMLInputElement>(null);
  const groups = useAllChats();
  const corpus = useMemo(
    () =>
      toSearchableTabs(
        groups.map((g) => ({
          id: g.workspace.id,
          slug: g.workspace.slug,
          name: g.workspace.name,
          tabs: g.tabs,
        })),
      ),
    [groups],
  );
  // Unread is the inbox (finished chats included), not the live corpus.
  const unreadCorpus = useUnreadCorpus();
  const unread = useMemo(() => unreadChats(unreadCorpus), [unreadCorpus]);
  const activity = useMemo(() => activityChats(corpus), [corpus]);

  // The chat's ribbon writes the section and comes here; this list may have
  // been mounted since long before that. See subscribeSection.
  useEffect(
    () =>
      subscribeSection((next) => {
        setSection(next);
        setVisited((v) => (v.has(next) ? v : new Set([...v, next])));
      }),
    [],
  );

  const pick = (next: ChatSection) => {
    const show = () => {
      setSection(next);
      setVisited((v) => (v.has(next) ? v : new Set([...v, next])));
    };
    // flushSync ONLY FOR SEARCH, and only because iOS raises the keyboard for
    // a focus() made inside the tap that asked for it — the palette's button
    // does the same. Every tap used to take it, which is a synchronous flush
    // of the WHOLE pending render queue before the browser may paint: on this
    // machine 27–35 ms, but the phone also has a kept-mounted chat pane, a
    // live socket and whatever a working agent is streaming in it, and none of
    // that can yield while the flush runs. Reported as "clicking activity in
    // unread can take multiple seconds until it responds, at least on mobile".
    // The other three taps have nothing to focus, so they are ordinary state:
    // React batches them and can yield.
    if (next === 'search') {
      flushSync(show);
      searchInput.current?.focus();
    } else {
      show();
    }
    writeSection(next);
  };

  /**
   * HOW FAR THE KEYBOARD REACHES INTO THE LIST — for the search results.
   *
   * The results scroller is sized in LAYOUT viewport units, and on iOS (and
   * Chrome since 108) the layout viewport does not shrink when the keyboard
   * opens — only `visualViewport` does. So the scroller's content fits inside
   * its full-screen height, it has NO OVERFLOW, and the rows below the
   * keyboard line are not merely off-screen: they are unreachable, because
   * there is nothing to scroll. Measured on the OLD drop-down sheet at
   * 390×844 with a one-character query: 5 of 12 results hidden,
   * `scrollHeight === clientHeight`. The sheet capped itself by the visual
   * viewport (lib/sheet-viewport, deleted with it); search moved into this
   * full-height list and that sizing did not come with it. Found by review.
   *
   * The inset is reserved as padding under the results instead of capping the
   * box, which restores the overflow and lets the scroller do the rest. The
   * tracker is the chat composer's — same signal, same re-assert discipline,
   * including the invariant that nothing focused means no keyboard.
   */
  useEffect(() => {
    const el = listRef.current;
    if (!visible || !el) return;
    return trackKeyboardInset(el, { viewport: window.visualViewport ?? null });
  }, [visible]);

  const shown = (s: ChatSection) => visible && section === s;

  // ARRIVING on search from a chat or a page — the other bar asked for it
  // inside its tap (requestSearchFocus) and is holding the keyboard on a
  // proxy. Layout effect: the input is on screen in this commit, and handing
  // focus over before paint means no frame without a focused field.
  const searchShown = shown('search');
  useLayoutEffect(() => {
    if (searchShown) takeSearchFocus(searchInput.current);
  }, [searchShown]);

  return (
    <div className="mobile-chat-list" ref={listRef} hidden={!visible} aria-hidden={!visible}>
      {visible && <ListTitle />}
      <ListHeader />
      <div className="mcl-body">
        <KeptScroll visible={shown('home')} selector=".navtree-scroll" centerActive={true}>
          <NavTree
            variant="sheet"
            activeWorkspaceSlug={activeWorkspaceSlug}
            activeTabSlug={activeTabSlug}
            hideBar={true}
          />
        </KeptScroll>
        {visited.has('activity') && (
          <KeptScroll visible={shown('activity')} selector=".mcl-scroll">
            {/* UNREAD, PINNED. It was a tab of its own; now it is the head
                of this list, in a block of its own, and its count rides on
                this tab's icon. Recent follows underneath, as before. */}
            <PreviewList
              rows={activity}
              pinned={unread}
              active={shown('activity')}
              swipe={ACTIVITY_SWIPE}
              empty={<CaughtUp />}
            />
          </KeptScroll>
        )}
        {visited.has('search') && (
          <KeptScroll visible={shown('search')} selector=".cmdk-results">
            <div className="mcl-search">
              <ChatSearch
                inputRef={searchInput}
                autoFocus={false}
                hint={false}
                cursor={false}
                onDone={() => {}}
                onEscape={() => searchInput.current?.blur()}
              />
            </div>
          </KeptScroll>
        )}
      </div>
      <SectionBar section={section} unread={unread.length} onPick={pick} />
    </div>
  );
}

/**
 * A section's box, kept mounted while hidden, that remembers where its
 * scroller was. Scroll does not bubble; capture does. Recorded only while
 * visible — the reset to 0 that `display: none` causes must not overwrite the
 * real offset — and put back on the way in, before paint.
 */
function KeptScroll({
  visible,
  selector,
  centerActive = false,
  children,
}: {
  visible: boolean;
  selector: string;
  /** Home's first showing starts on the chat you are in, not at the top. */
  centerActive?: boolean;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const saved = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (!visible) return;
    const scroller = ref.current?.querySelector<HTMLElement>(selector);
    if (!scroller) return;
    if (saved.current !== null) {
      scroller.scrollTop = saved.current;
      return;
    }
    if (!centerActive) return;
    const here =
      scroller.querySelector('.navtree-tab-row[data-active="true"]') ??
      scroller.querySelector('[data-active="true"]');
    here?.scrollIntoView?.({ block: 'center', behavior: 'auto' });
  }, [visible, selector, centerActive]);
  return (
    <div
      className="mcl-section"
      ref={ref}
      hidden={!visible}
      onScrollCapture={(e) => {
        const t = e.target as HTMLElement;
        if (visible && t.matches(selector)) saved.current = t.scrollTop;
      }}
    >
      {children}
    </div>
  );
}

/** The good case, and it reads like one: Slack's "You're all caught up". */
function CaughtUp() {
  return (
    <div className="mcl-empty">
      <svg width="40" height="40" viewBox="0 0 40 40" aria-hidden="true">
        <circle cx="20" cy="20" r="18" fill="none" stroke="currentColor" strokeWidth="2" />
        <path
          d="M12.5 20.5 L18 26 L28 15"
          stroke="currentColor"
          strokeWidth="2.4"
          fill="none"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
      <p className="mcl-empty-title">You’re all caught up</p>
      <p className="mcl-empty-sub">Nothing unread, and nothing recent yet.</p>
    </div>
  );
}

/**
 * THE BAR'S OWN ORDER: the destinations, then Cards, then Search.
 *
 * Derived from CHAT_SECTIONS rather than retyped, so a new section appears on
 * the bar by being added in one place — and `search` is named once, here, as
 * the thing that goes last.
 */
const BAR_SECTIONS: readonly ChatSection[] = CHAT_SECTIONS.filter((s) => s !== 'search');
const TAIL_SECTIONS: readonly ChatSection[] = CHAT_SECTIONS.filter((s) => s === 'search');

const SECTION_LABEL: Record<ChatSection, string> = {
  home: 'Home',
  activity: 'Activity',
  search: 'Search',
};

/**
 * THE SWITCHER, FOR A CHAT RATHER THAN THE LIST.
 *
 * "Maintain the bottom ribbon bar in chat windows as well, not just in the
 * chat list." The bar lived inside MobileChatList, so stepping into a chat
 * took the app's whole navigation off the screen and the only way anywhere
 * was the back button — one destination, via a detour through the list.
 *
 * The section lives in sessionStorage (readSection/writeSection), which is
 * what makes this possible without lifting state: this bar records the
 * section and navigates to the list, and the list reads it on mount and opens
 * there. One source of truth, two renderers, no prop drilling through
 * AppLayout.
 *
 * The CURRENT section stays marked while you are in a chat — you came from
 * somewhere and that is where Back goes, which is how Slack behaves when you
 * open a conversation from a tab.
 */
export function MobileChatSectionBar({ onLeave }: { onLeave: () => void }) {
  const corpus = useUnreadCorpus();
  const pathname = useRouterState({ select: (st) => st.location.pathname });
  // NO SECTION IS CURRENT ON A PAGE. The bar marks the stored section so a
  // chat still shows where you came from — but on /cards the Cards LINK is
  // itself aria-current="page" via activeProps, and the stored section marked
  // Home at the same time. Two entries claiming to be the current page is a
  // lie to a screen reader and a confusion to everyone else; the page route
  // owns the mark. Found by review, confirmed in the browser.
  const onPage = isListDestination(pathname);
  const onCards = /^\/cards(\/|$)/.test(pathname);
  const section = onPage ? null : readSection();
  return (
    <SectionBar
      section={section}
      onCards={onCards}
      unread={unreadChats(corpus).length}
      onPick={(next) => {
        // Inside the tap, BEFORE the walk back: the only moment iOS will raise
        // the keyboard. See requestSearchFocus.
        if (next === 'search') requestSearchFocus();
        writeSection(next);
        // BACK TO THE LIST, NOT A SECOND COPY OF IT. Pushing /chats from a
        // chat made the stack list → chat → list, so the OS back gesture on
        // what looks like the root dived into the chat you just left. This is
        // the same walk the header's back button takes (useBackToList), which
        // is the only thing that knows where the list's own entry is.
        onLeave();
      }}
    />
  );
}

/** The switcher. Bottom of the screen, icon over label, as Slack's is. */
function SectionBar({
  section,
  onCards = false,
  unread,
  onPick,
}: {
  /** Null when a destination PAGE owns the current mark — see
   *  MobileChatSectionBar. */
  section: ChatSection | null;
  onCards?: boolean;
  unread: number;
  onPick: (s: ChatSection) => void;
}) {
  return (
    <nav
      className="mcl-tabs"
      aria-label="Sections"
      // ─── A TAP HERE MUST NOT BE SPENT DISMISSING THE KEYBOARD ──────────
      //
      // "Bottom bar doesn't always respond to taps", and `always` is the
      // tell: it responds fine until a software keyboard is up, which on
      // this surface means you were in Search and reached for another tab.
      // The tabs are real buttons, so pressing one TAKES FOCUS — and on iOS
      // that focus change is the keyboard dismissing, so the tap pays for
      // the dismissal instead of the switch.
      //
      // Refusing the default here refuses only the focus move; the click
      // still fires and the section still switches. Nothing on this bar
      // wants focus afterwards — you are leaving for another view.
      onMouseDown={(e) => e.preventDefault()}
    >
      {/* ─── THE ORDER, AND WHY SEARCH IS LAST ──────────────────────────
          Asked for directly: Cards and Search swap places. Search goes to the
          far end because it is the one entry that is not a destination — it
          raises a keyboard and takes over the view — and the destinations
          read better unbroken. The sections are still declared in
          CHAT_SECTIONS order; only this bar reorders, because the union's
          order means nothing to anything else. */}
      {BAR_SECTIONS.map((s) => (
        <button
          key={s}
          type="button"
          className="mcl-tab"
          aria-current={s === section ? 'page' : undefined}
          onClick={() => onPick(s)}
        >
          <span className="mcl-tab-icon">
            <SectionIcon section={s} filled={s === section} />
            {/* THE UNREAD COUNT, ON ACTIVITY — Unread's tab is gone, but
                "is anything waiting for me" must still be answered without
                opening anything. */}
            {s === 'activity' && unread > 0 && (
              <span className="mcl-tab-badge" aria-label={`${unread} unread`}>
                {unread > 99 ? '99+' : unread}
              </span>
            )}
          </span>
          <span className="mcl-tab-label">{SECTION_LABEL[s]}</span>
        </button>
      ))}
      {/* Cards sits between the destinations and Search — see BAR_SECTIONS. */}
      {/* ─── CARDS, AND WHY IT IS NOT A SECTION ──────────────────────────
          The sections switch which VIEW this list is showing; the URL does not
          change and `ChatSection` is their union. Cards is a PAGE at /cards, so
          putting it in that union would mean every switch over a section having
          to handle a value that is not one.
          It is a <Link> for the same reason the desktop rail's page entries
          are: a real href gives long-press "open in new tab" and the browser's
          own affordances, with no handler to write. */}
      <Link className="mcl-tab" to="/cards" activeProps={{ 'aria-current': 'page' }}>
        <span className="mcl-tab-icon">
          <NavGlyph name="cards" size={24} weight={onCards ? 2.6 : 2} className="mcl-tab-glyph" />
        </span>
        <span className="mcl-tab-label">Cards</span>
      </Link>
      {TAIL_SECTIONS.map((s) => (
        <button
          key={s}
          type="button"
          className="mcl-tab"
          aria-current={s === section ? 'page' : undefined}
          onClick={() => onPick(s)}
        >
          <span className="mcl-tab-icon">
            <SectionIcon section={s} filled={s === section} />
          </span>
          <span className="mcl-tab-label">{SECTION_LABEL[s]}</span>
        </button>
      ))}
    </nav>
  );
}

/**
 * The bar's glyphs are the DESKTOP RIBBON'S drawings (NavGlyphs) — "copy the
 * ribbon icon design from the desktop app to the mobile app" — so Home and
 * Activity are the same glyphs in both places, and Search is drawn into the
 * same family. The bar keeps its own scale and arrangement.
 *
 * The current tab used to FILL its glyph. The ribbon's set is a line set and
 * has no filled forms (a filled pulse is a scribble, a filled tray loses its
 * slot), so the current tab says so in WEIGHT instead — a heavier stroke —
 * beside the label's ink and the colour it already had.
 */
function SectionIcon({ section, filled }: { section: ChatSection; filled: boolean }) {
  return <NavGlyph name={section} size={24} weight={filled ? 2.6 : 2} className="mcl-tab-glyph" />;
}

/**
 * THE LIST'S HEADER — ONE ROW, the way Slack heads its mobile list with the
 * workspace's mark and name and puts compose beside it. It says muxpad, and
 * carries the two things that belong to the app rather than to a chat: a new
 * chat, and settings. AppLayout renders no bar above it on the list, so this
 * IS the top bar — one row of chrome, as before.
 *
 * Search is not here: it is a tab of its own in the bar at the bottom.
 */
function ListHeader() {
  return (
    <header className="mcl-head">
      <Brand asLink={false} responsive={false} markOnly={true} />
      <span className="mcl-head-title">muxpad</span>
      <NewChatButton />
      <SettingsMenu />
    </header>
  );
}

/**
 * "+" — a new chat. It ASKS where when there is a choice: the list shows every
 * workspace, so a single button that silently picked one would be the guess
 * this navigator was redesigned to stop making (see SheetRail). With one
 * workspace there is nothing to ask.
 */
function NewChatButton() {
  const navigate = useNavigate();
  const { workspaces: all } = useWorkspaces();
  const workspaces = visibleWorkspaces(all);
  const [menuAt, setMenuAt] = useState<{ x: number; y: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const create = async (w: Workspace) => {
    if (busy) return;
    setBusy(true);
    try {
      await createHouseTab(w, navigate);
    } catch (err) {
      console.error('createTab failed', err);
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <button
        type="button"
        className="mcl-head-icon"
        aria-label="New chat"
        title="New chat"
        disabled={busy || workspaces.length === 0}
        onClick={(e) => {
          const only = workspaces.length === 1 ? workspaces[0] : undefined;
          if (only) {
            void create(only);
            return;
          }
          const r = e.currentTarget.getBoundingClientRect();
          setMenuAt({ x: r.right, y: r.bottom + 4 });
        }}
      >
        <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true">
          <path
            d="M10 4v12M4 10h12"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            fill="none"
          />
        </svg>
      </button>
      {menuAt && (
        <NavContextMenu
          x={menuAt.x}
          y={menuAt.y}
          touch={true}
          alignEnd={true}
          onDismiss={() => setMenuAt(null)}
          items={workspaces.map((w) => ({
            label: `New chat in ${w.name}`,
            onSelect: () => void create(w),
          }))}
        />
      )}
    </>
  );
}

function ListTitle() {
  useDocumentTitle('Chats · muxpad');
  return null;
}

/**
 * The record of where the list sits in history, kept for the header's back
 * button. Called from AppLayout, which is mounted on every route, so it sees
 * every location — including the ones where no back button is on screen.
 */
export function useBackToList(): () => void {
  const router = useRouter();
  const navigate = useNavigate();
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const index = useRouterState({
    select: (s) => (s.location.state as { __TSR_index?: number }).__TSR_index ?? 0,
  });
  const listIndex = useRef<number | null>(null);
  useEffect(() => {
    listIndex.current = trackListEntry(listIndex.current, pathname, index);
  }, [pathname, index]);
  return useCallback(() => {
    // `history.length` counts this entry too, so the entries behind it are
    // one fewer. See backToList: this is the bound that keeps the walk inside
    // the app even if the router's index has drifted.
    const plan = backToList(listIndex.current, index, Math.max(0, window.history.length - 1));
    if (plan.kind === 'go') router.history.go(plan.delta);
    else void navigate({ to: CHAT_LIST_PATH, replace: true });
  }, [router, navigate, index]);
}

/**
 * The second level's header: back, the chat's state, its name. Lives IN the
 * top bar rather than as a row under it; the bar's other occupants (the
 * terminal face slot and settings) follow it.
 */
/**
 * ── MARK UNREAD, FROM INSIDE THE CHAT ───────────────────────────────────
 *
 * Asked for as: "I'm on the unread list, I click into a chat, I click back,
 * and then I don't have an easy way to mark as unread." The mark existed in
 * three places and all three were on a ROW — the desktop context menu, the
 * long-press menu, the swipe tray — so the one moment you want it, having
 * just read something you are not ready to deal with, was the one moment you
 * could not reach it.
 *
 * ── AND IT HAS TO LEAVE, WHICH IS NOT A SHORTCUT ───────────────────────
 *
 * Marking and STAYING cannot work, and the reason is in lib/tab-unread: the
 * chat you are looking at is being marked seen continuously while you look
 * at it (TabView acks on a 300ms debounce, re-armed by every pane event), so
 * a mark applied in place survives until the next thing the agent does and
 * then quietly disappears. A button whose effect expires on a timer is worse
 * than no button.
 *
 * So this is one action — mark it and go back to the list — which is also
 * what Slack's "Mark unread" does from inside a conversation, and what the
 * request literally describes. The navigation goes FIRST: leaving tears down
 * the ack effect and cancels its pending debounce, so the write lands with
 * nothing left to undo it. The other order races.
 *
 * It is not a toggle. Inside the chat the mark is always "off" (you are
 * reading it), so there is no second state for the button to show, and
 * undoing it is the thing you already know how to do: open the chat again.
 */
function MarkUnreadAndLeave({
  workspaceId,
  tab,
  onLeave,
}: { workspaceId: string; tab: Tab; onLeave: () => void }) {
  const actions = useMemo(() => tabRowActions({ id: workspaceId }), [workspaceId]);
  return (
    <button
      type="button"
      className="mobile-chat-unread"
      aria-label={`Mark ${tab.name} unread and go back`}
      title="Mark unread"
      onClick={() => {
        onLeave();
        actions.setUnread(tab, true);
      }}
    >
      {/* ── THE SAME GLYPH THE UNREAD TAB USES, OVER A SMALL LABEL ─────
          Four goes at this: dim text nobody could find, a bordered pill that
          read as a badge, big words that out-measured the chat's own name,
          then small words — "make icon with small text or something".
          So borrow the idiom that is ALREADY on this screen. The bar at the
          bottom is icon-over-caption, and the glyph is the desktop rail's
          Unread mark. (The phone's own Unread tab is gone — its chats are
          pinned to the top of Activity — but the glyph still means unread.)
          Narrow by construction — a 10px caption under an 18px icon is the
          bottom bar's own proportion, and it leaves the title its row. */}
      <NavGlyph name="unread" size={18} weight={2} className="mobile-chat-unread-glyph" />
      <span className="mobile-chat-unread-label">Unread</span>
    </button>
  );
}

export function MobileChatHeader({
  workspace,
  tabSlug,
  title,
  onBack,
}: {
  workspace: Workspace | null;
  tabSlug: string | null;
  /** For a destination that is not a chat (Artifacts, Apps). */
  title: string;
  onBack: () => void;
}) {
  const { tabs } = useTabs(workspace?.id ?? '');
  const tab = tabSlug ? tabs.find((t) => t.slug === tabSlug) : undefined;
  // `attention` is the raw BEL bit an older server sends without `status`.
  const status: PaneStatus = tab
    ? tab.attention === true
      ? 'blocked'
      : (tab.status ?? 'idle')
    : 'idle';
  const name = tab?.name ?? (workspace ? '' : title);
  return (
    <div className="mobile-chat-head">
      <button
        type="button"
        className="mobile-chat-back"
        onClick={onBack}
        aria-label="Back to chats"
        title="Back to chats"
      >
        {/* 20px, not 18: a bigger glyph is a bigger thing to aim AT, which
            is the half of "hard to tap" that the hit box cannot fix. */}
        <svg width="20" height="20" viewBox="0 0 18 18" aria-hidden="true">
          <path
            d="M11.5 3.5 L6 9 L11.5 14.5"
            stroke="currentColor"
            strokeWidth="2"
            fill="none"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </button>
      <span className="mobile-chat-title">
        {status !== 'idle' && (
          <span className="mobile-chat-status">
            <StatusMark status={status} />
          </span>
        )}
        {/* `auto` on the NAME, not the row: a Hebrew name must read right to
            left without flipping the row and throwing it to the far edge. */}
        <span className="mobile-chat-name" dir="auto">
          {name}
        </span>
      </span>
      {tab && workspace && (
        <MarkUnreadAndLeave workspaceId={workspace.id} tab={tab} onLeave={onBack} />
      )}
    </div>
  );
}
