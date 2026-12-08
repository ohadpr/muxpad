import type { ScrollSurface } from './chat-scroll-controller';
/**
 * The DOM behind `ScrollSurface` — the only file that measures a chat log.
 *
 * Split out from `ChatPane.tsx` so the measuring and the deciding are in
 * different files: everything above this line is arithmetic over plain numbers
 * and is tested against a deterministic layout (`chat-scroll-sim.ts`), and
 * everything in here is `getBoundingClientRect`. When the two lived together,
 * five call sites each re-derived "is this box real?", "which row is the reader
 * on?" and "what is the viewport top?" from the element, and they did not all
 * agree.
 */
import type { Anchor, RowBox, ScrollGeometry } from './chat-scroll-intent';

/**
 * The attribute carrying a row's event id.
 *
 * Only TOP-LEVEL children of `.chat-list` have it: the lookups here assume
 * `[data-eid]` boxes are siblings in document order, so their tops are
 * monotonic, which is what makes the binary search below legal.
 */
export const ANCHOR_ATTR = 'data-eid';

/**
 * The smallest box worth measuring.
 *
 * A pane hidden with `display:none` reports `clientHeight` 0 (and usually
 * `scrollTop` 0), and every answer derived from that is a lie — a target
 * computed against it is "the top of the log", and a record written from it
 * names the oldest loaded row. Mid-relayout a visible pane can report the same
 * thing for a frame. 40px is below any real chat viewport and above every
 * degenerate one.
 */
const MIN_MEASURABLE = 40;
const MAX_BACKUP_ANCHORS = 16;

/**
 * Index of the first row still (at least partly) on screen: the first whose
 * BOTTOM is below the viewport top. That row is the one the reader's eye is
 * anchored to, and the only one whose identity survives the document changing
 * around it.
 *
 * Binary search, because this runs off scroll events and each probe costs a
 * `getBoundingClientRect` — a linear scan over a few hundred rows would be a
 * per-frame layout tax on a chat that is doing nothing wrong.
 *
 * Returns `count` when every row is above the line (the reader is past the end —
 * only reachable transiently mid-relayout).
 */
export function firstVisibleRow(
  count: number,
  bottomOf: (i: number) => number,
  viewportTop: number,
): number {
  let lo = 0;
  let hi = count; // invariant: the answer is in [lo, hi]
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (bottomOf(mid) > viewportTop) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

/** The anchorable rows, in document order. */
function anchorRows(el: HTMLElement): HTMLElement[] {
  const list = el.querySelector('.chat-list');
  const out: HTMLElement[] = [];
  for (const child of list?.children ?? []) {
    if (child instanceof HTMLElement && child.hasAttribute(ANCHOR_ATTR)) out.push(child);
  }
  return out;
}

/**
 * A `ScrollSurface` over a real scroll container.
 *
 * `getEl` rather than an element, because the container is a ref that is null
 * before mount and swapped when the pane's tree changes (the harness picker
 * renders a different tree with no `.chat-scroll` in it).
 *
 * `findHit` is how a search jump's target is resolved: the MARK inside the
 * matched row when there is one, because a hit two thousand pixels down a long
 * answer is not "brought into view" by putting the top of that answer on screen.
 */
export function domScrollSurface(getEl: () => HTMLElement | null): ScrollSurface {
  const viewportTop = (el: HTMLElement) => el.getBoundingClientRect().top;
  /**
   * How far `el.scrollTop` is currently outside `[0, max]` — nonzero during an
   * iOS rubber-band bounce at the top (< 0) or bottom (> max).
   *
   * `geometry()` clamps `scrollTop` into `[0, max]`, while
   * `getBoundingClientRect()` reports the unclamped visual position shifted by
   * `-overscroll`. Adding `overscroll` back puts row tops and offsets in the
   * exact same clamped-viewport coordinate system as `geometry().scrollTop`, so
   * `row.top + geo.scrollTop === rowDocTop` stays true even mid-bounce — and
   * `place()` never computes a bogus `+50px` target or phantom document shift
   * while the user is rubber-banding at the top of the chat.
   */
  const OVERSCROLL_EPSILON = 1;
  const overscroll = (el: HTMLElement): number => {
    const raw = el.scrollTop;
    const max = Math.max(0, el.scrollHeight - el.clientHeight);
    const clamped = Math.min(Math.max(0, raw), max);
    const diff = raw - clamped;
    // Ignore sub-pixel Retina rounding remainders (e.g. scrollTop=5000.333 vs
    // integer scrollHeight-clientHeight=5000 on 3x iPhones): treating 0.333px
    // as rubber-band overscroll latches `inMotion()` true for 5 full seconds
    // after any stationary tap at the bottom.
    return Math.abs(diff) > OVERSCROLL_EPSILON ? diff : 0;
  };
  const isOverscrolled = (el: HTMLElement): boolean => overscroll(el) !== 0;

  /**
   * The reader's own movement, accumulated from INPUT and read by `place()`.
   *
   * Listening for it is the only way to know it. A prepend and a gesture
   * arriving in the same frame add up inside one `scrollTop`, and the engine's
   * share of that sum is anything from nothing to all of it depending on
   * browser and version — so the sum cannot be taken apart afterwards. It was
   * tried: the old rule believed the reader only when the document had not
   * moved, which is never true on the frames where history lands, so scrolling
   * up handed back about one frame in twelve.
   *
   * Listeners are attached lazily on first read and are passive, so none of
   * this can delay a scroll.
   */
  let readerIntent = 0;
  let wired: HTMLElement | null = null;
  /** Mid-gesture visual-only offset applied to `.chat-list` (`position: relative; top`). */
  let held = 0;
  let heldList: HTMLElement | null = null;
  let lastTouchY: number | null = null;
  let lastTouchX: number | null = null;
  let touchStartY: number | null = null;
  let touchStartTop = 0;
  let touchDragged = false;

  /**
   * The reader's motion lifecycle — a finger on the glass, then the glide
   * that outlives it.
   *
   * MEASURED, NOT DELIVERED. The glide is detected by watching the position
   * move, not by waiting for events, and two earlier versions failed on
   * exactly that:
   *
   *   · a window extended by `scroll` events could only extend one already
   *     open, so a single slow frame — and a history commit is a slow frame —
   *     closed it for good and the next page landed mid-glide anyway.
   *     Measured: 4577px of history arriving during one flick.
   *   · `scrollend` is the exact signal and is useless here. Chromium fires
   *     one after EVERY discrete scroll including our own writes — 60 across
   *     one flick sequence — each ending the glide early.
   *
   * `GLIDE_MAX_MS` is an absolute ceiling sized for iOS's normal deceleration
   * curve (a brisk iPhone flick glides for 2.5–4.5s — 1600ms cut off mid-fling
   * and flushed deferred history right into the momentum scroll). `GLIDE_QUIET_MS`
   * ends the window promptly once `scrollTop` stops changing.
   */
  let touching = false;
  let glideDeadline = 0;
  let lastSeenTop = -1;
  let lastRawTop = 0;
  let lastMovedAt = 0;
  let lastVelocity = 0;
  let lastTouchEndAt = 0;
  let lastWheelAt = 0;
  let lastKeyAt = 0;
  let unattributedFastSteps = 0;
  let lastUnattributedAt = 0;
  let lastUnattributedDir = 0;
  let quietTimer: ReturnType<typeof setTimeout> | undefined;
  const motionSettledListeners = new Set<() => void>();
  const topWallTouchListeners = new Set<() => void>();
  const GLIDE_QUIET_MS = 140;
  /** When the last observed scroll frame was still moving at >= 1,000 px/s
   *  (1.0 px/ms), a heavy main-thread React/Markdown commit stalling WebContent
   *  for 150–300ms cannot have physically stopped the UIProcess fling in 0px. */
  const GLIDE_FAST_STALL_MS = 320;
  /** Shorter settle at the top wall (`scrollTop <= 1`, not overscrolled), where
   *  upward momentum has already hit the ceiling and bounced back. */
  const TOP_WALL_SETTLE_MS = 48;
  const GLIDE_MAX_MS = 5000;
  /** Grace window after touchend/touchcancel for fast or slightly diagonal
   *  thumb flicks whose first momentum `scroll` arrives after contact ends. */
  const POST_TOUCH_GRACE_MS = 180;

  let cachedRowId: string | null = null;
  let cachedRowEl: HTMLElement | null = null;

  const findRowEl = (el: HTMLElement, id: string): HTMLElement | null => {
    const list = el.querySelector('.chat-list');
    if (!list) return null;
    if (
      cachedRowId === id &&
      cachedRowEl &&
      cachedRowEl.parentElement === list &&
      cachedRowEl.getAttribute(ANCHOR_ATTR) === id
    ) {
      return cachedRowEl;
    }
    for (const child of list.children) {
      if (child instanceof HTMLElement && child.getAttribute(ANCHOR_ATTR) === id) {
        cachedRowId = id;
        cachedRowEl = child;
        return child;
      }
    }
    return null;
  };

  const clearQuietTimer = () => {
    if (quietTimer !== undefined) {
      clearTimeout(quietTimer);
      quietTimer = undefined;
    }
  };

  const notifyMotionSettled = () => {
    for (const cb of motionSettledListeners) cb();
  };

  const quietWindowFor = (top: number, max: number): number => {
    if (top > 0 && top < max && lastVelocity >= 1.0) return GLIDE_FAST_STALL_MS;
    if (top <= 1) return TOP_WALL_SETTLE_MS;
    return GLIDE_QUIET_MS;
  };

  /** Once a genuine rubber-band bounce (`< -epsilon` or `> max + epsilon`)
   *  lands back on its boundary (`0` or `max`), UIScrollView momentum is spent. */
  const rubberBandSettled = (prevRaw: number, top: number, max: number): boolean =>
    (prevRaw < -OVERSCROLL_EPSILON && top >= -OVERSCROLL_EPSILON && top <= OVERSCROLL_EPSILON) ||
    (prevRaw > max + OVERSCROLL_EPSILON &&
      top >= max - OVERSCROLL_EPSILON &&
      top <= max + OVERSCROLL_EPSILON);

  const isStillMoving = (el: HTMLElement): boolean => {
    if (touching) return true;
    const now = Date.now();
    if (glideDeadline === 0 || now > glideDeadline) {
      glideDeadline = 0;
      lastVelocity = 0;
      return false;
    }
    const top = el.scrollTop;
    const max = Math.max(0, el.scrollHeight - el.clientHeight);
    if (top !== lastSeenTop) {
      if (rubberBandSettled(lastRawTop, top, max)) {
        glideDeadline = 0;
        lastVelocity = 0;
        lastSeenTop = top;
        lastRawTop = top;
        clearQuietTimer();
        return false;
      }
      const dt = Math.max(1, now - lastMovedAt);
      lastVelocity = Math.abs(top - lastSeenTop) / dt;
      lastSeenTop = top;
      lastRawTop = top;
      lastMovedAt = now;
      return true;
    }
    if (isOverscrolled(el)) return true;
    const quietMs = quietWindowFor(top, max);
    const active = now - lastMovedAt < quietMs;
    if (!active) {
      glideDeadline = 0;
      lastVelocity = 0;
    }
    return active;
  };

  const scheduleQuietCheck = (el: HTMLElement) => {
    clearQuietTimer();
    if (motionSettledListeners.size === 0 || touching || glideDeadline === 0) return;
    const now = Date.now();
    const max = Math.max(0, el.scrollHeight - el.clientHeight);
    const quietMs = isOverscrolled(el) ? GLIDE_QUIET_MS : quietWindowFor(el.scrollTop, max);
    const untilQuiet = Math.max(0, lastMovedAt + quietMs - now);
    const untilMax = Math.max(0, glideDeadline - now);
    const wait = Math.min(isOverscrolled(el) ? GLIDE_QUIET_MS : untilQuiet, untilMax);
    quietTimer = setTimeout(
      () => {
        quietTimer = undefined;
        const cur = getEl();
        if (!cur || !isStillMoving(cur)) {
          glideDeadline = 0;
          lastVelocity = 0;
          notifyMotionSettled();
        } else {
          scheduleQuietCheck(cur);
        }
      },
      Math.max(1, wait),
    );
  };

  const endContact = (el: HTMLElement) => {
    const now = Date.now();
    const raw = el.scrollTop;
    const max = Math.max(0, el.scrollHeight - el.clientHeight);
    const moved = touchDragged || raw !== touchStartTop || isOverscrolled(el);
    // Any upward pull remaining once `scrollTop` already hit <= 0 (or downward
    // pull past `max`) clamped against the boundary and will never produce
    // content scroll — drop it now so it cannot leak into a later stationary
    // `deferredOlder` prepend flush.
    if ((raw <= 0 && readerIntent < 0) || (raw >= max && readerIntent > 0)) {
      readerIntent = 0;
    }
    lastTouchY = null;
    lastTouchX = null;
    touchStartY = null;
    touchDragged = false;
    touching = false;
    lastSeenTop = raw;
    lastRawTop = raw;
    lastTouchEndAt = now;
    if (moved) {
      glideDeadline = now + GLIDE_MAX_MS;
      lastMovedAt = now;
      scheduleQuietCheck(el);
    } else {
      // Plain stationary tap (e.g. tapping a fold header or "Load earlier", or
      // tapping to halt a fling): no glide follows unless a fast-flick momentum
      // scroll arrives within POST_TOUCH_GRACE_MS.
      glideDeadline = 0;
      lastVelocity = 0;
      clearQuietTimer();
      notifyMotionSettled();
    }
  };

  const wire = (el: HTMLElement) => {
    if (wired === el) return;
    wired = el;
    touching = false;
    glideDeadline = 0;
    lastVelocity = 0;
    unattributedFastSteps = 0;
    clearQuietTimer();
    el.addEventListener(
      'wheel',
      (e) => {
        const w = e as WheelEvent;
        // ── NOT EVERY WHEEL IS A VERTICAL GESTURE ──────────────────────────
        // Any nonzero input now counts as the reader (see `place()`), so what
        // is let in here matters more than when a 1px floor ate the noise. A
        // sideways swipe across a code block carries a pixel or two of deltaY,
        // and a pinch-zoom arrives as a ctrl-wheel. Neither is the reader
        // leaving the tail, and reading them as that ends following mid-reply.
        if (w.ctrlKey || Math.abs(w.deltaX) > Math.abs(w.deltaY)) return;
        lastWheelAt = Date.now();
        unattributedFastSteps = 0;
        readerIntent += w.deltaY;
      },
      { passive: true },
    );
    el.addEventListener(
      'touchstart',
      (e) => {
        const touches = (e as TouchEvent).touches;
        const wasAtTopWall = !touching && el.scrollTop <= 1 && !isOverscrolled(el);
        touching = true;
        glideDeadline = 0;
        lastVelocity = 0;
        unattributedFastSteps = 0;
        clearQuietTimer();
        lastSeenTop = el.scrollTop;
        lastRawTop = el.scrollTop;
        touchStartTop = el.scrollTop;
        if (touches.length === 1 && touches[0]) {
          lastTouchY = touches[0].clientY;
          lastTouchX = touches[0].clientX;
          touchStartY = touches[0].clientY;
          touchDragged = false;
        } else {
          lastTouchY = null;
          lastTouchX = null;
          touchStartY = null;
        }
        if (wasAtTopWall && topWallTouchListeners.size > 0) {
          for (const cb of topWallTouchListeners) cb();
        }
      },
      { passive: true },
    );
    el.addEventListener(
      'touchmove',
      (e) => {
        const touches = (e as TouchEvent).touches;
        // Ignore multi-touch pinch-zoom so it never registers as vertical scroll.
        if (touches.length !== 1 || !touches[0]) {
          lastTouchY = null;
          lastTouchX = null;
          return;
        }
        const t = touches[0];
        if (lastTouchY !== null && lastTouchX !== null) {
          const dy = t.clientY - lastTouchY;
          const dx = t.clientX - lastTouchX;
          // Ignore mostly-horizontal swipes (code blocks / tables).
          if (Math.abs(dx) <= Math.abs(dy)) {
            // Only accumulate in-document scroll travel; rubber-band stretch or
            // relaxation outside `[0, max]` is not content scrolling.
            if (overscroll(el) === 0) {
              // A finger moving DOWN scrolls the content UP, hence the negation.
              readerIntent -= dy;
            }
            if (touchStartY !== null && Math.abs(t.clientY - touchStartY) >= 4) {
              touchDragged = true;
            }
          }
        }
        lastTouchY = t.clientY;
        lastTouchX = t.clientX;
      },
      { passive: true },
    );
    el.addEventListener(
      'touchend',
      (e) => {
        const touches = (e as TouchEvent).touches;
        if (touches.length > 0) {
          // Another finger is still on the glass.
          if (touches.length === 1 && touches[0]) {
            lastTouchY = touches[0].clientY;
            lastTouchX = touches[0].clientX;
          } else {
            lastTouchY = null;
            lastTouchX = null;
          }
          return;
        }
        endContact(el);
      },
      { passive: true },
    );
    el.addEventListener('touchcancel', () => endContact(el), { passive: true });
    // Keep glide timestamps fresh on every native scroll frame, not only on the
    // quiet timer, while our own `setScrollTop` updates `lastSeenTop` so our
    // writes never falsely open or extend a glide. Also catches brisk/diagonal
    // flicks whose first momentum scroll arrives right after `touchend`.
    el.addEventListener(
      'scroll',
      () => {
        const top = el.scrollTop;
        if (touching) {
          lastRawTop = top;
          return;
        }
        const now = Date.now();
        const max = Math.max(0, el.scrollHeight - el.clientHeight);
        if (glideDeadline !== 0) {
          if (rubberBandSettled(lastRawTop, top, max)) {
            glideDeadline = 0;
            lastVelocity = 0;
            lastSeenTop = top;
            lastRawTop = top;
            clearQuietTimer();
            notifyMotionSettled();
            return;
          }
          if (top !== lastSeenTop) {
            const dt = Math.max(1, now - lastMovedAt);
            lastVelocity = Math.abs(top - lastSeenTop) / dt;
            lastSeenTop = top;
            lastRawTop = top;
            lastMovedAt = now;
            scheduleQuietCheck(el);
          }
          return;
        }
        if (top === lastSeenTop) return;
        // Catch brisk/diagonal thumb flicks whose first momentum scroll arrives
        // just after `touchend`. Keep `lastVelocity = 0` on the opening frame
        // so a single step settles under the standard 140ms quiet window unless
        // a second fast momentum frame follows.
        if (lastTouchEndAt > 0 && now - lastTouchEndAt <= POST_TOUCH_GRACE_MS) {
          glideDeadline = now + GLIDE_MAX_MS;
          lastMovedAt = now;
          lastVelocity = 0;
          lastSeenTop = top;
          lastRawTop = top;
          scheduleQuietCheck(el);
          return;
        }
        // Detect non-touch native scroll animations (e.g. iOS status-bar
        // tap-to-top, which delivers zero touch/wheel/key events to the DOM).
        if (now - lastWheelAt >= 500 && now - lastKeyAt >= 500) {
          const delta = top - lastSeenTop;
          const dir = Math.sign(delta);
          const dt = now - lastUnattributedAt;
          if (
            lastSeenTop >= 0 &&
            lastUnattributedAt > 0 &&
            dt <= 80 &&
            Math.abs(delta) >= 40 &&
            dir === lastUnattributedDir
          ) {
            unattributedFastSteps++;
            if (unattributedFastSteps >= 2) {
              glideDeadline = now + GLIDE_MAX_MS;
              lastMovedAt = now;
              lastVelocity = Math.abs(delta) / Math.max(1, dt);
              scheduleQuietCheck(el);
            }
          } else {
            unattributedFastSteps = lastSeenTop >= 0 && Math.abs(delta) >= 40 ? 1 : 0;
          }
          lastUnattributedAt = now;
          lastUnattributedDir = dir;
          lastSeenTop = top;
          lastRawTop = top;
        }
      },
      { passive: true },
    );
    // The keys that scroll. The exact pixel amount is the engine's business;
    // what `place()` needs is the SIGN and that it was a person.
    el.addEventListener('keydown', (e) => {
      const ke = e as KeyboardEvent;
      const k = ke.key;
      if (k === 'ArrowUp' || k === 'PageUp' || k === 'Home' || (k === ' ' && ke.shiftKey)) {
        lastKeyAt = Date.now();
        unattributedFastSteps = 0;
        readerIntent -= 40;
      } else if (
        k === 'ArrowDown' ||
        k === 'PageDown' ||
        k === 'End' ||
        (k === ' ' && !ke.shiftKey)
      ) {
        lastKeyAt = Date.now();
        unattributedFastSteps = 0;
        readerIntent += 40;
      }
    });
  };

  return {
    /**
     * A selection the reader is actually holding, inside THIS surface.
     *
     * Three conditions, each ruling out a false positive that would freeze the
     * view for no reason:
     *   · non-collapsed — a caret is not a selection, and a plain tap leaves
     *     one behind on mobile;
     *   · anchored inside this scroller — a selection in another pane, the
     *     composer or the rail is none of our business;
     *   · the surface exists at all.
     */
    selecting(): boolean {
      const el = getEl();
      if (!el) return false;
      const sel = typeof document === 'undefined' ? null : document.getSelection();
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) return false;
      const node = sel.anchorNode;
      if (!node) return false;
      const host = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
      return !!host && el.contains(host);
    },

    overscroll(): number {
      const el = getEl();
      return el ? overscroll(el) : 0;
    },

    inMotion(): boolean {
      const el = getEl();
      if (!el) return false;
      wire(el);
      return isStillMoving(el);
    },

    onMotionSettled(cb: () => void): () => void {
      const el = getEl();
      if (el) wire(el);
      motionSettledListeners.add(cb);
      if (el && glideDeadline > 0 && !touching) scheduleQuietCheck(el);
      return () => {
        motionSettledListeners.delete(cb);
        if (motionSettledListeners.size === 0) clearQuietTimer();
      };
    },

    onTopWallTouch(cb: () => void): () => void {
      const el = getEl();
      if (el) wire(el);
      topWallTouchListeners.add(cb);
      return () => {
        topWallTouchListeners.delete(cb);
      };
    },

    takeReaderIntent(): number {
      const el = getEl();
      if (el) wire(el);
      const d = readerIntent;
      readerIntent = 0;
      return d;
    },
    geometry(): ScrollGeometry {
      const el = getEl();
      if (!el) return { scrollTop: 0, scrollHeight: 0, clientHeight: 0 };
      return {
        // CLAMPED on the way in. iOS rubber-band reports a `scrollTop` outside
        // [0, max] for the whole bounce, and a reader paging older history is at
        // the top mid-bounce by construction — so an unclamped reading became a
        // position 40px into the newly prepended page instead of on the same
        // messages. Clamping where the number is READ fixes it for every
        // consumer at once; the previous design clamped it at three of the five
        // places that used it.
        scrollTop: Math.min(
          Math.max(0, el.scrollTop),
          Math.max(0, el.scrollHeight - el.clientHeight),
        ),
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
      };
    },

    measurable(): boolean {
      const el = getEl();
      return !!el && el.clientHeight >= MIN_MEASURABLE;
    },

    rowBox(id: string): RowBox | null {
      const el = getEl();
      if (!el) return null;
      const row = findRowEl(el, id);
      if (!row) return null;
      const r = row.getBoundingClientRect();
      return { top: r.top - viewportTop(el) + overscroll(el), height: r.height };
    },

    anchorHere(): Anchor | null {
      const el = getEl();
      if (!el) return null;
      const rows = anchorRows(el);
      if (rows.length === 0) return null;
      const top = viewportTop(el);
      const os = overscroll(el);
      const i = firstVisibleRow(
        rows.length,
        (k) => (rows[k] as HTMLElement).getBoundingClientRect().bottom + os,
        // +1 so a row whose bottom sits exactly on the line counts as past it,
        // which is what "still on screen" has to mean at the clip edge.
        top + 1,
      );
      // `firstVisibleRow` returns `count` when every row is above the line. That
      // is NOT only a transient: the streaming reply and the queued rows carry
      // no `data-eid`, so it is the steady state whenever that tail is taller
      // than the viewport and the reader is inside it. The last row, at its
      // true (large, negative) offset, is still the best available description
      // of where the reader is — and a live intent honours it as measured (see
      // the stale-offset rule in `targetFor`, which is for restores only).
      const row = rows[Math.min(i, rows.length - 1)];
      const id = row?.getAttribute(ANCHOR_ATTR);
      if (!row || !id) return null;
      return { id, offset: Math.round(row.getBoundingClientRect().top - top + os) };
    },

    backupAnchors(afterId: string): Anchor[] {
      const el = getEl();
      if (!el) return [];
      const start = findRowEl(el, afterId);
      if (!start) return [];
      const top = viewportTop(el);
      const os = overscroll(el);
      const horizon = el.clientHeight * 2;
      const out: Anchor[] = [];
      let cur = start.nextElementSibling;
      while (cur && out.length < MAX_BACKUP_ANCHORS) {
        if (cur instanceof HTMLElement) {
          const id = cur.getAttribute(ANCHOR_ATTR);
          if (id) {
            const offset = Math.round(cur.getBoundingClientRect().top - top + os);
            out.push({ id, offset });
            if (out.length >= 4 && offset > horizon) break;
          }
        }
        cur = cur.nextElementSibling;
      }
      return out;
    },

    hitBox(): RowBox | null {
      const el = getEl();
      if (!el) return null;
      // The MARK, not the message: a hit two thousand pixels down a long answer
      // is not "brought into view" by putting the top of that answer on screen.
      // Falls back to the row when the mark is not there — an attachment-only
      // message, or a match a re-render momentarily dropped — because landing on
      // the right message beats not moving at all.
      //
      // Deliberately a subtree query rather than a scan of top-level rows: a hit
      // can be nested inside an action run the highlight forced open, which is
      // exactly where a row scan cannot reach it. There is at most one hit, so
      // this is one `querySelector` rather than the per-frame cost the row scan
      // is avoiding.
      const row = el.querySelector('[data-search-hit]');
      if (!row) return null;
      const mark = row.querySelector('.chat-hit') ?? row;
      const r = mark.getBoundingClientRect();
      return { top: r.top - viewportTop(el) + overscroll(el), height: r.height };
    },

    contentOffset(): number {
      const el = getEl();
      const list = el?.querySelector<HTMLElement>('.chat-list') ?? null;
      // A list React replaced (pane switch, picker) carries no offset.
      if (list !== heldList) {
        heldList = null;
        held = 0;
      }
      return held;
    },

    setContentOffset(px: number): void {
      const el = getEl();
      const list = el?.querySelector<HTMLElement>('.chat-list') ?? null;
      if (!list) return;
      // `.chat-list` is already `position: relative` (the older-history spinner
      // resolves against it), so `top` is a pure visual offset: no row re-lays
      // out, no ResizeObserver fires, and `scrollTop` is untouched while the
      // reader's touch or momentum glide owns it.
      list.style.top = px === 0 ? '' : `${px}px`;
      held = px;
      heldList = px === 0 ? null : list;
    },

    setScrollTop(value: number): void {
      const el = getEl();
      if (!el) return;
      el.scrollTop = value;
      // Record our own write so `inMotion()` does not mistake a programmatic
      // follow/compensation assignment for a user momentum glide or status-bar tap.
      lastSeenTop = el.scrollTop;
      lastRawTop = el.scrollTop;
      unattributedFastSteps = 0;
    },
  };
}
