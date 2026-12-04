import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  KeepAliveTabContext,
  __resetKeepAlive,
  registerTab,
  touchTab,
  useKeptTabs,
} from '../lib/tab-keepalive';
import { ChatPane } from './ChatPane';

vi.mock('@tanstack/react-router', async (original) => ({
  ...(await original<object>()),
  useNavigate: () => () => {},
}));
vi.mock('./SlackApprovalAlert', () => ({ SlackApprovalAlert: () => null }));

class Socket {
  static instances: Socket[] = [];
  static OPEN = 1;
  readyState = 0;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  constructor(public url: string) {
    Socket.instances.push(this);
  }
  close() {
    this.readyState = 3;
  }
  send() {}
  frame(data: unknown) {
    this.onmessage?.({ data: JSON.stringify(data) });
  }
}

let root: ReturnType<typeof createRoot> | undefined;
let host: HTMLDivElement;
let latestKept: ReadonlySet<string> = new Set();

function KeptObserver() {
  latestKept = useKeptTabs();
  return null;
}

beforeEach(() => {
  __resetKeepAlive();
  localStorage.clear();
  localStorage.setItem('muxpad.keepAliveChats', '1');
});

afterEach(async () => {
  await act(async () => root?.unmount());
  host?.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('ChatPane keep-alive history hold', () => {
  it('does NOT hold history when anchored on a live message, and DOES hold when anchored on an older paged-in row', async () => {
    Socket.instances = [];
    vi.useFakeTimers();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('WebSocket', Socket);
    vi.stubGlobal('matchMedia', () => ({
      matches: false,
      addEventListener() {},
      removeEventListener() {},
    }));
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => ({
        ok: true,
        json: async () => (url === '/api/tabs/all' ? { workspaces: [] } : []),
      })),
    );

    registerTab('tab-chat');
    touchTab('tab-chat');

    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(
        <KeepAliveTabContext.Provider value="tab-chat">
          <KeptObserver />
          <ChatPane paneId="p-hist" tabId="tab-chat" active agentNative />
        </KeepAliveTabContext.Provider>,
      );
    });

    const scrollEl = host.querySelector('.chat-scroll') as HTMLElement;
    expect(scrollEl).toBeTruthy();
    Object.defineProperty(scrollEl, 'clientHeight', { value: 400, configurable: true });
    Object.defineProperty(scrollEl, 'scrollHeight', { value: 1200, configurable: true });
    Object.defineProperty(scrollEl, 'scrollTop', {
      value: 800,
      writable: true,
      configurable: true,
    });
    scrollEl.getBoundingClientRect = () =>
      ({ top: 0, bottom: 400, left: 0, right: 600, width: 600, height: 400 }) as DOMRect;

    const socket = Socket.instances.find((s) => s.url.endsWith('/ws/chat/p-hist'))!;
    await act(async () => {
      socket.readyState = Socket.OPEN;
      socket.onopen?.();
      socket.frame({
        t: 'session',
        mode: 'agent',
        hasMessages: true,
        turnRunning: false,
        session: { pane_id: 'p-hist', current_sid: 'sid-1', assistant: 'claude' },
      });
      socket.frame({
        t: 'events',
        phase: 'history',
        events: [{ kind: 'user', id: 'open-1', ts: 100, text: 'opening prompt' }],
      });
      // A live message arrives after connect (NOT paged-in older history).
      socket.frame({
        t: 'events',
        phase: 'live',
        events: [{ kind: 'assistant', id: 'live-1', ts: 200, text: 'live reply' }],
      });
    });
    expect(scrollEl.querySelector('[data-eid="live-1"]')).toBeTruthy();

    const positionRows = (topId: string) => {
      const rows = [...scrollEl.querySelectorAll<HTMLElement>('[data-eid]')];
      const targetIdx = rows.findIndex((r) => r.getAttribute('data-eid') === topId);
      expect(targetIdx).toBeGreaterThanOrEqual(0);
      rows.forEach((row, i) => {
        const y = i < targetIdx ? -200 + i * 40 : i === targetIdx ? 20 : 200 + i * 40;
        row.getBoundingClientRect = () =>
          ({ top: y, bottom: y + 40, left: 0, right: 600, width: 600, height: 40 }) as DOMRect;
      });
    };

    // Anchor on `live-1` (scrolled up from bottom, never paged older history).
    scrollEl.scrollTop = 200;
    positionRows('live-1');
    await act(async () => {
      scrollEl.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true }));
      scrollEl.dispatchEvent(new Event('scroll'));
      vi.advanceTimersByTime(500);
    });

    // Touching another tab with cap=1 MUST evict `tab-chat` — live messages must NOT hold `'history'`.
    await act(async () => {
      registerTab('tab-other');
      touchTab('tab-other');
    });
    expect(latestKept.has('tab-chat')).toBe(false);

    // Bring `tab-chat` back to front, let motion settle, page in an older message, and anchor on `older-1`.
    await act(async () => {
      touchTab('tab-chat');
      vi.advanceTimersByTime(500);
      socket.frame({
        t: 'events',
        phase: 'older',
        events: [{ kind: 'user', id: 'older-1', ts: 50, text: 'ancient prompt' }],
      });
    });
    scrollEl.scrollTop = 100;
    positionRows('older-1');
    await act(async () => {
      scrollEl.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true }));
      scrollEl.dispatchEvent(new Event('scroll'));
      vi.advanceTimersByTime(500);
    });

    // Now touching another tab with cap=1 MUST keep `tab-chat` mounted via the `'history'` hold.
    await act(async () => {
      touchTab('tab-other');
    });
    expect(latestKept.has('tab-chat')).toBe(true);
  });
});
