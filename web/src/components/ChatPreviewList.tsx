import type { Tab } from '@muxpad/shared';
import { Link } from '@tanstack/react-router';
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { type TabPreview, api } from '../api';
import { shortAgo } from '../lib/chat-sections';
import type { SearchableTab } from '../lib/nav-search';
import { tabRowActions } from '../lib/tab-row-actions';
import { StatusMark } from './StatusMark';
import { SwipeRow } from './SwipeRow';
// The row's styles live with the phone list that introduced them; the desktop
// Activity page re-scales them under its own root (ActivityView.css) rather
// than keeping a second copy of every rule.
import './MobileNav.css';

/**
 * A LIST OF CHATS, each with THE LAST MESSAGE IT HAD — the line Slack's DM
 * list puts under every name. Two hosts: the phone's Unread and Activity tabs
 * (MobileNav), and the desktop Activity destination (pages/ActivityView).
 *
 * Previews come from `GET /api/tabs/previews` (server chat/last-message),
 * fetched for these rows only, only while the list is showing, and again only
 * when one of them moves (the key is ids + last activity).
 */
/**
 * How long the rows must stop moving before their previews are asked for. A
 * burst of pushes (a fan-out reporting, an agent streaming) is one request.
 */
const PREVIEW_SETTLE_MS = 250;

/**
 * HOW MANY ROWS THE FIRST PAINT CARRIES — a screenful, then the rest.
 *
 * "Clicking activity in unread can take multiple seconds… it still takes
 * between 500 and 900 ms." Measured at 10× CPU throttling, a switch into a
 * 17-row Activity list costs 124–168 ms HERE, and the mechanism barely
 * matters: revealing the section with `visibility` instead of `display` saved
 * a quarter of it. What costs is laying out and painting every row, and a
 * 390×844 screen shows ten of them (measured: rows are 85–87 px tall).
 *
 * So the first paint gets a screenful and the remainder arrives on the next
 * idle callback. Nothing is hidden from the reader — the rows below the fold
 * are, by definition, below the fold — and scrolling to them is a frame away.
 * This is NOT windowing: every row is in the DOM a moment later, so find-in-
 * page, the scroll height and the screen reader see the whole list.
 */
const FIRST_PAINT_ROWS = 10;

/**
 * EVERY PREVIEW THIS TAB HAS LEARNED, and the activity it learned it at.
 *
 * Module-level, not component state, because the lists showing these rows are
 * SIBLINGS that unmount each other: the phone's Unread and Activity are two
 * PreviewLists, and so are the desktop rail's. Held per component, every
 * switch threw the text away, re-fetched it, and re-flowed every row when it
 * came back — "when clicking icons and switching views on desktop the lists
 * load and then like 200-500ms later they add text descriptions which make
 * each chat taller". Shared, the second view already has the words.
 */
const PREVIEWS = new Map<string, TabPreview | null>();
const FETCHED_AT = new Map<string, number>();

/** Test seam — forget every held preview. */
export function resetPreviewCache(): void {
  PREVIEWS.clear();
  FETCHED_AT.clear();
}

/**
 * HOLD THE ORDER THE READER IS LOOKING AT.
 *
 * Measured with real touch events: tapping the third row 160 ms after
 * arriving at Activity opened one chat, and the same tap 240 ms after
 * arriving opened a DIFFERENT one. The tap was never lost — the list had
 * re-sorted under the finger, because the corpus landed and Activity orders
 * by recency. A list you cannot point at is worse than a slightly stale one.
 *
 * So rows already on screen never move. News still arrives — a chat not yet
 * shown is appended, a chat that left is dropped — but nothing that is under
 * the reader's thumb is relocated beneath it. The natural order is taken up
 * again on the next arrival, which is what `active` going false resets.
 *
 * Pure, because the whole property is "same input, same places", and that is
 * only checkable as a function.
 */
export function freezeOrder<T extends { tabId: string }>(
  held: readonly string[],
  rows: readonly T[],
): T[] {
  if (held.length === 0) return [...rows];
  const byId = new Map(rows.map((r) => [r.tabId, r]));
  const kept: T[] = [];
  for (const id of held) {
    const row = byId.get(id);
    if (row) {
      kept.push(row);
      byId.delete(id);
    }
  }
  // Whatever is left is new since the order was taken, in its own order.
  for (const row of rows) if (byId.has(row.tabId)) kept.push(row);
  return kept;
}

/** An action a row's swipe tray can offer. Read/unread is implied by any. */
export type SwipeAction = 'pin' | 'unread' | 'archive';
const NO_SWIPE: readonly SwipeAction[] = [];

export function PreviewList({
  rows,
  active,
  empty,
  explainAbsent = false,
  activeTabId = null,
  swipe = NO_SWIPE,
  pinned = [],
}: {
  rows: SearchableTab[];
  /**
   * Rows held ABOVE `rows`, under their own heading — the phone's Activity
   * pins its unread chats here (Unread is no longer a tab of its own). A row
   * in both is shown once, up here. Empty: no heading, the list as it was.
   */
  pinned?: readonly SearchableTab[];
  active: boolean;
  empty: ReactNode;
  /**
   * Say WHY a row has no preview when the reason is by design — a chat on
   * another machine, whose transcript this server cannot read. Off, such a row
   * falls back to the chat's headline like any other row without one.
   */
  explainAbsent?: boolean;
  /** The chat you are on, marked as the rail marks it (the desktop rail). */
  activeTabId?: string | null;
  /**
   * Which actions every row's swipe tray offers — a SET, not an on/off flag.
   * Read/unread is in any non-empty tray; `pin` and `archive` only where they
   * mean something in the list showing them (see SwipeRow's "THE TRAY IS A
   * SET"). Empty, the default: no tray at all.
   *
   * OPT-IN, because the tray is a TOUCH affordance and these rows also render
   * in the desktop rail, where the same actions already live in the context
   * menu (which is the keyboard path; a closed tray is deliberately inert to
   * AT — see SwipeRow). The phone's Activity list asks for `['unread']`;
   * nothing else turns it on.
   */
  swipe?: readonly SwipeAction[];
}) {
  // The cache is module-level (see PREVIEWS); this is only how a landing
  // reaches the screen.
  const [, landed] = useState(0);
  /** The order this showing started with — see freezeOrder. */
  const held = useRef<readonly string[]>([]);
  const heldPinned = useRef<readonly string[]>([]);
  if (!active) {
    held.current = [];
    heldPinned.current = [];
  }
  // Each group holds its OWN order: a row read (swiped) while the list is up
  // leaves the pinned group rather than freezing in place inside it.
  const top = freezeOrder(heldPinned.current, pinned);
  heldPinned.current = top.map((r) => r.tabId);
  const topIds = new Set(heldPinned.current);
  const rest = freezeOrder(
    held.current,
    rows.filter((r) => !topIds.has(r.tabId)),
  );
  held.current = rest.map((r) => r.tabId);
  const shown = [...top, ...rest];
  /** Rows this render may paint. Reset on every activation — each switch pays
   *  for a screenful, not for the whole list. */
  const [budget, setBudget] = useState(FIRST_PAINT_ROWS);
  useEffect(() => {
    if (!active) {
      setBudget(FIRST_PAINT_ROWS);
      return;
    }
    if (rows.length + pinned.length <= FIRST_PAINT_ROWS) return;
    // After the paint the reader is waiting for, not during it.
    const idle = (window.requestIdleCallback ?? ((fn: () => void) => window.setTimeout(fn, 32)))(
      () => setBudget(Number.POSITIVE_INFINITY),
    );
    return () => {
      (window.cancelIdleCallback ?? window.clearTimeout)(idle as number);
    };
  }, [active, rows.length, pinned.length]);
  const key = shown.map((r) => `${r.tabId}:${r.lastActivityAt ?? ''}`).join(',');
  // ─── ASK FOR WHAT MOVED, NOT FOR EVERYTHING, AND NOT ON EVERY EDGE ───────
  //
  // This re-fetched EVERY row's preview whenever ANY row's activity changed,
  // because the key carries all of them. Activity is the whole corpus by
  // recency, so on a phone watching a working agent that is one request for
  // ~18 chats every time a single one of them says anything — the rows are
  // already on screen and only one of them has new words.
  //
  // Now: only the rows whose activity has moved since their held preview (or
  // that have none), and after a short quiet period, so a burst of pushes
  // costs one request rather than one each. A row still renders immediately
  // with its headline; this only decides when the second line arrives.
  // biome-ignore lint/correctness/useExhaustiveDependencies: keyed on `key` — the ids and their activity — not on the array's identity, which changes every corpus publish.
  useEffect(() => {
    if (!active || shown.length === 0) return;
    const stale = shown.filter(
      // A peer's chat is not in THIS server's transcripts, so asking for its
      // preview is a request that can only answer "no such tab". Its row shows
      // the headline the peer's own rail gave it.
      (r) => !r.peerId && FETCHED_AT.get(r.tabId) !== (r.lastActivityAt ?? 0),
    );
    if (stale.length === 0) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      api
        .tabPreviews(stale.map((r) => r.tabId))
        .then((res) => {
          if (cancelled) return;
          for (const r of stale) FETCHED_AT.set(r.tabId, r.lastActivityAt ?? 0);
          for (const [id, p] of Object.entries(res.previews)) PREVIEWS.set(id, p);
          landed((n) => n + 1);
        })
        // An older server has no such route: the rows keep their headline.
        .catch(() => {});
    }, PREVIEW_SETTLE_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [key, active]);
  const row = (t: SearchableTab) => (
    <ChatRow
      key={t.tabId}
      tab={t}
      preview={PREVIEWS.get(t.tabId) ?? null}
      explainAbsent={explainAbsent}
      active={t.tabId === activeTabId}
      swipe={swipe}
    />
  );
  if (shown.length === 0) return <div className="mcl-scroll">{empty}</div>;
  if (top.length === 0) return <div className="mcl-scroll">{shown.slice(0, budget).map(row)}</div>;
  // ─── PINNED: ITS OWN BLOCK, NOT A HIGHLIGHT IN THE RUN ─────────────────
  // A tinted group under a heading with its count, then a second heading for
  // everything else. Bold names alone would not do it: with agents running,
  // Activity is forty rows, and "somewhere in there, in bold" is exactly the
  // search the Unread tab existed to save.
  return (
    <div className="mcl-scroll">
      <section className="mcl-pinned" aria-label={`Unread, ${top.length}`}>
        <h2 className="mcl-group-head">
          Unread <span className="mcl-group-count">{top.length}</span>
        </h2>
        {top.slice(0, budget).map(row)}
      </section>
      {rest.length > 0 && budget > top.length && <h2 className="mcl-group-head">Recent</h2>}
      {rest.slice(0, Math.max(0, budget - top.length)).map(row)}
    </div>
  );
}

/**
 * A LAST MESSAGE AS ONE LINE OF PROSE — markdown taken off, not rendered.
 *
 * The preview is the raw text of whatever was said, and what agents say is
 * markdown: the list was showing `**SimonMed** gives back the $300`,
 * ``` ``` Value Day Indices```, `**$50,700** is correct`. Asterisks and
 * backticks in a one-line summary read as noise, and RENDERING the markdown
 * instead would be worse — bold and code spans fighting the row's own type
 * scale, in a line that is already clamped.
 *
 * So the syntax is removed and the words kept. Whitespace collapses too: a
 * message's newlines are meaningless at two clamped lines.
 */
export function plainPreview(text: string): string {
  return (
    text
      .replace(/```[\s\S]*?```/g, ' ') // fenced code: nothing in it reads as prose
      .replace(/```+/g, ' ') // …and an UNCLOSED fence, which a tail often is
      .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ') // an image is not a sentence
      .replace(/\[([^\]]*)\]\(([^)]*)\)/g, '$1') // a link reads as its text
      .replace(/`([^`]*)`/g, '$1') // inline code: keep the code, drop the ticks
      .replace(/(\*\*|__)(.*?)\1/g, '$2') // bold
      // ITALIC, AND ONLY ITALIC. A loose pair of delimiters eats arithmetic and
      // identifiers: `2 * 3 = 6` became `2 3 = 6`, `a_b_c` became `ab_c`. The
      // delimiter has to open at a boundary, hug its words on both sides, and
      // close at one — which is what markdown means by emphasis anyway.
      .replace(/(^|[\s(])\*(?!\s)([^*\n]+?)(?<!\s)\*(?=$|[\s.,;:!?)])/g, '$1$2')
      .replace(/(^|[\s(])_(?!\s)([^_\n]+?)(?<!\s)_(?=$|[\s.,;:!?)])/g, '$1$2')
      .replace(/^\s{0,3}#{1,6}\s+/gm, '') // headings
      .replace(/^\s*[-*+]\s+/gm, '') // bullets
      .replace(/^\s*>\s?/gm, '') // quotes
      .replace(/\s+/g, ' ')
      .trim()
  );
}

/**
 * The second line a row shows, and how. Pure, so what an absent preview reads
 * as is decided in one place.
 *
 *   message      the last message — "You: …" when it was yours, as Slack writes
 *   elsewhere    the chat runs on another machine: said plainly, as a fact
 *   fallback     the chat's headline (its topic), until/unless a preview lands
 *   none         nothing at all
 */
export function previewLine(
  preview: TabPreview | null,
  headline: string | undefined,
  explainAbsent: boolean,
): { kind: 'message' | 'elsewhere' | 'fallback' | 'none'; text: string } {
  if (preview && 'text' in preview) {
    const said = plainPreview(preview.text);
    return { kind: 'message', text: preview.by === 'user' ? `You: ${said}` : said };
  }
  if (preview && explainAbsent) {
    return { kind: 'elsewhere', text: 'Runs on another machine — no preview here' };
  }
  if (headline) return { kind: 'fallback', text: headline };
  return { kind: 'none', text: '' };
}

/**
 * One chat: emoji, name, workspace and time on the first line; the second line
 * from {@link previewLine}.
 */
export function ChatRow({
  tab,
  preview,
  explainAbsent = false,
  active = false,
  swipe = NO_SWIPE,
}: {
  tab: SearchableTab;
  preview: TabPreview | null;
  explainAbsent?: boolean;
  active?: boolean;
  /** See PreviewList's `swipe`. */
  swipe?: readonly SwipeAction[];
}) {
  const now = Date.now();
  const second = useMemo(
    () => previewLine(preview, tab.headline, explainAbsent),
    [preview, tab.headline, explainAbsent],
  );
  const status = tab.status ?? 'idle';
  // A peer's chat opens at the federation route, which is the SAME chat view;
  // its slug means nothing on this install.
  const link = tab.peerId
    ? ({ to: '/peer/$peerId/$tabId', params: { peerId: tab.peerId, tabId: tab.tabId } } as const)
    : ({
        to: '/w/$wsSlug/t/$tabSlug',
        params: { wsSlug: tab.workspaceSlug, tabSlug: tab.tabSlug },
      } as const);
  const row = (
    <Link
      {...link}
      className="mcl-row"
      data-unread={tab.unread ? 'true' : undefined}
      data-active={active ? 'true' : undefined}
    >
      <span className="mcl-row-emoji" aria-hidden="true">
        {tab.icon || '💬'}
      </span>
      <span className="mcl-row-main">
        <span className="mcl-row-top">
          <span className="mcl-row-name" dir="auto">
            {tab.tabName}
          </span>
          {(status === 'working' || status === 'blocked') && (
            <span className="mcl-row-status">
              <StatusMark status={status} />
            </span>
          )}
          <span className="mcl-row-meta">
            {tab.peerLabel ? `${tab.peerLabel} · ` : ''}
            {tab.workspaceName} · {shortAgo(tab.lastActivityAt, now)}
          </span>
        </span>
        {second.kind !== 'none' && (
          <span
            className="mcl-row-preview"
            dir="auto"
            data-fallback={second.kind === 'fallback' ? 'true' : undefined}
            data-elsewhere={second.kind === 'elsewhere' ? 'true' : undefined}
          >
            {second.kind === 'elsewhere' && <SvgElsewhere />}
            {second.text}
          </span>
        )}
      </span>
    </Link>
  );
  if (swipe.length === 0) return row;
  return (
    <SwipeChatRow tab={tab} actions={swipe}>
      {row}
    </SwipeChatRow>
  );
}

/**
 * ── THE SAME TRAY THE SHEET HAS, ON THE PHONE'S OTHER TWO LISTS ─────────
 *
 * Asked for as: "when I look at the unread list I would like to be able to
 * swipe to mark as read". The gesture, the tray, the three actions and the
 * one-open-at-a-time rule already existed for the Home sheet's rows
 * (SwipeRow) — what did not exist was any per-row action AT ALL on the
 * Unread and Activity lists, where the row was a bare link. So this is the
 * same component with the same handlers rather than a mark-read button: a
 * chat row should not answer the same swipe differently depending on which
 * list you are looking at it in.
 *
 * …with one correction since: the SAME action answers the same way, but not
 * every action belongs in every list. Activity offers Read/Unread only —
 * pinning a chat changes nothing in a recency log, and archiving is rail
 * housekeeping (owner: "don't show unpin because there is no pinning concept
 * in this view. Maybe remove archive too"). The caller names the set.
 *
 * The actions come from `tabRowActions`, which is the one place these writes
 * and their refresh sets live — three hand-written copies is how two of them
 * end up disagreeing (see that file). It takes a workspace and a `Tab`;
 * these rows carry a `SearchableTab`, which has the ids and the name but is
 * a different shape, so the two fields the actions actually read are passed
 * explicitly rather than the row being cast to something it is not.
 */
function SwipeChatRow({
  tab,
  actions: offered,
  children,
}: {
  tab: SearchableTab;
  actions: readonly SwipeAction[];
  children: ReactNode;
}) {
  const actions = useMemo(() => tabRowActions({ id: tab.workspaceId }), [tab.workspaceId]);
  const subject = useMemo(
    () => ({ id: tab.tabId, name: tab.tabName }) as Tab,
    [tab.tabId, tab.tabName],
  );
  return (
    <SwipeRow
      id={tab.tabId}
      label={`chat ${tab.tabName}`}
      pinned={tab.pinned === true}
      unread={tab.unread === true}
      onPin={
        offered.includes('pin')
          ? () => void actions.setPinned(subject, tab.pinned !== true)
          : undefined
      }
      onSetUnread={(want) => actions.setUnread(subject, want)}
      onArchive={offered.includes('archive') ? () => void actions.archive(subject) : undefined}
    >
      {children}
    </SwipeRow>
  );
}

/** A small monitor — "over there", not "broken". */
function SvgElsewhere() {
  return (
    <svg
      className="mcl-row-elsewhere-icon"
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="3" y="4" width="18" height="12" rx="2" />
      <path d="M8 20h8M12 16v4" />
    </svg>
  );
}
