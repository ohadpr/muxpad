import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { renderCronMarker } from '@muxpad/shared';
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
import { queuedCronRefused } from './cron-access.js';
import { setPaneUserResolver } from './identity.js';
import { setPersonDisabled } from './revoke.js';
import { TEST_PROXY_SECRET, asPerson } from './test-support.js';

/**
 * Review R3 — schedules: watch commands (found while sizing live #1), a
 * suspended schedule does no work at all (F10), queued cron work is
 * re-authorized at dispatch (F11), a private chat's schedules are private
 * (live #4), and per-person limits (live #8).
 */
afterEach(() => {
  vi.unstubAllEnvs();
  setPaneUserResolver(null);
});

const T0 = Date.parse('2026-09-01T10:00:00Z');
const json = (h: Record<string, string>) => ({ ...h, 'content-type': 'application/json' });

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
  const boss = users.upsertSeen('boss@trayo.ai', { admin: true });
  const chat = (user: typeof ana) =>
    runAs({ kind: 'user', user }, () => {
      const w = new WorkspaceStore(db).create({ name: user.email });
      const t = new TabStore(db).create({ name: 'c', layout: 'x', workspace_id: w.id });
      const p = new PaneStore(db).create({
        tab_id: t.id,
        face: 'chat',
        shell: '/bin/zsh',
        cwd: '/tmp',
        startup_cmd: 'muxpad agent',
      });
      return { ws: w, tab: t, pane: p };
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
  // Past the scheduler's startup grace.
  (scheduler as unknown as { bootAt: number }).bootAt = T0 - 3_600_000;
  const app = createApp({
    db,
    ptyd: {} as unknown as PtydClient,
    cache,
    dataDir: mkdtempSync(join(tmpdir(), 'muxpad-cron-r3-')),
    events,
    cronScheduler: scheduler,
  });
  const watched = vi.spyOn(scheduler as never as { readWatch: () => unknown }, 'readWatch');
  watched.mockResolvedValue({ text: 'changed', hash: 'h1', status: 'ok' } as never);
  const cronFor = (user: typeof ana | null, paneId: string, extra: object = {}) => {
    const create = () =>
      scheduler.store.create({
        name: `c${Math.random().toString(36).slice(2, 8)}`,
        schedule: '0 * * * *',
        tz: 'UTC',
        prompt: 'summarize',
        target_kind: 'pane',
        target_pane: paneId,
        next_due_at: T0,
        ...extra,
      } as never);
    const c = user ? runAs({ kind: 'user', user }, create) : create();
    db.prepare('UPDATE crons SET next_due_at = ?, jitter_ms = 0 WHERE id = ?').run(T0, c.id);
    return c;
  };
  const post = (who: string, body: object) =>
    app.request('/api/crons', {
      method: 'POST',
      headers: json(asPerson(who)),
      body: JSON.stringify({
        name: `n${Math.random().toString(36).slice(2, 8)}`,
        schedule: '0 * * * *',
        prompt: 'p',
        target_kind: 'pane',
        ...body,
      }),
    });
  return { db, app, ana, bo, boss, chat, scheduler, sent, watched, cronFor, post };
}

describe('watch commands run as the server: admins only in team mode', () => {
  it('a member cannot create one; an admin can', async () => {
    const { post, chat, ana, boss } = world();
    const a = chat(ana);
    const r = await post('ana@trayo.ai', { target_pane: a.pane.id, watch_cmd: 'cat /etc/hosts' });
    expect(r.status).toBe(403);
    const b = chat(boss);
    const ok = await post('boss@trayo.ai', { target_pane: b.pane.id, watch_cmd: 'true' });
    expect(ok.status).toBe(201);
  });

  it('an existing member-owned watch never runs; an admin-owned one does', async () => {
    const { scheduler, chat, ana, boss, watched, cronFor } = world();
    const mine = cronFor(ana, chat(ana).pane.id, { watch_cmd: 'cat ~/.config/muxpad/env' });
    await scheduler.tick();
    expect(watched).not.toHaveBeenCalled();
    expect(scheduler.store.getById(mine.id)?.last_status).toMatch(/watch/);
    cronFor(boss, chat(boss).pane.id, { watch_cmd: 'true' });
    await scheduler.tick();
    expect(watched).toHaveBeenCalledTimes(1);
  });
});

describe('F10: a suspended schedule does no work at all', () => {
  it('unowned, or owned by a disabled person: no watch, no send', async () => {
    const { db, scheduler, chat, ana, boss, watched, cronFor, sent } = world();
    // Owned by an admin so the watch would otherwise run.
    const b = chat(boss);
    cronFor(null, b.pane.id, { watch_cmd: 'true' });
    const own = cronFor(boss, b.pane.id, { watch_cmd: 'true' });
    db.prepare('UPDATE users SET role = ? WHERE id = ?').run('admin', ana.id);
    const anas = cronFor(ana, chat(ana).pane.id, { watch_cmd: 'true' });
    setPersonDisabled(db, ana.id, true, boss.id);
    db.prepare('DELETE FROM crons WHERE id = ?').run(own.id);
    await scheduler.tick();
    expect(watched).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
    expect(scheduler.store.getById(anas.id)?.last_status).toMatch(/suspended/);
  });
});

describe('F11: queued cron work is re-authorized at dispatch', () => {
  it('refused once a private schedule’s chat is shared, or once the schedule is gone', () => {
    const { db, chat, ana, cronFor } = world();
    const a = chat(ana);
    db.prepare("UPDATE tabs SET visibility = 'private' WHERE id = ?").run(a.tab.id);
    const cron = cronFor(ana, a.pane.id);
    db.prepare("UPDATE crons SET visibility = 'private' WHERE id = ?").run(cron.id);
    const text = renderCronMarker(
      { id: cron.id, name: cron.name, at: T0, missed: 0 } as never,
      'summarize',
    );
    expect(queuedCronRefused(db, text, a.pane.id)).toBe(false);
    db.prepare("UPDATE tabs SET visibility = 'team' WHERE id = ?").run(a.tab.id);
    expect(queuedCronRefused(db, text, a.pane.id)).toBe(true);
    db.prepare("UPDATE tabs SET visibility = 'private' WHERE id = ?").run(a.tab.id);
    db.prepare('DELETE FROM crons WHERE id = ?').run(cron.id);
    expect(queuedCronRefused(db, text, a.pane.id)).toBe(true);
    expect(queuedCronRefused(db, 'a person typed this', a.pane.id)).toBe(false);
  });

  it('refused once the schedule’s owner is disabled', () => {
    const { db, chat, ana, boss, cronFor } = world();
    const a = chat(ana);
    const cron = cronFor(ana, a.pane.id);
    const text = renderCronMarker(
      { id: cron.id, name: cron.name, at: T0, missed: 0 } as never,
      'x',
    );
    setPersonDisabled(db, ana.id, true, boss.id);
    expect(queuedCronRefused(db, text, a.pane.id)).toBe(true);
  });
});

describe('live #4: a private chat’s schedules are private', () => {
  it('created private by default; a teammate cannot see it; cannot be made team', async () => {
    const { db, app, post, chat, ana } = world();
    const a = chat(ana);
    db.prepare("UPDATE tabs SET visibility = 'private' WHERE id = ?").run(a.tab.id);
    const r = await post('ana@trayo.ai', { target_pane: a.pane.id });
    expect(r.status).toBe(201);
    const cron = (await r.json()) as { id: string; visibility: string };
    expect(cron.visibility).toBe('private');
    expect(
      (await app.request(`/api/crons/${cron.id}`, { headers: asPerson('bo@trayo.ai') })).status,
    ).toBe(404);
    const toTeam = await app.request(`/api/crons/${cron.id}/visibility`, {
      method: 'PUT',
      headers: json(asPerson('ana@trayo.ai')),
      body: JSON.stringify({ visibility: 'team' }),
    });
    expect(toTeam.status).toBe(409);
  });

  it('making a chat private makes the schedules into it private', async () => {
    const { db, app, chat, ana, cronFor } = world();
    const a = chat(ana);
    const cron = cronFor(ana, a.pane.id);
    await app.request(`/api/tabs/${a.tab.id}/visibility`, {
      method: 'PUT',
      headers: json(asPerson('ana@trayo.ai')),
      body: JSON.stringify({ visibility: 'private' }),
    });
    expect(
      (
        db.prepare('SELECT visibility FROM crons WHERE id = ?').get(cron.id) as {
          visibility: string;
        }
      ).visibility,
    ).toBe('private');
  });
});

describe('live #8: per-person schedule limits', () => {
  it('a minimum interval, and a count per person', async () => {
    vi.stubEnv('MUXPAD_MAX_CRONS_PER_USER', '3');
    const { post, chat, ana } = world();
    const a = chat(ana);
    const every = await post('ana@trayo.ai', { target_pane: a.pane.id, schedule: '* * * * *' });
    expect(every.status).toBe(400);
    for (let i = 0; i < 3; i++)
      expect((await post('ana@trayo.ai', { target_pane: a.pane.id })).status).toBe(201);
    expect((await post('ana@trayo.ai', { target_pane: a.pane.id })).status).toBe(429);
  });
});
