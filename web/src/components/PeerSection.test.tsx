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

describe('the peer section in the rail', () => {
  it('renders NOTHING with no peer configured (solo unchanged)', async () => {
    const { PeerSections } = await import('./PeerSection');
    const root = await mount(<PeerSections />);
    expect(host.innerHTML).toBe('');
    expect(ASKED).toEqual(['/api/peers']);
    root.unmount();
  });

  it('says ANOTHER muxpad first, then which, and defaults to mine', async () => {
    PEERS = [{ id: 'team', label: 'Team', webUrl: 'https://team.example.ts.net/' }];
    const { PeerSections } = await import('./PeerSection');
    const root = await mount(<PeerSections />);
    const section = host.querySelector('.peer-section');
    expect(section?.getAttribute('aria-label')).toBe('Chats on Team, another muxpad');
    // Reading order: where, then which.
    const head = host.querySelector('.peer-head');
    expect(head?.textContent).toMatch(/^On another muxpad · read-only\s*Team/);
    // The title is text; the ONLY header control is the labelled collapse.
    expect(head?.querySelector('.peer-head-text button, .peer-head-text a')).toBeNull();
    const collapse = head?.querySelector<HTMLButtonElement>('button.peer-collapse');
    expect(collapse?.getAttribute('aria-label')).toBe('Hide chats from Team');
    await act(async () => collapse?.click());
    expect(host.querySelector('.peer-list')).toBeNull();
    await act(async () => collapse?.click());
    expect(host.querySelector('.peer-badge')?.textContent).toBe('Team');
    const rows = [...host.querySelectorAll('.peer-row')];
    expect(rows.map((r) => r.querySelector('.peer-row-name')?.textContent)).toEqual([
      'my team chat',
    ]);
    // No per-row instance letter; in "Mine" a row of yours needs no owner.
    expect(host.querySelector('.peer-row-badge')).toBeNull();
    expect(host.querySelector('.peer-row-owner')).toBeNull();
    // The scope is a choice with both options visible.
    const opts = [...host.querySelectorAll('.peer-scope button')];
    expect(opts.map((b) => [b.textContent, b.getAttribute('aria-pressed')])).toEqual([
      ['Mine', 'true'],
      ['Whole team', 'false'],
    ]);
    expect(ASKED).toContain('/api/peers/team/chats?scope=mine');
    root.unmount();
  });

  it('the widen switch asks the PEER for the wider scope, and is remembered', async () => {
    PEERS = [{ id: 'team', label: 'Team', webUrl: null }];
    const { PeerSections } = await import('./PeerSection');
    const root = await mount(<PeerSections />);
    const sw = host.querySelectorAll<HTMLButtonElement>('.peer-scope button')[1];
    expect(sw?.getAttribute('aria-pressed')).toBe('false');
    await act(async () => sw?.click());
    await settle();
    expect(sw?.getAttribute('aria-pressed')).toBe('true');
    expect(ASKED).toContain('/api/peers/team/chats?scope=team');
    // In a mixed list every row says whose it is; an unnamed chat shows its headline.
    expect(
      [...host.querySelectorAll('.peer-row')].map((r) => [
        r.querySelector('.peer-row-name')?.textContent,
        r.querySelector('.peer-row-owner')?.textContent,
      ]),
    ).toEqual([
      ['my team chat', 'you'],
      ['bo chat', 'bo'],
      ['Fixing the deploy', 'al'],
    ]);
    expect(localStorage.getItem('muxpad.peer-scope.team')).toBe('team');
    root.unmount();
  });

  it('a change in Settings re-reads the list without a reload', async () => {
    PEERS = [];
    const { PeerSections } = await import('./PeerSection');
    const { announcePeersChanged } = await import('../lib/peers');
    const root = await mount(<PeerSections />);
    expect(host.innerHTML).toBe('');
    PEERS = [{ id: 'team', label: 'Team', webUrl: null }];
    await act(async () => announcePeersChanged());
    await settle();
    expect(host.querySelector('.peer-badge')?.textContent).toBe('Team');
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
    expect(banner?.textContent).toMatch(/^On another muxpad/);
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
    const { PeerChatView } = await import('../pages/PeerChatView');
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
    const { PeerChatView } = await import('../pages/PeerChatView');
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

describe('the rail when the peer misbehaves', () => {
  it('unreachable says so in a sentence, with where to look', async () => {
    PEERS = [{ id: 'team', label: 'Team', webUrl: null }];
    OVERRIDE = (u) =>
      u.startsWith('/api/peers/team/chats')
        ? [
            502,
            {
              error: {
                code: 'peer_unreachable',
                message: 'Team could not be reached: fetch failed',
              },
            },
          ]
        : null;
    const { PeerSections } = await import('./PeerSection');
    const root = await mount(<PeerSections />);
    expect(host.querySelector('.peer-error')?.textContent).toMatch(
      /^Can’t reach Team — .*Settings → Other muxpads/,
    );
    root.unmount();
  });

  it('refused names who has to act', async () => {
    PEERS = [{ id: 'team', label: 'Team', webUrl: null }];
    OVERRIDE = (u) =>
      u.startsWith('/api/peers/team/chats')
        ? [502, { error: { code: 'not_admitted', message: 'x is not admitted', peerStatus: 403 } }]
        : null;
    const { PeerSections } = await import('./PeerSection');
    const root = await mount(<PeerSections />);
    expect(host.querySelector('.peer-error')?.textContent).toMatch(
      /an admin there has to admit you/,
    );
    root.unmount();
  });

  it('rows say when, in a column, and a chat with no owner is "shared"', async () => {
    PEERS = [{ id: 'team', label: 'Team', webUrl: null }];
    localStorage.setItem('muxpad.peer-scope.team', 'team');
    OVERRIDE = (u) =>
      u === '/api/peers/team/chats?scope=team'
        ? [
            200,
            {
              scope: 'team',
              chats: [
                {
                  id: 'a',
                  name: 'New chat',
                  headline: null,
                  owner: null,
                  mine: false,
                  visibility: 'team',
                  workspace: { id: 'w', name: 'Ops' },
                  status: 'running',
                  last_activity_at: Date.now() - 60_000,
                  created_at: 0,
                },
                // The peer's clock is AHEAD of ours: never a negative age.
                {
                  id: 'b',
                  name: 'deploy',
                  owner: 'al@x.io',
                  mine: false,
                  visibility: 'team',
                  status: 'idle',
                  last_activity_at: Date.now() + 120_000,
                  created_at: 0,
                },
              ],
            },
          ]
        : null;
    const { PeerSections } = await import('./PeerSection');
    const root = await mount(<PeerSections />);
    const rows = [...host.querySelectorAll('.peer-row')].map((r) => [
      r.querySelector('.peer-row-name')?.textContent,
      r.querySelector('.peer-row-owner')?.textContent,
      r.querySelector('.peer-row-age')?.textContent,
    ]);
    expect(rows).toEqual([
      ['Untitled · Ops', 'shared', 'working'],
      ['deploy', 'al', 'now'],
    ]);
    root.unmount();
  });
});
