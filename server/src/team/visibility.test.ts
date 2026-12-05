import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MuxpadEvent } from '@muxpad/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CronStore } from '../cron/CronStore.js';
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
import { filterEventFor, resetEventFilterCache } from './event-filter.js';
import { TEST_PROXY_SECRET, asPerson } from './test-support.js';

afterEach(() => {
  vi.unstubAllEnvs();
  resetEventFilterCache();
});

/**
 * The M4 rule end to end through the real app: team-visible by default,
 * private on request; everyone watches, only the owner (or an admin) acts.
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
  users.upsertSeen('boss@trayo.ai', { admin: true });
  const events = new EventBus();
  const app = createApp({
    db,
    ptyd: {} as unknown as PtydClient,
    cache: new PtydCache(),
    dataDir: mkdtempSync(join(tmpdir(), 'muxpad-vis-')),
    events,
  });
  // Ana creates a workspace and a chat in it — stamped as hers.
  const { ws, tab } = runAs({ kind: 'user', user: ana }, () => {
    const w = new WorkspaceStore(db).create({ name: 'Ana' });
    const t = new TabStore(db).create({ name: 'chat', layout: 'x', workspace_id: w.id });
    return { ws: w, tab: t };
  });
  const as = (email: string) => asPerson(email);
  return { db, app, events, ana, bo, ws, tab, as };
}

describe('ownership is stamped from whoever created the row', () => {
  it('owns the tab and workspace, team-visible by default', () => {
    const { tab, ws, ana } = world();
    expect(tab.owner_id).toBe(ana.id);
    expect(tab.visibility).toBe('team');
    expect(ws.owner_id).toBe(ana.id);
  });

  it('a sub-chat of a private chat is private', () => {
    const { db, tab, ws, ana } = world();
    db.prepare("UPDATE tabs SET visibility = 'private' WHERE id = ?").run(tab.id);
    const child = runAs({ kind: 'user', user: ana }, () =>
      new TabStore(db).create({ name: 'w', layout: 'x', workspace_id: ws.id, spawned_by: tab.id }),
    );
    expect(child.visibility).toBe('private');
  });

  it('a private cron fire creates private tabs', () => {
    const { db, ws, ana } = world();
    const t = runAs(
      { kind: 'user', user: ana },
      () => new TabStore(db).create({ name: 'fire', layout: 'x', workspace_id: ws.id }),
      { privateByDefault: true },
    );
    expect(t.visibility).toBe('private');
    expect(t.owner_id).toBe(ana.id);
  });

  it('a cron is owned by its creator', () => {
    const { db, ana } = world();
    const cron = runAs({ kind: 'user', user: ana }, () =>
      new CronStore(db).create({
        name: 'logs',
        schedule: '*/5 * * * *',
        tz: 'UTC',
        prompt: 'check',
        target_kind: 'new-tab',
        next_due_at: Date.now() + 60_000,
      } as Parameters<CronStore['create']>[0]),
    );
    expect(cron.owner_id).toBe(ana.id);
  });
});

describe('watch read-only, act only if it is yours', () => {
  it('lets a teammate READ a team chat but not change it', async () => {
    const { app, tab, as } = world();
    expect((await app.request(`/api/tabs/${tab.id}`, { headers: as('bo@trayo.ai') })).status).toBe(
      200,
    );
    const del = await app.request(`/api/tabs/${tab.id}`, {
      method: 'DELETE',
      headers: as('bo@trayo.ai'),
    });
    expect(del.status).toBe(403);
    const vis = await app.request(`/api/tabs/${tab.id}/visibility`, {
      method: 'PUT',
      headers: { ...as('bo@trayo.ai'), 'content-type': 'application/json' },
      body: JSON.stringify({ visibility: 'private' }),
    });
    expect(vis.status).toBe(403);
  });

  it('lets the owner and an admin act', async () => {
    const { app, tab, as } = world();
    for (const who of ['ana@trayo.ai', 'boss@trayo.ai']) {
      const r = await app.request(`/api/tabs/${tab.id}/visibility`, {
        method: 'PUT',
        headers: { ...as(who), 'content-type': 'application/json' },
        body: JSON.stringify({ visibility: 'team' }),
      });
      expect(r.status, who).toBe(200);
    }
  });

  it('a viewer may still mark a chat seen', async () => {
    const { app, tab, as } = world();
    const r = await app.request(`/api/tabs/${tab.id}/seen`, {
      method: 'POST',
      headers: as('bo@trayo.ai'),
    });
    expect(r.status).not.toBe(403);
  });
});

describe('private rows disappear for everyone but the owner and admins', () => {
  async function goPrivate(w: ReturnType<typeof world>) {
    const r = await w.app.request(`/api/tabs/${w.tab.id}/visibility`, {
      method: 'PUT',
      headers: { ...w.as('ana@trayo.ai'), 'content-type': 'application/json' },
      body: JSON.stringify({ visibility: 'private' }),
    });
    expect(r.status).toBe(200);
  }

  it('404s the row and drops it from the workspace list', async () => {
    const w = world();
    await goPrivate(w);
    const get = (who: string) => w.app.request(`/api/tabs/${w.tab.id}`, { headers: w.as(who) });
    expect((await get('bo@trayo.ai')).status).toBe(404);
    expect((await get('ana@trayo.ai')).status).toBe(200);
    expect((await get('boss@trayo.ai')).status).toBe(200);
    const list = async (who: string) =>
      (await (
        await w.app.request(`/api/tabs?workspaceId=${w.ws.id}`, { headers: w.as(who) })
      ).json()) as { id: string }[];
    expect((await list('bo@trayo.ai')).map((t) => t.id)).not.toContain(w.tab.id);
    expect((await list('ana@trayo.ai')).map((t) => t.id)).toContain(w.tab.id);
  });

  it('turns a tab.updated into a tab.removed for a teammate, and keeps it for the owner', async () => {
    const w = world();
    await goPrivate(w);
    const bo = { kind: 'user' as const, user: w.bo };
    const ana = { kind: 'user' as const, user: w.ana };
    const e: MuxpadEvent = {
      type: 'tab.updated',
      workspace_id: w.ws.id,
      tab: w.tab,
    };
    expect(filterEventFor(w.db, bo, e)).toEqual({
      type: 'tab.removed',
      workspace_id: w.ws.id,
      tab_id: w.tab.id,
    });
    expect(filterEventFor(w.db, ana, e)).toBe(e);
    const pane = new PaneStore(w.db).create({ tab_id: w.tab.id, startup_cmd: '', face: 'chat' });
    const turn: MuxpadEvent = {
      type: 'agent_turn',
      pane_id: pane.id,
      phase: 'start',
      sid: null,
      backend: 'claude',
    };
    expect(filterEventFor(w.db, bo, turn)).toBeNull();
    expect(filterEventFor(w.db, ana, turn)).toBe(turn);
  });

  it('a private WORKSPACE hides every tab in it', async () => {
    const w = world();
    const r = await w.app.request(`/api/workspaces/${w.ws.id}/visibility`, {
      method: 'PUT',
      headers: { ...w.as('ana@trayo.ai'), 'content-type': 'application/json' },
      body: JSON.stringify({ visibility: 'private' }),
    });
    expect(r.status).toBe(200);
    expect(
      (await w.app.request(`/api/tabs/${w.tab.id}`, { headers: w.as('bo@trayo.ai') })).status,
    ).toBe(404);
    const all = (await (
      await w.app.request('/api/workspaces', { headers: w.as('bo@trayo.ai') })
    ).json()) as { id: string }[];
    expect(all.map((x) => x.id)).not.toContain(w.ws.id);
  });
});
