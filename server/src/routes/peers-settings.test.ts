import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { initApiAuth, resetApiAuthForTest } from '../api-auth.js';
import { EventBus } from '../events.js';
import { readPeers } from '../federation/peers.js';
import { __resetPaneKeys, initPaneKeys } from '../pane-key.js';
import { PtydCache } from '../ptyd-cache.js';
import type { PtydClient } from '../ptyd-client/PtydClient.js';
import { createApp } from '../server.js';
import { openDb } from '../store/db.js';

/**
 * Settings → Other muxpads over HTTP, through the REAL app: solo mode can
 * add, edit, remove and check; a team install has no such routes at all.
 */
const keys = mkdtempSync(join(tmpdir(), 'muxpad-peers-keys-'));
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
  dataDir = mkdtempSync(join(tmpdir(), 'muxpad-peers-settings-'));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dataDir, { recursive: true, force: true });
});

function build() {
  return createApp({
    db: openDb(':memory:'),
    ptyd: {} as unknown as PtydClient,
    cache: new PtydCache(),
    dataDir,
    events: new EventBus(),
  });
}

async function call(app: ReturnType<typeof build>, method: string, path: string, body?: unknown) {
  const r = await app.request(path, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : {},
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: r.status, body: (await r.json().catch(() => null)) as Record<string, any> };
}

describe('solo: the owner configures peers from Settings', () => {
  it('no file: an empty view, and the rail list is still []', async () => {
    vi.stubEnv('MUXPAD_AUTH_MODE', 'off');
    const app = build();
    expect((await call(app, 'GET', '/api/peers/settings')).body).toMatchObject({
      file: 'absent',
      peers: [],
    });
    expect((await call(app, 'GET', '/api/peers')).body).toEqual({ peers: [] });
    expect(existsSync(join(dataDir, 'peers.json'))).toBe(false);
  });

  it('add → edit → remove, and a refused url says why without writing', async () => {
    vi.stubEnv('MUXPAD_AUTH_MODE', 'off');
    const app = build();
    const bad = await call(app, 'POST', '/api/peers', {
      label: 'Team',
      url: 'http://192.168.1.4:7830',
    });
    expect(bad.status).toBe(400);
    expect(bad.body.error.message).toMatch(/192\.168\.1\.4 is not on the tailnet/);
    expect(existsSync(join(dataDir, 'peers.json'))).toBe(false);

    const add = await call(app, 'POST', '/api/peers', {
      label: 'Team',
      url: 'http://100.64.0.10:7830',
      webUrl: 'https://muxpad.example.ts.net/',
    });
    expect(add.status).toBe(200);
    expect(add.body.id).toBe('team');
    expect((await call(app, 'GET', '/api/peers')).body.peers).toEqual([
      { id: 'team', label: 'Team', webUrl: 'https://muxpad.example.ts.net/' },
    ]);

    const edit = await call(app, 'PUT', '/api/peers/team', {
      label: 'Trayo',
      url: 'http://box.tail1.ts.net:7830',
    });
    expect(edit.status).toBe(200);
    expect(readPeers(dataDir)).toEqual([
      { id: 'team', label: 'Trayo', url: 'http://box.tail1.ts.net:7830', webUrl: null },
    ]);
    expect(
      (await call(app, 'PUT', '/api/peers/nope', { label: 'x', url: 'http://100.64.0.1' })).status,
    ).toBe(404);

    expect((await call(app, 'DELETE', '/api/peers/team')).status).toBe(200);
    expect(readPeers(dataDir)).toEqual([]);
    expect((await call(app, 'DELETE', '/api/peers/team')).status).toBe(404);
  });

  it('check refuses a non-tailnet draft before dialling, and 404s an unknown id', async () => {
    vi.stubEnv('MUXPAD_AUTH_MODE', 'off');
    const app = build();
    const r = await call(app, 'POST', '/api/peers/check', { url: 'http://example.com:7830' });
    expect(r.status).toBe(400);
    expect(r.body.error.message).toMatch(/not on the tailnet/);
    expect((await call(app, 'POST', '/api/peers/check', { id: 'nope' })).status).toBe(404);
  });
});

describe('team install: no peer settings exist', () => {
  it('every settings route is absent', async () => {
    vi.stubEnv('MUXPAD_AUTH_MODE', 'tailscale');
    vi.stubEnv('MUXPAD_HOST', '127.0.0.1');
    vi.stubEnv('MUXPAD_ADMINS', 'boss@example.com');
    const app = build();
    const h = { 'tailscale-user-login': 'boss@example.com', 'content-type': 'application/json' };
    for (const [method, path] of [
      ['GET', '/api/peers/settings'],
      ['POST', '/api/peers'],
      ['POST', '/api/peers/check'],
      ['DELETE', '/api/peers/team'],
    ] as const) {
      const r = await app.request(path, {
        method,
        headers: h,
        ...(method === 'POST' ? { body: '{}' } : {}),
      });
      expect([403, 404]).toContain(r.status);
      expect(r.status === 200).toBe(false);
    }
    expect(existsSync(join(dataDir, 'peers.json'))).toBe(false);
  });
});
