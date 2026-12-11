import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Workspace } from '@muxpad/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventBus } from '../events.js';
import { PtydCache, decorateWorkspace } from '../ptyd-cache.js';
import type { PtydClient } from '../ptyd-client/PtydClient.js';
import { createApp } from '../server.js';
import { PaneStore } from '../store/PaneStore.js';
import { TabStore } from '../store/TabStore.js';
import { WorkspaceStore } from '../store/WorkspaceStore.js';
import { openDb } from '../store/db.js';
import { UserStore } from './UserStore.js';
import { runAs } from './actor.js';
import { filterEventFor, resetEventFilterCache } from './event-filter.js';
import { pushRecipients, recordPushOwner } from './push-scope.js';
import { TEST_PROXY_SECRET, asPerson } from './test-support.js';

afterEach(() => {
  vi.unstubAllEnvs();
  resetEventFilterCache();
});

/**
 * Upstream merge 1: the unread/activity signals respect M4 visibility. A
 * teammate's private chat must not light a shared workspace, buzz your phone,
 * or have its unread mark cleared by your glance.
 */
function world() {
  vi.stubEnv('MUXPAD_AUTH_MODE', 'proxy');
  vi.stubEnv('MUXPAD_AUTH_PROXY_SECRET', TEST_PROXY_SECRET);
  vi.stubEnv('MUXPAD_AUTH_ALLOWED_DOMAIN', 'trayo.ai');
  vi.stubEnv('MUXPAD_ADMINS', 'boss@trayo.ai');
  const db = openDb(':memory:');
  const users = new UserStore(db);
  const ana = users.upsertSeen('ana@trayo.ai');
  const bo = users.upsertSeen('bo@trayo.ai');
  const boss = users.upsertSeen('boss@trayo.ai', { admin: true });
  const cache = new PtydCache();
  const app = createApp({
    db,
    ptyd: { markSeen: async () => {} } as unknown as PtydClient,
    cache,
    dataDir: mkdtempSync(join(tmpdir(), 'muxpad-signals-')),
    events: new EventBus(),
  });
  // A TEAM workspace holding one team chat and one of Ana's PRIVATE chats,
  // and only the private one has something unread.
  const { ws, open, secret, secretPane, openPane } = runAs({ kind: 'user', user: ana }, () => {
    const w = new WorkspaceStore(db).create({ name: 'Shared' });
    const t1 = new TabStore(db).create({ name: 'open', layout: 'x', workspace_id: w.id });
    const t2 = new TabStore(db).create({ name: 'secret', layout: 'x', workspace_id: w.id });
    return {
      ws: w,
      open: t1,
      secret: t2,
      openPane: new PaneStore(db).create({ tab_id: t1.id, face: 'chat' }),
      secretPane: new PaneStore(db).create({ tab_id: t2.id, face: 'chat' }),
    };
  });
  db.prepare("UPDATE tabs SET visibility = 'private' WHERE id = ?").run(secret.id);
  new PaneStore(db).setUnread(secretPane.id, true);
  const as = (email: string) => asPerson(email);
  return { db, app, cache, ana, bo, boss, ws, open, secret, openPane, secretPane, as };
}

const wsRow = async (
  app: ReturnType<typeof createApp>,
  headers: Record<string, string>,
  id: string,
) => {
  const body = (await (await app.request('/api/workspaces', { headers })).json()) as
    | Workspace[]
    | { workspaces: Workspace[] };
  const list = Array.isArray(body) ? body : body.workspaces;
  return list.find((w) => w.id === id);
};

describe('workspace rollups are per viewer', () => {
  it("a teammate's private unread does not light the workspace for others", async () => {
    const { app, ws, as } = world();
    expect((await wsRow(app, as('ana@trayo.ai'), ws.id))?.unread).toBe(true);
    expect((await wsRow(app, as('boss@trayo.ai'), ws.id))?.unread).toBe(true);
    expect((await wsRow(app, as('bo@trayo.ai'), ws.id))?.unread).toBe(false);
  });

  it('and the same over the event stream, whoever emitted it', () => {
    const { db, cache, ws, ana, bo } = world();
    // Decorated in Bo's context (his action emitted it): it must still be
    // right for Ana, and still blank for Bo.
    const decorated = runAs({ kind: 'user', user: bo }, () =>
      decorateWorkspace(cache, db, new WorkspaceStore(db).getById(ws.id) as Workspace),
    );
    const e = { type: 'workspace.updated' as const, workspace: decorated };
    const forAna = filterEventFor(db, { kind: 'user', user: ana }, e, cache);
    const forBo = filterEventFor(db, { kind: 'user', user: bo }, e, cache);
    expect(forAna?.type === 'workspace.updated' && forAna.workspace.unread).toBe(true);
    expect(forBo?.type === 'workspace.updated' && forBo.workspace.unread).toBe(false);
  });
});

describe("a viewer's glance does not clear the owner's unread", () => {
  it('drops a viewer seen, honours the owner', async () => {
    const { db, app, open, openPane, as } = world();
    new PaneStore(db).setUnread(openPane.id, true);
    new TabStore(db).setUnread(open.id, true);
    const unread = () =>
      (db.prepare('SELECT unread FROM panes WHERE id = ?').get(openPane.id) as { unread: number })
        .unread;
    const bo = await app.request(`/api/tabs/${open.id}/seen`, {
      method: 'POST',
      headers: as('bo@trayo.ai'),
    });
    expect(bo.status).toBe(204);
    expect(unread()).toBe(1);
    const viaPane = await app.request(`/api/panes/${openPane.id}/seen`, {
      method: 'POST',
      headers: as('bo@trayo.ai'),
    });
    expect(viaPane.status).toBe(204);
    expect(unread()).toBe(1);
    await app.request(`/api/tabs/${open.id}/seen`, { method: 'POST', headers: as('ana@trayo.ai') });
    expect(unread()).toBe(0);
  });
});

describe('push notifications go to the person they are about', () => {
  it("a chat's notifications reach its owner's devices only; others go to admins", () => {
    const { db, ana, bo, boss, secretPane, open } = world();
    for (const [who, ep] of [
      [ana, 'e-ana'],
      [bo, 'e-bo'],
      [boss, 'e-boss'],
    ] as const)
      runAs({ kind: 'user', user: who }, () => recordPushOwner(db, ep));
    const to = (payload: Parameters<typeof pushRecipients>[1]) =>
      ['e-ana', 'e-bo', 'e-boss', 'e-unknown'].filter(pushRecipients(db, payload));
    expect(to({ pane_id: secretPane.id })).toEqual(['e-ana']);
    expect(to({ tag: secretPane.id })).toEqual(['e-ana']);
    expect(to({ tab_id: open.id })).toEqual(['e-ana']);
    expect(to({ tag: 'cron' })).toEqual(['e-boss']);
    // An unowned team chat: everyone signed in; never an anonymous device.
    db.prepare('UPDATE tabs SET owner_id = NULL WHERE id = ?').run(open.id);
    expect(to({ tab_id: open.id })).toEqual(['e-ana', 'e-bo', 'e-boss']);
  });

  it('with team sign-in off, upstream behaviour: every device', () => {
    const { db, secretPane } = world();
    vi.stubEnv('MUXPAD_AUTH_MODE', 'off');
    expect(['a', 'b'].filter(pushRecipients(db, { pane_id: secretPane.id }))).toEqual(['a', 'b']);
  });
});
