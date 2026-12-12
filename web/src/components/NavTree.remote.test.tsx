import { type ReactNode, act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

declare global {
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    children,
    className,
    params,
  }: {
    children?: ReactNode;
    className?: string;
    params?: Record<string, string>;
  }) => (
    <a className={className} href={`/peer/${params?.peerId}/${params?.tabId}`}>
      {children}
    </a>
  ),
  useNavigate: () => async (to: unknown) => {
    NAVIGATED.push(to);
  },
  useRouterState: ({ select }: { select: (s: unknown) => unknown }) =>
    select({ location: { pathname: PATH } }),
  useParams: () => ({ peerId: 'team', tabId: 't-bo' }),
}));

const NAVIGATED: unknown[] = [];
const NOTICES: string[] = [];
vi.mock('../lib/notice-store', async (orig) => ({
  ...(await orig<typeof import('../lib/notice-store')>()),
  noticeFromError: (m: string, e: unknown) => NOTICES.push(`${m} ${(e as Error).message}`),
}));

vi.mock('../workspaces', () => ({
  useWorkspaces: () => ({ workspaces: [], refresh: async () => [] }),
  visibleWorkspaces: (w: unknown[]) => w,
  refreshWorkspaces: async () => {},
  applyWorkspaceOrder: () => {},
}));

let PEERS: unknown[] = [];
let PATH = '/w/w1/t/a';
const ASKED: string[] = [];
const POSTED: string[] = [];
/** Per-test answer for a url, with a status: [status, body]. */
let OVERRIDE: ((url: string, method: string) => [number, unknown] | null) | null = null;

const ws = (id: string, name: string) => ({
  id,
  slug: `s-${id}`,
  name,
  position: 0,
  created_at: 0,
  updated_at: 0,
  tab_count: 0,
  status: 'idle',
});
const tab = (id: string, name: string, more: Record<string, unknown> = {}) => ({
  id,
  slug: `s-${id}`,
  name,
  layout: '',
  workspace_id: 'w1',
  status: 'idle',
  unread: false,
  pinned: false,
  done: false,
  owner_id: null,
  visibility: 'team',
  created_at: 0,
  ...more,
});

/** The peer's own lists, IN ITS ORDER — what its rail draws for "me". */
const RAIL = {
  me: 'u-me',
  workspaces: [ws('w1', 'Workspace 1'), ws('w2', 'Empty one')],
  tabs: {
    w1: [
      tab('t-2', 'smoke-test-2'),
      tab('t-bo', 'bo chat', { owner_id: 'u-bo' }),
      tab('t-new', 'New chat', { owner_id: 'u-me', visibility: 'private' }),
      tab('t-old', 'old one', { owner_id: 'u-me', done: true }),
    ],
    w2: [],
  },
  users: [
    { id: 'u-me', email: 'me@x.io', name: null },
    { id: 'u-bo', email: 'bo@x.io', name: 'Bo Smith' },
  ],
};

function respond(url: string): unknown {
  ASKED.push(url);
  if (url === '/api/peers') return { peers: PEERS };
  if (url === '/api/peers/team/rail') return RAIL;
  return { error: { message: 'nope' } };
}

let host: HTMLDivElement;
beforeEach(() => {
  PEERS = [];
  ASKED.length = 0;
  POSTED.length = 0;
  NAVIGATED.length = 0;
  NOTICES.length = 0;
  OVERRIDE = null;
  localStorage.clear();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      if (method === 'POST') POSTED.push(String(input));
      const o = OVERRIDE?.(String(input), method) ?? null;
      const body = o
        ? o[1]
        : method === 'POST'
          ? tab('t-made', 'New chat', { owner_id: 'u-me' })
          : respond(String(input));
      return new Response(JSON.stringify(body), {
        status: o ? o[0] : method === 'POST' ? 201 : 200,
        headers: { 'content-type': 'application/json' },
      });
    }),
  );
  host = document.createElement('div');
  document.body.appendChild(host);
});
afterEach(() => {
  vi.unstubAllGlobals();
  host.remove();
});

const settle = async () => {
  for (let i = 0; i < 5; i++) await act(async () => await new Promise((r) => setTimeout(r, 0)));
};

async function mount(node: ReactNode) {
  const root = createRoot(host);
  await act(async () => root.render(node));
  await settle();
  return root;
}

const names = (el: Element | null | undefined) =>
  [...(el?.querySelectorAll('.navtree-tab-row') ?? [])].map(
    (r) => r.querySelector('.navtree-name-text')?.textContent,
  );

describe('another muxpad in the rail — a MIRROR of its own rail', () => {
  it('renders NOTHING with no peer configured (solo unchanged)', async () => {
    const { RemoteInstances } = await import('./NavTree');
    const root = await mount(<RemoteInstances variant="sidebar" />);
    expect(host.innerHTML).toBe('');
    expect(ASKED).toEqual(['/api/peers']);
    root.unmount();
  });

  it("draws the peer's workspaces and chats verbatim: same names, same order, nothing added", async () => {
    PEERS = [{ id: 'team', label: 'Trayo', webUrl: null }];
    const { RemoteInstances } = await import('./NavTree');
    const root = await mount(<RemoteInstances variant="sidebar" />);
    expect(ASKED).toContain('/api/peers/team/rail');
    const head = host.querySelector('.navtree-group > .navtree-ws-row');
    expect(head?.querySelector('.navtree-ws-name .navtree-name-text')?.textContent).toBe('Trayo');
    expect(head?.querySelector('.navtree-remote-chip')?.textContent).toBe('team');
    const nested = [...host.querySelectorAll('.navtree-group[data-depth="1"]')];
    // EVERY workspace, the empty one too, by its own name, in its order.
    expect(
      nested.map((g) => g.querySelector('.navtree-ws-row .navtree-name-text')?.textContent),
    ).toEqual(['Workspace 1', 'Empty one']);
    // Rows in the peer's order and by the peer's names — "New chat" stays "New chat".
    expect(names(nested[0])).toEqual(['smoke-test-2', 'bo chat', 'New chat']);
    expect(names(nested[1])).toEqual([]);
    // Nothing our side made up: no who/when column, no "Untitled", no empty-state line.
    expect(host.querySelector('.navtree-tab-who, .navtree-tab-when')).toBeNull();
    expect(host.textContent).not.toMatch(/Untitled|shared with you|Nothing on/);
    // The done chat sits behind the same "older chats" head a local list uses.
    expect(nested[0]?.querySelector('.navtree-done-head')?.textContent).toMatch(/older chats/);
    expect(nested[0]?.textContent).not.toContain('old one');
    root.unmount();
  });

  it("marks owner and privacy as the PEER would: another person's initials, your private lock", async () => {
    PEERS = [{ id: 'team', label: 'Trayo', webUrl: null }];
    const { RemoteInstances } = await import('./NavTree');
    const root = await mount(<RemoteInstances variant="sidebar" />);
    const rows = [...host.querySelectorAll('.navtree-group[data-depth="1"] .navtree-tab-row')];
    const row = (n: string) => rows.find((r) => r.textContent?.includes(n));
    expect(row('bo chat')?.querySelector('.person-chip')?.getAttribute('title')).toBe(
      'Owner: Bo Smith',
    );
    expect(row('New chat')?.querySelector('.person-chip')).toBeNull(); // mine: no chip
    expect(row('New chat')?.querySelector('.navtree-lock')).not.toBeNull();
    expect(row('smoke-test-2')?.querySelector('.navtree-owner-marks')).toBeNull();
    root.unmount();
  });

  it('the row you are reading is the active row; clicking a name only toggles', async () => {
    PEERS = [{ id: 'team', label: 'Trayo', webUrl: null }];
    PATH = '/peer/team/t-bo';
    const { RemoteInstances } = await import('./NavTree');
    const root = await mount(<RemoteInstances variant="sidebar" />);
    const active = host.querySelector('.navtree-tab-row[data-active="true"]');
    expect(active?.querySelector('.navtree-name-text')?.textContent).toBe('bo chat');
    expect(active?.querySelector('a')?.getAttribute('href')).toBe('/peer/team/t-bo');
    const name = host.querySelector<HTMLButtonElement>('button.navtree-ws-name');
    await act(async () => name?.click());
    expect(host.querySelector('.navtree-tab-row')).toBeNull();
    await act(async () => name?.click());
    expect(host.querySelector('.navtree-tab-row')).not.toBeNull();
    root.unmount();
    PATH = '/w/w1/t/a';
  });

  it('a peer workspace has the local "+": it creates the chat THERE and opens it', async () => {
    PEERS = [{ id: 'team', label: 'Trayo', webUrl: null }];
    const { RemoteInstances } = await import('./NavTree');
    const root = await mount(<RemoteInstances variant="sidebar" />);
    // The instance heading is not a workspace: no "+" there.
    expect(
      host
        .querySelector('.navtree-group')
        ?.querySelector(':scope > .navtree-ws-row .navtree-ws-add'),
    ).toBeNull();
    const plus = host.querySelector<HTMLButtonElement>(
      '.navtree-group[data-depth="1"] .navtree-ws-add[aria-label="New chat in Workspace 1"]',
    );
    expect(plus).not.toBeNull();
    await act(async () => plus?.click());
    await settle();
    expect(POSTED).toEqual(['/api/peers/team/workspaces/w1/chats']);
    expect(NAVIGATED).toEqual([
      { to: '/peer/$peerId/$tabId', params: { peerId: 'team', tabId: 't-made' } },
    ]);
    root.unmount();
  });

  it("a refused create is said plainly, in the peer's words", async () => {
    PEERS = [{ id: 'team', label: 'Trayo', webUrl: null }];
    OVERRIDE = (_u, m) =>
      m === 'POST'
        ? [404, { error: { code: 'not_found', message: 'no such workspace', peerStatus: 404 } }]
        : null;
    const { RemoteInstances } = await import('./NavTree');
    const root = await mount(<RemoteInstances variant="sidebar" />);
    const plus = host.querySelector<HTMLButtonElement>(
      '.navtree-group[data-depth="1"] .navtree-ws-add',
    );
    await act(async () => plus?.click());
    await settle();
    expect(NOTICES).toEqual(['Couldn’t create a chat on Trayo. no such workspace']);
    expect(NAVIGATED).toEqual([]);
    root.unmount();
  });

  it('a failure is said in a sentence under the heading', async () => {
    PEERS = [{ id: 'team', label: 'Trayo', webUrl: null }];
    OVERRIDE = (u) =>
      u.startsWith('/api/peers/team/rail')
        ? [502, { error: { code: 'peer_unreachable', message: 'Trayo could not be reached' } }]
        : null;
    const { RemoteInstances } = await import('./NavTree');
    const root = await mount(<RemoteInstances variant="sidebar" />);
    expect(host.querySelector('.navtree-remote-note')?.textContent).toMatch(
      /^Can’t reach Trayo — .*Settings → Other muxpads/,
    );
    root.unmount();
  });

  it('a change in Settings re-reads the list without a reload', async () => {
    const { RemoteInstances } = await import('./NavTree');
    const { announcePeersChanged } = await import('../lib/peers');
    const root = await mount(<RemoteInstances variant="sidebar" />);
    expect(host.innerHTML).toBe('');
    PEERS = [{ id: 'team', label: 'Trayo', webUrl: null }];
    await act(async () => announcePeersChanged());
    await settle();
    expect(host.querySelector('.navtree-ws-name')?.textContent).toMatch(/Trayo/);
    root.unmount();
  });
});

describe('another muxpad on the PHONE — the sheet', () => {
  it('renders the same mirror with the phone’s own row and no swipe tray', async () => {
    PEERS = [{ id: 'team', label: 'Trayo', webUrl: null }];
    const { RemoteInstances } = await import('./NavTree');
    const root = await mount(<RemoteInstances variant="sheet" />);
    expect(host.querySelector('.navtree-ws-name')?.textContent).toMatch(/Trayo/);
    const rows = [...host.querySelectorAll('.navtree-tab-row')];
    expect(rows.map((r) => r.querySelector('.navtree-name-text')?.textContent)).toEqual([
      'smoke-test-2',
      'bo chat',
      'New chat',
    ]);
    expect(rows[0]?.querySelector('.navtree-tab-icon')).not.toBeNull();
    expect(host.querySelector('.swiperow')).toBeNull();
    expect(rows[0]?.querySelector('a.navtree-tab-link')?.getAttribute('href')).toBe(
      '/peer/team/t-2',
    );
    expect(host.querySelector('.navtree-group[data-depth="1"] .navtree-ws-add')).not.toBeNull();
    root.unmount();
  });

  // It used to be FIRST here, on the argument that a scroller's bottom is its
  // furthest point. "Show these team workspaces at bottom not top" — twice —
  // and then variant B, which is team-last. The top of your own chat list is
  // the most valuable row on the phone and a place you VISIT does not get it:
  // on open it was five headings of another instance before your first chat.
  // Last is also the rail's order, so there is no longer a surface that
  // disagrees.
  it('is in the phone’s list, LAST — under every local workspace', async () => {
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const src = readFileSync(join(__dirname, 'NavTree.tsx'), 'utf8');
    const sheet = src.slice(src.indexOf('function SheetRail('));
    const peers = sheet.indexOf('<RemoteInstances variant="sheet"');
    expect(peers).toBeGreaterThan(-1);
    expect(peers).toBeGreaterThan(sheet.indexOf('{workspaces.map((w) => ('));
    // …and still ABOVE Artifacts/Apps, which belong to no workspace and close
    // the list. Without this the assertion above passes on a peer block that
    // fell off the end of the surface entirely.
    expect(peers).toBeLessThan(sheet.indexOf('<HostedFoot'));
  });
});
