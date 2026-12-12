import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { ChatPane } from './ChatPane';

vi.mock('@tanstack/react-router', async (original) => ({
  ...(await original<object>()),
  useNavigate: () => () => {},
}));

class Socket {
  static instances: Socket[] = [];
  static OPEN = 1;
  static CONNECTING = 0;
  static CLOSING = 2;
  readyState = 0;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  sent: unknown[] = [];
  constructor(public url: string) {
    Socket.instances.push(this);
  }
  close() {
    this.readyState = 3;
  }
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  frame(data: unknown) {
    this.onmessage?.({ data: JSON.stringify(data) });
  }
}
const ME = {
  mode: 'tailscale',
  kind: 'user',
  admin: true,
  user: { id: 'u1', email: 'ohadpr@example.com', name: null },
};
let root: ReturnType<typeof createRoot> | undefined;
let host: HTMLDivElement;
afterEach(async () => {
  await act(async () => root?.unmount());
  host?.remove();
  vi.unstubAllGlobals();
  delete document.documentElement.dataset.team;
  vi.useRealTimers();
});
async function setup() {
  Socket.instances = [];
  document.documentElement.dataset.team = '1';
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
      json: async () =>
        url === '/api/tabs/all'
          ? { workspaces: [] }
          : url === '/api/me'
            ? ME
            : url.includes('/authors')
              ? { authors: [] }
              : [],
    })),
  );
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () =>
    root!.render(<ChatPane paneId="team-pane" tabId="team-tab" active agentNative />),
  );
  const socket = Socket.instances.find((s) => s.url.endsWith('/ws/chat/team-pane'))!;
  await act(async () => {
    socket.readyState = Socket.OPEN;
    socket.onopen?.();
    socket.frame({
      t: 'session',
      mode: 'chat',
      hasMessages: true,
      turnRunning: false,
      session: { current_sid: 'session', writer: 'runner', view_mode: 'chat', assistant: 'claude' },
    });
  });
  return socket;
}
const draft = () => host.querySelector<HTMLElement>('.chat-input')!;
async function send(text: string) {
  await act(async () => {
    draft().textContent = text;
    draft().dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Send"]')!.click());
}
/** A bubble's own words — the author label sits INSIDE it, on its top edge. */
const bubbleText = (el: Element | null) => {
  const label = el?.querySelector('.chat-author')?.textContent ?? '';
  return (el?.textContent ?? '').slice(label.length);
};
/** Every right-aligned bubble as the reader sees it: author label, then text. */
const userRows = () =>
  [...host.querySelectorAll('.chat-turn-user')].map((el) =>
    [
      el.querySelector('.chat-author')?.textContent ?? '',
      bubbleText(el.querySelector('.chat-bubble')),
    ].join('|'),
  );

// THE OWNER'S REPORT, from a team chat: "showed momentary message … not tagged
// with ui element but message itself has my name in some prefix then message
// disappeared". The server tags a person's words for the agent —
// `[from ohadpr] Test` — and the runner's turn-start carries that TAGGED text.
// The optimistic echo took it verbatim and drew it as text.

it('the echo never shows the server tag as text, and is labelled like the row that replaces it', async () => {
  const socket = await setup();
  await send('Test');
  expect(userRows()).toEqual(['ohadpr|Test']);
  await act(async () => socket.frame({ t: 'turn-start', text: '[from ohadpr] Test' }));
  expect(userRows()).toEqual(['ohadpr|Test']);
  await act(async () =>
    socket.frame({
      t: 'events',
      events: [{ kind: 'user', id: 'u-test', ts: Date.now(), text: '[from ohadpr] Test' }],
    }),
  );
  expect(userRows()).toEqual(['ohadpr|Test']);
});

it('a turn-start that lands AFTER the line does not resurrect the message as a second, raw bubble', async () => {
  // The relabel used to be a new echo: a fresh anchor taken from a list that
  // already held the real line, so it could not retire until turn-done — the
  // message twice, the raw copy then vanishing.
  const socket = await setup();
  await send('Test');
  await act(async () =>
    socket.frame({
      t: 'events',
      events: [{ kind: 'user', id: 'u-test', ts: Date.now(), text: '[from ohadpr] Test' }],
    }),
  );
  await act(async () => socket.frame({ t: 'turn-start', text: '[from ohadpr] Test' }));
  expect(userRows()).toEqual(['ohadpr|Test']);
  await act(async () => socket.frame({ t: 'turn-done', ok: true }));
  expect(userRows()).toEqual(['ohadpr|Test']);
});

it('a queued message from a teammate shows its author, not a tag', async () => {
  const socket = await setup();
  await act(async () =>
    socket.frame({ t: 'queue', items: [{ id: 'q1', text: '[from alice] look at this' }] }),
  );
  const row = host.querySelector('.chat-turn-queued')!;
  expect(row.querySelector('.chat-author')?.textContent).toBe('alice');
  expect(bubbleText(row.querySelector('.chat-bubble'))).toBe('look at this');
});

it('shows a teammate’s new turn even when its text repeats the last turn', async () => {
  const socket = await setup();
  const text = '[from alice] continue';
  await act(async () =>
    socket.frame({ t: 'events', events: [{ kind: 'user', id: 'u-first', ts: Date.now(), text }] }),
  );
  await act(async () => socket.frame({ t: 'turn-done', ok: true }));
  await act(async () => socket.frame({ t: 'turn-start', text }));
  expect(userRows()).toEqual(['alice|continue', 'alice|continue']);
});

it('keeps an accepted message visible while the runner is reconnecting', async () => {
  const socket = await setup();
  await send('Test');
  await act(async () => socket.frame({ t: 'turn-start', text: '[from ohadpr] Test' }));
  await act(async () =>
    socket.frame({
      t: 'session',
      turnRunning: false,
      runnerAttached: false,
      hasMessages: true,
      session: { current_sid: 'session', writer: 'runner', view_mode: 'chat', assistant: 'claude' },
    }),
  );
  expect(userRows()).toEqual(['ohadpr|Test']);
});

it('a tagged turn-start is evidence for the restored send it names', async () => {
  // dropRestoredText compared the TAGGED stamp with the typed text, so in a
  // team chat a late delivery never cleared the composer — inviting a resend.
  const socket = await setup();
  await send('hello');
  await act(async () => {
    socket.close();
    socket.onclose?.();
  });
  expect(draft().textContent).toBe('hello');
  await act(async () => socket.frame({ t: 'turn-start', text: '[from ohadpr] hello' }));
  expect(draft().textContent).toBe('');
});
