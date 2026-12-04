import type { Tab } from '@muxpad/shared';
import { type ReactElement, act } from 'react';
import { type Root, createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type HoldReason,
  KEEP_ALIVE_CHATS,
  __resetKeepAlive,
  holdTab,
  keptTabIds,
  useKeepAliveHold,
} from '../lib/tab-keepalive';

// ── The keep-alive LRU, through WorkspaceShell ──────────────────────────────
// Router, stores, and TabView are stubbed: what is under test is WHICH tab
// slots stay mounted as the URL moves across tabs and workspaces, and which
// holds refuse eviction.

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let pathname = '/w/ws/t/c0';
vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => vi.fn(),
  useRouterState: ({ select }: { select: (s: unknown) => unknown }) =>
    select({ location: { pathname } }),
}));

let tabsByWs: Record<string, Tab[]> = {};
vi.mock('../workspaces', () => ({
  useWorkspaces: () => ({
    workspaces: [
      { id: 'W1', slug: 'ws', name: 'W1', hidden: false, tab_count: (tabsByWs.W1 ?? []).length },
      { id: 'W2', slug: 'ws2', name: 'W2', hidden: false, tab_count: (tabsByWs.W2 ?? []).length },
    ],
  }),
  refreshWorkspaces: vi.fn(),
}));
vi.mock('../tabs', () => ({
  useTabs: (wsId: string) => ({ tabs: tabsByWs[wsId] ?? [], refresh: vi.fn() }),
  freshTabs: vi.fn(async (wsId: string) => tabsByWs[wsId] ?? []),
  refreshTabs: vi.fn(),
}));

/** Active holds per tab slug, driven by each test. */
const activeHolds = new Map<string, Set<HoldReason>>();
function setHold(slug: string, reason: HoldReason, on: boolean) {
  let s = activeHolds.get(slug);
  if (!s) {
    s = new Set();
    activeHolds.set(slug, s);
  }
  if (on) s.add(reason);
  else s.delete(reason);
}
const hasHold = (slug: string, reason: HoldReason) => activeHolds.get(slug)?.has(reason) ?? false;

vi.mock('../pages/TabView', () => ({
  TabView: ({ tabSlug }: { tabSlug: string }) => {
    useKeepAliveHold('terminal', hasHold(tabSlug, 'terminal'));
    useKeepAliveHold('draft', hasHold(tabSlug, 'draft'));
    useKeepAliveHold('question', hasHold(tabSlug, 'question'));
    useKeepAliveHold('history', hasHold(tabSlug, 'history'));
    useKeepAliveHold('voice', hasHold(tabSlug, 'voice'));
    useKeepAliveHold('review', hasHold(tabSlug, 'review'));
    useKeepAliveHold('browser', hasHold(tabSlug, 'browser'));
    return <div data-tab={tabSlug} />;
  },
}));

const { WorkspaceShell } = await import('./WorkspaceLayout');

function mkTab(slug: string, extra: Partial<Tab> = {}): Tab {
  return {
    id: `id-${slug}`,
    slug,
    name: slug,
    layout: 'p',
    created_at: 0,
    updated_at: 0,
    ...extra,
  } as Tab;
}

function mounted(container: HTMLElement): string[] {
  return [...container.querySelectorAll('[data-tab]')].map((e) => e.getAttribute('data-tab')!);
}

let root: Root | null = null;
let host: HTMLElement | null = null;
function render(ui: ReactElement) {
  host = document.createElement('div');
  document.body.appendChild(host);
  const r = createRoot(host);
  root = r;
  act(() => r.render(ui));
  return { container: host, rerender: (next: ReactElement) => r.render(next) };
}
function cleanup() {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
}

function visit(rerender: (ui: ReactElement) => void, slug: string) {
  pathname = `/w/ws/t/${slug}`;
  act(() => rerender(<WorkspaceShell wsSlug="ws" isActive />));
}

beforeEach(() => {
  __resetKeepAlive();
  activeHolds.clear();
  localStorage.clear();
  tabsByWs = {
    W1: Array.from({ length: 12 }, (_, i) => mkTab(`c${i}`)),
    W2: Array.from({ length: 10 }, (_, i) => mkTab(`w2-${i}`)),
  };
});
afterEach(cleanup);

describe('keptTabIds (pure policy)', () => {
  it('keeps the N most recent, and held ids on top without consuming a slot', () => {
    const holds = new Map([['d', { size: 1 }]]);
    expect([...keptTabIds(['a', 'b', 'c', 'd', 'e'], holds, 2)]).toEqual(['a', 'b', 'd']);
  });
});

describe('WorkspaceShell keep-alive', () => {
  it('ref-counts multiple holders of the same reason so releasing one keeps the tab mounted', () => {
    localStorage.setItem('muxpad.keepAliveChats', '1');
    pathname = '/w/ws/t/c0';
    const { container, rerender } = render(<WorkspaceShell wsSlug="ws" isActive />);
    const rel1 = holdTab('id-c0', 'draft');
    const rel2 = holdTab('id-c0', 'draft');
    visit(rerender, 'c1');
    expect(mounted(container).sort()).toEqual(['c0', 'c1']);
    // Releasing only the first holder keeps c0 mounted (second holder still active).
    act(() => rel1());
    expect(mounted(container).sort()).toEqual(['c0', 'c1']);
    // Double-releasing rel1 is a no-op and must not decrement rel2's count.
    act(() => rel1());
    expect(mounted(container).sort()).toEqual(['c0', 'c1']);
    // Releasing the second holder lifts the hold and evicts c0.
    act(() => rel2());
    expect(mounted(container)).toEqual(['c1']);
  });
  it(`keeps the ${KEEP_ALIVE_CHATS} most recently active chats mounted and evicts older ones`, () => {
    pathname = '/w/ws/t/c0';
    const { container, rerender } = render(<WorkspaceShell wsSlug="ws" isActive />);
    for (let i = 1; i <= 9; i++) visit(rerender, `c${i}`);
    // c0 (10th) and c1 (9th) are evicted; c2..c9 stay mounted.
    expect(mounted(container).sort()).toEqual(
      ['c2', 'c3', 'c4', 'c5', 'c6', 'c7', 'c8', 'c9'].sort(),
    );
    // Re-activating c3 moves it to front; visiting c0 cold-mounts c0 and evicts c2.
    visit(rerender, 'c3');
    visit(rerender, 'c0');
    expect(mounted(container)).toContain('c0');
    expect(mounted(container)).toContain('c3');
    expect(mounted(container)).not.toContain('c2');
    expect(mounted(container)).toHaveLength(KEEP_ALIVE_CHATS);
  });

  it('enforces one global cap across multiple workspaces without unmounting held tabs', () => {
    localStorage.setItem('muxpad.keepAliveChats', '2');
    setHold('c0', 'terminal', true);
    pathname = '/w/ws/t/c0';
    const both = (activeWs: 'ws' | 'ws2') => (
      <>
        <WorkspaceShell wsSlug="ws" isActive={activeWs === 'ws'} />
        <WorkspaceShell wsSlug="ws2" isActive={activeWs === 'ws2'} />
      </>
    );
    const { container, rerender } = render(both('ws'));
    pathname = '/w/ws/t/c1';
    act(() => rerender(both('ws')));
    // Switch to ws2 and visit two chats -> c1 in ws1 is evicted globally, c0 (terminal) stays.
    pathname = '/w/ws2/t/w2-0';
    act(() => rerender(both('ws2')));
    pathname = '/w/ws2/t/w2-1';
    act(() => rerender(both('ws2')));
    expect(mounted(container).sort()).toEqual(['c0', 'w2-0', 'w2-1']);
  });

  it('never evicts active, terminal, draft, question, history, voice, review, or browser holds', () => {
    setHold('c1', 'terminal', true);
    setHold('c2', 'draft', true);
    setHold('c3', 'voice', true);
    setHold('c4', 'review', true);
    setHold('c5', 'history', true);
    setHold('c6', 'question', true);
    setHold('c7', 'browser', true);
    localStorage.setItem('muxpad.keepAliveChats', '2');
    pathname = '/w/ws/t/c0';
    const { container, rerender } = render(<WorkspaceShell wsSlug="ws" isActive />);
    for (let i = 1; i <= 10; i++) visit(rerender, `c${i}`);
    const m = mounted(container);
    // Unheld c0 and c8 are evicted; the 2 most recent unheld (c9, c10) + all 7 holds survive.
    expect(m).not.toContain('c0');
    expect(m).not.toContain('c8');
    expect(m).toContain('c9');
    expect(m).toContain('c10');
    for (const held of ['c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7']) expect(m).toContain(held);
    expect(m).toHaveLength(2 + 7);
  });

  it('holds a chat whose status is blocked and evicts it once cleared', () => {
    tabsByWs.W1![0] = mkTab('c0', { status: 'blocked' });
    pathname = '/w/ws/t/c0';
    const { container, rerender } = render(<WorkspaceShell wsSlug="ws" isActive />);
    for (let i = 1; i <= 10; i++) visit(rerender, `c${i}`);
    expect(mounted(container)).toContain('c0');
    tabsByWs.W1![0] = mkTab('c0', { status: 'idle' });
    visit(rerender, 'c11');
    expect(mounted(container)).not.toContain('c0');
  });

  it('releasing a hold (draft, voice, review) allows eviction', () => {
    localStorage.setItem('muxpad.keepAliveChats', '1');
    setHold('c0', 'voice', true);
    pathname = '/w/ws/t/c0';
    const { container, rerender } = render(<WorkspaceShell wsSlug="ws" isActive />);
    visit(rerender, 'c1');
    expect(mounted(container).sort()).toEqual(['c0', 'c1']);
    setHold('c0', 'voice', false);
    visit(rerender, 'c2');
    expect(mounted(container)).toEqual(['c2']);
  });
});
