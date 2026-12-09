import type { CardChat, CardWithChat } from '@muxpad/shared';
import { act } from 'react';
import { type Root, createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * THE CARDS PAGE. Its data shape is the route's (routes/cards.all.test.ts);
 * what is asserted here is the three decisions the PAGE makes, each of which
 * is the reason it exists rather than a styling choice:
 *
 *   · OVERDUE FIRST. The page is for "which of my watchers stopped", and a
 *     card that has gone quiet is indistinguishable from a healthy one inside
 *     its own chat. If the order stops answering that, the page is a grid.
 *   · THE ARCHIVE IS SEPARATE AND PRESENT. Cards on chats that have left the
 *     live list are litter, and they accumulate precisely because nobody can
 *     see them — so they are grouped away, not hidden.
 *   · EVERY TILE LEADS BACK. A value with no route to the conversation that
 *     produced it is a number with no author.
 */
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const NOW = 1_800_000_000_000;

const card = (
  name: string,
  // `Omit` the chat before making it partial: intersecting `Partial<
  // CardWithChat>` with a partial chat leaves `CardChat & Partial<CardChat>`,
  // which is just CardChat — so every call would have to spell out all six
  // fields. Caught by typecheck, which vitest does not run.
  over: Partial<Omit<CardWithChat, 'chat'>> & { chat?: Partial<CardChat> } = {},
): CardWithChat =>
  ({
    id: `c-${name}`,
    tab_id: 't1',
    name,
    content: name,
    format: 'text',
    every_ms: null,
    created_at: NOW,
    updated_at: NOW,
    ...over,
    chat: {
      tabId: 't1',
      name: 'Investing',
      slug: 's-t1',
      workspaceSlug: 'personal',
      workspaceName: 'Personal',
      icon: '📁',
      retired: false,
      ...(over.chat ?? {}),
    },
  }) as CardWithChat;

let payload: CardWithChat[] = [];

// The tiles link with the router's <Link>; this page's identity is what it
// lists and in what order, not the routing, which the router's test covers.
// `to`/`params` are rendered as data so the "leads back" assertion can read
// the destination without mounting a router.
vi.mock('@tanstack/react-router', () => ({
  Link: ({
    children,
    params,
    className,
  }: {
    children?: unknown;
    params?: { wsSlug: string; tabSlug: string };
    className?: string;
  }) => (
    <a className={className} href={`/w/${params?.wsSlug}/t/${params?.tabSlug}`}>
      {children as never}
    </a>
  ),
}));
vi.mock('../use-document-title', () => ({ useDocumentTitle: () => {} }));

const { CardsView } = await import('./CardsView');

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  payload = [];
  vi.spyOn(Date, 'now').mockReturnValue(NOW);
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({ ok: true, json: async () => ({ cards: payload }) })),
  );
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Render and let the initial fetch settle. */
const render = async () => {
  await act(async () => {
    root.render(<CardsView />);
  });
  return host;
};

const tileNames = (el: HTMLElement, scope = '.cards-list:not(.-archive)') =>
  [...el.querySelectorAll(`${scope} .cards-tile-name`)].map((n) => n.textContent);

describe('the cards page', () => {
  it('says what to do instead of showing an empty grid', async () => {
    const el = await render();
    expect(el.querySelector('.mcl-empty-title')?.textContent).toContain('No cards');
    expect(el.querySelector('.cards-list')).toBeNull();
  });

  it('puts the overdue first — the question the page is for', async () => {
    payload = [
      // Fresh, and newest: the server's order would lead with this.
      card('market', { every_ms: 60_000, updated_at: NOW }),
      // Silent for twenty times its declared cadence. Nothing inside its own
      // chat says so; here it must come first.
      card('nas', { every_ms: 60_000, updated_at: NOW - 20 * 60_000 }),
    ];
    expect(tileNames(await render())).toEqual(['nas', 'market']);
  });

  it('marks the overdue one, and leaves the others alone', async () => {
    payload = [
      card('nas', { every_ms: 60_000, updated_at: NOW - 20 * 60_000 }),
      card('market', { every_ms: 60_000, updated_at: NOW }),
    ];
    const el = await render();
    const tiles = [...el.querySelectorAll('.cards-list:not(.-archive) .cards-tile')];
    expect(tiles[0]?.className).toContain('-stale');
    expect(tiles[1]?.className).not.toContain('-stale');
  });

  it('never calls a card with no declared cadence late', async () => {
    // A writer that never promised to come back is not overdue, however old
    // the value is — the same rule `cardIsStale` holds the chat to.
    payload = [card('idea-engine', { every_ms: null, updated_at: NOW - 400 * 86_400_000 })];
    const el = await render();
    expect(el.querySelector('.cards-tile')?.className).not.toContain('-stale');
  });

  it('separates the cards whose chat is archived, and still shows them', async () => {
    payload = [
      card('market'),
      card('leftover', { chat: { retired: true, name: 'Finished thing' } }),
    ];
    const el = await render();
    expect(tileNames(el)).toEqual(['market']);
    expect(tileNames(el, '.cards-list.-archive')).toEqual(['leftover']);
    expect(el.querySelector('.cards-archive-head')?.textContent).toContain('finished with');
  });

  it('gives the archived ones a silent clear, and the live ones a remove that tells', async () => {
    // A live card's removal is a message to its agent (× / swipe). An archived
    // card's chat is finished, and telling it would revive it — so its control
    // is the plain clear, and only there.
    payload = [card('market'), card('leftover', { chat: { retired: true } })];
    const el = await render();
    const clears = [...el.querySelectorAll('.cards-tile-clear')];
    expect(clears).toHaveLength(1);
    expect(clears[0]?.closest('.cards-list')?.className).toContain('-archive');
  });

  it('every tile leads back to the chat that owns it', async () => {
    payload = [card('market', { chat: { workspaceSlug: 'personal', slug: 's-inv' } })];
    const el = await render();
    expect(el.querySelector<HTMLAnchorElement>('.cards-tile-chat')?.getAttribute('href')).toBe(
      '/w/personal/t/s-inv',
    );
  });

  it('names an untitled chat rather than printing nothing', async () => {
    payload = [card('market', { chat: { name: '' } })];
    const el = await render();
    expect(el.querySelector('.cards-tile-chat')?.textContent).toContain('untitled chat');
  });

  it('leads each row with the chat, icon first, as the sidebar does', async () => {
    // The chat used to sit in a footer UNDER the value, which put the least
    // ambiguous thing about a card last — you read a number and then found
    // out whose it was.
    payload = [card('market', { chat: { icon: '💾', name: 'Investing' } })];
    const el = await render();
    const head = el.querySelector('.cards-tile-head');
    expect(head?.firstElementChild?.className).toContain('cards-tile-chat');
    expect(el.querySelector('.cards-tile-icon')?.textContent).toBe('💾');
    expect(el.querySelector('.cards-tile-chatname')?.textContent).toBe('Investing');
  });

  it('falls back to the rail’s own stand-in icon, not a shared default', async () => {
    // A chat with no emoji still has to be identifiable by shape, and it must
    // be the SAME shape the sidebar gives it three rows up.
    payload = [card('market', { chat: { icon: null, tabId: 't-abc' } })];
    const el = await render();
    const { fallbackTabIcon } = await import('@muxpad/shared');
    expect(el.querySelector('.cards-tile-icon')?.textContent).toBe(fallbackTabIcon('t-abc'));
  });
});

/**
 * THE THREE VERBS. What is asserted is the owner's spec, word for word where
 * it was specific: the card leaves the screen ON the act, the agent is told,
 * the order survives, and the edit box sends a REQUEST rather than editing.
 */
describe('acting on a card', () => {
  type Call = { url: string; method: string; body?: string };
  let calls: Call[];
  let reply: (url: string, method: string) => { ok: boolean; status: number; json: unknown };

  beforeEach(() => {
    calls = [];
    reply = () => ({ ok: true, status: 200, json: {} });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const method = init?.method ?? 'GET';
        if (method === 'GET') return { ok: true, json: async () => ({ cards: payload }) };
        calls.push({ url, method, ...(init?.body ? { body: String(init.body) } : {}) });
        // The server keeps an order it is given; a mock that forgot it would
        // have the next read put every card back.
        if (method === 'PUT' && url === '/api/cards/order') {
          const order = (JSON.parse(String(init?.body)) as { ids: string[] }).ids;
          payload = [...payload].sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
        }
        const r = reply(url, method);
        return { ok: r.ok, status: r.status, json: async () => r.json };
      }),
    );
  });

  const click = async (el: Element | null | undefined) => {
    await act(async () => {
      (el as HTMLElement).click();
    });
  };

  it('takes the card off screen at once, and tells its agent when the undo window closes', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval'] });
    try {
      payload = [card('market'), card('nas')];
      const el = await render();
      await click(el.querySelector('[data-card-id="c-market"] .cards-tile-remove'));
      // NOW, not after a round trip.
      expect(tileNames(el)).toEqual(['nas']);
      expect(calls).toEqual([]);
      expect(el.querySelector('.cards-undo')?.textContent).toContain('market');
      await act(async () => {
        vi.advanceTimersByTime(5000);
      });
      expect(calls.map((c) => [c.method, c.url])).toEqual([
        ['POST', '/api/tabs/t1/cards/market/dismiss'],
      ]);
      expect(el.querySelector('.cards-undo')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('undo puts it back and tells nobody', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval'] });
    try {
      payload = [card('market')];
      const el = await render();
      await click(el.querySelector('.cards-tile-remove'));
      expect(tileNames(el)).toEqual([]);
      await click(el.querySelector('.cards-undo-btn'));
      expect(tileNames(el)).toEqual(['market']);
      await act(async () => {
        vi.advanceTimersByTime(10_000);
      });
      expect(calls).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('brings the card back and says so when the removal fails', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval'] });
    try {
      reply = () => ({ ok: false, status: 500, json: {} });
      payload = [card('market')];
      const el = await render();
      await click(el.querySelector('.cards-tile-remove'));
      await act(async () => {
        vi.advanceTimersByTime(5000);
      });
      expect(tileNames(el)).toEqual(['market']);
      expect(el.querySelector('.cards-notice')?.textContent).toContain('market');
    } finally {
      vi.useRealTimers();
    }
  });

  it('moves a card with the keyboard and saves the whole arrangement', async () => {
    payload = [card('a'), card('b'), card('c')];
    const el = await render();
    // THE CARD IS THE TARGET, not a handle inside it. The ⠿ was removed —
    // "absolutely hideous", a 44px grip repeated on every row — and the
    // keyboard route had to move with it rather than disappear with it.
    const tile = el.querySelector<HTMLElement>('[data-card-id="c-a"]');
    await act(async () => {
      tile?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    });
    expect(tileNames(el)).toEqual(['b', 'a', 'c']);
    expect(calls[0]).toMatchObject({ method: 'PUT', url: '/api/cards/order' });
    expect(JSON.parse(calls[0]?.body ?? '{}')).toEqual({ ids: ['c-b', 'c-a', 'c-c'] });
    // Focus stays on the CARD, so ↓↓↓ keeps moving the same one.
    expect(document.activeElement?.closest('[data-card-id]')?.getAttribute('data-card-id')).toBe(
      'c-a',
    );
  });

  it('forwards a change request in the person’s words, and leaves the card alone', async () => {
    reply = () => ({ ok: true, status: 202, json: { told: { ok: true, queued: false } } });
    payload = [card('market')];
    const el = await render();
    await click(el.querySelector('.cards-tile-ask'));
    const box = el.querySelector<HTMLTextAreaElement>('.cards-ask-input');
    expect(box).not.toBeNull();
    await act(async () => {
      const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
      set?.call(box, 'add the S&P');
      box?.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click(el.querySelector('.cards-ask-send'));
    expect(calls[0]).toMatchObject({ method: 'POST', url: '/api/tabs/t1/cards/market/request' });
    expect(JSON.parse(calls[0]?.body ?? '{}')).toEqual({ text: 'add the S&P' });
    expect(el.querySelector('.cards-ask')).toBeNull();
    expect(el.querySelector('.cards-asked')?.textContent).toContain('add the S&P');
    expect(el.querySelector('.cards-asked')?.textContent).toContain('sent to Investing');
    expect(calls.some((c) => c.method === 'PUT')).toBe(false);
  });

  it('gives the words back when nobody could be told', async () => {
    reply = () => ({ ok: false, status: 409, json: { told: { ok: false, reason: 'no runner' } } });
    payload = [card('market')];
    const el = await render();
    await click(el.querySelector('.cards-tile-ask'));
    const box = el.querySelector<HTMLTextAreaElement>('.cards-ask-input');
    await act(async () => {
      const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
      set?.call(box, 'keep me');
      box?.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click(el.querySelector('.cards-ask-send'));
    expect(el.querySelector<HTMLTextAreaElement>('.cards-ask-input')?.value).toBe('keep me');
    expect(el.querySelector('.cards-ask-err')?.textContent).toContain('no runner');
  });
});
