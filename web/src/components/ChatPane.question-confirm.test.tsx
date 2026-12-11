import type { PaneSpec } from '@muxpad/shared';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ShellPaneBody } from './ShellPaneBody';

/**
 * A QUESTION CARD LEAVES ONLY WHEN THE SERVER SAYS IT IS SETTLED — through
 * the REAL ChatPane, on every path that used to remove it on click.
 *
 * 34fe76df fixed this for Dismiss. The review found the same bug alive in the
 * chat's own Answer path: the card was dropped locally, so an answer lost on
 * the way (a socket blip, or a runner that ignored an earlier dismiss) left
 * the worker blocked with nothing on screen to retry from until a reload.
 */
vi.mock('@tanstack/react-router', async (original) => ({
  ...(await original<object>()),
  useNavigate: () => () => {},
}));
vi.mock('./XtermPane', () => ({ XtermPane: () => null }));

class Socket {
  static instances: Socket[] = [];
  readyState = 0;
  sent: Array<Record<string, unknown>> = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(public url: string) {
    Socket.instances.push(this);
  }
  close() {
    this.readyState = 3;
  }
  send(data: string) {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }
  addEventListener() {}
  removeEventListener() {}
}

let root: ReturnType<typeof createRoot> | null = null;
let host: HTMLDivElement | null = null;
afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  host?.remove();
  root = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const QS = [
  {
    question: 'Which database?',
    header: 'DB',
    multiSelect: false,
    options: [{ label: 'Postgres' }, { label: 'SQLite' }],
  },
];

async function mount() {
  Socket.instances = [];
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('WebSocket', Object.assign(Socket, { OPEN: 1, CONNECTING: 0, CLOSING: 2 }));
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  for (const name of ['ResizeObserver', 'IntersectionObserver'])
    vi.stubGlobal(
      name,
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
  const pane = {
    id: 'root-pane',
    tab_id: 'root-tab',
    kind: 'shell',
    face: 'chat',
    mode: 'chat',
    startup_cmd: 'muxpad agent --mode chat',
  } as PaneSpec;
  await act(async () => root?.render(<ShellPaneBody pane={pane} onExit={() => {}} paneActive />));
  const sock = Socket.instances.find((s) => s.url.endsWith('/ws/chat/root-pane'));
  if (!sock) throw new Error('no chat socket');
  const frame = (f: Record<string, unknown>) =>
    act(async () => sock.onmessage?.({ data: JSON.stringify(f) }));
  await act(async () => {
    sock.readyState = 1;
    sock.onopen?.();
  });
  await frame({
    t: 'session',
    mode: 'chat',
    hasMessages: true,
    turnRunning: true,
    session: { current_sid: 's', writer: 'runner', view_mode: 'chat', assistant: 'claude' },
  });
  const el = host;
  return {
    sock,
    frame,
    cards: () => el.querySelectorAll('.chat-question'),
    click: (sel: string) => act(async () => (el.querySelector(sel) as HTMLButtonElement).click()),
  };
}

describe('the chat’s OWN question', () => {
  it('answering keeps the card until question-done', async () => {
    const h = await mount();
    await h.frame({ t: 'question', qid: 'q1', questions: QS });
    expect(h.cards()).toHaveLength(1);
    await h.click('.chat-question-option'); // single-select: answers on tap
    expect(h.sock.sent).toContainEqual({
      t: 'answer',
      qid: 'q1',
      answers: [{ question: 'Which database?', answers: ['Postgres'] }],
    });
    // No confirmation yet — the worker may never have got it. Still there.
    expect(h.cards()).toHaveLength(1);
    expect(h.cards()[0]?.getAttribute('aria-busy')).toBe('true');
    await h.frame({ t: 'question-done', qid: 'q1' });
    expect(h.cards()).toHaveLength(0);
  });

  it('dismissing keeps the card until question-done', async () => {
    const h = await mount();
    await h.frame({ t: 'question', qid: 'q1', questions: QS });
    await h.click('.chat-question-dismiss');
    expect(h.sock.sent).toContainEqual({ t: 'dismiss', qid: 'q1' });
    expect(h.cards()).toHaveLength(1);
    await h.frame({ t: 'question-done', qid: 'q1' });
    expect(h.cards()).toHaveLength(0);
  });
});

describe('a SUB-CHAT’s question routed here', () => {
  const routed = {
    t: 'worker-question',
    qid: 'q9',
    questions: QS,
    from: { paneId: 'worker-pane', tabId: 'worker-tab', name: 'schema worker' },
  };

  it('dismissing with no worker-question-done leaves the card present', async () => {
    const h = await mount();
    await h.frame(routed);
    expect(h.cards()).toHaveLength(1);
    await h.click('.chat-question-dismiss');
    expect(h.sock.sent).toContainEqual({ t: 'dismiss', qid: 'q9', pane: 'worker-pane' });
    expect(h.cards()).toHaveLength(1);
    await h.frame({ t: 'worker-question-done', qid: 'q9', paneId: 'worker-pane' });
    expect(h.cards()).toHaveLength(0);
  });

  it('answering keeps it until confirmed, too', async () => {
    const h = await mount();
    await h.frame(routed);
    await h.click('.chat-question-option');
    expect(h.sock.sent).toContainEqual({
      t: 'answer',
      qid: 'q9',
      pane: 'worker-pane',
      answers: [{ question: 'Which database?', answers: ['Postgres'] }],
    });
    expect(h.cards()).toHaveLength(1);
  });
});
