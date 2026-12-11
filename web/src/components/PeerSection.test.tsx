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
  useRouterState: () => '/',
  useParams: () => ({ peerId: 'team', tabId: 't-bo' }),
}));

let PEERS: unknown[] = [];
const ASKED: string[] = [];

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
          ? [{ id: 't-bo', name: 'bo chat', mine: false, owner: 'bo@x.io', visibility: 'team' }]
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
  localStorage.clear();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo) => {
      const body = respond(String(input));
      return new Response(JSON.stringify(body), {
        status: 200,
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

describe('the peer section in the rail', () => {
  it('renders NOTHING with no peer configured (solo unchanged)', async () => {
    const { PeerSections } = await import('./PeerSection');
    const root = await mount(<PeerSections />);
    expect(host.innerHTML).toBe('');
    expect(ASKED).toEqual(['/api/peers']);
    root.unmount();
  });

  it('marks the section and every row with the instance, and defaults to mine', async () => {
    PEERS = [{ id: 'team', label: 'Team', webUrl: 'https://team.example.ts.net/' }];
    const { PeerSections } = await import('./PeerSection');
    const root = await mount(<PeerSections />);
    const section = host.querySelector('.peer-section');
    expect(section?.getAttribute('aria-label')).toMatch(/Team muxpad \(another instance\)/);
    expect(host.querySelector('.peer-badge')?.textContent).toBe('Team');
    const rows = [...host.querySelectorAll('.peer-row')];
    expect(rows.map((r) => r.querySelector('.peer-row-name')?.textContent)).toEqual([
      'my team chat',
    ]);
    for (const r of rows) expect(r.querySelector('.peer-row-badge')).not.toBeNull();
    expect(ASKED).toContain('/api/peers/team/chats?scope=mine');
    root.unmount();
  });

  it('the widen switch asks the PEER for the wider scope, and is remembered', async () => {
    PEERS = [{ id: 'team', label: 'Team', webUrl: null }];
    const { PeerSections } = await import('./PeerSection');
    const root = await mount(<PeerSections />);
    const sw = host.querySelector<HTMLButtonElement>('.peer-scope');
    expect(sw?.getAttribute('aria-pressed')).toBe('false');
    await act(async () => sw?.click());
    await settle();
    expect(ASKED).toContain('/api/peers/team/chats?scope=team');
    expect(host.querySelectorAll('.peer-row')).toHaveLength(2);
    expect(host.querySelector('.peer-row-owner')?.textContent).toBe('bo');
    expect(localStorage.getItem('muxpad.peer-scope.team')).toBe('team');
    root.unmount();
  });
});

describe('a peer chat opened here', () => {
  it('says which muxpad it is, who you are there, and has NO composer', async () => {
    PEERS = [{ id: 'team', label: 'Team', webUrl: 'https://team.example.ts.net/' }];
    const { PeerChatView } = await import('../pages/PeerChatView');
    const root = await mount(<PeerChatView />);
    const banner = host.querySelector('.peer-chat-banner');
    expect(banner?.querySelector('.peer-badge')?.textContent).toBe('Team');
    expect(banner?.textContent).toMatch(/bo's chat/);
    expect(banner?.textContent).toMatch(/as me@x\.io/);
    expect(banner?.textContent).toMatch(/read-only here/);
    expect(host.querySelector('.peer-chat-open')?.getAttribute('href')).toBe(
      'https://team.example.ts.net/',
    );
    expect(host.textContent).toContain('hello from bo');
    expect(host.querySelector('.peer-chat-tools')?.textContent).toBe('2 tool calls');
    expect(host.querySelector('textarea, input, [contenteditable="true"]')).toBeNull();
    root.unmount();
  });
});
