import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SearchableTab } from './nav-search';

/**
 * Picking a search result that lives on ANOTHER muxpad must open it at the
 * federation route. Its workspace slug and tab slug are the peer's; followed
 * here they are a 404, and before this they were followed here.
 */
const nav = vi.hoisted(() => ({ calls: [] as unknown[] }));
vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => (args: unknown) => {
    nav.calls.push(args);
  },
}));
const jump = vi.hoisted(() => ({ calls: 0 }));
vi.mock('./search-jump', () => ({
  requestSearchJump: () => {
    jump.calls += 1;
  },
}));
vi.mock('./last-visited', () => ({ setLastPaneId: () => {} }));

const { useSearchResultOpener } = await import('./use-session-search');

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const tab = (over: Partial<SearchableTab> = {}): SearchableTab =>
  ({
    tabId: 't1',
    tabSlug: 'deploy',
    tabName: 'Deploy',
    workspaceId: 'w1',
    workspaceSlug: 'work',
    workspaceName: 'Work',
    paneIds: [],
    ...over,
  }) as SearchableTab;

let open: ReturnType<typeof useSearchResultOpener> | undefined;
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(async () => {
  nav.calls.length = 0;
  jump.calls = 0;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  function Probe() {
    open = useSearchResultOpener();
    return null;
  }
  await act(async () => root.render(<Probe />));
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

it('opens a local chat at its workspace route', () => {
  open?.(tab());
  expect(nav.calls).toEqual([
    { to: '/w/$wsSlug/t/$tabSlug', params: { wsSlug: 'work', tabSlug: 'deploy' } },
  ]);
});

it('opens a peer’s chat at the federation route, by id', () => {
  open?.(tab({ peerId: 'team', peerLabel: 'Trayo', workspaceSlug: 'shared' }));
  expect(nav.calls).toEqual([
    { to: '/peer/$peerId/$tabId', params: { peerId: 'team', tabId: 't1' } },
  ]);
});

it('never asks a peer’s chat to jump to a pane in this archive', () => {
  open?.(tab({ peerId: 'team' }), { paneId: 'p1', query: 'x' });
  expect(jump.calls).toBe(0);
  expect(nav.calls).toEqual([
    { to: '/peer/$peerId/$tabId', params: { peerId: 'team', tabId: 't1' } },
  ]);
});
