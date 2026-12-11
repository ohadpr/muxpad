import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CronScheduler } from '../cron/CronScheduler.js';
import { EventBus } from '../events.js';
import { __resetPaneKeys, initPaneKeys, paneKeyFor } from '../pane-key.js';
import { PtydCache } from '../ptyd-cache.js';
import type { PtydClient } from '../ptyd-client/PtydClient.js';
import { createApp } from '../server.js';
import { AppStore } from '../store/AppStore.js';
import { PaneStore } from '../store/PaneStore.js';
import { TabStore } from '../store/TabStore.js';
import { WorkspaceStore } from '../store/WorkspaceStore.js';
import { openDb } from '../store/db.js';
import { UserStore } from './UserStore.js';
import { installPaneOwnerResolver } from './access.js';
import { runAs } from './actor.js';
import { approvalsRoutes } from './approvals.js';
import { setPaneUserResolver, teamAuth } from './identity.js';
import { liveSocketCount, recheckLiveSockets, trackLiveSocket } from './live-access.js';
import { TEST_PROXY_SECRET, asPerson } from './test-support.js';

/**
 * Review R2 — taking someone's access away (data-upgrade D3) and decisions
 * made on a role that has since changed (D5).
 */
beforeEach(() => {
  initPaneKeys(mkdtempSync(join(tmpdir(), 'muxpad-revoke-r2-')));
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

const T0 = Date.parse('2026-09-01T10:00:00Z');
const json = (h: Record<string, string>) => ({ ...h, 'content-type': 'application/json' });

function world() {
  const db = openDb(':memory:');
  const users = new UserStore(db);
  const ana = users.upsertSeen('ana@trayo.ai');
  users.upsertSeen('bo@trayo.ai');
  const boss = users.upsertSeen('boss@trayo.ai', { admin: true });
  const { tab, pane } = runAs({ kind: 'user', user: ana }, () => {
    const w = new WorkspaceStore(db).create({ name: 'Ana' });
    const t = new TabStore(db).create({ name: 'c', layout: 'x', workspace_id: w.id });
    const p = new PaneStore(db).create({
      tab_id: t.id,
      face: 'chat',
      shell: '/bin/zsh',
      cwd: '/tmp',
      startup_cmd: 'muxpad agent',
    });
    return { tab: t, pane: p };
  });
  const sent: string[] = [];
  const events = new EventBus();
  const cache = new PtydCache();
  const scheduler = new CronScheduler({
    db,
    ptyd: { ensurePane: async () => undefined, killPane: async () => undefined } as never,
    cache,
    events,
    submitSend: (paneId: string) => {
      sent.push(paneId);
      return { status: 'sent' as const };
    },
    now: () => T0,
  } as never);
  const cron = runAs({ kind: 'user', user: ana }, () =>
    scheduler.store.create({
      name: 'nightly',
      schedule: '0 * * * *',
      tz: 'UTC',
      prompt: 'summarize',
      target_kind: 'pane',
      target_pane: pane.id,
      next_due_at: T0,
    } as never),
  );
  const appRow = runAs({ kind: 'user', user: ana }, () =>
    new AppStore(db).create({
      slug: 'ana-dash',
      name: 'dash',
      cwd: '/tmp',
      command: 'x',
      url: 'http://127.0.0.1:9/',
    }),
  );
  db.prepare('UPDATE apps SET enabled = 1 WHERE id = ?').run(appRow.id);
  const app = createApp({
    db,
    ptyd: {} as unknown as PtydClient,
    cache,
    dataDir: mkdtempSync(join(tmpdir(), 'muxpad-revoke-r2-d-')),
    events,
    cronScheduler: scheduler,
  });
  const fromPane = { 'x-muxpad-pane': pane.id, 'x-muxpad-pane-key': paneKeyFor(pane.id) as string };
  const approvals = new Hono();
  approvals.use('*', teamAuth({ db }));
  approvals.route('/api/approvals', approvalsRoutes({ db }));
  return { db, app, ana, boss, tab, pane, fromPane, scheduler, cron, appRow, sent, approvals };
}

const disable = (app: ReturnType<typeof world>['app'], who: string, id: string, on = true) =>
  app.request(`/api/users/${id}`, {
    method: 'PATCH',
    headers: json(asPerson(who)),
    body: JSON.stringify({ disabled: on }),
  });

describe('D3: disabling a person', () => {
  it('only a signed-in admin may, and not on themselves', async () => {
    const { app, ana, boss } = world();
    expect((await disable(app, 'bo@trayo.ai', ana.id)).status).toBe(403);
    expect((await disable(app, 'boss@trayo.ai', boss.id)).status).toBe(409);
    expect((await disable(app, 'boss@trayo.ai', ana.id)).status).toBe(200);
  });

  it('their sign-in and their agents’ keys stop working; signing in again does not undo it', async () => {
    const { app, ana, fromPane } = world();
    expect((await app.request('/api/workspaces', { headers: fromPane })).status).toBe(200);
    await disable(app, 'boss@trayo.ai', ana.id);
    expect(
      (await app.request('/api/workspaces', { headers: asPerson('ana@trayo.ai') })).status,
    ).toBe(401);
    expect((await app.request('/api/workspaces', { headers: fromPane })).status).toBe(401);
    expect(
      (await app.request('/api/workspaces', { headers: asPerson('ana@trayo.ai') })).status,
    ).toBe(401);
  });

  it('open sockets close', async () => {
    const { db, app, ana, pane } = world();
    let closed = 0;
    const untrack = trackLiveSocket({
      db,
      principal: { kind: 'user', user: ana },
      paneId: pane.id,
      close: () => closed++,
    });
    await disable(app, 'boss@trayo.ai', ana.id);
    recheckLiveSockets();
    expect(closed).toBe(1);
    untrack();
    expect(liveSocketCount()).toBe(0);
  });

  it('their schedules do not fire, their apps stop, their pending approvals are cancelled', async () => {
    const { db, app, ana, fromPane, scheduler, cron, appRow, sent, approvals } = world();
    const filed = await approvals.request('/api/approvals', {
      method: 'POST',
      headers: json(fromPane),
      body: JSON.stringify({ summary: 'deploy' }),
    });
    const id = ((await filed.json()) as { id: string }).id;
    await disable(app, 'boss@trayo.ai', ana.id);
    await scheduler.runNow(cron.id);
    expect(sent).toEqual([]);
    expect(
      (db.prepare('SELECT enabled FROM apps WHERE id = ?').get(appRow.id) as { enabled: number })
        .enabled,
    ).toBe(0);
    expect(
      (db.prepare('SELECT state FROM approvals WHERE id = ?').get(id) as { state: string }).state,
    ).toBe('denied');
    const late = await approvals.request(`/api/approvals/${id}/decide`, {
      method: 'POST',
      headers: json(asPerson('boss@trayo.ai')),
      body: JSON.stringify({ approve: true }),
    });
    expect(late.status).toBe(409);
  });

  it('re-enabling is an explicit admin act; the account and its rows were kept', async () => {
    const { db, app, ana, tab } = world();
    await disable(app, 'boss@trayo.ai', ana.id);
    expect(
      (db.prepare('SELECT owner_id FROM tabs WHERE id = ?').get(tab.id) as { owner_id: string })
        .owner_id,
    ).toBe(ana.id);
    expect((await disable(app, 'boss@trayo.ai', ana.id, false)).status).toBe(200);
    expect(
      (await app.request('/api/workspaces', { headers: asPerson('ana@trayo.ai') })).status,
    ).toBe(200);
  });

  it('a person row cannot be deleted (it would orphan their rows to the whole team)', () => {
    const { db, ana } = world();
    expect(() => db.prepare('DELETE FROM users WHERE id = ?').run(ana.id)).toThrow();
  });
});

describe('D5: a decision is made on the decider’s role NOW, not when the request began', () => {
  it('an admin demoted while their decision is in flight is refused', async () => {
    const { db, approvals } = world();
    const users = new UserStore(db);
    const bo = users.byEmail('bo@trayo.ai');
    if (!bo) throw new Error('no bo');
    users.setRole(bo.id, 'admin');
    // A team-visible chat owned by a THIRD person, so only the role matters.
    const carl = users.upsertSeen('carl@trayo.ai');
    const carlPane = runAs({ kind: 'user', user: carl }, () => {
      const w = new WorkspaceStore(db).create({ name: 'Carl' });
      const t = new TabStore(db).create({ name: 'c', layout: 'x', workspace_id: w.id });
      return new PaneStore(db).create({ tab_id: t.id, face: 'chat' });
    });
    const filed = await approvals.request('/api/approvals', {
      method: 'POST',
      headers: json({
        'x-muxpad-pane': carlPane.id,
        'x-muxpad-pane-key': paneKeyFor(carlPane.id) as string,
      }),
      body: JSON.stringify({ summary: 'deploy' }),
    });
    const id = ((await filed.json()) as { id: string }).id;
    // Hold the body until bo has been demoted.
    let release: (s: string) => void = () => {};
    const body = new ReadableStream<Uint8Array>({
      start(ctrl) {
        release = (s) => {
          ctrl.enqueue(new TextEncoder().encode(s));
          ctrl.close();
        };
      },
    });
    const pending = approvals.request(`/api/approvals/${id}/decide`, {
      method: 'POST',
      headers: json(asPerson('bo@trayo.ai')),
      body,
      duplex: 'half',
    } as RequestInit);
    await new Promise((r) => setTimeout(r, 20));
    users.setRole(bo.id, 'member');
    release(JSON.stringify({ approve: true }));
    const r = await pending;
    expect(r.status).toBe(403);
    expect(
      (db.prepare('SELECT state FROM approvals WHERE id = ?').get(id) as { state: string }).state,
    ).toBe('pending');
  });
});
