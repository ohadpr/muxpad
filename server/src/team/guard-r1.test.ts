import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BrowserOwner } from '../browser/BrowserOwner.js';
import { browserAppSlug } from '../browser/BrowserProfile.js';
import { EventBus } from '../events.js';
import { PtydCache } from '../ptyd-cache.js';
import type { PtydClient } from '../ptyd-client/PtydClient.js';
import { browsersRoutes } from '../routes/browsers.js';
import { createApp } from '../server.js';
import { AppStore } from '../store/AppStore.js';
import { PaneStore } from '../store/PaneStore.js';
import { TabStore } from '../store/TabStore.js';
import { WorkspaceStore } from '../store/WorkspaceStore.js';
import { openDb } from '../store/db.js';
import { UserStore } from './UserStore.js';
import { runAs } from './actor.js';
import { browserAccess } from './browser-access.js';
import { API_POLICY, teamGuard } from './guard.js';
import { teamAuth } from './identity.js';
import { TEST_PROXY_SECRET, asPerson } from './test-support.js';

/**
 * Review R1 — the guard is default-DENY (L2), attachments are authorized at
 * read time (V12), reorders touch only your own rows (V18), and a headless
 * browser belongs to its chat (V11).
 */
afterEach(() => vi.unstubAllEnvs());

function proxyEnv() {
  vi.stubEnv('MUXPAD_AUTH_MODE', 'proxy');
  vi.stubEnv('MUXPAD_AUTH_PROXY_SECRET', TEST_PROXY_SECRET);
  vi.stubEnv('MUXPAD_AUTH_ALLOWED_DOMAIN', 'trayo.ai');
  vi.stubEnv('MUXPAD_ADMINS', 'boss@trayo.ai');
}

function world() {
  proxyEnv();
  const db = openDb(':memory:');
  const users = new UserStore(db);
  const ana = users.upsertSeen('ana@trayo.ai');
  const bo = users.upsertSeen('bo@trayo.ai');
  users.upsertSeen('boss@trayo.ai', { admin: true });
  const dataDir = mkdtempSync(join(tmpdir(), 'muxpad-guard-r1-'));
  const app = createApp({
    db,
    ptyd: {} as unknown as PtydClient,
    cache: new PtydCache(),
    dataDir,
    events: new EventBus(),
  });
  const mine = (user: typeof ana) =>
    runAs({ kind: 'user', user }, () => {
      const w = new WorkspaceStore(db).create({ name: user.email });
      const t = new TabStore(db).create({ name: 'chat', layout: 'x', workspace_id: w.id });
      const p = new PaneStore(db).create({ tab_id: t.id, face: 'chat' });
      return { ws: w, tab: t, pane: p };
    });
  return { db, app, dataDir, ana, bo, a: mine(ana), b: mine(bo) };
}

const json = (h: Record<string, string>) => ({ ...h, 'content-type': 'application/json' });

describe('L2: a route with no team policy is refused to people and agents', () => {
  it('an unclassified namespace never reaches its handler', async () => {
    proxyEnv();
    const db = openDb(':memory:');
    new UserStore(db).upsertSeen('ana@trayo.ai');
    let ran = 0;
    const a = new Hono();
    a.use('*', teamAuth({ db }));
    a.use('/api/*', teamGuard({ db }));
    a.get('/api/brand-new-upstream-thing', (c) => {
      ran++;
      return c.json({ secrets: true });
    });
    const r = await a.request('/api/brand-new-upstream-thing', {
      headers: asPerson('ana@trayo.ai'),
    });
    expect(r.status).toBe(403);
    expect(ran).toBe(0);
  });

  it('solo mode is untouched', async () => {
    const db = openDb(':memory:');
    const a = new Hono();
    a.use('*', teamAuth({ db }));
    a.use('/api/*', teamGuard({ db }));
    a.get('/api/brand-new-upstream-thing', (c) => c.json({ ok: true }));
    expect((await a.request('/api/brand-new-upstream-thing')).status).toBe(200);
  });

  it('every namespace the real app mounts has a policy', () => {
    const { app } = world();
    const namespaces = new Set(
      app.routes
        .map((r) => r.path.split('/'))
        .filter((p) => p[1] === 'api' && p[2] && p[2] !== '*')
        .map((p) => p[2] as string),
    );
    const missing = [...namespaces].filter((ns) => !(ns in API_POLICY));
    expect(missing).toEqual([]);
  });

  it('install configuration (publish base) is admin-only', async () => {
    const { app } = world();
    const r = await app.request('/api/publish/base', {
      method: 'PUT',
      headers: json(asPerson('ana@trayo.ai')),
      body: JSON.stringify({ url: 'https://evil.example' }),
    });
    expect(r.status).toBe(403);
  });
});

describe('V18: a reorder writes only rows that are yours', () => {
  it('a batch with someone else’s row is refused and nothing moves', async () => {
    const { db, app, a, b } = world();
    const pos = () =>
      db.prepare('SELECT id, position FROM workspaces ORDER BY id').all() as unknown[];
    const before = pos();
    const r = await app.request('/api/workspaces/reorder', {
      method: 'POST',
      headers: json(asPerson('ana@trayo.ai')),
      body: JSON.stringify({ ids: [b.ws.id, a.ws.id] }),
    });
    expect(r.status).toBe(403);
    expect(pos()).toEqual(before);
    const own = await app.request('/api/workspaces/reorder', {
      method: 'POST',
      headers: json(asPerson('ana@trayo.ai')),
      body: JSON.stringify({ ids: [a.ws.id] }),
    });
    expect(own.status).toBe(204);
    const admin = await app.request('/api/workspaces/reorder', {
      method: 'POST',
      headers: json(asPerson('boss@trayo.ai')),
      body: JSON.stringify({ ids: [b.ws.id, a.ws.id] }),
    });
    expect(admin.status).toBe(204);
  });

  it('the same for tabs', async () => {
    const { app, a, b } = world();
    const r = await app.request('/api/tabs/reorder', {
      method: 'POST',
      headers: json(asPerson('ana@trayo.ai')),
      body: JSON.stringify({ ids: [b.tab.id, a.tab.id] }),
    });
    expect(r.status).toBe(403);
  });
});

describe('external URL toasts go only to a chat you may act on', () => {
  it('refuses a teammate’s chat, and an unscoped one', async () => {
    const { app, a } = world();
    const post = (body: unknown) =>
      app.request('/api/open/external', {
        method: 'POST',
        headers: json(asPerson('bo@trayo.ai')),
        body: JSON.stringify(body),
      });
    expect((await post({ url: 'https://x.example', tab_id: a.tab.id })).status).toBe(403);
    expect((await post({ url: 'https://x.example' })).status).toBe(403);
  });
});

describe('V12: attachment bytes follow the chat’s CURRENT visibility', () => {
  it('a former viewer gets nothing once the chat turns private; the owner still does', async () => {
    const { db, app, dataDir, a } = world();
    const dir = join(dataDir, 'attachments');
    mkdirSync(dir, { recursive: true });
    const name = 'deadbeef.png';
    writeFileSync(join(dir, name), 'PNGBYTES');
    db.prepare(
      'INSERT INTO attachments (id, pane_id, mime, path, created_at) VALUES (?, ?, ?, ?, ?)',
    ).run('01ATT', a.pane.id, 'image/png', join(dir, name), Date.now());
    const get = (who: string, range?: string) =>
      app.request(`/api/panes/attachments/${name}`, {
        headers: { ...asPerson(who), ...(range ? { range } : {}) },
      });
    const shared = await get('bo@trayo.ai');
    expect(shared.status).toBe(200);
    expect(shared.headers.get('cache-control')).toBe('private, no-cache');
    db.prepare("UPDATE tabs SET visibility = 'private' WHERE id = ?").run(a.tab.id);
    expect((await get('bo@trayo.ai')).status).toBe(404);
    expect((await get('bo@trayo.ai', 'bytes=0-3')).status).toBe(404);
    const owner = await get('ana@trayo.ai');
    expect(owner.status).toBe(200);
    expect(await owner.text()).toBe('PNGBYTES');
  });

  it('a file with no recorded chat is refused in team mode', async () => {
    const { app, dataDir } = world();
    const dir = join(dataDir, 'attachments');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'cafebabe.png'), 'X');
    const r = await app.request('/api/panes/attachments/cafebabe.png', {
      headers: asPerson('ana@trayo.ai'),
    });
    expect(r.status).toBe(404);
  });
});

describe('V11: a headless browser belongs to its chat', () => {
  function browserWorld() {
    const w = world();
    const profile = 'ana-research';
    runAs({ kind: 'user', user: w.ana }, () =>
      new AppStore(w.db).create({
        slug: browserAppSlug(profile),
        name: 'browser',
        cwd: '/',
        command: 'x',
        url: 'http://127.0.0.1:9/',
      }),
    );
    new BrowserOwner(w.db).set(profile, w.a.tab.id);
    const r = new Hono();
    r.use('*', teamAuth({ db: w.db }));
    r.route(
      '/api/browsers',
      browsersRoutes({
        db: w.db,
        dataDir: w.dataDir,
        hostEntry: '/nonexistent',
        cwd: w.dataDir,
        registry: {} as never,
      } as never),
    );
    return { ...w, profile, r };
  }

  it('a teammate may look at a team chat’s browser but not drive it', async () => {
    const { db, profile, a } = browserWorld();
    const bo = {
      kind: 'user' as const,
      user: new UserStore(db).byEmail('bo@trayo.ai') as never,
    };
    expect(browserAccess(db, bo, profile, false)).toBe('ok');
    expect(browserAccess(db, bo, profile, true)).toBe('forbidden');
    db.prepare("UPDATE tabs SET visibility = 'private' WHERE id = ?").run(a.tab.id);
    expect(browserAccess(db, bo, profile, false)).toBe('hidden');
  });

  it('the routes enforce it: list, take the wheel, DevTools', async () => {
    const { db, r, profile, a } = browserWorld();
    const take = await r.request(`/api/browsers/${profile}/wheel/take`, {
      method: 'POST',
      headers: json(asPerson('bo@trayo.ai')),
      body: JSON.stringify({ by: 'bo' }),
    });
    expect(take.status).toBe(403);
    const cdp = await r.request(`/api/browsers/${profile}/cdp/json/version`, {
      headers: asPerson('bo@trayo.ai'),
    });
    expect(cdp.status).toBe(403);
    db.prepare("UPDATE tabs SET visibility = 'private' WHERE id = ?").run(a.tab.id);
    const list = (await (
      await r.request('/api/browsers', { headers: asPerson('bo@trayo.ai') })
    ).json()) as { browsers: unknown[] };
    expect(list.browsers).toEqual([]);
    const shot = await r.request(`/api/browsers/${profile}/shot`, {
      headers: asPerson('bo@trayo.ai'),
    });
    expect(shot.status).toBe(404);
  });
});
