import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatScrollMem } from './chat-scroll';
import { ChatScrollController } from './chat-scroll-controller';
import { domScrollSurface } from './chat-scroll-dom';
import { shouldPageOlder } from './chat-scroll-intent';
import { type SimRow, SimScroller, simRows } from './chat-scroll-sim';

const RETIRED: ChatScrollMem = { anchorId: null, anchorOffset: 0, caughtUp: true, sid: 's1' };
const PARKED = (id: string, offset = 0): ChatScrollMem => ({
  anchorId: id,
  anchorOffset: offset,
  caughtUp: false,
  sid: 's1',
});

function drainScroll(sim: SimScroller, c: ChatScrollController): number {
  let readerVerdicts = 0;
  while (sim.takeScrollEvent()) {
    if (c.onScroll()) readerVerdicts++;
  }
  return readerVerdicts;
}

function domScroller(opts: {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  rows?: { id: string; top: number; height: number }[];
}): HTMLElement {
  const el = document.createElement('div');
  el.className = 'chat-scroll';
  let sh = opts.scrollHeight;
  let ch = opts.clientHeight;
  let top = opts.scrollTop;
  Object.defineProperty(el, 'scrollHeight', {
    get: () => sh,
    set: (v: number) => {
      sh = v;
    },
    configurable: true,
  });
  Object.defineProperty(el, 'clientHeight', {
    get: () => ch,
    set: (v: number) => {
      ch = v;
    },
    configurable: true,
  });
  Object.defineProperty(el, 'scrollTop', {
    get: () => top,
    set: (v: number) => {
      top = v;
    },
    configurable: true,
  });
  el.getBoundingClientRect = () => ({ top: 0, bottom: ch }) as DOMRect;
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

describe('iOS Reproductions: paging older history while live events stream and media/cards load', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    ['iOS / overflow-anchor: none', false],
    ['engine pays anchoring', true],
  ])(
    'Repro 1 (%s): multi-row boundary fold/drop on older-history prepend while streaming & images decode holds surviving visible row (defeats 2-row backupAnchors)',
    (_label, paysAnchoring) => {
      // iPhone viewport (390x844 -> clientHeight 800).
      // Rows m0, m1, m2 (140px each = 420px total) are at the top of the 128 KB window;
      // m3 (220px) is ALSO visible right below them on the user's screen (at y = +390px).
      const initialRows: SimRow[] = [
        { id: 'm0', height: 140 },
        { id: 'm1', height: 140 },
        { id: 'm2', height: 140 },
        { id: 'm3', height: 220 },
        ...simRows(20, 200, 'tail'),
      ];
      const sim = new SimScroller(initialRows, {
        clientHeight: 800,
        paysAnchoring,
        furnitureBelow: 120,
      });
      const c = new ChatScrollController(sim);
      c.dispatch({ t: 'mounted' });
      c.dispatch({ t: 'shown', mem: RETIRED });
      drainScroll(sim, c);

      // Reader scrolls back near the top of the loaded window (scrollTop = 30).
      // On screen: m0 (-30..110), m1 (110..250), m2 (250..390), m3 (390..610).
      sim.readerScrollsTo(30);
      drainScroll(sim, c);
      const m3Before = sim.rowOffset('m3');
      expect(m3Before).toBe(390);

      // Older history page arrives (2400px of older messages) AND folds m0..m2 into
      // a single 36px ActionGroup (or drops a silent cron/report stretch), WHILE
      // live streaming appends +180px below, furniture grows +40px, and an image
      // below decodes from 200px -> 360px.
      sim.prependReplacingLeading(simRows(12, 200, 'old'), 3, [{ id: 'folded-cron', height: 36 }]);
      sim.resizeRow('tail2', 360);
      sim.append(simRows(1, 180, 'live-'));
      sim.setFurniture(160);
      c.place();
      drainScroll(sim, c);

      // m3 (which the reader was actively looking at on screen!) MUST stay at y = +390px,
      // NOT teleport 2000+ px backwards to old0 at the top of the prepended batch!
      expect(sim.rowOffset('m3')).toBe(m3Before);
    },
  );

  it('Repro 2: pulling past scrollTop = 0 while waiting for older history does not leak stale negative readerIntent into the prepend flush', () => {
    const el = domScroller({
      scrollTop: 40,
      scrollHeight: 4000,
      clientHeight: 800,
      rows: [
        { id: 'm0', top: -40, height: 200 },
        { id: 'm1', top: 160, height: 200 },
      ],
    });
    const surface = domScrollSurface(() => el);
    surface.inMotion();
    surface.takeReaderIntent();

    // User touches and drags finger DOWN 200px: first 40px reaches scrollTop = 0
    // and fires `scroll`; further 160px pull at the top boundary fires touchmove
    // while clamped geometry stays 0 and no further scroll event consumes intent
    // before finger lifts.
    el.dispatchEvent(touchEv('touchstart', [{ clientX: 100, clientY: 200 }]));
    el.dispatchEvent(touchEv('touchmove', [{ clientX: 100, clientY: 240 }]));
    el.scrollTop = 0;
    el.dispatchEvent(new Event('scroll'));
    // Consume intent as `onScroll()` did when scrollTop hit 0:
    expect(surface.takeReaderIntent()).toBe(-40);

    // User continues pulling down 160px at the top edge, then lifts finger:
    el.dispatchEvent(touchEv('touchmove', [{ clientX: 100, clientY: 400 }]));
    el.dispatchEvent(touchEv('touchend', []));

    // Once contact has ended, zero unconsumed readerIntent may remain to corrupt
    // the subsequent stationary `deferredOlder` prepend flush (`sawTop + shift + fromInput`)!
    expect(surface.takeReaderIntent()).toBe(0);
  });

  it('Repro 3: metadata dispatches (`anchor-renamed`, `sought`) never write scrollTop during an active iOS momentum fling', () => {
    const sim = new SimScroller([{ id: 'spawn-child1', height: 120 }, ...simRows(40, 200)], {
      clientHeight: 800,
      paysAnchoring: false,
      furnitureBelow: 100,
    });
    const c = new ChatScrollController(sim);
    c.dispatch({ t: 'mounted' });
    c.dispatch({ t: 'shown', mem: RETIRED });
    // Park on `spawn-child1` first, then start a touch/momentum fling while an image resizes above/in row:
    sim.readerScrollsTo(20);
    drainScroll(sim, c);
    expect(c.intent()).toMatchObject({ at: 'row', id: 'spawn-child1' });

    sim.writes.length = 0;
    sim.touchDown();
    // Image/content grows inside `spawn-child1` or above while finger is down (no scroll event yet)
    // and `spawnRounds` HTTP response arrives, dispatching `anchor-renamed`:
    sim.scrollTopSilently(45); // UIProcess moved scrollTop mid-gesture before scroll event drained
    c.dispatch({ t: 'anchor-renamed', from: 'spawn-child1', to: 'spawn-child1:r1' });

    // ZERO programmatic scrollTop writes may occur while `inMotion()` is true!
    expect(sim.writes).toEqual([]);
    expect(c.intent()).toMatchObject({ at: 'row', id: 'spawn-child1:r1' });

    // Likewise when IntersectionObserver fires `search-cleared` mid-fling as a
    // highlighted message leaves the screen:
    c.dispatch({ t: 'search-jump' });
    sim.writes.length = 0;
    sim.touchDown();
    sim.glideBy(-140);
    c.dispatch({ t: 'search-cleared', here: c.anchorHere(), atEnd: false });
    c.dispatch({ t: 'sought' });
    expect(sim.writes).toEqual([]);
  });

  it('Repro 4: bottom rubber-band overscroll (`el.scrollTop > maxScrollTop`) with slight thumb relaxation does not drop FOLLOWING', () => {
    // maxScrollTop = 4000 - 800 = 3200. User is FOLLOWING at bottom and pulls up
    // into bottom rubber-band (3250), then relaxes thumb slightly (3250 -> 3235, dy = +15)
    // while still overscrolled 35px PAST the bottom of the chat!
    const el = domScroller({
      scrollTop: 3200,
      scrollHeight: 4000,
      clientHeight: 800,
      rows: [
        { id: 'm18', top: 400, height: 200 },
        { id: 'm19', top: 600, height: 200 },
      ],
    });
    const surface = domScrollSurface(() => el);
    const c = new ChatScrollController(surface);
    c.dispatch({ t: 'mounted' });
    c.dispatch({ t: 'shown', mem: RETIRED });
    expect(c.phase(true)).toBe('FOLLOWING');

    el.dispatchEvent(touchEv('touchstart', [{ clientX: 100, clientY: 500 }]));
    // Pull up into bottom rubber-band (scrollTop = 3250 > 3200):
    el.dispatchEvent(touchEv('touchmove', [{ clientX: 100, clientY: 450 }]));
    el.scrollTop = 3250;
    el.dispatchEvent(new Event('scroll'));
    c.onScroll();
    expect(c.phase(true)).toBe('FOLLOWING');

    // Thumb relaxes 15px downward while STILL overscrolled past bottom (3235 > 3200):
    el.dispatchEvent(touchEv('touchmove', [{ clientX: 100, clientY: 465 }]));
    el.scrollTop = 3235;
    el.dispatchEvent(new Event('scroll'));
    c.onScroll();

    // Still 35px past the very bottom of the document — MUST still be FOLLOWING!
    expect(c.phase(true)).toBe('FOLLOWING');
  });

  it('Repro 5: >140ms main-thread React/Markdown commit stall during a fast iOS momentum fling does not falsely expire `inMotion()`', () => {
    vi.useFakeTimers();
    const el = domScroller({ scrollTop: 6000, scrollHeight: 10_000, clientHeight: 800 });
    const surface = domScrollSurface(() => el);
    surface.inMotion();

    // User flicks briskly upward (~2000 px/s = 2.0 px/ms):
    el.dispatchEvent(touchEv('touchstart', [{ clientX: 100, clientY: 300 }]));
    el.dispatchEvent(touchEv('touchmove', [{ clientX: 100, clientY: 420 }]));
    el.dispatchEvent(touchEv('touchend', []));

    // Frame 1 & 2 of fast momentum (32px per 16ms = 2.0 px/ms):
    vi.advanceTimersByTime(16);
    el.scrollTop = 5968;
    el.dispatchEvent(new Event('scroll'));
    vi.advanceTimersByTime(16);
    el.scrollTop = 5936;
    el.dispatchEvent(new Event('scroll'));
    expect(surface.inMotion()).toBe(true);

    // Now a heavy chat-load / streaming React commit blocks WebContent for 185ms
    // (exceeding GLIDE_QUIET_MS = 140ms) before the next UIProcess scroll IPC pumps:
    vi.advanceTimersByTime(185);

    // A fling moving at 2,000 px/s cannot physically stop in 0px during a JS turn stall.
    // `inMotion()` MUST remain true so `useLayoutEffect` does not write stale `scrollTop`
    // and kill the active UIProcess fling!
    expect(surface.inMotion()).toBe(true);
  });

  it('Repro 6: iOS status-bar tap-to-top (rapid native momentum scroll with ZERO touch/wheel events) is recognized as `inMotion()`', () => {
    vi.useFakeTimers();
    const el = domScroller({ scrollTop: 8000, scrollHeight: 10_000, clientHeight: 800 });
    const surface = domScrollSurface(() => el);
    surface.inMotion();

    // Tapping the iOS status bar fires NO touchstart/touchmove/touchend on the webview —
    // only rapid native `scroll` events as UIScrollView animates toward 0:
    vi.advanceTimersByTime(16);
    el.scrollTop = 7400;
    el.dispatchEvent(new Event('scroll'));
    vi.advanceTimersByTime(16);
    el.scrollTop = 6600;
    el.dispatchEvent(new Event('scroll'));
    vi.advanceTimersByTime(16);
    el.scrollTop = 5600;
    el.dispatchEvent(new Event('scroll'));

    // Must detect active native scroll animation so `load-older` defers instead of
    // writing `el.scrollTop += P` mid-animation and aborting scroll-to-top!
    expect(surface.inMotion()).toBe(true);
  });

  it('Repro 7: repeated upward flicks hitting top rubber-band do not starve `deferredOlder` forever ("stuck at top")', () => {
    vi.useFakeTimers();
    const el = domScroller({
      scrollTop: 900,
      scrollHeight: 3000,
      clientHeight: 800,
      rows: [
        { id: 'm0', top: -900, height: 1000 },
        { id: 'm1', top: 100, height: 1000 },
        { id: 'm2', top: 1100, height: 1000 },
      ],
    });
    const surface = domScrollSurface(() => el);
    const c = new ChatScrollController(surface);
    c.dispatch({ t: 'mounted' });
    c.dispatch({ t: 'shown', mem: RETIRED });

    let deferredPages = 0;
    let flushedPages = 0;
    let loadingOlder = false;

    // Model ChatPane's 60ms flush poll:
    const flushPoll = setInterval(() => {
      if (deferredPages > 0 && !c.readerIsMoving()) {
        flushedPages += deferredPages;
        deferredPages = 0;
        Object.defineProperty(el, 'scrollHeight', {
          value: el.scrollHeight + 2000,
          configurable: true,
        });
        el.scrollTop += 2000;
      }
    }, 60);

    try {
      // Simulate 3 realistic user flicks up to the top:
      // Each flick triggers load-older in topPageZone, hits top rubber-band (-45 -> 0 over 450ms),
      // and the user swipes again 80ms after the bounce settles to 0 (normal human cadence when stuck!).
      for (let flick = 0; flick < 3; flick++) {
        el.dispatchEvent(touchEv('touchstart', [{ clientX: 100, clientY: 250 }]));
        el.dispatchEvent(touchEv('touchmove', [{ clientX: 100, clientY: 380 }]));
        el.scrollTop = Math.max(0, el.scrollTop - 500);
        el.dispatchEvent(new Event('scroll'));
        c.onScroll();

        const why = shouldPageOlder({
          phase: c.phase(true),
          placed: c.hasPlaced(),
          geo: surface.geometry(),
          measurable: surface.measurable(),
          hasMoreOlder: true,
          loadingOlder,
          haveEvents: true,
          sessionBound: true,
        });
        if (why === 'top-zone' && deferredPages === 0 && !loadingOlder) {
          loadingOlder = true;
        }
        el.dispatchEvent(touchEv('touchend', []));

        // 50ms later, server responds with older batch while fling is still moving:
        vi.advanceTimersByTime(50);
        if (loadingOlder) {
          loadingOlder = false;
          if (c.readerIsMoving()) deferredPages++;
          else flushedPages++;
        }

        // Fling hits top ceiling and rubber-bands: -45 -> -20 -> 0 over 450ms:
        el.scrollTop = -45;
        el.dispatchEvent(new Event('scroll'));
        vi.advanceTimersByTime(200);
        el.scrollTop = -20;
        el.dispatchEvent(new Event('scroll'));
        vi.advanceTimersByTime(250);
        el.scrollTop = 0;
        el.dispatchEvent(new Event('scroll'));

        // User sees list stopped at top (0) and swipes again 80ms later:
        vi.advanceTimersByTime(80);
      }

      // Deferred history MUST have flushed at least once after the bounce returned to 0,
      // rather than starving across every single flick!
      expect(flushedPages).toBeGreaterThan(0);
    } finally {
      clearInterval(flushPoll);
    }
  });

  it('Repro 8a: pre-history QuestionCard/SpawnCard rendered on `session` frame before `events(phase:history)` does not prematurely abort remembered restore', () => {
    // `session` frame arrives before `events(phase: 'history')` with a pending QuestionCard (`q:1`),
    // so `anchorHere()` is non-null even though `haveHistoryEvents` is still false!
    const sim = new SimScroller([{ id: 'q:1', height: 260 }], {
      clientHeight: 800,
      paysAnchoring: false,
      furnitureBelow: 100,
    });
    const c = new ChatScrollController(sim);
    c.dispatch({ t: 'mounted' });
    c.dispatch({ t: 'shown', mem: PARKED('m15', -40) });

    // Transcript history has NOT arrived yet (`haveEvents = false`): restore is NOT stranded!
    expect(c.strandedRestore(true, false)).toBe(false);

    // Now the opening history tail arrives containing `m15`:
    sim.prepend(simRows(25, 200));
    expect(c.strandedRestore(true, true)).toBe(false);
    c.place();
    drainScroll(sim, c);
    expect(sim.rowOffset('m15')).toBe(-40);
  });

  it('Repro 8b: scrolling up inside an unanchored live streaming tail before `events(phase:history)` arrives does not teleport to top when history lands', () => {
    // `session` arrives with `turnRunning: true` and 1500px of `streamText` (`rows = []`).
    const sim = new SimScroller([], {
      clientHeight: 800,
      paysAnchoring: false,
      furnitureBelow: 1500,
    });
    const c = new ChatScrollController(sim);
    c.dispatch({ t: 'mounted' });
    c.dispatch({ t: 'shown', mem: RETIRED });
    drainScroll(sim, c);
    expect(sim.scrollTop).toBe(700); // maxScrollTop = 1500 - 800 = 700

    // Reader scrolls up 200px inside the streaming preview while `history` is still downloading:
    sim.readerScrollsBy(-200);
    drainScroll(sim, c);
    expect(sim.scrollTop).toBe(500); // 500px into the 1500px streaming tail (1000px from end)

    // 80ms later, `events(phase: 'history')` (20 rows = 4000px) lands above the streaming tail:
    sim.prepend(simRows(20, 200));
    c.place();
    drainScroll(sim, c);

    // Reader MUST still be looking at the exact same spot 500px into the streaming tail
    // (scrollTop = 4000 + 500 = 4500), NOT stranded at scrollTop = 500 near m2!
    expect(sim.scrollTop).toBe(4500);
    expect(c.phase(true)).toBe('ANCHORED');
  });
});
