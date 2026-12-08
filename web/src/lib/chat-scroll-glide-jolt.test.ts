import { describe, expect, it } from 'vitest';
import { ChatScrollController } from './chat-scroll-controller';
import { SimScroller, simRows } from './chat-scroll-sim';

/**
 * WHAT THE READER SEES WHILE THEY FLICK BACK THROUGH HISTORY.
 *
 * The momentum suite proves the controller writes NOTHING while a finger or a
 * glide is in motion. It never measured the other half of that rule: with
 * `overflow-anchor: none` on `.chat-scroll` (ChatPane.css), the controller is
 * the ONLY thing that compensates for height changing above the reader — so a
 * controller that is mute during motion means NOTHING compensates during
 * motion, on every engine. Every image that finishes decoding above the reader
 * mid-flick moves the content under their eyes by its full growth.
 *
 * Scrolling UP is the case that produces it: rows enter from above, their lazy
 * thumbnails start loading as they near the viewport, and each one resolves
 * from its 150px placeholder (`aspect-ratio: auto 1/1` capped at 240px) to
 * the real ratio — +90px for a portrait phone screenshot — ABOVE the reader.
 *
 * The metric here is the one the reader experiences: on each frame, how far
 * the row under the viewport top moved BEYOND what the glide itself moved it.
 * A smooth scroll is zero on every frame.
 *
 * `paysAnchoring: false` is not "iOS only". It is every browser this app runs
 * in, because the stylesheet turns anchoring off.
 */
const RETIRED = { anchorId: null, anchorOffset: 0, caughtUp: true, sid: 's1' };

function drain(sim: SimScroller, c: ChatScrollController): void {
  while (sim.takeScrollEvent()) c.onScroll();
}

/** A row's on-screen offset, or null if it is not rendered. */
function offsetOf(sim: SimScroller, id: string): number | null {
  const b = sim.rowBox(id);
  return b ? b.top : null;
}

type Order = 'scroll-event-first' | 'resize-first';

/**
 * One frame of a glide. `delta` is the reader's own motion (negative = up).
 * `during` is whatever else lands in the frame: appends, decodes. Returns the
 * jolt — the row under the viewport top moved by this much MORE than the glide.
 */
function glideFrame(
  sim: SimScroller,
  c: ChatScrollController,
  delta: number,
  order: Order,
  during: () => void = () => {},
): number {
  const watched = sim.anchorHere();
  if (!watched) throw new Error('nothing anchorable');
  const before = offsetOf(sim, watched.id) as number;
  const topBefore = sim.scrollTop;
  if (order === 'resize-first') {
    during();
    sim.glideBy(delta);
    drain(sim, c); // scroll handler forces layout and sees the new heights
    c.place(); // ResizeObserver / commit
  } else {
    sim.glideBy(delta);
    drain(sim, c);
    during();
    c.place(); // ResizeObserver / commit
    drain(sim, c);
  }
  const moved = sim.scrollTop - topBefore; // what the glide actually moved
  const after = offsetOf(sim, watched.id) as number;
  return after - before + moved;
}

/** Motion ends: the 60ms tick in ChatPane notices, flushes deferred history. */
function motionEndsFrame(sim: SimScroller, c: ChatScrollController, flush: () => void): number {
  sim.motionEnds();
  const watched = sim.anchorHere();
  if (!watched) throw new Error('nothing anchorable');
  const before = offsetOf(sim, watched.id) as number;
  c.releaseHeld?.();
  flush();
  c.place();
  drain(sim, c);
  return (offsetOf(sim, watched.id) as number) - before;
}

describe.each<Order>(['scroll-event-first', 'resize-first'])(
  'flicking back through history while it loads (%s)',
  (order) => {
    it('a thumbnail decoding above the reader mid-glide does not move what they are reading', () => {
      const rows = simRows(60, 300);
      const sim = new SimScroller(rows, { paysAnchoring: false, furnitureBelow: 100 });
      const c = new ChatScrollController(sim);
      c.dispatch({ t: 'mounted' });
      c.dispatch({ t: 'shown', mem: RETIRED });
      sim.readerScrollsTo(9000);
      drain(sim, c);
      sim.writes.length = 0; // the opening placement is not under test

      sim.touchDown();
      const jolts: number[] = [];
      jolts.push(glideFrame(sim, c, -60, order));
      // Row m27 sits just above the viewport top (8100..8400 vs 9000-60-60).
      jolts.push(glideFrame(sim, c, -60, order, () => sim.resizeRow('m27', 390)));
      jolts.push(glideFrame(sim, c, -60, order));
      expect(jolts).toEqual([0, 0, 0]);
      // …and it got there without a single scrollTop write mid-gesture.
      expect(sim.writes).toEqual([]);
      expect(motionEndsFrame(sim, c, () => {})).toBe(0);
      expect(sim.writes).toHaveLength(1);
      expect(sim.heldOffset).toBe(0);
    });

    it('a finger DRAG (input, not a glide) over a decode is held too', () => {
      const sim = new SimScroller(simRows(60, 300), { paysAnchoring: false, furnitureBelow: 100 });
      const c = new ChatScrollController(sim);
      c.dispatch({ t: 'mounted' });
      c.dispatch({ t: 'shown', mem: RETIRED });
      sim.readerScrollsTo(9000);
      drain(sim, c);
      sim.writes.length = 0; // the opening placement is not under test
      sim.touchDown();
      const seen = sim.rowOffset('m31');
      sim.readerScrollsBy(-40); // touchmove: input AND motion
      if (order === 'resize-first') sim.resizeRow('m27', 390);
      drain(sim, c);
      if (order === 'scroll-event-first') sim.resizeRow('m27', 390);
      c.place();
      drain(sim, c);
      expect(sim.rowOffset('m31')).toBe(seen + 40);
      expect(sim.writes).toEqual([]);
    });

    it('the reported case: paging older while live output streams and images decode', () => {
      const sim = new SimScroller(simRows(40, 300), { paysAnchoring: false, furnitureBelow: 100 });
      const c = new ChatScrollController(sim);
      c.dispatch({ t: 'mounted' });
      c.dispatch({ t: 'shown', mem: RETIRED });
      sim.readerScrollsTo(6000);
      drain(sim, c);
      sim.writes.length = 0;

      // An older page that arrives mid-glide. ChatPane holds it in
      // `deferredOlder` while `readerIsMoving()`; it lands at motion end.
      const deferred: ReturnType<typeof simRows> = [];
      const jolts: number[] = [];
      let live = 0;
      const decodes = new Map<number, string>([
        [3, 'm16'],
        [7, 'm14'],
        [11, 'm12'],
        [15, 'm10'],
      ]);

      // Flick 1: 20 frames up at 45px, an image above decodes every 4 frames,
      // a streamed row lands every 3, an older page arrives at frame 5.
      sim.touchDown();
      for (let f = 0; f < 20; f++) {
        if (f === 5) {
          expect(c.readerIsMoving()).toBe(true);
          deferred.push(...simRows(6, 300, 'old'));
        }
        jolts.push(
          glideFrame(sim, c, -45, order, () => {
            if (f % 3 === 0) sim.append([{ id: `live${live++}`, height: 120 }]);
            const id = decodes.get(f);
            if (id) sim.resizeRow(id, 390);
          }),
        );
      }
      // Motion ends: the deferred page lands. Must not move the reader.
      const endJolt = motionEndsFrame(sim, c, () => {
        if (deferred.length) sim.prepend(deferred.splice(0));
      });

      // Flick 2, into the freshly prepended page: its thumbnails decode as
      // they approach, still above the reader.
      sim.touchDown();
      const jolts2: number[] = [];
      for (let f = 0; f < 12; f++) {
        jolts2.push(
          glideFrame(sim, c, -45, order, () => {
            if (f % 3 === 1) sim.append([{ id: `live${live++}`, height: 120 }]);
            if (f === 4) sim.resizeRow('m2', 390);
            if (f === 8) sim.resizeRow('m1', 390);
          }),
        );
      }
      const endJolt2 = motionEndsFrame(sim, c, () => {});

      const report = {
        flick1: jolts.filter((j) => j !== 0),
        endJolt,
        flick2: jolts2.filter((j) => j !== 0),
        endJolt2,
      };
      expect(report).toEqual({ flick1: [], endJolt: 0, flick2: [], endJolt2: 0 });
      // Writes happen only on the two motion-end frames — never mid-gesture.
      expect(sim.heldOffset).toBe(0);
      expect(sim.writes.length).toBeLessThanOrEqual(4);
    });
  },
);
