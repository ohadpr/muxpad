import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { EventBus } from '../events.js';
import { __resetPaneKeys, initPaneKeys, paneKeyFor } from '../pane-key.js';
import { PtydCache } from '../ptyd-cache.js';
import type { PtydClient } from '../ptyd-client/PtydClient.js';
import { createApp } from '../server.js';
import { PaneStore } from '../store/PaneStore.js';
import { TabStore } from '../store/TabStore.js';
import { WorkspaceStore } from '../store/WorkspaceStore.js';
import { openDb } from '../store/db.js';
import { UserStore } from './UserStore.js';
import { installPaneOwnerResolver } from './access.js';
import { runAs } from './actor.js';
import { setPaneUserResolver } from './identity.js';
import { sessionClaimRefused } from './session-access.js';
import { TEST_PROXY_SECRET, asPerson } from './test-support.js';

/**
 * Review R2 (fix-bypass F4): a session id already bound to someone else's
 * chat cannot be claimed by reading it — not over HTTP (register/hook), and
 * not by a runner's hello (the same check, sessionClaimRefused).
 */
const keyDir = mkdtempSync(join(tmpdir(), 'muxpad-sess-r2-keys-'));
beforeAll(() => initPaneKeys(keyDir));
afterAll(() => __resetPaneKeys());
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
  const users = new UserStore(db);
  const ana = users.upsertSeen('ana@trayo.ai');
  const bo = users.upsertSeen('bo@trayo.ai');
  const app = createApp({
    db,
    ptyd: {} as unknown as PtydClient,
    cache: new PtydCache(),
    dataDir: mkdtempSync(join(tmpdir(), 'muxpad-sess-r2-')),
    events: new EventBus(),
  });
  const chat = (user: typeof ana) =>
    runAs({ kind: 'user', user }, () => {
      const w = new WorkspaceStore(db).create({ name: user.email });
      const t = new TabStore(db).create({ name: 'chat', layout: 'x', workspace_id: w.id });
      return { tab: t, pane: new PaneStore(db).create({ tab_id: t.id, face: 'chat' }) };
    });
  const a = chat(ana);
  const b = chat(bo);
  // Ana's TEAM-VISIBLE chat has a known session: bo can read it, not own it.
  db.prepare(
    'INSERT INTO session_history (sid, pane_id, first_seen, last_seen) VALUES (?, ?, 0, 0)',
  ).run('ana-sess', a.pane.id);
  return { db, app, ana, bo, a, b, chat };
}

const asPane = (id: string) => ({
  'x-muxpad-pane': id,
  'x-muxpad-pane-key': paneKeyFor(id) as string,
  'content-type': 'application/json',
});
const owner = (db: ReturnType<typeof openDb>, sid: string) =>
  (db.prepare('SELECT pane_id FROM session_history WHERE sid = ?').get(sid) as { pane_id: string })
    .pane_id;

describe('F4: reading a session is not owning it', () => {
  it('a teammate’s agent cannot register or hook a team-visible session it can only read', async () => {
    const { db, app, a, b } = world();
    for (const path of ['register', 'hook']) {
      const r = await app.request(`/api/agent-sessions/${path}`, {
        method: 'POST',
        headers: asPane(b.pane.id),
        body: JSON.stringify({ pane_id: b.pane.id, session_id: 'ana-sess' }),
      });
      expect(r.status).toBe(403);
    }
    expect(owner(db, 'ana-sess')).toBe(a.pane.id);
  });

  it('the owner moving her own session to another of her chats still works', async () => {
    const { db, app, ana, chat } = world();
    const a2 = chat(ana);
    const r = await app.request('/api/agent-sessions/register', {
      method: 'POST',
      headers: asPane(a2.pane.id),
      body: JSON.stringify({ pane_id: a2.pane.id, session_id: 'ana-sess' }),
    });
    expect(r.status).toBe(201);
    expect(owner(db, 'ana-sess')).toBe(a2.pane.id);
  });

  it('the runner hello uses the same rule', () => {
    const { db, a, b, ana } = world();
    const asPaneP = (paneId: string, user: typeof ana) => ({ kind: 'pane' as const, paneId, user });
    const bo = new UserStore(db).byEmail('bo@trayo.ai') as typeof ana;
    expect(sessionClaimRefused(db, asPaneP(b.pane.id, bo), b.pane.id, 'ana-sess')).toBe(true);
    expect(sessionClaimRefused(db, asPaneP(a.pane.id, ana), a.pane.id, 'ana-sess')).toBe(false);
    expect(sessionClaimRefused(db, asPaneP(b.pane.id, bo), b.pane.id, 'fresh-sid')).toBe(false);
  });

  it('a deleted chat’s session goes only to its former owner', () => {
    const { db, a, b, ana, chat } = world();
    db.prepare('DELETE FROM panes WHERE id = ?').run(a.pane.id);
    const bo = new UserStore(db).byEmail('bo@trayo.ai') as typeof ana;
    const a2 = chat(ana);
    expect(
      sessionClaimRefused(db, { kind: 'pane', paneId: b.pane.id, user: bo }, b.pane.id, 'ana-sess'),
    ).toBe(true);
    expect(
      sessionClaimRefused(
        db,
        { kind: 'pane', paneId: a2.pane.id, user: ana },
        a2.pane.id,
        'ana-sess',
      ),
    ).toBe(false);
  });
});
