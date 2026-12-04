import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Workspace } from '@muxpad/shared';
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { deleteTabCascade } from './agent-tab.js';
import { EventBus } from './events.js';
import { PtydCache, decoratePane, decorateTab, decorateWorkspace } from './ptyd-cache.js';
import { PaneStore } from './store/PaneStore.js';
import { SpawnRoundStore } from './store/SpawnRoundStore.js';
import { TabStore } from './store/TabStore.js';
import { WorkspaceStore } from './store/WorkspaceStore.js';
import { openDb } from './store/db.js';
import { clockSnapshot, reviveChat } from './tab-clock.js';
import { retireChat } from './tab-retire.js';
import { type TestApp, createTestApp } from './test-helpers/createTestApp.js';

/**
 * A parent chat is `working` while any sub-chat has NOT returned yet — and MUST
 * NOT stay stuck `working` forever once every sub-chat has returned, crashed,
 * been pinned, been unarchived for inspection, retired, or deleted.
 */
describe('sub-chat busy rollup: retirement, deletion, revival, crash, pin', () => {
  let db: Database.Database;
  let wsId: string;
  let ws: Workspace;
  let cache: PtydCache;

  beforeEach(() => {
    db = openDb(':memory:');
    cache = new PtydCache();
    const w = new WorkspaceStore(db).create({ name: 'W' });
    wsId = w.id;
    ws = w;
  });
  afterEach(() => {
    db.close();
  });

  function mkParentAndChild() {
    const tabs = new TabStore(db);
    const panes = new PaneStore(db);
    const parent = tabs.create({ name: 'parent', layout: '', workspace_id: wsId });
    const parentPane = panes.create({
      tab_id: parent.id,
      kind: 'shell',
      face: 'chat',
      startup_cmd: 'muxpad agent',
    });
    const child = tabs.create({
      name: 'worker',
      layout: '',
      workspace_id: wsId,
      spawned_by: parent.id,
    });
    const childPane = panes.create({
      tab_id: child.id,
      kind: 'shell',
      face: 'chat',
      startup_cmd: 'muxpad agent',
    });
    return { parent, parentPane, child, childPane };
  }

  function parentStatuses(parentId: string, parentPaneId: string) {
    const tab = new TabStore(db).getById(parentId)!;
    const pane = new PaneStore(db).getById(parentPaneId)!;
    const snap = clockSnapshot(db);
    return {
      tabList: decorateTab(cache, db, tab, undefined, undefined, snap).status,
      tabSingle: decorateTab(cache, db, tab).status,
      pane: decoratePane(cache, pane, db).status,
      workspace: decorateWorkspace(cache, db, ws, snap).status,
    };
  }

  it('marks parent and workspace working while a sub-chat has not returned', () => {
    const { parent, parentPane, child } = mkParentAndChild();
    // Freshly spawned (no rounds yet) → unreturned → working everywhere.
    expect(parentStatuses(parent.id, parentPane.id)).toEqual({
      tabList: 'working',
      tabSingle: 'working',
      pane: 'working',
      workspace: 'working',
    });
    // Round opened (still undelivered) → still working even while child pane is idle.
    new SpawnRoundStore(db).open(child.id, 100);
    expect(parentStatuses(parent.id, parentPane.id)).toEqual({
      tabList: 'working',
      tabSingle: 'working',
      pane: 'working',
      workspace: 'working',
    });
  });

  it('does NOT pin parent working forever for a crashed-but-unretired child whose report delivered', () => {
    const { parent, parentPane, child } = mkParentAndChild();
    const rounds = new SpawnRoundStore(db);
    const r = rounds.open(child.id, 100)!;
    rounds.close(child.id, 200);
    rounds.writeResult(child.id, { report: 'boom', state: 'crashed' }, rounds.lastEnded(child.id)!);
    rounds.markDelivered([r], 250);
    new TabStore(db).setSpawnReport(child.id, { report: 'boom', state: 'crashed' }, 200);
    // `fatal` holds the child row open (`retired_at IS NULL`) with no hold floor.
    expect(parentStatuses(parent.id, parentPane.id)).toEqual({
      tabList: 'idle',
      tabSingle: 'idle',
      pane: 'idle',
      workspace: 'idle',
    });
  });

  it('does NOT pin parent working forever when a retired sub-chat is pinned', () => {
    const { parent, parentPane, child } = mkParentAndChild();
    const tabs = new TabStore(db);
    const rounds = new SpawnRoundStore(db);
    const r = rounds.open(child.id, 100)!;
    rounds.close(child.id, 200);
    rounds.markDelivered([r], 250);
    tabs.retire(child.id, 'delivered', 200);
    tabs.setPinned(child.id, true);
    expect(parentStatuses(parent.id, parentPane.id)).toEqual({
      tabList: 'idle',
      tabSingle: 'idle',
      pane: 'idle',
      workspace: 'idle',
    });
  });

  it('does NOT pin parent working when a finished sub-chat is unarchived without new work, and flips back to working once a new round starts', () => {
    const { parent, parentPane, child } = mkParentAndChild();
    const tabs = new TabStore(db);
    const rounds = new SpawnRoundStore(db);
    const r = rounds.open(child.id, 100)!;
    rounds.close(child.id, 200);
    rounds.markDelivered([r], 250);
    tabs.retire(child.id, 'delivered', 200);

    // User unarchives the finished child to read it — no new work dispatched.
    reviveChat(db, child.id, 300);
    expect(parentStatuses(parent.id, parentPane.id)).toEqual({
      tabList: 'idle',
      tabSingle: 'idle',
      pane: 'idle',
      workspace: 'idle',
    });

    // Sending a new brief opens a new round → immediately working again everywhere.
    rounds.open(child.id, 400);
    expect(parentStatuses(parent.id, parentPane.id)).toEqual({
      tabList: 'working',
      tabSingle: 'working',
      pane: 'working',
      workspace: 'working',
    });
  });

  it('emits parent tab.updated and pane.updated when its last live sub-chat is archived or deleted', async () => {
    const events = new EventBus();
    const seen: Array<{ type: string; id: string; status?: string | undefined }> = [];
    events.subscribe((e) => {
      if (e.type === 'tab.updated') seen.push({ type: e.type, id: e.tab.id, status: e.tab.status });
      if (e.type === 'pane.updated')
        seen.push({ type: e.type, id: e.pane.id, status: e.pane.status });
    });

    // 1. Hand-archive (`reason === 'archived'`): markParentUnread skips it, so
    //    retireChat must still announce the parent's working → idle transition.
    const a = mkParentAndChild();
    retireChat({ db, cache, events }, a.child.id, 'archived');
    expect(seen).toContainEqual({ type: 'tab.updated', id: a.parent.id, status: 'idle' });
    expect(seen).toContainEqual({ type: 'pane.updated', id: a.parentPane.id, status: 'idle' });

    // 2. Delete (`deleteTabCascade`): must announce the parent's working → idle transition.
    seen.length = 0;
    const b = mkParentAndChild();
    await deleteTabCascade(
      {
        db,
        cache,
        events,
        ptyd: { killPane: async () => {}, ensurePane: async () => ({}) as never } as never,
      },
      b.child.id,
    );
    expect(seen).toContainEqual({ type: 'tab.updated', id: b.parent.id, status: 'idle' });
    expect(seen).toContainEqual({ type: 'pane.updated', id: b.parentPane.id, status: 'idle' });
  });

  it('POST /api/tabs/:id/unarchive announces the parent tab and pane', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'muxpad-subchat-busy-'));
    const events = new EventBus();
    const test: TestApp = await createTestApp({ db, dataDir: tmp, events });
    try {
      const { parent, parentPane, child } = mkParentAndChild();
      new TabStore(db).retire(child.id, 'archived', 100);
      const seen: Array<{ type: string; id: string }> = [];
      events.subscribe((e) => {
        if (e.type === 'tab.updated') seen.push({ type: e.type, id: e.tab.id });
        if (e.type === 'pane.updated') seen.push({ type: e.type, id: e.pane.id });
      });
      const res = await test.app.request(`/api/tabs/${child.id}/unarchive`, { method: 'POST' });
      expect(res.status).toBe(204);
      expect(seen).toContainEqual({ type: 'tab.updated', id: parent.id });
      expect(seen).toContainEqual({ type: 'pane.updated', id: parentPane.id });
    } finally {
      await test.cleanup();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
