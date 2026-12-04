import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { apiCredential, initApiAuth, resetApiAuthForTest } from '../api-auth.js';
import { __resetPaneKeys, initPaneKeys, paneKeyFor } from '../pane-key.js';
import { openDb } from '../store/db.js';
import { emailAllowed, teamAuth, teamAuthConfig } from './identity.js';
import { teamUserRoutes } from './routes.js';
import { TEST_PROXY_SECRET, seedPane } from './test-support.js';

const dir = mkdtempSync(join(tmpdir(), 'muxpad-team-auth-'));
beforeAll(() => {
  initApiAuth(dir);
  initPaneKeys(dir);
});
afterAll(() => {
  resetApiAuthForTest();
  __resetPaneKeys();
});
afterEach(() => vi.unstubAllEnvs());

function app() {
  const db = openDb(':memory:');
  const a = new Hono();
  a.use('*', teamAuth({ db }));
  a.route('/api', teamUserRoutes({ db }));
  a.get('/api/health', (c) => c.json({ ok: true }));
  a.get('/index.html', (c) => c.text('shell'));
  return { a, db };
}
/** A request through the proxy carries its proof; pass `noProof` to omit it. */
const withProof = (h: Record<string, string>) =>
  ('x-forwarded-email' in h || 'x-auth-request-email' in h) && !('x-muxpad-proxy-secret' in h)
    ? { ...h, 'x-muxpad-proxy-secret': TEST_PROXY_SECRET }
    : h;
const me = async (a: Hono, headers: Record<string, string> = {}, noProof = false) => {
  const r = await a.request('/api/me', { headers: noProof ? headers : withProof(headers) });
  return { status: r.status, body: (await r.json()) as Record<string, any> };
};
const proxy = (extra: Record<string, string> = {}) => {
  vi.stubEnv('MUXPAD_AUTH_MODE', 'proxy');
  vi.stubEnv('MUXPAD_AUTH_ALLOWED_DOMAIN', 'trayo.ai');
  vi.stubEnv('MUXPAD_AUTH_PROXY_SECRET', TEST_PROXY_SECRET);
  for (const [k, v] of Object.entries(extra)) vi.stubEnv(k, v);
};

describe('auth off (upstream behaviour)', () => {
  it('answers every caller as the install, an admin', async () => {
    const { a } = app();
    const { status, body } = await me(a);
    expect(status).toBe(200);
    expect(body).toMatchObject({ mode: 'off', kind: 'system', admin: true, user: null });
  });

  it('MUXPAD_DEV_USER acts as a named person, for local testing', async () => {
    vi.stubEnv('MUXPAD_DEV_USER', 'dev@trayo.ai');
    const { a } = app();
    const { body } = await me(a);
    expect(body.kind).toBe('user');
    expect(body.user.email).toBe('dev@trayo.ai');
    expect(body.admin).toBe(false);
  });
});

describe('auth proxy (Google via oauth2-proxy)', () => {
  it('refuses an API call with no identity, but not health or the app shell', async () => {
    proxy();
    const { a } = app();
    expect((await me(a)).status).toBe(401);
    expect((await a.request('/api/health')).status).toBe(200);
    expect((await a.request('/index.html')).status).toBe(200);
  });

  it('creates the account on first sign-in and reuses it after', async () => {
    proxy();
    const { a, db } = app();
    const h = { 'x-forwarded-email': 'Ana@Trayo.ai', 'x-forwarded-preferred-username': 'Ana R' };
    const first = await me(a, h);
    expect(first.status).toBe(200);
    expect(first.body.user).toMatchObject({ email: 'ana@trayo.ai', name: 'Ana R', role: 'member' });
    const second = await me(a, h);
    expect(second.body.user.id).toBe(first.body.user.id);
    expect(db.prepare('SELECT COUNT(*) AS n FROM users').get()).toEqual({ n: 1 });
  });

  it('accepts the auth-request header spelling too', async () => {
    proxy();
    const { a } = app();
    const { body } = await me(a, { 'x-auth-request-email': 'bo@trayo.ai' });
    expect(body.user.email).toBe('bo@trayo.ai');
  });

  it('refuses an email outside the allowed domain', async () => {
    proxy();
    const { a } = app();
    expect((await me(a, { 'x-forwarded-email': 'eve@gmail.com' })).status).toBe(401);
  });

  it('fails closed when no domain or email list is configured', () => {
    const cfg = teamAuthConfig({ MUXPAD_AUTH_MODE: 'proxy' });
    expect(emailAllowed('ana@trayo.ai', cfg)).toBe(false);
  });

  it('promotes MUXPAD_ADMINS on sign-in', async () => {
    proxy({ MUXPAD_ADMINS: 'boss@trayo.ai' });
    const { a } = app();
    const { body } = await me(a, { 'x-forwarded-email': 'boss@trayo.ai' });
    expect(body.user.role).toBe('admin');
    expect(body.admin).toBe(true);
  });

  it('ignores the email header without the proxy secret', async () => {
    proxy();
    const { a, db } = app();
    expect((await me(a, { 'x-forwarded-email': 'ana@trayo.ai' }, true)).status).toBe(401);
    const wrong = { 'x-forwarded-email': 'ana@trayo.ai', 'x-muxpad-proxy-secret': 'x'.repeat(34) };
    expect((await me(a, wrong)).status).toBe(401);
    expect(db.prepare('SELECT COUNT(*) AS n FROM users').get()).toEqual({ n: 0 });
    expect((await me(a, { 'x-forwarded-email': 'ana@trayo.ai' })).status).toBe(200);
  });

  it('names a pane from its key, and the install from its secret', async () => {
    proxy();
    const { a, db } = app();
    const id = await seedPane(db);
    const pane = await me(a, {
      'x-muxpad-pane': id,
      'x-muxpad-pane-key': paneKeyFor(id) as string,
    });
    expect(pane.body.kind).toBe('pane');
    const bad = await me(a, { 'x-muxpad-pane': id, 'x-muxpad-pane-key': 'nope' });
    expect(bad.status).toBe(401);
    const sys = await me(a, { 'x-muxpad-key': apiCredential() as string });
    expect(sys.body).toMatchObject({ kind: 'system', admin: true });
  });

  it('never accepts the legacy install cookie as the install', async () => {
    proxy();
    const { a } = app();
    const r = await me(a, { cookie: `muxpad_key=${apiCredential()}` });
    expect(r.status).toBe(401);
  });

  it('lets only an admin change a role', async () => {
    proxy({ MUXPAD_ADMINS: 'boss@trayo.ai' });
    const { a } = app();
    const ana = (await me(a, { 'x-forwarded-email': 'ana@trayo.ai' })).body.user;
    const patch = (who: string) =>
      a.request(`/api/users/${ana.id}`, {
        method: 'PATCH',
        headers: withProof({ 'x-forwarded-email': who, 'content-type': 'application/json' }),
        body: JSON.stringify({ role: 'admin' }),
      });
    expect((await patch('ana@trayo.ai')).status).toBe(403);
    const ok = await patch('boss@trayo.ai');
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { role: string }).role).toBe('admin');
  });
});
