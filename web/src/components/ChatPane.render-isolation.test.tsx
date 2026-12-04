import type { ChatEvent } from '@muxpad/shared';
import { Profiler, act, useLayoutEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WorkspaceTabs } from '../lib/nav-search';

/**
 * RENDER ISOLATION & LAYOUT SHIFT TESTS FOR ChatPane / ActionGroup / ChatCards.
 *
 * Covers five independent render/layout defects found by review:
 *   1. Every ActionGroup subscribed directly to ChatLiveContext and was
 *      unmemoized, so every live working-label/hint update re-rendered every
 *      historical collapsed fold in the transcript.
 *   2. ChatPane's `body` memo depended on empty-state and turn-lifecycle flags
 *      (`sending`, `optimisticUser`, `queue`, etc.), rebuilding a populated
 *      transcript on every turn-start / turn-done / queue frame.
 *   3. `forceStaleCheck` ran a no-dep 3s timer whenever `rosterAgents.length > 0`,
 *      ticking forever on hidden kept-alive panes and on child-chat-only rosters
 *      whose `busy` bit is not time-dependent.
 *   4. When `agentWorking && tailFolded && !streamingText`, ChatPane still
 *      rendered an empty `.chat-turn` div inside `.chat-list` (`gap: 22px`),
 *      producing a phantom 22px layout shift when the turn ended.
 *   5. Composer auto-grow ran in passive `useEffect` (after paint) instead of
 *      `useLayoutEffect`, painting 1 frame at the stale clipped height.
 *   6. ChatCards was unmemoized and received inline closures, re-rendering on
 *      every composer keystroke.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const corpusFeed = vi.hoisted(() => ({
  current: [] as WorkspaceTabs[],
  listener: null as ((groups: WorkspaceTabs[]) => void) | null,
}));
const cardOpenReads = vi.hoisted(() => vi.fn());
const actionCardRenders = vi.hoisted(() => vi.fn());
const paneRenderCount = vi.hoisted(() => vi.fn());
const stableNavigate = vi.hoisted(() => () => {});

vi.mock('../lib/all-tabs', async (original) => ({
  ...(await original<object>()),
  cachedAllTabs: () => corpusFeed.current,
  loadAllTabs: async () => corpusFeed.current,
  subscribeAllTabs: (fn: (groups: WorkspaceTabs[]) => void) => {
    corpusFeed.listener = fn;
    return () => {
      corpusFeed.listener = null;
    };
  },
}));
vi.mock('../lib/spawn-rounds', () => ({
  NO_ROUNDS: new Map(),
  loadSpawnRounds: vi.fn(async () => new Map()),
}));
vi.mock('../lib/chat-actions', async (original) => {
  const real = await original<typeof import('../lib/chat-actions')>();
  return {
    ...real,
    useChatActions: (...args: Parameters<typeof real.useChatActions>) => {
      paneRenderCount();
      return real.useChatActions(...args);
    },
  };
});
vi.mock('./ActionCard', async (original) => {
  const real = await original<typeof import('./ActionCard')>();
  return {
    ...real,
    ActionCard: (props: Parameters<typeof real.ActionCard>[0]) => {
      actionCardRenders();
      return real.ActionCard(props);
    },
  };
});
vi.mock('../lib/card-open', async (original) => {
  const real = await original<typeof import('../lib/card-open')>();
  return {
    ...real,
    useCardOpen: () => {
      cardOpenReads();
      return real.useCardOpen();
    },
  };
});
vi.mock('@tanstack/react-router', async (original) => ({
  ...(await original<object>()),
  useNavigate: () => stableNavigate,
}));
vi.mock('./SlackApprovalAlert', () => ({ SlackApprovalAlert: () => null }));

import { ChatPane } from './ChatPane';
import { ActionGroup, ChatLiveContext } from './ChatTranscript';

class Socket {
  static instances: Socket[] = [];
  static OPEN = 1;
  static CONNECTING = 0;
  static CLOSING = 2;
  readyState = 1;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  constructor(public url: string) {
    Socket.instances.push(this);
  }
  close() {
    this.readyState = 3;
  }
  send() {}
}

let host: HTMLDivElement | undefined;
let root: ReturnType<typeof createRoot> | undefined;

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
  Socket.instances.length = 0;
  corpusFeed.current = [];
  corpusFeed.listener = null;
  cardOpenReads.mockClear();
  actionCardRenders.mockClear();
  paneRenderCount.mockClear();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function stubBrowserGlobals(actions: unknown[] = []) {
  vi.stubGlobal('WebSocket', Socket);
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  for (const name of ['ResizeObserver', 'IntersectionObserver']) {
    vi.stubGlobal(
      name,
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
  }
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (String(url).includes('/actions')) return { ok: true, json: async () => ({ actions }) };
      if (String(url).includes('/cards')) return { ok: true, json: async () => ({ cards: [] }) };
      if (String(url).includes('/browsers'))
        return { ok: true, json: async () => ({ browsers: [] }) };
      return { ok: true, json: async () => ({}) };
    }),
  );
}

const toolUse = (id: string, name = 'Bash'): ChatEvent => ({
  kind: 'tool_use',
  id,
  ts: 100,
  toolUseId: `tu-${id}`,
  name,
  input: { command: 'ls' },
});
const toolResult = (id: string, useId: string): ChatEvent => ({
  kind: 'tool_result',
  id,
  ts: 101,
  toolUseId: `tu-${useId}`,
  text: 'ok',
  ok: true,
});

describe('ActionGroup render isolation', () => {
  it('historical (tail=false) ActionGroup does not re-render when ChatLiveContext updates', async () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);

    const oldRun = [toolUse('a1'), toolUse('a2')];
    const tailRun = [toolUse('b1'), toolUse('b2')];
    let oldRenders = 0;
    let tailRenders = 0;
    const noop = () => {};
    const renderEv = () => null;

    // Keep the subtree element stable across Provider updates (matching how
    // ChatPane passes memoized `body` under `<ChatLiveContext.Provider>`).
    // Only components subscribed to ChatLiveContext should re-render inside.
    const stableTree = (
      <>
        <Profiler
          id="old"
          onRender={() => {
            oldRenders++;
          }}
        >
          <ActionGroup
            events={oldRun}
            expanded={false}
            tail={false}
            anchorId="a1"
            onToggle={noop}
            renderEvent={renderEv}
          />
        </Profiler>
        <Profiler
          id="tail"
          onRender={() => {
            tailRenders++;
          }}
        >
          <ActionGroup
            events={tailRun}
            expanded={false}
            tail={true}
            anchorId="b1"
            onToggle={noop}
            renderEvent={renderEv}
          />
        </Profiler>
      </>
    );

    const renderWith = async (live: React.ReactNode) => {
      await act(async () => {
        root!.render(
          <ChatLiveContext.Provider value={live}>{stableTree}</ChatLiveContext.Provider>,
        );
      });
    };

    await renderWith(<span>step 1</span>);
    expect(oldRenders).toBe(1);
    expect(tailRenders).toBe(1);

    for (let i = 2; i <= 6; i++) {
      await renderWith(<span>step {i}</span>);
    }
    expect(oldRenders).toBe(1);
    expect(tailRenders).toBe(6);
    expect(host.querySelector('.chat-action-group-live')?.textContent).toBe('step 6');
  });

  it('memoizes ActionGroup when transcript rebuilds pass a fresh events slice with identical elements', async () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);

    const oldRun = [toolUse('a1'), toolUse('a2')];
    const renderEv = vi.fn((e: ChatEvent) => <div key={e.id}>{e.id}</div>);

    const renderPass = async () => {
      await act(async () => {
        root!.render(
          <ActionGroup
            events={[...oldRun]}
            expanded={true}
            tail={false}
            anchorId="a1"
            onToggle={() => {}}
            renderEvent={renderEv}
          />,
        );
      });
    };

    await renderPass();
    expect(renderEv).toHaveBeenCalledTimes(2);
    renderEv.mockClear();

    await renderPass();
    await renderPass();
    expect(renderEv).not.toHaveBeenCalled();
  });
});

describe('ChatPane render and layout guarantees', () => {
  async function mountChat(
    opts: {
      active?: boolean;
      actions?: unknown[];
      corpus?: WorkspaceTabs[];
    } = {},
  ) {
    vi.useFakeTimers();
    corpusFeed.current = opts.corpus ?? [];
    stubBrowserGlobals(opts.actions ?? []);
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(
        <ChatPane paneId="pane-1" tabId="tab-1" active={opts.active ?? true} agentNative />,
      );
    });
    const sock = Socket.instances.at(-1)!;
    await act(async () => {
      sock.onopen?.();
      sock.onmessage?.({
        data: JSON.stringify({
          t: 'session',
          session: { current_sid: 'sid-1', writer: 'sdk', view_mode: 'chat', assistant: 'claude' },
          mode: 'agent',
          hasMessages: true,
        }),
      });
    });
    return sock;
  }

  it('does not rebuild a populated transcript on turn-start, turn-done, or queue frames', async () => {
    const sock = await mountChat({
      actions: [{ id: 'act-1', kind: 'slack.post', title: 'Sent', state: 'sent', ts: 150 }],
    });
    await act(async () => {
      sock.onmessage?.({
        data: JSON.stringify({
          t: 'events',
          phase: 'history',
          events: [
            { kind: 'user', id: 'u1', ts: 100, text: 'hi' },
            { kind: 'assistant', id: 'a1', ts: 200, text: 'hello' },
          ],
        }),
      });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(actionCardRenders.mock.calls.length).toBeGreaterThan(0);
    actionCardRenders.mockClear();

    // turn-start, queue update, and turn-done should NOT rebuild transcriptBody.
    await act(async () => {
      sock.onmessage?.({ data: JSON.stringify({ t: 'turn-start', text: 'next' }) });
    });
    await act(async () => {
      sock.onmessage?.({
        data: JSON.stringify({ t: 'queue', items: [{ id: 'q1', text: 'queued' }] }),
      });
    });
    await act(async () => {
      sock.onmessage?.({ data: JSON.stringify({ t: 'turn-done', ok: true }) });
    });
    expect(actionCardRenders).not.toHaveBeenCalled();
  });

  it('does not render an empty .chat-turn phantom flex item when agentWorking and tailFolded', async () => {
    const sock = await mountChat();
    await act(async () => {
      sock.onmessage?.({
        data: JSON.stringify({
          t: 'events',
          phase: 'history',
          events: [
            { kind: 'user', id: 'u1', ts: 100, text: 'run checks' },
            toolUse('tu1', 'Bash'),
            toolResult('tr1', 'tu1'),
            toolUse('tu2', 'Bash'),
          ],
        }),
      });
      sock.onmessage?.({ data: JSON.stringify({ t: 'turn-start' }) });
    });

    // The trailing ActionGroup carries the live indicator; there must be NO
    // second empty `.chat-turn` below it (which added a phantom 22px flex gap).
    const turns = [...host!.querySelectorAll('.chat-list > .chat-turn')];
    const emptyTurns = turns.filter(
      (el) => el.textContent?.trim() === '' && !el.querySelector('img,video,svg'),
    );
    expect(emptyTurns).toHaveLength(0);
    expect(host!.querySelector('.chat-action-group-live')).not.toBeNull();
  });

  it('does not run the 3s forceStaleCheck timer on hidden panes or child-chat-only rosters', async () => {
    // Case A: active pane with a running child chat (NOT a harness subagent).
    const sock = await mountChat({
      active: true,
      corpus: [
        {
          id: 'ws1',
          slug: 'ws1',
          name: 'WS',
          tabs: [
            {
              id: 'tab-1',
              slug: 'parent',
              name: 'Parent',
              layout: 'pane-1',
              created_at: 1,
              updated_at: 1,
            },
            {
              id: 'kid-1',
              slug: 'kid',
              name: 'Kid',
              layout: 'kid-pane',
              created_at: 2,
              updated_at: 2,
              spawned_by: 'tab-1',
              status: 'working',
            },
          ],
        },
      ],
    });
    await act(async () => {
      sock.onmessage?.({
        data: JSON.stringify({
          t: 'events',
          phase: 'history',
          events: [{ kind: 'user', id: 'u1', ts: 100, text: 'hi' }],
        }),
      });
      await vi.advanceTimersByTimeAsync(100);
    });
    paneRenderCount.mockClear();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(12_000);
    });
    expect(paneRenderCount).not.toHaveBeenCalled();

    // Case B: hidden pane (`active=false`) with a busy harness subagent must
    // also NOT tick every 3s while hidden.
    await act(async () => {
      root!.render(<ChatPane paneId="pane-1" tabId="tab-1" active={false} agentNative />);
      sock.onmessage?.({
        data: JSON.stringify({
          t: 'subagent',
          progress: { toolUseId: 'sa-1', label: 'worker', steps: 1, seenAt: Date.now() },
        }),
      });
    });
    paneRenderCount.mockClear();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(12_000);
    });
    expect(paneRenderCount).not.toHaveBeenCalled();
  });

  it('auto-grows the composer synchronously before paint (useLayoutEffect, not passive useEffect)', async () => {
    localStorage.setItem('muxpad.chatDraft.pane-1', 'line 1\nline 2\nline 3');
    stubBrowserGlobals();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);

    // Observe the composer's inline height inside a sibling useLayoutEffect
    // (runs after ChatPane's own useLayoutEffect, BEFORE any passive useEffect).
    const heightsAtLayout: string[] = [];
    function LayoutObserver() {
      useLayoutEffect(() => {
        const el = host?.querySelector<HTMLElement>('.chat-input');
        if (el) {
          // jsdom scrollHeight defaults to 0, so checking that `style.height`
          // was ALREADY assigned (`"0px"`, not `""`) proves auto-grow ran
          // inside useLayoutEffect rather than after paint in useEffect.
          heightsAtLayout.push(el.style.height);
        }
      });
      return null;
    }

    await act(async () => {
      root!.render(
        <>
          <ChatPane paneId="pane-1" tabId="tab-1" active={true} agentNative />
          <LayoutObserver />
        </>,
      );
    });
    // First commit (before passive useEffect) must have already written height.
    expect(heightsAtLayout.length).toBeGreaterThan(0);
    expect(heightsAtLayout[0]).not.toBe('');
  });

  it('does not re-render ChatCards on every composer keystroke', async () => {
    const sock = await mountChat();
    await act(async () => {
      sock.onmessage?.({
        data: JSON.stringify({
          t: 'events',
          phase: 'history',
          events: [{ kind: 'user', id: 'u1', ts: 100, text: 'hi' }],
        }),
      });
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(cardOpenReads.mock.calls.length).toBeGreaterThan(0);
    cardOpenReads.mockClear();

    const inputEl = host!.querySelector<HTMLElement>('.chat-input');
    expect(inputEl).not.toBeNull();
    for (const ch of ['h', 'he', 'hel', 'hell', 'hello']) {
      await act(async () => {
        inputEl!.textContent = ch;
        inputEl!.dispatchEvent(new Event('input', { bubbles: true }));
      });
    }
    expect(cardOpenReads).not.toHaveBeenCalled();
  });
});
