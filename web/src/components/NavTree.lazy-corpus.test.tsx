import type { Workspace } from '@muxpad/shared';
import { type ReactNode, act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const loadAllTabs = vi.fn(async () => []);
const pathnameRef = { current: '/w/w1/t/a' };

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, className }: { children?: ReactNode; className?: string }) => (
    <span className={className}>{children}</span>
  ),
  useNavigate: () => () => {},
  useRouterState: ({ select }: { select: (s: unknown) => unknown }) =>
    select({ location: { pathname: pathnameRef.current } }),
}));

vi.mock('../tabs', () => ({
  useTabs: () => ({ tabs: [], refresh: async () => {} }),
  cachedTabsFor: () => [],
  refreshTabs: async () => {},
  applyTabOrder: () => {},
  insertTabRow: () => {},
}));

vi.mock('../workspaces', () => ({
  useWorkspaces: () => ({
    workspaces: [
      {
        id: 'w1',
        slug: 'w1',
        name: 'Personal',
        position: 0,
        created_at: 1,
        updated_at: 1,
        tab_count: 0,
      } as Workspace,
    ],
    refresh: async () => [],
  }),
  visibleWorkspaces: (w: Workspace[]) => w,
  refreshWorkspaces: async () => [],
  applyWorkspaceOrder: () => {},
}));

vi.mock('../lib/all-tabs', () => ({
  cachedAllTabs: () => null,
  loadAllTabs: () => loadAllTabs(),
  subscribeAllTabs: () => () => {},
}));

vi.mock('../lib/unread-tabs', () => ({
  cachedUnreadTabs: () => [],
  loadUnreadTabs: async () => [],
  subscribeUnreadTabs: () => () => {},
}));

const { NavTree } = await import('./NavTree');
const { setRailView } = await import('../lib/rail-view');

let host: HTMLDivElement | null = null;
let root: ReturnType<typeof createRoot> | null = null;

beforeEach(() => {
  loadAllTabs.mockClear();
  pathnameRef.current = '/w/w1/t/a';
  setRailView('home');
});

afterEach(async () => {
  if (root) {
    await act(async () => root?.unmount());
    root = null;
  }
  host?.remove();
  host = null;
});

describe('SidebarTree lazy corpus loading', () => {
  it('does NOT fetch /api/tabs/all on mount while in the default home view', async () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => {
      root?.render(<NavTree variant="sidebar" activeWorkspaceSlug="w1" activeTabSlug="a" />);
    });
    expect(loadAllTabs).not.toHaveBeenCalled();
  });

  it('fetches /api/tabs/all once switched to the activity view', async () => {
    setRailView('activity');
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => {
      root?.render(<NavTree variant="sidebar" activeWorkspaceSlug="w1" activeTabSlug="a" />);
    });
    expect(loadAllTabs).toHaveBeenCalledTimes(1);
  });
});
