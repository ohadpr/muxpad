import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { useChatActions } from '../lib/chat-actions';
import { useBrowsers } from './BrowserCards';

/**
 * A POLL THAT SAYS NOTHING NEW MUST NOT LOOK LIKE NEWS.
 *
 * `moments` (useBrowsers, every 4 s) and the action list (useChatActions,
 * every 8 s) are dependencies of ChatPane's transcript memo — the one that
 * rebuilds every row of the conversation, re-renders every action group, and
 * re-runs the card interleaves. BrowserCards memoizes `moments` precisely so
 * "a fresh identity every render" cannot rebuild the log, but both polls
 * stored the parsed body unconditionally — a new array every tick, equal or
 * not — so every chat on screen (and every kept-alive hidden one) rebuilt its
 * whole transcript every 4 s with nothing changed. Even with no browsers at
 * all: `[]` is a new `[]`.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLElement | undefined;
let root: ReturnType<typeof createRoot> | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  host?.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function mount(node: React.ReactNode) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => root!.render(node));
}
const tick = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

it('useBrowsers keeps `moments` identity across polls that return the same list', async () => {
  vi.useFakeTimers();
  let payload: unknown[] = [
    {
      profile: 'shopping',
      viewerUrl: 'https://h/browser/shopping/',
      state: 'running',
      wheel: null,
      events: [{ kind: 'opened', at: 100, tabId: 'tab-1' }],
    },
  ];
  const fetchImpl = (async () => ({
    ok: true,
    json: async () => ({ browsers: structuredClone(payload) }),
  })) as unknown as typeof fetch;
  const seen: unknown[] = [];
  function Probe() {
    seen.push(useBrowsers({ by: 'p', tabId: 'tab-1', fetchImpl, pollMs: 1000 }).moments);
    return null;
  }
  await mount(<Probe />);
  await tick(0);
  const first = seen.at(-1);
  expect((first as unknown[]).length).toBe(1);
  await tick(3000);
  expect(seen.at(-1)).toBe(first);

  // A real change still lands.
  payload = [];
  await tick(1000);
  expect(seen.at(-1)).not.toBe(first);
  expect(seen.at(-1)).toEqual([]);
});

it('useChatActions keeps its array identity across polls that return the same acts', async () => {
  vi.useFakeTimers();
  let acts: unknown[] = [{ id: 'a1', kind: 'slack', state: 'pending', ts: 1 }];
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({ ok: true, json: async () => ({ actions: structuredClone(acts) }) })),
  );
  const seen: unknown[] = [];
  function Probe() {
    seen.push(useChatActions('pane-1', 1000));
    return null;
  }
  await mount(<Probe />);
  await tick(0);
  const first = seen.at(-1);
  expect((first as unknown[]).length).toBe(1);
  await tick(3000);
  expect(seen.at(-1)).toBe(first);

  acts = [{ id: 'a1', kind: 'slack', state: 'sent', ts: 1 }];
  await tick(1000);
  expect(seen.at(-1)).not.toBe(first);
  expect((seen.at(-1) as Array<{ state: string }>)[0]?.state).toBe('sent');
});
