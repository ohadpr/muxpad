import { afterEach, describe, expect, it, vi } from 'vitest';
import { PaneStore } from '../store/PaneStore.js';
import { TabStore } from '../store/TabStore.js';
import { WorkspaceStore } from '../store/WorkspaceStore.js';
import { openDb } from '../store/db.js';
import { UserStore } from './UserStore.js';
import { runAs } from './actor.js';
import { capBreach, recordUsage, turnLimitBreach } from './costs.js';

/**
 * Review R2 (abuse B4): the per-agent cap is charged to the whole spawn tree,
 * so a sub-agent does not start at $0; and a person may run only so many
 * turns at once, since spend is only known when a turn ends.
 */
afterEach(() => vi.unstubAllEnvs());

function world() {
  const db = openDb(':memory:');
  const users = new UserStore(db);
  const ana = users.upsertSeen('ana@trayo.ai');
  const bo = users.upsertSeen('bo@trayo.ai');
  const chat = (user: typeof ana, spawned_by?: string) =>
    runAs({ kind: 'user', user }, () => {
      const ws = new WorkspaceStore(db).create({ name: 'w' });
      const tab = new TabStore(db).create({
        name: 'c',
        layout: 'x',
        workspace_id: ws.id,
        ...(spawned_by ? { spawned_by } : {}),
      } as never);
      return { tab, pane: new PaneStore(db).create({ tab_id: tab.id, face: 'chat' }) };
    });
  return { db, ana, bo, chat };
}

const cfg = { userUsd: null, agentUsd: 5 };

describe('B4: a sub-agent shares its spawner’s agent cap', () => {
  it('reviewer repro: a child of an over-cap chat is over cap too', () => {
    const { db, ana, chat } = world();
    const parent = chat(ana);
    recordUsage(db, { paneId: parent.pane.id, session: 's1', totalUsd: 9 });
    const child = chat(ana, parent.tab.id);
    expect(capBreach(db, { ownerId: ana.id, tabId: parent.tab.id }, { cfg })).not.toBeNull();
    expect(capBreach(db, { ownerId: ana.id, tabId: child.tab.id }, { cfg })).not.toBeNull();
  });

  it('fan-out adds up: five children at $1.20 each exhaust the tree, including the parent', () => {
    const { db, ana, chat } = world();
    const parent = chat(ana);
    const kids = Array.from({ length: 5 }, () => chat(ana, parent.tab.id));
    kids.forEach((k, i) => {
      recordUsage(db, { paneId: k.pane.id, session: `k${i}`, totalUsd: 1.2 });
    });
    const grandchild = chat(ana, kids[0]?.tab.id);
    for (const t of [parent.tab.id, kids[4]?.tab.id, grandchild.tab.id])
      expect(capBreach(db, { ownerId: ana.id, tabId: t ?? null }, { cfg })?.scope).toBe('agent');
  });

  it('an unrelated chat of the same person keeps its own budget', () => {
    const { db, ana, chat } = world();
    const a = chat(ana);
    recordUsage(db, { paneId: a.pane.id, session: 's', totalUsd: 9 });
    const b = chat(ana);
    expect(capBreach(db, { ownerId: ana.id, tabId: b.tab.id }, { cfg })).toBeNull();
  });

  it('a spawned_by cycle does not hang', () => {
    const { db, ana, chat } = world();
    const a = chat(ana);
    const b = chat(ana, a.tab.id);
    db.prepare('UPDATE tabs SET spawned_by = ? WHERE id = ?').run(b.tab.id, a.tab.id);
    recordUsage(db, { paneId: b.pane.id, session: 's', totalUsd: 9 });
    expect(capBreach(db, { ownerId: ana.id, tabId: a.tab.id }, { cfg })).not.toBeNull();
  });
});

describe('B4: turns running at once, per person', () => {
  it('the next turn is refused once the person has the limit running; others are unaffected', () => {
    vi.stubEnv('MUXPAD_AUTH_MODE', 'proxy');
    vi.stubEnv('MUXPAD_MAX_ACTIVE_TURNS_PER_USER', '2');
    const { db, ana, bo, chat } = world();
    const [a1, a2, a3] = [chat(ana), chat(ana), chat(ana)];
    const b1 = chat(bo);
    const running = [a1.pane.id, a2.pane.id];
    expect(turnLimitBreach(db, a3.pane.id, running)).toMatch(/2 turns/);
    expect(turnLimitBreach(db, b1.pane.id, running)).toBeNull();
    // A pane already running is not counted against itself.
    expect(turnLimitBreach(db, a2.pane.id, [a1.pane.id])).toBeNull();
  });

  it('defaults on in team mode, off in solo', () => {
    const { db, ana, chat } = world();
    const panes = Array.from({ length: 12 }, () => chat(ana).pane.id);
    expect(turnLimitBreach(db, panes[0] as string, panes.slice(1))).toBeNull();
    vi.stubEnv('MUXPAD_AUTH_MODE', 'proxy');
    expect(turnLimitBreach(db, panes[0] as string, panes.slice(1))).not.toBeNull();
  });
});
