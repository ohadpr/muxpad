// A STOP SURVIVES UNTIL THE USER SPEAKS AGAIN — including across the
// background-work hand-back, which happens BETWEEN turns.
//
// `stoppedThisTurn` is consumed at turn-done (it has to be: leaving it set
// poisoned the next autonomous turn, which never advances `lastSendAt`). But
// one reader runs later than turn-done: when the last BACKGROUND command of a
// stopped turn finally exits, ws.ts emits a second `agent_turn done` and hands
// the task back. Reading the consumed flag there reported `stopped: false`, so
// the anti-yield gate — whose first rule is "Stop means stop. It is not
// advice." — was free to prod a chat the user had just cut short.
//
// The stamps answer the real question: is a Stop still the most recent thing
// that happened on this pane, or has the user sent something since.
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { createAgentBridge } from './agent-bridge.js';
import { EventBus } from './events.js';
import { PtydCache } from './ptyd-cache.js';
import type { PtydClient } from './ptyd-client/PtydClient.js';
import { PaneStore } from './store/PaneStore.js';
import { TabStore } from './store/TabStore.js';
import { WorkspaceStore } from './store/WorkspaceStore.js';
import { openDb } from './store/db.js';
import { attachWsServer } from './ws.js';

const waitFor = async (cond: () => boolean, ms = 2000) => {
  const until = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > until) return false;
    await new Promise((r) => setTimeout(r, 10));
  }
  return true;
};

/** Drive one pane to: turn-start → (optional stop) → turn-done → background
 *  live 1 → background live 0, and return every `agent_turn` the bus saw. */
const runBackgroundHandback = async (opts: { stop: boolean }) => {
  const db = openDb(':memory:');
  const workspace = new WorkspaceStore(db).create({ name: 'W' });
  const tab = new TabStore(db).create({ name: 'T', layout: '', workspace_id: workspace.id });
  const pane = new PaneStore(db).create({ tab_id: tab.id, startup_cmd: 'muxpad agent' });
  const events = new EventBus();
  const turns: Array<{
    phase: string;
    stopped: boolean | undefined;
    background: number | undefined;
  }> = [];
  events.subscribe((e) => {
    if (e.type === 'agent_turn' && e.pane_id === pane.id)
      turns.push({ phase: e.phase, stopped: e.stopped, background: e.background });
  });
  const bridge = createAgentBridge();
  const cache = new PtydCache();
  const http = createServer();
  const ws = attachWsServer({
    http,
    db,
    events,
    cache,
    agentBridge: bridge,
    ptyd: { on: () => {} } as unknown as PtydClient,
  });
  let runner: WebSocket | undefined;
  try {
    await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
    const port = (http.address() as AddressInfo).port;
    runner = new WebSocket(`ws://127.0.0.1:${port}/ws/agent-runner/${pane.id}`);
    await new Promise<void>((r, j) => {
      runner!.once('open', () => r());
      runner!.once('error', j);
    });
    runner.send(JSON.stringify({ t: 'hello', sid: 'sid-1', cwd: '/tmp', pid: 4242 }));
    runner.send(JSON.stringify({ t: 'turn-start' }));
    expect(await waitFor(() => turns.some((t) => t.phase === 'start'))).toBe(true);

    // The Stop goes through the CLI door on purpose: one rule, both doors.
    if (opts.stop) expect(bridge.stop(pane.id)).toBe(true);

    // The turn ends having LEFT WORK RUNNING — the case that produces a second
    // `done` later.
    runner.send(JSON.stringify({ t: 'background', live: 1, commands: [{ taskId: 'bg-1' }] }));
    runner.send(JSON.stringify({ t: 'turn-done', ok: true, background: 1 }));
    expect(await waitFor(() => turns.some((t) => t.phase === 'done'))).toBe(true);

    // …and now it exits. This is the hand-back.
    runner.send(JSON.stringify({ t: 'background', live: 0, commands: [] }));
    expect(await waitFor(() => turns.filter((t) => t.phase === 'done').length === 2)).toBe(true);
    return turns.filter((t) => t.phase === 'done');
  } finally {
    runner?.terminate();
    await ws.close();
    await new Promise<void>((r) => http.close(() => r()));
    db.close();
  }
};

it('background work finishing after a STOPPED turn hands back as stopped', async () => {
  const done = await runBackgroundHandback({ stop: true });
  // The turn itself was stopped…
  expect(done[0]?.stopped).toBe(true);
  // …and so is the hand-back when its background work finally exits. Without
  // the re-latch this was `undefined`, and the anti-yield gate prodded.
  expect(done[1]?.background).toBe(0);
  expect(done[1]?.stopped).toBe(true);
});

it('background work finishing after an ordinary turn hands back clean', async () => {
  const done = await runBackgroundHandback({ stop: false });
  expect(done[0]?.stopped).toBeUndefined();
  expect(done[1]?.background).toBe(0);
  expect(done[1]?.stopped).toBeUndefined();
});
