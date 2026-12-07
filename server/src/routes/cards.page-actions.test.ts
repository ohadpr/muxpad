import Database from 'better-sqlite3';
import { Hono } from 'hono';
import { beforeEach, describe, expect, it } from 'vitest';
import { TabCardStore } from '../store/TabCardStore.js';
import { runMigrations } from '../store/migrations.js';
import { allCardsRoutes, cardsRoutes } from './cards.js';

/**
 * The cards PAGE's three verbs — dismiss, ask for a change, arrange.
 *
 * What the first two must get right is WHO HEARS ABOUT IT. A card is an
 * agent's output; removing or changing one from the page is a request to that
 * agent, delivered through the same door `muxpad agent send` uses, and a
 * finished chat must not be woken up to hear about its own litter.
 */
let db: Database.Database;
let app: Hono;
let sent: Array<{ pane: string; text: string }>;
let bridgeAnswer: { ok: true; queued: boolean } | { ok: false; reason: string };

const tab = (id: string, retiredAt: number | null = null) =>
  db
    .prepare(
      `INSERT INTO tabs (id, slug, name, workspace_id, layout, position, created_at, updated_at, retired_at)
       VALUES (?,?,?,'w1','{}',0,0,0,?)`,
    )
    .run(id, `s-${id}`, id, retiredAt);

// A chat pane AS PRODUCTION MAKES IT: kind `shell`, with an agent session.
// A hand-written `kind='agent'` row is what let a resolver that never matches
// a real chat pass its tests (see agentPaneForTab).
const agentPane = (id: string, tabId: string) => {
  db.prepare(
    `INSERT INTO panes (id, tab_id, kind, cwd, created_at) VALUES (?, ?, 'shell', '/', 0)`,
  ).run(id, tabId);
  db.prepare(
    'INSERT INTO agent_sessions (id, pane_id, created_at, updated_at) VALUES (?, ?, 0, 0)',
  ).run(`s-${id}`, id);
};

const card = (tabId: string, name: string, at = 0) =>
  new TabCardStore(db).set({ tabId, name, content: 'x', at });

const post = (path: string, body?: unknown) =>
  app.request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

beforeEach(() => {
  db = new Database(':memory:');
  runMigrations(db);
  db.prepare(
    'INSERT INTO workspaces (id, slug, name, position, created_at, updated_at) VALUES (?,?,?,0,0,0)',
  ).run('w1', 'w1', 'W');
  sent = [];
  bridgeAnswer = { ok: true, queued: false };
  app = new Hono();
  app.route(
    '/api/tabs',
    cardsRoutes({
      db,
      agentBridge: {
        send: (pane, text) => {
          sent.push({ pane, text });
          return bridgeAnswer;
        },
      },
    }),
  );
  app.route('/api/cards', allCardsRoutes({ db }));
  tab('t1');
  agentPane('p1', 't1');
});

describe('which pane hears it', () => {
  it('a terminal in the same tab is never told — only a pane with an agent session', async () => {
    tab('t3');
    db.prepare(
      `INSERT INTO panes (id, tab_id, kind, cwd, created_at) VALUES ('sh', 't3', 'shell', '/', 0)`,
    ).run();
    card('t3', 'm');
    const res = await post('/api/tabs/t3/cards/m/dismiss');
    expect(await res.json()).toMatchObject({ removed: true, told: { ok: false } });
    expect(sent).toHaveLength(0);
  });
});

describe('POST …/cards/:name/dismiss', () => {
  it('removes the card and tells the chat agent, naming the card', async () => {
    card('t1', 'market');
    const res = await post('/api/tabs/t1/cards/market/dismiss');
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ removed: true, told: { ok: true } });
    expect(new TabCardStore(db).get('t1', 'market')).toBeNull();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.pane).toBe('p1');
    // What happened, where, and why — in the first sentence.
    expect(sent[0]?.text).toMatch(/^I removed the `market` card from the Cards page/);
    expect(sent[0]?.text).toContain("don't need it");
  });

  it('answers an already-gone card as done, and tells nobody', async () => {
    // The agent clearing it between the page's poll and the swipe is the
    // outcome the person asked for. A failure here would put back a card that
    // no longer exists.
    const res = await post('/api/tabs/t1/cards/market/dismiss');
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ removed: false });
    expect(sent).toHaveLength(0);
  });

  it('does not wake a finished chat to discuss its litter', async () => {
    tab('t2', 1);
    agentPane('p2', 't2');
    card('t2', 'old');
    const res = await post('/api/tabs/t2/cards/old/dismiss');
    expect(await res.json()).toMatchObject({ removed: true, told: { ok: false } });
    expect(sent).toHaveLength(0);
  });

  it('still removes the card when the agent cannot be told, and says why', async () => {
    bridgeAnswer = { ok: false, reason: 'runner booting' };
    card('t1', 'market');
    const body = (await (await post('/api/tabs/t1/cards/market/dismiss')).json()) as {
      removed: boolean;
      told: { ok: boolean; reason?: string };
    };
    expect(body.removed).toBe(true);
    expect(body.told).toEqual({ ok: false, reason: 'runner booting' });
  });
});

describe('POST …/cards/:name/request', () => {
  it('forwards the words verbatim with the card named, 202', async () => {
    card('t1', 'market');
    const res = await post('/api/tabs/t1/cards/market/request', {
      text: 'show the S&P too',
    });
    expect(res.status).toBe(202);
    expect(sent[0]?.text).toContain('`market`');
    expect(sent[0]?.text).toContain('show the S&P too');
    // The fact the agent cannot infer: an edit to the card alone is reverted
    // by its writer's next fire.
    expect(sent[0]?.text).toMatch(/whatever writes it/);
    // A request, not an edit: the card is untouched until the agent acts.
    expect(new TabCardStore(db).get('t1', 'market')?.content).toBe('x');
  });

  it('is a 409 with the reason when nobody could be told', async () => {
    bridgeAnswer = { ok: false, reason: 'no runner' };
    card('t1', 'market');
    const res = await post('/api/tabs/t1/cards/market/request', { text: 'hi' });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ told: { ok: false, reason: 'no runner' } });
  });

  it('refuses an empty request and an unknown card', async () => {
    card('t1', 'market');
    expect((await post('/api/tabs/t1/cards/market/request', { text: '   ' })).status).toBe(400);
    expect((await post('/api/tabs/t1/cards/nope/request', { text: 'x' })).status).toBe(404);
    expect(sent).toHaveLength(0);
  });
});

describe('PUT /api/cards/order', () => {
  const names = async () =>
    (
      (await (await app.request('/api/cards')).json()) as {
        cards: Array<{ name: string }>;
      }
    ).cards.map((c) => c.name);

  it('keeps the arrangement it was given', async () => {
    const a = card('t1', 'a', 1);
    const b = card('t1', 'b', 2);
    const c = card('t1', 'c', 3);
    expect(await names()).toEqual(['c', 'b', 'a']); // newest first, unplaced
    const ids = [a, c, b].map((r) => (r.ok ? r.card.id : ''));
    const res = await app.request('/api/cards/order', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ids }),
    });
    expect(await res.json()).toEqual({ placed: 3 });
    expect(await names()).toEqual(['a', 'c', 'b']);
    // A WRITE does not move a placed card: the whole reason the order is
    // stored is that "most recently written" kept reshuffling the page.
    card('t1', 'a', 99);
    expect(await names()).toEqual(['a', 'c', 'b']);
  });

  it('puts a card nobody has placed yet ABOVE the arranged ones', async () => {
    const a = card('t1', 'a', 1);
    await app.request('/api/cards/order', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ids: [a.ok ? a.card.id : ''] }),
    });
    card('t1', 'fresh', 5);
    expect(await names()).toEqual(['fresh', 'a']);
  });

  it('skips ids that are no longer cards rather than failing the rest', async () => {
    const a = card('t1', 'a', 1);
    const res = await app.request('/api/cards/order', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ids: ['gone', a.ok ? a.card.id : ''] }),
    });
    expect(await res.json()).toEqual({ placed: 1 });
  });
});
