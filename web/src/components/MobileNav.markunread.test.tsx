import { type ReactNode, act } from 'react';
import { type Root, createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * ── MARK UNREAD, FROM INSIDE THE CHAT ───────────────────────────────────
 *
 * "I'm on the unread list, I click into a chat, I click back, and then I
 * don't have an easy way to mark as unread." The mark lived in three places
 * and every one of them was on a ROW, so the moment you actually want it was
 * the one moment it was out of reach.
 *
 * WHAT THIS PINS IS THE ORDER, which is the whole correctness of it. The
 * chat you are looking at is marked seen continuously while you look at it
 * (TabView acks on a 300ms debounce, re-armed by every pane event — see
 * lib/tab-unread), so a mark applied while still in the chat is undone by the
 * next thing the agent does. Leaving FIRST tears that effect down and cancels
 * its pending debounce; marking first races it.
 */
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to }: { children: ReactNode; to: string }) => <a href={to}>{children}</a>,
  useRouterState: ({ select }: { select: (s: unknown) => unknown }) =>
    select({ location: { pathname: '/w/a/t/b' } }),
  useNavigate: () => () => {},
  useRouter: () => ({ history: { go: () => {} } }),
}));

/** Every call either side of the boundary, in the order it happened. */
const calls: string[] = [];
vi.mock('../lib/tab-row-actions', () => ({
  tabRowActions: () => ({
    setUnread: (_t: unknown, want: boolean) => calls.push(`setUnread:${want}`),
    archive: async () => {},
    remove: async () => {},
    setIcon: async () => {},
    setPinned: async () => {},
  }),
}));
vi.mock('../tabs', () => ({
  useTabs: () => ({
    tabs: [{ id: 't1', slug: 'b', name: 'Watchlist', panes: [], status: 'idle' }],
  }),
}));
vi.mock('../lib/use-unread', () => ({ useUnreadCorpus: () => [] }));

const { MobileChatHeader } = await import('./MobileNav');

describe('the chat header’s Unread button', () => {
  let host: HTMLDivElement;
  let root: Root;
  const button = () =>
    [...host.querySelectorAll('button')].find((b) =>
      b.getAttribute('aria-label')?.startsWith('Mark '),
    ) as HTMLButtonElement | undefined;

  beforeEach(() => {
    calls.length = 0;
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    act(() => {
      root.render(
        <MobileChatHeader
          workspace={{ id: 'w1', slug: 'a', name: 'Work' } as never}
          tabSlug="b"
          title=""
          onBack={() => calls.push('leave')}
        />,
      );
    });
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it('is there, and names the chat and the outcome', () => {
    const b = button();
    expect(b).toBeTruthy();
    expect(b?.getAttribute('aria-label')).toBe('Mark Watchlist unread and go back');
    // Words, not a glyph — and ONE word: it shares the title's row, so it
    // must not out-measure the chat's own name. The aria-label carries the
    // verb ("Mark … unread and go back"); the face does not have room for it.
    expect(b?.textContent?.trim()).toBe('Unread');
  });

  it('LEAVES FIRST, then marks — the other order races the seen-ack', () => {
    act(() => button()?.click());
    expect(calls).toEqual(['leave', 'setUnread:true']);
  });

  it('is absent when there is no chat — Artifacts and Apps get no mark', () => {
    act(() => {
      root.render(
        <MobileChatHeader workspace={null} tabSlug={null} title="Apps" onBack={() => {}} />,
      );
    });
    expect(button()).toBeUndefined();
  });
});
