// THE BROWSER TAB STRIP, which is the only muxpad surface that is on screen
// while you are doing something else.
//
// Asked for, then corrected: "make our favicon or title indicate 'working'",
// and then "the indicators are unclear … right now all tabs have full circles.
// we likely want animation to indicate busy."
//
// Both notes are the same bug. The first version read one cross-workspace
// rollup, so every open muxpad tab drew the same mark — true, and useless,
// because the question the tab strip is being asked is not "is anything
// running" but "WHICH of these tabs is the one running".
//
// Three things here are easy to get wrong and none of them fails loudly:
//   · precedence — a chat that is BOTH working and asking must show the ASK;
//   · here vs elsewhere — the whole point of the second pass;
//   · the title is not ours. Every page sets it and restores it on unmount,
//     AND the spinner rewrites it four times a second, so a mark that is
//     merely prepended grows without bound: `◐ ◓ ◑ ○ ! muxpad`.
import type { PaneStatus, Workspace } from '@muxpad/shared';
import { describe, expect, it } from 'vitest';
import {
  SPINNER_FRAMES,
  activityOf,
  faviconFor,
  markFor,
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

  it('spins for the chat in THIS tab', () => {
    expect(activityOf([ws({ status: 'working' })], here('working'))).toBe('working-here');
  });

  it('counts BLOCKED as working — a turn stopped on a question has not ended', () => {
    expect(activityOf([ws({ status: 'blocked' })], here('blocked'))).toBe('working-here');
  });

  // THE CORRECTION. Two browser tabs, one busy chat: only the busy one spins.
  it('separates "this tab is busy" from "something elsewhere is busy"', () => {
    const rollup = [ws({ id: 'w1', status: 'working' }), ws({ id: 'w2', status: 'idle' })];
    expect(activityOf(rollup, here('working'))).toBe('working-here');
    expect(activityOf(rollup, here('idle'))).toBe('working-elsewhere');
    expect(activityOf(rollup, here(null))).toBe('working-elsewhere');
  });

  it('reads a workspace you are not looking at — the rollup is server-side', () => {
    expect(
      activityOf(
        [ws({ id: 'w1', status: 'idle' }), ws({ id: 'w2', status: 'working' })],
        here('idle'),
      ),
    ).toBe('working-elsewhere');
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

describe('markFor', () => {
  it('gives idle no mark at all', () => {
    expect(markFor('idle', 0)).toBe('');
  });

  it('is STILL for attention and for work elsewhere — motion means "switch to me"', () => {
    const attention = new Set([0, 1, 2, 3, 4, 5].map((t) => markFor('attention', t)));
    const elsewhere = new Set([0, 1, 2, 3, 4, 5].map((t) => markFor('working-elsewhere', t)));
    expect(attention.size).toBe(1);
    expect(elsewhere.size).toBe(1);
    expect(markFor('attention', 0)).toBe('! ');
    expect(markFor('working-elsewhere', 0)).toBe('○ ');
  });

  it('cycles every frame for the tab that is working, and wraps', () => {
    const seen = [0, 1, 2, 3].map((t) => markFor('working-here', t));
    expect(seen).toEqual(SPINNER_FRAMES.map((f) => `${f} `));
    expect(markFor('working-here', 4)).toBe(markFor('working-here', 0));
    expect(markFor('working-here', 400)).toBe(markFor('working-here', 0));
  });

  it('survives a tick that went negative rather than drawing undefined', () => {
    expect(markFor('working-here', -1)).toBe(`${SPINNER_FRAMES[3]} `);
  });
});

describe('titleWithMark', () => {
  it('puts the mark in front', () => {
    expect(titleWithMark('muxpad — notes', '◐ ')).toBe('◐ muxpad — notes');
  });

  it('REPLACES a mark rather than stacking one on it', () => {
    expect(titleWithMark('◐ muxpad', '! ')).toBe('! muxpad');
    expect(titleWithMark('! muxpad', '○ ')).toBe('○ muxpad');
    expect(titleWithMark('○ muxpad', '○ ')).toBe('○ muxpad');
  });

  // The spinner rewrites the title ~4x a second. A stripper that did not know
  // its own frames would add a character every 220ms, forever.
  it('strips EVERY spinner frame, not just the one it last wrote', () => {
    for (const f of SPINNER_FRAMES) expect(titleWithMark(`${f} muxpad`, '')).toBe('muxpad');
    expect(titleWithMark('◐ ◓ ◑ ◒ ○ ! muxpad', '')).toBe('muxpad');
  });

  it('strips the retired U+25CF mark a restored title may still carry', () => {
    expect(titleWithMark('● muxpad', '◐ ')).toBe('◐ muxpad');
  });

  it('leaves a title that merely CONTAINS a glyph alone', () => {
    expect(titleWithMark('muxpad — ◐ live', '')).toBe('muxpad — ◐ live');
  });
});

describe('faviconFor', () => {
  it('is the plain mark when idle', () => {
    expect(faviconFor('idle', 0)).toBe('/favicon.svg');
  });

  it('is the filled disc for attention, and never moves', () => {
    const seen = new Set([0, 1, 2, 3, 4].map((t) => faviconFor('attention', t)));
    expect([...seen]).toEqual(['/favicon-attention.svg']);
  });

  it('is ONE complete ring for work elsewhere — present, not yours', () => {
    const seen = new Set([0, 1, 2, 3, 4].map((t) => faviconFor('working-elsewhere', t)));
    expect([...seen]).toEqual(['/favicon-working.svg']);
  });

  it('walks four frames for the tab that is working, and wraps', () => {
    expect([0, 1, 2, 3].map((t) => faviconFor('working-here', t))).toEqual([
      '/favicon-working-0.svg',
      '/favicon-working-1.svg',
      '/favicon-working-2.svg',
      '/favicon-working-3.svg',
    ]);
    expect(faviconFor('working-here', 4)).toBe(faviconFor('working-here', 0));
    expect(faviconFor('working-here', -1)).toBe('/favicon-working-3.svg');
  });

  // The icon and the title are advanced off ONE tick, so a glance at the strip
  // and a glance at the title can never disagree about which frame it is on.
  it('steps in lockstep with the title spinner', () => {
    for (const t of [0, 1, 2, 3, 7, 10]) {
      const frameIndex = SPINNER_FRAMES.indexOf(markFor('working-here', t).trim() as never);
      expect(faviconFor('working-here', t)).toBe(`/favicon-working-${frameIndex}.svg`);
    }
  });
});
