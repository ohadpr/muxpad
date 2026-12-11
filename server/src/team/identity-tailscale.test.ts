import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { apiCredential, initApiAuth, resetApiAuthForTest } from '../api-auth.js';
import { __resetPaneKeys, initPaneKeys, paneKeyFor } from '../pane-key.js';
import { openDb } from '../store/db.js';
import { UserStore } from './UserStore.js';
import { authorTag, personName } from './authorship.js';
import {
  MAX_TAILSCALE_LOGIN,
  emailAllowed,
  hasInvisibleOrControl,
  isLoopbackHost,
  tailscaleLogin,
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
const viaServe = (login = 'owner@example.com', name = 'Olivia') => ({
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
  it('creates the account on first sight, keyed and named by the login, with no allowlist needed', async () => {
    tailscale();
    const { a, db } = app();
    const first = await me(a, viaServe());
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ mode: 'tailscale', kind: 'user', signOutUrl: null });
    expect(first.body.user).toMatchObject({
      email: 'owner@example.com',
      name: null,
      role: 'member',
    });
    const again = await me(a, viaServe());
    expect(again.body.user.id).toBe(first.body.user.id);
    expect(db.prepare('SELECT COUNT(*) AS n FROM users').get()).toEqual({ n: 1 });
    // What ownership chips, people lists and authorship tags print: the
    // login's local part — never the IdP profile name (review #4).
    expect(personName(first.body.user)).toBe('owner');
  });

  it('MUXPAD_ADMINS promotes, through the same upsertSeen path as proxy mode', async () => {
    tailscale({ MUXPAD_ADMINS: 'owner@example.com' });
    const { a } = app();
    const { body } = await me(a, viaServe());
    expect(body.user.role).toBe('admin');
    expect(body.admin).toBe(true);
  });

  /**
   * Review (codex/antigravity) #4 — the R3 live #5 attack, via the IdP instead
   * of the browser. serve stops a browser forging Tailscale-User-Name, but the
   * value is the member's own profile name: Bob renames his Google profile
   * "Olivia" or "boss@trayo.ai", and personName()/attribution prefer user.name.
   */
  it('a display name from the tailnet is never taken: Bob renamed "Olivia" is still bob', async () => {
    tailscale();
    const { a } = app();
    for (const spoof of ['Olivia', 'boss@trayo.ai', 'owner@example.com']) {
      const { body } = await me(a, viaServe('bob@example.com', spoof));
      expect(body.user.name).toBeNull();
      expect(personName(body.user)).toBe('bob');
      expect(authorTag(personName(body.user))).toBe('[from bob]');
    }
  });

  it('a name an earlier build stored from the header is forgotten on the next request', async () => {
    tailscale();
    const { a, db } = app();
    const users = new UserStore(db);
    users.upsertSeen('bob@example.com', { name: 'Olivia' });
    const { body } = await me(a, viaServe('bob@example.com', 'Olivia'));
    expect(body.user.name).toBeNull();
    expect(users.byEmail('bob@example.com')?.name).toBeNull();
  });

  it('decodes the RFC 2047 form Tailscale uses for a non-ASCII login', async () => {
    tailscale();
    const { a } = app();
    const { body } = await me(a, viaServe('=?utf-8?q?jos=C3=A9@example.com?=', 'X'));
    expect(body.user.email).toBe('josé@example.com');
    expect(tailscaleLogin('=?utf-8?q?a=C3=A9?= =?utf-8?q?=C3=A9@x.io?=')).toEqual({
      ok: true,
      login: 'aéé@x.io',
    });
    expect(tailscaleLogin('=?UTF-8?B?w6lAeC5pbw==?=')).toEqual({ ok: true, login: 'é@x.io' });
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
      ...viaServe('owner@example.com', 'Mallory'),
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
    for (const host of ['127.0.0.1', '127.0.0.2', '127.255.255.255'])
      expect(teamAuthStartupError({ MUXPAD_AUTH_MODE: 'tailscale', MUXPAD_HOST: host })).toBeNull();
    // `localhost` is a NAME: /etc/hosts decides what it binds, so it is no
    // guarantee and is refused (review: codex/antigravity #3).
    for (const host of [
      'localhost',
      'LOCALHOST',
      '0.0.0.0',
      '',
      '100.64.0.1',
      'this-machine.example-tailnet.ts.net',
    ])
      expect(
        teamAuthStartupError({ MUXPAD_AUTH_MODE: 'tailscale', MUXPAD_HOST: host }),
        host,
      ).toMatch(/loopback/);
    expect(isLoopbackHost('127.0.0.1.evil.com')).toBe(false);
    expect(isLoopbackHost('127.0.0.256')).toBe(false);
  });

  it('refuses an IPv6 loopback bind as UNSUPPORTED, not as approved', () => {
    // It is loopback, but listen() rejects '[::1]' and the server builds
    // http://127.0.0.1:<port> / http://::1:<port> elsewhere — a bind the gate
    // approved and the server then half-ran on (review correction to #3).
    for (const host of ['::1', '[::1]', '0:0:0:0:0:0:0:1', '::ffff:127.0.0.1', '::'])
      expect(
        teamAuthStartupError({ MUXPAD_AUTH_MODE: 'tailscale', MUXPAD_HOST: host }),
        host,
      ).toMatch(/IPv6 binds are not supported/);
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

/**
 * Review (codex/antigravity) #1: the LOGIN is the account key. It used to go
 * through the display-name cleaner, which cut it to 120 characters — so two
 * logins sharing their first 120 characters were ONE account, and a
 * MUXPAD_ADMINS entry equal to the shared prefix made the wrong person admin.
 */
describe('the login is an account key: lossless, or refused', () => {
  const prefix = `${'a'.repeat(120)}`;
  const loginA = `${prefix}-alice@example.com`;
  const loginB = `${prefix}-bob@example.com`;

  it('two long logins sharing 120 characters are two accounts', async () => {
    tailscale();
    const { a, db } = app();
    const ra = await me(a, viaServe(loginA, 'Alice'));
    const rb = await me(a, viaServe(loginB, 'Bob'));
    expect(ra.status).toBe(200);
    expect(rb.status).toBe(200);
    expect(ra.body.user.email).toBe(loginA);
    expect(rb.body.user.email).toBe(loginB);
    expect(ra.body.user.id).not.toBe(rb.body.user.id);
    expect(db.prepare('SELECT COUNT(*) AS n FROM users').get()).toEqual({ n: 2 });
  });

  it('admin and allowlist comparisons see the full login, not a prefix', async () => {
    tailscale({ MUXPAD_ADMINS: prefix, MUXPAD_AUTH_ALLOWED_EMAILS: prefix });
    const { a } = app();
    // A prefix of the login is neither the admin nor on the email allowlist.
    expect((await me(a, viaServe(loginA, 'Alice'))).status).toBe(401);
    vi.stubEnv('MUXPAD_AUTH_ALLOWED_EMAILS', loginA);
    vi.stubEnv('MUXPAD_ADMINS', loginA);
    const ok = await me(a, viaServe(loginA, 'Alice'));
    expect(ok.body.user.role).toBe('admin');
    vi.stubEnv('MUXPAD_AUTH_ALLOWED_EMAILS', `${loginA},${loginB}`);
    expect((await me(a, viaServe(loginB, 'Bob'))).body.user.role).toBe('member');
  });

  it(`a login longer than ${MAX_TAILSCALE_LOGIN} characters is refused, not shortened`, async () => {
    tailscale();
    const { a, db } = app();
    const long = `${'x'.repeat(MAX_TAILSCALE_LOGIN)}@example.com`;
    const r = await get(a, '/api/workspaces', viaServe(long, 'Long'));
    expect(r.status).toBe(401);
    expect(r.body.error.message).toMatch(/longer than 254/);
    expect(db.prepare('SELECT COUNT(*) AS n FROM users').get()).toEqual({ n: 0 });
    const edge = `${'x'.repeat(MAX_TAILSCALE_LOGIN - '@example.com'.length)}@example.com`;
    expect((await me(a, viaServe(edge, 'Edge'))).body.user.email).toBe(edge);
  });

  it('a control character in a login is refused, not stripped into another login', async () => {
    tailscale({ MUXPAD_ADMINS: 'boss@example.com' });
    const { a, db } = app();
    const r = await get(a, '/api/workspaces', viaServe('bo\u0007ss@example.com', 'X'));
    expect(r.status).toBe(401);
    expect(r.body.error.message).toMatch(/control, invisible or space characters/);
    expect(db.prepare('SELECT COUNT(*) AS n FROM users').get()).toEqual({ n: 0 });
    expect(tailscaleLogin('=?utf-8?q?bo=07ss@example.com?=')).toMatchObject({ ok: false });
  });
});

/**
 * Review (codex/antigravity) #5: the old filter stopped only ASCII C0 and DEL.
 * C1 controls (incl. CSI), zero-width and BiDi format characters, NBSP and the
 * line/paragraph separators all survived it into an identity that is rendered
 * in chips, [from …] tags and Slack attribution. Each is now refused — in the
 * tailscale login AND in any mode's email (emailAllowed).
 */
describe('an identity may not contain invisible, reordering or control characters', () => {
  const BAD: Array<[string, string]> = [
    ['U+202E RLO', '\u202e'],
    ['U+200F RLM', '\u200f'],
    ['U+2066 LRI', '\u2066'],
    ['U+200B ZWSP', '\u200b'],
    ['U+00AD soft hyphen', '\u00ad'],
    ['U+00A0 NBSP', '\u00a0'],
    ['U+0085 NEL (C1)', '\u0085'],
    ['U+009B CSI (C1)', '\u009b'],
    ['U+2028 line sep', '\u2028'],
    ['U+2029 paragraph sep', '\u2029'],
    ['U+FEFF BOM', '\ufeff'],
  ];

  for (const [label, ch] of BAD)
    it(`tailscale login with ${label} is refused, and no account is made`, async () => {
      tailscale();
      const { a, db } = app();
      // As Tailscale would send it: non-ASCII arrives RFC 2047 Q-encoded.
      const q = [...Buffer.from(ch, 'utf8')]
        .map((b) => `=${b.toString(16).toUpperCase().padStart(2, '0')}`)
        .join('');
      const r = await get(a, '/api/workspaces', viaServe(`=?utf-8?q?bo${q}b@example.com?=`, 'X'));
      expect(r.status).toBe(401);
      expect(db.prepare('SELECT COUNT(*) AS n FROM users').get()).toEqual({ n: 0 });
    });

  it('the same characters cannot name a person in proxy mode either', () => {
    const cfg = teamAuthConfig({
      MUXPAD_AUTH_MODE: 'proxy',
      MUXPAD_AUTH_ALLOWED_DOMAIN: 'trayo.ai',
    });
    expect(emailAllowed('ana@trayo.ai', cfg)).toBe(true);
    for (const [, ch] of BAD) expect(emailAllowed(`an${ch}a@trayo.ai`, cfg)).toBe(false);
  });

  it('ordinary non-ASCII letters are still fine', () => {
    expect(hasInvisibleOrControl('josé.müller@example.com')).toBe(false);
  });
});

/**
 * Review (codex/antigravity) #2: Funnel did not fail closed. The marker only
 * meant "no Tailscale identity", and the request then fell through to the pane
 * key and the install key. A funnel request is the public internet: refused
 * before any credential, on HTTP and on the upgrade.
 */
describe('Funnel is refused outright, whatever else the request carries', () => {
  const FUNNEL = { 'tailscale-funnel-request': '?1' };

  it('a valid pane key does not carry a funnel request in', async () => {
    tailscale();
    const { a, db } = app();
    const id = await seedPane(db);
    const key = { 'x-muxpad-pane': id, 'x-muxpad-pane-key': paneKeyFor(id) as string };
    expect((await me(a, key)).status).toBe(200);
    const r = await me(a, { ...key, ...FUNNEL });
    expect(r.status).toBe(401);
    expect(r.body.error.message).toMatch(/Funnel/);
  });

  it('nor does the install key, by header or Bearer', async () => {
    tailscale();
    const { a } = app();
    const k = apiCredential() as string;
    expect((await me(a, { 'x-muxpad-key': k })).status).toBe(200);
    expect((await me(a, { 'x-muxpad-key': k, ...FUNNEL })).status).toBe(401);
    expect((await me(a, { authorization: `Bearer ${k}`, ...FUNNEL })).status).toBe(401);
  });

  it('nor are exempt paths (the shell, health) served to it', async () => {
    tailscale();
    const { a } = app();
    expect((await a.request('/index.html', { headers: FUNNEL })).status).toBe(401);
    expect((await a.request('/api/health', { headers: FUNNEL })).status).toBe(401);
  });

  it('the marker means nothing outside tailscale mode (proxy has no funnel path)', async () => {
    const { a } = app();
    const k = apiCredential() as string;
    expect((await me(a, { 'x-muxpad-key': k, ...FUNNEL })).status).toBe(200);
  });

  it('the WebSocket upgrade refuses it too, even with the install key and a pane key', async () => {
    const { createServer } = await import('node:http');
    const { WebSocket } = await import('ws');
    const { attachWsServer } = await import('../ws.js');
    const { EventBus } = await import('../events.js');
    const { PtydCache } = await import('../ptyd-cache.js');
    tailscale();
    const db = openDb(':memory:');
    const id = await seedPane(db);
    const http = createServer();
    const ws = attachWsServer({
      http,
      db,
      events: new EventBus(),
      cache: new PtydCache(),
      ptyd: { on: () => {} } as never,
    });
    try {
      await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
      const port = (http.address() as { port: number }).port;
      const open = (headers: Record<string, string>) =>
        new Promise<string>((resolve) => {
          const s = new WebSocket(`ws://127.0.0.1:${port}/ws/events`, { headers });
          s.once('open', () => {
            s.terminate();
            resolve('open');
          });
          s.once('unexpected-response', (_q, res) => resolve(`refused ${res.statusCode}`));
          s.once('error', () => resolve('error'));
        });
      const creds = {
        'x-muxpad-key': apiCredential() as string,
        'x-muxpad-pane': id,
        'x-muxpad-pane-key': paneKeyFor(id) as string,
      };
      expect(await open(viaServe())).toBe('open');
      expect(await open({ 'x-muxpad-key': apiCredential() as string })).toBe('open');
      expect(await open({ ...viaServe(), ...FUNNEL })).not.toBe('open');
      expect(await open({ 'x-muxpad-key': apiCredential() as string, ...FUNNEL })).not.toBe('open');
      expect(await open({ ...creds, ...FUNNEL })).not.toBe('open');
    } finally {
      await ws.close();
      await new Promise<void>((r) => http.close(() => r()));
    }
  });
});
