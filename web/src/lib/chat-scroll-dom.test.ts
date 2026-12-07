/**
 * The DOM surface — the one place the chat log is measured.
 *
 * jsdom has no layout engine, so the geometry is defined explicitly here rather
 * than laid out. That is the honest limit of this file: it tests the ARITHMETIC
 * the surface does on top of what the browser reports (clamping, row selection,
 * the zero-height guard), not the browser's numbers. The mechanism driven by
 * those numbers is tested against a full layout model in
 * chat-scroll-controller.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { domScrollSurface, firstVisibleRow } from './chat-scroll-dom';

/** A scroll container whose geometry we state outright. */
function scroller(opts: {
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
    // Viewport-relative, which is what getBoundingClientRect gives — the surface
    // subtracts the container's own top, which is 0 here.
    row.getBoundingClientRect = () =>
      ({ top: r.top, bottom: r.top + r.height, height: r.height }) as DOMRect;
    list.appendChild(row);
  }
  return el;
}

describe('firstVisibleRow', () => {
  const bottoms = [100, 200, 300, 400, 500];
  const of = (i: number) => bottoms[i] as number;

  it('picks the row straddling the viewport top', () => {
    expect(firstVisibleRow(5, of, 250)).toBe(2);
  });

  it('picks row 0 when nothing is scrolled past', () => {
    expect(firstVisibleRow(5, of, 0)).toBe(0);
  });

  it('treats a row whose bottom is exactly on the line as already past', () => {
    expect(firstVisibleRow(5, of, 200)).toBe(2);
  });

  it('returns `count` when every row is above the line (transient relayout)', () => {
    expect(firstVisibleRow(5, of, 9999)).toBe(5);
  });

  it('is a binary search — it must not read every row', () => {
    let reads = 0;
    const counted = (i: number) => {
      reads++;
      return (i + 1) * 100;
    };
    firstVisibleRow(1024, counted, 51_200);
    expect(reads).toBeLessThanOrEqual(11);
  });
});

describe('geometry', () => {
  // ── THE RUBBER BAND ───────────────────────────────────────────────────────
  // iOS overscroll reports a `scrollTop` outside [0, max] for the whole bounce,
  // and a reader paging older history IS at the top of the document mid-bounce,
  // by construction. Unclamped, an older batch landed them 40px INTO the newly
  // prepended page instead of on the same messages.
  //
  // The clamp is HERE, where the number is read, rather than at each consumer.
  // The previous design clamped at three of the five places that used it, and
  // the other two disagreed — which is the general shape of every bug in this
  // area. A mutation sweep found this had no test at all: removing the clamp
  // left the whole suite green, because the sim supplies its own geometry and
  // never exercises this file.
  it('clamps an overscrolled scrollTop to the top of the range', () => {
    const el = scroller({ scrollTop: -40, scrollHeight: 10_000, clientHeight: 800 });
    expect(domScrollSurface(() => el).geometry().scrollTop).toBe(0);
  });

  it('clamps a scrollTop past the end of the range', () => {
    const el = scroller({ scrollTop: 9_999, scrollHeight: 10_000, clientHeight: 800 });
    expect(domScrollSurface(() => el).geometry().scrollTop).toBe(9_200);
  });

  it('leaves an ordinary position alone', () => {
    const el = scroller({ scrollTop: 3_000, scrollHeight: 10_000, clientHeight: 800 });
    expect(domScrollSurface(() => el).geometry()).toEqual({
      scrollTop: 3_000,
      scrollHeight: 10_000,
      clientHeight: 800,
    });
  });

  it('a document shorter than its viewport has no range to clamp into', () => {
    const el = scroller({ scrollTop: 0, scrollHeight: 400, clientHeight: 800 });
    expect(domScrollSurface(() => el).geometry().scrollTop).toBe(0);
  });

  it('reports nothing when there is no element yet', () => {
    expect(domScrollSurface(() => null).geometry()).toEqual({
      scrollTop: 0,
      scrollHeight: 0,
      clientHeight: 0,
    });
  });
});

describe('measurable — the zero-height guard', () => {
  // A pane hidden with display:none reports clientHeight 0, and every answer
  // derived from it is a lie: a target computed against it is "the top of the
  // log", and a record written from it names the oldest loaded row.
  it('refuses a collapsed box', () => {
    expect(
      domScrollSurface(() =>
        scroller({ scrollTop: 0, scrollHeight: 0, clientHeight: 0 }),
      ).measurable(),
    ).toBe(false);
  });

  it('refuses an absurdly short one — a pane mid-relayout', () => {
    expect(
      domScrollSurface(() =>
        scroller({ scrollTop: 0, scrollHeight: 900, clientHeight: 12 }),
      ).measurable(),
    ).toBe(false);
  });

  it('accepts a real viewport', () => {
    expect(
      domScrollSurface(() =>
        scroller({ scrollTop: 0, scrollHeight: 900, clientHeight: 800 }),
      ).measurable(),
    ).toBe(true);
  });

  it('refuses when there is no element', () => {
    expect(domScrollSurface(() => null).measurable()).toBe(false);
  });
});

describe('anchorHere — which message the reader is looking at', () => {
  const rows = [
    { id: 'm0', top: -500, height: 200 },
    { id: 'm1', top: -300, height: 200 },
    { id: 'm2', top: -100, height: 200 },
    { id: 'm3', top: 100, height: 200 },
  ];

  it('names the row under the viewport top, and how far into it the reader is', () => {
    const el = scroller({ scrollTop: 500, scrollHeight: 10_000, clientHeight: 800, rows });
    expect(domScrollSurface(() => el).anchorHere()).toEqual({ id: 'm2', offset: -100 });
  });

  it('is null when nothing is anchorable', () => {
    const el = scroller({ scrollTop: 0, scrollHeight: 900, clientHeight: 800 });
    expect(domScrollSurface(() => el).anchorHere()).toBeNull();
  });

  // ── ONLY DIRECT CHILDREN ──────────────────────────────────────────────────
  // The binary search is legal only because row bottoms are monotonic, and they
  // are monotonic only because the rows are in-flow siblings. A `data-eid` that
  // ends up on a NESTED element breaks that invariant, and the search does not
  // fail loudly when it does — it returns a confident wrong answer.
  //
  // The geometry below is chosen so the two scans DISAGREE: with a subtree walk
  // the nested row sorts between the two real ones and is selected; with direct
  // children it is not there at all. An earlier version of this test used four
  // rows and passed either way, which is no test.
  it('ignores a data-eid on a nested element, which would break monotonicity', () => {
    const two = [
      { id: 'm0', top: -300, height: 200 },
      { id: 'm1', top: -100, height: 200 },
    ];
    const el = scroller({ scrollTop: 500, scrollHeight: 10_000, clientHeight: 800, rows: two });
    const nested = document.createElement('div');
    nested.setAttribute('data-eid', 'inner');
    nested.getBoundingClientRect = () => ({ top: -150, bottom: 50, height: 200 }) as DOMRect;
    (el.querySelector('[data-eid="m0"]') as HTMLElement).appendChild(nested);
    expect(domScrollSurface(() => el).anchorHere()?.id).toBe('m1');
  });

  // ── THE CLIP EDGE ─────────────────────────────────────────────────────────
  // A row whose bottom sits within a pixel of the viewport top is not what the
  // reader is looking at — it is the sliver of the previous message still
  // technically on screen. The `+ 1` is what says so, and without it the anchor
  // names the row ABOVE the one under the reader's eyes, which then restores
  // them a whole message too far back.
  it('does not anchor to a one-pixel sliver of the row above', () => {
    const sliver = [
      { id: 'm0', top: -199, height: 200 }, // bottom lands 1px below the line
      { id: 'm1', top: 1, height: 200 },
    ];
    const el = scroller({ scrollTop: 500, scrollHeight: 10_000, clientHeight: 800, rows: sliver });
    expect(domScrollSurface(() => el).anchorHere()).toEqual({ id: 'm1', offset: 1 });
  });
});

describe('rowBox', () => {
  const rows = [
    { id: 'm0', top: -500, height: 200 },
    { id: 'm1', top: -300, height: 900 },
  ];

  it('measures a loaded row, viewport-relative', () => {
    const el = scroller({ scrollTop: 500, scrollHeight: 10_000, clientHeight: 800, rows });
    expect(domScrollSurface(() => el).rowBox('m1')).toEqual({ top: -300, height: 900 });
  });

  // This is the whole SEEKING state's precondition: a row we do not have cannot
  // place anyone, and the alternative to saying so is inventing a position.
  it('is null for a row that is not loaded', () => {
    const el = scroller({ scrollTop: 500, scrollHeight: 10_000, clientHeight: 800, rows });
    expect(domScrollSurface(() => el).rowBox('ancient')).toBeNull();
  });
});

describe('setScrollTop — the one writer', () => {
  it('assigns, and survives having no element', () => {
    const el = scroller({ scrollTop: 0, scrollHeight: 10_000, clientHeight: 800 });
    domScrollSurface(() => el).setScrollTop(1234);
    expect(el.scrollTop).toBe(1234);
    expect(() => domScrollSurface(() => null).setScrollTop(1)).not.toThrow();
  });
});

describe('takeReaderIntent — which wheels are the reader', () => {
  const wheel = (el: HTMLElement, init: WheelEventInit) =>
    el.dispatchEvent(new WheelEvent('wheel', { bubbles: true, ...init }));

  it('counts a sub-pixel vertical delta — a trackpad opening a slow gesture', () => {
    const el = scroller({ scrollTop: 500, scrollHeight: 4000, clientHeight: 800 });
    const s = domScrollSurface(() => el);
    s.takeReaderIntent(); // wires the listeners
    wheel(el, { deltaY: -0.5 });
    wheel(el, { deltaY: -0.5 });
    expect(s.takeReaderIntent()).toBe(-1);
    expect(s.takeReaderIntent()).toBe(0);
  });

  it('ignores a mostly-sideways swipe and a pinch-zoom', () => {
    const el = scroller({ scrollTop: 500, scrollHeight: 4000, clientHeight: 800 });
    const s = domScrollSurface(() => el);
    s.takeReaderIntent();
    wheel(el, { deltaX: 30, deltaY: -2 });
    wheel(el, { deltaY: -10, ctrlKey: true });
    expect(s.takeReaderIntent()).toBe(0);
  });
});

describe('iOS rubber-band overscroll keeps rowBox & anchorHere aligned with clamped geometry', () => {
  it('corrects row tops during top rubber-band (scrollTop < 0)', () => {
    // User pulled past the top by 50px: el.scrollTop = -50, so m0 visually sits
    // at top = +50 while geometry().scrollTop clamps to 0.
    const rows = [
      { id: 'm0', top: 50, height: 200 },
      { id: 'm1', top: 250, height: 200 },
    ];
    const el = scroller({ scrollTop: -50, scrollHeight: 10_000, clientHeight: 800, rows });
    const s = domScrollSurface(() => el);
    expect(s.geometry().scrollTop).toBe(0);
    expect(s.rowBox('m0')?.top).toBe(0);
    expect(s.anchorHere()).toEqual({ id: 'm0', offset: 0 });
  });

  it('corrects row tops during bottom rubber-band (scrollTop > maxScrollTop)', () => {
    // maxScrollTop = 9200, user pulled 50px past the bottom (scrollTop = 9250):
    // m46 (docTop = 9200) visually sits at top = -50.
    const rows = [
      { id: 'm45', top: -250, height: 200 },
      { id: 'm46', top: -50, height: 200 },
    ];
    const el = scroller({ scrollTop: 9250, scrollHeight: 10_000, clientHeight: 800, rows });
    const s = domScrollSurface(() => el);
    expect(s.geometry().scrollTop).toBe(9200);
    expect(s.rowBox('m46')?.top).toBe(0);
    expect(s.anchorHere()).toEqual({ id: 'm46', offset: 0 });
  });
});

describe('touch lifecycle & iOS momentum tracking in domScrollSurface', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const touchEv = (type: string, touches: Array<{ clientX: number; clientY: number }>) => {
    const ev = new Event(type, { bubbles: true });
    Object.defineProperty(ev, 'touches', { value: touches });
    return ev;
  };

  it('does not open a glide window on a stationary tap (no drag)', () => {
    vi.useFakeTimers();
    const el = scroller({ scrollTop: 500, scrollHeight: 10_000, clientHeight: 800 });
    const s = domScrollSurface(() => el);
    s.inMotion(); // wire
    el.dispatchEvent(touchEv('touchstart', [{ clientX: 100, clientY: 300 }]));
    expect(s.inMotion()).toBe(true);
    el.dispatchEvent(touchEv('touchend', []));
    expect(s.inMotion()).toBe(false);
  });

  it('stays in motion across a 2.5s iPhone momentum fling while scrollTop keeps moving', () => {
    vi.useFakeTimers();
    const el = scroller({ scrollTop: 5000, scrollHeight: 10_000, clientHeight: 800 });
    const s = domScrollSurface(() => el);
    s.inMotion(); // wire
    el.dispatchEvent(touchEv('touchstart', [{ clientX: 100, clientY: 300 }]));
    el.dispatchEvent(touchEv('touchmove', [{ clientX: 100, clientY: 360 }]));
    el.dispatchEvent(touchEv('touchend', []));
    // Simulate 2500ms of momentum scrolling (past the old 1600ms ceiling).
    for (let t = 0; t < 25; t++) {
      vi.advanceTimersByTime(100);
      el.scrollTop -= 40;
      el.dispatchEvent(new Event('scroll'));
      expect(s.inMotion()).toBe(true);
    }
    // Once velocity reaches zero for >140ms, motion ends.
    vi.advanceTimersByTime(200);
    expect(s.inMotion()).toBe(false);
  });

  it('stays in motion while rubber-band overscrolled after finger lifts', () => {
    vi.useFakeTimers();
    const el = scroller({ scrollTop: -30, scrollHeight: 10_000, clientHeight: 800 });
    const s = domScrollSurface(() => el);
    s.inMotion();
    el.dispatchEvent(touchEv('touchstart', [{ clientX: 100, clientY: 300 }]));
    el.dispatchEvent(touchEv('touchmove', [{ clientX: 100, clientY: 340 }]));
    el.dispatchEvent(touchEv('touchend', []));
    vi.advanceTimersByTime(200);
    // Still overscrolled (-30 < 0), so bounce has not settled yet.
    expect(s.inMotion()).toBe(true);
    el.scrollTop = 0;
    el.dispatchEvent(new Event('scroll'));
    vi.advanceTimersByTime(200);
    expect(s.inMotion()).toBe(false);
  });

  it('keeps touching true on multi-touch touchend while another finger remains down', () => {
    const el = scroller({ scrollTop: 500, scrollHeight: 10_000, clientHeight: 800 });
    const s = domScrollSurface(() => el);
    s.inMotion();
    el.dispatchEvent(
      touchEv('touchstart', [
        { clientX: 100, clientY: 300 },
        { clientX: 200, clientY: 300 },
      ]),
    );
    // One finger lifts, one remains on screen.
    el.dispatchEvent(touchEv('touchend', [{ clientX: 100, clientY: 300 }]));
    expect(s.inMotion()).toBe(true);
    // Final finger lifts.
    el.dispatchEvent(touchEv('touchend', []));
    expect(s.inMotion()).toBe(false);
  });

  it('ignores horizontal touch swipes and 2-finger pinch in takeReaderIntent', () => {
    const el = scroller({ scrollTop: 500, scrollHeight: 10_000, clientHeight: 800 });
    const s = domScrollSurface(() => el);
    s.takeReaderIntent();
    el.dispatchEvent(touchEv('touchstart', [{ clientX: 100, clientY: 300 }]));
    // Mostly horizontal swipe across a code block.
    el.dispatchEvent(touchEv('touchmove', [{ clientX: 180, clientY: 304 }]));
    expect(s.takeReaderIntent()).toBe(0);
    // 2-finger pinch.
    el.dispatchEvent(
      touchEv('touchmove', [
        { clientX: 180, clientY: 260 },
        { clientX: 220, clientY: 360 },
      ]),
    );
    expect(s.takeReaderIntent()).toBe(0);
  });

  it('does not let our own setScrollTop extend a glide', () => {
    vi.useFakeTimers();
    const el = scroller({ scrollTop: 500, scrollHeight: 10_000, clientHeight: 800 });
    const s = domScrollSurface(() => el);
    s.inMotion();
    el.dispatchEvent(touchEv('touchstart', [{ clientX: 100, clientY: 300 }]));
    el.dispatchEvent(touchEv('touchmove', [{ clientX: 100, clientY: 330 }]));
    el.dispatchEvent(touchEv('touchend', []));
    // Programmatic writes during quiet window must not count as user glide.
    vi.advanceTimersByTime(100);
    s.setScrollTop(520);
    vi.advanceTimersByTime(100);
    expect(s.inMotion()).toBe(false);
  });
});

describe('beforeEach hygiene', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });
  it('leaves no nodes behind', () => {
    expect(document.body.children).toHaveLength(0);
  });
});
