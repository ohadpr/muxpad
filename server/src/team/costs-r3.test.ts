import { describe, expect, it } from 'vitest';
import { PaneStore } from '../store/PaneStore.js';
import { TabStore } from '../store/TabStore.js';
import { WorkspaceStore } from '../store/WorkspaceStore.js';
import { openDb } from '../store/db.js';
import { UserStore } from './UserStore.js';
import { runAs } from './actor.js';
import { capBreach, recordUsage } from './costs.js';

/**
 * Review R3 (fix-bypass F5): the agent budget belongs to the spawn tree, and
 * the tree outlives its root. R2 found the tree by walking `spawned_by` up
 * from the chat — so deleting the parent cut the walk short, its spend fell
 * out, and a surviving child started again at $0.
 */
function world() {
  const db = openDb(':memory:');
  const ana = new UserStore(db).upsertSeen('ana@trayo.ai');
  const tabs = new TabStore(db);
  const chat = (spawned_by?: string) =>
    runAs({ kind: 'user', user: ana }, () => {
      const ws = new WorkspaceStore(db).create({ name: 'w' });
      const tab = tabs.create({
        name: 'c',
        layout: 'x',
        workspace_id: ws.id,
        ...(spawned_by ? { spawned_by } : {}),
      } as never);
      return { tab, pane: new PaneStore(db).create({ tab_id: tab.id, face: 'chat' }) };
    });
  return { db, ana, tabs, chat };
}
const cfg = { userUsd: null, agentUsd: 5 };

describe('F5: deleting a parent does not refund its tree', () => {
  it('the root deleted: child and grandchild stay over the cap', () => {
    const { db, ana, tabs, chat } = world();
    const root = chat();
    recordUsage(db, { paneId: root.pane.id, session: 's', totalUsd: 9 });
    const child = chat(root.tab.id);
    const grand = chat(child.tab.id);
    const breach = (t: string) => capBreach(db, { ownerId: ana.id, tabId: t }, { cfg })?.scope;
    expect(breach(child.tab.id)).toBe('agent');
    tabs.delete(root.tab.id);
    expect(breach(child.tab.id)).toBe('agent');
    expect(breach(grand.tab.id)).toBe('agent');
  });

  it('an intermediate parent deleted: the grandchild still counts the root and the parent', () => {
    const { db, ana, tabs, chat } = world();
    const root = chat();
    const mid = chat(root.tab.id);
    recordUsage(db, { paneId: mid.pane.id, session: 'm', totalUsd: 6 });
    const grand = chat(mid.tab.id);
    tabs.delete(mid.tab.id);
    expect(capBreach(db, { ownerId: ana.id, tabId: grand.tab.id }, { cfg })?.scope).toBe('agent');
    expect(capBreach(db, { ownerId: ana.id, tabId: root.tab.id }, { cfg })?.scope).toBe('agent');
  });

  it('control: a fresh, unrelated chat is not charged', () => {
    const { db, ana, tabs, chat } = world();
    const root = chat();
    recordUsage(db, { paneId: root.pane.id, session: 's', totalUsd: 9 });
    tabs.delete(root.tab.id);
    expect(capBreach(db, { ownerId: ana.id, tabId: chat().tab.id }, { cfg })).toBeNull();
  });
});
