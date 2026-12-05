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
import { TEST_PROXY_SECRET, asPerson } from './test-support.js';

/**
 * Review R1 — writes whose second subject rides in the body: session
 * registration (V2), move/merge (V6), workspace delete (V7), sub-chat
 * spawn and privacy cascade (V8).
 */
const keyDir = mkdtempSync(join(tmpdir(), 'muxpad-own-r1-keys-'));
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
  vi.stubEnv('MUXPAD_ADMINS', 'boss@trayo.ai');
  const db = openDb(':memory:');
  installPaneOwnerResolver();
  const users = new UserStore(db);
  const ana = users.upsertSeen('ana@trayo.ai');
  const bo = users.upsertSeen('bo@trayo.ai');
  users.upsertSeen('boss@trayo.ai', { admin: true });
  const app = createApp({
    db,
    ptyd: {} as unknown as PtydClient,
    cache: new PtydCache(),
    dataDir: mkdtempSync(join(tmpdir(), 'muxpad-own-r1-')),
    events: new EventBus(),
  });
  const shared = runAs({ kind: 'user', user: ana }, () =>
    new WorkspaceStore(db).create({ name: 'Shared' }),
  );
  const chat = (user: typeof ana, extra: { spawned_by?: string } = {}) =>
    runAs({ kind: 'user', user }, () => {
      const t = new TabStore(db).create({
        name: 'chat',
        layout: 'x',
        workspace_id: shared.id,
        ...extra,
      });
      const p = new PaneStore(db).create({ tab_id: t.id, face: 'chat' });
      return { tab: t, pane: p };
    });
  return { db, app, ana, bo, shared, chat, a: chat(ana), b: chat(bo) };
}

const json = (h: Record<string, string>) => ({ ...h, 'content-type': 'application/json' });
const asPane = (id: string) =>
  json({ 'x-muxpad-pane': id, 'x-muxpad-pane-key': paneKeyFor(id) as string });
const priv = (db: ReturnType<typeof openDb>, id: string) =>
  db.prepare("UPDATE tabs SET visibility = 'private' WHERE id = ?").run(id);
const vis = (db: ReturnType<typeof openDb>, id: string) =>
  (db.prepare('SELECT visibility FROM tabs WHERE id = ?').get(id) as { visibility: string })
    .visibility;

describe('V2: a session registers only into its own chat', () => {
  it('an agent cannot register or hook into a teammate’s pane', async () => {
    const { app, a, b } = world();
    for (const path of ['register', 'hook']) {
      const r = await app.request(`/api/agent-sessions/${path}`, {
        method: 'POST',
        headers: asPane(a.pane.id),
        body: JSON.stringify({ pane_id: b.pane.id, session_id: 'sess-1' }),
      });
      expect(r.status).toBe(403);
    }
    const own = await app.request('/api/agent-sessions/register', {
      method: 'POST',
      headers: asPane(a.pane.id),
      body: JSON.stringify({ pane_id: a.pane.id, session_id: 'sess-a' }),
    });
    expect(own.status).toBe(201);
  });

  it('a session id bound to a private chat cannot be rebound by someone else', async () => {
    const { db, app, a, b } = world();
    priv(db, b.tab.id);
    db.prepare(
      'INSERT INTO session_history (sid, pane_id, first_seen, last_seen) VALUES (?, ?, 0, 0)',
    ).run('bo-secret', b.pane.id);
    const r = await app.request('/api/agent-sessions/hook', {
      method: 'POST',
      headers: asPane(a.pane.id),
      body: JSON.stringify({ pane_id: a.pane.id, session_id: 'bo-secret' }),
    });
    expect(r.status).toBe(403);
  });
});

describe('V6: moving never crosses an owner or exposes a private chat', () => {
  it('merging into someone else’s chat is refused and nothing moves', async () => {
    const { db, app, a, b } = world();
    const r = await app.request(`/api/tabs/${a.tab.id}/merge`, {
      method: 'POST',
      headers: json(asPerson('ana@trayo.ai')),
      body: JSON.stringify({ into_tab_id: b.tab.id }),
    });
    expect(r.status).toBe(403);
    expect(new PaneStore(db).getById(a.pane.id)?.tab_id).toBe(a.tab.id);
  });

  it('a pane cannot be moved into a teammate’s chat', async () => {
    const { app, a, b } = world();
    const r = await app.request(`/api/panes/${a.pane.id}/move`, {
      method: 'POST',
      headers: json(asPerson('ana@trayo.ai')),
      body: JSON.stringify({ to_tab_id: b.tab.id }),
    });
    expect(r.status).toBe(403);
  });

  it('a private chat cannot be merged into a team one of the same owner', async () => {
    const { db, app, ana, a, chat } = world();
    const other = chat(ana);
    priv(db, a.tab.id);
    const r = await app.request(`/api/tabs/${a.tab.id}/merge`, {
      method: 'POST',
      headers: json(asPerson('ana@trayo.ai')),
      body: JSON.stringify({ into_tab_id: other.tab.id }),
    });
    expect(r.status).toBe(403);
  });

  it('a chat private only through its workspace stays private when moved out', async () => {
    const { db, app, ana, a } = world();
    const [secret, open] = runAs({ kind: 'user', user: ana }, () => [
      new WorkspaceStore(db).create({ name: 'Secret' }),
      new WorkspaceStore(db).create({ name: 'Open' }),
    ]);
    db.prepare("UPDATE workspaces SET visibility = 'private' WHERE id = ?").run(secret?.id);
    db.prepare('UPDATE tabs SET workspace_id = ? WHERE id = ?').run(secret?.id, a.tab.id);
    const r = await app.request(`/api/tabs/${a.tab.id}/move`, {
      method: 'POST',
      headers: json(asPerson('ana@trayo.ai')),
      body: JSON.stringify({ workspace_id: open?.id }),
    });
    expect(r.status).toBeLessThan(300);
    expect(vis(db, a.tab.id)).toBe('private');
  });

  it('a chat cannot be moved into a workspace the mover cannot see', async () => {
    const { db, app, bo, a } = world();
    const hidden = runAs({ kind: 'user', user: bo }, () =>
      new WorkspaceStore(db).create({ name: 'Bo only' }),
    );
    db.prepare("UPDATE workspaces SET visibility = 'private' WHERE id = ?").run(hidden.id);
    const r = await app.request(`/api/tabs/${a.tab.id}/move`, {
      method: 'POST',
      headers: json(asPerson('ana@trayo.ai')),
      body: JSON.stringify({ workspace_id: hidden.id }),
    });
    expect(r.status).toBe(403);
  });
});

describe('V7: deleting a workspace never deletes other people’s chats', () => {
  it('refused while a teammate’s chat is inside; an admin may', async () => {
    const { db, app, shared, b } = world();
    const r = await app.request(`/api/workspaces/${shared.id}`, {
      method: 'DELETE',
      headers: asPerson('ana@trayo.ai'),
    });
    expect(r.status).toBe(403);
    expect(new TabStore(db).getById(b.tab.id)).toBeTruthy();
    const admin = await app.request(`/api/workspaces/${shared.id}`, {
      method: 'DELETE',
      headers: asPerson('boss@trayo.ai'),
    });
    expect(admin.status).toBeLessThan(300);
  });
});

describe('V8: sub-chats', () => {
  it('a worker cannot be spawned under someone else’s chat', async () => {
    const { app, shared, b } = world();
    const r = await app.request('/api/tabs', {
      method: 'POST',
      headers: json(asPerson('ana@trayo.ai')),
      body: JSON.stringify({ workspace_id: shared.id, name: 'w', spawned_by: b.tab.id }),
    });
    expect(r.status).toBe(403);
  });

  it('a chat cannot be created in a workspace the creator cannot see', async () => {
    const { db, app, bo } = world();
    const hidden = runAs({ kind: 'user', user: bo }, () =>
      new WorkspaceStore(db).create({ name: 'Bo only' }),
    );
    db.prepare("UPDATE workspaces SET visibility = 'private' WHERE id = ?").run(hidden.id);
    const r = await app.request('/api/tabs', {
      method: 'POST',
      headers: json(asPerson('ana@trayo.ai')),
      body: JSON.stringify({ workspace_id: hidden.id, name: 'x' }),
    });
    expect(r.status).toBe(403);
  });

  it('privacy reaches every depth; sharing leaves a deliberately private child alone', async () => {
    const { db, app, ana, a, chat } = world();
    const child = chat(ana, { spawned_by: a.tab.id });
    const grand = chat(ana, { spawned_by: child.tab.id });
    const put = (id: string, visibility: string) =>
      app.request(`/api/tabs/${id}/visibility`, {
        method: 'PUT',
        headers: json(asPerson('ana@trayo.ai')),
        body: JSON.stringify({ visibility }),
      });
    expect((await put(a.tab.id, 'private')).status).toBe(200);
    expect(vis(db, child.tab.id)).toBe('private');
    expect(vis(db, grand.tab.id)).toBe('private');
    expect((await put(a.tab.id, 'team')).status).toBe(200);
    expect(vis(db, a.tab.id)).toBe('team');
    expect(vis(db, grand.tab.id)).toBe('private');
  });
});
