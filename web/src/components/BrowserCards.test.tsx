import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BrowserCards } from './BrowserCards';

/**
 * The container, and the two things it must get right.
 *
 *   1. OPENING TAKES THE WHEEL FIRST. A viewer that renders input while the
 *      agent still holds the wheel is the two-writers race the wheel exists to
 *      prevent, and it would show up as the agent clicking through the form you
 *      are halfway through.
 *   2. A FAILED POLL LEAVES THE CARDS ALONE. Blanking them on one dropped
 *      request makes a hiccup look like "the browser is gone", which is the
 *      opposite of what a card is for.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const hosts: HTMLElement[] = [];

afterEach(() => {
  for (const host of hosts.splice(0)) host.remove();
  vi.useRealTimers();
});

const browser = (over: Record<string, unknown> = {}) => ({
  profile: 'shopping',
  viewerUrl: 'https://host.ts.net/browser/shopping/',
  state: 'running',
  wheel: null,
  // A card is drawn from a MOMENT, so a browser with no history draws nothing.
  events: [{ kind: 'opened', at: 100, tabId: 'tab-1' }],
  ...over,
});

/** A fetch that answers GET /api/browsers from `list` and records every call. */
function fakeFetch(list: () => unknown[], opts: { failGet?: boolean } = {}) {
  const calls: Array<{ url: string; method: string; body: unknown }> = [];
  const impl = vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    calls.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (method === 'GET' && opts.failGet) throw new Error('offline');
    if (method === 'GET') return { ok: true, json: async () => ({ browsers: list() }) };
    return { ok: true, json: async () => ({}) };
  });
  return { impl: impl as unknown as typeof fetch, calls };
}

async function mount(node: React.ReactNode) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  hosts.push(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(node);
  });
  return { host, rerender: (n: React.ReactNode) => act(async () => root.render(n)) };
}

const buttons = (host: HTMLElement) => [...host.querySelectorAll('button')];
const click = async (el: Element | undefined) =>
  await act(async () => {
    el?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });

describe('listing', () => {
  it('draws a card per moment the server reports', async () => {
    const { impl } = fakeFetch(() => [browser(), browser({ profile: 'research' })]);
    const { host } = await mount(
      <BrowserCards by="pane-7" tabId="tab-1" fetchImpl={impl} pollMs={100000} />,
    );
    expect(host.querySelectorAll('[data-testid="browser-card"]')).toHaveLength(2);
    expect(host.textContent).toContain('research');
  });

  it('keeps the last known cards when a poll fails', async () => {
    let fail = false;
    const impl = vi.fn(async (_url: string, init?: RequestInit) => {
      if ((init?.method ?? 'GET') === 'GET' && fail) throw new Error('offline');
      return { ok: true, json: async () => ({ browsers: [browser()] }) };
    }) as unknown as typeof fetch;

    vi.useFakeTimers();
    const { host } = await mount(
      <BrowserCards by="pane-7" tabId="tab-1" fetchImpl={impl} pollMs={50} />,
    );
    expect(host.querySelectorAll('[data-testid="browser-card"]')).toHaveLength(1);
    fail = true;
    await act(async () => {
      vi.advanceTimersByTime(60);
    });
    expect(host.querySelectorAll('[data-testid="browser-card"]')).toHaveLength(1);
  });
});

describe('what gets a card at all', () => {
  it('draws NOTHING for a browser nothing has happened to', async () => {
    // The old pinned card meant every conversation carried one forever. A card
    // is now a MOMENT, so a browser that merely exists produces none.
    const { impl } = fakeFetch(() => [browser({ events: [] })]);
    const { host } = await mount(
      <BrowserCards by="pane-7" tabId="tab-1" fetchImpl={impl} pollMs={100000} />,
    );
    expect(host.querySelectorAll('[data-testid="browser-card"]')).toHaveLength(0);
  });

  it('draws one card per moment, so opening and getting stuck are separate', async () => {
    const { impl } = fakeFetch(() => [
      browser({
        events: [
          { kind: 'opened', at: 100, tabId: 'tab-1' },
          { kind: 'needs-you', at: 500, reason: 'captcha', tabId: 'tab-1' },
        ],
      }),
    ]);
    const { host } = await mount(
      <BrowserCards by="pane-7" tabId="tab-1" fetchImpl={impl} pollMs={100000} />,
    );
    expect(host.querySelectorAll('[data-testid="browser-card"]')).toHaveLength(2);
  });

  it('draws nothing in a BRAND-NEW chat, whatever happened elsewhere', async () => {
    // The bug this pins: untagged moments used to show everywhere, so opening
    // a new conversation greeted you with cards about things that happened
    // before it existed.
    const { impl } = fakeFetch(() => [
      browser({
        events: [
          { kind: 'opened', at: 100 },
          { kind: 'needs-you', at: 200, reason: 'captcha' },
        ],
      }),
    ]);
    const { host } = await mount(
      <BrowserCards by="pane-7" tabId="brand-new" fetchImpl={impl} pollMs={100000} />,
    );
    expect(host.querySelectorAll('[data-testid="browser-card"]')).toHaveLength(0);
  });

  it('ignores a moment that happened in ANOTHER chat', async () => {
    const { impl } = fakeFetch(() => [
      browser({ events: [{ kind: 'opened', at: 100, tabId: 'somewhere-else' }] }),
    ]);
    const { host } = await mount(
      <BrowserCards by="pane-7" tabId="tab-1" fetchImpl={impl} pollMs={100000} />,
    );
    expect(host.querySelectorAll('[data-testid="browser-card"]')).toHaveLength(0);
  });
});

describe('opening', () => {
  it('does NOT take the wheel when you are only watching', async () => {
    // The session card is for looking over the agent's shoulder. Seizing the
    // browser to do that stalls the task you asked for.
    const { impl, calls } = fakeFetch(() => [browser()]);
    const { host } = await mount(
      <BrowserCards
        by="pane-7"
        tabId="tab-1"
        fetchImpl={impl}
        pollMs={100000}
        viewportWidth={1440}
      />,
    );
    await click(host.querySelector('[data-testid="browser-card"]') ?? undefined);
    expect(calls.find((c) => c.url.includes('/wheel/take'))).toBeUndefined();
  });

  it('TAKES THE WHEEL when you answer a summons', async () => {
    // The agent asked for a person; arriving without it puts you in front of a
    // page you cannot type into.
    const { impl, calls } = fakeFetch(() => [
      browser({
        needsYou: { reason: 'Amazon needs a login', at: 1 },
        events: [{ kind: 'needs-you', at: 100, tabId: 'tab-1', reason: 'Amazon needs a login' }],
      }),
    ]);
    const { host } = await mount(
      <BrowserCards
        by="pane-7"
        tabId="tab-1"
        fetchImpl={impl}
        pollMs={100000}
        viewportWidth={1440}
      />,
    );
    // By name, not "the first button": a card carries a peek control too.
    await click(host.querySelector('.browser-card__action') ?? undefined);
    const take = calls.find((c) => c.url.includes('/wheel/take'));
    expect(take?.method).toBe('POST');
    expect(take?.body).toMatchObject({ by: 'pane-7', reason: 'Amazon needs a login' });
  });

  it('opens a modal on a desktop', async () => {
    const { impl } = fakeFetch(() => [browser()]);
    const { host } = await mount(
      <BrowserCards
        by="pane-7"
        tabId="tab-1"
        fetchImpl={impl}
        pollMs={100000}
        viewportWidth={1440}
      />,
    );
    await click(host.querySelector('[data-testid="browser-card"]') ?? undefined);
    expect(document.querySelector('[data-testid="browser-modal"]')).toBeTruthy();
  });

  it('opens a TAB on a phone and never mounts the modal', async () => {
    const openTab = vi.fn();
    const { impl } = fakeFetch(() => [browser()]);
    const { host } = await mount(
      <BrowserCards
        by="pane-7"
        tabId="tab-1"
        fetchImpl={impl}
        pollMs={100000}
        viewportWidth={390}
        openTab={openTab}
      />,
    );
    await click(host.querySelector('[data-testid="browser-card"]') ?? undefined);
    // Watching, so the intent rides the url for the tab too.
    expect(openTab).toHaveBeenCalledWith(
      'https://host.ts.net/browser/shopping/?mode=watch&by=pane-7',
    );
    expect(document.querySelector('[data-testid="browser-modal"]')).toBeNull();
  });
});

describe('closing', () => {
  it('hands the wheel straight back instead of letting it lapse', async () => {
    // An agent waiting out a ten-minute timer for a browser nobody is using is
    // the same stall the whole feature is meant to remove.
    const { impl, calls } = fakeFetch(() => [browser()]);
    const { host } = await mount(
      <BrowserCards
        by="pane-7"
        tabId="tab-1"
        fetchImpl={impl}
        pollMs={100000}
        viewportWidth={1440}
      />,
    );
    await click(host.querySelector('[data-testid="browser-card"]') ?? undefined);
    const done = [...document.querySelectorAll('button')].find((b) => b.textContent === 'Done');
    await click(done);
    const release = calls.find((c) => c.method === 'DELETE');
    expect(release?.url).toContain('/api/browsers/shopping/wheel');
    expect(release?.body).toMatchObject({ by: 'pane-7' });
    expect(document.querySelector('[data-testid="browser-modal"]')).toBeNull();
  });
});

it('shares the iframe claimant and updates the modal after takeover without reloading it', async () => {
  const { impl, calls } = fakeFetch(() => [browser()]);
  const { host } = await mount(
    <BrowserCards by="pane-7" tabId="tab-1" fetchImpl={impl} viewportWidth={1200} />,
  );
  await click(host.querySelector('[data-testid="browser-card"]') ?? undefined);
  const frame = host.querySelector('iframe')!;
  expect(new URL(frame.src).searchParams.get('by')).toBe('pane-7');
  const src = frame.src;
  await act(async () => {
    window.dispatchEvent(
      new MessageEvent('message', {
        origin: window.location.origin,
        source: frame.contentWindow,
        data: { muxpad: 'takeover', by: 'pane-7' },
      }),
    );
  });
  expect(host.textContent).toContain('you have the wheel');
  expect(frame.src).toBe(src);
  await click(buttons(host).find((b) => b.textContent === 'Done'));
  expect(calls.find((c) => c.method === 'DELETE')?.body).toEqual({ by: 'pane-7' });
});

describe('answering a summons from the card', () => {
  const summoned = () =>
    browser({
      needsYou: { reason: 'Captcha before Pay', at: Date.now() },
      events: [{ kind: 'needs-you', at: Date.now(), tabId: 'tab-1', reason: 'Captcha before Pay' }],
    });

  it("posts I'm done to the handback route, as the person", async () => {
    const { impl, calls } = fakeFetch(() => [summoned()]);
    const { host } = await mount(
      <BrowserCards by="pane-7" tabId="tab-1" fetchImpl={impl} pollMs={100000} />,
    );
    await click(buttons(host).find((b) => b.textContent === 'I’m done'));
    const answer = calls.find((c) => c.url.endsWith('/handback'));
    expect(answer).toMatchObject({
      url: '/api/browsers/shopping/handback',
      method: 'POST',
      body: { by: 'pane-7', outcome: 'done' },
    });
  });

  it('posts Skip without opening anything first', async () => {
    const { impl, calls } = fakeFetch(() => [summoned()]);
    const { host } = await mount(
      <BrowserCards by="pane-7" tabId="tab-1" fetchImpl={impl} pollMs={100000} />,
    );
    await click(buttons(host).find((b) => b.textContent === 'Skip'));
    expect(calls.some((c) => c.url.endsWith('/wheel/take'))).toBe(false);
    expect(calls.find((c) => c.url.endsWith('/handback'))?.body).toMatchObject({
      outcome: 'skip',
    });
  });

  it('offers neither on a card that is not asking for anything', async () => {
    const { impl } = fakeFetch(() => [browser()]);
    const { host } = await mount(
      <BrowserCards by="pane-7" tabId="tab-1" fetchImpl={impl} pollMs={100000} />,
    );
    expect(buttons(host).some((b) => b.textContent === 'Skip')).toBe(false);
  });
});

describe('shared visibility-aware polling', () => {
  it('shares ONE /api/browsers poll across multiple mounted chats instead of N timers', async () => {
    vi.useFakeTimers();
    const { impl, calls } = fakeFetch(() => [browser()]);
    vi.stubGlobal('fetch', impl);
    try {
      const mod = await import('./BrowserCards');
      (mod as { resetSharedBrowsersForTests?: () => void }).resetSharedBrowsersForTests?.();
      await mount(
        <>
          <BrowserCards by="pane-1" tabId="tab-1" />
          <BrowserCards by="pane-2" tabId="tab-2" />
          <BrowserCards by="pane-3" tabId="tab-3" />
        </>,
      );
      expect(calls.filter((c) => c.url === '/api/browsers')).toHaveLength(1);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(4000);
      });
      expect(calls.filter((c) => c.url === '/api/browsers')).toHaveLength(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('pauses polling while the document is hidden and catches up on return', async () => {
    vi.useFakeTimers();
    let vis: DocumentVisibilityState = 'visible';
    const visSpy = vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => vis);
    const { impl, calls } = fakeFetch(() => [browser()]);
    try {
      await mount(<BrowserCards by="pane-1" tabId="tab-1" fetchImpl={impl} pollMs={4000} />);
      expect(calls).toHaveLength(1);
      vis = 'hidden';
      document.dispatchEvent(new Event('visibilitychange'));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(16_000);
      });
      expect(calls).toHaveLength(1);
      vis = 'visible';
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      expect(calls).toHaveLength(2);
    } finally {
      visSpy.mockRestore();
    }
  });
});
