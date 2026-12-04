// THE BROWSER TAB STRIP, which is the only muxpad surface that is on screen
// while you are doing something else.
//
// Asked for directly: "make our favicon or title indicate 'working' — it would
// be helpful when looking at tab headers in the browser."
//
// Two things are easy to get wrong here and neither fails loudly:
//   · precedence — a chat that is BOTH working and asking for you must show
//     the ASK, because that is the one worth interrupting for;
//   · the title is not ours — every page sets it and restores it on unmount,
//     so a mark that is merely prepended accumulates: `● ● ! muxpad`.
import type { Workspace } from '@muxpad/shared';
import { describe, expect, it } from 'vitest';
import { activityOf, titleWithMark } from './use-window-attention';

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

describe('activityOf', () => {
  it('is idle with nothing running', () => {
    expect(activityOf([ws({ status: 'idle' }), ws({})])).toBe('idle');
  });

  it('is working when any workspace has a working pane', () => {
    expect(activityOf([ws({ status: 'idle' }), ws({ status: 'working' })])).toBe('working');
  });

  it('counts BLOCKED as working — a turn stopped on a question has not ended', () => {
    expect(activityOf([ws({ status: 'blocked' })])).toBe('working');
  });

  it('shows ATTENTION over working, because that is the one that wants you', () => {
    expect(activityOf([ws({ status: 'working', attention: true })])).toBe('attention');
    expect(activityOf([ws({ status: 'working' }), ws({ attention: true })])).toBe('attention');
  });

  it('reads a workspace you are not looking at — the rollup is server-side', () => {
    // The browser tab is parked on w1; the work is in w2, collapsed.
    expect(
      activityOf([ws({ id: 'w1', status: 'idle' }), ws({ id: 'w2', status: 'working' })]),
    ).toBe('working');
  });

  it('does not light up for a ready or dead pane', () => {
    expect(activityOf([ws({ status: 'ready' }), ws({ status: 'dead' })])).toBe('idle');
  });
});

describe('titleWithMark', () => {
  it('puts the mark in front', () => {
    expect(titleWithMark('muxpad — notes', '● ')).toBe('● muxpad — notes');
  });

  it('REPLACES a mark rather than stacking one on it', () => {
    // Every page owns document.title and restores the previous one on unmount,
    // so the input here is routinely a title that already carries a mark.
    expect(titleWithMark('● muxpad', '! ')).toBe('! muxpad');
    expect(titleWithMark('! muxpad', '● ')).toBe('● muxpad');
    expect(titleWithMark('● muxpad', '● ')).toBe('● muxpad');
  });

  it('strips a pile of them, because a restored title can carry yesterday’s', () => {
    expect(titleWithMark('● ! ● muxpad', '')).toBe('muxpad');
  });

  it('clears the mark entirely when idle', () => {
    expect(titleWithMark('● muxpad', '')).toBe('muxpad');
    expect(titleWithMark('muxpad', '')).toBe('muxpad');
  });

  it('leaves a title that merely CONTAINS the glyph alone', () => {
    expect(titleWithMark('muxpad — ● live', '')).toBe('muxpad — ● live');
  });
});
