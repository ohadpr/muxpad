import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { __resetPaneKeys, initPaneKeys, paneKeyFor } from '../pane-key.js';
import { SecretStore } from '../secrets/SecretStore.js';
import { REQUEST_TTL_MS, secretsRoutes } from './secrets.js';

const dir = mkdtempSync(join(tmpdir(), 'muxpad-secret-routes-'));
beforeAll(() => initPaneKeys(dir));
afterAll(() => __resetPaneKeys());

const PANE = '01M900000000000000000000AA';

function app(now: () => number = () => 1_000_000) {
  const d = mkdtempSync(join(tmpdir(), 'muxpad-secret-data-'));
  const a = new Hono();
  a.route('/api/secrets', secretsRoutes({ dataDir: d, now }));
  return { a, store: new SecretStore(d) };
}

const asPane = () => ({
  'x-muxpad-pane': PANE,
  'x-muxpad-pane-key': paneKeyFor(PANE) ?? '',
});

const json = async (r: Response) => (await r.json()) as Record<string, any>;

describe('a chat asks for a secret instead of asking for it in words', () => {
  it('the whole flow: ask, the card answers, the agent learns only that it saved', async () => {
    const { a, store } = app();
    const asked = await a.request('/api/secrets/requests', {
      method: 'POST',
      headers: { ...asPane(), 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'OPENAI_KEY', why: 'to call the API for the research job' }),
    });
    expect(asked.status).toBe(201);
    const req = await json(asked);
    expect(req).toMatchObject({ pane: PANE, name: 'OPENAI_KEY', state: 'pending' });
    // NOTHING about a value yet — there is none, and the request that carries
    // one would be the leak this exists to prevent.
    expect(JSON.stringify(req)).not.toContain('value');

    // The CARD finds it by pane, because the browser never saw the id.
    const forCard = await json(await a.request(`/api/secrets/requests?pane=${PANE}`));
    expect(forCard.requests).toHaveLength(1);

    // The browser answers. This is the only path a value takes.
    const saved = await a.request(`/api/secrets/requests/${req.id}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ value: 'sk-the-real-key-value', note: 'research account' }),
    });
    expect((await json(saved)).state).toBe('saved');
    expect(store.get('OPENAI_KEY')).toBe('sk-the-real-key-value');

    // What the AGENT polls. One bit: it is done.
    const seen = await json(await a.request(`/api/secrets/requests/${req.id}`));
    expect(seen.state).toBe('saved');
    expect(JSON.stringify(seen)).not.toContain('sk-the-real-key');
  });

  it('a decline is an answer, and saves nothing', async () => {
    const { a, store } = app();
    const req = await json(
      await a.request('/api/secrets/requests', {
        method: 'POST',
        headers: { ...asPane(), 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'NOT_TODAY' }),
      }),
    );
    const r = await a.request(`/api/secrets/requests/${req.id}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ decline: true }),
    });
    expect((await json(r)).state).toBe('declined');
    expect(store.get('NOT_TODAY')).toBeNull();
  });

  it('only a chat that can PROVE which chat it is may ask', async () => {
    const { a } = app();
    for (const headers of [
      {},
      { 'x-muxpad-pane': PANE },
      { 'x-muxpad-pane': PANE, 'x-muxpad-pane-key': 'not-the-key' },
    ]) {
      const r = await a.request('/api/secrets/requests', {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'SOME_KEY' }),
      });
      expect(r.status).toBe(403);
    }
  });

  it('a request that nobody answered expires, and stops being drawn', async () => {
    let t = 1_000_000;
    const { a } = app(() => t);
    const req = await json(
      await a.request('/api/secrets/requests', {
        method: 'POST',
        headers: { ...asPane(), 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'STALE_KEY' }),
      }),
    );
    t += REQUEST_TTL_MS + 1;
    expect((await json(await a.request(`/api/secrets/requests?pane=${PANE}`))).requests).toEqual(
      [],
    );
    expect((await json(await a.request(`/api/secrets/requests/${req.id}`))).state).toBe('expired');
    // …and answering it afterwards saves nothing.
    const late = await a.request(`/api/secrets/requests/${req.id}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ value: 'too-late-value' }),
    });
    expect(late.status).toBe(404);
  });
});

describe('the management surface never says a value', () => {
  it('lists names, notes and lengths only', async () => {
    const { a, store } = app();
    store.set('A_KEY', 'the-actual-value', { note: 'for the thing' });
    const body = await json(await a.request('/api/secrets'));
    expect(body.secrets).toHaveLength(1);
    expect(body.secrets[0]).toMatchObject({ name: 'A_KEY', note: 'for the thing', length: 16 });
    expect(JSON.stringify(body)).not.toContain('the-actual-value');
  });

  it('a WRITE answers with the row, not with what was written', async () => {
    const { a } = app();
    const r = await a.request('/api/secrets/B_KEY', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ value: 'written-value-here' }),
    });
    expect(r.status).toBe(200);
    expect(JSON.stringify(await json(r))).not.toContain('written-value-here');
  });

  it('refuses a name that is not shell-safe, rather than escaping it later', async () => {
    const { a } = app();
    const r = await a.request('/api/secrets/not%20a%20name', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ value: 'v' }),
    });
    expect(r.status).toBe(400);
  });

  it('deleting says whether there was anything there', async () => {
    const { a, store } = app();
    store.set('BYE_KEY', 'value-value');
    expect((await a.request('/api/secrets/BYE_KEY', { method: 'DELETE' })).status).toBe(200);
    expect((await a.request('/api/secrets/BYE_KEY', { method: 'DELETE' })).status).toBe(404);
  });
});

describe('reading a value', () => {
  it('needs a pane key — the BROWSER holds the install credential, and must not get plaintext', async () => {
    const { a, store } = app();
    store.set('READ_ME', 'plaintext-value');
    expect((await a.request('/api/secrets/READ_ME/value')).status).toBe(403);
    const ok = await a.request('/api/secrets/READ_ME/value', { headers: asPane() });
    expect((await json(ok)).value).toBe('plaintext-value');
  });

  it('an unknown name is a 404, not an empty string a script would use', async () => {
    const { a } = app();
    expect((await a.request('/api/secrets/NOPE/value', { headers: asPane() })).status).toBe(404);
  });
});
