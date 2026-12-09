import {
  CARD_REQUEST_MAX_CHARS,
  type CardWithChat,
  cardIsStale,
  fallbackTabIcon,
} from '@muxpad/shared';
import { Link } from '@tanstack/react-router';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import { CardBody, shortAge } from '../components/ChatCards';
import {
  DISMISS_UNDO_MS,
  baseOrder,
  displayGroups,
  placeNextTo,
  shouldDismiss,
  stepWithinGroup,
} from '../lib/cards-page';
import { decideAxis } from '../lib/swipe-axis';
import { useDocumentTitle } from '../use-document-title';
import './HostedView.css';
import './CardsView.css';

/**
 * CARDS — every pinned value on the install, on one page.
 *
 * A card is the CURRENT answer to something, pinned above one conversation:
 * the NAS backup state, the Claude quota, the market, whether a dev server is
 * up. That is the right home for reading one in context and the wrong one for
 * the question people actually arrive with, which is "what is true right now".
 * Measured when this was built: seven cards in seven different chats, a quota
 * card refreshing hourly and a backup card every fifteen minutes, and neither
 * visible unless you happened to open the chat that owned it. They were
 * updating into a drawer.
 *
 * ─── WHAT THIS PAGE IS FOR, WHICH IS NOT DISPLAY ────────────────────────────
 * Cards with a declared cadence (`--every`) know when they have gone quiet,
 * and that is the fact no single card can tell you. A card whose writer DIED
 * keeps showing its last value and looks completely normal — a dead watcher
 * and a watcher with nothing new to say are identical from inside the chat.
 * Across the whole set they are not: the overdue ones sort to the top, and
 * "which of my watchers stopped" is answered by looking rather than by opening
 * five chats. That is the reason this exists; the dashboard is the side
 * effect.
 *
 * ─── IT RENDERS WITH ChatCards' OWN BODY ────────────────────────────────────
 * `CardBody`, imported, not reimplemented. An html card runs in a sandboxed
 * frame that measures itself, and two copies of that would be two things to
 * keep agreeing about somebody else's markup. What this page adds around it is
 * only what the chat does not need: whose chat it is, and a way back.
 *
 * ─── THE ARCHIVE GROUP ──────────────────────────────────────────────────────
 * A card whose chat has left the live list is nearly always litter — two of
 * the seven here were last written in October — so it goes in its own quiet
 * group rather than among the values being watched. Hiding them would be
 * worse: the reason they accumulate is that nobody can see them. Clearing one
 * tells nobody — its chat is finished, and a message would revive it.
 *
 * ─── REMOVE, REARRANGE, ASK FOR A CHANGE ────────────────────────────────────
 * The owner's words: "swipe left to remove a card which would tell the agent
 * we don't need it anymore but the cards view would immediately remove it on
 * swipe"; "allow reordering cards ... and maintaining their order"; "allow
 * editing cards from there like inputting the change request and it would
 * forward the request to the agent".
 *
 * Two of the three are REQUESTS TO THE AGENT, not local edits. A card is an
 * agent's output and usually has a writer — a cron, a script — so a card
 * deleted or edited behind its writer's back is undone at the next fire, which
 * reads as the button not working. The page therefore acts on screen at once
 * and tells the chat (server-side, routes/cards.ts — this page is in no chat
 * and has no socket to send on). Only the ORDER is the page's own: it changes
 * nothing about any card, so nobody is told.
 *
 * IMMEDIATE ON SCREEN, for the reason tab-unread.ts spells out: over a
 * Tailscale hop on a phone, "write, then refetch" is a row that sits there
 * after you swiped it away. The 30s poll still runs and still wins; the local
 * state (hidden ids, a pending order) only covers the gap, and a poll that
 * STARTED before a local change is dropped rather than allowed to undo it.
 *
 * TOUCH AND POINTER GET DIFFERENT CONTROLS FOR THE SAME VERBS — the
 * ChatMessageMenu rule. Touch: swipe left to remove, hold the header and drag
 * to move, ✎ to ask. Pointer: the same three as hover-revealed controls (⠿ is
 * a drag handle), and every one of them is a real button, so the keyboard
 * reaches them all: Tab to ⠿ and ↑/↓ moves the card, Enter on × removes it.
 */
export function CardsView() {
  useDocumentTitle('Cards · muxpad');
  const [cards, setCards] = useState<CardWithChat[]>([]);
  const [loaded, setLoaded] = useState(false);
  // Re-rendered on a timer only to age the tails and re-test overdue — the
  // same reason ChatCards keeps one, and the same 30s period.
  const [now, setNow] = useState(() => Date.now());
  /** The arrangement committed on screen but not yet echoed by a poll. */
  const [override, setOverride] = useState<string[] | null>(null);
  /** Cards taken off screen whose removal is pending or done. Never pruned:
   *  ids are ULIDs and a re-created card gets a new one, so a hidden id can
   *  never hide something that was not removed. */
  const [hidden, setHidden] = useState<ReadonlySet<string>>(() => new Set());
  /** The one removal that can still be taken back. */
  const [undoable, setUndoable] = useState<CardWithChat | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  /** Read out by screen readers: a card that moved or vanished from under the
   *  keyboard focus is otherwise silent. */
  const [spoken, setSpoken] = useState('');

  // ── A POLL MUST NOT UNDO WHAT THE PAGE JUST DID ───────────────────────────
  // Each local change bumps the generation; a load that started under an
  // older one is dropped. Without this, a 30s poll that left before a drag
  // and landed after it would snap the card back to where it was.
  const generation = useRef(0);
  const load = useCallback((after?: () => void) => {
    const gen = generation.current;
    fetch('/api/cards')
      .then((r) => (r.ok ? r.json() : { cards: [] }))
      .then((b: { cards?: CardWithChat[] }) => {
        if (gen !== generation.current) return;
        setCards(b.cards ?? []);
        after?.();
      })
      // A failed read leaves what is on screen. A page of values going blank
      // because one request dropped is a worse lie than a page a minute old.
      .catch(() => {})
      .finally(() => setLoaded(true));
  }, []);

  useEffect(() => {
    load();
    // POLLED, not pushed. `cards.updated` is a per-tab event and this page is
    // not in a tab; subscribing to every chat's card traffic to redraw a list
    // of seven would be the spawn-rounds mistake in a smaller hat. 30s is
    // under the fastest cadence anything here declares (15m).
    const timer = window.setInterval(() => {
      setNow(Date.now());
      load();
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [load]);

  const base = baseOrder(cards, override, hidden);
  const baseIds = base.map((c) => c.id);
  const { stale, fresh } = displayGroups(base, now);
  const groupOf = (id: string) => (stale.some((c) => c.id === id) ? stale : fresh).map((c) => c.id);
  const archived = cards.filter((c) => c.chat.retired && !hidden.has(c.id));

  // ── REMOVAL ───────────────────────────────────────────────────────────────
  // Off screen NOW; the agent is told when the undo window closes (or the page
  // goes away first). See DISMISS_UNDO_MS for why the message is the half that
  // waits.
  const pending = useRef<{ card: CardWithChat; timer: number } | null>(null);
  const commitRemoval = useCallback((card: CardWithChat) => {
    fetch(
      `/api/tabs/${encodeURIComponent(card.chat.tabId)}/cards/${encodeURIComponent(card.name)}/dismiss`,
      // keepalive: the commit fired by `pagehide` has to outlive the page.
      { method: 'POST', keepalive: true },
    )
      .then(async (r) => {
        if (!r.ok) throw new Error(String(r.status));
        const b = (await r.json()) as { told?: { ok: boolean; reason?: string } | null };
        // Removed, but nobody heard. Said, because the whole point of the
        // gesture was the telling; a finished chat is the expected case and
        // needs no sentence.
        if (b.told && !b.told.ok && !card.chat.retired)
          setNotice(`Removed ${card.name}, but its chat was not told: ${b.told.reason}.`);
      })
      .catch(() => {
        // ROLL BACK — the tab-unread rule. A card that silently stays gone
        // while it still exists (and its writer was never asked to stop) is
        // the one outcome worse than the latency this hides.
        setHidden((h) => {
          const next = new Set(h);
          next.delete(card.id);
          return next;
        });
        setNotice(`Could not remove ${card.name} — it is back.`);
      });
  }, []);
  const flushPending = useCallback(() => {
    const p = pending.current;
    if (!p) return;
    window.clearTimeout(p.timer);
    pending.current = null;
    setUndoable(null);
    commitRemoval(p.card);
  }, [commitRemoval]);
  const dismiss = (card: CardWithChat) => {
    // One undo at a time: a second swipe commits the first rather than
    // stacking toasts nobody reads.
    flushPending();
    generation.current++;
    setHidden((h) => new Set(h).add(card.id));
    setUndoable(card);
    setNotice(null);
    setSpoken(`Removed ${card.name}. Undo is available for five seconds.`);
    pending.current = {
      card,
      timer: window.setTimeout(flushPending, DISMISS_UNDO_MS),
    };
  };
  const undo = () => {
    const p = pending.current;
    if (!p) return;
    window.clearTimeout(p.timer);
    pending.current = null;
    setUndoable(null);
    setHidden((h) => {
      const next = new Set(h);
      next.delete(p.card.id);
      return next;
    });
    setSpoken(`Kept ${p.card.name}.`);
  };
  // Leaving the page is not an undo. `pagehide` rather than unmount alone:
  // a phone that backgrounds the PWA never unmounts anything.
  useEffect(() => {
    window.addEventListener('pagehide', flushPending);
    return () => {
      window.removeEventListener('pagehide', flushPending);
      flushPending();
    };
  }, [flushPending]);

  // ── ORDER ─────────────────────────────────────────────────────────────────
  const commitOrder = (ids: string[]) => {
    generation.current++;
    setOverride(ids);
    fetch('/api/cards/order', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ids }),
    })
      .then((r) => {
        if (!r.ok) throw new Error(String(r.status));
        // The override comes off only when a read that began AFTER the save
        // has landed — until then it is the truest thing the page has.
        load(() => setOverride(null));
      })
      .catch(() => {
        generation.current++;
        setOverride(null);
        setNotice('Could not save the new order — put back as it was.');
        load();
      });
  };
  const refocus = useRef<string | null>(null);
  const step = (card: CardWithChat, delta: -1 | 1) => {
    const group = groupOf(card.id);
    const next = stepWithinGroup(baseIds, group, card.id, delta);
    if (!next) return;
    refocus.current = card.id;
    commitOrder(next);
    const pos = group.indexOf(card.id) + delta + 1;
    setSpoken(`Moved ${card.name} ${delta < 0 ? 'up' : 'down'}, ${pos} of ${group.length}.`);
  };
  // React re-inserts moved rows, and a re-inserted node can drop focus. Put
  // it back on the handle that was pressed, so ↑↑↑ keeps working.
  useLayoutEffect(() => {
    const id = refocus.current;
    if (!id) return;
    refocus.current = null;
    // The card itself — the ⠿ it used to focus is gone.
    findTile(document, id)?.focus();
  });

  // ── DRAG ──────────────────────────────────────────────────────────────────
  // The row follows the pointer; the ORDER changes under it as it crosses a
  // neighbour's midpoint, so the gap opens where the card will land and the
  // drop needs no arithmetic of its own. Live values are read through refs
  // because the window listeners outlive the render that attached them.
  const live = useRef({ baseIds, groupOf });
  live.current = { baseIds, groupOf };
  const listEl = useRef<HTMLDivElement>(null);
  const drag = useRef<{
    id: string;
    startY: number;
    lastY: number;
    startTop: number;
    /** The page's scroll offset at lift, so a scroll mid-drag (the edge
     *  auto-scroll, or one iOS began anyway) moves the row with the finger
     *  instead of leaving it behind by the distance scrolled. */
    startScroll: number;
    /** How far the page could scroll at lift. The held card is transformed,
     *  and a transformed box EXTENDS the scrollable area — so without this
     *  cap, auto-scroll pushes the card down, the card grows the page, and
     *  the page scrolls on into nothing. Measured on a touch run: 3,513px
     *  scrolled on a page that was ~600px taller than the screen. */
    maxScroll: number;
    before: string[];
  } | null>(null);
  const [dragging, setDragging] = useState<string | null>(null);
  const tileEl = useCallback(
    (id: string) => (listEl.current ? findTile(listEl.current, id) : null),
    [],
  );
  // Read through a ref by the drag's window listeners, which are attached once
  // per drag and must call the CURRENT one.
  const commitOrderRef = useRef(commitOrder);
  commitOrderRef.current = commitOrder;
  const follow = useCallback(() => {
    const d = drag.current;
    const el = d ? tileEl(d.id) : null;
    if (!d || !el) return;
    // offsetTop is layout, which a transform does not touch — so this is
    // where the row now SITS, and the transform is the rest of the way to
    // the finger. The scroll delta is added because the finger is in
    // VIEWPORT coordinates and offsetTop is not: before this, any scroll
    // during a drag left the card that many pixels away from the thumb.
    const scrolled = scrollerOf(el).scrollTop - d.startScroll;
    el.style.transform = `translateY(${d.lastY - d.startY + scrolled - (el.offsetTop - d.startTop)}px)`;
  }, [tileEl]);
  useLayoutEffect(() => {
    if (dragging) follow();
  });
  const beginDrag = useCallback(
    (id: string, clientY: number) => {
      const el = tileEl(id);
      if (!el) return;
      flushPending();
      drag.current = {
        id,
        startY: clientY,
        lastY: clientY,
        startTop: el.offsetTop,
        startScroll: scrollerOf(el).scrollTop,
        maxScroll: scrollerOf(el).scrollHeight - scrollerOf(el).clientHeight,
        before: live.current.baseIds,
      };
      generation.current++;
      setOverride(live.current.baseIds);
      setDragging(id);
    },
    [flushPending, tileEl],
  );
  useEffect(() => {
    if (!dragging) return;
    const reorderAt = () => {
      const d = drag.current;
      if (!d) return;
      const y = d.lastY;
      const group = live.current.groupOf(d.id);
      const i = group.indexOf(d.id);
      const prev = group[i - 1];
      const next = group[i + 1];
      const mid = (id: string | undefined) => {
        const r = id ? tileEl(id)?.getBoundingClientRect() : undefined;
        return r ? r.top + r.height / 2 : null;
      };
      const prevMid = mid(prev);
      const nextMid = mid(next);
      let ids: string[] | null = null;
      if (prev && prevMid !== null && y < prevMid)
        ids = placeNextTo(live.current.baseIds, d.id, prev, 'before');
      else if (next && nextMid !== null && y > nextMid)
        ids = placeNextTo(live.current.baseIds, d.id, next, 'after');
      if (ids) {
        generation.current++;
        setOverride(ids);
      }
      follow();
    };
    const onMove = (e: PointerEvent) => {
      const d = drag.current;
      if (!d) return;
      d.lastY = e.clientY;
      reorderAt();
    };
    // EDGE AUTO-SCROLL. A list taller than a phone screen could not be
    // reordered past the fold at all: the thumb hits the bottom of the glass
    // and the target is still below it. Within EDGE px of the scroller's
    // top or bottom the page scrolls under the held card, faster the closer.
    const EDGE = 64;
    let raf = 0;
    const tick = () => {
      raf = requestAnimationFrame(tick);
      const d = drag.current;
      const el = d ? tileEl(d.id) : null;
      if (!d || !el) return;
      const sc = scrollerOf(el);
      const box = sc.getBoundingClientRect();
      const top = Math.max(box.top, 0);
      const bottom = Math.min(box.bottom, window.innerHeight);
      let v = 0;
      if (d.lastY < top + EDGE) v = -Math.ceil((top + EDGE - d.lastY) / 6);
      else if (d.lastY > bottom - EDGE) v = Math.ceil((d.lastY - (bottom - EDGE)) / 6);
      if (!v) return;
      const before = sc.scrollTop;
      sc.scrollTop = Math.max(0, Math.min(d.maxScroll, before + v));
      if (sc.scrollTop !== before) reorderAt();
    };
    raf = requestAnimationFrame(tick);
    const finish = (commit: boolean) => {
      const d = drag.current;
      drag.current = null;
      setDragging(null);
      if (!d) return;
      const el = tileEl(d.id);
      if (el) el.style.transform = '';
      const after = live.current.baseIds;
      if (!commit) {
        generation.current++;
        setOverride(d.before);
        return;
      }
      if (after.join() !== d.before.join()) commitOrderRef.current(after);
      else setOverride(null);
    };
    const onUp = () => finish(true);
    // A CANCELLED touch keeps the card where it was on screen, not where it
    // started. A cancel is the browser's decision, not the person's, and a
    // card that silently jumps back to its old slot after being carried there
    // reads as the drag being broken — it was, in the first version. Escape,
    // which IS the person's decision, still puts it back.
    const onCancel = () => finish(true);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') finish(false);
    };
    // A BACKSTOP, not the mechanism. The ⠿ handle is `touch-action: none`,
    // so a drag from it never starts a scroll in the first place — which is
    // the only reliable way, because the browser decides pan-or-not at
    // touchstart. A drag lifted by holding the HEADER started on a `pan-y`
    // surface, and this is all that can stop that one scrolling.
    const noScroll = (e: TouchEvent) => e.preventDefault();
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    window.addEventListener('keydown', onKey);
    window.addEventListener('touchmove', noScroll, { passive: false });
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('touchmove', noScroll);
      cancelAnimationFrame(raf);
    };
  }, [dragging, follow, tileEl]);

  const renderTile = (card: CardWithChat, group: CardWithChat[]) => {
    const i = group.findIndex((c) => c.id === card.id);
    return (
      <CardTile
        key={card.id}
        card={card}
        now={now}
        lifted={dragging === card.id}
        canUp={i > 0}
        canDown={i < group.length - 1}
        onDismiss={() => dismiss(card)}
        onStep={(d) => step(card, d)}
        onBeginDrag={(y) => beginDrag(card.id, y)}
      />
    );
  };

  return (
    <div className="hosted cards-view">
      <div className="hosted-inner">
        <header className="hosted-head">
          <div>
            <h1 className="hosted-title">Cards</h1>
            <p className="hosted-sub">
              Every pinned value, from every chat. Anything overdue — a card whose writer has
              stopped — comes first.
              <span className="cards-touch-hint">
                {' '}
                Swipe a card left to remove it; drag ⠿ to move it.
              </span>
            </p>
          </div>
        </header>

        {loaded && cards.length === 0 ? (
          <div className="mcl-empty">
            <p className="mcl-empty-title">No cards yet</p>
            <p className="mcl-empty-sub">
              Ask any chat to keep one: “put that on a card and refresh it hourly”.
            </p>
          </div>
        ) : null}

        {notice ? (
          <p className="cards-notice" role="alert">
            {notice}
            <button type="button" className="cards-notice-x" onClick={() => setNotice(null)}>
              dismiss
            </button>
          </p>
        ) : null}

        {base.length > 0 ? (
          <div className={`cards-list${dragging ? ' -dragging' : ''}`} ref={listEl}>
            {stale.map((c) => renderTile(c, stale))}
            {fresh.map((c) => renderTile(c, fresh))}
          </div>
        ) : null}

        {archived.length > 0 ? (
          <section className="cards-archive">
            <h2 className="cards-archive-head">
              From chats you have finished with
              <span className="cards-archive-note">
                {' '}
                — the chat left the live list, so nothing is writing these any more.
              </span>
            </h2>
            <div className="cards-list -archive">
              {archived.map((card) => (
                <CardTile
                  key={card.id}
                  card={card}
                  now={now}
                  onDismiss={() => dismiss(card)}
                  archived
                />
              ))}
            </div>
          </section>
        ) : null}
      </div>

      {undoable ? (
        <output className="cards-undo">
          <span className="cards-undo-text">
            Removed <b>{undoable.name}</b>
            {undoable.chat.retired ? '' : ` — telling ${undoable.chat.name || 'its chat'}`}
          </span>
          <button type="button" className="cards-undo-btn" onClick={undo}>
            Undo
          </button>
        </output>
      ) : null}
      <div className="cards-sr" aria-live="polite">
        {spoken}
      </div>
    </div>
  );
}

/** A tile by card id. A scan rather than an attribute selector so no id
 *  ever has to be escaped into CSS syntax — there are a dozen rows. */
function findTile(root: ParentNode, id: string): HTMLElement | null {
  for (const el of root.querySelectorAll<HTMLElement>('[data-card-id]'))
    if (el.dataset.cardId === id) return el;
  return null;
}

/** The element the page scrolls in — `.hosted`, which is `overflow-y: auto`
 *  — or the document when the page is not inside one. */
function scrollerOf(el: HTMLElement): HTMLElement {
  return (
    el.closest<HTMLElement>('.hosted') ??
    (document.scrollingElement as HTMLElement | null) ??
    document.documentElement
  );
}

/** Long enough that a resting thumb on a scroll is not a lift, short enough
 *  not to feel like waiting: under use-long-press's 500ms because this hold
 *  starts a MOTION, and the finger is already committed to moving. */
/** A mouse press shorter than this much movement is a click, not a drag. */
const DRAG_SLOP_PX = 5;
const LIFT_HOLD_MS = 350;
/** How far a thumb may wander during the hold and still lift. 10px, a
 *  little over swipe-axis.ts's 8px tap slop: a thumb pressed on glass is never
 *  still, and on the phone the first version's lift failed on real holds. */
const HOLD_SLOP = 10;

/** Lift `el` for this pointer: capture the stream, so iOS cannot retarget or
 *  drop it as the row moves under the finger, and buzz where that exists —
 *  on a phone there is no cursor to say the card is held. */
function grab(el: Element, pointerId: number, touch: boolean): void {
  try {
    el.setPointerCapture(pointerId);
  } catch {
    // The pointer already ended (a hold timer firing just as the finger
    // lifted). The drag's own pointerup listener ends it cleanly.
  }
  if (touch) navigator.vibrate?.(10);
}

/**
 * One card as a FULL-WIDTH ROW: the chat it belongs to across the top left,
 * the card's own name beside it, how late it is on the right, and the value
 * underneath at the width of the page.
 *
 * It was a grid of narrow tiles. Wrong twice over for what these hold — the
 * cards on this install are a portfolio table, a quota strip and a backup
 * status line, all of which are WIDE things that were being folded into a
 * 340px column — and wrong for how the page is read, which is down the list
 * looking for the one that has stopped.
 *
 * THE CHAT LEADS THE ROW. It was in a footer under the value, which put the
 * least ambiguous thing about a card last: you read a number, then learned
 * whose it was. Icon and name at the top left is how the same chat is
 * identified three rows up in the sidebar, so it is recognised rather than
 * read.
 */
function CardTile({
  card,
  now,
  archived = false,
  lifted = false,
  canUp = false,
  canDown = false,
  onDismiss,
  onStep,
  onBeginDrag,
}: {
  card: CardWithChat;
  now: number;
  /** A card from a finished chat: it can be cleared (nobody is told — its
   *  chat would be revived by the message) and nothing else. */
  archived?: boolean;
  lifted?: boolean;
  canUp?: boolean;
  canDown?: boolean;
  onDismiss: () => void;
  onStep?: (delta: -1 | 1) => void;
  onBeginDrag?: (clientY: number) => void;
}) {
  const stale = cardIsStale(card, now);
  const chatName = card.chat.name || 'untitled chat';
  // The rail's own stand-in for a chat that never got an emoji — stable per
  // id, never persisted — so the two surfaces show the same chat the same way.
  const icon = card.chat.icon ?? fallbackTabIcon(card.chat.tabId);
  const [asking, setAsking] = useState(false);
  const [draft, setDraft] = useState('');
  const [asked, setAsked] = useState<{
    text: string;
    state: 'sending' | 'sent' | 'queued';
  } | null>(null);
  const [askError, setAskError] = useState<string | null>(null);
  const el = useRef<HTMLElement>(null);
  // The receipt stays until the CARD changes — that is the agent acting on
  // it, and the receipt has nothing left to say.
  const writtenAt = useRef(card.updated_at);
  useEffect(() => {
    if (card.updated_at === writtenAt.current) return;
    writtenAt.current = card.updated_at;
    setAsked((a) => (a && a.state !== 'sending' ? null : a));
  }, [card.updated_at]);

  // ── THE CHANGE REQUEST ────────────────────────────────────────────────────
  // The box closes the moment you send and the request shows on the card as
  // sent — the page does not hold your words hostage to a round trip. If the
  // chat could not be told, the box comes back WITH the words in it.
  const send = () => {
    const text = draft.trim();
    if (!text) return;
    setAsking(false);
    setAskError(null);
    setAsked({ text, state: 'sending' });
    fetch(
      `/api/tabs/${encodeURIComponent(card.chat.tabId)}/cards/${encodeURIComponent(card.name)}/request`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text }),
      },
    )
      .then(async (r) => {
        const b = (await r.json().catch(() => ({}))) as {
          told?: { ok: boolean; queued?: boolean; reason?: string };
          error?: { message?: string };
        };
        if (!r.ok || !b.told?.ok)
          throw new Error(b.told?.reason ?? b.error?.message ?? `HTTP ${r.status}`);
        setDraft('');
        setAsked({ text, state: b.told.queued ? 'queued' : 'sent' });
      })
      .catch((err: Error) => {
        setAsked(null);
        setAsking(true);
        setAskError(`Not sent — ${err.message}`);
      });
  };

  // ── TOUCH: SWIPE LEFT TO REMOVE, HOLD THE HEADER TO LIFT ──────────────────
  // One pointer stream, two gestures, decided the way swipe-axis.ts decides
  // a tray: the first movement past the slop locks the axis, and a vertical
  // one belongs to the page's scroll. A hold that fires first wins over both.
  const g = useRef<{
    x: number;
    y: number;
    t: number;
    axis: ReturnType<typeof decideAxis>;
    hold: number | null;
    vx: number;
    lastX: number;
    lastT: number;
    acted: boolean;
  } | null>(null);
  const suppressClick = useRef(false);
  const onPointerDown = (e: ReactPointerEvent) => {
    // ── A MOUSE DRAG, NOW THAT THERE IS NO HANDLE ─────────────────────
    //
    // The ⠿ could start a drag on pointerdown because pressing a handle can
    // only mean "move this". The CARD cannot: a press on it is usually a
    // click on the chat link, or the start of selecting the text to copy it.
    //
    // So a mouse arms and waits. Past DRAG_SLOP_PX of movement it is a drag;
    // anything shorter stays a click, and a press that begins on a control,
    // a link, or inside live text selection is never a drag at all.
    if (e.pointerType === 'mouse') {
      if (e.button !== 0 || lifted || archived || !onBeginDrag) return;
      const t = e.target as HTMLElement;
      if (t.closest('a, button, textarea, input, select, .cards-ask, iframe')) return;
      if (!document.getSelection()?.isCollapsed) return;
      const host = e.currentTarget;
      const pid = e.pointerId;
      const x0 = e.clientX;
      const y0 = e.clientY;
      const arm = (m: PointerEvent) => {
        if (m.pointerId !== pid) return;
        if (Math.hypot(m.clientX - x0, m.clientY - y0) < DRAG_SLOP_PX) return;
        stand();
        grab(host, pid, false);
        onBeginDrag(y0);
      };
      const stand = () => {
        window.removeEventListener('pointermove', arm);
        window.removeEventListener('pointerup', stand);
        window.removeEventListener('pointercancel', stand);
      };
      window.addEventListener('pointermove', arm);
      window.addEventListener('pointerup', stand);
      window.addEventListener('pointercancel', stand);
      return;
    }
    if (e.pointerType !== 'touch' || lifted) return;
    const target = e.target as HTMLElement;
    // The controls and the request box are their own targets.
    if (target.closest('button, textarea, input, .cards-ask')) return;
    // THE WHOLE CARD IS THE HANDLE. It used to be the header only, with a
    // 44px ⠿ beside it — "absolutely hideous", and he is right: a grip on
    // every row is chrome repeated N times to serve a gesture that can simply
    // be the card. Hold anywhere that is not a control.
    //
    // An HTML card's body is a sandboxed frame that swallows touches, so
    // there the header is still the only surface a hold can land on. That is
    // a limit of the frame, not a rule of this component.
    const gesture = {
      x: e.clientX,
      y: e.clientY,
      t: e.timeStamp,
      axis: 'undecided' as const,
      hold: null as number | null,
      vx: 0,
      lastX: e.clientX,
      lastT: e.timeStamp,
      acted: false,
    };
    g.current = gesture;
    if (onBeginDrag && !archived) {
      const y = e.clientY;
      const host = e.currentTarget;
      const pid = e.pointerId;
      gesture.hold = window.setTimeout(() => {
        gesture.hold = null;
        gesture.acted = true;
        grab(host, pid, true);
        onBeginDrag(y);
      }, LIFT_HOLD_MS);
    }
  };
  const endHold = () => {
    const cur = g.current;
    if (cur?.hold != null) {
      window.clearTimeout(cur.hold);
      cur.hold = null;
    }
  };
  const onPointerMove = (e: ReactPointerEvent) => {
    const cur = g.current;
    if (!cur || e.pointerType !== 'touch') return;
    const dx = e.clientX - cur.x;
    const dy = e.clientY - cur.y;
    if (cur.hold != null && dx * dx + dy * dy > HOLD_SLOP * HOLD_SLOP) endHold();
    if (cur.acted && cur.axis !== 'horizontal') return; // lifted: the list drives
    cur.axis = decideAxis(dx, dy, cur.axis);
    if (cur.axis !== 'horizontal' || !el.current) return;
    const dt = e.timeStamp - cur.lastT;
    if (dt > 0) cur.vx = (e.clientX - cur.lastX) / dt;
    cur.lastX = e.clientX;
    cur.lastT = e.timeStamp;
    cur.acted = true;
    // Left follows the finger; right is resisted — there is nothing there.
    const x = dx < 0 ? dx : dx * 0.15;
    el.current.style.transition = 'none';
    el.current.style.transform = `translateX(${x}px)`;
    el.current.style.opacity = String(Math.max(0.35, 1 + Math.min(0, dx) / el.current.offsetWidth));
  };
  const onPointerUp = (e: ReactPointerEvent) => {
    endHold();
    const cur = g.current;
    g.current = null;
    if (!cur) return;
    if (cur.acted) suppressClick.current = true;
    if (cur.axis !== 'horizontal' || !el.current) return;
    const node = el.current;
    const dx = e.clientX - cur.x;
    node.style.transition = 'transform 160ms ease-out, opacity 160ms ease-out';
    if (shouldDismiss(dx, node.offsetWidth, cur.vx)) {
      // Thrown off the edge, then gone: the list closes the gap on the next
      // frame, and the agent hears about it after the undo window.
      node.style.transform = 'translateX(-110%)';
      node.style.opacity = '0';
      window.setTimeout(onDismiss, 150);
    } else {
      node.style.transform = '';
      node.style.opacity = '';
    }
  };
  const onPointerCancel = () => {
    endHold();
    g.current = null;
    if (el.current) {
      el.current.style.transform = '';
      el.current.style.opacity = '';
    }
  };

  return (
    // biome-ignore lint/a11y/noNoninteractiveTabindex: the card IS the drag handle, and this tabIndex is the only keyboard route to move one — see the comment on it below.
    <article
      ref={el}
      data-card-id={card.id}
      className={`cards-tile${stale ? ' -stale' : ''}${lifted ? ' -lifted' : ''}`}
      // ── THE CARD IS THE HANDLE, INCLUDING FOR A KEYBOARD ─────────────
      //
      // Removing the ⠿ removed the only thing a keyboard could focus to move
      // a card, so the card takes that job: focus it and press ↑/↓. Deleting
      // a control must never delete the only route that does not need a
      // pointer.
      tabIndex={0}
      aria-roledescription="Card, movable with the up and down arrow keys"
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return; // typing in the ask box
        if (e.key === 'ArrowUp' && canUp) {
          e.preventDefault();
          onStep?.(-1);
        } else if (e.key === 'ArrowDown' && canDown) {
          e.preventDefault();
          onStep?.(1);
        }
      }}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerCancel}
      // A swipe or a lift that ENDED on the chat link is not a click on it.
      onClickCapture={(e) => {
        if (!suppressClick.current) return;
        suppressClick.current = false;
        e.preventDefault();
        e.stopPropagation();
      }}
      // iOS's link-preview / text callout would race the hold.
      onContextMenu={(e) => {
        if (g.current) e.preventDefault();
      }}
    >
      <header className="cards-tile-head">
        {/* THE ONLY NAVIGATION ON THE ROW. Not the whole row: the body is an
            html card's own frame, and a card that contains links would have
            them fighting a parent that navigates elsewhere on every click. */}
        <Link
          className="cards-tile-chat"
          to="/w/$wsSlug/t/$tabSlug"
          params={{ wsSlug: card.chat.workspaceSlug, tabSlug: card.chat.slug }}
          draggable={false}
        >
          <span className="cards-tile-icon" aria-hidden="true">
            {icon}
          </span>
          <span className="cards-tile-chatname">{chatName}</span>
          <span className="cards-tile-ws">{card.chat.workspaceName}</span>
        </Link>
        <span className="cards-tile-name" title={`muxpad card set ${card.name}`}>
          {card.name}
        </span>
        <span className={`cards-tile-age${stale ? ' -stale' : ''}`}>
          {shortAge(now - card.updated_at)}
          {stale ? <span className="cards-tile-overdue"> overdue</span> : null}
        </span>
        {archived ? (
          <button
            type="button"
            className="cards-tile-clear"
            onClick={onDismiss}
            title={`Delete the ${card.name} card — its chat is finished, so nobody is told`}
          >
            clear
          </button>
        ) : (
          <span className="cards-tile-acts">
            <button
              type="button"
              className={`cards-tile-act cards-tile-ask${asking ? ' -on' : ''}`}
              aria-label={`Ask ${chatName} to change the ${card.name} card`}
              aria-expanded={asking}
              title="Ask for a change"
              onClick={() => {
                setAsking((v) => !v);
                setAskError(null);
              }}
            >
              ✎
            </button>
            <button
              type="button"
              className="cards-tile-act cards-tile-remove"
              aria-label={`Remove the ${card.name} card and tell ${chatName}`}
              title="Remove — tells its chat it is not needed"
              onClick={onDismiss}
            >
              ×
            </button>
          </span>
        )}
      </header>
      {asking ? (
        <form
          className="cards-ask"
          onSubmit={(e) => {
            e.preventDefault();
            send();
          }}
        >
          <textarea
            className="cards-ask-input"
            // biome-ignore lint/a11y/noAutofocus: opened by an explicit tap on ✎ — the box IS the next step
            autoFocus
            rows={2}
            maxLength={CARD_REQUEST_MAX_CHARS}
            value={draft}
            placeholder={`What should change? Goes to ${chatName} as a message.`}
            aria-label={`Change request for the ${card.name} card`}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              // ⌘/Ctrl+Enter sends; plain Enter is a newline, because a
              // request is prose and a phone keyboard has no modifier.
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                send();
              } else if (e.key === 'Escape') {
                setAsking(false);
              }
            }}
          />
          <div className="cards-ask-row">
            {askError ? <span className="cards-ask-err">{askError}</span> : null}
            <button type="button" className="cards-ask-cancel" onClick={() => setAsking(false)}>
              Cancel
            </button>
            <button type="submit" className="cards-ask-send" disabled={!draft.trim()}>
              Send to {chatName}
            </button>
          </div>
        </form>
      ) : null}
      {asked ? (
        <p className={`cards-asked -${asked.state}`}>
          <span className="cards-asked-what">Asked: “{asked.text}”</span>
          <span className="cards-asked-state">
            {asked.state === 'sending'
              ? ' · sending…'
              : asked.state === 'queued'
                ? ' · queued behind the current turn'
                : ` · sent to ${chatName}`}
          </span>
        </p>
      ) : null}
      <div className="cards-tile-body">
        {/* `peek` false and a no-op for the fold: the chat folds a tall card
            because it is pinned above the thing you came to read. Here the
            card IS the thing you came to read. */}
        <CardBody card={card} peek={false} onFoldable={() => {}} />
      </div>
    </article>
  );
}
