import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { browserHostCommand } from '../browser/BrowserApps.js';
import { browserAppSlug, browserAppUrl } from '../browser/BrowserProfile.js';
import { hostRoute } from '../browser/host/route.js';
import { browserProxyRoutes } from '../routes/browsers.js';
import { AppStore } from '../store/AppStore.js';
import { openDb } from '../store/db.js';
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
