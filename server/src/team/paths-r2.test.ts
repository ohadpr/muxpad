import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventBus } from '../events.js';
import { PtydCache } from '../ptyd-cache.js';
import type { PtydClient } from '../ptyd-client/PtydClient.js';
import { createApp } from '../server.js';
import { PaneStore } from '../store/PaneStore.js';
import { TabStore } from '../store/TabStore.js';
import { WorkspaceStore } from '../store/WorkspaceStore.js';
import { openDb } from '../store/db.js';
import { UserStore } from './UserStore.js';
import { runAs } from './actor.js';
import { TEST_PROXY_SECRET, asPerson } from './test-support.js';

/**
 * Review R2 (critical): the guard and the router must read the SAME path. An
 * encoded path used to be "static and exempt" to the guard and an API call to
 * Hono, and an encoded id named no row to the guard and a real one to the
 * handler.
 */
afterEach(() => vi.unstubAllEnvs());

function world() {
  vi.stubEnv('MUXPAD_AUTH_MODE', 'proxy');
  vi.stubEnv('MUXPAD_AUTH_PROXY_SECRET', TEST_PROXY_SECRET);
  vi.stubEnv('MUXPAD_AUTH_ALLOWED_DOMAIN', 'trayo.ai');
  vi.stubEnv('MUXPAD_ADMINS', 'boss@trayo.ai');
  const db = openDb(':memory:');
  const users = new UserStore(db);
  const ana = users.upsertSeen('ana@trayo.ai');
  users.upsertSeen('bo@trayo.ai');
  const app = createApp({
    db,
    ptyd: {} as unknown as PtydClient,
    cache: new PtydCache(),
    dataDir: mkdtempSync(join(tmpdir(), 'muxpad-paths-r2-')),
    events: new EventBus(),
  });
  const mine = runAs({ kind: 'user', user: ana }, () => {
    const w = new WorkspaceStore(db).create({ name: 'Secret' });
    const t = new TabStore(db).create({ name: 'diary', layout: 'x', workspace_id: w.id });
    new PaneStore(db).create({ tab_id: t.id, face: 'chat' });
    return { ws: w, tab: t };
  });
  db.prepare("UPDATE tabs SET visibility = 'private' WHERE id = ?").run(mine.tab.id);
  return { db, app, mine };
}

/** Percent-encode every character (what a hostile client sends). */
const enc = (s: string) =>
  [...s].map((ch) => `%${ch.charCodeAt(0).toString(16).padStart(2, '0')}`).join('');

describe('encoded paths', () => {
  it('an anonymous request cannot reach the API by encoding its prefix', async () => {
    const { app } = world();
    for (const path of ['/%61pi/workspaces', `/${enc('api')}/tabs`, '/%2Fapi/workspaces']) {
      const r = await app.request(path);
      expect(r.status, path).not.toBe(200);
      expect(r.headers.get('content-type') ?? '', path).not.toContain('application/json; x');
    }
    // and the plain one is a 401, as ever
    expect((await app.request('/api/workspaces')).status).toBe(401);
  });

  it('an encoded id is not a way past the guard to a private row', async () => {
    const { app, mine } = world();
    const plain = await app.request(`/api/tabs/${mine.tab.id}`, {
      headers: asPerson('bo@trayo.ai'),
    });
    expect(plain.status).toBe(404);
    const r = await app.request(`/api/tabs/${enc(mine.tab.id)}`, {
      headers: asPerson('bo@trayo.ai'),
    });
    expect(r.status).not.toBe(200);
    expect(await r.text()).not.toContain('diary');
    const del = await app.request(`/api/tabs/${enc(mine.tab.id)}`, {
      method: 'DELETE',
      headers: asPerson('bo@trayo.ai'),
    });
    expect(del.status).not.toBeLessThan(300);
  });

  it('the owner’s plain request still works', async () => {
    const { app, mine } = world();
    expect(
      (await app.request(`/api/tabs/${mine.tab.id}`, { headers: asPerson('ana@trayo.ai') })).status,
    ).toBe(200);
  });

  it('the legacy key gate (solo mode, MUXPAD_API_AUTH=enforce) decides on the routed path too', async () => {
    const { isExempt } = await import('../api-auth.js');
    expect(isExempt('/%61pi/workspaces')).toBe(false);
    expect(isExempt('/%2Fapi/workspaces')).toBe(false);
    expect(isExempt('/%62rowser/x/ws')).toBe(false);
    expect(isExempt('/assets/app.js')).toBe(true);
    expect(isExempt('/api/health')).toBe(true);
  });
});
