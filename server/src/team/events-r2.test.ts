import type { MuxpadEvent, Tab } from '@muxpad/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PtydCache } from '../ptyd-cache.js';
import { PaneStore } from '../store/PaneStore.js';
import { TabStore } from '../store/TabStore.js';
import { WorkspaceStore } from '../store/WorkspaceStore.js';
import { openDb } from '../store/db.js';
import { UserStore } from './UserStore.js';
import { installPaneOwnerResolver } from './access.js';
import { runAs } from './actor.js';
import { filterEventFor, subscriberView } from './event-filter.js';
import { setPaneUserResolver } from './identity.js';
import { TEST_PROXY_SECRET } from './test-support.js';

/**
 * Review R2 — the event stream (web-ws W4, W5).
 */
afterEach(() => {
  vi.unstubAllEnvs();
  setPaneUserResolver(null);
});

function world() {
  vi.stubEnv('MUXPAD_AUTH_MODE', 'proxy');
  vi.stubEnv('MUXPAD_AUTH_PROXY_SECRET', TEST_PROXY_SECRET);
  vi.stubEnv('MUXPAD_AUTH_ALLOWED_DOMAIN', 'trayo.ai');
  const db = openDb(':memory:');
  installPaneOwnerResolver();
  const users = new UserStore(db);
  const ana = users.upsertSeen('ana@trayo.ai');
  const bo = users.upsertSeen('bo@trayo.ai');
  const { ws, tab, pane } = runAs({ kind: 'user', user: ana }, () => {
    const w = new WorkspaceStore(db).create({ name: 'Shared' });
    const t = new TabStore(db).create({ name: 'chat', layout: 'x', workspace_id: w.id });
    return { ws: w, tab: t, pane: new PaneStore(db).create({ tab_id: t.id, face: 'chat' }) };
  });
  return {
    db,
    ana,
    ws,
    tab,
    pane,
    cache: new PtydCache(),
    anaP: { kind: 'user' as const, user: ana },
    bob: { kind: 'user' as const, user: bo },
  };
}

const turn = (paneId: string): MuxpadEvent =>
  ({
    type: 'agent_turn',
    pane_id: paneId,
    phase: 'done',
    sid: 'ana-secret-sid',
    backend: 'claude',
  }) as MuxpadEvent;

describe('W4: a late event for a pane that is gone', () => {
  it('a deleted PRIVATE chat’s parked turn end reaches its owner only', () => {
    const { db, tab, pane, bob, anaP } = world();
    db.prepare("UPDATE tabs SET visibility = 'private' WHERE id = ?").run(tab.id);
    db.prepare('DELETE FROM tabs WHERE id = ?').run(tab.id);
    expect(filterEventFor(db, bob, turn(pane.id))).toBeNull();
    expect(filterEventFor(db, bob, turn(pane.id), undefined, subscriberView(db, bob))).toBeNull();
    expect(filterEventFor(db, anaP, turn(pane.id))).not.toBeNull();
  });

  it('an id nobody has a record of is not broadcast', () => {
    const { db, bob } = world();
    expect(filterEventFor(db, bob, turn('01NEVERSEEN'))).toBeNull();
    expect(
      filterEventFor(db, bob, {
        type: 'agent_session.updated',
        pane_id: '01NEVERSEEN',
      } as unknown as MuxpadEvent),
    ).toBeNull();
  });

  it('a live team chat still reaches a teammate', () => {
    const { db, pane, bob } = world();
    expect(filterEventFor(db, bob, turn(pane.id))).not.toBeNull();
  });
});

describe('W5: a private schedule on a team chat stays off a teammate’s badge', () => {
  function withPrivateCron() {
    const w = world();
    w.db
      .prepare(
        `INSERT INTO crons (id, name, schedule, tz, prompt, target_kind, target_pane, enabled, next_due_at, created_at, owner_id, visibility)
         VALUES ('c1', 'SECRET-payroll-run', '0 * * * *', 'UTC', 'x', 'pane', ?, 1, 123, 0, ?, 'private')`,
      )
      .run(w.pane.id, w.ana.id);
    // What the owner's PATCH emits: decorated as HER.
    const e: MuxpadEvent = {
      type: 'tab.updated',
      tab: {
        ...(w.tab as Tab),
        crons: 1,
        next_cron: { name: 'SECRET-payroll-run', next_due_at: 123 },
      } as Tab,
    };
    return { ...w, e };
  }

  it('the teammate’s copy carries no name or next run; the owner’s does', () => {
    const { db, bob, anaP, cache, e } = withPrivateCron();
    expect(JSON.stringify(filterEventFor(db, bob, e, cache))).not.toContain('SECRET');
    expect(JSON.stringify(filterEventFor(db, anaP, e, cache))).toContain('SECRET');
  });

  it('also on a stream with no cache to redecorate with', () => {
    const { db, bob, e } = withPrivateCron();
    expect(JSON.stringify(filterEventFor(db, bob, e))).not.toContain('SECRET');
  });
});
