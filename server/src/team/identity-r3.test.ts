import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventBus } from '../events.js';
import { __resetPaneKeys, paneKeyFor } from '../pane-key.js';
import { PtydCache } from '../ptyd-cache.js';
import { createApp } from '../server.js';
import { openDb } from '../store/db.js';
import { UserStore } from './UserStore.js';
import { installPaneOwnerResolver } from './access.js';
import { setPaneUserResolver } from './identity.js';
import { TEST_PROXY_SECRET, asPerson, seedPane } from './test-support.js';

/**
 * Review R3 — live #5 (a display name the browser chose) and live #9 (the
 * install-wide `muxpad say` key handed to any browser).
 */
beforeEach(() => {
  vi.stubEnv('MUXPAD_AUTH_MODE', 'proxy');
  vi.stubEnv('MUXPAD_AUTH_PROXY_SECRET', TEST_PROXY_SECRET);
  vi.stubEnv('MUXPAD_AUTH_ALLOWED_DOMAIN', 'trayo.ai');
  vi.stubEnv('MUXPAD_ADMINS', 'boss@trayo.ai');
  installPaneOwnerResolver();
});
afterEach(() => {
  vi.unstubAllEnvs();
  __resetPaneKeys();
  setPaneUserResolver(null);
});

function world() {
  const db = openDb(':memory:');
  const app = createApp({
    db,
    ptyd: {} as never,
    cache: new PtydCache(),
    dataDir: mkdtempSync(join(tmpdir(), 'muxpad-id-r3-')),
    events: new EventBus(),
  } as never);
  return { db, app };
}

describe('live #5: the name shown for a person comes from the verified email only', () => {
  it('a name header the browser sent is ignored', async () => {
    const { db, app } = world();
    for (const h of ['x-forwarded-user', 'x-auth-request-user', 'x-forwarded-preferred-username'])
      await app.request('/api/workspaces', {
        headers: asPerson('bob@trayo.ai', { [h]: 'boss@trayo.ai' }),
      });
    expect(new UserStore(db).byEmail('bob@trayo.ai')?.name ?? null).toBeNull();
  });

  it('a name stored by an older build is forgotten on the next request', async () => {
    const { db, app } = world();
    const users = new UserStore(db);
    const bob = users.upsertSeen('bob@trayo.ai', { name: 'boss@trayo.ai' });
    expect(users.get(bob.id)?.name).toBe('boss@trayo.ai');
    await app.request('/api/workspaces', { headers: asPerson('bob@trayo.ai') });
    expect(users.get(bob.id)?.name ?? null).toBeNull();
  });
});

describe('live #9: the say key is for agents, not browsers', () => {
  it('a signed-in person is refused; an agent gets it', async () => {
    const { db, app } = world();
    const u = new UserStore(db).upsertSeen('bob@trayo.ai');
    const paneId = await (async () => {
      const { runAs } = await import('./actor.js');
      return runAs({ kind: 'user', user: u }, () => seedPane(db));
    })();
    expect((await app.request('/api/say/key', { headers: asPerson('bob@trayo.ai') })).status).toBe(
      403,
    );
    const r = await app.request('/api/say/key', {
      headers: { 'x-muxpad-pane': paneId, 'x-muxpad-pane-key': paneKeyFor(paneId) as string },
    });
    expect(r.status).toBe(200);
    expect(((await r.json()) as { key: string }).key.length).toBeGreaterThan(8);
  });
});
