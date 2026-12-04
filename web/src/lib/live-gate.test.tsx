import { act } from 'react';
import { type Root, createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const handlers = new Set<(e: unknown) => void>();
const resyncs = new Set<() => void>();
vi.mock('../events', () => ({
  subscribe: (h: (e: unknown) => void) => {
    handlers.add(h);
    return () => handlers.delete(h);
  },
  subscribeResync: (h: () => void) => {
    resyncs.add(h);
    return () => resyncs.delete(h);
  },
}));

import { ChatCards } from '../components/ChatCards';
import { useChatLive } from './live-gate';

/**
 * KEPT-ALIVE HIDDEN CHATS STAY QUIET ON EVENTS, RESYNCS, AND TIMERS.
 *
 * `useBrowsers`, `useChatActions`, and `SlackApprovalAlert` already have their
 * own visibility/active gates (commit 9dec6ffd). This pins the remaining
 * per-chat surface (`ChatCards` via `useChatLive`): nothing fires while
 * inactive or while the document is hidden, and becoming live fetches once
 * immediately.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let visibility: DocumentVisibilityState = 'visible';
Object.defineProperty(document, 'visibilityState', {
  configurable: true,
  get: () => visibility,
});
async function setVisibility(v: DocumentVisibilityState) {
  visibility = v;
  await act(async () => {
    document.dispatchEvent(new Event('visibilitychange'));
  });
}

let urls: string[] = [];
beforeEach(() => {
  urls = [];
  visibility = 'visible';
  handlers.clear();
  resyncs.clear();
  vi.useFakeTimers();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      urls.push(url);
      return {
        ok: true,
        json: async () => ({
          cards: [
            {
              id: 'c1',
              tab_id: 't1',
              name: 'build',
              content: 'ok',
              format: 'text',
              every_ms: null,
              created_at: 1000,
              updated_at: Date.now(),
            },
          ],
        }),
      } as unknown as Response;
    }),
  );
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

const roots: Root[] = [];
afterEach(async () => {
  for (const r of roots.splice(0)) await act(async () => r.unmount());
  document.body.innerHTML = '';
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function mount(node: React.ReactNode) {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => root.render(node));
  return (n: React.ReactNode) => act(async () => root.render(n));
}

function LiveCards({ active }: { active: boolean }) {
  const live = useChatLive(active);
  return <ChatCards tabId="t1" live={live} />;
}

describe('useChatLive + ChatCards gating', () => {
  it('a hidden chat sends no card fetch on mount, event, or resync', async () => {
    await mount(<LiveCards active={false} />);
    await act(async () => {
      for (const h of handlers) h({ type: 'cards.updated', tab_id: 't1' });
      for (const h of resyncs) h();
    });
    expect(urls).toEqual([]);
  });

  it('becoming active fetches once immediately, and going inactive quiets events and resyncs', async () => {
    const rerender = await mount(<LiveCards active={false} />);
    await rerender(<LiveCards active={true} />);
    expect(urls).toEqual(['/api/tabs/t1/cards']);

    // While live, cards.updated and resync still trigger refetches.
    await act(async () => {
      for (const h of handlers) h({ type: 'cards.updated', tab_id: 't1' });
    });
    expect(urls).toHaveLength(2);

    // Going inactive stops reactions and the 30s age timer.
    await rerender(<LiveCards active={false} />);
    await act(async () => {
      for (const h of handlers) h({ type: 'cards.updated', tab_id: 't1' });
      for (const h of resyncs) h();
      vi.advanceTimersByTime(60_000);
    });
    expect(urls).toHaveLength(2);
  });

  it('an active chat in a hidden document is quiet and catches up once on wake', async () => {
    await mount(<LiveCards active={true} />);
    expect(urls).toHaveLength(1);
    await setVisibility('hidden');
    await act(async () => {
      for (const h of handlers) h({ type: 'cards.updated', tab_id: 't1' });
      for (const h of resyncs) h();
    });
    expect(urls).toHaveLength(1);
    await setVisibility('visible');
    expect(urls).toHaveLength(2);
  });
});
