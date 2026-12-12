import { type ReactNode, act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

declare global {
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let PARAMS = { peerId: 'team', tabId: 't-bo' };
vi.mock('@tanstack/react-router', () => ({
  useParams: () => PARAMS,
}));

let PEERS: unknown[] = [];
let RAIL: unknown = null;

const tab = (id: string, slug: string, name: string) => ({ id, slug, name });
const BASE_RAIL = {
  me: 'u1',
  workspaces: [
    { id: 'w0', slug: 'other', name: 'Other' },
    { id: 'w1', slug: 'UNdbfqAM', name: 'Workspace 1' },
  ],
  tabs: { w0: [], w1: [tab('t-2', 'aaa', 'smoke-test-2'), tab('t-bo', '6YjCuSQj', 'New chat')] },
  users: [],
};

let host: HTMLDivElement;
beforeEach(() => {
  PARAMS = { peerId: 'team', tabId: 't-bo' };
  PEERS = [{ id: 'team', label: 'Trayo', webUrl: 'https://muxpad.example.ts.net/' }];
  RAIL = BASE_RAIL;
  document.documentElement.dataset.theme = 'riso';
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo) => {
      const url = String(input);
      const body =
        url === '/api/peers' ? { peers: PEERS } : url === '/api/peers/team/rail' ? RAIL : {};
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
const frame = () => host.querySelector('iframe.peer-chat-frame') as HTMLIFrameElement | null;

describe('a peer chat is the PEER’S OWN chat, framed', () => {
  it('frames the peer’s chat url, chrome off, in THIS window’s theme — nothing of its own around it', async () => {
    const { PeerChatView } = await import('./PeerChatView');
    const root = await mount(<PeerChatView />);
    expect(frame()?.getAttribute('src')).toBe(
      'https://muxpad.example.ts.net/w/UNdbfqAM/t/6YjCuSQj?embed=1&theme=riso',
    );
    // No header, no dock, no composer of ours: the frame is the whole body.
    expect(host.querySelector('.chat-composer, .peer-chat-banner, .peer-chat-dock')).toBeNull();
    expect(host.querySelector('.peer-chat')?.children.length).toBe(1);
    expect(document.title).toBe('New chat · Trayo');
    root.unmount();
  });

  it('a theme switch here re-tells the frame (a new document in the new theme)', async () => {
    const { PeerChatView } = await import('./PeerChatView');
    const root = await mount(<PeerChatView />);
    const before = frame();
    await act(async () => {
      document.documentElement.dataset.theme = 'memphis';
    });
    await settle();
    expect(frame()?.getAttribute('src')).toMatch(/[?&]theme=memphis$/);
    expect(frame()).not.toBe(before);
    root.unmount();
  });

  it('publishes the peer’s own name for the phone header, verbatim', async () => {
    const { PeerChatView } = await import('./PeerChatView');
    const { openPeerChatTitle } = await import('../lib/peers');
    const root = await mount(<PeerChatView />);
    expect(openPeerChatTitle()).toBe('New chat');
    root.unmount();
    expect(openPeerChatTitle()).toBe('');
  });

  it('without the peer’s web address it says where to add it, and frames nothing', async () => {
    PEERS = [{ id: 'team', label: 'Trayo', webUrl: null }];
    const { PeerChatView } = await import('./PeerChatView');
    const root = await mount(<PeerChatView />);
    expect(frame()).toBeNull();
    expect(host.textContent).toMatch(/Add Trayo’s web address in Settings → Other muxpads/);
    root.unmount();
  });

  it('a chat the peer no longer lists is said as such', async () => {
    RAIL = { ...BASE_RAIL, tabs: { w0: [], w1: [] } };
    const { PeerChatView } = await import('./PeerChatView');
    const root = await mount(<PeerChatView />);
    expect(frame()).toBeNull();
    expect(host.textContent).toMatch(/isn’t on Trayo any more/);
    root.unmount();
  });

  it('refetches the rail when navigating to a newly created tab on the same peer', async () => {
    const { PeerChatView } = await import('./PeerChatView');
    const root = await mount(<PeerChatView />);
    expect(frame()?.getAttribute('src')).toContain('/t/6YjCuSQj?');
    // Peer now has a brand-new tab; navigating to it on the same peerId must
    // refetch instead of falsely declaring it deleted from the stale rail.
    RAIL = {
      ...BASE_RAIL,
      tabs: {
        ...BASE_RAIL.tabs,
        w1: [...BASE_RAIL.tabs.w1, tab('t-new', 'newSlug', 'Brand new')],
      },
    };
    PARAMS = { peerId: 'team', tabId: 't-new' };
    await act(async () => root.render(<PeerChatView />));
    await settle();
    expect(frame()?.getAttribute('src')).toBe(
      'https://muxpad.example.ts.net/w/UNdbfqAM/t/newSlug?embed=1&theme=riso',
    );
    root.unmount();
  });

  it('reloads when Settings adds a missing web address via PEERS_CHANGED_EVENT', async () => {
    PEERS = [{ id: 'team', label: 'Trayo', webUrl: null }];
    const { PeerChatView } = await import('./PeerChatView');
    const { announcePeersChanged } = await import('../lib/peers');
    const root = await mount(<PeerChatView />);
    expect(frame()).toBeNull();
    PEERS = [{ id: 'team', label: 'Trayo', webUrl: 'https://muxpad.example.ts.net/w/x?pane=1' }];
    await act(async () => announcePeersChanged());
    await settle();
    expect(frame()?.getAttribute('src')).toBe(
      'https://muxpad.example.ts.net/w/UNdbfqAM/t/6YjCuSQj?embed=1&theme=riso',
    );
    root.unmount();
  });

  it('finishes a pending settings refresh when navigating to a cached chat', async () => {
    const { PeerChatView } = await import('./PeerChatView');
    const { announcePeersChanged } = await import('../lib/peers');
    const root = await mount(<PeerChatView />);
    const oldPeers = PEERS;
    PEERS = [{ id: 'team', label: 'Trayo', webUrl: 'https://new.example.ts.net' }];
    let finishRefresh!: (res: Response) => void;
    vi.mocked(fetch).mockReturnValueOnce(
      new Promise<Response>((resolve) => {
        finishRefresh = resolve;
      }),
    );
    await act(async () => announcePeersChanged());
    PARAMS = { peerId: 'team', tabId: 't-2' };
    await act(async () => root.render(<PeerChatView />));
    await settle();
    await act(async () => finishRefresh(Response.json({ peers: oldPeers })));
    expect(frame()?.getAttribute('src')).toMatch(
      /^https:\/\/new\.example\.ts\.net\/w\/.+\/t\/aaa\?/,
    );
    await act(async () => root.unmount());
  });
});
