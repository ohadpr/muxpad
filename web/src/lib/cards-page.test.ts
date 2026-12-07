import type { CardWithChat } from '@muxpad/shared';
import { describe, expect, it } from 'vitest';
import {
  baseOrder,
  displayGroups,
  placeNextTo,
  shouldDismiss,
  stepWithinGroup,
} from './cards-page';

const NOW = 1_800_000_000_000;
const c = (id: string, over: Partial<CardWithChat> & { retired?: boolean } = {}) =>
  ({
    id,
    tab_id: 't',
    name: id,
    content: '',
    format: 'text',
    every_ms: null,
    created_at: 0,
    updated_at: NOW,
    ...over,
    chat: {
      tabId: 't',
      name: '',
      icon: null,
      slug: 't',
      workspaceSlug: 'w',
      workspaceName: '',
      retired: over.retired ?? false,
    },
  }) as CardWithChat;
const ids = (xs: { id: string }[]) => xs.map((x) => x.id);
const staleOver = { every_ms: 60_000, updated_at: NOW - 20 * 60_000 };

describe('the base order', () => {
  it("is the server's when nothing is pending", () => {
    expect(ids(baseOrder([c('a'), c('b')], null, new Set()))).toEqual(['a', 'b']);
  });

  it('applies a pending arrangement, and keeps a card it does not know on top', () => {
    // A card that arrived after the move has no opinion to apply; the server
    // puts never-placed cards first, and the optimistic order must agree or
    // the next poll moves it.
    const got = baseOrder([c('new'), c('a'), c('b')], ['b', 'a'], new Set());
    expect(ids(got)).toEqual(['new', 'b', 'a']);
  });

  it('drops a card removed on screen, and every archived one', () => {
    const got = baseOrder([c('a'), c('b'), c('old', { retired: true })], null, new Set(['a']));
    expect(ids(got)).toEqual(['b']);
  });
});

describe('a move', () => {
  it('is expressed in the BASE order, so overdue-first is never baked in', () => {
    // On screen: x (overdue), then a, b. Moving b up one puts it before a —
    // in the base, x stays where the owner left it, NOT at the top.
    const base = [c('a'), c('x', staleOver), c('b')];
    const { stale, fresh } = displayGroups(base, NOW);
    expect(ids(stale)).toEqual(['x']);
    const next = stepWithinGroup(ids(base), ids(fresh), 'b', -1);
    expect(next).toEqual(['b', 'a', 'x']);
  });

  it('stops at the edge of its group rather than offering a move that snaps back', () => {
    const base = [c('x', staleOver), c('a')];
    const { stale, fresh } = displayGroups(base, NOW);
    expect(stepWithinGroup(ids(base), ids(fresh), 'a', -1)).toBeNull();
    expect(stepWithinGroup(ids(base), ids(stale), 'x', 1)).toBeNull();
  });

  it('places next to a target either side', () => {
    expect(placeNextTo(['a', 'b', 'c'], 'c', 'a', 'before')).toEqual(['c', 'a', 'b']);
    expect(placeNextTo(['a', 'b', 'c'], 'a', 'c', 'after')).toEqual(['b', 'c', 'a']);
    expect(placeNextTo(['a', 'b'], 'a', 'zz', 'after')).toEqual(['a', 'b']);
  });
});

describe('a swipe', () => {
  it('removes past a third of the width, and not before', () => {
    expect(shouldDismiss(-140, 390, 0)).toBe(true);
    expect(shouldDismiss(-100, 390, 0)).toBe(false);
  });

  it('removes on a flick that travelled, never on a twitch', () => {
    expect(shouldDismiss(-60, 390, -1)).toBe(true);
    expect(shouldDismiss(-20, 390, -2)).toBe(false);
  });

  it('never removes on a rightward drag', () => {
    expect(shouldDismiss(300, 390, 2)).toBe(false);
  });
});
