import type { PaneSpec, Tab, Workspace } from '@muxpad/shared';
import { act, useLayoutEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * FIRST-COMMIT MOUNT TESTS — NO BLANK-FRAME FLASHES.
 *
 * AppLayout (visitedWsSlugs), WorkspaceShell (visitedTabSlugs), and
 * ShellPaneBody (chatMounted) all initialized their keep-alive latches empty
 * and populated them inside passive `useEffect` (which runs AFTER paint).
 *
 * That produced a 3-step empty-screen waterfall on cold chat loads and a
 * visible 1-frame blank-screen flash on every first click of a tab or
 * workspace (the previous slot flipped `hidden={true}` in render 1 while the
 * incoming slot returned `null` until passive `useEffect` ran).
 *
 * Inspecting the DOM inside `useLayoutEffect` observes the exact tree React
 * commits before paint, before any passive `useEffect` has fired.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const navState = vi.hoisted(() => ({
  pathname: '/w/ws1/t/tab1',
  workspaces: [
    { id: 'w1', slug: 'ws1', name: 'One', position: 0, created_at: 1, updated_at: 1, tab_count: 2 },
    { id: 'w2', slug: 'ws2', name: 'Two', position: 1, created_at: 1, updated_at: 1, tab_count: 1 },
  ] as Workspace[],
  tabsByWs: {
    w1: [
      { id: 't1', slug: 'tab1', name: 'Tab 1', layout: 'p1', created_at: 1, updated_at: 1 },
      { id: 't2', slug: 'tab2', name: 'Tab 2', layout: 'p2', created_at: 1, updated_at: 1 },
    ],
    w2: [{ id: 't3', slug: 'tab3', name: 'Tab 3', layout: 'p3', created_at: 1, updated_at: 1 }],
  } as Record<string, Tab[]>,
}));

vi.mock('@tanstack/react-router', () => ({
  Outlet: () => <div data-testid="outlet" />,
  useNavigate: () => vi.fn(),
  useRouter: () => ({ history: { go: vi.fn() } }),
  useRouterState: ({
    select,
  }: { select: (s: { location: { pathname: string; state: object } }) => unknown }) =>
    select({ location: { pathname: navState.pathname, state: {} } }),
}));

vi.mock('../workspaces', () => ({
  useWorkspaces: () => ({ workspaces: navState.workspaces, refresh: vi.fn() }),
  visibleWorkspaces: (ws: Workspace[]) => ws.filter((w) => !w.hidden),
  refreshWorkspaces: vi.fn(async () => navState.workspaces),
}));

vi.mock('../tabs', () => ({
  useTabs: (wsId: string) => ({ tabs: navState.tabsByWs[wsId] ?? [] }),
  freshTabs: vi.fn(async (wsId: string) => navState.tabsByWs[wsId] ?? []),
  refreshTabs: vi.fn(async () => {}),
}));

vi.mock('../pages/TabView', () => ({
  TabView: ({
    wsSlug,
    tabSlug,
    isActive,
  }: { wsSlug: string; tabSlug: string; isActive: boolean }) => (
    <div data-testid={`tabview-${wsSlug}-${tabSlug}`} data-active={String(isActive)} />
  ),
}));

vi.mock('../lib/app-theme', () => ({ useAppTheme: () => {} }));
vi.mock('../use-window-attention', () => ({ useWindowAttention: () => {} }));
vi.mock('../use-media-query', () => ({ useMediaQuery: () => false }));
vi.mock('../settings', () => ({
  SIDENAV_MIN_WIDTH: 160,
  updateSettings: vi.fn(),
  useSettings: () => ({ theme: 'system', sidebarWidth: 280 }),
}));
vi.mock('./Brand', () => ({ Brand: () => null }));
vi.mock('./CommandPalette', () => ({ CommandPalette: () => null }));
vi.mock('./DestinationRail', () => ({ DestinationRail: () => null }));
vi.mock('./MobileNav', () => ({
  MobileChatHeader: () => null,
  MobileChatList: () => null,
  MobileChatSectionBar: () => null,
  useBackToList: () => () => {},
}));
vi.mock('./MoveUndoToast', () => ({ MoveUndoToast: () => null }));
vi.mock('./NavTree', () => ({ NavTree: () => null, RailSearchButton: () => null }));
vi.mock('./NoticeToast', () => ({ NoticeToast: () => null }));
vi.mock('./SettingsMenu', () => ({ SettingsMenu: () => null }));
vi.mock('./UpdateBanner', () => ({ UpdateBanner: () => null }));

vi.mock('./ChatPane', () => ({
  ChatPane: ({ paneId, active }: { paneId: string; active: boolean }) => (
    <div data-testid={`chatpane-${paneId}`} data-active={String(active)} />
  ),
}));
vi.mock('./XtermPane', () => ({
  XtermPane: ({ paneId }: { paneId: string }) => <div data-testid={`xterm-${paneId}`} />,
}));
vi.mock('./SlackApprovalAlert', () => ({ SlackApprovalAlert: () => null }));
vi.mock('../lib/pane-face', () => ({
  usePaneFace: (_id: string, face: string) => ({ face, url: null }),
  isSelfOriginUrl: () => false,
  setPaneFace: vi.fn(),
}));

import { AppLayout } from './AppLayout';
import { ShellPaneBody } from './ShellPaneBody';
import { WorkspaceShell } from './WorkspaceLayout';

let host: HTMLDivElement | undefined;
let root: ReturnType<typeof createRoot> | undefined;

beforeEach(() => {
  navState.pathname = '/w/ws1/t/tab1';
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
});

/** Render `ui` and capture the DOM state synchronously during `useLayoutEffect`
 *  (after commit, BEFORE passive `useEffect` runs — i.e. Frame 1 pre-paint). */
function LayoutProbe({
  capture,
  children,
}: {
  capture: () => void;
  children: React.ReactNode;
}) {
  useLayoutEffect(() => {
    capture();
  });
  return <>{children}</>;
}

describe('no blank-frame mount waterfall', () => {
  it('WorkspaceShell mounts the active TabView on commit 1 and on first switch to an unvisited tab', async () => {
    const snapshots: Array<{ tab1: boolean; tab2: boolean; visibleCount: number }> = [];
    const snap = () => {
      const slots = [...(host?.querySelectorAll<HTMLElement>('.workspace-tab-slot') ?? [])];
      snapshots.push({
        tab1: !!host?.querySelector('[data-testid="tabview-ws1-tab1"]'),
        tab2: !!host?.querySelector('[data-testid="tabview-ws1-tab2"]'),
        visibleCount: slots.filter((s) => !s.hidden).length,
      });
    };

    await act(async () => {
      root!.render(
        <LayoutProbe capture={snap}>
          <WorkspaceShell wsSlug="ws1" isActive={true} />
        </LayoutProbe>,
      );
    });
    // First commit (before passive useEffect) must already mount tab1 visibly.
    expect(snapshots[0]).toEqual({ tab1: true, tab2: false, visibleCount: 1 });

    // Switch to an unvisited tab: commit 1 must mount tab2 immediately so
    // there is never a blank frame with tab1 hidden and tab2 unmounted.
    snapshots.length = 0;
    navState.pathname = '/w/ws1/t/tab2';
    await act(async () => {
      root!.render(
        <LayoutProbe capture={snap}>
          <WorkspaceShell wsSlug="ws1" isActive={true} />
        </LayoutProbe>,
      );
    });
    expect(snapshots[0]).toEqual({ tab1: true, tab2: true, visibleCount: 1 });
  });

  it('AppLayout mounts the active WorkspaceShell on commit 1 and on first switch to an unvisited workspace', async () => {
    const snapshots: Array<{ wsCount: number; visibleWs: number }> = [];
    const snap = () => {
      const slots = [
        ...(host?.querySelectorAll<HTMLElement>('.workspace-hosts > .workspace-host-slot') ?? []),
      ];
      snapshots.push({
        wsCount: slots.length,
        visibleWs: slots.filter((s) => !s.hidden).length,
      });
    };

    await act(async () => {
      root!.render(
        <LayoutProbe capture={snap}>
          <AppLayout />
        </LayoutProbe>,
      );
    });
    expect(snapshots[0]).toEqual({ wsCount: 1, visibleWs: 1 });

    snapshots.length = 0;
    navState.pathname = '/w/ws2/t/tab3';
    await act(async () => {
      root!.render(
        <LayoutProbe capture={snap}>
          <AppLayout />
        </LayoutProbe>,
      );
    });
    expect(snapshots[0]).toEqual({ wsCount: 2, visibleWs: 1 });
  });

  it('ShellPaneBody mounts ChatPane on commit 1 when opening a chat pane or flipping terminal -> chat', async () => {
    const snapshots: boolean[] = [];
    const snap = () => {
      snapshots.push(!!host?.querySelector('[data-testid="chatpane-p1"]'));
    };

    const chatPane = {
      id: 'p1',
      tab_id: 't1',
      face: 'chat',
      startup_cmd: 'muxpad agent',
    } as PaneSpec;
    await act(async () => {
      root!.render(
        <LayoutProbe capture={snap}>
          <ShellPaneBody key={chatPane.id} pane={chatPane} paneActive={true} onExit={() => {}} />
        </LayoutProbe>,
      );
    });
    expect(snapshots[0]).toBe(true);

    // Also verify flipping from terminal -> chat mounts ChatPane on the flip commit.
    snapshots.length = 0;
    const termPane = { id: 'p2', tab_id: 't2', face: 'terminal', startup_cmd: '' } as PaneSpec;
    const snapP2 = () => {
      snapshots.push(!!host?.querySelector('[data-testid="chatpane-p2"]'));
    };
    await act(async () => {
      root!.render(
        <LayoutProbe capture={snapP2}>
          <ShellPaneBody key={termPane.id} pane={termPane} paneActive={true} onExit={() => {}} />
        </LayoutProbe>,
      );
    });
    expect(snapshots[0]).toBe(false);

    snapshots.length = 0;
    await act(async () => {
      root!.render(
        <LayoutProbe capture={snapP2}>
          <ShellPaneBody
            key={termPane.id}
            pane={{ ...termPane, face: 'chat' }}
            paneActive={true}
            onExit={() => {}}
          />
        </LayoutProbe>,
      );
    });
    expect(snapshots[0]).toBe(true);
  });
});
