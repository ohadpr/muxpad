import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { ChatPane } from './ChatPane';

vi.mock('@tanstack/react-router', async (original) => ({
  ...(await original<object>()),
  useNavigate: () => () => {},
}));
vi.mock('./SlackApprovalAlert', () => ({ SlackApprovalAlert: () => null }));

/**
 * A ROW THAT TAKES OVER FROM ONE ALREADY ON SCREEN DOES NOT ARRIVE AGAIN.
 *
 * `.chat-turn` carried `chat-rise` (opacity 0 -> 1, 6px up, 260 ms) on EVERY
 * mount. Almost no committed row mounts from nothing, though: the user's line
 * replaces its optimistic echo, the assistant's prose replaces the streamed
 * preview it was typed into, a lone tool row is replaced by the group it
 * becomes when a second call lands, and on open the whole history mounts at
 * once. Each of those blanked text the reader was looking at and faded it back
 * in — the message you just sent blinked the moment it was saved.
 *
 * The rise belongs to the stand-ins, which are the things that genuinely
 * appear: the echo, the live row, the queue. jsdom cascades real stylesheets
 * into getComputedStyle, so this reads the shipped CSS, not a copy of it.
 */
const CSS = readFileSync(join(import.meta.dirname, 'ChatPane.css'), 'utf8');
beforeAll(() => {
  const style = document.createElement('style');
  // jsdom's CSS parser drops @media blocks wholesale, which is what we want:
  // the reduced-motion override must not be what makes this pass.
  style.textContent = CSS;
  document.head.appendChild(style);
});
const rises = (el: Element | null) => {
  expect(el).not.toBeNull();
  const cs = getComputedStyle(el as Element);
  return `${cs.getPropertyValue('animation')} ${cs.getPropertyValue('animation-name')}`.includes(
    'chat-rise',
  );
};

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
let root: ReturnType<typeof createRoot> | undefined;
let host: HTMLDivElement;
afterEach(async () => {
  await act(async () => root?.unmount());
  host?.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
async function setup() {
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
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () =>
    root!.render(<ChatPane paneId="rise-pane" tabId="rise-tab" active agentNative />),
  );
  const socket = Socket.instances.find((s) => s.url.endsWith('/ws/chat/rise-pane'))!;
  await act(async () => {
    socket.readyState = Socket.OPEN;
    socket.onopen?.();
    socket.frame({
      t: 'session',
      mode: 'agent',
      hasMessages: true,
      turnRunning: false,
      session: {
        current_sid: 'session',
        writer: 'runner',
        view_mode: 'agent',
        assistant: 'claude',
      },
    });
  });
  return socket;
}
const draft = () => host.querySelector<HTMLElement>('.chat-input')!;

it('the sent message does not blink when its echo is replaced by the saved row', async () => {
  const socket = await setup();
  await act(async () => {
    draft().textContent = 'hello';
    draft().dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Send"]')!.click());
  // The echo is the arrival: it rises.
  const echo = host.querySelector('.chat-turn-user');
  expect(echo?.textContent).toContain('hello');
  expect(rises(echo)).toBe(true);

  await act(async () => {
    socket.frame({ t: 'send-ack' });
    socket.frame({
      t: 'events',
      events: [{ kind: 'user', id: 'u1', ts: Date.now(), text: 'hello' }],
    });
  });
  const rows = host.querySelectorAll('.chat-turn-user');
  expect(rows).toHaveLength(1);
  expect(rows[0]!.getAttribute('data-eid')).toBe('u1');
  expect(rises(rows[0]!)).toBe(false);
});

it('streamed prose does not fade out and back in when it is committed', async () => {
  const socket = await setup();
  await act(async () => {
    socket.frame({ t: 'turn-start' });
    socket.frame({ t: 'stream', delta: 'The answer is 42.' });
  });
  const live = [...host.querySelectorAll('.chat-turn-assistant')].find((el) =>
    el.textContent?.includes('The answer is 42.'),
  );
  expect(rises(live ?? null)).toBe(true);

  await act(async () =>
    socket.frame({
      t: 'events',
      events: [{ kind: 'assistant', id: 'a1', ts: Date.now(), text: 'The answer is 42.' }],
    }),
  );
  const saved = host.querySelector('.chat-turn[data-eid="a1"]');
  expect(saved?.textContent).toContain('The answer is 42.');
  expect(rises(saved)).toBe(false);
});

it('a lone tool row that becomes a group does not re-arrive', async () => {
  const socket = await setup();
  const now = Date.now();
  await act(async () =>
    socket.frame({
      t: 'events',
      events: [
        { kind: 'user', id: 'u1', ts: now, text: 'go' },
        {
          kind: 'tool_use',
          id: 't1',
          ts: now,
          toolUseId: 'x1',
          name: 'Bash',
          input: { command: 'ls' },
        },
      ],
    }),
  );
  await act(async () =>
    socket.frame({
      t: 'events',
      events: [
        {
          kind: 'tool_use',
          id: 't2',
          ts: now + 1,
          toolUseId: 'x2',
          name: 'Bash',
          input: { command: 'pwd' },
        },
      ],
    }),
  );
  const group = host.querySelector('.chat-turn[data-eid="t1"]');
  expect(group?.querySelector('.chat-action-group')).not.toBeNull();
  expect(rises(group)).toBe(false);
});
