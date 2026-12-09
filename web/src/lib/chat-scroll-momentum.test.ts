import { beforeEach, describe, expect, it } from 'vitest';
import { ChatScrollController } from './chat-scroll-controller';
import { SimScroller, simRows } from './chat-scroll-sim';

const RETIRED = { anchorId: null, anchorOffset: 0, caughtUp: true, sid: 's1' };
function drainScroll(sim: SimScroller, c: ChatScrollController): number {
  let n = 0;
  while (sim.takeScrollEvent()) {
    c.onScroll();
    n++;
  }
  return n;
}

/**
 * MOMENTUM: THE READER IS STILL MOVING AND NOTHING SAYS SO.
 *
 * After a finger lifts, iOS and Android keep the content gliding for up to a
 * second or two and fire NO wheel, NO touchmove and NO key — only `scroll`.
 * So the input signal is silent for the part of the gesture that covers the
 * most distance, and scrolling UP is exactly when older history prepends.
 */
describe.each([
  ['engine pays nothing', 0],
  ['engine pays half', 0.5],
  ['engine pays in full', 1],
])('a glide meeting a prepend — %s', (_name, fraction) => {
  let sim: SimScroller;
  let c: ChatScrollController;
  beforeEach(() => {
    sim = new SimScroller(simRows(60), {
      paysAnchoring: fraction > 0,
      ...(fraction > 0 && fraction < 1 ? { anchoringFraction: fraction } : {}),
      furnitureBelow: 100,
    });
    c = new ChatScrollController(sim);
    c.dispatch({ t: 'mounted' });
    c.dispatch({ t: 'shown', mem: RETIRED });
    sim.readerScrollsTo(4000);
    drainScroll(sim, c);
  });

  it('keeps the glide, because history waits for it to finish', () => {
    const before = sim.rowOffset('m30');
    sim.touchDown();
    sim.glideBy(-120); // movement with no input event behind it
    // History arrives mid-glide. The caller asks `readerIsMoving()` and holds
    // it back, so nothing is inserted and the document stands still.
    expect(c.readerIsMoving()).toBe(true);
    c.place();
    drainScroll(sim, c);
    expect(sim.rowOffset('m30')).toBe(before + 120);

    // The gesture ends; now it lands, in one commit, and must not move them.
    sim.motionEnds();
    const afterGlide = sim.rowOffset('m30');
    sim.prepend(simRows(4, 300, 'old'));
    c.place();
    drainScroll(sim, c);
    expect(sim.rowOffset('m30')).toBe(afterGlide);
  });

  it('a long glide across many frames keeps every pixel', () => {
    const before = sim.rowOffset('m30');
    sim.touchDown();
    let asked = 0;
    for (let i = 0; i < 25; i++) {
      sim.glideBy(-90);
      asked += 90;
      c.place(); // a commit on every frame, as live output produces
      drainScroll(sim, c);
    }
    sim.motionEnds();
    expect(sim.rowOffset('m30')).toBe(before + asked);
  });

  it('does not mistake the prepend itself for the reader gliding', () => {
    const before = sim.rowOffset('m30');
    sim.prepend(simRows(4, 300, 'old'));
    c.place();
    drainScroll(sim, c);
    expect(sim.rowOffset('m30')).toBe(before);
  });
});

/**
 * AND THE BUFFER MUST NOT BECOME A LEAK.
 *
 * Holding history back is only safe if it is actually released. These are the
 * ways "defer" turns into "never".
 */
describe('the deferral itself', () => {
  let sim: SimScroller;
  let c: ChatScrollController;
  beforeEach(() => {
    sim = new SimScroller(simRows(60), { paysAnchoring: true, furnitureBelow: 100 });
    c = new ChatScrollController(sim);
    c.dispatch({ t: 'mounted' });
    c.dispatch({ t: 'shown', mem: RETIRED });
    sim.readerScrollsTo(4000);
    drainScroll(sim, c);
  });

  it('reports motion only while there is motion', () => {
    expect(c.readerIsMoving()).toBe(false);
    sim.touchDown();
    expect(c.readerIsMoving()).toBe(true);
    sim.motionEnds();
    expect(c.readerIsMoving()).toBe(false);
  });

  it('a WHEEL reader is never considered in motion', () => {
    // Desktop already works: the wheel reports the reader's travel directly,
    // so there is nothing to defer and no reason to make history wait.
    sim.readerScrollsBy(-300);
    drainScroll(sim, c);
    expect(c.readerIsMoving()).toBe(false);
  });

  it('appends during a glide are NOT deferred — they do not move the reader', () => {
    // Only growth ABOVE the reader collides with a gesture. Live output below
    // must keep arriving, or a chat goes mute every time somebody scrolls.
    const before = sim.rowOffset('m30');
    sim.touchDown();
    sim.glideBy(-120);
    sim.append(simRows(3, 200, 'new'));
    c.place();
    drainScroll(sim, c);
    sim.motionEnds();
    expect(sim.rowOffset('m30')).toBe(before + 120);
  });
});

describe('mobile touch & momentum edge cases — zero writes while in motion', () => {
  it('never reverts sub-pixel 120Hz ProMotion glide frames during live streaming', () => {
    const sim = new SimScroller(simRows(60), { paysAnchoring: false, furnitureBelow: 100 });
    const c = new ChatScrollController(sim);
    c.dispatch({ t: 'mounted' });
    c.dispatch({ t: 'shown', mem: RETIRED });
    sim.readerScrollsTo(4000);
    drainScroll(sim, c);
    sim.writes.length = 0;

    // 120Hz glide slowing down: 0.7px per commit while streaming tokens arrive.
    sim.touchDown();
    for (let i = 0; i < 10; i++) {
      sim.glideBy(-0.7);
      sim.setFurniture(sim.furnitureBelow + 8);
      c.place();
      drainScroll(sim, c);
    }
    sim.motionEnds();
    expect(sim.writes).toEqual([]);
    expect(sim.scrollTop).toBeCloseTo(4000 - 7, 4);
  });

  it('writes nothing when an image decodes above the reader mid-glide, and keeps the glide', () => {
    const sim = new SimScroller(simRows(60), { paysAnchoring: false, furnitureBelow: 100 });
    const c = new ChatScrollController(sim);
    c.dispatch({ t: 'mounted' });
    c.dispatch({ t: 'shown', mem: RETIRED });
    sim.readerScrollsTo(4000);
    drainScroll(sim, c);
    sim.writes.length = 0;

    sim.touchDown();
    sim.glideBy(-100);
    drainScroll(sim, c);
    const seen = sim.rowOffset('m20');
    // An image in row m5 (above the reader) finishes decoding mid-glide.
    sim.resizeRow('m5', 500);
    c.place();
    drainScroll(sim, c);
    // NOT MOVED. This test used to assert only `writes === []` and the final
    // scrollTop, which a 300px jump under the reader satisfies: with anchoring
    // off nothing paid for the decode. Layout-space hold (`contentOffset`) pays
    // it now with zero `scrollTop` writes during motion.
    expect(sim.rowOffset('m20')).toBe(seen);
    // Continue gliding after the image decoded.
    sim.glideBy(-100);
    c.place();
    drainScroll(sim, c);
    expect(sim.rowOffset('m20')).toBe(seen + 100);
    expect(sim.writes).toEqual([]);
    sim.motionEnds();
    const landed = sim.rowOffset('m20');
    // Motion over: the hold is folded into scrollTop in ONE write, invisibly.
    expect(c.releaseHeld()).toBe(true);
    expect(sim.writes).toHaveLength(1);
    expect(sim.heldOffset).toBe(0);
    expect(sim.rowOffset('m20')).toBe(landed);
    // After motion ends, a live append below must keep them where the glide landed.
    sim.append(simRows(1, 200, 'live'));
    c.place();
    drainScroll(sim, c);
    expect(sim.writes).toHaveLength(1);
    expect(sim.rowOffset('m20')).toBe(landed);
  });

  it('does not yank the chat under a thumb resting on a streaming tail', () => {
    const sim = new SimScroller(simRows(40), { paysAnchoring: false, furnitureBelow: 100 });
    const c = new ChatScrollController(sim);
    c.dispatch({ t: 'mounted' });
    c.dispatch({ t: 'shown', mem: RETIRED });
    drainScroll(sim, c);
    sim.writes.length = 0;

    const heldAt = sim.scrollTop;
    sim.touchDown();
    sim.setFurniture(sim.furnitureBelow + 120);
    c.place();
    drainScroll(sim, c);
    expect(sim.writes).toEqual([]);
    expect(sim.scrollTop).toBe(heldAt);
  });

  it('regains FOLLOWING on a downward touch drag near the end WITHOUT yanking scrollTop mid-drag', () => {
    const sim = new SimScroller(simRows(40), { paysAnchoring: false, furnitureBelow: 100 });
    const c = new ChatScrollController(sim);
    c.dispatch({ t: 'mounted' });
    c.dispatch({ t: 'shown', mem: RETIRED });
    sim.readerScrollsTo(sim.maxScrollTop - 200);
    drainScroll(sim, c);
    sim.writes.length = 0;

    sim.touchDown();
    sim.readerScrollsTo(sim.maxScrollTop - 25);
    drainScroll(sim, c);
    expect(c.phase(true)).toBe('FOLLOWING');
    expect(sim.writes).toEqual([]);
    expect(sim.scrollTop).toBe(sim.maxScrollTop - 25);
  });
});

describe.each([
  ['engine pays nothing (iOS)', false],
  ['engine pays in full', true],
])('live anchor vanishes during older-history prepend — %s', (_name, paysAnchoring) => {
  it('holds the viewport on the next visible row when row 0 merges into an earlier ActionGroup', () => {
    const sim = new SimScroller(simRows(20, 200), { paysAnchoring, furnitureBelow: 100 });
    const c = new ChatScrollController(sim);
    c.dispatch({ t: 'mounted' });
    c.dispatch({ t: 'shown', mem: RETIRED });
    // Reader scrolled all the way up to the top of the loaded window (m0).
    sim.readerScrollsTo(40);
    drainScroll(sim, c);
    const m1Before = sim.rowOffset('m1');
    expect(c.intent()).toMatchObject({ at: 'row', id: 'm0', live: true });

    // Older history prepends 8 rows (1600px) and merges m0 into a wider ActionGroup
    // whose head id is now `old-group` (m0 vanishes from the DOM).
    sim.prependMergingFirst(simRows(8, 200, 'old'), { id: 'old-group', height: 260 });
    expect(c.strandedRestore(true)).toBe(false);
    c.place();
    drainScroll(sim, c);

    // m1 stayed at the exact same pixel — zero jump, and NOT teleported to the bottom!
    expect(sim.rowOffset('m1')).toBe(m1Before);
    expect(c.phase(true)).toBe('ANCHORED');
  });

  it('holds the viewport when row 0 is an orphan tool_result consumed by its prepended tool_use', () => {
    const sim = new SimScroller(simRows(20, 200), { paysAnchoring, furnitureBelow: 100 });
    const c = new ChatScrollController(sim);
    c.dispatch({ t: 'mounted' });
    c.dispatch({ t: 'shown', mem: RETIRED });
    sim.readerScrollsTo(20);
    drainScroll(sim, c);
    const m1Before = sim.rowOffset('m1');

    sim.prependConsumingFirst(simRows(8, 200, 'old'));
    expect(c.strandedRestore(true)).toBe(false);
    c.place();
    drainScroll(sim, c);

    expect(sim.rowOffset('m1')).toBe(m1Before);
    expect(c.phase(true)).toBe('ANCHORED');
  });
});

describe.each([
  ['engine pays nothing (iOS)', 0],
  ['engine pays half', 0.5],
  ['engine pays in full', 1],
])('three-writer collision: scrolling back while chat loads — %s', (_name, fraction) => {
  it('survives anchor restore + live append + deferred older prepend merging row 0', () => {
    const sim = new SimScroller([], {
      paysAnchoring: fraction > 0,
      ...(fraction > 0 && fraction < 1 ? { anchoringFraction: fraction } : {}),
      furnitureBelow: 100,
    });
    const c = new ChatScrollController(sim);
    c.dispatch({ t: 'mounted' });
    // Remembered anchor from a previous visit that is NOT in the opening tail.
    c.dispatch({
      t: 'shown',
      mem: { anchorId: 'ancient-id', anchorOffset: -40, caughtUp: false, sid: 's1' },
    });
    // Opening list is empty: not stranded yet.
    expect(c.strandedRestore(true)).toBe(false);

    // 1. Opening history tail arrives; stranded restore resolves BEFORE paint.
    sim.append(simRows(20, 200));
    expect(c.strandedRestore(true)).toBe(true);
    c.dispatch({ t: 'jump-to-latest' });
    drainScroll(sim, c);
    expect(sim.scrollTop).toBe(sim.maxScrollTop);

    // 2. Reader immediately flicks UP while live output keeps streaming AND an
    //    image decodes above them AND an older batch waits in deferredOlder.
    sim.writes.length = 0;
    sim.touchDown();
    // Fling all the way near the top while live appends + image decode land.
    sim.glideBy(-2000);
    sim.append(simRows(2, 180, 'live1-'));
    c.place();
    drainScroll(sim, c);
    sim.resizeRow('m2', 360); // lazy image decodes mid-glide
    sim.glideBy(-1200);
    sim.append(simRows(1, 200, 'live2-'));
    c.place();
    drainScroll(sim, c);
    // Zero programmatic writes throughout the entire touch/momentum gesture!
    expect(sim.writes).toEqual([]);

    // 3. Motion ends -> deferred older batch flushes, merging row 0 AND
    //    landing in the same commit as another live append.
    sim.motionEnds();
    sim.readerScrollsTo(30); // right on row 0
    drainScroll(sim, c);
    const m1Before = sim.rowOffset('m1');
    sim.prependMergingFirst(simRows(8, 200, 'old'), { id: 'merged-head', height: 240 });
    sim.append(simRows(2, 150, 'live3-'));
    expect(c.strandedRestore(true)).toBe(false);
    c.place();
    drainScroll(sim, c);
    expect(sim.rowOffset('m1')).toBe(m1Before);
    expect(c.phase(true)).toBe('ANCHORED');
  });
});

describe('slow continuous non-touch drag (<1px per commit) accumulates instead of reverting', () => {
  it('tracks sub-pixel scrollbar drags while streaming without snapping back', () => {
    const sim = new SimScroller(simRows(40), { paysAnchoring: false, furnitureBelow: 100 });
    const c = new ChatScrollController(sim);
    c.dispatch({ t: 'mounted' });
    c.dispatch({ t: 'shown', mem: RETIRED });
    sim.readerScrollsTo(4000);
    drainScroll(sim, c);
    sim.writes.length = 0;

    // Move -0.7px per streaming commit with NO input event (scrollbar drag).
    for (let i = 0; i < 10; i++) {
      sim.scrollTopSilently(sim.scrollTop - 0.7);
      sim.setFurniture(sim.furnitureBelow + 6);
      c.place();
      drainScroll(sim, c);
    }
    expect(sim.writes).toEqual([]);
    expect(sim.scrollTop).toBeCloseTo(4000 - 7, 4);
  });
});
