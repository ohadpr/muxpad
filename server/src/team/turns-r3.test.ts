import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { createAgentBridge } from '../agent-bridge.js';
import { EventBus } from '../events.js';
import { __resetPaneKeys, initPaneKeys, paneKeyFor } from '../pane-key.js';
import { PtydCache } from '../ptyd-cache.js';
import type { PtydClient } from '../ptyd-client/PtydClient.js';
import { PaneStore } from '../store/PaneStore.js';
import { TabStore } from '../store/TabStore.js';
import { WorkspaceStore } from '../store/WorkspaceStore.js';
import { openDb } from '../store/db.js';
import { attachWsServer } from '../ws.js';
import { UserStore } from './UserStore.js';
import { installPaneOwnerResolver } from './access.js';
import { runAs } from './actor.js';
import { setPaneUserResolver } from './identity.js';
import { TEST_PROXY_SECRET } from './test-support.js';

/**
 * Review R3 (fix-bypass F6): the per-person running-turn limit covers every
 * paid turn — a /compact (from the chat or a schedule's compact-first) as well
 * as a send — and a turn whose runner is reconnecting still holds its slot.
 */
beforeEach(() => {
  initPaneKeys(mkdtempSync(join(tmpdir(), 'muxpad-turns-r3-')));
  installPaneOwnerResolver();
  vi.stubEnv('MUXPAD_AUTH_MODE', 'proxy');
  vi.stubEnv('MUXPAD_AUTH_PROXY_SECRET', TEST_PROXY_SECRET);
  vi.stubEnv('MUXPAD_AUTH_ALLOWED_DOMAIN', 'trayo.ai');
  vi.stubEnv('MUXPAD_MAX_ACTIVE_TURNS_PER_USER', '1');
});
afterEach(() => {
  vi.unstubAllEnvs();
  __resetPaneKeys();
  setPaneUserResolver(null);
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function world() {
  const db = openDb(':memory:');
  const ana = new UserStore(db).upsertSeen('ana@trayo.ai');
  const [a, b] = runAs({ kind: 'user', user: ana }, () => {
    const w = new WorkspaceStore(db).create({ name: 'W' });
    return [1, 2].map((i) => {
      const t = new TabStore(db).create({ name: `T${i}`, layout: '', workspace_id: w.id });
      return new PaneStore(db).create({ tab_id: t.id, startup_cmd: 'muxpad agent', face: 'chat' });
    });
  }) as unknown as [{ id: string }, { id: string }];
  const http = createServer();
  const bridge = createAgentBridge();
  const ws = attachWsServer({
    http,
    db,
    events: new EventBus(),
    cache: new PtydCache(),
    ptyd: { on: () => {} } as unknown as PtydClient,
    agentBridge: bridge,
    reconnectGraceMs: 400,
  } as never);
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
  const port = (http.address() as AddressInfo).port;
  const runners: WebSocket[] = [];
  const connect = async (paneId: string, turnActive: boolean) => {
    const got: string[] = [];
    const r = new WebSocket(`ws://127.0.0.1:${port}/ws/agent-runner/${paneId}`, {
      headers: { 'x-muxpad-pane': paneId, 'x-muxpad-pane-key': paneKeyFor(paneId) as string },
    });
    runners.push(r);
    await new Promise<void>((resolve, reject) => {
      r.once('open', resolve);
      r.once('error', reject);
    });
    r.on('message', (d) => got.push(JSON.parse(String(d)).t));
    r.send(
      JSON.stringify({
        t: 'hello',
        sid: `11111111-2222-3333-4444-55555555555${paneId.slice(-1).charCodeAt(0) % 10}`,
        cwd: '/tmp',
        pid: 4242,
        turnActive,
      }),
    );
    await sleep(150);
    return { r, got };
  };
  const close = async () => {
    for (const r of runners) r.terminate();
    await ws.close();
    await new Promise<void>((r) => http.close(() => r()));
    db.close();
  };
  return { db, a, b, bridge, connect, close };
}

describe('F6: every paid turn takes a slot', () => {
  it('a /compact on a second chat waits while the person’s one slot is busy', async () => {
    const { a, b, bridge, connect, close } = await world();
    try {
      await connect(a.id, true);
      const rb = await connect(b.id, false);
      expect(bridge.slash(b.id, 'compact')).toBe(false);
      await sleep(80);
      expect(rb.got).not.toContain('slash');
    } finally {
      await close();
    }
  });

  it('a runner reconnecting mid-turn keeps its slot; it frees once the turn is given up', async () => {
    const { a, b, bridge, connect, close } = await world();
    try {
      const ra = await connect(a.id, true);
      const rb = await connect(b.id, false);
      ra.r.terminate(); // the socket drops; the runner may still be working
      await sleep(60);
      bridge.submitSend(b.id, 'second');
      await sleep(80);
      expect(rb.got).not.toContain('send');
      // Grace runs out with no hello: the turn is over, the slot frees, the
      // queued work goes.
      await sleep(600);
      expect(rb.got).toContain('send');
    } finally {
      await close();
    }
  });

  it('control: with the slot free, /compact goes', async () => {
    const { b, bridge, connect, close } = await world();
    try {
      const rb = await connect(b.id, false);
      expect(bridge.slash(b.id, 'compact')).toBe(true);
      await sleep(80);
      expect(rb.got).toContain('slash');
    } finally {
      await close();
    }
  });
});
