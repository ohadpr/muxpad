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

let PEERS: unknown[] = [];
const PATH = '/w/w1/t/a';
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

describe('a peer chat opened here', () => {
  it('says which muxpad it is, who you are there, and has NO composer', async () => {
    PEERS = [{ id: 'team', label: 'Team', webUrl: 'https://team.example.ts.net/' }];
    const { PeerChatView } = await import('./PeerChatView');
    const root = await mount(<PeerChatView />);
    const banner = host.querySelector('.peer-chat-banner');
    // Where it lives, in the rail's words: the instance's name and "remote".
    expect(banner?.querySelector('.peer-chat-where')?.textContent).toBe('Team');
    expect(banner?.querySelector('.navtree-remote-chip')?.textContent).toBe('remote');
    expect(banner?.textContent).toMatch(/Bo's chat/);
    expect(banner?.textContent).toMatch(/you’re me@x\.io there/);
    // Read-only is said WHERE THE COMPOSER WOULD BE, with the one action.
    const dock = host.querySelector('.peer-chat-dock');
    expect(dock?.textContent).toMatch(/Read-only here\..*replies are written there/);
    // An older peer sends no path: the reply link falls back to its front page.
    expect(dock?.querySelector('a')?.getAttribute('href')).toBe('https://team.example.ts.net/');
    expect(host.textContent).toContain('hello from bo');
    expect(host.querySelector('.peer-chat-tools')?.textContent).toBe('Ran Bash ×2');
    expect(host.querySelector('textarea, input, [contenteditable="true"]')).toBeNull();
    expect(document.title).toMatch(/bo chat — bo's chat on Team/);
    root.unmount();
  });

  it('replies open THIS chat when the peer says where it is', async () => {
    PEERS = [{ id: 'team', label: 'Team', webUrl: 'https://team.example.ts.net/' }];
    OVERRIDE = (u) =>
      u === '/api/peers/team/chats/t-bo/events'
        ? [
            200,
            {
              chat: {
                id: 't-bo',
                name: 'New chat',
                mine: false,
                owner: null,
                visibility: 'team',
                path: '/w/ws1/t/bo-chat',
              },
              events: [],
              complete: false,
            },
          ]
        : null;
    const { PeerChatView } = await import('./PeerChatView');
    const root = await mount(<PeerChatView />);
    expect(host.querySelector('.peer-chat-reply')?.getAttribute('href')).toBe(
      'https://team.example.ts.net/w/ws1/t/bo-chat',
    );
    // No owner: an install-made chat, said as such — never "'s chat".
    expect(host.querySelector('.peer-chat-meta')?.textContent).toMatch(
      /^A shared chat \(no owner\)/,
    );
    expect(host.querySelector('.peer-chat-title')?.textContent).toBe('Untitled chat');
    expect(host.textContent).toMatch(/most recent part/);
    root.unmount();
  });

  it('a chat deleted while you read it keeps the copy, says so, and stops asking', async () => {
    PEERS = [{ id: 'team', label: 'Team', webUrl: 'https://team.example.ts.net/' }];
    const { PeerChatView } = await import('./PeerChatView');
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const root = await mount(<PeerChatView />);
      expect(host.textContent).toContain('hello from bo');
      OVERRIDE = (u) =>
        u.includes('/events')
          ? [404, { error: { code: 'not_found', message: 'no such chat', peerStatus: 404 } }]
          : null;
      await act(async () => vi.advanceTimersByTime(5_100));
      await settle();
      expect(host.querySelector('.peer-chat-problem')?.textContent).toMatch(
        /isn’t on Team any more.*copy loaded at/,
      );
      expect(host.textContent).toContain('hello from bo');
      expect(host.querySelector('.peer-chat-reply')).toBeNull();
      const asked = ASKED.filter((u) => u.includes('/events')).length;
      await act(async () => vi.advanceTimersByTime(20_000));
      await settle();
      expect(ASKED.filter((u) => u.includes('/events')).length).toBe(asked);
      root.unmount();
    } finally {
      vi.useRealTimers();
    }
  });
});
