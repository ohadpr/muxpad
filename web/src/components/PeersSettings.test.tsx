import { type ReactNode, act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const CALLS: { url: string; method: string; body: unknown }[] = [];
let SETTINGS: unknown;

function respond(url: string, method: string, body: unknown): [number, unknown] {
  CALLS.push({ url, method, body });
  if (url === '/api/peers/settings') return [200, SETTINGS];
  if (url === '/api/peers/check' && (body as { id?: string }).id === 'team')
    return [
      200,
      {
        identity: { login: 'me@x.io', role: 'admin' },
        checks: [
          {
            id: 'reach',
            question: 'Does it answer, and who does it say you are?',
            state: 'ok',
            found: 'reachable in 12 ms — it knows you as me@x.io (admin there)',
          },
        ],
      },
    ];
  if (url === '/api/peers' && method === 'POST')
    return [
      400,
      {
        error: {
          code: 'invalid_request',
          message: 'The url is refused: 10.0.0.1 is not on the tailnet.',
        },
      },
    ];
  return [404, { error: { message: 'nope' } }];
}

let host: HTMLDivElement;
beforeEach(() => {
  CALLS.length = 0;
  SETTINGS = {
    path: '/home/me/.muxpad/peers.json',
    file: 'ok',
    peers: [{ id: 'team', label: 'Team', url: 'http://100.64.0.10:7830', webUrl: null }],
    ignored: [{ id: 'old', why: 'example.com is not on the tailnet' }],
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      const [status, body] = respond(
        String(input),
        method,
        init?.body ? JSON.parse(String(init.body)) : null,
      );
      return new Response(JSON.stringify(body), {
        status,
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
  for (let i = 0; i < 6; i++) await act(async () => await new Promise((r) => setTimeout(r, 0)));
};
async function mount(node: ReactNode) {
  const root = createRoot(host);
  await act(async () => root.render(node));
  await settle();
  return root;
}
const setInput = (el: HTMLInputElement, value: string) => {
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  set?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
};

describe('Settings → Other muxpads', () => {
  it('lists peers and DIALS each one on open — who you are there, not "saved"', async () => {
    const { PeersSettings } = await import('./PeersSettings');
    const root = await mount(<PeersSettings active />);
    expect(
      CALLS.some((c) => c.url === '/api/peers/check' && (c.body as { id: string }).id === 'team'),
    ).toBe(true);
    expect(host.textContent).toContain('http://100.64.0.10:7830');
    expect(host.textContent).toContain('it knows you as me@x.io');
    expect(host.querySelector('.install-summary')?.textContent).toBe('ok');
    // Hand-written entries the rail ignores are shown with why.
    expect(host.textContent).toContain('example.com is not on the tailnet');
    root.unmount();
  });

  it('a refused url shows the server’s reason, and nothing is announced as saved', async () => {
    const { PeersSettings } = await import('./PeersSettings');
    const root = await mount(<PeersSettings active />);
    const add = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Add a muxpad…');
    await act(async () => add?.click());
    const inputs = host.querySelectorAll<HTMLInputElement>('form input');
    await act(async () => {
      setInput(inputs[0] as HTMLInputElement, 'Team 2');
      setInput(inputs[1] as HTMLInputElement, 'http://10.0.0.1:7830');
    });
    const save = [...host.querySelectorAll('form button')].find(
      (b) => b.textContent === 'Save',
    ) as HTMLButtonElement;
    await act(async () => save.click());
    await settle();
    expect(CALLS.find((c) => c.method === 'POST' && c.url === '/api/peers')?.body).toEqual({
      label: 'Team 2',
      url: 'http://10.0.0.1:7830',
      webUrl: null,
    });
    expect(host.querySelector('form .install-error')?.textContent).toMatch(/not on the tailnet/);
    root.unmount();
  });

  it('remove asks once more before it goes', async () => {
    const { PeersSettings } = await import('./PeersSettings');
    const root = await mount(<PeersSettings active />);
    const first = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Remove…');
    await act(async () => first?.click());
    expect(CALLS.some((c) => c.method === 'DELETE')).toBe(false);
    expect(
      [...host.querySelectorAll('button')].some(
        (b) => b.textContent === 'Remove Team from the rail',
      ),
    ).toBe(true);
    root.unmount();
  });
});
