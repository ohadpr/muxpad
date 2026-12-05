import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CronScheduler } from '../cron/CronScheduler.js';
import { EventBus } from '../events.js';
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
 * Review R2 — rows with no owner (imported from solo mode, or orphaned when an
 * account goes) are an admin's to act on and do not run on their own (D2/D3);
 * a private schedule never speaks into a team-visible chat (F6).
 */
afterEach(() => {
  vi.unstubAllEnvs();
  setPaneUserResolver(null);
});

const T0 = Date.parse('2026-08-30T10:00:00Z');

function world() {
  const db = openDb(':memory:');
  // Rows from the SOLO install: created before sign-in existed, so unowned.
  const legacy = (() => {
    const w = new WorkspaceStore(db).create({ name: 'Solo' });
    const t = new TabStore(db).create({ name: 'old', layout: 'x', workspace_id: w.id });
    const p = new PaneStore(db).create({
      tab_id: t.id,
      face: 'chat',
      shell: '/bin/zsh',
      cwd: '/tmp',
      startup_cmd: 'muxpad agent',
    });
    return { ws: w, tab: t, pane: p };
  })();
  vi.stubEnv('MUXPAD_AUTH_MODE', 'proxy');
  vi.stubEnv('MUXPAD_AUTH_PROXY_SECRET', TEST_PROXY_SECRET);
  vi.stubEnv('MUXPAD_AUTH_ALLOWED_DOMAIN', 'trayo.ai');
  vi.stubEnv('MUXPAD_ADMINS', 'boss@trayo.ai');
  installPaneOwnerResolver();
  const users = new UserStore(db);
  const ana = users.upsertSeen('ana@trayo.ai');
  const bo = users.upsertSeen('bo@trayo.ai');
  users.upsertSeen('boss@trayo.ai', { admin: true });
  const events = new EventBus();
  const cache = new PtydCache();
  const sent: string[] = [];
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
  const legacyCron = scheduler.store.create({
    name: 'nightly',
    schedule: '0 * * * *',
    tz: 'UTC',
    prompt: 'summarize',
    target_kind: 'pane',
    target_pane: legacy.pane.id,
    next_due_at: T0,
  } as never);
  const app = createApp({
    db,
    ptyd: {} as unknown as PtydClient,
    cache,
    dataDir: mkdtempSync(join(tmpdir(), 'muxpad-legacy-r2-')),
    events,
    cronScheduler: scheduler,
  });
  return { db, app, scheduler, ana, bo, legacy, legacyCron, sent };
}

const json = (h: Record<string, string>) => ({ ...h, 'content-type': 'application/json' });
const put = (
  app: ReturnType<typeof world>['app'],
  who: string,
  path: string,
  body: Record<string, unknown>,
) => app.request(path, { method: 'PUT', headers: json(asPerson(who)), body: JSON.stringify(body) });

describe('D2: imported rows are an admin’s until adopted', () => {
  it('a member can neither claim the chat nor run its schedule; it does not fire', async () => {
    const { app, legacy, legacyCron, scheduler, sent } = world();
    expect(
      (
        await put(app, 'bo@trayo.ai', `/api/tabs/${legacy.tab.id}/visibility`, {
          visibility: 'private',
        })
      ).status,
    ).toBe(403);
    const run = await app.request(`/api/crons/${legacyCron.id}/run`, {
      method: 'POST',
      headers: asPerson('bo@trayo.ai'),
    });
    expect(run.status).toBe(403);
    await scheduler.runNow(legacyCron.id);
    expect(sent).toEqual([]);
  });

  it('the reviewer’s sequence: claimed private, then the shared legacy schedule — nothing lands', async () => {
    const { db, app, ana, legacy, legacyCron, scheduler, sent } = world();
    // Even if a chat ends up owned and private by any route…
    db.prepare("UPDATE tabs SET owner_id = ?, visibility = 'private' WHERE id = ?").run(
      ana.id,
      legacy.tab.id,
    );
    const run = await app.request(`/api/crons/${legacyCron.id}/run`, {
      method: 'POST',
      headers: asPerson('bo@trayo.ai'),
    });
    expect(run.status).toBeGreaterThanOrEqual(403);
    await scheduler.runNow(legacyCron.id);
    expect(sent).toEqual([]);
  });

  it('an admin adopts them; then the schedule runs as its new owner', async () => {
    const { app, legacy, legacyCron, scheduler, sent } = world();
    expect(
      (await put(app, 'bo@trayo.ai', `/api/tabs/${legacy.tab.id}/owner`, { email: 'bo@trayo.ai' }))
        .status,
    ).toBe(403);
    expect(
      (
        await put(app, 'boss@trayo.ai', `/api/tabs/${legacy.tab.id}/owner`, {
          email: 'ana@trayo.ai',
        })
      ).status,
    ).toBe(200);
    // A schedule goes only to someone who may drive its chat.
    expect(
      (
        await put(app, 'boss@trayo.ai', `/api/crons/${legacyCron.id}/owner`, {
          email: 'bo@trayo.ai',
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await put(app, 'boss@trayo.ai', `/api/crons/${legacyCron.id}/owner`, {
          email: 'ana@trayo.ai',
        })
      ).status,
    ).toBe(200);
    await scheduler.runNow(legacyCron.id);
    expect(sent).toEqual([legacy.pane.id]);
  });

  it('a legacy chat’s own agent still acts on its own chat', async () => {
    const { app, legacy } = world();
    const { __resetPaneKeys, initPaneKeys, paneKeyFor } = await import('../pane-key.js');
    initPaneKeys(mkdtempSync(join(tmpdir(), 'muxpad-keys-')));
    try {
      const r = await app.request('/api/agent-sessions/register', {
        method: 'POST',
        headers: json({
          'x-muxpad-pane': legacy.pane.id,
          'x-muxpad-pane-key': paneKeyFor(legacy.pane.id) as string,
        }),
        body: JSON.stringify({ pane_id: legacy.pane.id, session_id: 'legacy-1' }),
      });
      expect(r.status).toBe(201);
    } finally {
      __resetPaneKeys();
    }
  });
});

describe('D3: a schedule whose owner was removed stops', () => {
  it('owner FK nulled → suspended, not "runs as the install"', async () => {
    const { db, ana, scheduler, sent } = world();
    const mine = runAs({ kind: 'user', user: ana }, () => {
      const w = new WorkspaceStore(db).create({ name: 'A' });
      const t = new TabStore(db).create({ name: 'a', layout: 'x', workspace_id: w.id });
      return new PaneStore(db).create({
        tab_id: t.id,
        face: 'chat',
        startup_cmd: 'muxpad agent',
      });
    });
    const c = runAs({ kind: 'user', user: ana }, () =>
      scheduler.store.create({
        name: 'mine',
        schedule: '0 * * * *',
        tz: 'UTC',
        prompt: 'x',
        target_kind: 'pane',
        target_pane: mine.id,
        next_due_at: T0,
      } as never),
    );
    await scheduler.runNow(c.id);
    expect(sent).toEqual([mine.id]);
    db.prepare('UPDATE crons SET owner_id = NULL WHERE id = ?').run(c.id);
    await scheduler.runNow(c.id);
    expect(sent).toEqual([mine.id]);
  });
});

describe('F6: a private schedule never speaks into a team-visible chat', () => {
  function privateCronWorld() {
    const w = world();
    const mine = runAs({ kind: 'user', user: w.ana }, () => {
      const ws = new WorkspaceStore(w.db).create({ name: 'A' });
      const t = new TabStore(w.db).create({ name: 'a', layout: 'x', workspace_id: ws.id });
      return {
        tab: t,
        pane: new PaneStore(w.db).create({
          tab_id: t.id,
          face: 'chat',
          startup_cmd: 'muxpad agent',
        }),
      };
    });
    const c = runAs({ kind: 'user', user: w.ana }, () =>
      w.scheduler.store.create({
        name: 'secret-job',
        schedule: '0 * * * *',
        tz: 'UTC',
        prompt: 'PRIVATE PROMPT',
        target_kind: 'pane',
        target_pane: mine.pane.id,
        next_due_at: T0,
      } as never),
    );
    return { ...w, mine, c };
  }

  it('making it private while its chat is shared is refused', async () => {
    const { app, c } = privateCronWorld();
    const r = await put(app, 'ana@trayo.ai', `/api/crons/${c.id}/visibility`, {
      visibility: 'private',
    });
    expect(r.status).toBe(409);
  });

  it('a private schedule whose chat was later shared does not fire there (manual or due)', async () => {
    const { db, scheduler, mine, c, sent } = privateCronWorld();
    db.prepare("UPDATE tabs SET visibility = 'private' WHERE id = ?").run(mine.tab.id);
    db.prepare("UPDATE crons SET visibility = 'private' WHERE id = ?").run(c.id);
    await scheduler.runNow(c.id);
    expect(sent).toEqual([mine.pane.id]);
    db.prepare("UPDATE tabs SET visibility = 'team' WHERE id = ?").run(mine.tab.id);
    await scheduler.runNow(c.id);
    await scheduler.tick();
    expect(sent).toEqual([mine.pane.id]);
  });
});
