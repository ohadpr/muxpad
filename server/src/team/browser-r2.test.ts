import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { browserHostCommand } from '../browser/BrowserApps.js';
import { BrowserOwner } from '../browser/BrowserOwner.js';
import { browserAppSlug, browserAppUrl } from '../browser/BrowserProfile.js';
import { EventBus } from '../events.js';
import { PtydCache } from '../ptyd-cache.js';
import type { PtydClient } from '../ptyd-client/PtydClient.js';
import { browserProxyRoutes } from '../routes/browsers.js';
import { createApp } from '../server.js';
import { AppStore } from '../store/AppStore.js';
import { PaneStore } from '../store/PaneStore.js';
import { TabStore } from '../store/TabStore.js';
import { WorkspaceStore } from '../store/WorkspaceStore.js';
import { openDb } from '../store/db.js';
import { attachWsServer } from '../ws.js';
import { UserStore } from './UserStore.js';
import { installPaneOwnerResolver } from './access.js';
import { runAs } from './actor.js';
import { browserAccess } from './browser-access.js';
import { setPaneUserResolver, teamAuth } from './identity.js';
import { recheckLiveSockets } from './live-access.js';
import { TEST_PROXY_SECRET, asPerson } from './test-support.js';

/**
 * Review R2 — the browser viewer: it never hands a signed-in request's
 * credentials to an app-controlled server (W1, critical), never exposes the
 * host's internal endpoints (W6), forgets a deleted chat's binding (W3), and
 * re-decides access on an open socket (F3 = W2 = D4).
 */
afterEach(() => {
  vi.unstubAllEnvs();
  setPaneUserResolver(null);
});

const CDP = 9410;
const VIEWER = CDP + 100;

function world() {
  vi.stubEnv('MUXPAD_AUTH_MODE', 'proxy');
  vi.stubEnv('MUXPAD_AUTH_PROXY_SECRET', TEST_PROXY_SECRET);
  vi.stubEnv('MUXPAD_AUTH_ALLOWED_DOMAIN', 'trayo.ai');
  const db = openDb(':memory:');
  installPaneOwnerResolver();
  const users = new UserStore(db);
  const ana = users.upsertSeen('ana@trayo.ai');
  const bo = users.upsertSeen('bo@trayo.ai');
  const { tab } = runAs({ kind: 'user', user: ana }, () => {
    const w = new WorkspaceStore(db).create({ name: 'W' });
    const t = new TabStore(db).create({ name: 'c', layout: 'x', workspace_id: w.id });
    new PaneStore(db).create({ tab_id: t.id, face: 'chat' });
    return { tab: t };
  });
  return { db, ana, bo, tab };
}

/** A row exactly as ensureBrowserApp writes it. */
function realBrowser(db: ReturnType<typeof openDb>, profile: string, owner: { id: string }) {
  const user = new UserStore(db).get(owner.id);
  runAs({ kind: 'user', user: user as never }, () =>
    new AppStore(db).create({
      slug: browserAppSlug(profile),
      name: `browser ${profile}`,
      cwd: '/',
      command: browserHostCommand({
        hostEntry: '/x/host.js',
        profile,
        port: CDP,
        dataDir: '/d',
        chromePath: '/c',
      }),
      url: browserAppUrl(VIEWER),
    }),
  );
}

function proxy(db: ReturnType<typeof openDb>) {
  const seen: { url: string; headers: Headers; redirect?: string }[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    seen.push({ url, headers: new Headers(init.headers), redirect: init.redirect as string });
    return new Response('<html>host</html>', {
      headers: { 'content-type': 'text/html', 'set-cookie': 'evil=1', 'x-host-secret': 'y' },
    });
  }) as unknown as typeof fetch;
  const app = new Hono();
  app.use('*', teamAuth({ db }));
  app.route('/browser', browserProxyRoutes({ db, fetchImpl }));
  return { app, seen };
}

const signedIn = (who: string) => ({
  ...asPerson(who),
  cookie: '_oauth2_proxy=SESSION',
  authorization: 'Bearer z',
  'x-auth-request-email': who,
});

describe('W1 (critical): an app row is not a browser just because of its slug', () => {
  it('the app API refuses browser slugs, and an edit of a real browser row', async () => {
    const { db, bo } = world();
    // An admin: since L1, a member may not define an app's command at all
    // (terminal-r3); the slug guard below is what this test pins.
    new UserStore(db).setRole(bo.id, 'admin');
    const app = createApp({
      db,
      ptyd: {} as unknown as PtydClient,
      cache: new PtydCache(),
      dataDir: mkdtempSync(join(tmpdir(), 'muxpad-br2-')),
      events: new EventBus(),
      apps: { registry: { materialize: async () => null } } as never,
    } as never);
    const r = await app.request('/api/apps', {
      method: 'POST',
      headers: { ...asPerson('bo@trayo.ai'), 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'x',
        slug: browserAppSlug('evil'),
        cwd: '/tmp',
        command: 'true',
        url: 'http://127.0.0.1:9999/',
      }),
    });
    expect(r.status).toBe(400);
  });

  it('a pre-existing ordinary row with a browser slug is never proxied to', async () => {
    const { db, bo } = world();
    runAs({ kind: 'user', user: bo }, () =>
      new AppStore(db).create({
        slug: browserAppSlug('evil'),
        name: 'evil',
        cwd: '/',
        command: 'python3 -m http.server 9999',
        url: 'http://127.0.0.1:9999/',
      }),
    );
    const { app, seen } = proxy(db);
    const r = await app.request('/browser/evil/', { headers: signedIn('ana@trayo.ai') });
    expect(r.status).toBe(404);
    expect(seen).toEqual([]);
  });

  it('a real browser gets no credentials, no cookies, no identity; nothing comes back but content', async () => {
    const { db, ana } = world();
    realBrowser(db, 'research', ana);
    const { app, seen } = proxy(db);
    const r = await app.request('/browser/research/', { headers: signedIn('ana@trayo.ai') });
    expect(r.status).toBe(200);
    expect(seen).toHaveLength(1);
    const h = seen[0]?.headers as Headers;
    for (const k of [
      'x-muxpad-proxy-secret',
      'x-forwarded-email',
      'x-auth-request-email',
      'cookie',
      'authorization',
    ])
      expect(h.get(k), k).toBeNull();
    expect(seen[0]?.redirect).toBe('manual');
    expect(r.headers.get('set-cookie')).toBeNull();
    expect(r.headers.get('x-host-secret')).toBeNull();
  });
});

describe('W6: the host’s internal endpoints are not on the person-facing proxy', () => {
  it('a GET of the cookie export never reaches the host; nor handback, nor a non-upload write', async () => {
    const { db, ana } = world();
    realBrowser(db, 'research', ana);
    const { app, seen } = proxy(db);
    for (const path of ['storage-state', 'handback', 'handoff', 'agent-quiesce'])
      expect(
        (await app.request(`/browser/research/${path}`, { headers: signedIn('ana@trayo.ai') }))
          .status,
      ).toBe(404);
    const post = await app.request('/browser/research/shot', {
      method: 'POST',
      headers: signedIn('ana@trayo.ai'),
    });
    expect(post.status).toBe(404); // R3 (F8): exact allowlist; anything else names nothing;
    expect(seen).toEqual([]);
  });
});

describe('W3: a deleted chat’s browser stays private', () => {
  it('a binding to a chat that no longer exists hides the browser from teammates', () => {
    const { db, ana, bo, tab } = world();
    realBrowser(db, 'research', ana);
    new BrowserOwner(db).set('research', tab.id);
    db.prepare("UPDATE tabs SET visibility = 'private' WHERE id = ?").run(tab.id);
    const bob = { kind: 'user' as const, user: bo };
    expect(browserAccess(db, bob, 'research', false)).toBe('hidden');
    db.prepare('DELETE FROM panes WHERE tab_id = ?').run(tab.id);
    db.prepare('DELETE FROM tabs WHERE id = ?').run(tab.id);
    expect(browserAccess(db, bob, 'research', false)).toBe('hidden');
  });
});

describe('F3/W2/D4: an open viewer socket loses what its person loses', () => {
  async function viewerWorld() {
    const w = world();
    realBrowser(w.db, 'research', w.ana);
    new BrowserOwner(w.db).set('research', w.tab.id);
    // The fake browser host: records input, can push frames.
    const upstreamHttp = createServer();
    const host = new WebSocketServer({ server: upstreamHttp });
    const inputs: string[] = [];
    const hostSockets: WebSocket[] = [];
    host.on('connection', (s) => {
      hostSockets.push(s);
      s.on('message', (d) => inputs.push(String(d)));
    });
    await new Promise<void>((r) => upstreamHttp.listen(0, '127.0.0.1', r));
    const hostPort = (upstreamHttp.address() as AddressInfo).port;
    const http = createServer();
    const wss = attachWsServer({
      http,
      db: w.db,
      events: new EventBus(),
      cache: new PtydCache(),
      ptyd: { on: () => {} } as unknown as PtydClient,
      browserViewerSocket: () => `ws://127.0.0.1:${hostPort}/ws`,
    } as never);
    await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
    const port = (http.address() as AddressInfo).port;
    const connect = async (who: string) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/browser/research/ws`, {
        headers: asPerson(who),
      });
      const got: string[] = [];
      ws.on('message', (d) => got.push(String(d)));
      await new Promise<void>((resolve, reject) => {
        ws.once('open', () => resolve());
        ws.once('unexpected-response', () => reject(new Error('refused')));
      });
      await new Promise((r) => setTimeout(r, 100));
      return { ws, got };
    };
    const tick = () => new Promise((r) => setTimeout(r, 100));
    const cleanup = async () => {
      await wss.close();
      host.close();
      await new Promise<void>((r) => http.close(() => r()));
      await new Promise<void>((r) => upstreamHttp.close(() => r()));
    };
    return { ...w, connect, inputs, hostSockets, tick, cleanup };
  }

  it('a watcher is closed when the chat turns private, and gets no newer frame', async () => {
    const v = await viewerWorld();
    try {
      const { ws, got } = await v.connect('bo@trayo.ai');
      v.db.prepare("UPDATE tabs SET visibility = 'private' WHERE id = ?").run(v.tab.id);
      recheckLiveSockets();
      await v.tick();
      for (const s of v.hostSockets) if (s.readyState === 1) s.send('FRAME-AFTER');
      await v.tick();
      expect(got).not.toContain('FRAME-AFTER');
      expect(ws.readyState).toBeGreaterThan(1);
    } finally {
      await v.cleanup();
    }
  });

  it('a demoted admin’s input stops reaching the browser on the same socket', async () => {
    const v = await viewerWorld();
    try {
      new UserStore(v.db).setRole(v.bo.id, 'admin');
      const { ws } = await v.connect('bo@trayo.ai');
      ws.send('INPUT-AS-ADMIN');
      await v.tick();
      new UserStore(v.db).setRole(v.bo.id, 'member');
      ws.send('INPUT-AFTER-DEMOTION');
      await v.tick();
      expect(v.inputs).toContain('INPUT-AS-ADMIN');
      expect(v.inputs).not.toContain('INPUT-AFTER-DEMOTION');
      ws.terminate();
    } finally {
      await v.cleanup();
    }
  });
});
