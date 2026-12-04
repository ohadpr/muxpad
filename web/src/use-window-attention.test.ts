// THE BROWSER TAB STRIP, which is the only muxpad surface on screen while you
// are doing something else.
//
// Asked for, then corrected twice:
//   1. "make our favicon or title indicate 'working'"
//   2. "the indicators are unclear … all tabs have full circles. we likely
//      want animation to indicate busy"
//   3. "this dot matrix working indicator is too subtle. also i don't want
//      duplicate indicators both in favicon and in tab title. the one in the
//      favicon is also way too subtle and tiny."
//
// So: ONE surface (the favicon), the WHOLE icon rather than a badge, and only
// on the tab that is actually working. Each of those is pinned below, because
// none of them fails loudly.
import type { PaneStatus, Workspace } from '@muxpad/shared';
import { describe, expect, it } from 'vitest';
import {
  ATTENTION_ICON,
  FAVICON_SPIN_FRAMES,
  activityOf,
  faviconFor,
  spinnerDataUrl,
  titleWithMark,
} from './use-window-attention';

const ws = (over: Partial<Workspace>): Workspace =>
  ({
    id: 'w1',
    slug: 'w1',
    name: 'W',
    position: 0,
    created_at: 0,
    updated_at: 0,
    tab_count: 1,
    ...over,
  }) as Workspace;

const here = (s: PaneStatus | null) => s;

describe('activityOf', () => {
  it('is idle with nothing running', () => {
    expect(activityOf([ws({ status: 'idle' }), ws({})], here(null))).toBe('idle');
  });

  it('is working for the chat in THIS tab', () => {
    expect(activityOf([ws({ status: 'working' })], here('working'))).toBe('working-here');
  });

  it('counts BLOCKED as working — a turn stopped on a question has not ended', () => {
    expect(activityOf([ws({ status: 'blocked' })], here('blocked'))).toBe('working-here');
  });

  // Two browser tabs, one busy chat: only the busy one is 'here'.
  it('separates "this tab is busy" from "something elsewhere is busy"', () => {
    const rollup = [ws({ id: 'w1', status: 'working' }), ws({ id: 'w2', status: 'idle' })];
    expect(activityOf(rollup, here('working'))).toBe('working-here');
    expect(activityOf(rollup, here('idle'))).toBe('working-elsewhere');
    expect(activityOf(rollup, here(null))).toBe('working-elsewhere');
  });

  it('shows ATTENTION over either kind of working', () => {
    expect(activityOf([ws({ status: 'working', attention: true })], here('working'))).toBe(
      'attention',
    );
    expect(activityOf([ws({ status: 'idle', attention: true })], here('working'))).toBe(
      'attention',
    );
  });

  it('does not light up for a ready or dead pane', () => {
    expect(activityOf([ws({ status: 'ready' }), ws({ status: 'dead' })], here('ready'))).toBe(
      'idle',
    );
  });
});

describe('faviconFor', () => {
  it('is the plain mark when idle', () => {
    expect(faviconFor('idle', 0)).toBe('/favicon.svg');
  });

  // COMPLAINT 2, pinned: a quiet state on every other tab is still a state on
  // every other tab. Work running elsewhere draws the ordinary icon.
  it('draws the ORDINARY icon for work running elsewhere', () => {
    for (const t of [0, 1, 7]) expect(faviconFor('working-elsewhere', t)).toBe('/favicon.svg');
  });

  it('is a still red disc for attention — motion means running, not waiting', () => {
    const seen = new Set([0, 1, 2, 3, 4].map((t) => faviconFor('attention', t)));
    expect([...seen]).toEqual([ATTENTION_ICON]);
    expect(ATTENTION_ICON).toContain('%23ff3b30');
  });

  it('walks twelve distinct frames for the tab that is working, and wraps', () => {
    const frames = Array.from({ length: FAVICON_SPIN_FRAMES }, (_, t) =>
      faviconFor('working-here', t),
    );
    expect(new Set(frames).size).toBe(FAVICON_SPIN_FRAMES);
    for (const f of frames) expect(f.startsWith('data:image/svg+xml,')).toBe(true);
    expect(faviconFor('working-here', FAVICON_SPIN_FRAMES)).toBe(faviconFor('working-here', 0));
    expect(faviconFor('working-here', -1)).toBe(
      faviconFor('working-here', FAVICON_SPIN_FRAMES - 1),
    );
  });

  // THE ICON IS THE LOGO. Asked for: "make the indicator be the muxpad logo
  // but the animation is like each box in the logo gets the orange color in
  // different frame. that's only 3 frames so try to come up with something
  // even better."
  it('is the muxpad mark — all three boxes, at their own geometry', () => {
    const svg = decodeURIComponent(spinnerDataUrl(0));
    expect(svg).toContain('viewBox="0 0 32 32"');
    for (const box of [
      'x="2" y="2" width="14" height="28"',
      'x="18" y="2" width="12" height="13"',
      'x="18" y="17" width="12" height="13"',
    ]) {
      expect(svg).toContain(box);
    }
  });

  // THE MUD TEST. Interpolating slate→amber per box is the obvious way to get
  // more than three frames, and in sRGB it runs through brown — every
  // intermediate frame a dirty smear. A moving fill boundary keeps every pixel
  // one of exactly two colours, at any frame count.
  it('paints in two colours only — never an interpolated brown', () => {
    const hues = new Set<string>();
    for (let t = 0; t < FAVICON_SPIN_FRAMES; t++) {
      for (const m of decodeURIComponent(spinnerDataUrl(t)).matchAll(/fill="(#[0-9a-f]{6})"/g)) {
        hues.add(m[1] as string);
      }
    }
    expect([...hues].sort()).toEqual(['#334155', '#f59e0b']);
  });

  /** Total amber area in a frame, in square units of the 32×32 box. */
  const amberArea = (t: number) => {
    const svg = decodeURIComponent(spinnerDataUrl(t));
    let total = 0;
    for (const m of svg.matchAll(/width="([\d.]+)" height="([\d.]+)" fill="#f59e0b"/g)) {
      total += Number(m[1]) * Number(m[2]);
    }
    return total;
  };

  // A LOOP WITH AN EMPTY FRAME READS AS "IT STOPPED", which is the one thing
  // this must never say while a turn is running. The amber leaving one box
  // equals the amber entering the next, so the quantity on screen holds steady.
  it('never goes dark, and never goes still', () => {
    const areas = Array.from({ length: FAVICON_SPIN_FRAMES }, (_, t) => amberArea(t));
    for (const a of areas) expect(a).toBeGreaterThan(60);
    // …and it is not a constant picture either. Not EVERY frame differs: the
    // two right-hand boxes are the same size, so while the amber crosses
    // between those two the total area holds flat by construction. The
    // distinct-frame assertion above is what proves motion; this only pins
    // that the area moves at all, which is what the two sizes buy.
    expect(new Set(areas.map((a) => a.toFixed(1))).size).toBeGreaterThanOrEqual(4);
  });

  it('hands the amber on: each box peaks once per cycle', () => {
    // The tall left box is the only one 28 units high, so its fill is the one
    // that can exceed the small boxes' whole area — a cheap way to tell which
    // box is lit without parsing coordinates.
    const peak = Math.max(...Array.from({ length: FAVICON_SPIN_FRAMES }, (_, t) => amberArea(t)));
    expect(peak).toBeGreaterThan(14 * 28 * 0.9);
  });

  it('returns the SAME string for a frame, so a swap is not a rebuild', () => {
    expect(spinnerDataUrl(3)).toBe(spinnerDataUrl(3));
  });
});

describe('titleWithMark', () => {
  // THE OTHER HALF of complaint 3: no duplicate indicator. Nothing writes a
  // mark any more; this only cleans what older builds left on a title a page
  // captured before the deploy and hands back on unmount.
  it('adds nothing by default', () => {
    expect(titleWithMark('msgvault (Personal)')).toBe('msgvault (Personal)');
  });

  it('strips every mark this module has ever written', () => {
    for (const m of ['! ', '○ ', '● ', '◐ ', '◒ ', '⠋ ', '⠏ ']) {
      expect(titleWithMark(`${m}muxpad`)).toBe('muxpad');
    }
    expect(titleWithMark('⠋ ◐ ● ○ ! muxpad')).toBe('muxpad');
  });

  it('leaves a title that merely CONTAINS a glyph alone', () => {
    expect(titleWithMark('muxpad — ⠋ live')).toBe('muxpad — ⠋ live');
  });
});
