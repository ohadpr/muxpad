/**
 * THE ONE WRITER.
 *
 * `chat-scroll-intent.ts` decides where the reader belongs. This decides what
 * `scrollTop` has to be for that to be true, writes it, and remembers that it
 * did — and it is the only code in the chat that assigns a scroll position.
 * Before the rewrite there were eleven such places in `ChatPane.tsx` plus a
 * twelfth writer (the browser's own scroll anchoring) that stamps nothing, and
 * every recent bug was two of them disagreeing about one number.
 *
 * ── WHY THERE IS NO SETTLING LOOP ────────────────────────────────────────────
 * The mechanism this replaces held a position by POLLING: an animation-frame
 * loop that re-asserted the target every frame for 2500 ms, extended by 1500 ms
 * per history page, capped at 15 s, stopped early by a flag. All of that existed
 * to answer "has the document finished changing?" — and every event it was
 * waiting for (an image decoding, the composer regrowing, a history page
 * landing, a font settling) already fires a ResizeObserver notification on an
 * element the component was already observing.
 *
 * So there is no loop and no fuse. `place()` is called from subscriptions, and
 * holding a position is simply the consequence of the intent not changing.
 * Deleted with the loop: RESTORE_SETTLE_MS, RESTORE_HARD_STOP_MS,
 * ANCHOR_SEEK_PAGE_MS, the not-scrollable-yet deadline extension, the `held`
 * freeze, and `userScrolled` — whose only job was to stop the loop.
 *
 * If you find yourself reaching for a timer in here, you have lost a
 * subscription. Go and find it.
 */
import type { ChatScrollMem } from './chat-scroll';
import { readerIsCaughtUp } from './chat-scroll';
import type {
  Anchor,
  RowBox,
  ScrollGeometry,
  ScrollInput,
  ScrollState,
} from './chat-scroll-intent';
import {
  IDLE_STATE,
  SEEK_PAGE_BUDGET,
  alreadyThere,
  canSeek,
  next,
  phase,
  recordFor,
  restoreUnreachable,
  scrollEventIsTheReader,
  targetFor,
} from './chat-scroll-intent';

/**
 * Everything the writer needs from the document, and nothing else.
 *
 * A port rather than an `HTMLElement` so the whole mechanism can be driven by a
 * deterministic fake layout in tests (see `chat-scroll-sim.ts`). jsdom has no
 * layout engine, which is why the previous design's ordering bugs were
 * unreachable from the suite — a mutation that disabled older-history paging
 * entirely left 1013 tests passing.
 */
export interface ScrollSurface {
  /** Live geometry. Read fresh every time; never cached across a frame. */
  geometry(): ScrollGeometry;
  /**
   * Is there a real box to measure? A pane hidden with `display:none` reports
   * clientHeight 0, and every measurement taken from it is a lie — computing a
   * target against it yields 0, which parks the reader at the top of the log.
   */
  measurable(): boolean;
  /** The live box of a row by event id, or null if it is not rendered. */
  rowBox(id: string): RowBox | null;
  /** The row under the viewport top right now, or null if nothing is anchorable. */
  anchorHere(): Anchor | null;
  /**
   * Up to sixteen sibling rows immediately below `afterId`, viewport-relative.
   *
   * Used to hold a LIVE reader on the exact same pixel when leading rows vanish
   * or fold during an older-history prepend or async card merge (`ActionGroup`
   * merging, orphan `tool_result` consumption, `foldCronTurns`,
   * `dropSilentCardFires`, `coalesceCronFires`, `dropCardedDeliveries`).
   */
  backupAnchors?(afterId: string): Anchor[];
  /**
   * Signed rubber-band overscroll in CSS px (`< 0` above top, `> 0` past bottom,
   * `0` within `[0, maxScrollTop]`).
   */
  overscroll?(): number;
  /**
   * The current search hit's MARK, or null if none is rendered.
   *
   * Found by the DOM's `[data-search-hit]` marker rather than by an id, because
   * a jump starts before the message it names is loaded — and because the mark
   * can be nested deep inside a message, or inside an action run the highlight
   * forced open, where a top-level row scan cannot reach it.
   */
  hitBox(): RowBox | null;

  /** Assign `scrollTop`. The ONLY place this happens. */
  setScrollTop(value: number): void;

  /**
   * Visual-only offset currently applied to `.chat-list` (`position: relative;
   * top`) while the reader's touch/momentum gesture owns `scrollTop`, and the
   * setter for it. Every box reported by this surface already includes it (as
   * `getBoundingClientRect` does).
   *
   * Because `.chat-scroll` sets `overflow-anchor: none` and `place()` must
   * never write `scrollTop` during active motion, any unpaid height growth
   * above the reader mid-gesture (image decode, card mutation, or a raced
   * prepend) is compensated here with zero `scrollTop` writes and zero visual
   * jolt, then folded back into `scrollTop` in one atomic write once motion
   * ends via `releaseHeld()` / post-motion `place()`.
   */
  contentOffset?(): number;
  setContentOffset?(px: number): void;

  /**
   * Is the reader's own motion still in flight — a finger on the glass, or the
   * glide that follows it?
   *
   * ── WHY ANYTHING NEEDS TO ASK ─────────────────────────────────────────────
   * A momentum glide fires NO wheel, NO touchmove and NO key for up to a
   * second or two after the finger lifts — only `scroll`. So the reader's
   * input is silent for the part of the gesture that covers the most distance,
   * and scrolling UP is exactly when older history arrives. A prepend landing
   * in that window is indistinguishable from the reader's own movement, and
   * measured in the simulator it ERASES the glide at every engine payment
   * fraction — nothing, half and in full alike.
   *
   * The answer is not a better discriminator. It is to stop creating the
   * collision: history is not inserted while this is true, so the document
   * stands still for the whole gesture and plain arithmetic settles who moved.
   */
  inMotion(): boolean;

  /**
   * Optional event-driven notification when touch/momentum motion settles
   * (`inMotion()` transitions to false), replacing fixed-interval polling.
   */
  onMotionSettled?(cb: () => void): () => void;

  /**
   * Optional notification when a fresh touch lands while already resting at the
   * top ceiling (`scrollTop <= 1`, not overscrolled). Allows flushing starved
   * deferred history synchronously at touchstart (when momentum is zero) rather
   * than trapping the reader against a dead top wall across repeated flicks.
   */
  onTopWallTouch?(cb: () => void): () => void;

  /**
   * Is the reader SELECTING text inside this surface right now?
   *
   * The same family of question as {@link inMotion}: the reader owns the view,
   * so nothing may move it. Separate from motion because a selection is
   * perfectly still — a finger resting on a word with the callout up produces
   * no scroll, no touchmove and no key, so `inMotion()` reads false throughout.
   *
   * ── WHAT THIS COSTS WHEN IT IS MISSING ────────────────────────────────────
   * Reported as "text selection on mobile at the bottom of chat scrolls the
   * chat up". Selecting at the bottom is the case that shows it, because that
   * is where the composer's clearance row lives and where the keyboard inset
   * changes as the selection UI comes up. That resize reaches the
   * ResizeObserver, `place()` runs, and it re-seats the view on the anchor row
   * — which moves the content out from under the finger and, on iOS, drops the
   * selection with it.
   *
   * A write during a selection is never right: whatever `place()` believes
   * about where the reader should be, the reader is demonstrably busy
   * somewhere else.
   */
  selecting(): boolean;

  /**
   * How far the READER has asked to move since this was last called, in
   * pixels, and zero if they have not touched anything.
   *
   * ── WHY THIS CANNOT BE INFERRED FROM `scrollTop` ──────────────────────────
   * It was, and the inference is impossible rather than merely hard. When a
   * prepend of `P` lands, the engine compensates by some `E` in `[0, P]` —
   * nothing (iOS 26 and earlier), all of it (Chromium, Safari 27), or any
   * fraction in between, which is a real observed Chromium behaviour and has
   * its own test. The reader meanwhile moves by `D`. All `place()` can see is
   * `E + D`, and two unknowns do not come out of one number.
   *
   * The old guard resolved it by believing the reader only when the document
   * had not moved at all — which is never true on the frames where history
   * arrives, so a gesture landing in the same frame as a prepend was filed as
   * layout and handed straight back. Measured in Chromium on a real chat:
   * about one frame in twelve of a scroll-up moved the view not at all, each
   * carrying a `place()` write of exactly the step just made. Reported as
   * "scrolling up from the bottom is super buggy and janky and stuck".
   *
   * So the reader's half is OBSERVED instead: wheel deltas, touch drags, and
   * the keys that scroll. `E` never has to be known.
   *
   * Reading it CONSUMES it, so one gesture is attributed once.
   */
  takeReaderIntent(): number;
}

/**
 * The live scroll mechanism for one chat pane.
 *
 * Holds the state machine and the discriminator's last write and observations.
 * A commit can observe movement before the native event arrives; that verdict
 * is retained for delivery to the caller that persists reading positions.
 */
export class ChatScrollController {
  private state: ScrollState = IDLE_STATE;
  /** The `scrollTop` we last assigned. null = we have written nothing. */
  private wrote: number | null = null;
  /** The row under the viewport top as of the last event or write. */
  private was: Anchor | null = null;
  /**
   * The reader's own travel since the last settle, in pixels.
   *
   * ── ONE OBSERVATION, READ BY BOTH ENTRY POINTS ────────────────────────────
   * `place()` and `onScroll()` both have to answer "did the reader move?", and
   * they used to answer it from different evidence: `place()` from input and
   * the document's stillness, `onScroll()` from whether the anchor row's
   * offset had changed. Partial anchoring changes that offset with nobody
   * touching anything, so the same frame reached 2000 delivered commit-first
   * and 2450 delivered scroll-first.
   *
   * `takeReaderIntent()` CONSUMES, so whichever arrived first used to eat the
   * evidence the other needed. It accumulates here instead and is cleared only
   * by `settled()`, so the order of delivery cannot change the answer.
   */
  private intentSinceSettle = 0;
  /**
   * Proven reader glide travel observed by `onScroll()` during an unsettled
   * `!stillDocument` frame (where `scrollTop` moved strictly outside the
   * engine-anchoring range `[min(0, shift), max(0, shift)]`). Preserved across
   * `onScroll()` until `place()` settles so HTML rendering order (`scroll`
   * before `ResizeObserver`) never erases a momentum step.
   */
  private unsettledGlideDelta = 0;
  /**
   * The `scrollTop` we last OBSERVED, whoever moved it. null = never looked.
   *
   * Only one question needs it, and only about a reader event: which WAY did
   * they go. See `followingAfter`. Updated on every scroll event and after every
   * place, so it is never a pre-engine-adjustment number that a later gesture
   * would be compared against.
   */
  private sawTop: number | null = null;
  /**
   * The END as of that same observation — the maximum `scrollTop` the reader
   * could see when they last moved. See the band in `followingAfter`.
   */
  private sawEnd: number | null = null;
  /** Previous anchor's document position, to distinguish motion from relayout. */
  private wasDocumentTop: number | null = null;
  /** Sibling rows immediately below `was`, to survive leading-row merges/consumptions. */
  private backups: Array<{ anchor: Anchor; docTop: number }> = [];
  /**
   * Distance from the bottom of the document (`scrollHeight - scrollTop`) when a
   * reader scrolls up inside an unanchored live streaming tail before any
   * `[data-eid]` transcript rows have arrived. Preserves their exact pixel spot
   * when the opening `history` frame prepends above the streaming tail, then
   * upgrades to a real row anchor.
   */
  private unanchoredFromEnd: number | null = null;
  /** A commit observed the gesture before its queued native scroll event. */
  private pendingReader = false;
  /** Hidden remains a gate even if the DOM is already measurable on resume. */
  private hidden = false;

  constructor(private readonly surface: ScrollSurface) {}

  /** For tests and for the pager: the brief's four states, derived. */
  phase(hasMoreOlder: boolean): ReturnType<typeof phase> {
    return phase(this.state, { rowLoaded: this.rowLoaded(), hasMoreOlder });
  }

  intent(): ScrollState['intent'] {
    return this.state.intent;
  }

  /**
   * Has the seek spent its whole budget?
   *
   * The ONLY honest basis for telling a reader "it is further back than the
   * history loaded here". A pane that never entered the hit state, or whose
   * seek never ran, returns false — because "I looked and could not find it"
   * and "I never looked" are different facts, and the banner cannot distinguish
   * them on the reader's behalf.
   */
  spentSeekBudget(): boolean {
    return this.state.pages >= SEEK_PAGE_BUDGET;
  }

  /** Has anything read this pane's layout since it became visible? */
  hasPlaced(): boolean {
    return this.state.placed;
  }

  /** The live box of a row, for callers that need to measure before an input. */
  rowBox(id: string): RowBox | null {
    return this.surface.rowBox(id);
  }

  /** The row under the viewport top right now. */
  anchorHere(): Anchor | null {
    return this.surface.anchorHere();
  }

  /**
   * Is the reader's own motion still in flight?
   *
   * The caller holds older history back while this is true — see `inMotion` on
   * the surface for why a prepend landing inside a glide cannot be told from
   * the glide itself.
   */
  readerIsMoving(): boolean {
    return this.surface.inMotion();
  }

  /** Subscribe to motion settling (`inMotion()` becoming false). */
  onMotionSettled(cb: () => void): () => void {
    return this.surface.onMotionSettled?.(cb) ?? (() => {});
  }

  /** Subscribe to fresh touches landing while resting at the top wall. */
  onTopWallTouch(cb: () => void): () => void {
    return this.surface.onTopWallTouch?.(cb) ?? (() => {});
  }

  /** May we ask for another page of history to reach the current intent? */
  wantsOlder(hasMoreOlder: boolean): boolean {
    return canSeek(this.state, { rowLoaded: this.rowLoaded(), hasMoreOlder });
  }

  /**
   * A restore that can never land — see `restoreUnreachable`.
   *
   * The caller converts it to "open at the newest message". It is asked on
   * every commit rather than once at mount, because the row may arrive: a tail
   * that happens to contain the remembered anchor satisfies the restore
   * normally, and only when the events have settled without it does the reader
   * belong at the end.
   */
  /** Current visual-only layout hold offset (`contentOffset`), or 0. */
  contentOffset(): number {
    return this.surface.contentOffset?.() ?? 0;
  }

  /** Is a mid-gesture layout-space hold currently applied? */
  holding(): boolean {
    return this.contentOffset() !== 0;
  }

  /**
   * Motion is over: fold any layout-space hold back into `scrollTop` in one
   * synchronous write before paint. Returns whether a hold was released.
   */
  releaseHeld(): boolean {
    if (!this.holding() || this.surface.inMotion()) return false;
    this.place();
    return true;
  }

  strandedRestore(hasMoreOlder: boolean, haveEvents = true): boolean {
    if (!haveEvents) return false;
    // Fast path: 99.9% of commits are FOLLOWING, IDLE, search hit, or a live
    // reading anchor — none of which can ever be a stranded restore. Checking
    // the state before touching the DOM avoids two full-list walks and ~12
    // forced layout reads on every streaming token.
    if (this.state.intent.at !== 'row' || this.state.intent.live) return false;
    if (this.surface.anchorHere() === null) return false;
    return restoreUnreachable(this.state, { rowLoaded: this.rowLoaded(), hasMoreOlder });
  }

  private rowLoaded(): boolean {
    return this.boxFor() !== null;
  }

  /** The box the current intent needs, or null if it names nothing loaded. */
  private boxFor(): RowBox | null {
    const { intent } = this.state;
    if (intent.at === 'row') return this.surface.rowBox(intent.id);
    if (intent.at === 'hit') return this.surface.hitBox();
    return null;
  }

  /**
   * Feed the machine an input, then satisfy whatever it now wants.
   *
   * Placing immediately is what makes an input FEEL like a command rather than a
   * request: a fold toggle holds the header in the same commit that changed its
   * height, and a re-entry places before paint, so the reader never sees the
   * pre-restore position.
   */
  dispatch(input: ScrollInput): void {
    // Typing clears the highlight even when none exists. Only a live hit needs
    // conversion to a reading position; a reader gesture already established it.
    const updated = next(this.state, input);
    if (input.t === 'search-cleared' && updated === this.state) return;
    if (input.t === 'hidden') {
      this.hidden = true;
      this.pendingReader = false;
      // A hidden pane loses its scroll anyway and is re-placed by anchor on
      // `shown`, so the hold is simply dropped, not paid.
      this.dropHold();
      this.state = updated;
      return;
    }
    if (input.t === 'shown' || input.t === 'mounted') {
      this.hidden = false;
      this.unanchoredFromEnd = null;
      if (input.t === 'mounted') this.dropHold();
    } else if (updated.intent.at !== 'nothing') {
      this.unanchoredFromEnd = null;
    } else if (input.t === 'reader-moved' && !this.hidden && this.surface.measurable()) {
      const geo = this.surface.geometry();
      if (geo.scrollHeight > geo.clientHeight) {
        this.unanchoredFromEnd = geo.scrollHeight - geo.scrollTop;
      }
    }
    this.state = updated;
    // Metadata/bookkeeping transitions must never force a programmatic
    // `scrollTop` write or drop an active hold — especially during an active
    // iOS momentum fling where `place(false)` would bypass `inMotion()`.
    if (input.t === 'sought') return;
    if (input.t === 'anchor-renamed') {
      if (this.was && this.was.id === input.from) {
        this.was = { ...this.was, id: input.to };
      }
      for (const b of this.backups) {
        if (b.anchor.id === input.from) {
          b.anchor = { ...b.anchor, id: input.to };
        }
      }
      return;
    }
    if (input.t === 'search-cleared' && this.surface.inMotion()) {
      this.settled();
      return;
    }
    // A reader input is the one thing that can change where they belong, so it
    // is the one thing that can change what we store. Note what does NOT reach
    // here: a height change, a scroll event we attributed to layout, a tick of
    // any clock. See `recordFor`.
    this.place(false);
  }

  /**
   * Satisfy the current intent, if it can be satisfied and is not already true.
   *
   * Called from every subscription that can change the document's geometry —
   * the ResizeObserver on the scroller and the list, and the commit that renders
   * new events. Idempotent by construction: `targetFor` computes an absolute
   * position from live geometry, so calling this twice in a row writes once.
   */
  /** Fold anything the reader has done into the shared observation. Called by
   *  every entry point, before either of them decides anything. */
  private observe(): void {
    this.intentSinceSettle += this.surface.takeReaderIntent();
  }

  /** How far content above the reader shifted since the last settle. */
  private documentShift(scrollTop: number): number {
    if (this.was && this.wasDocumentTop !== null) {
      const oldBox = this.surface.rowBox(this.was.id);
      if (oldBox) return oldBox.top + scrollTop - this.wasDocumentTop;
    }
    for (const b of this.backups) {
      const box = this.surface.rowBox(b.anchor.id);
      if (box) return box.top + scrollTop - b.docTop;
    }
    return 0;
  }

  private trackUnanchored(geo: ScrollGeometry): void {
    if (this.state.intent.at === 'nothing' && geo.scrollHeight > geo.clientHeight) {
      this.unanchoredFromEnd = geo.scrollHeight - geo.scrollTop;
    } else {
      this.unanchoredFromEnd = null;
    }
  }

  /**
   * Mid-gesture: cancel any UNPAID height shift above the reader since the last
   * settle by offsetting `.chat-list`, leaving `scrollTop` strictly untouched
   * for the active touch/momentum glide. Outside motion (or on explicit jumps):
   * drop the offset back to 0 so the accumulated shift becomes an ordinary
   * document shift paid in one `setScrollTop` write inside `place()`.
   */
  private adjustHold(hold: boolean): void {
    const get = this.surface.contentOffset;
    const set = this.surface.setContentOffset;
    if (!get || !set) return;
    const current = get.call(this.surface);
    if (!hold) {
      if (current !== 0) set.call(this.surface, 0);
      return;
    }
    const geo = this.surface.geometry();
    const shift = this.documentShift(geo.scrollTop);
    if (Math.abs(shift) <= 1) return;
    // Deduct whatever portion of `shift` the browser engine ALREADY paid via
    // scroll anchoring (`E` in `[min(0, shift), max(0, shift)]`) so a surface
    // with `paysAnchoring: true` is never double-compensated in layout space.
    let enginePaid = 0;
    if (this.sawTop !== null) {
      const deltaTop = geo.scrollTop - this.sawTop;
      const fromInput = this.intentSinceSettle;
      const maxTop = Math.max(0, geo.scrollHeight - geo.clientHeight);
      const clampedAtTop = geo.scrollTop <= 0 && fromInput < 0 && shift > 0;
      const clampedAtBottom = geo.scrollTop >= maxTop && fromInput > 0 && shift < 0;
      if (!clampedAtTop && !clampedAtBottom && Math.abs(deltaTop) > 0.01) {
        const raw = fromInput !== 0 ? deltaTop - fromInput : deltaTop;
        const minS = Math.min(0, shift);
        const maxS = Math.max(0, shift);
        enginePaid = Math.min(Math.max(raw, minS), maxS);
      }
    }
    const unpaid = shift - enginePaid;
    if (Math.abs(unpaid) > 1) {
      set.call(this.surface, current - unpaid);
    }
  }

  private dropHold(): void {
    if ((this.surface.contentOffset?.() ?? 0) !== 0) this.surface.setContentOffset?.(0);
  }

  place(reconcileReader = true): boolean {
    // Nothing to read — a hidden or mid-relayout pane. We have NOT looked, so
    // the gate stays shut.
    if (this.hidden || !this.surface.measurable()) return false;
    // The reader is holding a selection. Moving the view now takes the words
    // out from under their finger and, on iOS, collapses the selection — see
    // `selecting()` for the report this comes from. Deliberately BEFORE
    // `observe()`: nothing about this frame should be recorded as the reader's
    // position either, or the next place() would re-seat to a spot chosen
    // while they were busy.
    if (this.surface.selecting()) return false;
    this.observe();
    const moving = this.surface.inMotion();
    // Hold unpaid mid-gesture shifts in layout space (or release the hold back
    // into `scrollTop` once motion ends / on explicit navigation) BEFORE
    // measuring anything below, so every number describes what is on screen.
    this.adjustHold(reconcileReader && moving);
    const before = this.surface.geometry();
    /**
     * How far the document moved UNDER the reader, which is knowable on every
     * engine because it is a fact about content rather than about scrolling:
     * the anchor row's DOCUMENT coordinate shifts by exactly what was inserted
     * above it. Content appended BELOW does not move it, and so does not
     * appear here — which is the difference between a prepend, which the
     * reader must be carried through, and an append, which must not move them
     * at all.
     */
    const shift = this.documentShift(before.scrollTop);
    const stillDocument = Math.abs(shift) <= 1;
    /** A shrink the engine clamped to the new maximum: layout, by itself. */
    const clampedShrink =
      this.sawTop !== null &&
      before.scrollTop < this.sawTop &&
      before.scrollTop >= before.scrollHeight - before.clientHeight;
    const fromGeometry = this.sawTop === null ? 0 : before.scrollTop - this.sawTop;
    const fromInput = this.intentSinceSettle + this.unsettledGlideDelta;
    const readerTouched = fromInput !== 0;
    // During an active touch/momentum glide on a still document, even sub-1px
    // steps (e.g. 120Hz ProMotion deceleration frames) are the reader moving.
    const geometryMoved =
      stillDocument && !clampedShrink && (moving ? fromGeometry !== 0 : Math.abs(fromGeometry) > 1);
    const readerMoved = reconcileReader && this.state.placed && (readerTouched || geometryMoved);

    // We have looked. Everything below is about what we found; this is true
    // either way, including when the answer is "we do not know where the reader
    // belongs yet". See the `measured` input.
    this.state = next(this.state, { t: 'measured' });

    // ── NEVER WRITE `scrollTop` WHILE THE READER IS IN MOTION ───────────────
    // A passive commit or resize landing during a finger drag, iOS momentum
    // fling, or rubber-band bounce must never fight the user or abort WebKit
    // momentum. Any unpaid growth above the reader (lazy image decode, card
    // mutation, or a raced prepend) was already compensated visually by
    // `adjustHold(true)` above without touching `scrollTop`.
    if (reconcileReader && moving) {
      if (readerMoved) {
        this.wrote = null;
        const carried = this.sawTop === null ? null : this.sawTop + (stillDocument ? 0 : shift);
        this.state = next(this.state, {
          t: 'reader-moved',
          here: this.surface.anchorHere(),
          atEnd: this.followingAfter(before, carried, this.sawEnd, Math.sign(fromInput)),
        });
        this.trackUnanchored(before);
        this.pendingReader = true;
        this.settled();
        return true;
      }
      const vanishedLive =
        this.state.intent.at === 'row' &&
        this.state.intent.live === true &&
        this.surface.rowBox(this.state.intent.id) === null;
      if (!stillDocument || vanishedLive) {
        // Either an engine-paid shift moved `scrollTop` (with `unpaid === 0`),
        // or a live anchor row vanished in a boundary merge while `adjustHold`
        // preserved the visual frame via `backups`. Re-sync live intent and
        // baseline to the surviving row now on screen.
        if (this.state.intent.at === 'row' && this.state.intent.live) {
          const here = this.surface.anchorHere();
          if (here) {
            this.state = {
              ...this.state,
              intent: { at: 'row', id: here.id, offset: here.offset, live: true },
            };
          }
        }
        this.settled();
      }
      return false;
    }

    const geo = this.surface.geometry();
    const { intent } = this.state;
    let target = targetFor(intent, geo, this.boxFor());
    let recoveredUnanchored = false;
    if (target === null && intent.at === 'nothing' && this.unanchoredFromEnd !== null) {
      target = Math.min(
        Math.max(0, geo.scrollHeight - this.unanchoredFromEnd),
        Math.max(0, geo.scrollHeight - geo.clientHeight),
      );
      recoveredUnanchored = true;
    }
    let recoveredLive = false;
    if (target === null && intent.at === 'row' && intent.live) {
      // Live anchor vanished (leading ActionGroup merged with prepended actions,
      // or orphan tool_result consumed by its prepended tool_use). Hold the
      // exact viewport position via the first surviving row immediately below.
      for (const b of this.backups) {
        const box = this.surface.rowBox(b.anchor.id);
        if (!box) continue;
        target = targetFor(
          { at: 'row', id: b.anchor.id, offset: b.anchor.offset, live: true },
          geo,
          box,
        );
        recoveredLive = true;
        break;
      }
      if (!recoveredLive) {
        // Entire list replaced (e.g. /compact): re-anchor in place instead of
        // remaining stuck on a dead row id.
        const here = this.surface.anchorHere();
        if (here) {
          this.state = {
            ...this.state,
            intent: { at: 'row', id: here.id, offset: here.offset, live: true },
          };
        }
      }
    }
    if (target === null) {
      // We do not know where the reader belongs — the transcript has not
      // arrived, or the message is older than the loaded window. Leave the
      // scroll exactly where it is and let the seek page history in. This is
      // where a ratio fallback used to place a guess.
      this.settled();
      return false;
    }
    // When a wheel/input event arrived BEFORE the compositor applied its motion
    // (`before.scrollTop` still sits at `sawTop` or `sawTop + shift`), write only
    // `target` (the document shift compensation) and let the compositor apply
    // `fromInput` once on top of it — otherwise the delta is applied twice.
    // Also guards top-edge clamped input (`scrollTop === 0`) from jumping into a
    // newly prepended batch.
    const inputNotYetInScrollTop =
      this.sawTop !== null &&
      fromInput !== 0 &&
      ((Math.abs(before.scrollTop - this.sawTop) <= 0.01 && Math.abs(fromInput + shift) > 1) ||
        Math.abs(before.scrollTop - (this.sawTop + shift)) <= 0.01);
    let want = !readerMoved
      ? target
      : stillDocument || this.sawTop === null
        ? before.scrollTop
        : inputNotYetInScrollTop
          ? target
          : this.sawTop + shift + fromInput;
    const carried = this.sawTop === null ? null : this.sawTop + (stillDocument ? 0 : shift);
    const maxTop = Math.max(0, geo.scrollHeight - geo.clientHeight);
    let readerAtEnd = false;
    if (readerMoved) {
      const projectedTop = Math.min(Math.max(0, want), maxTop);
      readerAtEnd = this.followingAfter(
        { ...geo, scrollTop: projectedTop },
        carried,
        this.sawEnd,
        Math.sign(fromInput),
      );
      // A reader pushing toward the end while it grows is following, and
      // following means being AT the end — compute the final target BEFORE
      // writing so we perform at most ONE `setScrollTop` assignment per frame.
      if (!moving && readerAtEnd) {
        want = maxTop;
      }
    }
    let didWrite = false;
    if (!alreadyThere(want, geo.scrollTop)) {
      // Not already true, so pay. Where scroll anchoring has already put the
      // row back, the target equals the current position and we stay out of
      // the way — the double-pay defence, with no feature test.
      this.wrote = want;
      this.surface.setScrollTop(want);
      didWrite = true;
    }
    if ((recoveredLive || recoveredUnanchored) && !readerMoved) {
      const here = this.surface.anchorHere();
      if (here) {
        this.state = {
          ...this.state,
          intent: { at: 'row', id: here.id, offset: here.offset, live: true },
        };
        this.unanchoredFromEnd = null;
      } else if (recoveredUnanchored) {
        const afterGeo = this.surface.geometry();
        this.unanchoredFromEnd = afterGeo.scrollHeight - afterGeo.scrollTop;
      }
    }
    if (readerMoved) {
      // The reader is the authority: whatever they are looking at NOW is the
      // intent, including "the end", which is how following is regained. Read
      // after the write above, so the row recorded is the one they can see
      // rather than one the engine still owes for.
      this.wrote = !moving && readerAtEnd && didWrite ? want : null;
      const after = this.surface.geometry();
      this.state = next(this.state, {
        t: 'reader-moved',
        here: this.surface.anchorHere(),
        atEnd: readerAtEnd,
      });
      this.trackUnanchored(after);
      this.pendingReader = true;
    }
    // When a passive place() saw no reader motion, wrote nothing, and the
    // document was still, keep `sawTop` intact so slow continuous drags (<1px
    // per commit) accumulate past the 1px floor instead of being swallowed and
    // later reverted. Explicit dispatches (`reconcileReader === false`) always
    // settle so `was` and `backups` track the new intent.
    if (
      reconcileReader &&
      !didWrite &&
      !readerMoved &&
      stillDocument &&
      this.sawTop !== null &&
      this.was !== null
    ) {
      this.intentSinceSettle = 0;
      this.unsettledGlideDelta = 0;
      this.sawEnd = geo.scrollHeight - geo.clientHeight;
    } else {
      this.settled();
    }
    return readerMoved;
  }

  /**
   * Every exit from `place()` goes through here, and it is the only thing that
   * updates the discriminator's baseline.
   *
   * One refresh rather than one per branch, because a mutation test could not
   * distinguish two of the three per-branch assignments from dead code — and an
   * assignment I cannot demonstrate the need for, to a value the reader-vs-layout
   * decision depends on, is the exact shape of the bugs this rewrite is undoing.
   * Read AFTER any write, so it describes the document as the reader will next
   * see it: otherwise the scroll event our own assignment is about to produce
   * would compare against a position that no longer exists and read as a gesture.
   */
  private settled(): void {
    // The reader's travel has been accounted for by whoever just acted on it.
    this.intentSinceSettle = 0;
    this.unsettledGlideDelta = 0;
    this.was = this.surface.anchorHere();
    const geo = this.surface.geometry();
    this.sawTop = geo.scrollTop;
    this.sawEnd = geo.scrollHeight - geo.clientHeight;
    this.wasDocumentTop = this.was ? this.was.offset + this.sawTop : null;
    this.backups = this.was
      ? (this.surface.backupAnchors?.(this.was.id) ?? []).map((anchor) => ({
          anchor,
          docTop: anchor.offset + geo.scrollTop,
        }))
      : [];
  }

  /**
   * A scroll event arrived. Decide whether it was the reader, and if so, where
   * they now want to be.
   *
   * Returns true when the caller should re-write the stored record — i.e. when
   * the reader chose a new position. Everything else is layout, and layout has
   * no opinion about where the reader belongs.
   */
  onScroll(): boolean {
    if (this.hidden || !this.surface.measurable()) return false;
    this.observe();
    const moving = this.surface.inMotion();
    // The scroll handler is often the FIRST to see a decode above the reader
    // (HTML rendering order runs `scroll` before `ResizeObserver`). Hold any
    // unpaid shift here too so the frame paints with zero jolt. Never release
    // inside `onScroll()` — a release writes `scrollTop`, which belongs to
    // `place()` / `releaseHeld()`.
    if (moving) this.adjustHold(true);
    const geo = this.surface.geometry();
    const prevTop = this.sawTop;
    const prevEnd = this.sawEnd;
    const here = this.surface.anchorHere();
    const shift = this.documentShift(geo.scrollTop);
    const documentShifted = Math.abs(shift) > 1;
    const isReader = scrollEventIsTheReader({
      wrote: this.wrote,
      scrollTop: geo.scrollTop,
      here,
      was: this.was,
      placed: this.state.placed,
      documentShifted,
      // Any nonzero input is a person — see `readerTouched` in `place()`.
      inputMoved: this.intentSinceSettle !== 0,
      movedDuringMotion: moving && prevTop !== null && geo.scrollTop !== prevTop,
    });
    const isOwnWrite = this.wrote !== null && alreadyThere(this.wrote, geo.scrollTop);
    // Any browser scroll-anchoring payment `E` for a document shift `shift`
    // must lie in `[min(0, shift), max(0, shift)]`. When `scroll` fires BEFORE
    // `ResizeObserver`/`place()` on a shifted frame (standard HTML rendering
    // order) and `scrollTop - prevTop` moved strictly OUTSIDE that range (e.g.
    // an upward momentum glide `-80px` during a `+300px` image decode), that
    // excess is proven reader motion: preserve `sawTop` and record the delta
    // for `place()` instead of clobbering `sawTop` and erasing the glide.
    let provenGlideOutsideShift = 0;
    if (!isReader && documentShifted && prevTop !== null) {
      const deltaTop = geo.scrollTop - prevTop;
      const minShift = Math.min(0, shift);
      const maxShift = Math.max(0, shift);
      const excess =
        deltaTop < minShift ? deltaTop - minShift : deltaTop > maxShift ? deltaTop - maxShift : 0;
      if (moving ? excess !== 0 : Math.abs(excess) > 1) {
        provenGlideOutsideShift = excess;
        this.unsettledGlideDelta = excess;
      }
    }
    // Refresh `sawTop` for reader moves, our own writes, and in-range engine
    // adjustments — but NOT when a sub-pixel move on a still document was
    // ignored under the 1px floor, nor when an out-of-range glide on a shifted
    // frame is waiting for `place()` to reconcile against `prevTop`.
    if (
      isReader ||
      isOwnWrite ||
      (documentShifted && provenGlideOutsideShift === 0) ||
      prevTop === null
    ) {
      this.sawTop = geo.scrollTop;
    }
    this.sawEnd = geo.scrollHeight - geo.clientHeight;
    const pending = this.pendingReader;
    this.pendingReader = false;
    if (!isReader) return pending;
    // `wrote` is cleared BEFORE dispatching, so the reader's own position cannot
    // be excused as "our own write arriving" on the strength of a number they
    // have since scrolled away from.
    this.wrote = null;
    const atEnd = this.followingAfter(geo, prevTop, prevEnd, Math.sign(this.intentSinceSettle));
    if (moving) {
      // Mid-touch / mid-fling: record the reader's intent (including regaining
      // FOLLOWING near the bottom) WITHOUT calling `setScrollTop` — writing
      // `maxScrollTop` 39px ahead of a downward thumb drag yanks the list out
      // from under the finger or aborts a downward momentum fling.
      this.state = next(this.state, { t: 'reader-moved', here, atEnd });
      this.trackUnanchored(geo);
      this.settled();
    } else {
      // The reader is the authority. Whatever they are looking at now IS the
      // intent — including "the end", which is how following is regained.
      this.dispatch({ t: 'reader-moved', here, atEnd });
    }
    return true;
  }

  /** The record to store for the current state, or null for "write nothing". */
  record(sid: string | null): ChatScrollMem | null {
    if (!this.surface.measurable()) return null;
    if (this.hidden) return recordFor(this.state, { caughtUp: false, sid });
    return recordFor(this.state, { caughtUp: readerIsCaughtUp(this.surface.geometry()), sid });
  }

  /**
   * Is the reader still following the tail, after a move they just made?
   *
   * ── WHY DIRECTION, AND NOT JUST THE BAND ──────────────────────────────────
   * The band alone made the bottom 40 px a DEAD ZONE. Measured in Chrome against
   * the live chat, from a reader parked exactly at the end:
   *
   *     upward notch    net movement    writes
   *        10 px            0 px          1
   *        25 px            0 px          1
   *        39 px            0 px          1
   *        45 px           45 px          0
   *        80 px           80 px          0
   *
   * Zero, not "moved then sprang back" — the write lands in the same turn as the
   * reader's own scroll event, so nothing is ever painted at the new position.
   * The reader pushes and the page does not move. That is the reported symptom
   * verbatim: "if I go all the way to the bottom of this chat and try to scroll
   * back it resists".
   *
   * And the docstring this replaces already described the right behaviour —
   * "nudging up a line to re-read something should stop the log scrolling itself
   * under you" — it was just wrong about the number being tight enough to do it.
   * 40 px is three lines, and a trackpad's opening notches are 10–30 px, so the
   * start of every gentle upward gesture landed inside it. Lowering the number
   * only shrinks the dead zone: a trackpad ramps from 1–2 px, so SOME threshold
   * always eats the first events of a slow gesture.
   *
   * So the band stops being the whole answer. A reader who moved AWAY from the
   * end is not following, at any distance — that is what the gesture MEANT, and
   * it needs no threshold to be read correctly. The band keeps the only job it
   * was ever right about: deciding whether a move TOWARD the end (or one that
   * did not change `scrollTop` at all) has arrived close enough to count as
   * catching up, so following is regained by scrolling back down without having
   * to land on the exact pixel.
   *
   * Still deliberately NOT the re-entry threshold (160 px, `readerIsCaughtUp`):
   * a nudge should stop the log scrolling under you now, and should not park you
   * in history tomorrow. Persisting the first as the second is the bug that
   * stranded a reader 5701 px up after a single wheel notch.
   */
  private followingAfter(
    geo: ScrollGeometry,
    prevTop: number | null,
    /** The end as of that observation, before anything since grew the document. */
    prevEnd: number | null,
    /** The sign of the reader's input since the last settle, 0 for none. */
    inputDirection: number,
  ): boolean {
    // ── A SHRINK IS NOT A GESTURE ───────────────────────────────────────────
    // `place()` has always known this (see `clampedShrink` there); this did
    // not, and the two have to agree or the mechanism decides different things
    // about one frame depending on which entry point saw it.
    //
    // The case is a reader sitting AT the bottom while the document gets
    // shorter under them — which is what a queued message draining does: the
    // pending row is removed and the turn that replaces it is briefly smaller.
    // The engine clamps `scrollTop` to the new maximum, and that clamp is a
    // DECREASE, which the test below read as "they scrolled up, stop
    // following". Following was dropped and the reader parked just above the
    // tail; the content then re-grew and left them stranded there, so the next
    // wheel notch was spent getting back to a bottom that kept moving.
    // Measured on a live chat with six messages queued: scrollTop 5227 -> 5182
    // as the maximum went 5227 -> 5182, no write from this class involved.
    // Reported as "it won't let me scroll down all the way and it goes into a
    // jumpy frenzy".
    //
    // Still at the maximum ⇒ nobody moved away from anything; the floor came up.
    // Pulled past the bottom in iOS rubber-band overscroll (`el.scrollTop > max`):
    // the reader is literally past the last pixel of the conversation, so slight
    // thumb relaxation while still overscrolled never detaches following.
    if ((this.surface.overscroll?.() ?? 0) > 0) return true;
    const clampedShrink =
      prevTop !== null &&
      geo.scrollTop < prevTop &&
      geo.scrollTop >= geo.scrollHeight - geo.clientHeight - 1;
    //
    // …unless somebody DID push: a wheel the clamp absorbed is still a wheel.
    // Which is the general rule — when `scrollTop` says nothing about the
    // direction (it has not moved yet, or it cannot move), the input does.
    const moved =
      prevTop === null || clampedShrink || geo.scrollTop === prevTop
        ? inputDirection
        : Math.sign(geo.scrollTop - prevTop);
    // Moved away from the tail. Their intent is the one thing that cannot be
    // overruled by arithmetic about where they happen to have ended up.
    if (moved < 0) return false;
    // A move TOWARD the end that reached the end they could SEE has caught up,
    // even if output landed below it in the same frame. Measuring only against
    // the new end makes a bottom that runs away a bottom nobody can reach: each
    // drag arrives, an append lands, and they are 150px short again — the
    // queued-messages "I can't scroll down, only the button works". It is also
    // what keeps a reader at the bottom pushing DOWN following: a wheel-down
    // there cannot move `scrollTop`, a trackpad fling that lands there keeps
    // sending momentum wheel events for a second, and the growth that arrives
    // meanwhile is not a distance they fell behind by.
    if (moved > 0 && prevEnd !== null && prevEnd - geo.scrollTop < FOLLOW_THRESHOLD_PX) return true;
    return geo.scrollHeight - geo.scrollTop - geo.clientHeight < FOLLOW_THRESHOLD_PX;
  }
}

export const FOLLOW_THRESHOLD_PX = 40;
