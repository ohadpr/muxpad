import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mountPersonalFeatures } from '../personal-features.js';
import { peersRoutes } from '../routes/peers.js';
import { openDb } from '../store/db.js';
import { peerGet, peerUrlOk, readPeers } from './peers.js';

afterEach(() => vi.unstubAllEnvs());

function dir(peers?: unknown): string {
  const d = mkdtempSync(join(tmpdir(), 'muxpad-peers-'));
  if (peers !== undefined) writeFileSync(join(d, 'peers.json'), JSON.stringify(peers));
  return d;
}

const TEAM = { id: 'team', label: 'Team', url: 'http://100.64.0.10:7830/' };

describe('peers.json', () => {
  it('no file is no peers (solo unchanged)', () => {
    expect(readPeers(dir())).toEqual([]);
  });

  it('reads a tailnet peer', () => {
    expect(readPeers(dir({ peers: [TEAM] }))).toEqual([
      { id: 'team', label: 'Team', url: 'http://100.64.0.10:7830', webUrl: null },
    ]);
  });

  it('drops a peer whose url is off the tailnet, or has credentials', () => {
    expect(peerUrlOk('http://muxpad.tailf00.ts.net:7830')).toBe(true);
    expect(peerUrlOk('http://100.64.0.1:7830')).toBe(true);
    for (const u of [
      'http://example.com:7830',
      'http://100.5.0.1',
      'http://127.0.0.1:7830',
      'http://ts.net',
      'http://evil.ts.net.example.com',
      'http://u:p@100.64.0.1',
      'file:///etc/passwd',
      'nonsense',
    ])
      expect(peerUrlOk(u)).toBe(false);
    expect(
      readPeers(
        dir({
          peers: [
            { id: 'x', url: 'http://example.com' },
            { id: 'Bad Id', url: TEAM.url },
          ],
        }),
      ),
    ).toEqual([]);
  });
});

describe('the outbound request', () => {
  it('carries no identity of any kind', async () => {
    const seen: RequestInit[] = [];
    const f = (async (_u: string, init: RequestInit) => {
      seen.push(init);
      return new Response(JSON.stringify({ login: 'a@b.c' }), { status: 200 });
    }) as unknown as typeof fetch;
    const [peer] = readPeers(dir({ peers: [TEAM] }));
    const r = await peerGet(peer as never, '/federation/v1/whoami', { fetch: f });
    expect(r).toMatchObject({ ok: true });
    const h = new Headers(seen[0]?.headers);
    expect([...h.keys()]).toEqual(['accept']);
  });

  it('an unreachable peer is an error, never an empty answer', async () => {
    const f = (async () => {
      throw new Error('ECONNREFUSED');
    }) as unknown as typeof fetch;
    const [peer] = readPeers(dir({ peers: [TEAM] }));
    const r = await peerGet(peer as never, '/federation/v1/whoami', { fetch: f });
    expect(r).toMatchObject({ ok: false, code: 'peer_unreachable', status: 502 });
  });
});

describe('/api/peers', () => {
  it('lists nothing with no peers.json', async () => {
    const app = new Hono().route('/api/peers', peersRoutes({ dataDir: dir() }));
    expect(await (await app.request('/api/peers')).json()).toEqual({ peers: [] });
  });

  it("relays the peer's refusal as the peer's, not as this server signing you out", async () => {
    const f = (async () =>
      new Response(JSON.stringify({ error: { code: 'unidentified', message: 'peer not found' } }), {
        status: 401,
      })) as unknown as typeof fetch;
    const app = new Hono().route(
      '/api/peers',
      peersRoutes({ dataDir: dir({ peers: [TEAM] }), fetch: f }),
    );
    const res = await app.request('/api/peers/team/whoami');
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({
      error: { code: 'unidentified', peerStatus: 401 },
    });
    expect((await app.request('/api/peers/nope/whoami')).status).toBe(404);
  });

  it('is not mounted on a team install', () => {
    vi.stubEnv('MUXPAD_AUTH_MODE', 'tailscale');
    const app = new Hono();
    expect(mountPersonalFeatures(app, { db: openDb(':memory:'), dataDir: dir() })).toEqual([]);
  });
});
