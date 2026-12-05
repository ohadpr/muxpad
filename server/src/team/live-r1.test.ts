import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MuxpadEvent, Tab, Workspace } from '@muxpad/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventBus } from '../events.js';
import { PtydCache } from '../ptyd-cache.js';
import type { PtydClient } from '../ptyd-client/PtydClient.js';
import { Presence } from '../push.js';
import { createApp } from '../server.js';
import { PaneStore } from '../store/PaneStore.js';
import { TabStore } from '../store/TabStore.js';
import { WorkspaceStore } from '../store/WorkspaceStore.js';
import { openDb } from '../store/db.js';
import { UserStore } from './UserStore.js';
import { installPaneOwnerResolver } from './access.js';
import { runAs } from './actor.js';
import { filterEventFor, subscriberView } from './event-filter.js';
import { setPaneUserResolver } from './identity.js';
import { liveSocketCount, mayAct, recheckLiveSockets, trackLiveSocket } from './live-access.js';
import { mayManagePushEndpoint, pushPresenceUser, recordPushOwner } from './push-scope.js';
import { TEST_PROXY_SECRET, asPerson } from './test-support.js';

/**
 * Review R1 — access is decided again when it changes: live sockets (I3/V3),
 * the event stream (V14), rollups (V15) and push (V16).
 */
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
  const events = new EventBus();
  const cache = new PtydCache();
  const app = createApp({
    db,
    ptyd: {} as unknown as PtydClient,
    cache,
    dataDir: mkdtempSync(join(tmpdir(), 'muxpad-live-r1-')),
    events,
  });
  const { ws, tab, pane } = runAs({ kind: 'user', user: ana }, () => {
    const w = new WorkspaceStore(db).create({ name: 'Shared' });
    const t = new TabStore(db).create({ name: 'chat', layout: 'x', workspace_id: w.id });
    return { ws: w, tab: t, pane: new PaneStore(db).create({ tab_id: t.id, face: 'chat' }) };
  });
  const bob = { kind: 'user' as const, user: bo };
  const anaP = { kind: 'user' as const, user: ana };
  return { db, app, events, cache, ana, bo, bob, anaP, ws, tab, pane };
}

const priv = (db: ReturnType<typeof openDb>, tabId: string) =>
  db.prepare("UPDATE tabs SET visibility = 'private' WHERE id = ?").run(tabId);

describe('I3/V3: open sockets lose what their principal loses', () => {
  it('a watcher is disconnected when the chat turns private', () => {
    const { db, bob, pane, tab } = world();
    let closed = 0;
    const untrack = trackLiveSocket({ db, principal: bob, paneId: pane.id, close: () => closed++ });
    expect(recheckLiveSockets()).toBe(0);
    priv(db, tab.id);
    expect(recheckLiveSockets()).toBe(1);
    expect(closed).toBe(1);
    untrack();
    expect(liveSocketCount()).toBe(0);
  });

  it('a demoted admin stops being able to type, without reconnecting', () => {
    const { db, bo, pane } = world();
    const users = new UserStore(db);
    users.setRole(bo.id, 'admin');
    const atUpgrade = { kind: 'user' as const, user: users.get(bo.id) as typeof bo };
    expect(mayAct(db, atUpgrade, pane.id)).toBe(true);
    users.setRole(bo.id, 'member');
    // The SAME principal object the socket captured at upgrade.
    expect(mayAct(db, atUpgrade, pane.id)).toBe(false);
  });

  it('a chat moved to someone else’s ownership stops taking its old owner’s input', () => {
    const { db, anaP, bo, pane, tab } = world();
    expect(mayAct(db, anaP, pane.id)).toBe(true);
    db.prepare('UPDATE tabs SET owner_id = ? WHERE id = ?').run(bo.id, tab.id);
    expect(mayAct(db, anaP, pane.id)).toBe(false);
  });

  it('the real visibility route closes a watcher’s socket', async () => {
    const { db, app, bob, pane, tab } = world();
    let closed = 0;
    const untrack = trackLiveSocket({ db, principal: bob, paneId: pane.id, close: () => closed++ });
    // ws.ts subscribes the same recheck to tab.updated; here we drive it.
    await app.request(`/api/tabs/${tab.id}/visibility`, {
      method: 'PUT',
      headers: { ...asPerson('ana@trayo.ai'), 'content-type': 'application/json' },
      body: JSON.stringify({ visibility: 'private' }),
    });
    recheckLiveSockets();
    expect(closed).toBe(1);
    untrack();
  });
});

describe('V14: the event stream', () => {
  it('a row that turns private right after an all-team moment is never delivered', () => {
    const { db, bob, ws, ana } = world();
    // Warm whatever the filter remembers on an all-team database.
    const view = subscriberView(db, bob);
    const t = runAs({ kind: 'user', user: ana }, () =>
      new TabStore(db).create({ name: 'new', layout: 'x', workspace_id: ws.id }),
    );
    priv(db, t.id);
    const e: MuxpadEvent = { type: 'tab.added', workspace_id: ws.id, tab: t as Tab };
    expect(filterEventFor(db, bob, e, undefined, view)).toBeNull();
  });

  it('a subscriber who never saw a private row learns no id from its updates or deletion', () => {
    const { db, bob, ws, tab } = world();
    priv(db, tab.id);
    const view = subscriberView(db, bob);
    const upd: MuxpadEvent = { type: 'tab.updated', tab: { ...tab, visibility: 'private' } as Tab };
    expect(filterEventFor(db, bob, upd, undefined, view)).toBeNull();
    db.prepare('DELETE FROM tabs WHERE id = ?').run(tab.id);
    const del: MuxpadEvent = { type: 'tab.removed', workspace_id: ws.id, tab_id: tab.id };
    expect(filterEventFor(db, bob, del, undefined, view)).toBeNull();
  });

  it('one who did see it gets exactly one removal — even with no workspace_id on the event', () => {
    const { db, bob, ws, tab } = world();
    const view = subscriberView(db, bob);
    priv(db, tab.id);
    // The real visibility handler emits tab.updated WITHOUT workspace_id.
    const upd: MuxpadEvent = { type: 'tab.updated', tab: { ...tab, visibility: 'private' } as Tab };
    expect(filterEventFor(db, bob, upd, undefined, view)).toEqual({
      type: 'tab.removed',
      workspace_id: ws.id,
      tab_id: tab.id,
    });
    expect(filterEventFor(db, bob, upd, undefined, view)).toBeNull();
  });

  it('a real deletion reaches those who saw the row', () => {
    const { db, bob, ws, tab } = world();
    const view = subscriberView(db, bob);
    db.prepare('DELETE FROM tabs WHERE id = ?').run(tab.id);
    const del: MuxpadEvent = { type: 'tab.removed', workspace_id: ws.id, tab_id: tab.id };
    expect(filterEventFor(db, bob, del, undefined, view)).toEqual(del);
  });

  it('a demoted admin’s open stream stops carrying private rows', () => {
    const { db, bo, ws, tab } = world();
    const users = new UserStore(db);
    users.setRole(bo.id, 'admin');
    const captured = { kind: 'user' as const, user: users.get(bo.id) as typeof bo };
    priv(db, tab.id);
    const e: MuxpadEvent = { type: 'tab.added', workspace_id: ws.id, tab: tab as Tab };
    expect(filterEventFor(db, captured, e)).not.toBeNull();
    users.setRole(bo.id, 'member');
    expect(filterEventFor(db, captured, e)).toBeNull();
  });
});

describe('V15: rollups count only the sub-chats the viewer can see', () => {
  it('a private child adds nothing to a teammate’s view of its parent', async () => {
    const { db, app, ana, ws, tab } = world();
    const child = runAs({ kind: 'user', user: ana }, () =>
      new TabStore(db).create({
        name: 'worker',
        layout: 'x',
        workspace_id: ws.id,
        spawned_by: tab.id,
      }),
    );
    priv(db, child.id);
    const get = async (who: string) =>
      (await (await app.request(`/api/tabs/${tab.id}`, { headers: asPerson(who) })).json()) as {
        panes: { agents?: number }[];
      };
    // The pane row carries the tab's sub-chats in its agent count.
    const owner = await get('ana@trayo.ai');
    const viewer = await get('bo@trayo.ai');
    expect(owner.panes[0]?.agents).toBe(1);
    expect(viewer.panes[0]?.agents).toBe(0);
    const wsFor = async (who: string) => {
      const body = (await (
        await app.request('/api/workspaces', { headers: asPerson(who) })
      ).json()) as Workspace[] | { workspaces: Workspace[] };
      const list = Array.isArray(body) ? body : body.workspaces;
      return list.find((w) => w.id === ws.id);
    };
    expect((await wsFor('ana@trayo.ai'))?.tab_count).toBe(2);
    expect((await wsFor('bo@trayo.ai'))?.tab_count).toBe(1);
  });
});

describe('V16: push is per person', () => {
  it('presence is keyed by person', () => {
    const p = new Presence();
    p.mark('bo');
    expect(p.isActive('bo')).toBe(true);
    expect(p.isActive('ana')).toBe(false);
    expect(p.isActive()).toBe(true); // solo mode: anyone
  });

  it('the chat owner’s presence is what holds a push back', () => {
    const { db, pane, ana } = world();
    expect(pushPresenceUser(db, pane.id)).toBe(ana.id);
  });

  it('a teammate cannot take over or delete someone else’s device', () => {
    const { db, anaP, bob } = world();
    runAs(anaP, () => recordPushOwner(db, 'https://push.example/ana-phone'));
    expect(runAs(bob, () => mayManagePushEndpoint(db, 'https://push.example/ana-phone'))).toBe(
      false,
    );
    expect(runAs(anaP, () => mayManagePushEndpoint(db, 'https://push.example/ana-phone'))).toBe(
      true,
    );
    expect(runAs(bob, () => mayManagePushEndpoint(db, 'https://push.example/new'))).toBe(true);
  });
});
