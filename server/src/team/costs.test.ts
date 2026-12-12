import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CronStore } from '../cron/CronStore.js';
import { EventBus } from '../events.js';
import { PtydCache } from '../ptyd-cache.js';
import type { PtydClient } from '../ptyd-client/PtydClient.js';
import { createApp } from '../server.js';
import { ChatActionStore } from '../store/ChatActionStore.js';
import { PaneStore } from '../store/PaneStore.js';
import { TabStore } from '../store/TabStore.js';
import { WorkspaceStore } from '../store/WorkspaceStore.js';
import { openDb } from '../store/db.js';
import { UserStore } from './UserStore.js';
import { runAs } from './actor.js';
import {
  capBreach,
  capBreachForPane,
  onSpend,
  recordUsage,
  spentByTree,
  spentByUser,
} from './costs.js';
import { TEST_PROXY_SECRET, asPerson } from './test-support.js';

afterEach(() => vi.unstubAllEnvs());

/** M7: spend from the SDK's running totals, rolling-24h caps, and what a breach does. */
function world() {
  const db = openDb(':memory:');
  const users = new UserStore(db);
  const ana = users.upsertSeen('ana@trayo.ai');
  const { tab, pane, tab2, pane2 } = runAs({ kind: 'user', user: ana }, () => {
    const w = new WorkspaceStore(db).create({ name: 'Ana' });
    const t = new TabStore(db).create({ name: 'one', layout: 'x', workspace_id: w.id });
    const t2 = new TabStore(db).create({ name: 'two', layout: 'x', workspace_id: w.id });
    return {
      tab: t,
      pane: new PaneStore(db).create({ tab_id: t.id, face: 'chat' }),
      tab2: t2,
      pane2: new PaneStore(db).create({ tab_id: t2.id, face: 'chat' }),
    };
  });
  return { db, users, ana, tab, pane, tab2, pane2 };
}

describe('recordUsage turns running totals into per-turn spend', () => {
  it('takes deltas, ignores repeats and zeroed results, and survives a reset', () => {
    const { db, pane, tab, ana } = world();
    const rec = (total: number) =>
      recordUsage(db, { paneId: pane.id, session: 's1', totalUsd: total });
    expect(rec(0.5)).toBeCloseTo(0.5);
    expect(rec(1.2)).toBeCloseTo(0.7);
    expect(rec(1.2)).toBe(0);
    expect(rec(0)).toBe(0); // a crash result
    expect(rec(0.3)).toBeCloseTo(0.3); // /clear reset the running total
    expect(spentByTree(db, tab.id)).toBeCloseTo(1.5);
    expect(spentByUser(db, ana.id)).toBeCloseTo(1.5);
  });

  it('counts only the last 24 hours', () => {
    const { db, pane, ana } = world();
    const old = Date.now() - 25 * 60 * 60_000;
    recordUsage(db, { paneId: pane.id, session: 's1', totalUsd: 4, now: old });
    recordUsage(db, { paneId: pane.id, session: 's1', totalUsd: 5 });
    expect(spentByUser(db, ana.id)).toBeCloseTo(1);
  });
});

describe('caps', () => {
  it('is off with no configuration', () => {
    const { db, pane } = world();
    recordUsage(db, { paneId: pane.id, session: 's1', totalUsd: 1000 });
    expect(capBreachForPane(db, pane.id)).toBeNull();
  });

  it('blocks a chat over the per-agent cap, and only that chat', () => {
    vi.stubEnv('MUXPAD_COST_CAP_AGENT_USD', '2');
    const { db, pane, pane2 } = world();
    recordUsage(db, { paneId: pane.id, session: 's1', totalUsd: 2.5 });
    expect(capBreachForPane(db, pane.id)).toMatchObject({ scope: 'agent', cap: 2 });
    expect(capBreachForPane(db, pane2.id)).toBeNull();
  });

  it('blocks every chat of a person over the per-user cap; their own cap overrides', () => {
    vi.stubEnv('MUXPAD_COST_CAP_USER_USD', '5');
    const { db, users, ana, pane, pane2 } = world();
    recordUsage(db, { paneId: pane.id, session: 's1', totalUsd: 3 });
    recordUsage(db, { paneId: pane2.id, session: 's2', totalUsd: 2.5 });
    expect(capBreachForPane(db, pane2.id)).toMatchObject({ scope: 'user', cap: 5 });
    users.setDailyCap(ana.id, 20);
    expect(capBreach(db, { ownerId: ana.id })).toBeNull();
  });
});

describe('a breach', () => {
  it('leaves one card and one audit line, and switches off the crons that would spend', () => {
    vi.stubEnv('MUXPAD_COST_CAP_USER_USD', '1');
    const { db, ana, pane } = world();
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
    recordUsage(db, { paneId: pane.id, session: 's1', totalUsd: 1.5 });
    const disabled: string[] = [];
    const deps = { disableCron: (id: string) => disabled.push(id) };
    expect(onSpend(db, pane.id, deps)).toEqual([cron.id]);
    expect(disabled).toEqual([cron.id]);
    // Said once per window, not on every turn after.
    recordUsage(db, { paneId: pane.id, session: 's1', totalUsd: 1.7 });
    expect(onSpend(db, pane.id, deps)).toEqual([]);
    const cards = new ChatActionStore(db).listForPane(pane.id).filter((c) => c.kind === 'cost.cap');
    expect(cards).toHaveLength(1);
    expect(cards[0]?.body).toMatch(/\$1\.50 in the last 24h/);
  });
});

describe('usage routes', () => {
  it('shows spend to the team; only admins set a person’s cap', async () => {
    vi.stubEnv('MUXPAD_AUTH_MODE', 'proxy');
    vi.stubEnv('MUXPAD_AUTH_PROXY_SECRET', TEST_PROXY_SECRET);
    vi.stubEnv('MUXPAD_AUTH_ALLOWED_DOMAIN', 'trayo.ai');
    vi.stubEnv('MUXPAD_ADMINS', 'boss@trayo.ai');
    const { db, users, ana, pane } = world();
    users.upsertSeen('boss@trayo.ai', { admin: true });
    recordUsage(db, { paneId: pane.id, session: 's1', totalUsd: 0.75 });
    const app = createApp({
      db,
      ptyd: {} as unknown as PtydClient,
      cache: new PtydCache(),
      dataDir: mkdtempSync(join(tmpdir(), 'muxpad-cost-')),
      events: new EventBus(),
    });
    const as = (email: string) => ({
      ...asPerson(email),
      'content-type': 'application/json',
    });
    const u = (await (
      await app.request('/api/team/usage', { headers: as('ana@trayo.ai') })
    ).json()) as {
      users: { email: string; spent: number }[];
      agents: { name: string; spent: number }[];
    };
    expect(u.users.find((x) => x.email === 'ana@trayo.ai')?.spent).toBeCloseTo(0.75);
    expect(u.agents[0]?.name).toBe('one');
    const patch = (who: string, body: unknown) =>
      app.request(`/api/users/${ana.id}`, {
        method: 'PATCH',
        headers: as(who),
        body: JSON.stringify(body),
      });
    expect((await patch('ana@trayo.ai', { daily_cap_usd: 999 })).status).toBe(403);
    expect((await patch('boss@trayo.ai', { daily_cap_usd: -1 })).status).toBe(400);
    const ok = await patch('boss@trayo.ai', { daily_cap_usd: 12.5 });
    expect(((await ok.json()) as { daily_cap_usd: number }).daily_cap_usd).toBe(12.5);
  });
});
