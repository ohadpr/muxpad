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

  it('rotates a twelfth of a turn per frame', () => {
    const at = (t: number) =>
      Number(/rotate\(([-\d.]+)/.exec(decodeURIComponent(spinnerDataUrl(t)))?.[1]);
    expect(at(0)).toBe(0);
    expect(at(1)).toBeCloseTo(30, 1);
    expect(at(6)).toBeCloseTo(180, 1);
  });

  // COMPLAINT 3, pinned. The badge version drew an r=4.6 ring inside a 40-unit
  // box — about a seventh of the glyph. This one IS the icon.
  it('draws the WHOLE icon, not a badge in a corner', () => {
    const svg = decodeURIComponent(spinnerDataUrl(0));
    expect(svg).toContain('viewBox="0 0 32 32"');
    const r = Number(/r="(\d+)"/.exec(svg)?.[1]);
    const stroke = Number(/stroke-width="(\d+)"/.exec(svg)?.[1]);
    // Diameter plus stroke spans 29 of the 32 units.
    expect(r * 2 + stroke).toBeGreaterThanOrEqual(28);
    expect(stroke).toBeGreaterThanOrEqual(6);
    // …and it drops the muxpad mark's three rects: while a chat is working the
    // words beside the icon already say which app this is.
    expect(svg).not.toContain('<rect');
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
