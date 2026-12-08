/**
 * Ported from `investigate/chat-scroll-ownership` (Codex).
 *
 * The original file characterized three unfixed-`main` bugs (a +400px mid-glide
 * image decode jump, an +800px raced-prepend teleport on `touchDown`, and a
 * double `setScrollTop` write in one `place()` call toward a growing tail) plus
 * one invariant (explicit `jump-to-latest` overrides active touch motion).
 *
 * All four scenarios are kept intact here and assert the fixed unified-model
 * invariants: layout-space hold (`contentOffset`) eliminates both mid-motion
 * visual jumps with zero `scrollTop` writes during motion, post-motion `place()`
 * folds the hold back in one write, and tail-catching writes `scrollTop` once.
 */
import { expect, it } from 'vitest';
import { ChatScrollController } from './chat-scroll-controller';
import { SimScroller, simRows } from './chat-scroll-sim';

function openHistory() {
  const sim = new SimScroller(simRows(20), { paysAnchoring: false, clientHeight: 844 });
  const controller = new ChatScrollController(sim);
  const drainScroll = () => {
    while (sim.takeScrollEvent()) controller.onScroll();
  };
  controller.dispatch({ t: 'mounted' });
  controller.dispatch({
    t: 'shown',
    mem: { anchorId: null, anchorOffset: 0, caughtUp: true, sid: 's1' },
  });
  drainScroll();
  return { sim, controller, drainScroll };
}

it.each([{ decodeDuringGlide: true }, { decodeDuringGlide: false }])(
  'holds the exact visual position across a mid-glide decode, streamed append, and deferred page (decode during glide: $decodeDuringGlide)',
  ({ decodeDuringGlide }) => {
    const { sim, controller, drainScroll } = openHistory();
    // The control starts at the same visible pixel with the image height already reserved.
    if (!decodeDuringGlide) sim.resizeRow('m0', 600);
    sim.readerScrollsTo(decodeDuringGlide ? 390 : 790);
    drainScroll();
    expect(sim.rowOffset('m1')).toBe(-190);
    sim.writes.length = 0;

    // Older history is waiting in ChatPane's buffer. The first glide step and
    // the streamed append do not change the document above the reader.
    sim.glideBy(-40).append(simRows(1, 180, 'live-'));
    controller.place();
    drainScroll();
    expect(sim.rowOffset('m1')).toBe(-150);

    sim.glideBy(-40);
    if (decodeDuringGlide) sim.resizeRow('m0', 600);
    controller.place();
    drainScroll();
    expect(sim.writes).toEqual([]);
    // Previously drifted +400px to `290` when `decodeDuringGlide: true`; layout-
    // space hold keeps both cases identically at `-110` with zero `scrollTop` writes.
    expect(sim.rowOffset('m1')).toBe(-110);

    const beforePage = sim.scrollTop;
    sim
      .motionEnds()
      .prepend(simRows(4, 200, 'older-'))
      .append(simRows(1, 180, 'more-live-'));
    controller.place();
    drainScroll();

    // Post-motion `place()` releases the -400px hold AND pays the +800px prepend
    // in one single write, landing both cases on the exact same `scrollTop` (1510)
    // and visual position (-110).
    expect(sim.heldOffset).toBe(0);
    expect(sim.writes).toEqual([beforePage + 800 + (decodeDuringGlide ? 400 : 0)]);
    expect(sim.scrollTop).toBe(1510);
    expect(sim.rowOffset('m1')).toBe(-110);
  },
);

it.each([{ motionAtCommit: true }, { motionAtCommit: false }])(
  'holds an admitted history page without teleporting when motion at commit is $motionAtCommit',
  ({ motionAtCommit }) => {
    const { sim, controller, drainScroll } = openHistory();
    sim.readerScrollsTo(120);
    drainScroll();
    sim.writes.length = 0;

    // The socket handler or flush timer checks this before enqueueing setEvents.
    expect(controller.readerIsMoving()).toBe(false);
    if (motionAtCommit) sim.touchDown();
    sim.prepend(simRows(4, 200, 'older-')).append(simRows(1, 180, 'live-'));
    controller.place();
    drainScroll();

    // Previously teleported +800px to `680` when `motionAtCommit: true`.
    // Layout-space hold keeps `m0` at `-120` with zero `scrollTop` writes mid-touch.
    expect(sim.rowOffset('m0')).toBe(-120);
    expect(sim.writes).toEqual(motionAtCommit ? [] : [920]);
    // Once motion ends, the next `place()` folds the hold into `scrollTop = 920`
    // in one write, keeping `m0` identically at `-120`.
    sim.motionEnds().append(simRows(1, 180, 'more-live-'));
    controller.place();
    drainScroll();
    expect(sim.heldOffset).toBe(0);
    expect(sim.writes).toEqual([920]);
    expect(sim.rowOffset('m0')).toBe(-120);
  },
);

it('coalesces tail-catching into a single scrollTop write when moving toward a growing tail', () => {
  const { sim, controller, drainScroll } = openHistory();
  const oldEnd = sim.maxScrollTop;
  sim.readerScrollsTo(oldEnd - 150);
  drainScroll();
  sim.writes.length = 0;

  sim
    .readerScrollsBy(160)
    .resizeRow('m2', 300)
    .append(simRows(1, 200, 'live-'));
  controller.place();

  // Previously performed two writes (`[oldEnd + 110, oldEnd + 300]`) in one `place()`.
  expect(sim.writes).toEqual([oldEnd + 300]);
  expect(sim.scrollTop).toBe(sim.maxScrollTop);
});

it('allows an explicit jump to write during recognized touch motion and drops any active hold', () => {
  const { sim, controller, drainScroll } = openHistory();
  sim.readerScrollsTo(120);
  drainScroll();
  sim.writes.length = 0;

  sim.touchDown();
  expect(controller.readerIsMoving()).toBe(true);
  controller.dispatch({ t: 'jump-to-latest' });

  expect(sim.heldOffset).toBe(0);
  expect(sim.writes).toEqual([sim.maxScrollTop]);
});
