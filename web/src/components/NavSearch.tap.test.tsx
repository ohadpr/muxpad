import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TabMatch } from '../lib/nav-search';
import { TabResult } from './NavSearch';

/**
 * A TAP THAT NEVER BECOMES A CLICK MUST STILL PICK THE ROW.
 *
 * Reported twice. First as "Search results don't even respond, can't click
 * them", and again after the fix as "search results don't seem to be
 * clickable — at least the ones on the top don't take me to the chat".
 *
 * The first fix refused the default on `mousedown` over the results, to stop
 * the press moving focus off the combobox. The reasoning was right and the
 * EVENT was wrong: on iOS the mouse events are synthesised AFTER `touchend`,
 * so by the time `mousedown` arrives Safari has already decided to spend the
 * tap dismissing the keyboard — and when it does, no `click` is delivered to
 * the row at all. A row whose only activation is `onClick` therefore does
 * nothing, every time, on the one surface where the keyboard is always up
 * because you just typed the query.
 *
 * Measured in a headless browser on the real build: the handler fires, the
 * hit-test is clean, `openResult` navigates and the chat appears. All of it
 * healthy — which is the proof that what breaks is the delivery of the click,
 * not anything downstream of it.
 *
 * So activation no longer depends on winning that race: a non-mouse pointer
 * picks on `pointerup`, which is delivered whether or not the click survives.
 */
describe('picking a search result by touch', () => {
  let host: HTMLElement;
  let root: ReturnType<typeof createRoot>;

  const match = {
    tab: {
      tabId: 't1',
      tabSlug: 'tab',
      name: 'Investing',
      workspaceId: 'w1',
      workspaceSlug: 'ws',
      workspaceName: 'Personal',
      status: 'idle',
      icon: null,
      headline: null,
    },
    nameRange: null,
    headlineRange: null,
  } as unknown as TabMatch;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  const render = (onPick: () => void) =>
    act(() => {
      root.render(
        <TabResult match={match} id="r0" selected={false} onHover={() => {}} onPick={onPick} />,
      );
    });

  const row = () => host.querySelector('.navsearch-row') as HTMLElement;

  const touch = (el: HTMLElement, type: string) =>
    act(() => {
      el.dispatchEvent(
        new PointerEvent(type, { bubbles: true, cancelable: true, pointerType: 'touch' }),
      );
    });

  it('picks on a touch pointerup, with NO click ever delivered', () => {
    const onPick = vi.fn();
    render(onPick);
    touch(row(), 'pointerdown');
    touch(row(), 'pointerup');
    // iOS spent the tap dismissing the keyboard: no click follows.
    expect(onPick).toHaveBeenCalledTimes(1);
  });

  it('does not pick TWICE when the click does survive', () => {
    const onPick = vi.fn();
    render(onPick);
    touch(row(), 'pointerdown');
    touch(row(), 'pointerup');
    act(() => {
      row().dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });
    expect(onPick).toHaveBeenCalledTimes(1);
  });

  it('still picks a MOUSE click, which never had this problem', () => {
    const onPick = vi.fn();
    render(onPick);
    act(() => {
      row().dispatchEvent(
        new PointerEvent('pointerup', { bubbles: true, cancelable: true, pointerType: 'mouse' }),
      );
      row().dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });
    expect(onPick).toHaveBeenCalledTimes(1);
  });
});
