import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  apiCredential,
  initApiAuth,
  markBrowserIssued,
  resetApiAuthForTest,
  rotateIfBrowserIssued,
} from '../api-auth.js';
import { __resetPaneKeys, initPaneKeys, paneKeyFor, verifyPaneKey } from '../pane-key.js';
import { PaneStore } from '../store/PaneStore.js';
import { TabStore } from '../store/TabStore.js';
import { WorkspaceStore } from '../store/WorkspaceStore.js';
import { openDb } from '../store/db.js';
import { runnerUpgradeRefusal } from '../ws.js';
import { UserStore } from './UserStore.js';
import { installPaneOwnerResolver } from './access.js';
import { runAs } from './actor.js';
import { githubRoutes } from './connectors/github-app.js';
import {
  isAdmin,
  principalForNodeHeaders,
  setPaneUserResolver,
  teamAuth,
  teamAuthConfig,
  teamAuthStartupError,
} from './identity.js';
import { teamUserRoutes } from './routes.js';
import { TEST_PROXY_SECRET, asPerson, seedPane } from './test-support.js';

/**
 * Review R1 — identity. Each block names the finding it pins.
 */
const dir = mkdtempSync(join(tmpdir(), 'muxpad-r1-id-'));
beforeAll(() => {
  initApiAuth(dir);
  initPaneKeys(dir);
});
afterAll(() => {
  resetApiAuthForTest();
  __resetPaneKeys();
});
afterEach(() => {
  vi.unstubAllEnvs();
  setPaneUserResolver(null);
});

const proxy = (extra: Record<string, string> = {}) => {
  vi.stubEnv('MUXPAD_AUTH_MODE', 'proxy');
  vi.stubEnv('MUXPAD_AUTH_ALLOWED_DOMAIN', 'trayo.ai');
  vi.stubEnv('MUXPAD_AUTH_PROXY_SECRET', TEST_PROXY_SECRET);
  for (const [k, v] of Object.entries(extra)) vi.stubEnv(k, v);
};

function app() {
  const db = openDb(':memory:');
  const a = new Hono();
  a.use('*', teamAuth({ db }));
  a.route('/api', teamUserRoutes({ db }));
  return { a, db };
}
const me = async (a: Hono, headers: Record<string, string>) => {
  const r = await a.request('/api/me', { headers });
  return { status: r.status, body: (await r.json()) as Record<string, any> };
};

describe('I1/C2 (critical): an email header is not an identity without the proxy proof', () => {
  it('refuses to boot proxy mode without a proxy secret', () => {
    expect(
      teamAuthStartupError({ MUXPAD_AUTH_MODE: 'proxy', MUXPAD_AUTH_ALLOWED_DOMAIN: 'trayo.ai' }),
    ).toMatch(/MUXPAD_AUTH_PROXY_SECRET/);
    expect(
      teamAuthStartupError({
        MUXPAD_AUTH_MODE: 'proxy',
        MUXPAD_AUTH_ALLOWED_DOMAIN: 'trayo.ai',
        MUXPAD_AUTH_PROXY_SECRET: 'short',
      }),
    ).toMatch(/16 characters/);
    expect(
      teamAuthStartupError({
        MUXPAD_AUTH_MODE: 'proxy',
        MUXPAD_AUTH_PROXY_SECRET: TEST_PROXY_SECRET,
      }),
    ).toMatch(/ALLOWED_DOMAIN/);
    expect(
      teamAuthStartupError({
        MUXPAD_AUTH_MODE: 'proxy',
        MUXPAD_AUTH_ALLOWED_DOMAIN: 'trayo.ai',
        MUXPAD_AUTH_PROXY_SECRET: TEST_PROXY_SECRET,
      }),
    ).toBeNull();
    expect(teamAuthStartupError({})).toBeNull();
  });

  it('a loopback client sending only the email header is nobody — and creates no account', async () => {
    // Even if the server were started without a secret, no header is trusted.
    vi.stubEnv('MUXPAD_AUTH_MODE', 'proxy');
    vi.stubEnv('MUXPAD_AUTH_ALLOWED_DOMAIN', 'trayo.ai');
    const { a, db } = app();
    expect((await me(a, { 'x-forwarded-email': 'boss@trayo.ai' })).status).toBe(401);
    expect(
      (await me(a, { 'x-forwarded-email': 'boss@trayo.ai', 'x-muxpad-proxy-secret': '' })).status,
    ).toBe(401);
    expect(db.prepare('SELECT COUNT(*) AS n FROM users').get()).toEqual({ n: 0 });
  });
});

describe('I6/L3: an unknown auth mode fails closed', () => {
  it('a typo is not "off"', async () => {
    expect(teamAuthConfig({ MUXPAD_AUTH_MODE: 'proxyy' }).mode).toBe('proxy');
    expect(teamAuthStartupError({ MUXPAD_AUTH_MODE: 'Proxy ' })).not.toMatch(/not a mode/);
    expect(teamAuthStartupError({ MUXPAD_AUTH_MODE: 'on' })).toMatch(/not a mode/);
    vi.stubEnv('MUXPAD_AUTH_MODE', 'google');
    const { a } = app();
    // Off mode would answer every caller as the install, an admin.
    expect((await me(a, {})).status).toBe(401);
    expect((await me(a, { 'x-muxpad-key': apiCredential() as string })).status).toBe(401);
  });
});

describe('I4: a caller that names a pane must prove it', () => {
  it('a wrong pane key plus the install key is refused, not promoted to the install', async () => {
    proxy();
    const { a } = app();
    const r = await me(a, {
      'x-muxpad-pane': '01OTHER',
      'x-muxpad-pane-key': 'deadbeef',
      'x-muxpad-key': apiCredential() as string,
    });
    expect(r.status).toBe(401);
  });

  it('accepts the MUXPAD_PANE_PROOF spelling of the key', async () => {
    proxy();
    const { a, db } = app();
    const id = await seedPane(db);
    const r = await me(a, {
      'x-muxpad-pane': id,
      'x-muxpad-pane-proof': paneKeyFor(id) as string,
    });
    expect(r.body.kind).toBe('pane');
  });

  it('a deleted chat’s key (still a valid HMAC) is nobody', async () => {
    proxy();
    const { a } = app();
    const r = await me(a, {
      'x-muxpad-pane': '01GONE',
      'x-muxpad-pane-key': paneKeyFor('01GONE') as string,
    });
    expect(r.status).toBe(401);
  });
});

describe('I7: a malformed pane key is a refusal, never a throw', () => {
  it('non-ASCII of the right JS length', () => {
    const want = paneKeyFor('01PANE') as string;
    const evil = 'é'.repeat(want.length);
    expect(() => verifyPaneKey('01PANE', evil)).not.toThrow();
    expect(verifyPaneKey('01PANE', evil)).toBe(false);
    expect(verifyPaneKey('01PANE', want.toUpperCase())).toBe(false);
    expect(verifyPaneKey('01PANE', want)).toBe(true);
  });

  it('the raw upgrade path returns null instead of crashing the daemon', () => {
    proxy();
    const db = openDb(':memory:');
    const want = paneKeyFor('01PANE') as string;
    expect(
      principalForNodeHeaders(
        { 'x-muxpad-pane': '01PANE', 'x-muxpad-pane-key': 'é'.repeat(want.length) },
        db,
      ),
    ).toBeNull();
  });
});

describe('I2/V1 (critical): a runner socket is bound to its own pane', () => {
  it('a pane credential may open only its own runner socket', () => {
    const pane = (paneId: string) => ({ kind: 'pane' as const, paneId, user: null });
    expect(runnerUpgradeRefusal(pane('01A'), '01A')).toBeNull();
    expect(runnerUpgradeRefusal(pane('01A'), '01B')).toMatch(/only run its own/);
    expect(runnerUpgradeRefusal({ kind: 'system' }, '01B')).toBeNull();
    const user = { id: 'u', email: 'a@trayo.ai', name: null, role: 'member' } as never;
    expect(runnerUpgradeRefusal({ kind: 'user', user }, '01B')).toMatch(/for runners/);
  });
});

describe('I5: a key handed to a browser in solo mode dies with the switch to team mode', () => {
  it('rotates once, then is quiet', () => {
    const d = mkdtempSync(join(tmpdir(), 'muxpad-r1-rot-'));
    initApiAuth(d);
    const before = apiCredential();
    expect(rotateIfBrowserIssued(d)).toBe(false);
    markBrowserIssued();
    expect(existsSync(join(d, 'api-secret.browser-issued'))).toBe(true);
    expect(rotateIfBrowserIssued(d)).toBe(true);
    const after = apiCredential();
    expect(after).not.toBe(before);
    expect(readFileSync(join(d, 'api-secret'), 'utf8').trim()).toBe(after);
    expect(existsSync(join(d, 'api-secret.browser-issued'))).toBe(false);
    expect(rotateIfBrowserIssued(d)).toBe(false);
    initApiAuth(dir);
  });
});

describe('I8 + A11: decisions about people are made by a signed-in admin', () => {
  async function setup() {
    proxy({ MUXPAD_ADMINS: 'boss@trayo.ai' });
    const { a, db } = app();
    const boss = (await me(a, asPerson('boss@trayo.ai'))).body.user;
    const ana = (await me(a, asPerson('ana@trayo.ai'))).body.user;
    const patch = (id: string, headers: Record<string, string>, body: unknown) =>
      a.request(`/api/users/${id}`, {
        method: 'PATCH',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    return { a, db, boss, ana, patch };
  }

  it('a configured admin cannot be demoted from the UI (it would silently come back)', async () => {
    const { boss, patch } = await setup();
    const r = await patch(boss.id, asPerson('boss@trayo.ai'), { role: 'member' });
    expect(r.status).toBe(409);
  });

  it('the install key and an admin’s agent cannot change roles or caps', async () => {
    const { db, boss, ana, patch } = await setup();
    installPaneOwnerResolver();
    const users = new UserStore(db);
    const pane = runAs({ kind: 'user', user: users.get(boss.id) as never }, () => {
      const w = new WorkspaceStore(db).create({ name: 'B' });
      const t = new TabStore(db).create({ name: 't', layout: 'x', workspace_id: w.id });
      return new PaneStore(db).create({ tab_id: t.id, face: 'chat' });
    });
    const asAgent = {
      'x-muxpad-pane': pane.id,
      'x-muxpad-pane-key': paneKeyFor(pane.id) as string,
    };
    expect((await patch(ana.id, asAgent, { role: 'admin' })).status).toBe(403);
    const sys = { 'x-muxpad-key': apiCredential() as string };
    expect((await patch(ana.id, sys, { daily_cap_usd: 1000 })).status).toBe(403);
    expect((await patch(ana.id, asPerson('boss@trayo.ai'), { role: 'admin' })).status).toBe(200);
  });
});

describe('V17: with sign-in off, a pane is the one person — team rules do not bite', () => {
  it('is admin in solo mode, not under a simulated person or in proxy mode', () => {
    const p = { kind: 'pane' as const, paneId: '01A', user: null };
    expect(isAdmin(p)).toBe(true);
    vi.stubEnv('MUXPAD_DEV_USER', 'dev@trayo.ai');
    expect(isAdmin(p)).toBe(false);
    vi.unstubAllEnvs();
    proxy();
    expect(isAdmin(p)).toBe(false);
  });
});

describe('C3: the git credential is for a pane that exists, and never cached', () => {
  it('refuses the install key and a forged pane; answers no-store', async () => {
    proxy();
    const db = openDb(':memory:');
    installPaneOwnerResolver();
    const ana = new UserStore(db).upsertSeen('ana@trayo.ai');
    const pane = runAs({ kind: 'user', user: ana }, () => {
      const w = new WorkspaceStore(db).create({ name: 'A' });
      const t = new TabStore(db).create({ name: 't', layout: 'x', workspace_id: w.id });
      return new PaneStore(db).create({ tab_id: t.id, face: 'chat' });
    });
    const { privateKey } = await import('node:crypto').then((c) =>
      c.generateKeyPairSync('rsa', { modulusLength: 2048 }),
    );
    const a = new Hono();
    a.use('*', teamAuth({ db }));
    a.route(
      '/api/github',
      githubRoutes({
        db,
        config: () => ({
          appId: '1',
          installationId: '2',
          privateKey: privateKey.export({ type: 'pkcs1', format: 'pem' }) as string,
        }),
        fetch: (async () =>
          new Response(
            JSON.stringify({
              token: 'ghs_x',
              expires_at: '2099-01-01T00:00:00Z',
              // GET /repos/trayoai/api, which R3 (F4) resolves first
              id: 7,
              full_name: 'trayoai/api',
            }),
            { status: 201 },
          )) as typeof fetch,
      } as never),
    );
    const get = (h: Record<string, string>) =>
      a.request('/api/github/credential?repo=trayoai/api', { headers: h });
    expect((await get({ 'x-muxpad-key': apiCredential() as string })).status).toBe(403);
    const ghost = {
      'x-muxpad-pane': '01GHOST',
      'x-muxpad-pane-key': paneKeyFor('01GHOST') as string,
    };
    expect([401, 403]).toContain((await get(ghost)).status);
    const ok = await get({
      'x-muxpad-pane': pane.id,
      'x-muxpad-pane-key': paneKeyFor(pane.id) as string,
    });
    expect(ok.status).toBe(200);
    expect(ok.headers.get('cache-control')).toBe('no-store');
  });
});

describe('I9: with team sign-in, the legacy key gate does not block a signed-in socket', () => {
  it('a person through the proxy opens the event stream with no install key', async () => {
    const { createServer } = await import('node:http');
    const { WebSocket } = await import('ws');
    const { attachWsServer } = await import('../ws.js');
    const { EventBus } = await import('../events.js');
    const { PtydCache } = await import('../ptyd-cache.js');
    vi.stubEnv('MUXPAD_API_AUTH', 'enforce');
    vi.stubEnv('MUXPAD_AUTH_MODE', 'proxy');
    vi.stubEnv('MUXPAD_AUTH_PROXY_SECRET', TEST_PROXY_SECRET);
    vi.stubEnv('MUXPAD_AUTH_ALLOWED_DOMAIN', 'trayo.ai');
    const db = openDb(':memory:');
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
      expect(await open(asPerson('ana@trayo.ai'))).toBe('open');
      // …and without the proof it is still nobody.
      expect(await open({ 'x-forwarded-email': 'ana@trayo.ai' })).not.toBe('open');
    } finally {
      await ws.close();
      await new Promise<void>((r) => http.close(() => r()));
    }
  });
});
