import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkPeer } from '../install/peers.js';
import { openDb } from '../store/db.js';
import { UserStore } from '../team/UserStore.js';
import { teamAuthStartupError } from '../team/identity.js';
import {
  type RemoteAddr,
  createFederationApp,
  federationConfig,
  federationStartupError,
} from './listener.js';
import { peerGet } from './peers.js';
import { mountFederationReads } from './scope.js';
import { fetchFederation } from './transport.js';
import { type Whois, parseWhois } from './whois.js';

afterEach(() => vi.unstubAllEnvs());

const MAC = { address: '100.64.0.7', port: 51234 };

function world(opts: { whois?: Whois; remote?: RemoteAddr | null } = {}) {
  vi.stubEnv('MUXPAD_AUTH_MODE', 'tailscale');
  vi.stubEnv('MUXPAD_HOST', '127.0.0.1');
  vi.stubEnv('MUXPAD_ADMINS', 'boss@example.com');
  vi.stubEnv('MUXPAD_AUTH_ALLOWED_DOMAIN', 'example.com');
  const db = openDb(':memory:');
  const asked: string[] = [];
  const whois: Whois = opts.whois ?? (async () => ({ ok: true, login: 'ana@example.com' }));
  const app = createFederationApp({
    db,
    whois: async (a) => {
      asked.push(a);
      return whois(a);
    },
    remoteOf: () => (opts.remote === undefined ? MAC : opts.remote),
    routes: mountFederationReads(db),
  });
  const get = (path: string, headers: Record<string, string> = {}) =>
    app.request(path, { headers });
  return { db, app, get, asked };
}

describe('federation identity comes from whois on the socket', () => {
  it('names the caller by whois on the connection source address', async () => {
    const { get, asked } = world();
    const res = await get('/federation/v1/whoami');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ login: 'ana@example.com', role: 'member' });
    expect(asked).toEqual(['100.64.0.7:51234']);
  });

  it('IGNORES a header claiming an identity — serve headers, install key, pane key', async () => {
    const { get } = world();
    const res = await get('/federation/v1/whoami', {
      'tailscale-user-login': 'boss@example.com',
      'tailscale-user-name': 'Boss',
      'x-forwarded-email': 'boss@example.com',
      'x-muxpad-key': 'whatever',
      authorization: 'Bearer whatever',
      'x-muxpad-pane': 'p1',
      'x-muxpad-pane-key': 'k',
    });
    expect(res.status).toBe(200);
    // Still Ana, still a member: nothing the peer SENDS changes who it is.
    expect(await res.json()).toEqual({ login: 'ana@example.com', role: 'member' });
  });

  it('refuses a peer that cannot be whois-ed', async () => {
    const { get } = world({ whois: async () => ({ ok: false, why: 'peer not found' }) });
    const res = await get('/federation/v1/whoami', { 'tailscale-user-login': 'ana@example.com' });
    expect(res.status).toBe(401);
    expect(((await res.json()) as { error: { message: string } }).error.message).toMatch(
      /peer not found/,
    );
  });

  it('refuses when whois throws', async () => {
    const { get } = world({
      whois: async () => {
        throw new Error('socket gone');
      },
    });
    expect((await get('/federation/v1/whoami')).status).toBe(401);
  });

  it('refuses a non-tailnet source before asking whois at all', async () => {
    for (const address of ['127.0.0.1', '192.168.1.5', '100.5.1.1', '::1']) {
      const { get, asked } = world({ remote: { address, port: 4000 } });
      const res = await get('/federation/v1/whoami', { 'x-forwarded-for': '100.64.0.7' });
      expect(res.status).toBe(403);
      expect(asked).toEqual([]);
    }
  });

  it('refuses a request with no socket address', async () => {
    const { get } = world({ remote: null });
    expect((await get('/federation/v1/whoami')).status).toBe(403);
  });

  it('refuses a tagged device (whois names no person)', async () => {
    expect(
      parseWhois({ Node: { Tags: ['tag:server'] }, UserProfile: { LoginName: 'tagged-devices' } }),
    ).toMatchObject({ ok: false });
    expect(parseWhois({ Node: {}, UserProfile: { LoginName: 'tagged-devices' } })).toMatchObject({
      ok: false,
    });
    expect(parseWhois({ Node: {}, UserProfile: {} })).toMatchObject({ ok: false });
    expect(parseWhois(null)).toMatchObject({ ok: false });
    expect(parseWhois({ Node: { Tags: [] }, UserProfile: { LoginName: 'a@b.c' } })).toEqual({
      ok: true,
      login: 'a@b.c',
    });
  });

  it('refuses a login the team instance does not admit, and a disabled person', async () => {
    const out = world({ whois: async () => ({ ok: true, login: 'eve@elsewhere.org' }) });
    expect((await out.get('/federation/v1/whoami')).status).toBe(403);

    const dis = world();
    const ana = new UserStore(dis.db).upsertSeen('ana@example.com');
    new UserStore(dis.db).setDisabled(ana.id, Date.now());
    expect((await dis.get('/federation/v1/whoami')).status).toBe(403);
  });

  it('refuses a login with invisible characters rather than cleaning it', async () => {
    const { get } = world({ whois: async () => ({ ok: true, login: 'bo‮ss@example.com' }) });
    expect((await get('/federation/v1/whoami')).status).toBe(401);
  });

  it('refuses browser-originated requests (Origin, Referer, Sec-Fetch-*) before whois', async () => {
    for (const hdr of [
      { origin: 'https://evil.example' },
      { referer: 'https://evil.example/page' },
      { 'sec-fetch-site': 'cross-site' },
      { 'sec-fetch-mode': 'no-cors' },
    ] as Record<string, string>[]) {
      const { get, asked } = world();
      const res = await get('/federation/v1/whoami', hdr);
      expect(res.status).toBe(403);
      expect(asked).toEqual([]);
    }
  });

  it('an admin by MUXPAD_ADMINS is reported as one', async () => {
    const { get } = world({ whois: async () => ({ ok: true, login: 'Boss@Example.com' }) });
    expect(await (await get('/federation/v1/whoami')).json()).toEqual({
      login: 'boss@example.com',
      role: 'admin',
    });
  });

  it('is read-only: anything but GET is refused', async () => {
    const { app } = world();
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const res = await app.request('/federation/v1/whoami', { method });
      expect(res.status).toBe(405);
    }
  });

  it("the one exception is POST to a workspace's chats — nothing near it is admitted", async () => {
    const { app } = world();
    for (const [method, path] of [
      ['POST', '/federation/v1/chats/abc/messages'],
      ['PUT', '/federation/v1/workspaces/abc/chats'],
      ['DELETE', '/federation/v1/workspaces/abc/chats'],
      ['POST', '/federation/v1/chats/abc'],
      ['POST', '/federation/v1/chats'],
      ['POST', '/federation/v1/chats/abc/messages/x'],
      ['POST', '/federation/v1/chats/abc/events'],
      ['POST', '/api/agent-sessions/p/send'],
    ] as const) {
      const res = await app.request(path, { method });
      expect(res.status, `${method} ${path}`).toBe(405);
    }
  });

  it('serves nothing but the federation routes', async () => {
    const { get } = world();
    for (const p of ['/api/tabs', '/api/workspaces', '/', '/ws/chat/x', '/api/me'])
      expect((await get(p)).status).toBe(404);
  });
});

describe('the real socket is what is judged', () => {
  it('accepts the production peer client and settings probe', async () => {
    const { app, asked, db } = world();
    const server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' });
    await new Promise((r) => server.once('listening', r));
    try {
      const { port } = server.address() as AddressInfo;
      const url = `http://127.0.0.1:${port}`;
      const peer = { id: 'team', label: 'Team', url, webUrl: null };
      expect(await peerGet(peer, '/federation/v1/rail')).toMatchObject({ ok: true });
      const check = await checkPeer(url, null);
      expect(check.identity).toEqual({ login: 'ana@example.com', role: 'member' });
      expect(check.checks.find((c) => c.id === 'chats')?.state).toBe('ok');
      expect(asked).toHaveLength(3);
    } finally {
      server.close();
      db.close();
    }
  });

  it('a loopback connection is refused even when it forges X-Forwarded-For and the login header', async () => {
    vi.stubEnv('MUXPAD_AUTH_MODE', 'tailscale');
    const db = openDb(':memory:');
    const asked: string[] = [];
    const app = createFederationApp({
      db,
      whois: async (a) => {
        asked.push(a);
        return { ok: true, login: 'ana@example.com' };
      },
    });
    const server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' });
    await new Promise((r) => server.once('listening', r));
    try {
      const { port } = server.address() as AddressInfo;
      const res = await fetchFederation(`http://127.0.0.1:${port}/federation/v1/whoami`, {
        method: 'GET',
        redirect: 'error',
        signal: AbortSignal.timeout(1000),
        headers: {
          'x-forwarded-for': '100.64.0.7',
          'tailscale-user-login': 'ana@example.com',
        },
      });
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ error: { code: 'not_tailnet' } });
      expect(asked).toEqual([]);
    } finally {
      server.close();
    }
  });
});

describe('where the federation listener may bind', () => {
  const env = (extra: Record<string, string>) => ({
    MUXPAD_AUTH_MODE: 'tailscale',
    MUXPAD_HOST: '127.0.0.1',
    ...extra,
  });

  it('is off, and changes nothing, when MUXPAD_FEDERATION_HOST is unset', () => {
    expect(federationConfig({})).toBeNull();
    expect(federationStartupError({})).toBeNull();
    expect(federationStartupError(env({}))).toBeNull();
  });

  it('accepts a literal tailnet IPv4 in tailscale mode', () => {
    expect(federationStartupError(env({ MUXPAD_FEDERATION_HOST: '100.64.0.10' }))).toBeNull();
    expect(federationConfig(env({ MUXPAD_FEDERATION_HOST: '100.64.0.10' }))).toEqual({
      host: '100.64.0.10',
      port: 7830,
    });
  });

  it('refuses loopback, wildcard, LAN, names and IPv6', () => {
    for (const h of [
      '127.0.0.1',
      '0.0.0.0',
      '192.168.1.5',
      '100.5.1.1',
      'muxpad.example.ts.net',
      'localhost',
      '::',
      'fd7a:115c:a1e0::1',
    ])
      expect(federationStartupError(env({ MUXPAD_FEDERATION_HOST: h }))).toMatch(/tailnet IPv4/);
  });

  it('refuses outside tailscale mode — solo and proxy have no tailnet accounts', () => {
    expect(federationStartupError({ MUXPAD_FEDERATION_HOST: '100.64.0.10' })).toMatch(/AUTH_MODE/);
    expect(
      federationStartupError({ MUXPAD_AUTH_MODE: 'proxy', MUXPAD_FEDERATION_HOST: '100.64.0.10' }),
    ).toMatch(/AUTH_MODE/);
  });

  it('refuses sharing the main or public port, and a junk port', () => {
    expect(
      federationStartupError(
        env({ MUXPAD_FEDERATION_HOST: '100.64.0.10', MUXPAD_FEDERATION_PORT: '7777' }),
      ),
    ).toMatch(/differ/);
    expect(
      federationStartupError(
        env({ MUXPAD_FEDERATION_HOST: '100.64.0.10', MUXPAD_FEDERATION_PORT: '7778' }),
      ),
    ).toMatch(/MUXPAD_PUBLIC_PORT/);
    expect(
      federationStartupError(
        env({ MUXPAD_FEDERATION_HOST: '100.64.0.10', MUXPAD_FEDERATION_PORT: 'x' }),
      ),
    ).toMatch(/port/);
  });

  it('leaves the MAIN listener loopback-only: federation configured does not admit a tailnet MUXPAD_HOST', () => {
    const fed = { MUXPAD_FEDERATION_HOST: '100.64.0.10' };
    expect(
      teamAuthStartupError({ MUXPAD_AUTH_MODE: 'tailscale', MUXPAD_HOST: '100.64.0.10', ...fed }),
    ).toMatch(/loopback/);
    expect(
      teamAuthStartupError({ MUXPAD_AUTH_MODE: 'tailscale', MUXPAD_HOST: '0.0.0.0', ...fed }),
    ).toMatch(/loopback/);
    expect(
      teamAuthStartupError({ MUXPAD_AUTH_MODE: 'tailscale', MUXPAD_HOST: '127.0.0.1', ...fed }),
    ).toBeNull();
  });
});
