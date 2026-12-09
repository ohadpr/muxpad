import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CronScheduler } from '../cron/CronScheduler.js';
import { ResultDelivery } from '../cron/result-delivery.js';
import { EventBus } from '../events.js';
import { PtydCache, cronsByTab } from '../ptyd-cache.js';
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
 * Review R1 — a schedule acts with its owner's rights at every step (V9), and
 * a private schedule stays its owner's (V10).
 */
afterEach(() => {
  vi.unstubAllEnvs();
  setPaneUserResolver(null);
});

const T0 = Date.parse('2026-08-30T10:00:00Z');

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
  const sent: { paneId: string; text: string }[] = [];
  const slashed: string[] = [];
  const carried: string[] = [];
  const scheduler = new CronScheduler({
    db,
    ptyd: { ensurePane: async () => undefined, killPane: async () => undefined } as never,
    cache,
    events,
    submitSend: (paneId: string, text: string) => {
      sent.push({ paneId, text });
      return { status: 'sent' };
    },
    slash: (paneId: string) => slashed.push(paneId),
    carryover: async (paneId: string) => {
      carried.push(paneId);
      return 'secret context';
    },
    contextPct: () => 99,
    now: () => T0,
  } as never);
  const app = createApp({
    db,
    ptyd: {} as unknown as PtydClient,
    cache,
    dataDir: mkdtempSync(join(tmpdir(), 'muxpad-crons-r1-')),
    events,
    cronScheduler: scheduler,
  });
  const ws = runAs({ kind: 'user', user: ana }, () =>
    new WorkspaceStore(db).create({ name: 'Shared' }),
  );
  const chat = (user: typeof ana) =>
    runAs({ kind: 'user', user }, () => {
      const t = new TabStore(db).create({ name: 'c', layout: 'x', workspace_id: ws.id });
      const p = new PaneStore(db).create({
        tab_id: t.id,
        face: 'chat',
        shell: '/bin/zsh',
        cwd: '/tmp',
        startup_cmd: 'muxpad agent',
      });
      return { tab: t, pane: p };
    });
  const cron = (
    user: typeof ana,
    over: Record<string, unknown> = {},
    opts: { privateByDefault?: boolean } = {},
  ) => {
    const c = runAs({ kind: 'user', user }, () =>
      scheduler.store.create({
        name: 'job',
        schedule: '0 * * * *',
        tz: 'UTC',
        prompt: 'check',
        target_kind: 'pane',
        next_due_at: T0,
        ...over,
      } as never),
    );
    if (opts.privateByDefault)
      db.prepare("UPDATE crons SET visibility = 'private' WHERE id = ?").run(c.id);
    return c;
  };
  return { db, app, scheduler, ana, bo, ws, chat, cron, sent, slashed, carried };
}

const json = (h: Record<string, string>) => ({ ...h, 'content-type': 'application/json' });

describe('V9: a schedule drives only what its owner may', () => {
  it('creating a cron on a teammate’s chat, or reporting into one, is refused', async () => {
    const { app, ana, bo, chat } = world();
    const mine = chat(ana);
    const theirs = chat(bo);
    const post = (body: Record<string, unknown>) =>
      app.request('/api/crons', {
        method: 'POST',
        headers: json(asPerson('ana@trayo.ai')),
        body: JSON.stringify({ name: 'x', schedule: 'every 30m', prompt: 'hi', ...body }),
      });
    const first = await post({ target_kind: 'pane', target_pane: theirs.pane.id });
    expect(first.status, await first.clone().text()).toBe(403);
    expect(
      (await post({ target_kind: 'pane', target_pane: mine.pane.id, result_tab: theirs.tab.id }))
        .status,
    ).toBe(403);
    expect((await post({ target_kind: 'pane', target_pane: mine.pane.id })).status).toBe(201);
  });

  it('editing the result destination to a teammate’s chat is refused', async () => {
    const { app, ana, bo, chat, cron } = world();
    const mine = chat(ana);
    const theirs = chat(bo);
    const c = cron(ana, { target_pane: mine.pane.id });
    const r = await app.request(`/api/crons/${c.id}`, {
      method: 'PATCH',
      headers: json(asPerson('ana@trayo.ai')),
      body: JSON.stringify({ result_tab: theirs.tab.id }),
    });
    expect(r.status).toBe(403);
  });

  it('a fire into a chat that changed hands sends, compacts and reads nothing', async () => {
    const { db, scheduler, ana, bo, chat, cron, sent, slashed, carried } = world();
    const mine = chat(ana);
    const c = cron(ana, { target_pane: mine.pane.id, on_context: 'rotate' });
    db.prepare('UPDATE tabs SET owner_id = ? WHERE id = ?').run(bo.id, mine.tab.id);
    const r = await scheduler.runNow(c.id);
    expect(r?.outcome).toBe('error');
    expect(sent).toEqual([]);
    expect(slashed).toEqual([]);
    expect(carried).toEqual([]);
    const c2 = cron(ana, { name: 'job2', target_pane: mine.pane.id, on_context: 'compact-first' });
    await scheduler.runNow(c2.id);
    expect(slashed).toEqual([]);
  });

  it('a rotation out of a private chat lands in a private chat', async () => {
    const { db, scheduler, ana, chat, cron, carried } = world();
    const mine = chat(ana);
    db.prepare("UPDATE tabs SET visibility = 'private' WHERE id = ?").run(mine.tab.id);
    const c = cron(ana, { target_pane: mine.pane.id, on_context: 'rotate' });
    await scheduler.runNow(c.id);
    expect(carried).toEqual([mine.pane.id]);
    const fresh = db
      .prepare("SELECT visibility FROM tabs WHERE id != ? AND name = 'job'")
      .all(mine.tab.id) as { visibility: string }[];
    expect(fresh.length).toBeGreaterThan(0);
    expect(fresh.every((t) => t.visibility === 'private')).toBe(true);
  });

  it('a result is never delivered into a chat its owner cannot write, or out of privacy', () => {
    const { db, scheduler, ana, bo, chat, cron } = world();
    const mine = chat(ana);
    const theirs = chat(bo);
    const sent: string[] = [];
    const delivery = new ResultDelivery({
      db,
      store: scheduler.store,
      submitSend: (paneId) => {
        sent.push(paneId);
        return { status: 'sent' };
      },
      now: () => T0,
    });
    const spoke = (cronId: string) => {
      const run = scheduler.store.addRun({
        cron_id: cronId,
        due_at: T0,
        fired_at: T0,
        outcome: 'sent',
      });
      scheduler.store.setRunResult(run.id, 'RESULT');
    };
    // Owned destination at creation, then handed to someone else.
    const c = cron(ana, { target_pane: mine.pane.id, result_tab: mine.tab.id });
    db.prepare('UPDATE tabs SET owner_id = ? WHERE id = ?').run(bo.id, mine.tab.id);
    spoke(c.id);
    // A private schedule reporting into a team-visible chat.
    const mine2 = chat(ana);
    const p = cron(
      ana,
      { name: 'p', target_pane: mine2.pane.id, result_tab: mine2.tab.id },
      { privateByDefault: true },
    );
    spoke(p.id);
    // Foreign from the start (written straight to the row).
    const f = cron(ana, { name: 'f', target_pane: mine2.pane.id });
    db.prepare('UPDATE crons SET result_tab = ? WHERE id = ?').run(theirs.tab.id, f.id);
    spoke(f.id);
    // A CHAT IS A `shell` PANE WITH AN AGENT SESSION, not `kind = 'agent'`.
    // This line used to set a kind no production pane has ever had, which
    // worked only while `agentPaneForTab` matched that fiction. It resolves
    // real chats now (it joins `agent_sessions`), so the fixture has to make
    // one — the panes above are already written the product's way by
    // PaneStore, and what they were missing is the session row.
    for (const paneId of [mine.pane.id, mine2.pane.id, theirs.pane.id])
      db.prepare(
        'INSERT OR IGNORE INTO agent_sessions (id, pane_id, created_at, updated_at) VALUES (?,?,0,0)',
      ).run(`s-${paneId}`, paneId);
    delivery.sweep();
    expect(sent).toEqual([]);
    // Control: the owner's own team chat does receive it.
    const ok = cron(ana, { name: 'ok', target_pane: mine2.pane.id, result_tab: mine2.tab.id });
    spoke(ok.id);
    delivery.sweep();
    expect(sent).toEqual([mine2.pane.id]);
  });
});

describe('V10: a private schedule is its owner’s', () => {
  it('absent from a teammate’s list and badges, even with no private chat anywhere', async () => {
    const { db, app, ana, bo, chat, cron } = world();
    const mine = chat(ana);
    const c = cron(ana, { name: 'secret', target_pane: mine.pane.id }, { privateByDefault: true });
    expect(db.prepare('SELECT visibility FROM crons WHERE id = ?').get(c.id)).toEqual({
      visibility: 'private',
    });
    const list = async (who: string) =>
      (await (await app.request('/api/crons', { headers: asPerson(who) })).json()) as {
        id: string;
      }[];
    expect((await list('bo@trayo.ai')).map((x) => x.id)).toEqual([]);
    expect((await list('ana@trayo.ai')).map((x) => x.id)).toEqual([c.id]);
    const badge = (u: typeof ana) =>
      runAs({ kind: 'user', user: u }, () => cronsByTab(db).get(mine.tab.id));
    expect(badge(bo)).toBeUndefined();
    expect(badge(ana)?.count).toBe(1);
  });

  it('a case variant of a private cron’s name is refused, not resolved past the guard', async () => {
    const { app, ana, chat, cron } = world();
    const mine = chat(ana);
    cron(ana, { name: 'secret-job', target_pane: mine.pane.id }, { privateByDefault: true });
    const r = await app.request('/api/crons/SECRET-JOB', { headers: asPerson('bo@trayo.ai') });
    expect(r.status).toBe(404);
    const del = await app.request('/api/crons/Secret-Job', {
      method: 'DELETE',
      headers: asPerson('bo@trayo.ai'),
    });
    expect(del.status).toBeGreaterThanOrEqual(403);
    expect(
      (await app.request('/api/crons/secret-job', { headers: asPerson('ana@trayo.ai') })).status,
    ).toBe(200);
  });

  it('a visibility change on a name touches exactly the row it resolved to', async () => {
    const { db, app, ana, bo, chat, cron } = world();
    const anaChat = chat(ana);
    // (R2, F6: a private schedule must run in a private chat.)
    db.prepare("UPDATE tabs SET visibility = 'private' WHERE id = ?").run(anaChat.tab.id);
    const first = cron(ana, { name: 'dup', target_pane: anaChat.pane.id });
    const second = cron(bo, { name: 'dup', target_pane: chat(bo).pane.id });
    const r = await app.request('/api/crons/dup/visibility', {
      method: 'PUT',
      headers: json(asPerson('ana@trayo.ai')),
      body: JSON.stringify({ visibility: 'private' }),
    });
    expect(r.status).toBe(200);
    const v = (id: string) =>
      (db.prepare('SELECT visibility FROM crons WHERE id = ?').get(id) as { visibility: string })
        .visibility;
    expect(v(first.id)).toBe('private');
    expect(v(second.id)).toBe('team');
  });
});
