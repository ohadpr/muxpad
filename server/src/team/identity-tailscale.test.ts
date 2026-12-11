import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { apiCredential, initApiAuth, resetApiAuthForTest } from '../api-auth.js';
import { __resetPaneKeys, initPaneKeys, paneKeyFor } from '../pane-key.js';
import { openDb } from '../store/db.js';
import { UserStore } from './UserStore.js';
import { personName } from './authorship.js';
import {
  decodeTailscaleHeader,
  emailAllowed,
  isLoopbackHost,
  teamAuth,
  teamAuthConfig,
  teamAuthStartupError,
} from './identity.js';
import { teamUserRoutes } from './routes.js';
import { TEST_PROXY_SECRET, seedPane } from './test-support.js';

/**
 * MUXPAD_AUTH_MODE=tailscale: the person is whoever `tailscale serve` says,
 * from tailscale-user-login / tailscale-user-name (docs/team/TAILSCALE-AUTH.md).
 */

const dir = mkdtempSync(join(tmpdir(), 'muxpad-team-ts-'));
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
  a.get('/api/workspaces', (c) => c.json([]));
  a.get('/api/health', (c) => c.json({ ok: true }));
  a.get('/index.html', (c) => c.text('shell'));
  return { a, db };
}
const get = async (a: Hono, path: string, headers: Record<string, string> = {}) => {
  const r = await a.request(path, { headers });
  return { status: r.status, body: (await r.json()) as Record<string, any> };
};
const me = (a: Hono, headers: Record<string, string> = {}) => get(a, '/api/me', headers);
/** Exactly what serve sent on this machine, measured 2026-12-10. */
const viaServe = (login = 'ohadpr@gmail.com', name = 'Ohad') => ({
  'tailscale-user-login': login,
  'tailscale-user-name': name,
  'tailscale-user-profile-pic': 'https://lh3.googleusercontent.com/a/x',
  'tailscale-headers-info': 'https://tailscale.com/s/serve-headers',
});
const tailscale = (extra: Record<string, string> = {}) => {
  vi.stubEnv('MUXPAD_AUTH_MODE', 'tailscale');
  for (const [k, v] of Object.entries(extra)) vi.stubEnv(k, v);
};

describe('tailscale mode: who the tailnet says you are', () => {
  it('creates the account on first sight, named by Tailscale, with no allowlist needed', async () => {
    tailscale();
    const { a, db } = app();
    const first = await me(a, viaServe());
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ mode: 'tailscale', kind: 'user', signOutUrl: null });
    expect(first.body.user).toMatchObject({
      email: 'ohadpr@gmail.com',
      name: 'Ohad',
      role: 'member',
    });
    const again = await me(a, viaServe());
    expect(again.body.user.id).toBe(first.body.user.id);
    expect(db.prepare('SELECT COUNT(*) AS n FROM users').get()).toEqual({ n: 1 });
    // What ownership chips, people lists and authorship tags print.
    expect(personName(first.body.user)).toBe('Ohad');
  });

  it('MUXPAD_ADMINS promotes, through the same upsertSeen path as proxy mode', async () => {
    tailscale({ MUXPAD_ADMINS: 'ohadpr@gmail.com' });
    const { a } = app();
    const { body } = await me(a, viaServe());
    expect(body.user.role).toBe('admin');
    expect(body.admin).toBe(true);
  });

  it('a login with no name falls back to the email, and a rename follows the tailnet', async () => {
    tailscale();
    const { a } = app();
    const bare = await me(a, viaServe('ana@example.com', ''));
    expect(bare.body.user.name).toBeNull();
    expect(personName(bare.body.user)).toBe('ana');
    const named = await me(a, viaServe('ana@example.com', 'Ana B'));
    expect(named.body.user.name).toBe('Ana B');
  });

  it('decodes the RFC 2047 form Tailscale uses for a non-ASCII name', async () => {
    tailscale();
    const { a } = app();
    const { body } = await me(a, viaServe('jose@example.com', '=?utf-8?q?Jos=C3=A9_P=C3=A9rez?='));
    expect(body.user.name).toBe('José Pérez');
    expect(decodeTailscaleHeader('=?utf-8?q?=C3=A9?= =?utf-8?q?=C3=A9?=')).toBe('éé');
    expect(decodeTailscaleHeader('=?UTF-8?B?w6k=?=')).toBe('é');
    expect(decodeTailscaleHeader('plain Ohad')).toBe('plain Ohad');
    expect(decodeTailscaleHeader('a\u0000b\nc')).toBe('abc');
  });

  it('with no tailscale identity the API refuses, and says why', async () => {
    tailscale();
    const { a } = app();
    const r = await get(a, '/api/workspaces');
    expect(r.status).toBe(401);
    expect(r.body.error).toMatchObject({
      code: 'unauthenticated',
      mode: 'tailscale',
      claimed: null,
    });
    expect(r.body.error.message).toMatch(/without going through `tailscale serve`/);
    expect(r.body.error.hint).toMatch(/tailnet https/);
    // health and the app shell stay open, so the page can show that message.
    expect((await a.request('/api/health')).status).toBe(200);
    expect((await a.request('/index.html')).status).toBe(200);
  });

  it('honours MUXPAD_AUTH_ALLOWED_DOMAIN as an extra filter when someone set it', async () => {
    tailscale({ MUXPAD_AUTH_ALLOWED_DOMAIN: 'trayo.ai' });
    const { a, db } = app();
    const out = await get(a, '/api/workspaces', viaServe('eve@gmail.com', 'Eve'));
    expect(out.status).toBe(401);
    expect(out.body.error.claimed).toBe('eve@gmail.com');
    expect(out.body.error.message).toMatch(/do not admit/);
    expect(db.prepare('SELECT COUNT(*) AS n FROM users').get()).toEqual({ n: 0 });
    expect((await me(a, viaServe('ana@trayo.ai', 'Ana'))).status).toBe(200);
    // …and the emails list widens it, as in proxy mode.
    vi.stubEnv('MUXPAD_AUTH_ALLOWED_EMAILS', 'eve@gmail.com');
    expect((await me(a, viaServe('eve@gmail.com', 'Eve'))).status).toBe(200);
  });

  it('a disabled person is nobody', async () => {
    tailscale();
    const { a, db } = app();
    const u = (await me(a, viaServe())).body.user;
    new UserStore(db).setDisabled(u.id, Date.now());
    const r = await get(a, '/api/workspaces', viaServe());
    expect(r.status).toBe(401);
    expect(r.body.error.message).toMatch(/disabled/);
  });

  it('refuses Funnel traffic even if a login header somehow rode along', async () => {
    tailscale();
    const { a } = app();
    const r = await get(a, '/api/workspaces', {
      ...viaServe(),
      'tailscale-funnel-request': '?1',
    });
    expect(r.status).toBe(401);
    expect(r.body.error.message).toMatch(/Funnel/);
  });

  it('panes and the install are named exactly as in proxy mode', async () => {
    tailscale();
    const { a, db } = app();
    const id = await seedPane(db);
    const pane = await me(a, {
      'x-muxpad-pane': id,
      'x-muxpad-pane-key': paneKeyFor(id) as string,
    });
    expect(pane.body.kind).toBe('pane');
    expect((await me(a, { 'x-muxpad-pane': id, 'x-muxpad-pane-key': 'nope' })).status).toBe(401);
    expect((await me(a, { 'x-muxpad-pane': 'gone', 'x-muxpad-pane-key': 'x' })).status).toBe(401);
    const sys = await me(a, { 'x-muxpad-key': apiCredential() as string });
    expect(sys.body).toMatchObject({ kind: 'system', admin: true });
    // never the legacy browser cookie
    expect((await me(a, { cookie: `muxpad_key=${apiCredential()}` })).status).toBe(401);
  });
});

describe('each mode reads only its own identity headers', () => {
  it('tailscale mode ignores the oauth2-proxy email and secret', async () => {
    tailscale({ MUXPAD_AUTH_PROXY_SECRET: TEST_PROXY_SECRET });
    const { a, db } = app();
    const r = await me(a, {
      'x-forwarded-email': 'boss@trayo.ai',
      'x-muxpad-proxy-secret': TEST_PROXY_SECRET,
    });
    expect(r.status).toBe(401);
    expect(db.prepare('SELECT COUNT(*) AS n FROM users').get()).toEqual({ n: 0 });
  });

  it('proxy mode ignores tailscale-user-* entirely', async () => {
    vi.stubEnv('MUXPAD_AUTH_MODE', 'proxy');
    vi.stubEnv('MUXPAD_AUTH_ALLOWED_DOMAIN', 'gmail.com');
    vi.stubEnv('MUXPAD_AUTH_PROXY_SECRET', TEST_PROXY_SECRET);
    const { a, db } = app();
    expect((await me(a, viaServe())).status).toBe(401);
    // Even WITH the proxy's proof, the person is the proxy's email and the
    // tailscale name is not taken (review R3 live #5 still holds there).
    const both = await me(a, {
      ...viaServe('ohadpr@gmail.com', 'Mallory'),
      'x-forwarded-email': 'ana@gmail.com',
      'x-muxpad-proxy-secret': TEST_PROXY_SECRET,
    });
    expect(both.body.user).toMatchObject({ email: 'ana@gmail.com', name: null });
    expect(db.prepare('SELECT COUNT(*) AS n FROM users').get()).toEqual({ n: 1 });
  });

  it('auth off ignores tailscale-user-* (still the install)', async () => {
    const { a } = app();
    const { body } = await me(a, viaServe());
    expect(body).toMatchObject({ mode: 'off', kind: 'system', user: null });
  });
});

describe('tailscale mode: boot', () => {
  it('is a known mode, and a team one', () => {
    const cfg = teamAuthConfig({ MUXPAD_AUTH_MODE: 'Tailscale' });
    expect(cfg).toMatchObject({ mode: 'tailscale', invalidMode: null });
    expect(teamAuthStartupError({ MUXPAD_AUTH_MODE: 'tailscale' })).toBeNull();
    expect(teamAuthStartupError({ MUXPAD_AUTH_MODE: 'tailscal' })).toMatch(/not a mode/);
  });

  it('needs no proxy secret and no allowlist', () => {
    expect(
      emailAllowed('anyone@anywhere.dev', teamAuthConfig({ MUXPAD_AUTH_MODE: 'tailscale' })),
    ).toBe(true);
    // still not an email → nobody
    expect(emailAllowed('not-an-email', teamAuthConfig({ MUXPAD_AUTH_MODE: 'tailscale' }))).toBe(
      false,
    );
    // proxy mode is unchanged: fails closed with no list
    expect(emailAllowed('ana@trayo.ai', teamAuthConfig({ MUXPAD_AUTH_MODE: 'proxy' }))).toBe(false);
  });

  it('refuses to boot bound anywhere but loopback — the headers would be forgeable', () => {
    for (const host of ['127.0.0.1', 'localhost', '::1', '[::1]', '127.0.0.2'])
      expect(teamAuthStartupError({ MUXPAD_AUTH_MODE: 'tailscale', MUXPAD_HOST: host })).toBeNull();
    for (const host of ['0.0.0.0', '::', '', '100.118.83.18', 'dt-mac-mini.west-hydra.ts.net'])
      expect(
        teamAuthStartupError({ MUXPAD_AUTH_MODE: 'tailscale', MUXPAD_HOST: host }),
        host,
      ).toMatch(/loopback/);
    expect(isLoopbackHost('127.0.0.1.evil.com')).toBe(false);
  });
});

describe('tailscale mode is a team mode all the way down', () => {
  it("the guard still scopes one person away from another person's chat", async () => {
    tailscale();
    const db = openDb(':memory:');
    const users = new UserStore(db);
    const ana = users.upsertSeen('ana@example.com');
    users.upsertSeen('bo@example.com');
    const { createApp } = await import('../server.js');
    const { EventBus } = await import('../events.js');
    const { PtydCache } = await import('../ptyd-cache.js');
    const { runAs } = await import('./actor.js');
    const { WorkspaceStore } = await import('../store/WorkspaceStore.js');
    const { TabStore } = await import('../store/TabStore.js');
    const app = createApp({
      db,
      ptyd: {} as never,
      cache: new PtydCache(),
      dataDir: mkdtempSync(join(tmpdir(), 'muxpad-ts-guard-')),
      events: new EventBus(),
    });
    const tab = runAs({ kind: 'user', user: ana }, () => {
      const w = new WorkspaceStore(db).create({ name: 'ana' });
      const t = new TabStore(db).create({ name: 'chat', layout: 'x', workspace_id: w.id });
      db.prepare("UPDATE tabs SET visibility = 'private' WHERE id = ?").run(t.id);
      return t;
    });
    const asAna = await app.request(`/api/tabs/${tab.id}`, {
      headers: viaServe('ana@example.com', 'Ana'),
    });
    const asBo = await app.request(`/api/tabs/${tab.id}`, {
      headers: viaServe('bo@example.com', 'Bo'),
    });
    expect(asAna.status).toBe(200);
    expect([403, 404]).toContain(asBo.status);
  });
});
