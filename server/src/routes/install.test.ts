import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { initApiAuth, resetApiAuthForTest } from '../api-auth.js';
import { EventBus } from '../events.js';
import { __resetPaneKeys, initPaneKeys, paneKeyFor } from '../pane-key.js';
import { PtydCache } from '../ptyd-cache.js';
import type { PtydClient } from '../ptyd-client/PtydClient.js';
import { createApp } from '../server.js';
import { openDb } from '../store/db.js';
import { UserStore } from '../team/UserStore.js';
import { teamAuth } from '../team/identity.js';
import { seedPane } from '../team/test-support.js';
import { installRoutes } from './install.js';

/**
 * Settings → Installation over HTTP, through the REAL app and guard: who may
 * read it, who may change it, and that solo mode is untouched. The refusals
 * are the point — the UI hides the section from members, and these prove the
 * server would refuse them anyway.
 */
const keys = mkdtempSync(join(tmpdir(), 'muxpad-install-keys-'));
beforeAll(() => {
  initApiAuth(keys);
  initPaneKeys(keys);
});
afterAll(() => {
  resetApiAuthForTest();
  __resetPaneKeys();
});

let dataDir: string;
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'muxpad-install-'));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dataDir, { recursive: true, force: true });
});

function build() {
  const db = openDb(':memory:');
  const app = createApp({
    db,
    ptyd: {} as unknown as PtydClient,
    cache: new PtydCache(),
    dataDir,
    events: new EventBus(),
  });
  return { db, app };
}

const as = (login: string) => ({ 'tailscale-user-login': login });
const BOSS = as('boss@example.com');
const BOB = as('bob@example.com');

async function call(
  app: ReturnType<typeof build>['app'],
  method: string,
  path: string,
  headers: Record<string, string>,
  body?: unknown,
) {
  const r = await app.request(path, {
    method,
    headers: { ...headers, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: r.status, body: (await r.json().catch(() => null)) as Record<string, any> };
}

function team() {
  vi.stubEnv('MUXPAD_AUTH_MODE', 'tailscale');
  vi.stubEnv('MUXPAD_HOST', '127.0.0.1');
  vi.stubEnv('MUXPAD_ADMINS', 'boss@example.com');
}

describe('team mode: installation settings are admin-only, on the server', () => {
  it('a member cannot read them — the guard and the handler both refuse', async () => {
    team();
    const { app } = build();
    const r = await call(app, 'GET', '/api/install', BOB);
    expect(r.status).toBe(403);
    expect(JSON.stringify(r.body)).not.toContain('dataDir');
  });

  it('a member cannot change the remote browser, and nothing is written', async () => {
    team();
    const { app } = build();
    const r = await call(app, 'PUT', '/api/install/browser', BOB, {
      provider: 'http://127.0.0.1:1',
    });
    expect(r.status).toBe(403);
    expect(existsSync(join(dataDir, 'browser-remote.json'))).toBe(false);
    expect((await call(app, 'DELETE', '/api/install/browser', BOB)).status).toBe(403);
  });

  it('a member cannot run checks or propose integration edits either', async () => {
    team();
    const { app } = build();
    for (const [path, body] of [
      ['/api/install/browser/check', { provider: 'http://127.0.0.1:1' }],
      ['/api/install/publish/check', { url: 'https://example.com' }],
      ['/api/install/integrations/propose', { edits: { draftSourceId: 2 } }],
    ] as const)
      expect((await call(app, 'POST', path, BOB, body)).status).toBe(403);
    expect((await call(app, 'GET', '/api/install/integrations', BOB)).status).toBe(403);
  });

  it('a member cannot pin the artifact domain (the existing publish route is admin too)', async () => {
    team();
    const { app } = build();
    const r = await call(app, 'PUT', '/api/publish/base', BOB, { url: 'https://x.example.com' });
    expect(r.status).toBe(403);
  });

  it('an admin reads it, and the page says who the server thinks they are', async () => {
    team();
    const { app } = build();
    const r = await call(app, 'GET', '/api/install', BOSS);
    expect(r.status).toBe(200);
    expect(r.body.auth.mode).toBe('tailscale');
    expect(r.body.auth.you).toMatchObject({
      kind: 'user',
      login: 'boss@example.com',
      admin: true,
      configuredAdmin: true,
    });
    expect(r.body.browser.state).toBe('absent');
  });

  it('an admin saves and clears the remote browser', async () => {
    team();
    const { app } = build();
    const put = await call(app, 'PUT', '/api/install/browser', BOSS, {
      provider: 'http://127.0.0.1:19333/',
    });
    expect(put.status).toBe(200);
    expect(put.body.browser).toMatchObject({ state: 'active', provider: 'http://127.0.0.1:19333' });
    expect(JSON.parse(readFileSync(join(dataDir, 'browser-remote.json'), 'utf8'))).toEqual({
      provider: 'http://127.0.0.1:19333',
    });
    const del = await call(app, 'DELETE', '/api/install/browser', BOSS);
    expect(del.body.browser.state).toBe('absent');
  });

  it('a junk provider is refused, not saved', async () => {
    team();
    const { app } = build();
    const r = await call(app, 'PUT', '/api/install/browser', BOSS, { provider: 'file:///etc' });
    expect(r.status).toBe(400);
    expect(existsSync(join(dataDir, 'browser-remote.json'))).toBe(false);
  });

  it('an admin’s AGENT may read the settings but not change them', async () => {
    team();
    const { app, db } = build();
    await call(app, 'GET', '/api/me', BOSS);
    const pane = await seedPane(db);
    const boss = new UserStore(db).byEmail('boss@example.com');
    db.prepare('UPDATE tabs SET owner_id = ?').run(boss?.id);
    const asPane = { 'x-muxpad-pane': pane, 'x-muxpad-pane-key': paneKeyFor(pane) as string };
    expect((await call(app, 'GET', '/api/install', asPane)).status).toBe(200);
    const put = await call(app, 'PUT', '/api/install/browser', asPane, {
      provider: 'http://127.0.0.1:1',
    });
    expect(put.status).toBe(403);
    expect(existsSync(join(dataDir, 'browser-remote.json'))).toBe(false);
  });
});

describe('the handler refuses on its own — the guard is not the only lock', () => {
  it('mounted with no team guard at all, a member is still refused', async () => {
    team();
    const db = openDb(':memory:');
    const bare = new Hono();
    bare.use('*', teamAuth({ db }));
    bare.route('/api/install', installRoutes({ db, dataDir, publicPort: 7778 }));
    expect((await call(bare as never, 'GET', '/api/install', BOB)).status).toBe(403);
    expect(
      (
        await call(bare as never, 'PUT', '/api/install/browser', BOB, {
          provider: 'http://127.0.0.1:1',
        })
      ).status,
    ).toBe(403);
    expect(existsSync(join(dataDir, 'browser-remote.json'))).toBe(false);
    expect((await call(bare as never, 'GET', '/api/install', BOSS)).status).toBe(200);
  });
});

describe('solo mode: unchanged — the owner reads and writes', () => {
  it('no sign-in, full access', async () => {
    vi.stubEnv('MUXPAD_AUTH_MODE', 'off');
    const { app } = build();
    const r = await call(app, 'GET', '/api/install', {});
    expect(r.status).toBe(200);
    expect(r.body.auth.mode).toBe('off');
    // Team-only settings are not listed on a personal install.
    const names = (r.body.environment as { name: string }[]).map((e) => e.name);
    expect(names).not.toContain('MUXPAD_ADMINS');
    expect(names).toContain('MUXPAD_PUBLIC_BASE_URL');
    const put = await call(
      app,
      'PUT',
      '/api/install/browser',
      {},
      { provider: 'http://127.0.0.1:2' },
    );
    expect(put.status).toBe(200);
  });

  it('a malformed browser-remote.json is reported as IGNORED, with why', async () => {
    vi.stubEnv('MUXPAD_AUTH_MODE', 'off');
    writeFileSync(join(dataDir, 'browser-remote.json'), '{"provider": "ftp://x"}');
    const { app } = build();
    const r = await call(app, 'GET', '/api/install', {});
    expect(r.body.browser).toMatchObject({ state: 'ignored', provider: 'ftp://x' });
    expect(r.body.browser.problem).toMatch(/not an http/);
  });
});

describe('secrets never leave', () => {
  it('a set secret reads as set, with no value', async () => {
    vi.stubEnv('MUXPAD_AUTH_MODE', 'off');
    vi.stubEnv('MUXPAD_OPENAI_API_KEY', 'sk-live-should-never-appear');
    const { app } = build();
    const r = await call(app, 'GET', '/api/install', {});
    const row = (r.body.environment as any[]).find((e) => e.name === 'MUXPAD_OPENAI_API_KEY');
    expect(row).toMatchObject({ set: true, secret: true, value: null });
    expect(JSON.stringify(r.body)).not.toContain('sk-live');
  });

  it('credentials in a provider url are masked', async () => {
    vi.stubEnv('MUXPAD_AUTH_MODE', 'off');
    const { app } = build();
    const put = await call(
      app,
      'PUT',
      '/api/install/browser',
      {},
      {
        provider: 'https://user:hunter2@browsers.example.com',
      },
    );
    expect(JSON.stringify(put.body)).not.toContain('hunter2');
    expect(put.body.browser.provider).toBe('https://***:***@browsers.example.com');
  });
});
