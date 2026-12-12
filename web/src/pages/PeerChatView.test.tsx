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
const POSTED: { url: string; body: unknown }[] = [];
let SEND_ANSWER: [number, unknown] = [202, { ok: true, queued: false }];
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
  POSTED.length = 0;
  SEND_ANSWER = [202, { ok: true, queued: false }];
  OVERRIDE = null;
  localStorage.clear();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo, init?: RequestInit) => {
      if (init?.method === 'POST') {
        POSTED.push({ url: String(input), body: JSON.parse(String(init.body)) });
        const [status, body] = SEND_ANSWER;
        return new Response(JSON.stringify(body), { status });
      }
      const o = OVERRIDE?.(String(input)) ?? null;
      const body = o ? o[1] : respond(String(input));
      return new Response(JSON.stringify(body), {
        status: o ? o[0] : 200,
        headers: { 'content-type': 'application/json' },
      });
    }),
  );
  vi.stubGlobal('matchMedia', (q: string) => ({
    matches: false,
    media: q,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
  }));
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

const draft = () => host.querySelector('.chat-input') as HTMLElement;
const sendBtn = () => host.querySelector('button.chat-send') as HTMLButtonElement;
async function type(text: string) {
  await act(async () => {
    draft().textContent = text;
    draft().dispatchEvent(new Event('input', { bubbles: true }));
  });
}

describe('a peer chat opened here', () => {
  it('is an ordinary chat: no header of its own, no read-only dock, the ordinary composer', async () => {
    PEERS = [{ id: 'team', label: 'Team', webUrl: 'https://team.example.ts.net/' }];
    const { PeerChatView } = await import('./PeerChatView');
    const root = await mount(<PeerChatView />);
    expect(host.querySelector('.peer-chat-banner, .peer-chat-dock, .peer-chat-reply')).toBeNull();
    expect(host.textContent).not.toMatch(/Read-only|Reply in/);
    expect(
      host.querySelector('.chat-pane .chat-composer-wrap .chat-composer .chat-input'),
    ).not.toBeNull();
    expect(sendBtn()).not.toBeNull();
    expect(host.textContent).toContain('hello from bo');
    expect(host.querySelector('.peer-chat-tools')?.textContent).toBe('Ran Bash ×2');
    expect(document.title).toMatch(/bo chat — bo's chat on Team/);
    root.unmount();
  });

  it('publishes the chat name for the phone header', async () => {
    PEERS = [{ id: 'team', label: 'Team' }];
    const { PeerChatView } = await import('./PeerChatView');
    const { openPeerChatTitle } = await import('../lib/peers');
    const root = await mount(<PeerChatView />);
    expect(openPeerChatTitle()).toBe('bo chat');
    root.unmount();
    expect(openPeerChatTitle()).toBe('');
  });

  it('sends: the bubble shows at once and the text goes to the peer relay', async () => {
    PEERS = [{ id: 'team', label: 'Team' }];
    const { PeerChatView } = await import('./PeerChatView');
    const root = await mount(<PeerChatView />);
    await type('ship it');
    await act(async () => sendBtn().click());
    const bubbles = [...host.querySelectorAll('.chat-turn-user .chat-bubble')];
    expect(bubbles.at(-1)?.textContent).toContain('ship it');
    await settle();
    expect(POSTED).toEqual([
      { url: '/api/peers/team/chats/t-bo/messages', body: { text: 'ship it' } },
    ]);
    expect(host.querySelector('.chat-notice')).toBeNull();
    root.unmount();
  });

  it('a refused send reads like any failed send: bubble gone, words back, one line why', async () => {
    PEERS = [{ id: 'team', label: 'Team' }];
    SEND_ANSWER = [
      502,
      { error: { code: 'forbidden', message: "you can't send to this chat", peerStatus: 403 } },
    ];
    const { PeerChatView } = await import('./PeerChatView');
    const root = await mount(<PeerChatView />);
    await type('ship it');
    await act(async () => sendBtn().click());
    await settle();
    expect(host.querySelector('[data-sending]')).toBeNull();
    expect(host.querySelector('.chat-notice.-danger')?.textContent).toBe(
      'Not sent — Team doesn’t let you write in this chat.',
    );
    expect(draft().textContent).toBe('ship it');
    root.unmount();
  });

  it('an unreachable peer is a failed send too', async () => {
    PEERS = [{ id: 'team', label: 'Team' }];
    SEND_ANSWER = [
      502,
      { error: { code: 'peer_unreachable', message: 'Team could not be reached: fetch failed' } },
    ];
    const { PeerChatView } = await import('./PeerChatView');
    const root = await mount(<PeerChatView />);
    await type('hello');
    await act(async () => sendBtn().click());
    await settle();
    expect(host.querySelector('.chat-notice')?.textContent).toBe(
      'Not sent — can’t reach Team. Try again.',
    );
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
        /isn’t on Team any more/,
      );
      expect(host.textContent).toContain('hello from bo');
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
