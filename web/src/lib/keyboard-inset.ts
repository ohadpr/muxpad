/**
 * How far the software keyboard reaches up into a pane, in CSS px — and the
 * wiring that keeps that number true.
 *
 * ── WHY THE CHAT COMPOSER NEEDS THIS AND THE PAGE DOES NOT ──────────────────
 * `.chat-composer-wrap` is `position: absolute; bottom: 0` of `.chat-pane`, and
 * the pane is sized in LAYOUT viewport units (`100svh`, `100lvh` in the
 * installed PWA — see main.tsx / styles.css). On iOS the layout viewport does
 * not shrink when the keyboard opens — only `visualViewport` does — so the
 * composer stays on the layout bottom, under the keyboard, and the scroller's
 * `clientHeight` never changes so the last turns are not reserved above it
 * either. `MobileInputBar` (and the old drop-down nav sheet) special-cased exactly
 * this geometry; chat did not.
 *
 * `MobileInputBar`'s standalone shortcut — "in an installed PWA, skip the JS,
 * iOS anchors `bottom: 0` to the keyboard on its own" — does NOT transfer here.
 * That contract is for `position: FIXED` elements. `.chat-composer-wrap` is
 * absolutely positioned inside a `100lvh` pane, which iOS gives nothing. The
 * arithmetic below is the whole mechanism in the PWA, which is why it has to
 * survive every way the keyboard can go away.
 *
 * ── WHY IT STOPPED BEING TRUE ───────────────────────────────────────────────
 * Reported as: "the keyboard causes the layout to get stuck, and it stays that
 * way until I start typing something new." Screenshot: the composer pill
 * floating a keyboard's height above the bottom of the screen with the
 * conversation ending above it and an empty band below, keyboard down.
 *
 * The first version of this wrote `--chat-keyboard-inset` from four events
 * (`visualViewport` resize/scroll, pane focusin/focusout) and nothing else. The
 * variable is a LATCH: the last write wins, forever. So any sequence whose last
 * observation is stale sticks — permanently, because nothing ever re-asserts.
 * Measured in Chromium at 393×852 with a 336px keyboard (probe in the report):
 *
 *   sequence                                              inset  want
 *   keyboard down, un-pan `scroll` fires, re-grow does not  336     0   STUCK
 *   keyboard down, the truth arrives after the 600ms window 336     0   STUCK
 *
 * Both leave a 336px empty band below the composer — the screenshot, exactly.
 * The first needs no missing event at all, only iOS's ordering: report the
 * un-pan (`offsetTop` 336 → 0) while `height` is still the keyboard-up 516, and
 * `paneBottom - (0 + 516)` is a full keyboard's worth of lift applied to a
 * screen with no keyboard on it.
 *
 * Two changes make the stuck state unreachable rather than merely less likely:
 *
 *  1. **An invariant, not a measurement.** A software keyboard cannot be up
 *     with nothing focused to raise it. So when nothing focusable-into is
 *     focused, the inset is 0 — whatever the viewport claims. A stale read can
 *     no longer outlive the focus that justified it. This is also exactly the
 *     user's "until I start typing something new": the recovery they found by
 *     hand, made automatic and immediate.
 *
 *  2. **Re-assert on everything cheap.** Page visibility and `pageshow` (an
 *     iOS PWA swiped away with the keyboard up comes back without it, and may
 *     fire no viewport event at all), window resize/orientation, and a
 *     `pointerdown` on the pane — so if a state nobody predicted ever does get
 *     latched, the very next touch clears it instead of the next focus.
 *
 * Returns 0 — i.e. the layout that shipped before any of this — with no
 * `visualViewport`, and whenever the visual viewport still reaches the pane's
 * own bottom. A chat pane has no PTY, so unlike the terminal this cannot
 * cascade into a SIGWINCH; that is why main.tsx's ban on a GLOBAL
 * visualViewport height mirror does not apply here.
 */

/** The visual viewport, reduced to what the inset is computed from. */
export interface KeyboardViewport {
  /** `visualViewport.height` — the band NOT covered by the keyboard. */
  height: number;
  /** `visualViewport.offsetTop` — iOS adds this when it scrolls a focused
   *  field into view, and the pane is positioned against the LAYOUT viewport,
   *  so it has to be added back. */
  offsetTop: number;
  addEventListener(type: 'resize' | 'scroll', fn: () => void): void;
  removeEventListener(type: 'resize' | 'scroll', fn: () => void): void;
}

export function keyboardInset(opts: {
  /** The pane's bottom edge, in layout-viewport coordinates. */
  paneBottom: number;
  vvOffsetTop: number;
  vvHeight: number;
  /**
   * Is something focused that can raise a software keyboard? When it is not,
   * the answer is 0 no matter what the viewport says — see (1) above. Optional
   * and defaulting to "assume yes" so the pure arithmetic can still be checked
   * on its own; the tracker always passes it.
   */
  editableFocused?: boolean;
}): number {
  if (opts.editableFocused === false) return 0;
  return Math.max(0, Math.round(opts.paneBottom - (opts.vvOffsetTop + opts.vvHeight)));
}

/**
 * THE INSET AGAIN, CORRECTED BY WHERE THE COMPOSER ACTUALLY ENDED UP.
 *
 * Everything above computes the lift from INPUTS — the pane's box and the
 * visual viewport's two numbers — and trusts the arithmetic. Reported anyway:
 * "on mobile often the view doesn't scroll up and the keyboard hides the
 * composer box." Both halves of that are one symptom, because the scroller's
 * bottom reserve is `composer + 14px + this inset`: when the lift is short,
 * the composer is under the keyboard AND the transcript does not make room.
 *
 * iOS cannot rescue this itself. Safari scrolls a focused field into view by
 * scrolling its SCROLLABLE ANCESTORS, and `.chat-composer-wrap` is
 * `position: absolute` inside a pane that does not scroll — there is nothing
 * for the browser to move. (Nor can the viewport meta help: iOS ignores
 * `interactive-widget` entirely. It is in WebKit, unshipped in Safari.)
 *
 * So measure the OUTCOME. If the composer's bottom is still below the visible
 * band after the lift, add exactly the shortfall. It converges in one frame —
 * moving the composer up by the residual makes the next residual zero — and
 * it is correct whichever input was wrong, which matters on an engine none of
 * this can be tested against from a desktop.
 *
 * Only while something focusable is focused: with no keyboard the composer is
 * MEANT to sit at the pane's bottom, which may legitimately be below the
 * visible band (a ribbon under it, a panned viewport).
 */
export function correctedInset(opts: {
  /** What {@link keyboardInset} computed. */
  base: number;
  /**
   * The lift ALREADY APPLIED when `composerBottom` was measured.
   *
   * Load-bearing, and its absence was a bug. `.chat-composer-wrap` is
   * `bottom: var(--chat-keyboard-inset)`, so where the composer is already
   * reflects the lift in force — and the old correction added
   * `composerBottom - visibleBottom` on top of `base`, which is the same lift
   * counted twice. From rest with a 336px keyboard that returns 672: a double
   * lift, the composer floating a keyboard's height too high with an empty
   * band beneath it.
   *
   * It only ever looked right because `apply` runs every frame for
   * KEYBOARD_TRACK_MS after a focus change: the next frame measured the
   * overshoot and settled back. Outside that window a lone `visualViewport`
   * event runs it ONCE and the overshoot stuck — "not working consistently".
   */
  currentInset: number;
  /** `.chat-composer-wrap`'s bottom, in layout-viewport coordinates. */
  composerBottom: number;
  /** `vv.offsetTop + vv.height` — the bottom of what the user can see. */
  visibleBottom: number;
  editableFocused: boolean;
}): number {
  if (!opts.editableFocused) return opts.base;
  // Where the composer would sit with NO lift at all. Independent of the lift
  // in force, which is what makes one call enough.
  const naturalBottom = opts.composerBottom + opts.currentInset;
  const required = Math.round(naturalBottom - opts.visibleBottom);
  // Never LOWER the composer below what the arithmetic asked for: `base` owns
  // the keyboard, this only ever rescues a lift that came up short.
  return required > opts.base + 1 ? required : opts.base;
}

/**
 * `<input>` types that raise NO on-screen keyboard or picker on iOS. Everything
 * else — text, search, email, url, tel, number, date, time, and an input with
 * no type at all — does, so the list is the exclusions rather than the
 * inclusions: a type we have not thought of should default to "a keyboard may
 * be up", which is the safe side (it leaves the measurement in charge instead
 * of forcing the composer down under a keyboard that is really there).
 */
const NO_KEYBOARD_INPUT_TYPES = new Set([
  'button',
  'checkbox',
  'color',
  'file',
  'hidden',
  'image',
  'radio',
  'range',
  'reset',
  'submit',
]);

/**
 * Could this element be the reason a software keyboard is on screen?
 *
 * `<select>` counts: iOS raises a picker wheel for one, which shrinks the
 * visual viewport exactly like a keyboard does, and forcing the inset to 0
 * underneath it would put the composer back under the wheel.
 */
export function raisesSoftKeyboard(el: Element | null | undefined): boolean {
  if (!el) return false;
  const tag = el.tagName;
  if (tag === 'TEXTAREA' || tag === 'SELECT') {
    return !(el as HTMLTextAreaElement | HTMLSelectElement).disabled;
  }
  if (tag === 'INPUT') {
    const input = el as HTMLInputElement;
    if (input.disabled || input.readOnly) return false;
    return !NO_KEYBOARD_INPUT_TYPES.has(input.type);
  }
  return (el as HTMLElement).isContentEditable === true;
}

/**
 * iOS Safari can fire `visualViewport` `resize` only at the END of its keyboard
 * animation, so a focus change also drives a short rAF loop to track through
 * the slide. Same duration, and the same reason, as `MobileInputBar`.
 *
 * READ AS "QUIET FOR THIS LONG", NOT "THIS LONG AFTER THE TAP" — see
 * {@link KEYBOARD_TRACK_CAP_MS}.
 */
export const KEYBOARD_TRACK_MS = 600;

/**
 * ── 600ms AFTER THE TAP WAS THE WRONG CLOCK ─────────────────────────────
 *
 * Reported, after the double-lift fix landed: "on mobile still SOMETIMES when
 * I tap the composer the keyboard hides it and the composer doesn't slide up
 * appropriately." Sometimes is the tell — the arithmetic is either right or
 * wrong, and this one is right when it runs late enough.
 *
 * The loop ran for a fixed 600ms from the FOCUS CHANGE. A cold iOS keyboard —
 * first tap after launch, a predictive bar that appears after the slide, a
 * busy device — settles after that, and when it does the loop has already
 * stopped. What is left is `visualViewport`'s own events, and iOS does not
 * promise one for the final step; if none comes, the inset keeps whatever
 * mid-animation value it had when the window closed, and the composer sits
 * part-way up under the keyboard. Exactly "sometimes".
 *
 * So the deadline now follows the LAST CHANGE instead of the first frame: as
 * long as the number is still moving, keep watching; stop 600ms after it goes
 * quiet. A keyboard that settles in 200ms costs the same ~800ms of rAF it
 * always did, and one that takes a second and a half is now tracked through
 * to the end.
 *
 * Capped, because an rAF loop that renews itself on change is one stuck
 * oscillation away from running forever on a phone in someone's pocket. Three
 * seconds is five times the longest keyboard animation iOS has, and when the
 * cap is hit the catch-alls below (a pointerdown, a visibility change, the
 * next focus) are still there.
 */
export const KEYBOARD_TRACK_CAP_MS = 3_000;

/** Injected so a test can step the loop instead of waiting on real frames. */
export interface KeyboardClock {
  now(): number;
  raf(fn: () => void): number;
  cancelRaf(handle: number): void;
}

const realClock: KeyboardClock = {
  now: () => performance.now(),
  raf: (fn) => requestAnimationFrame(fn),
  cancelRaf: (h) => cancelAnimationFrame(h),
};

/** The element the lift exists to keep on screen (ChatPane.css). */
const COMPOSER = '.chat-composer-wrap';

export interface TrackKeyboardInsetDeps {
  /** `window.visualViewport`, or null where it is unsupported — in which case
   *  there is nothing to correct for and the property is never written. */
  viewport: KeyboardViewport | null;
  /** Defaults to `document.activeElement`. */
  activeElement?: () => Element | null;
  clock?: KeyboardClock;
  win?: Pick<Window, 'addEventListener' | 'removeEventListener'>;
  doc?: Pick<Document, 'addEventListener' | 'removeEventListener'>;
}

/**
 * Keep `--chat-keyboard-inset` on `pane` equal to how much of it the software
 * keyboard covers, for as long as the returned disposer has not been called.
 * The property is REMOVED on dispose, so a pane that stops tracking falls back
 * to the stylesheet's `0px` rather than freezing at its last value.
 */
export function trackKeyboardInset(pane: HTMLElement, deps: TrackKeyboardInsetDeps): () => void {
  const { viewport: vv } = deps;
  if (!vv) return () => {};
  const clock = deps.clock ?? realClock;
  const getActive = deps.activeElement ?? (() => document.activeElement);
  const win = deps.win ?? window;
  const doc = deps.doc ?? document;

  // Only write when the value actually changes. `apply` runs from a per-frame
  // loop and from a touch, and an unchanged inline style should not be a style
  // recalculation on either.
  let last: string | null = null;
  // The numeric twin of `last`: correctedInset needs the lift that was in
  // force when it measures, not the string we wrote.
  let applied = 0;
  const apply = () => {
    const editableFocused = raisesSoftKeyboard(getActive());
    const base = keyboardInset({
      paneBottom: pane.getBoundingClientRect().bottom,
      vvOffsetTop: vv.offsetTop,
      vvHeight: vv.height,
      editableFocused,
    });
    // …then check where that actually put the composer. See correctedInset.
    const composer = pane.querySelector(COMPOSER);
    const next = `${
      composer
        ? correctedInset({
            base,
            currentInset: applied,
            composerBottom: composer.getBoundingClientRect().bottom,
            visibleBottom: vv.offsetTop + vv.height,
            editableFocused,
          })
        : base
    }px`;
    if (next === last) return false;
    last = next;
    applied = Number.parseFloat(next) || 0;
    pane.style.setProperty('--chat-keyboard-inset', next);
    return true;
  };

  let frame: number | null = null;
  /** Watch until the inset has been QUIET for KEYBOARD_TRACK_MS, not until a
   *  fixed time after the tap — see KEYBOARD_TRACK_CAP_MS for why. */
  const trackUntil = (deadline: number, hardStop: number) => {
    const changed = apply();
    const now = clock.now();
    // Still moving? Give it another full quiet period, up to the cap.
    const next = changed ? Math.min(now + KEYBOARD_TRACK_MS, hardStop) : deadline;
    frame = now < Math.min(next, hardStop) ? clock.raf(() => trackUntil(next, hardStop)) : null;
  };
  // Deliberately NOT synchronous: `focusout` fires BEFORE the incoming element
  // takes focus, so reading `activeElement` in the same turn would see `body`
  // and drop the inset to 0 for a frame even when focus is only moving from one
  // field to another. One frame later it has settled either way.
  const onFocusChange = () => {
    if (frame !== null) clock.cancelRaf(frame);
    const start = clock.now();
    const deadline = start + KEYBOARD_TRACK_MS;
    const hardStop = start + KEYBOARD_TRACK_CAP_MS;
    frame = clock.raf(() => trackUntil(deadline, hardStop));
  };

  // `apply` reads `getBoundingClientRect`, which forces layout. Off the touch
  // path with it: a `pointerdown` is very often the first millisecond of a
  // scroll, and a synchronous layout flush there is the textbook way to make a
  // fling start late. One frame's delay is invisible for a recovery nobody
  // should be needing in the first place.
  let tapFrame: number | null = null;
  const applyNextFrame = () => {
    if (tapFrame !== null) return;
    tapFrame = clock.raf(() => {
      tapFrame = null;
      apply();
    });
  };

  vv.addEventListener('resize', apply);
  vv.addEventListener('scroll', apply);
  pane.addEventListener('focusin', onFocusChange);
  pane.addEventListener('focusout', onFocusChange);
  // The catch-alls. None of these is the normal path; each of them is a way the
  // keyboard has gone away without the normal path saying so.
  pane.addEventListener('pointerdown', applyNextFrame, { passive: true });
  win.addEventListener('resize', apply);
  win.addEventListener('orientationchange', apply);
  win.addEventListener('pageshow', apply);
  doc.addEventListener('visibilitychange', apply);
  apply();

  return () => {
    vv.removeEventListener('resize', apply);
    vv.removeEventListener('scroll', apply);
    pane.removeEventListener('focusin', onFocusChange);
    pane.removeEventListener('focusout', onFocusChange);
    pane.removeEventListener('pointerdown', applyNextFrame);
    win.removeEventListener('resize', apply);
    win.removeEventListener('orientationchange', apply);
    win.removeEventListener('pageshow', apply);
    doc.removeEventListener('visibilitychange', apply);
    if (frame !== null) clock.cancelRaf(frame);
    if (tapFrame !== null) clock.cancelRaf(tapFrame);
    pane.style.removeProperty('--chat-keyboard-inset');
  };
}

/**
 * IS A SOFT KEYBOARD UP — as a React value, for layout that must get out of
 * its way rather than merely measure it.
 *
 * ─── WHY ANYTHING NEEDS THIS ────────────────────────────────────────────
 * The phone's tab bar is the LAST CHILD of the workspace column (AppLayout,
 * `403d92ce` — "the phone keeps its ribbon inside a chat"), so at rest it sits
 * at the bottom of a `100lvh` layout viewport, under the composer. That commit
 * measured 390×844 with the keyboard DOWN — "bar at y=791-844, composer ending
 * at 790.5. No overlap" — and keyboard-up geometry was never part of it.
 *
 * It is not: when the composer takes focus, iOS does not shrink the LAYOUT
 * viewport, it PANS it, so the bottom of the page is dragged up to sit on top
 * of the keyboard. The bar rides up with it and lands in the middle of the
 * screen, wedged between the composer and the keyboard's own accessory bar —
 * 56px of navigation nobody can use, in the one place it is most in the way.
 *
 * `raisesSoftKeyboard` is the same predicate the inset tracker already uses,
 * so this cannot disagree with it about what counts as focus, and it carries
 * the same invariant: nothing focused means no keyboard.
 *
 * FOCUS, NOT VIEWPORT HEIGHT. Measuring `visualViewport` would be the obvious
 * alternative and it is worse here: it is a threshold on a number that also
 * moves for a scroll-pan, a rotation and the iOS form-assistant pill, so it
 * would flap during the keyboard's own slide. Focus is a state, it is exact,
 * and it changes once.
 *
 * A HARDWARE KEYBOARD reports focus with nothing on screen, so this hides the
 * bar for an iPad user who has one. That is the cheap side of the trade: the
 * bar is one swipe back and the alternative — guessing from viewport deltas —
 * is wrong in the common case to be right in the rare one.
 */
export function softKeyboardOpen(doc: Document = document): boolean {
  return raisesSoftKeyboard(doc.activeElement);
}
