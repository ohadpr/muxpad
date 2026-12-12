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
  useNavigate: () => () => {},
  useRouterState: ({ select }: { select: (s: unknown) => unknown }) =>
    select({ location: { pathname: PATH } }),
  useParams: () => ({ peerId: 'team', tabId: 't-bo' }),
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
/** Per-test answer for a url, with a status: [status, body]. */
let OVERRIDE: ((url: string) => [number, unknown] | null) | null = null;

function respond(url: string): unknown {
  ASKED.push(url);
  if (url === '/api/peers') return { peers: PEERS };
  if (url.startsWith('/api/peers/team/chats?')) {
    const wide = url.endsWith('scope=team');
    return {
      scope: wide ? 'team' : 'mine',
      chats: [
        { id: 't-me', name: 'my team chat', mine: true, owner: 'me@x.io', visibility: 'private' },
        ...(wide
          ? [
              { id: 't-bo', name: 'bo chat', mine: false, owner: 'bo@x.io', visibility: 'team' },
              {
                id: 't-al',
                name: 'New chat',
                headline: 'Fixing the deploy',
                mine: false,
                owner: 'al@x.io',
                visibility: 'team',
              },
            ]
          : []),
      ],
    };
  }
  if (url === '/api/peers/team/whoami') return { login: 'me@x.io', role: 'admin' };
  if (url === '/api/peers/team/chats/t-bo/events')
    return {
      chat: { id: 't-bo', name: 'bo chat', mine: false, owner: 'bo@x.io', visibility: 'team' },
      events: [
        { kind: 'user', id: 'u1', ts: 1, text: 'hello from bo' },
        { kind: 'tool_use', id: 'x1', ts: 2, name: 'Bash', input: {} },
        { kind: 'tool_use', id: 'x2', ts: 3, name: 'Bash', input: {} },
      ],
      complete: true,
    };
  return { error: { message: 'nope' } };
}

let host: HTMLDivElement;
beforeEach(() => {
  PEERS = [];
  ASKED.length = 0;
  OVERRIDE = null;
  localStorage.clear();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo) => {
      const o = OVERRIDE?.(String(input)) ?? null;
      const body = o ? o[1] : respond(String(input));
      return new Response(JSON.stringify(body), {
        status: o ? o[0] : 200,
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

describe('another muxpad in the rail — a workspace heading, not a region', () => {
  it('renders NOTHING with no peer configured (solo unchanged)', async () => {
    const { RemoteInstances } = await import('./NavTree');
    const root = await mount(<RemoteInstances variant="sidebar" />);
    expect(host.innerHTML).toBe('');
    expect(ASKED).toEqual(['/api/peers']);
    root.unmount();
  });

  it("is the local heading and rows: the INSTANCE'S name, one chip, everything visible", async () => {
    PEERS = [{ id: 'team', label: 'Trayo', webUrl: 'https://team.example.ts.net/' }];
    const { RemoteInstances } = await import('./NavTree');
    const root = await mount(<RemoteInstances variant="sidebar" />);
    // The same heading markup a local workspace uses.
    const head = host.querySelector('.navtree-group > .navtree-ws-row');
    expect(head?.querySelector('.navtree-disclosure')).not.toBeNull();
    expect(head?.querySelector('.navtree-ws-name .navtree-name-text')?.textContent).toBe('Trayo');
    expect(head?.querySelector('.navtree-remote-chip')?.textContent).toBe('remote');
    // No region chrome, no filter.
    expect(host.querySelector('.peer-section, .peer-scope, .peer-badge')).toBeNull();
    expect(host.textContent).not.toMatch(/Mine|Whole team|another muxpad/i);
    // Always the WIDE list: mine and shared, one list.
    expect(ASKED).toContain('/api/peers/team/chats?scope=team');
    expect(ASKED.some((u) => u.endsWith('scope=mine'))).toBe(false);
    // The local row component, saying who and when.
    const rows = [...host.querySelectorAll('.navtree-tab-row')].map((r) => [
      r.querySelector('.navtree-name-text')?.textContent,
      r.querySelector('.navtree-tab-who')?.textContent,
    ]);
    expect(rows).toEqual([
      ['my team chat', 'you'],
      ['bo chat', 'bo'],
      ['Fixing the deploy', 'al'],
    ]);
    for (const r of host.querySelectorAll('.navtree-tab-row'))
      expect(r.querySelector('.navtree-tab-chip')).not.toBeNull();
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

  it('nests a heading per workspace once the instance has more than one, and files done chats under "older chats"', async () => {
    PEERS = [{ id: 'team', label: 'Trayo', webUrl: null }];
    OVERRIDE = (u) =>
      u === '/api/peers/team/chats?scope=team'
        ? [
            200,
            {
              scope: 'team',
              chats: [
                {
                  id: 'a',
                  name: 'deploy',
                  owner: 'al@x.io',
                  mine: false,
                  visibility: 'team',
                  workspace: { id: 'e', name: 'Engineering' },
                  status: 'running',
                  last_activity_at: Date.now() - 60_000,
                  created_at: 0,
                },
                {
                  id: 'b',
                  name: 'New chat',
                  headline: null,
                  owner: null,
                  mine: false,
                  visibility: 'team',
                  workspace: { id: 'g', name: 'Go-to-market' },
                  status: 'idle',
                  last_activity_at: Date.now() + 120_000,
                  created_at: 0,
                },
                {
                  id: 'c',
                  name: 'old one',
                  owner: 'me@x.io',
                  mine: true,
                  visibility: 'team',
                  workspace: { id: 'g', name: 'Go-to-market' },
                  status: 'idle',
                  last_activity_at: 0,
                  created_at: 0,
                  done: true,
                },
              ],
            },
          ]
        : null;
    const { RemoteInstances } = await import('./NavTree');
    const root = await mount(<RemoteInstances variant="sidebar" />);
    const nested = [...host.querySelectorAll('.navtree-group[data-depth="1"]')];
    expect(
      nested.map((g) => g.querySelector('.navtree-ws-row .navtree-name-text')?.textContent),
    ).toEqual(['Engineering', 'Go-to-market']);
    // A chat with no owner is "shared"; an unnamed one is "Untitled"; the
    // peer's clock running ahead never shows a negative age.
    const gtm = nested[1];
    const first = gtm?.querySelector('.navtree-tab-row');
    expect(first?.querySelector('.navtree-name-text')?.textContent).toBe('Untitled');
    expect(first?.querySelector('.navtree-tab-who')?.textContent).toBe('shared');
    expect(first?.querySelector('.navtree-tab-when')?.textContent).toBe('now');
    // The done chat is behind the SAME older-chats head local lists use.
    expect(gtm?.querySelector('.navtree-done-head')?.textContent).toMatch(/older chats/);
    expect(gtm?.textContent).not.toContain('old one');
    root.unmount();
  });

  it('a failure is said in a sentence under the heading', async () => {
    PEERS = [{ id: 'team', label: 'Trayo', webUrl: null }];
    OVERRIDE = (u) =>
      u.startsWith('/api/peers/team/chats')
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
  it('renders, with the phone’s own row and no swipe tray (every tray action is a write)', async () => {
    PEERS = [{ id: 'team', label: 'Trayo', webUrl: null }];
    const { RemoteInstances } = await import('./NavTree');
    const root = await mount(<RemoteInstances variant="sheet" />);
    expect(host.querySelector('.navtree-ws-name')?.textContent).toMatch(/Trayo/);
    const rows = [...host.querySelectorAll('.navtree-tab-row')];
    expect(rows.map((r) => r.querySelector('.navtree-name-text')?.textContent)).toContain(
      'bo chat',
    );
    // The phone's row: its icon cell, not the rail's chip cell.
    expect(rows[0]?.querySelector('.navtree-tab-icon')).not.toBeNull();
    expect(rows[0]?.querySelector('.navtree-tab-chip')).toBeNull();
    // Read-only: no swipe shell around it, and it opens the peer route.
    expect(host.querySelector('.swiperow')).toBeNull();
    expect(rows[0]?.querySelector('a.navtree-tab-link')?.getAttribute('href')).toMatch(
      /^\/peer\/team\//,
    );
    root.unmount();
  });

  it('is in the phone’s list at all, and FIRST — above the local workspaces', async () => {
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const src = readFileSync(join(__dirname, 'NavTree.tsx'), 'utf8');
    const sheet = src.slice(src.indexOf('function SheetRail('));
    const peers = sheet.indexOf('<RemoteInstances variant="sheet"');
    expect(peers).toBeGreaterThan(-1);
    expect(peers).toBeLessThan(sheet.indexOf('{workspaces.map((w) => ('));
  });
});
