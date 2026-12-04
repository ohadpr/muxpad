import type { Tab, Workspace } from '@muxpad/shared';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * UNCHANGED POLLS MUST KEEP IDENTITY AND SKIP RE-RENDERS.
 *
 * workspaces.ts (5s), tabs.ts (5s), spawn-rounds.ts (60s) and hosted.ts (3s)
 * all parsed fresh arrays/maps on every poll tick and notified every subscriber
 * unconditionally — re-rendering AppLayout, WorkspaceShell, TabView, NavTree,
 * DestinationRail, ChatPane transcripts, and HostedView even on an idle screen.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mockApi = vi.hoisted(() => ({
  workspaces: [] as Workspace[],
  tabs: [] as Tab[],
  rounds: { rounds: {} as Record<string, unknown[]>, children: [] as unknown[] },
  apps: [] as unknown[],
  publishes: [] as unknown[],
  base: null as unknown,
}));

vi.mock('../api', () => ({
  api: {
    listWorkspaces: vi.fn(async () => structuredClone(mockApi.workspaces)),
    listTabs: vi.fn(async () => structuredClone(mockApi.tabs)),
  },
  req: vi.fn(async (path: string) => {
    if (path.includes('/spawn-rounds')) return structuredClone(mockApi.rounds);
    if (path === '/api/apps') return { apps: structuredClone(mockApi.apps) };
    if (path === '/api/publish')
      return { publishes: structuredClone(mockApi.publishes), base: structuredClone(mockApi.base) };
    throw new Error(`unexpected req: ${path}`);
  }),
}));

vi.mock('../events', () => ({
  subscribe: () => () => {},
  subscribeReconnect: () => () => {},
  subscribeResync: () => () => {},
}));

vi.mock('../boot-prefetch', () => ({
  bootPending: () => false,
  bootWorkspaces: async () => null,
  bootTabs: async () => null,
}));

let host: HTMLDivElement | undefined;
let root: ReturnType<typeof createRoot> | undefined;

beforeEach(() => {
  vi.resetModules();
  mockApi.workspaces = [
    {
      id: 'w1',
      slug: 'personal',
      name: 'Personal',
      position: 0,
      created_at: 1,
      updated_at: 1,
      tab_count: 1,
    },
  ];
  mockApi.tabs = [
    {
      id: 't1',
      slug: 'main',
      name: 'Main',
      layout: 'p1',
      created_at: 1,
      updated_at: 1,
      clock: { started_at: 1000, expires_at: null, fill: 0.11, last_day: false, stopped: false },
    } as Tab,
  ];
  mockApi.rounds = {
    rounds: { kid1: [{ round: 1, started_at: 100, ended_at: 200, state: 'delivered' }] },
    children: [
      {
        id: 'w1',
        slug: 'personal',
        name: 'Personal',
        tabs: [
          {
            id: 'kid1',
            slug: 'kid1',
            name: 'Kid',
            layout: 'kp1',
            created_at: 1,
            updated_at: 1,
            clock: { fill: 0.11, state: 'fresh' },
          },
        ],
      },
    ],
  };
  mockApi.apps = [
    {
      id: 'a1',
      slug: 'notes',
      name: 'Notes',
      state: 'running',
      url: 'http://127.0.0.1:4000',
      enabled: true,
    },
  ];
  mockApi.publishes = [
    { slug: 'rep', url: 'https://x.test/rep', created: 1, files: 1, bytes: 10, versions: [] },
  ];
  mockApi.base = { url: 'https://x.test', durability: 'permanent', reachable: true, source: 'cfg' };
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  host?.remove();
  vi.useRealTimers();
});

describe('poll identity across app stores', () => {
  it('useWorkspaces keeps identity and skips re-renders when a poll returns identical workspaces', async () => {
    const ws = await import('../workspaces');
    const seen: Workspace[][] = [];
    function Probe() {
      seen.push(ws.useWorkspaces().workspaces);
      return null;
    }
    await act(async () => root!.render(<Probe />));
    const afterMount = seen.at(-1);
    const rendersAfterMount = seen.length;
    expect(afterMount).toHaveLength(1);

    await act(async () => {
      await ws.refreshWorkspaces();
      await ws.refreshWorkspaces();
    });
    expect(seen.length).toBe(rendersAfterMount);
    expect(seen.at(-1)).toBe(afterMount);

    // Real change still propagates.
    mockApi.workspaces = [{ ...mockApi.workspaces[0]!, name: 'Renamed' }];
    await act(async () => {
      await ws.refreshWorkspaces();
    });
    expect(seen.length).toBe(rendersAfterMount + 1);
    expect(seen.at(-1)?.[0]?.name).toBe('Renamed');
  });

  it('useTabs keeps identity and skips re-renders when a poll differs only by sub-rung clock.fill drift', async () => {
    const tabsMod = await import('../tabs');
    const seen: Tab[][] = [];
    function Probe() {
      seen.push(tabsMod.useTabs('w1').tabs);
      return null;
    }
    await act(async () => root!.render(<Probe />));
    const afterMount = seen.at(-1);
    const rendersAfterMount = seen.length;
    expect(afterMount).toHaveLength(1);

    // Simulate clock.fill drifting slightly within the same CHAT_DECAY_DAYS rung.
    mockApi.tabs = [
      {
        ...mockApi.tabs[0]!,
        clock: { started_at: 1000, expires_at: null, fill: 0.12, last_day: false, stopped: false },
      } as Tab,
    ];
    await act(async () => {
      await tabsMod.refreshTabs('w1');
    });
    expect(seen.length).toBe(rendersAfterMount);
    expect(seen.at(-1)).toBe(afterMount);

    // Real change (e.g. status flip) still propagates.
    mockApi.tabs = [{ ...mockApi.tabs[0]!, status: 'working' } as Tab];
    await act(async () => {
      await tabsMod.refreshTabs('w1');
    });
    expect(seen.length).toBe(rendersAfterMount + 1);
    expect(seen.at(-1)?.[0]?.status).toBe('working');
  });

  it('loadSpawnRounds keeps the same Map identity across unchanged refetches', async () => {
    const sr = await import('./spawn-rounds');
    sr.resetSpawnRoundsCache();
    const first = await sr.loadSpawnRounds('parent-1', true);
    expect(first.size).toBe(1);

    // Force refetch past TTL with only sub-rung clock.fill drift on child row.
    (mockApi.rounds.children[0] as { tabs: Array<{ clock: { fill: number } }> })
      .tabs[0]!.clock.fill = 0.12;
    const second = await sr.loadSpawnRounds('parent-1', true);
    expect(second).toBe(first);

    // Real round update produces a new Map.
    mockApi.rounds.rounds.kid1 = [
      { round: 1, started_at: 100, ended_at: 200, state: 'delivered' },
      { round: 2, started_at: 300, ended_at: null, state: 'open' },
    ];
    const third = await sr.loadSpawnRounds('parent-1', true);
    expect(third).not.toBe(first);
    expect(third.get('kid1')).toHaveLength(2);
  });

  it('useHosted keeps apps, artifacts, and base identities across unchanged 3s polls', async () => {
    vi.useFakeTimers();
    const { useHosted } = await import('./hosted');
    let renders = 0;
    let latest: ReturnType<typeof useHosted> | undefined;
    function Probe() {
      renders++;
      latest = useHosted();
      return null;
    }
    await act(async () => root!.render(<Probe />));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    const firstApps = latest!.apps;
    const firstArtifacts = latest!.artifacts;
    const firstBase = latest!.base;
    const rendersAtRest = renders;

    await act(async () => {
      await vi.advanceTimersByTimeAsync(9000);
    });
    expect(renders).toBe(rendersAtRest);
    expect(latest!.apps).toBe(firstApps);
    expect(latest!.artifacts).toBe(firstArtifacts);
    expect(latest!.base).toBe(firstBase);

    // Real state change updates immediately on next poll.
    mockApi.apps = [{ ...(mockApi.apps[0] as object), state: 'stopped' }];
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(latest!.apps).not.toBe(firstApps);
    expect(latest!.apps[0]?.state).toBe('stopped');
  });

  it('useBrowsers and useChatActions trigger 0 renders on unchanged polls even after an unrelated state update', async () => {
    vi.useFakeTimers();
    const { useState } = await import('react');
    const { useBrowsers } = await import('../components/BrowserCards');
    const { useChatActions } = await import('./chat-actions');

    const fetchImpl = (async () => ({
      ok: true,
      json: async () => ({ browsers: [], actions: [] }),
    })) as unknown as typeof fetch;
    vi.stubGlobal('fetch', fetchImpl);

    let renders = 0;
    let bumpOther!: () => void;
    function Probe() {
      renders++;
      const [, setOther] = useState(0);
      bumpOther = () => setOther((n) => n + 1);
      useBrowsers({ by: 'p', tabId: 'tab-1', fetchImpl, pollMs: 1000 });
      useChatActions('pane-1', 1500);
      return null;
    }

    await act(async () => root!.render(<Probe />));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    // Simulate an unrelated ChatPane state update (e.g., keystroke or message)
    // so React 18's alternate fiber diverges from current.
    await act(async () => bumpOther());
    const afterUpdate = renders;

    await act(async () => {
      await vi.advanceTimersByTimeAsync(4000);
    });
    expect(renders).toBe(afterUpdate);
  });
});
