import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { browserHostCommand } from '../browser/BrowserApps.js';
import { BrowserOwner } from '../browser/BrowserOwner.js';
import { browserAppSlug, browserAppUrl } from '../browser/BrowserProfile.js';
import { hostRoute } from '../browser/host/route.js';
import { EventBus } from '../events.js';
import { PtydCache } from '../ptyd-cache.js';
import type { PtydClient } from '../ptyd-client/PtydClient.js';
import { browserProxyRoutes } from '../routes/browsers.js';
import { AppStore } from '../store/AppStore.js';
import { PaneStore } from '../store/PaneStore.js';
import { TabStore } from '../store/TabStore.js';
import { WorkspaceStore } from '../store/WorkspaceStore.js';
import { openDb } from '../store/db.js';
import { attachWsServer } from '../ws.js';
import { UserStore } from './UserStore.js';
import { installPaneOwnerResolver } from './access.js';
import { runAs } from './actor.js';
import { setPaneUserResolver, teamAuth } from './identity.js';
import { TEST_PROXY_SECRET, asPerson } from './test-support.js';

/**
 * Review R3 (fix-bypass F8): the person-facing proxy and the browser host
 * agreed on nothing — the proxy denied internal names at the START of the
 * forwarded path, the host dispatched on its LAST segment, so
 * `/browser/p/x/storage-state` reached the cookie export. The proxy now
 * forwards an exact allowlist (the viewer page and its upload), and the host
 * matches whole paths.
 */
afterEach(() => {
  vi.unstubAllEnvs();
  setPaneUserResolver(null);
});

function world() {
  vi.stubEnv('MUXPAD_AUTH_MODE', 'proxy');
  vi.stubEnv('MUXPAD_AUTH_PROXY_SECRET', TEST_PROXY_SECRET);
  vi.stubEnv('MUXPAD_AUTH_ALLOWED_DOMAIN', 'trayo.ai');
  const db = openDb(':memory:');
  installPaneOwnerResolver();
  const ana = new UserStore(db).upsertSeen('ana@trayo.ai');
  runAs({ kind: 'user', user: ana }, () =>
    new AppStore(db).create({
      slug: browserAppSlug('work'),
      name: 'browser work',
      cwd: '/',
      command: browserHostCommand({
        hostEntry: '/x/host.js',
        profile: 'work',
        port: 9411,
        dataDir: '/d',
        chromePath: '/c',
      }),
      url: browserAppUrl(9511),
    }),
  );
  const seen: string[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    seen.push(`${init.method ?? 'GET'} ${new URL(url).pathname}`);
    return new Response('ok');
  }) as unknown as typeof fetch;
  const app = new Hono();
  app.use('*', teamAuth({ db }));
  app.route('/browser', browserProxyRoutes({ db, fetchImpl }));
  return { app, seen };
}

describe('F8: the viewer proxy forwards an exact allowlist', () => {
  const internal = [
    '/storage-state',
    '/x/storage-state',
    '/a/b/handback',
    '/nested/handoff',
    '/z/agent-quiesce',
    '/q/agent-cdp',
    '/json/version',
    '/x/json/version',
    '/shot',
    '/x/shot',
    '/idle',
    '/healthz',
    '/x/index.html',
    '/x/upload',
  ];
  for (const p of internal)
    it(`GET ${p} never reaches the host`, async () => {
      const { app, seen } = world();
      const r = await app.request(`/browser/work${p}`, { headers: asPerson('ana@trayo.ai') });
      expect(r.status).toBe(404);
      expect(seen).toEqual([]);
    });

  it('the viewer page and its upload do', async () => {
    const { app, seen } = world();
    expect(
      (await app.request('/browser/work/', { headers: asPerson('ana@trayo.ai') })).status,
    ).toBe(200);
    const up = await app.request('/browser/work/upload', {
      method: 'POST',
      headers: asPerson('ana@trayo.ai'),
      body: 'x',
    });
    expect(up.status).toBe(200);
    expect(seen).toEqual(['GET /', 'POST /upload']);
  });
});

describe('F8: the host matches whole paths, not the last segment', () => {
  it('maps direct and proxied paths; refuses nested aliases', () => {
    expect(hostRoute('/storage-state')).toBe('/storage-state');
    expect(hostRoute('/browser/work/upload')).toBe('/upload');
    expect(hostRoute('/browser/work/json/version')).toBe('/json/version');
    expect(hostRoute('/json/version')).toBe('/json/version');
    expect(hostRoute('/x/storage-state')).toBeNull();
    expect(hostRoute('/browser/work/x/handback')).toBeNull();
    expect(hostRoute('/')).toBe('/');
    expect(hostRoute('/browser/work/')).toBe('/');
  });
});

describe('F9: viewer frames stop when the profile is rebound to a private chat', () => {
  it('the open socket forwards no newer frame, with no access event fired', async () => {
    vi.stubEnv('MUXPAD_AUTH_MODE', 'proxy');
    vi.stubEnv('MUXPAD_AUTH_PROXY_SECRET', TEST_PROXY_SECRET);
    vi.stubEnv('MUXPAD_AUTH_ALLOWED_DOMAIN', 'trayo.ai');
    const db = openDb(':memory:');
    installPaneOwnerResolver();
    const users = new UserStore(db);
    const ana = users.upsertSeen('ana@trayo.ai');
    users.upsertSeen('bo@trayo.ai');
    const [shared, secret] = runAs({ kind: 'user', user: ana }, () => {
      const w = new WorkspaceStore(db).create({ name: 'W' });
      return ['shared', 'secret'].map((name) => {
        const t = new TabStore(db).create({ name, layout: 'x', workspace_id: w.id });
        new PaneStore(db).create({ tab_id: t.id, face: 'chat' });
        return t;
      });
    }) as unknown as [{ id: string }, { id: string }];
    db.prepare("UPDATE tabs SET visibility = 'private' WHERE id = ?").run(secret.id);
    runAs({ kind: 'user', user: ana }, () =>
      new AppStore(db).create({
        slug: browserAppSlug('research'),
        name: 'browser research',
        cwd: '/',
        command: browserHostCommand({
          hostEntry: '/x/host.js',
          profile: 'research',
          port: 9412,
          dataDir: '/d',
          chromePath: '/c',
        }),
        url: browserAppUrl(9512),
      }),
    );
    new BrowserOwner(db).set('research', shared.id);
    const upstreamHttp = createServer();
    const host = new WebSocketServer({ server: upstreamHttp });
    const hostSockets: WebSocket[] = [];
    host.on('connection', (s) => hostSockets.push(s));
    await new Promise<void>((r) => upstreamHttp.listen(0, '127.0.0.1', r));
    const hostPort = (upstreamHttp.address() as AddressInfo).port;
    const http = createServer();
    const wss = attachWsServer({
      http,
      db,
      events: new EventBus(),
      cache: new PtydCache(),
      ptyd: { on: () => {} } as unknown as PtydClient,
      browserViewerSocket: () => `ws://127.0.0.1:${hostPort}/ws`,
    } as never);
    await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
    const port = (http.address() as AddressInfo).port;
    const tick = () => new Promise((r) => setTimeout(r, 100));
    try {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/browser/research/ws`, {
        headers: asPerson('bo@trayo.ai'),
      });
      const got: string[] = [];
      ws.on('message', (d) => got.push(String(d)));
      await new Promise<void>((resolve, reject) => {
        ws.once('open', () => resolve());
        ws.once('unexpected-response', () => reject(new Error('refused')));
      });
      await tick();
      for (const s of hostSockets) s.send('FRAME-BEFORE');
      await tick();
      expect(got).toContain('FRAME-BEFORE');
      // Ana rebinds the profile to her private chat (a database write only).
      new BrowserOwner(db).set('research', secret.id);
      for (const s of hostSockets) if (s.readyState === 1) s.send('FRAME-AFTER');
      await tick();
      expect(got).not.toContain('FRAME-AFTER');
      expect(ws.readyState).toBeGreaterThan(1);
    } finally {
      await wss.close();
      host.close();
      await new Promise<void>((r) => http.close(() => r()));
      await new Promise<void>((r) => upstreamHttp.close(() => r()));
    }
  });
});
