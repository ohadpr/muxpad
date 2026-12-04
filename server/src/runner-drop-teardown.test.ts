// A runner registration DROPPED for a non-OPEN socket must be torn down, not
// just deleted from the registry.
//
// Two places drop a registration whose socket is no longer OPEN: the respawn
// sweep (queued work behind it) and `drainQueue` (a relay that could not be
// sent). Both used to `agentRunners.delete(paneId)` and nothing else. The
// socket's own 'close' fires later — a CLOSING socket waits up to 30 s for the
// peer — and by then teardown's guard ("only if this socket is still the
// registered runner") refuses to act. So everything teardown exists for was
// skipped: the in-flight turn never ended (no `turn-done` to the chat, no
// `done`/`fatal` on the bus — `muxpad agent wait` and the retirement settle
// block on it), and the pane's cache kept `working` with nothing left that
// could clear it.
//
// The CLOSING state is produced for real: the runner pauses its own socket and
// sends a close frame, so the server answers and then waits for a FIN that
// never comes.
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { EventBus } from './events.js';
import { PtydCache } from './ptyd-cache.js';
import type { PtydClient } from './ptyd-client/PtydClient.js';
import { AgentQueueStore } from './store/AgentQueueStore.js';
import { AgentSessionStore } from './store/AgentSessionStore.js';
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

it('the sweep dropping a CLOSING runner mid-turn ends the turn and releases the pane', async () => {
  const db = openDb(':memory:');
  const workspace = new WorkspaceStore(db).create({ name: 'W' });
  const tab = new TabStore(db).create({ name: 'T', layout: '', workspace_id: workspace.id });
  const pane = new PaneStore(db).create({ tab_id: tab.id, startup_cmd: 'muxpad agent' });
  const queue = new AgentQueueStore(db);
  const events = new EventBus();
  const phases: string[] = [];
  events.subscribe((e) => {
    if (e.type === 'agent_turn' && e.pane_id === pane.id) phases.push(e.phase);
  });
  const cache = new PtydCache();
  const http = createServer();
  const ws = attachWsServer({
    http,
    db,
    events,
    cache,
    // No ptyd: the sweep's liveness probe throws, which it reads as "unknown"
    // and skips — this test is only about what happens BEFORE the probe.
    ptyd: { on: () => {} } as unknown as PtydClient,
    reconnectGraceMs: 50,
  });
  let runner: WebSocket | undefined;
  let chat: WebSocket | undefined;
  try {
    await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
    const port = (http.address() as AddressInfo).port;
    chat = new WebSocket(`ws://127.0.0.1:${port}/ws/chat/${pane.id}`);
    const chatFrames: Array<Record<string, unknown>> = [];
    chat.on('message', (d) => chatFrames.push(JSON.parse(String(d))));
    await new Promise<void>((r, j) => {
      chat!.once('open', () => r());
      chat!.once('error', j);
    });

    runner = new WebSocket(`ws://127.0.0.1:${port}/ws/agent-runner/${pane.id}`);
    await new Promise<void>((r, j) => {
      runner!.once('open', () => r());
      runner!.once('error', j);
    });
    runner.send(
      JSON.stringify({ t: 'hello', sid: 'sid-1', cwd: '/tmp', pid: 4242, turnActive: true }),
    );
    expect(await waitFor(() => cache.getStatus(pane.id, false) === 'working')).toBe(true);
    // Work waiting behind the turn — the condition the sweep's drop requires.
    queue.enqueue(pane.id, 'next message');

    // Half-close from the runner side: send a close frame and stop reading, so
    // the server sits in CLOSING waiting for our FIN.
    (runner as unknown as { _socket: { pause(): void } })._socket.pause();
    runner.close();
    // Let the close frame land server-side.
    await new Promise((r) => setTimeout(r, 100));

    await ws.sweepDeadRunners();

    // The turn ended for the chat…
    expect(await waitFor(() => chatFrames.some((f) => f.t === 'turn-done' && f.ok === false))).toBe(
      true,
    );
    // …on the bus (parked, then fatal after the grace, since nothing came back)…
    expect(await waitFor(() => phases.includes('fatal') || phases.includes('done'))).toBe(true);
    // …and the pane no longer reads working.
    expect(cache.getStatus(pane.id, false)).not.toBe('working');
    // …and the DB session detached cleanly instead of staying sdk/running.
    const session = new AgentSessionStore(db).getByPane(pane.id);
    expect(session?.writer).toBe('none');
    expect(session?.status).toBe('idle');
    // The queued message is still there for the respawned runner.
    expect(queue.count(pane.id)).toBe(1);
  } finally {
    runner?.terminate();
    chat?.terminate();
    await ws.close();
    await new Promise<void>((r) => http.close(() => r()));
    db.close();
  }
});

it('drainQueue dropping a CLOSING idle runner tears down background/subagent state and detaches the session', async () => {
  const db = openDb(':memory:');
  const workspace = new WorkspaceStore(db).create({ name: 'W' });
  const tab = new TabStore(db).create({ name: 'T', layout: '', workspace_id: workspace.id });
  const pane = new PaneStore(db).create({ tab_id: tab.id, startup_cmd: 'muxpad agent' });
  const events = new EventBus();
  const cache = new PtydCache();
  const http = createServer();
  const ws = attachWsServer({
    http,
    db,
    events,
    cache,
    ptyd: { on: () => {} } as unknown as PtydClient,
    reconnectGraceMs: 50,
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
    runner.send(
      JSON.stringify({ t: 'hello', sid: 'sid-2', cwd: '/tmp', pid: 4243, turnActive: false }),
    );
    runner.send(JSON.stringify({ t: 'background', live: 1, commands: [{ taskId: 'bg-1' }] }));
    expect(await waitFor(() => cache.getStatus(pane.id, false) === 'working')).toBe(true);

    // Put the server-side runner socket into CLOSING without completing FIN.
    (runner as unknown as { _socket: { pause(): void } })._socket.pause();
    runner.close();
    await new Promise((r) => setTimeout(r, 100));

    // Submitting a message hits the idle fast path -> sendToRunner returns false ->
    // enqueues -> calls drainQueue -> drops the non-OPEN runner registration.
    const out = ws.submitSend(pane.id, 'follow-up');
    expect(out.status).toBe('queued');

    // Teardown must clear the dead runner's background count and DB writer.
    expect(cache.getStatus(pane.id, false)).not.toBe('working');
    expect(cache.getBackgroundCount(pane.id)).toBe(0);
    expect(new AgentSessionStore(db).getByPane(pane.id)?.writer).toBe('none');
  } finally {
    runner?.terminate();
    await ws.close();
    await new Promise<void>((r) => http.close(() => r()));
    db.close();
  }
});

it('stoppedThisTurn clears at turn-done and does not poison a subsequent autonomous turn', async () => {
  const db = openDb(':memory:');
  const workspace = new WorkspaceStore(db).create({ name: 'W' });
  const tab = new TabStore(db).create({ name: 'T', layout: '', workspace_id: workspace.id });
  const pane = new PaneStore(db).create({
    tab_id: tab.id,
    startup_cmd: 'muxpad agent',
    mode: 'agent',
  });
  const events = new EventBus();
  const doneEvents: Array<{ stopped?: boolean }> = [];
  events.subscribe((e) => {
    if (e.type === 'agent_turn' && e.pane_id === pane.id && e.phase === 'done') {
      doneEvents.push({ ...(e.stopped !== undefined ? { stopped: e.stopped } : {}) });
    }
  });
  const cache = new PtydCache();
  const http = createServer();
  const ws = attachWsServer({
    http,
    db,
    events,
    cache,
    ptyd: { on: () => {} } as unknown as PtydClient,
  });
  let runner: WebSocket | undefined;
  let chat: WebSocket | undefined;
  try {
    await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
    const port = (http.address() as AddressInfo).port;
    chat = new WebSocket(`ws://127.0.0.1:${port}/ws/chat/${pane.id}`);
    const chatFrames: Array<Record<string, unknown>> = [];
    chat.on('message', (d) => chatFrames.push(JSON.parse(String(d))));
    await new Promise<void>((r, j) => {
      chat!.once('open', () => r());
      chat!.once('error', j);
    });

    runner = new WebSocket(`ws://127.0.0.1:${port}/ws/agent-runner/${pane.id}`);
    await new Promise<void>((r, j) => {
      runner!.once('open', () => r());
      runner!.once('error', j);
    });
    runner.send(
      JSON.stringify({ t: 'hello', sid: 'sid-3', cwd: '/tmp', pid: 4244, turnActive: false }),
    );
    expect(
      await waitFor(() => new AgentSessionStore(db).getByPane(pane.id)?.writer === 'sdk'),
    ).toBe(true);

    // 1. User sends a message, turn starts, user presses Stop, turn finishes.
    expect(ws.submitSend(pane.id, 'first task').status).toBe('sent');
    runner.send(JSON.stringify({ t: 'turn-start' }));
    await new Promise((r) => setTimeout(r, 20));
    chat.send(JSON.stringify({ t: 'stop' }));
    await new Promise((r) => setTimeout(r, 20));
    runner.send(JSON.stringify({ t: 'turn-done', ok: true }));
    expect(await waitFor(() => doneEvents.length === 1)).toBe(true);
    expect(doneEvents[0]?.stopped).toBe(true);

    // 2. Later, an AUTONOMOUS turn runs (no user send, so lastSendAt did NOT advance).
    runner.send(JSON.stringify({ t: 'turn-start' }));
    runner.send(JSON.stringify({ t: 'stream', delta: 'Autonomous result ready.' }));
    runner.send(JSON.stringify({ t: 'turn-done', ok: true }));
    expect(await waitFor(() => doneEvents.length === 2)).toBe(true);

    // The autonomous turn was NEVER stopped: bus event must not carry stopped:true,
    // and Agent-mode voice synthesis must still emit `speak`.
    expect(doneEvents[1]?.stopped).toBeUndefined();
    expect(chatFrames.some((f) => f.t === 'speak' && f.text === 'Autonomous result ready.')).toBe(
      true,
    );
  } finally {
    runner?.terminate();
    chat?.terminate();
    await ws.close();
    await new Promise<void>((r) => http.close(() => r()));
    db.close();
  }
});
