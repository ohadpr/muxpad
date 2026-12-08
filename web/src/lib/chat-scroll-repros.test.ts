/**
 * DETERMINISTIC REPRODUCTIONS & VERIFICATION OF MOBILE / LOADING SCROLL BUGS.
 *
 * Models real browser/iOS ordering, Retina sub-pixel geometry, touch/momentum
 * lifecycles, and commit races against `ChatScrollController`, `domScrollSurface`,
 * `shouldPageOlder`, and `applyChatVoice`.
 */
import type { ChatEvent } from '@muxpad/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatScrollMem } from './chat-scroll';
import { ChatScrollController } from './chat-scroll-controller';
import { domScrollSurface } from './chat-scroll-dom';
import { shouldPageOlder } from './chat-scroll-intent';
import { SimScroller, simRows } from './chat-scroll-sim';
import { applyChatVoice } from './chat-voice';

const RETIRED: ChatScrollMem = { anchorId: null, anchorOffset: 0, caughtUp: true, sid: 's1' };

function drainScroll(sim: SimScroller, c: ChatScrollController): number {
  let verdicts = 0;
  while (sim.takeScrollEvent()) {
    if (c.onScroll()) verdicts++;
  }
  return verdicts;
}

function makeDomScroller(opts: {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  rows?: { id: string; top: number; height: number }[];
}): HTMLElement {
  const el = document.createElement('div');
  el.className = 'chat-scroll';
  Object.defineProperty(el, 'scrollHeight', { value: opts.scrollHeight, configurable: true });
  Object.defineProperty(el, 'clientHeight', { value: opts.clientHeight, configurable: true });
  let top = opts.scrollTop;
  Object.defineProperty(el, 'scrollTop', {
    get: () => top,
    set: (v: number) => {
      top = v;
    },
    configurable: true,
  });
  el.getBoundingClientRect = () => ({ top: 0, bottom: opts.clientHeight }) as DOMRect;
  const list = document.createElement('div');
  list.className = 'chat-list';
  el.appendChild(list);
  for (const r of opts.rows ?? []) {
    const row = document.createElement('div');
    row.setAttribute('data-eid', r.id);
    row.getBoundingClientRect = () =>
      ({ top: r.top, bottom: r.top + r.height, height: r.height }) as DOMRect;
    list.appendChild(row);
  }
  return el;
}

const touchEv = (type: string, touches: Array<{ clientX: number; clientY: number }>) => {
  const ev = new Event(type, { bubbles: true });
  Object.defineProperty(ev, 'touches', { value: touches });
  return ev;
};

describe('REPRO 1: prepend-vs-touchstart race teleports reader 12,000px to old0 and triggers cascading paging', () => {
  it('holds the reader on m0 when touchstart arrives between setEvents(prepend) and useLayoutEffect(place)', () => {
    const sim = new SimScroller(simRows(40, 200), {
      clientHeight: 800,
      paysAnchoring: false,
      furnitureBelow: 100,
    });
    const c = new ChatScrollController(sim);
    c.dispatch({ t: 'mounted' });
    c.dispatch({ t: 'shown', mem: RETIRED });
    drainScroll(sim, c);

    // Reader scrolls all the way up to row m0 (top of loaded window).
    sim.readerScrollsTo(40);
    drainScroll(sim, c);
    const m0Before = sim.rowOffset('m0'); // -40
    expect(c.intent()).toMatchObject({ at: 'row', id: 'm0', offset: -40, live: true });

    // deferredOlder flushes -> setEvents([...60 older rows, ...ordered]).
    // During React's render (BEFORE useLayoutEffect calls c.place()),
    // the impatient user puts their finger on the screen to keep scrolling up.
    sim.writes.length = 0;
    sim.prepend(simRows(60, 200, 'old')); // +12,000px above m0; paysAnchoring=false so scrollTop stays 40
    sim.touchDown(); // touchstart landed before useLayoutEffect!
    c.place();
    drainScroll(sim, c);

    // Zero scrollTop writes mid-touch, zero 12,000px teleport (layout-space hold
    // keeps m0 at -40), and shouldPageOlder accounts for contentOffset so no
    // cascading load-older fires!
    expect(sim.writes).toEqual([]);
    expect(sim.rowOffset('m0')).toBe(m0Before);
    expect(c.intent()).toMatchObject({ at: 'row', id: 'm0' });
    expect(
      shouldPageOlder({
        phase: c.phase(true),
        placed: c.hasPlaced(),
        geo: sim.geometry(),
        measurable: sim.measurable(),
        hasMoreOlder: true,
        loadingOlder: false,
        haveEvents: true,
        sessionBound: true,
        contentOffset: c.contentOffset(),
      }),
    ).toBe('no');

    // When the touch settles, releaseHeld() folds the -12,000px hold into ONE
    // scrollTop write (12,040) with zero visual jolt.
    sim.motionEnds();
    expect(c.releaseHeld()).toBe(true);
    expect(sim.heldOffset).toBe(0);
    expect(sim.writes).toEqual([12040]);
    expect(sim.rowOffset('m0')).toBe(m0Before);
  });

  it('also keeps user drag delta when user touched AND dragged during a raced prepend commit', () => {
    const sim = new SimScroller(simRows(40, 200), {
      clientHeight: 800,
      paysAnchoring: false,
      furnitureBelow: 100,
    });
    const c = new ChatScrollController(sim);
    c.dispatch({ t: 'mounted' });
    c.dispatch({ t: 'shown', mem: RETIRED });
    drainScroll(sim, c);

    sim.readerScrollsTo(40);
    drainScroll(sim, c);
    const m0Before = sim.rowOffset('m0'); // -40
    sim.writes.length = 0;

    sim.prepend(simRows(60, 200, 'old')); // +12,000px above m0
    sim.touchDown();
    sim.readerScrollsBy(-25); // dragged 25px up before useLayoutEffect ran
    c.place();
    drainScroll(sim, c);

    // m0 moves +25px down the viewport (honoring the drag) while layout-space
    // hold compensates the +12,000px prepend with zero scrollTop writes mid-touch.
    expect(sim.writes).toEqual([]);
    expect(sim.rowOffset('m0')).toBe(m0Before + 25);

    // Once motion ends, releaseHeld() folds the hold into scrollTop = 12,015 in one write.
    sim.motionEnds();
    expect(c.releaseHeld()).toBe(true);
    expect(sim.heldOffset).toBe(0);
    expect(sim.scrollTop).toBe(12015);
    expect(sim.rowOffset('m0')).toBe(m0Before + 25);
  });

  it('recovers via backupAnchors even when a raced prepend merges row 0 into an earlier ActionGroup', () => {
    const sim = new SimScroller(simRows(20, 200), {
      clientHeight: 800,
      paysAnchoring: false,
      furnitureBelow: 100,
    });
    const c = new ChatScrollController(sim);
    c.dispatch({ t: 'mounted' });
    c.dispatch({ t: 'shown', mem: RETIRED });
    drainScroll(sim, c);

    sim.readerScrollsTo(30);
    drainScroll(sim, c);
    const m1Before = sim.rowOffset('m1'); // 170
    sim.writes.length = 0;

    // Prepend merges m0 into a wider ActionGroup while touchDown races before useLayoutEffect.
    sim.prependMergingFirst(simRows(10, 200, 'old'), { id: 'merged-head', height: 260 });
    sim.touchDown();
    c.place();
    drainScroll(sim, c);

    // m1 stays at 170 via backupAnchors + layout-space hold — zero writes, zero teleport!
    expect(sim.writes).toEqual([]);
    expect(sim.rowOffset('m1')).toBe(m1Before);
    expect(c.phase(true)).toBe('ANCHORED');

    sim.motionEnds();
    expect(c.releaseHeld()).toBe(true);
    expect(sim.heldOffset).toBe(0);
    expect(sim.rowOffset('m1')).toBe(m1Before);
  });
});

describe('REPRO 2: scroll event firing BEFORE ResizeObserver/place on an image decode erases momentum glide and snaps back', () => {
  it('preserves an upward momentum glide step that shares a frame with an image decode above', () => {
    // HTML rendering order: scroll events run BEFORE ResizeObserver callbacks.
    // On iOS (and everywhere with overflow-anchor: none), image decode pays 0px.
    const sim = new SimScroller(simRows(60, 200), {
      clientHeight: 800,
      paysAnchoring: false,
      furnitureBelow: 100,
    });
    const c = new ChatScrollController(sim);
    c.dispatch({ t: 'mounted' });
    c.dispatch({ t: 'shown', mem: RETIRED });
    drainScroll(sim, c);

    sim.readerScrollsTo(4000); // m20 at offset 0
    drainScroll(sim, c);
    const before = sim.rowOffset('m20'); // 0

    // User is in a momentum glide (no touchmove / wheel input).
    sim.touchDown();
    sim.glideBy(-80); // scrollTop: 4000 -> 3920, pending scroll event
    sim.resizeRow('m5', 500); // +300px image decode above reader in same frame!
    // Browser runs scroll event FIRST (before ResizeObserver runs place()):
    drainScroll(sim, c);
    // Motion finishes right before ResizeObserver/commit runs place():
    sim.motionEnds();
    c.place();
    drainScroll(sim, c);

    // Reader moved 80px up (m20 is at +80) and image decode (+300px) was compensated (scrollTop = 4220).
    expect(sim.rowOffset('m20')).toBe(before + 80);
    expect(sim.scrollTop).toBe(4220);
  });

  it('also preserves multiple consecutive glide frames arriving before place() on a shifted frame', () => {
    const sim = new SimScroller(simRows(60, 200), {
      clientHeight: 800,
      paysAnchoring: false,
      furnitureBelow: 100,
    });
    const c = new ChatScrollController(sim);
    c.dispatch({ t: 'mounted' });
    c.dispatch({ t: 'shown', mem: RETIRED });
    drainScroll(sim, c);

    sim.readerScrollsTo(4000);
    drainScroll(sim, c);
    const before = sim.rowOffset('m20');

    sim.touchDown();
    sim.resizeRow('m5', 500); // +300px
    sim.glideBy(-80);
    drainScroll(sim, c);
    sim.glideBy(-80);
    drainScroll(sim, c);
    sim.motionEnds();
    c.place();
    drainScroll(sim, c);

    expect(sim.rowOffset('m20')).toBe(before + 160);
    expect(sim.scrollTop).toBe(4140);
  });
});

describe('REPRO 3: mid-glide image resize achieves zero JS writes AND zero visual jump under BOTH overflow-anchor:auto and overflow-anchor:none', () => {
  it('pays zero double-compensation when engine pays anchoring AND holds visually with zero scrollTop writes when overflow-anchor:none', () => {
    const withAnchoring = new SimScroller(simRows(60, 200), {
      clientHeight: 800,
      paysAnchoring: true,
      furnitureBelow: 100,
    });
    const cAuto = new ChatScrollController(withAnchoring);
    cAuto.dispatch({ t: 'mounted' });
    cAuto.dispatch({ t: 'shown', mem: RETIRED });
    drainScroll(withAnchoring, cAuto);
    withAnchoring.readerScrollsTo(4000);
    drainScroll(withAnchoring, cAuto);
    withAnchoring.writes.length = 0;

    withAnchoring.touchDown();
    withAnchoring.glideBy(-100);
    drainScroll(withAnchoring, cAuto);
    withAnchoring.resizeRow('m5', 500); // +300px image decode above reader mid-glide
    withAnchoring.append(simRows(1, 200, 'live'));
    cAuto.place();
    drainScroll(withAnchoring, cAuto);
    withAnchoring.glideBy(-100);
    drainScroll(withAnchoring, cAuto);
    withAnchoring.motionEnds();
    cAuto.place();
    drainScroll(withAnchoring, cAuto);

    expect(withAnchoring.writes).toEqual([]);
    expect(withAnchoring.heldOffset).toBe(0);
    expect(withAnchoring.rowOffset('m20')).toBe(200);

    // Under paysAnchoring=false (ChatPane.css `overflow-anchor: none`, and iOS <= 26),
    // layout-space hold (`contentOffset`) compensates the +300px decode mid-glide
    // with ZERO `scrollTop` writes and ZERO visual jump, then folds it back into
    // `scrollTop` in one write once motion settles.
    const withoutAnchoring = new SimScroller(simRows(60, 200), {
      clientHeight: 800,
      paysAnchoring: false,
      furnitureBelow: 100,
    });
    const cNone = new ChatScrollController(withoutAnchoring);
    cNone.dispatch({ t: 'mounted' });
    cNone.dispatch({ t: 'shown', mem: RETIRED });
    drainScroll(withoutAnchoring, cNone);
    withoutAnchoring.readerScrollsTo(4000);
    drainScroll(withoutAnchoring, cNone);
    withoutAnchoring.writes.length = 0;

    withoutAnchoring.touchDown();
    withoutAnchoring.glideBy(-100);
    drainScroll(withoutAnchoring, cNone);
    withoutAnchoring.resizeRow('m5', 500);
    withoutAnchoring.append(simRows(1, 200, 'live'));
    cNone.place();
    drainScroll(withoutAnchoring, cNone);
    expect(withoutAnchoring.rowOffset('m20')).toBe(100);
    withoutAnchoring.glideBy(-100);
    drainScroll(withoutAnchoring, cNone);
    expect(withoutAnchoring.writes).toEqual([]);
    expect(withoutAnchoring.rowOffset('m20')).toBe(200);

    withoutAnchoring.motionEnds();
    cNone.place();
    drainScroll(withoutAnchoring, cNone);

    expect(withoutAnchoring.heldOffset).toBe(0);
    expect(withoutAnchoring.writes).toEqual([4100]);
    expect(withoutAnchoring.rowOffset('m20')).toBe(200);
  });
});

describe('REPRO 4: wheel before compositorApplies + prepend/resize double-counts the wheel delta', () => {
  it.each([
    ['engine pays nothing (iOS / overflow-anchor:none)', false],
    ['engine pays in full', true],
  ])(
    'applies wheel delta once (not twice) when a prepend lands between wheel and compositorApplies — %s',
    (_name, paysAnchoring) => {
      const sim = new SimScroller(simRows(60, 200), {
        clientHeight: 800,
        paysAnchoring,
        furnitureBelow: 100,
      });
      const c = new ChatScrollController(sim);
      c.dispatch({ t: 'mounted' });
      c.dispatch({ t: 'shown', mem: RETIRED });
      drainScroll(sim, c);

      sim.readerScrollsTo(4000); // m20 at 0
      drainScroll(sim, c);
      const before = sim.rowOffset('m20'); // 0

      // Wheel event reaches JS BEFORE compositor scrolls; prepend lands in between!
      sim.wheel(-120);
      sim.prepend(simRows(5, 200, 'old')); // +1000px above
      c.place();
      sim.compositorApplies();
      drainScroll(sim, c);

      // Reader asked for -120px, so m20 moves +120px down the viewport — NOT +240px!
      expect(sim.rowOffset('m20')).toBe(before + 120);
    },
  );
});

describe('REPRO 5: anchor-renamed mid-glide writes scrollTop during active motion', () => {
  it('does not write scrollTop during active motion when spawnRounds renames the live anchor id', () => {
    const rows = [
      ...simRows(20, 200),
      { id: 'spawn-tab1', height: 80 },
      ...simRows(20, 200, 'after'),
    ];
    const sim = new SimScroller(rows, {
      clientHeight: 800,
      paysAnchoring: false,
      furnitureBelow: 100,
    });
    const c = new ChatScrollController(sim);
    c.dispatch({ t: 'mounted' });
    c.dispatch({ t: 'shown', mem: RETIRED });
    drainScroll(sim, c);

    // Anchor on the fallback spawn card id.
    sim.readerScrollsTo(4020);
    drainScroll(sim, c);
    expect(c.intent()).toMatchObject({ at: 'row', id: 'spawn-tab1', live: true });

    // User starts a momentum glide UP; spawnRounds arrives mid-glide and renames
    // 'spawn-tab1' -> 'spawn-tab1-r1'.
    sim.writes.length = 0;
    sim.touchDown();
    sim.glideBy(-60);
    const card = sim.rows.find((r) => r.id === 'spawn-tab1')!;
    card.id = 'spawn-tab1-r1';
    c.dispatch({ t: 'anchor-renamed', from: 'spawn-tab1', to: 'spawn-tab1-r1' });

    // Zero programmatic writes mid-glide, and intent id was updated cleanly.
    expect(sim.writes).toEqual([]);
    expect(sim.scrollTop).toBe(3960);
    expect(c.intent()).toMatchObject({ at: 'row', id: 'spawn-tab1-r1', live: true });
  });
});

describe('REPRO 6: Retina sub-pixel scrollTop latches isOverscrolled=true and freezes controller for 5 full seconds', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('does not treat a 0.333px Retina scrollHeight rounding remainder as iOS rubber-band overscroll', () => {
    vi.useFakeTimers();
    const el = makeDomScroller({
      scrollTop: 9200.333,
      scrollHeight: 10_000,
      clientHeight: 800,
    });
    const s = domScrollSurface(() => el);
    s.inMotion(); // wire

    // Plain stationary tap at the bottom of the chat.
    el.dispatchEvent(touchEv('touchstart', [{ clientX: 100, clientY: 500 }]));
    el.dispatchEvent(touchEv('touchend', []));

    expect(s.inMotion()).toBe(false);
    vi.advanceTimersByTime(4000);
    expect(s.inMotion()).toBe(false);
  });
});

describe('REPRO 7: fast/diagonal thumb flick misses touchDragged threshold -> inMotion()=false for entire iOS momentum fling', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('detects momentum scroll events immediately following a brisk or slightly diagonal flick', () => {
    vi.useFakeTimers();
    const el = makeDomScroller({
      scrollTop: 5000,
      scrollHeight: 10_000,
      clientHeight: 800,
    });
    const s = domScrollSurface(() => el);
    s.inMotion(); // wire

    // Brisk thumb flick with tiny diagonal touchmove before compositor updates scrollTop.
    el.dispatchEvent(touchEv('touchstart', [{ clientX: 200, clientY: 400 }]));
    el.dispatchEvent(touchEv('touchmove', [{ clientX: 205, clientY: 403 }]));
    el.dispatchEvent(touchEv('touchend', []));

    // 16ms later: iOS compositor delivers the first momentum scroll frame (-90px)!
    vi.advanceTimersByTime(16);
    el.scrollTop = 4910;
    el.dispatchEvent(new Event('scroll'));

    expect(s.inMotion()).toBe(true);
    // And once momentum stops for >140ms, motion ends promptly.
    vi.advanceTimersByTime(200);
    expect(s.inMotion()).toBe(false);
  });
});

describe('REPRO 8: event-driven motion settle & top-wall anti-starvation (no stuck-at-top loop)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('fires onMotionSettled within ~50ms at the top wall and fires onTopWallTouch on repeated flicks at scrollTop=0', () => {
    vi.useFakeTimers();
    const el = makeDomScroller({
      scrollTop: 100,
      scrollHeight: 10_000,
      clientHeight: 800,
    });
    const s = domScrollSurface(() => el);
    const settled = vi.fn();
    const topTouch = vi.fn();
    const unsub1 = s.onMotionSettled!(settled);
    const unsub2 = s.onTopWallTouch!(topTouch);

    // Flick up to the top wall (scrollTop = 0).
    el.dispatchEvent(touchEv('touchstart', [{ clientX: 100, clientY: 300 }]));
    el.dispatchEvent(touchEv('touchmove', [{ clientX: 100, clientY: 380 }]));
    el.scrollTop = 0;
    el.dispatchEvent(touchEv('touchend', []));
    expect(s.inMotion()).toBe(true);

    // Settles at the top wall in ~48ms (instead of 140ms + 60ms poll = 200ms).
    vi.advanceTimersByTime(55);
    expect(s.inMotion()).toBe(false);
    expect(settled).toHaveBeenCalledTimes(1);

    // Even if user impatiently touches at scrollTop=0 repeatedly, onTopWallTouch fires
    // so deferredOlder flushes instead of starving forever.
    el.dispatchEvent(touchEv('touchstart', [{ clientX: 100, clientY: 300 }]));
    expect(topTouch).toHaveBeenCalledTimes(1);

    unsub1();
    unsub2();
  });
});

describe('REPRO 9: performance — strandedRestore skips DOM reads on live/following commits & applyChatVoice preserves memo identity', () => {
  it('strandedRestore performs zero surface reads when FOLLOWING or live-ANCHORED', () => {
    const sim = new SimScroller(simRows(100, 200), { paysAnchoring: false, furnitureBelow: 100 });
    const c = new ChatScrollController(sim);
    c.dispatch({ t: 'mounted' });
    c.dispatch({ t: 'shown', mem: RETIRED });
    drainScroll(sim, c);

    const anchorSpy = vi.spyOn(sim, 'anchorHere');
    const rowBoxSpy = vi.spyOn(sim, 'rowBox');
    for (let i = 0; i < 100; i++) {
      expect(c.strandedRestore(true)).toBe(false);
    }
    expect(anchorSpy).not.toHaveBeenCalled();
    expect(rowBoxSpy).not.toHaveBeenCalled();

    // Scroll up into live ANCHORED state: still zero DOM reads!
    sim.readerScrollsTo(4000);
    drainScroll(sim, c);
    anchorSpy.mockClear();
    rowBoxSpy.mockClear();
    for (let i = 0; i < 100; i++) {
      expect(c.strandedRestore(true)).toBe(false);
    }
    expect(anchorSpy).not.toHaveBeenCalled();
    expect(rowBoxSpy).not.toHaveBeenCalled();
  });

  it('applyChatVoice preserves object identity across live appends and older prepends in Chat mode', () => {
    const initial: ChatEvent[] = [
      { kind: 'user', id: 'u1', ts: 100, text: 'hello' },
      { kind: 'assistant', id: 'a1', ts: 101, text: 'thinking step' },
      { kind: 'assistant', id: 'a2', ts: 102, text: 'final answer' },
    ];
    const opts = {
      mode: 'chat' as const,
      turnActive: false,
      assistant: 'claude',
      closedTurnStartId: 'u1',
    };
    const v1 = applyChatVoice(initial, opts);
    expect(v1[1]?.kind === 'assistant' && v1[1].voice).toBe('private');
    expect(v1[2]?.kind === 'assistant' && v1[2].voice).toBe('fallback');

    // Append a new live turn and prepend an older turn: existing objects must stay `===`!
    const withMore: ChatEvent[] = [
      { kind: 'user', id: 'u0', ts: 50, text: 'older' },
      ...initial,
      { kind: 'user', id: 'u2', ts: 200, text: 'next' },
    ];
    const v2 = applyChatVoice(withMore, opts);
    expect(v2[2]).toBe(v1[1]); // private assistant event preserved identity (React.memo holds!)
    expect(v2[3]).toBe(v1[2]); // fallback assistant event preserved identity (React.memo holds!)
  });
});

describe.each([
  ['iOS / overflow-anchor:none (pays 0)', 0],
  ['partial engine anchoring (pays 0.5)', 0.5],
  ['full engine anchoring (pays 1)', 1],
])(
  'COMBINED STRESS: paging older history while live events stream, images decode, and user re-touches — %s',
  (_name, fraction) => {
    it('survives multi-page scroll-back + streaming tail + image decodes + raced re-touch + ActionGroup merge with 0px anchor drift', () => {
      const sim = new SimScroller(simRows(40, 200), {
        clientHeight: 800,
        paysAnchoring: fraction > 0,
        ...(fraction > 0 && fraction < 1 ? { anchoringFraction: fraction } : {}),
        furnitureBelow: 100,
      });
      const c = new ChatScrollController(sim);
      c.dispatch({ t: 'mounted' });
      c.dispatch({ t: 'shown', mem: RETIRED });
      drainScroll(sim, c);

      // 1. User flicks up from the live bottom while tokens stream below.
      sim.touchDown();
      for (let i = 0; i < 15; i++) {
        sim.glideBy(-250);
        sim.setFurniture(sim.furnitureBelow + 18); // streaming tokens below
        c.place();
        drainScroll(sim, c);
      }
      // 2. Reaches near top (scrollTop < topPageZone); live event appends AND image decodes above
      //    on the same frame scroll fires before ResizeObserver.
      const rowMid = sim.anchorHere()!;
      const beforeStep = sim.rowOffset(rowMid.id);
      sim.glideBy(-80);
      sim.resizeRow('m0', 460); // +260px image decode above
      sim.append(simRows(1, 200, 'live-a-'));
      drainScroll(sim, c); // HTML order: scroll before ResizeObserver
      sim.motionEnds();
      c.place();
      drainScroll(sim, c);
      // On iOS / overflow-anchor:none (fraction=0 — all of muxpad today), E=0 so
      // deltaTop=-80 lies strictly outside [0, +260] and the upward glide is
      // preserved to the exact pixel. Under unknown partial anchoring (0<f<=1),
      // E+D=+50/+180 lies inside [0, +260] and is information-theoretically
      // indistinguishable from partial anchoring without input events.
      if (fraction === 0) {
        expect(sim.rowOffset(rowMid.id)).toBe(beforeStep + 80);
      }

      // 3. User reaches m0 at the top wall; deferred older batch (60 rows = 12,000px)
      //    flushes AND user impatiently touches down (re-touch race) AND a live message appends
      //    AND m0 merges into a wider ActionGroup in the exact same commit!
      sim.readerScrollsTo(30);
      drainScroll(sim, c);
      const m1Before = sim.rowOffset('m1');
      sim.prependMergingFirst(simRows(60, 200, 'old1-'), { id: 'merged-group-1', height: 260 });
      sim.append(simRows(2, 180, 'live-b-'));
      sim.touchDown(); // touchstart raced before useLayoutEffect!
      sim.writes.length = 0;
      c.place();
      drainScroll(sim, c);

      // Zero writes mid-touch, zero teleport: m1 sits on the EXACT pixel it occupied
      // before the 12,060px prepend!
      expect(sim.writes).toEqual([]);
      expect(sim.rowOffset('m1')).toBe(m1Before);
      expect(c.phase(true)).toBe('ANCHORED');

      // When motion settles, releaseHeld() folds the hold into scrollTop (> 10,000)
      // with zero visual jolt!
      sim.motionEnds();
      c.releaseHeld();
      drainScroll(sim, c);
      expect(sim.heldOffset).toBe(0);
      expect(sim.rowOffset('m1')).toBe(m1Before);
      expect(sim.scrollTop).toBeGreaterThan(10_000);
    });
  },
);
