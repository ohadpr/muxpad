import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SecretRequestCard, type SecretRequestView } from './SecretRequestCard';

/**
 * ── WHAT THIS CARD IS FOR ───────────────────────────────────────────────
 *
 * An agent that needs an API key used to say "paste it here", and the key
 * went into a transcript this machine keeps forever. This is the replacement,
 * so the assertions are about the two things that make it a replacement: the
 * value is typed into a PASSWORD field, and it goes to the server rather than
 * into the conversation.
 */
const request: SecretRequestView = {
  id: 'req-1',
  pane: 'p1',
  name: 'OPENAI_KEY',
  why: 'to call the API for the research job',
  state: 'pending',
};

let host: HTMLDivElement;
let calls: Array<{ url: string; body: Record<string, unknown> }>;

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  calls = [];
  globalThis.fetch = vi.fn(async (url: unknown, init?: RequestInit) => {
    calls.push({ url: String(url), body: JSON.parse(String(init?.body ?? '{}')) });
    return new Response(JSON.stringify({ ...request, state: 'saved' }), {
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;
});
afterEach(() => {
  host.remove();
  vi.restoreAllMocks();
});

async function mount(onDone = () => {}) {
  await act(async () => {
    createRoot(host).render(<SecretRequestCard request={request} onDone={onDone} />);
  });
  return {
    value: host.querySelector('input[type="password"]') as HTMLInputElement,
    note: host.querySelector('.secret-ask__input--note') as HTMLInputElement,
    save: [...host.querySelectorAll('button')].find(
      (b) => b.textContent === 'Save',
    ) as HTMLButtonElement,
    decline: [...host.querySelectorAll('button')].find(
      (b) => b.textContent === 'Not now',
    ) as HTMLButtonElement,
  };
}

async function type(el: HTMLInputElement, text: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  await act(async () => {
    setter?.call(el, text);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

it('takes the value in a PASSWORD field, never a text one', async () => {
  // Not cosmetic: it keeps the key out of the accessibility tree, lets the
  // password manager fill it, and stops it being the one thing legible in a
  // screen share of a chat.
  const el = await mount();
  expect(el.value).not.toBeNull();
  expect(el.value.getAttribute('autocomplete')).toBe('off');
});

it('says what it is for, and which name it will be saved under', async () => {
  await mount();
  expect(host.textContent).toContain('OPENAI_KEY');
  expect(host.textContent).toContain('to call the API for the research job');
});

it('sends the value to the SERVER — not into the conversation', async () => {
  const el = await mount();
  await type(el.value, 'sk-the-real-key');
  await type(el.note, 'research account');
  await act(async () => el.save.click());
  expect(calls).toHaveLength(1);
  expect(calls[0]?.url).toBe('/api/secrets/requests/req-1');
  expect(calls[0]?.body).toEqual({ value: 'sk-the-real-key', note: 'research account' });
});

it('clears the field once it is saved — the one bit of state here is the secret', async () => {
  const el = await mount();
  await type(el.value, 'sk-the-real-key');
  await act(async () => el.save.click());
  expect(el.value.value).toBe('');
});

it('cannot save an empty value — that is a decline wearing the wrong button', async () => {
  const el = await mount();
  expect(el.save.disabled).toBe(true);
  await type(el.value, 'x');
  expect(el.save.disabled).toBe(false);
});

it('declining sends a decline and no value at all', async () => {
  const el = await mount();
  await type(el.value, 'typed-then-thought-better');
  await act(async () => el.decline.click());
  expect(calls[0]?.body).toEqual({ decline: true });
  expect(JSON.stringify(calls)).not.toContain('thought-better');
});

it('says so when the server refuses, instead of looking saved', async () => {
  globalThis.fetch = vi.fn(
    async () =>
      new Response(JSON.stringify({ error: { message: 'that request is no longer waiting' } }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      }),
  ) as unknown as typeof fetch;
  let done = 0;
  const el = await mount(() => {
    done += 1;
  });
  await type(el.value, 'sk-too-late');
  await act(async () => el.save.click());
  expect(host.textContent).toContain('no longer waiting');
  expect(done, 'a refused save must not be treated as finished').toBe(0);
});
