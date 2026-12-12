import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { createAgentBridge } from '../agent-bridge.js';
import { EventBus } from '../events.js';
import { PtydCache } from '../ptyd-cache.js';
import type { PtydClient } from '../ptyd-client/PtydClient.js';
import { AgentQueueStore } from '../store/AgentQueueStore.js';
import { PaneStore } from '../store/PaneStore.js';
import { TabStore } from '../store/TabStore.js';
import { WorkspaceStore } from '../store/WorkspaceStore.js';
import { openDb } from '../store/db.js';
import { attachWsServer } from '../ws.js';
import { UserStore } from './UserStore.js';
import { runAs } from './actor.js';
import { capBreachForPane, recordUsage, spentByTree } from './costs.js';

/** Review R1 — caps hold through moves (A4), dispatch (A5), backends (A7), failures (A8). */
afterEach(() => vi.unstubAllEnvs());

function world(startup_cmd = 'muxpad agent') {
  const db = openDb(':memory:');
  const ana = new UserStore(db).upsertSeen('ana@trayo.ai');
  const made = runAs({ kind: 'user', user: ana }, () => {
    const w = new WorkspaceStore(db).create({ name: 'W' });
    const t = new TabStore(db).create({ name: 'T', layout: '', workspace_id: w.id });
    const empty = new TabStore(db).create({ name: 'E', layout: '', workspace_id: w.id });
    const p = new PaneStore(db).create({ tab_id: t.id, startup_cmd, face: 'chat' });
    return { ws: w, tab: t, empty, pane: p };
  });
  return { db, ana, ...made };
}

describe('A4: a chat’s cap follows its pane', () => {
  it('moving the running pane into a fresh tab does not reset the agent cap', () => {
    vi.stubEnv('MUXPAD_COST_CAP_AGENT_USD', '5');
    const { db, pane, empty } = world();
    recordUsage(db, { paneId: pane.id, session: 's1', totalUsd: 6 });
    expect(capBreachForPane(db, pane.id)?.scope).toBe('agent');
    db.prepare('UPDATE panes SET tab_id = ? WHERE id = ?').run(empty.id, pane.id);
    expect(capBreachForPane(db, pane.id)?.scope).toBe('agent');
    expect(spentByTree(db, empty.id)).toBe(6);
  });
});

describe('A7: a backend with no meter cannot run under a cap', () => {
  it('refused at admission when a cap is set; untouched when none is', () => {
    const { db, pane } = world('muxpad agent --backend codex');
    expect(capBreachForPane(db, pane.id)).toBeNull();
    vi.stubEnv('MUXPAD_COST_CAP_USER_USD', '20');
    expect(capBreachForPane(db, pane.id)?.scope).toBe('unmetered');
    const claude = world();
    expect(capBreachForPane(claude.db, claude.pane.id)).toBeNull();
  });
});

describe('A8: the baseline and the ledger row commit together', () => {
  it('a failure between them loses nothing on retry', () => {
    const { db, pane } = world();
    db.exec(`CREATE TEMP TRIGGER fail_once BEFORE INSERT ON usage_events
             BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
    expect(() => recordUsage(db, { paneId: pane.id, session: 's1', totalUsd: 3 })).toThrow();
    db.exec('DROP TRIGGER fail_once');
    expect(recordUsage(db, { paneId: pane.id, session: 's1', totalUsd: 3 })).toBe(3);
    expect(recordUsage(db, { paneId: pane.id, session: 's1', totalUsd: 3 })).toBe(0);
  });
});

describe('A5: queued work and /compact do not start after a breach', () => {
  it('a runner that reconnects with a backlog is not handed it; /compact is refused', async () => {
    vi.stubEnv('MUXPAD_COST_CAP_AGENT_USD', '1');
    const { db, pane } = world();
    new AgentQueueStore(db).enqueue(pane.id, 'queued work');
    recordUsage(db, { paneId: pane.id, session: 's1', totalUsd: 2 });
    const http = createServer();
    const bridge = createAgentBridge();
    const ws = attachWsServer({
      http,
      db,
      events: new EventBus(),
      cache: new PtydCache(),
      ptyd: { on: () => {} } as unknown as PtydClient,
      agentBridge: bridge,
    });
    const got: string[] = [];
    let runner: WebSocket | undefined;
    try {
      await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
      runner = new WebSocket(
        `ws://127.0.0.1:${(http.address() as AddressInfo).port}/ws/agent-runner/${pane.id}`,
      );
      await new Promise<void>((resolve, reject) => {
        runner?.once('open', resolve);
        runner?.once('error', reject);
      });
      runner.on('message', (d) => got.push(JSON.parse(String(d)).t));
      runner.send(
        JSON.stringify({
          t: 'hello',
          sid: '11111111-2222-3333-4444-555555555555',
          cwd: '/tmp',
          pid: 4242,
          turnActive: false,
        }),
      );
      await new Promise((r) => setTimeout(r, 300));
      expect(bridge.slash(pane.id, 'compact')).toBe(false);
      await new Promise((r) => setTimeout(r, 100));
      expect(got.filter((t) => t === 'send' || t === 'slash')).toEqual([]);
      expect(new AgentQueueStore(db).count(pane.id)).toBe(1);
    } finally {
      runner?.terminate();
      await ws.close();
      await new Promise<void>((r) => http.close(() => r()));
      db.close();
    }
  });
});
