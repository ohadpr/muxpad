import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MyClaude, OwnedAccount } from '../lib/claude-onboarding';

const api = vi.hoisted(() => ({
  fetchMyClaude: vi.fn(),
  markWelcomed: vi.fn(async () => ({})),
  dismissPrompt: vi.fn(async () => ({})),
  startConnect: vi.fn(async (_id?: string) => ({
    id: 's1',
    url: 'https://claude.ai/oauth/authorize?x',
  })),
  submitCode: vi.fn(),
  cancelConnect: vi.fn(async () => ({})),
}));
vi.mock('../lib/claude-onboarding', async (orig) => ({
  ...(await orig<typeof import('../lib/claude-onboarding')>()),
  ...api,
}));

const { ClaudeOnboarding, ClaudeAccountsSection } = await import('./ClaudeOnboarding');
const { openClaudeConnect } = await import('../lib/claude-onboarding');

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// jsdom has <dialog> but not its modal methods.
HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
  this.open = true;
};
HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
  this.open = false;
};

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
async function mount(state: MyClaude, el = <ClaudeOnboarding />) {
  api.fetchMyClaude.mockResolvedValue(state);
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => root.render(el));
}
const click = async (sel: string, text?: string) => {
  const el = [...host.querySelectorAll<HTMLElement>(sel)].find(
    (e) => !text || e.textContent?.includes(text),
  );
  if (!el) throw new Error(`no ${sel} ${text ?? ''}`);
  await act(async () => el.click());
};
const acct = (id: string, label: string, state: OwnedAccount['health']['state']): OwnedAccount => ({
  id,
  label,
  health:
    state === 'signed_out'
      ? { state, since: 1, retrying: false }
      : state === 'full'
        ? { state, until: 9e12, reason: 'x' }
        : state === 'disabled'
          ? { state }
          : { state: 'ok' },
  usage: [],
});
const fresh: MyClaude = {
  enabled: true,
  onboarded: false,
  accounts: [],
  needs: null,
  prompt: null,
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

describe('the welcome suggests, never requires', () => {
  it('says what muxpad is, why a subscription helps, and that it is optional', async () => {
    await mount(fresh);
    const text = host.textContent ?? '';
    expect(text).toContain('Welcome to muxpad');
    expect(text).toContain('visible to the team by default');
    expect(text).toContain('make any chat private');
    expect(text).toContain('Optional');
    expect(text).toMatch(/more capacity/);
    expect(text).toMatch(/usage limit the pool moves new work to the next/);
    expect(text).toMatch(/You don’t need to/);
    expect(text).toContain('Settings → General → Claude subscriptions');
  });

  it('Skip is a real button, the same kind and size as the other choice', async () => {
    await mount(fresh);
    const choice = host.querySelector('.claude-onb-choice');
    const buttons = [...(choice?.querySelectorAll('button') ?? [])];
    expect(buttons.map((b) => b.textContent)).toEqual(['Skip', 'Add my subscription']);
  });

  it('skipping leaves a working muxpad and NO reminder — ever', async () => {
    await mount(fresh);
    api.fetchMyClaude.mockResolvedValue({ ...fresh, onboarded: true });
    await click('button', 'Skip');
    expect(api.markWelcomed).toHaveBeenCalledTimes(1);
    expect(host.querySelector('dialog')).toBeNull();
    expect(host.querySelector('.claude-banner')).toBeNull();
    expect(host.innerHTML).toBe('');
  });
});

describe('the one reminder', () => {
  it('a subscription I connected was signed out: Reconnect names it; dismiss hides it', async () => {
    await mount({
      enabled: true,
      onboarded: true,
      accounts: [acct('a', 'Alice', 'ok'), acct('a-2', 'Alice (2)', 'signed_out')],
      needs: 'signed_out',
      prompt: 'signed_out',
    });
    expect(host.querySelector('.claude-banner')?.textContent).toContain('“Alice (2)”');
    await click('.claude-banner-action');
    expect(host.textContent).toContain('Reconnect “Alice (2)”');
    await click('button', 'Start');
    expect(api.startConnect).toHaveBeenLastCalledWith('a-2');
  });

  it('dismissing it hides it', async () => {
    await mount({
      enabled: true,
      onboarded: true,
      accounts: [acct('a', 'Alice', 'signed_out')],
      needs: 'signed_out',
      prompt: 'signed_out',
    });
    api.fetchMyClaude.mockResolvedValue({
      enabled: true,
      onboarded: true,
      accounts: [],
      prompt: null,
    });
    await click('.claude-banner-dismiss');
    expect(api.dismissPrompt).toHaveBeenCalledTimes(1);
    expect(host.querySelector('.claude-banner')).toBeNull();
  });

  it('healthy, or merely full, shows nothing', async () => {
    await mount({
      enabled: true,
      onboarded: true,
      accounts: [acct('a', 'Alice', 'full')],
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
});

describe('connecting', () => {
  it('the sign-in link, then the pasted code, then done', async () => {
    await mount({ ...fresh, onboarded: true });
    await act(async () => openClaudeConnect());
    await click('button', 'Start');
    expect(api.startConnect).toHaveBeenLastCalledWith(undefined);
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
    expect(host.querySelector('.claude-onb-link')).not.toBeNull();

    api.submitCode.mockResolvedValueOnce({ ok: true, account: { id: 'alice', label: 'Alice' } });
    await type('abcdefgh#ijklmnop');
    await click('button[type="submit"]');
    expect(api.submitCode).toHaveBeenLastCalledWith('s1', 'abcdefgh#ijklmnop');
    expect(host.textContent).toContain('Connected');
    expect(host.textContent).toContain('“Alice”');
  });

  it('someone who already added one is offered ANOTHER, with a different account', async () => {
    await mount({
      enabled: true,
      onboarded: true,
      accounts: [acct('a', 'Ohad', 'ok'), acct('a-2', 'Ohad (2)', 'ok')],
      prompt: null,
    });
    await act(async () => openClaudeConnect());
    expect(host.textContent).toContain('Add another Claude subscription');
    expect(host.textContent).toMatch(/different Claude account from the 2 you already added/);
  });
});

describe('Settings → Claude subscriptions', () => {
  it('lists every subscription I added, with Reconnect only where it is needed', async () => {
    await mount(
      {
        enabled: true,
        onboarded: true,
        accounts: [
          acct('a', 'Ohad', 'ok'),
          acct('a-2', 'Ohad (2)', 'full'),
          acct('a-3', 'Ohad (3)', 'signed_out'),
        ],
        prompt: 'signed_out',
      },
      <ClaudeAccountsSection />,
    );
    const rows = [...host.querySelectorAll('.settings-claude-list li')];
    expect(rows.map((r) => r.getAttribute('data-state'))).toEqual(['ok', 'full', 'signed_out']);
    expect(rows.filter((r) => r.querySelector('button')).length).toBe(1);
    expect(host.textContent).toContain('Add another subscription');
  });

  it('someone who skipped finds it here, as an option and not a problem', async () => {
    await mount({ ...fresh, onboarded: true }, <ClaudeAccountsSection />);
    expect(host.textContent).toContain('Optional.');
    expect(host.textContent).toContain('Add a subscription');
    expect(host.textContent).not.toMatch(/not connected|missing|needs/i);
  });
});
