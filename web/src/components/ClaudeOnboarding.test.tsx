import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MyClaude } from '../lib/claude-onboarding';

const api = vi.hoisted(() => ({
  fetchMyClaude: vi.fn(),
  markWelcomed: vi.fn(async () => ({})),
  dismissPrompt: vi.fn(async () => ({})),
  startConnect: vi.fn(async () => ({ id: 's1', url: 'https://claude.ai/oauth/authorize?x' })),
  submitCode: vi.fn(),
  cancelConnect: vi.fn(async () => ({})),
}));
vi.mock('../lib/claude-onboarding', async (orig) => ({
  ...(await orig<typeof import('../lib/claude-onboarding')>()),
  ...api,
}));

const { ClaudeOnboarding } = await import('./ClaudeOnboarding');
const { openClaudeConnect } = await import('../lib/claude-onboarding');

// jsdom has <dialog> but not its modal methods.
HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
  this.open = true;
};
HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
  this.open = false;
};

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
async function mount(state: MyClaude) {
  api.fetchMyClaude.mockResolvedValue(state);
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => root.render(<ClaudeOnboarding />));
}
const click = async (sel: string, text?: string) => {
  const el = [...host.querySelectorAll<HTMLElement>(sel)].find(
    (e) => !text || e.textContent?.includes(text),
  );
  if (!el) throw new Error(`no ${sel} ${text ?? ''}`);
  await act(async () => el.click());
};

beforeEach(() => {
  document.documentElement.dataset.team = '1';
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  delete document.documentElement.dataset.team;
  vi.clearAllMocks();
});

describe('team onboarding', () => {
  it('first sight opens the welcome, which says what muxpad is and what skipping means', async () => {
    await mount({
      enabled: true,
      onboarded: false,
      account: null,
      needs: 'never_connected',
      prompt: 'never_connected',
    });
    const text = host.textContent ?? '';
    expect(text).toContain('Welcome to muxpad');
    expect(text).toContain('visible to the team by default');
    expect(text).toContain('make any chat private');
    expect(text).toContain('Claude subscription');
    expect(text).toMatch(/If you skip/);
  });

  it('skipping records the welcome as seen and leaves the reminder up', async () => {
    await mount({
      enabled: true,
      onboarded: false,
      account: null,
      needs: 'never_connected',
      prompt: 'never_connected',
    });
    api.fetchMyClaude.mockResolvedValue({
      enabled: true,
      onboarded: true,
      account: null,
      needs: 'never_connected',
      prompt: 'never_connected',
    });
    await click('button', 'Skip for now');
    expect(api.markWelcomed).toHaveBeenCalledTimes(1);
    expect(host.querySelector('dialog')).toBeNull();
    expect(host.querySelector('.claude-banner')?.textContent).toContain(
      'isn’t in the team pool yet',
    );
  });

  it('a signed-out account asks to reconnect; dismiss hides it', async () => {
    await mount({
      enabled: true,
      onboarded: true,
      account: {
        id: 'a',
        label: 'Alice',
        health: { state: 'signed_out', since: 1, retrying: false },
        usage: [],
      },
      needs: 'signed_out',
      prompt: 'signed_out',
    });
    expect(host.querySelector('.claude-banner')?.textContent).toContain('Reconnect');
    api.fetchMyClaude.mockResolvedValue({
      enabled: true,
      onboarded: true,
      needs: 'signed_out',
      prompt: null,
    });
    await click('.claude-banner-dismiss');
    expect(api.dismissPrompt).toHaveBeenCalledTimes(1);
    expect(host.querySelector('.claude-banner')).toBeNull();
  });

  it('a connected, healthy (or merely full) account shows nothing', async () => {
    await mount({
      enabled: true,
      onboarded: true,
      account: {
        id: 'a',
        label: 'Alice',
        health: { state: 'full', until: 9e12, reason: 'x' },
        usage: [],
      },
      needs: null,
      prompt: null,
    });
    expect(host.innerHTML).toBe('');
  });

  it('a personal install renders nothing and asks nothing', async () => {
    delete document.documentElement.dataset.team;
    await mount({ enabled: false });
    expect(api.fetchMyClaude).not.toHaveBeenCalled();
    expect(host.innerHTML).toBe('');
  });

  it('connect: the sign-in link, then the pasted code, then done', async () => {
    await mount({
      enabled: true,
      onboarded: true,
      account: null,
      needs: 'never_connected',
      prompt: null,
    });
    await act(async () => openClaudeConnect());
    await click('button', 'Start');
    const link = host.querySelector<HTMLAnchorElement>('.claude-onb-link');
    expect(link?.href).toBe('https://claude.ai/oauth/authorize?x');
    expect(link?.target).toBe('_blank');

    api.submitCode.mockResolvedValueOnce({
      ok: false,
      error: 'That doesn’t look like the whole code.',
      retry: true,
    });
    const input = host.querySelector<HTMLInputElement>(
      'input[aria-label="Authorization code"]',
    ) as HTMLInputElement;
    const type = async (v: string) =>
      act(async () => {
        const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
        set?.call(input, v);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
    await type('nohash');
    await click('button[type="submit"]');
    expect(host.querySelector('.claude-onb-error')?.textContent).toContain('whole code');
    // Still on the code step, so the person can paste again.
    expect(host.querySelector('.claude-onb-link')).not.toBeNull();

    api.submitCode.mockResolvedValueOnce({ ok: true, account: { id: 'alice', label: 'Alice' } });
    await type('abcdefgh#ijklmnop');
    await click('button[type="submit"]');
    expect(api.submitCode).toHaveBeenLastCalledWith('s1', 'abcdefgh#ijklmnop');
    expect(host.textContent).toContain('Connected');
    expect(host.textContent).toContain('“Alice”');
  });
});
