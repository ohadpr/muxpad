// THE ROUTED QUESTION, OVER REAL SOCKETS.
//
// chat/question-route.test.ts proves the decisions and the two-levels-deep
// chain against the real Claude backend. This file proves the WIRING in
// ws.ts: the frames a root chat socket actually receives, what reaches the
// worker's runner socket when the root answers or dismisses, and — the case
// the client's no-optimistic-removal rule exists for — what happens when a
// runner on an older build IGNORES `dismiss`: nothing claims the card closed.

import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { EventBus } from '../events.js';
import { PtydCache } from '../ptyd-cache.js';
import { PaneStore } from '../store/PaneStore.js';
import { TabStore } from '../store/TabStore.js';
import { WorkspaceStore } from '../store/WorkspaceStore.js';
import { openDb } from '../store/db.js';
import { spawnPtyd } from '../test-helpers/spawnPtyd.js';
import { attachWsServer } from '../ws.js';

let cleanup: (() => Promise<void>) | null = null;
/**
 * Every socket a test opened, terminated before the server closes. A test
 * that FAILS mid-way never reaches its own `close()` calls, and `http.close`
 * waits for open connections — so a failure used to surface as a 180 s hook
 * timeout instead of the assertion that actually broke.
 */
const opened: WebSocket[] = [];
afterEach(async () => {
  for (const s of opened.splice(0)) s.terminate();
  if (cleanup) await cleanup();
  cleanup = null;
});

async function boot() {
  const db = openDb(':memory:');
  const ptyd = await spawnPtyd();
  const tabs = new TabStore(db);
  const panes = new PaneStore(db);
  const ws = new WorkspaceStore(db).create({ name: 'W' });
  const chat = (name: string, parent?: string) => {
    const tab = tabs.create({
      name,
      layout: 'p',
      workspace_id: ws.id,
      spawned_by: parent ?? null,
    });
    return {
      tabId: tab.id,
      paneId: panes.create({ tab_id: tab.id, shell: '/bin/cat', cwd: '/tmp' }).id,
    };
  };
  const root = chat('root chat');
  const mid = chat('mid coordinator', root.tabId);
  const deep = chat('schema worker', mid.tabId);
  const other = chat('another root');
  const http = createServer();
  const events = new EventBus();
  attachWsServer({ http, db, ptyd: ptyd.client, cache: new PtydCache(), events });
  await new Promise<void>((r) => http.listen(0, r));
  const port = (http.address() as AddressInfo).port;
  cleanup = async () => {
    await ptyd.cleanup();
    await new Promise<void>((r) => http.close(() => r()));
  };
  /** What tab-retire.ts / routes/tabs.ts announce after changing the tree. */
  const treeChanged = (tabId: string, removed = false) =>
    events.emit(
      (removed
        ? { type: 'tab.removed', id: tabId }
        : { type: 'tab.updated', tab: tabs.getById(tabId) }) as never,
    );
  return { port, root, mid, deep, other, tabs, treeChanged };
}

type Frame = Record<string, unknown>;
async function openSock(url: string) {
  const sock = new WebSocket(url);
  opened.push(sock);
  const frames: Frame[] = [];
  const waiters: Array<{ pred: (f: Frame) => boolean; resolve: (f: Frame) => void }> = [];
  sock.on('message', (data) => {
    const f = JSON.parse(String(data)) as Frame;
    frames.push(f);
    for (let i = waiters.length - 1; i >= 0; i--) {
      const w = waiters[i] as (typeof waiters)[number];
      if (w.pred(f)) {
        waiters.splice(i, 1);
        w.resolve(f);
      }
    }
  });
  await new Promise<void>((resolve, reject) => {
    sock.once('open', () => resolve());
    sock.once('error', reject);
  });
  return {
    sock,
    frames,
    send: (f: Frame) => sock.send(JSON.stringify(f)),
    next(pred: (f: Frame) => boolean, timeoutMs = 3000): Promise<Frame> {
      const hit = frames.find(pred);
      if (hit) return Promise.resolve(hit);
      return new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('frame timeout')), timeoutMs);
        waiters.push({
          pred,
          resolve: (f) => {
            clearTimeout(t);
            resolve(f);
          },
        });
      });
    },
  };
}

const settle = (ms = 80) => new Promise((r) => setTimeout(r, ms));
const SID = '11111111-2222-3333-4444-555555555555';
const QS = [
  {
    question: 'Which database?',
    header: 'DB',
    multiSelect: false,
    options: [{ label: 'Postgres' }, { label: 'SQLite' }],
  },
];

/** A runner on the deep pane, mid-turn, that has asked one question. */
async function askingWorker(port: number, paneId: string) {
  const runner = await openSock(`ws://127.0.0.1:${port}/ws/agent-runner/${paneId}`);
  runner.send({ t: 'hello', sid: SID, cwd: '/tmp', pid: 1, turnActive: false });
  runner.send({ t: 'turn-start' });
  await settle();
  runner.send({ t: 'question', qid: 'q1', questions: QS });
  await settle();
  return runner;
}

describe('a sub-chat question over the wire', () => {
  it('is shown in the ROOT, named for the worker, and not in the mid-chain chat', async () => {
    const { port, root, mid, deep } = await boot();
    const rootChat = await openSock(`ws://127.0.0.1:${port}/ws/chat/${root.paneId}`);
    const midChat = await openSock(`ws://127.0.0.1:${port}/ws/chat/${mid.paneId}`);
    const deepChat = await openSock(`ws://127.0.0.1:${port}/ws/chat/${deep.paneId}`);
    await settle();
    const runner = await askingWorker(port, deep.paneId);

    const shown = await rootChat.next((f) => f.t === 'worker-question');
    expect(shown.qid).toBe('q1');
    expect(shown.from).toMatchObject({ paneId: deep.paneId, name: 'schema worker' });
    // The worker's own chat still has its own card…
    await deepChat.next((f) => f.t === 'question' && f.qid === 'q1');
    // …and nothing reached the coordinator in the middle.
    expect(midChat.frames.some((f) => f.t === 'worker-question' || f.t === 'question')).toBe(false);
    // A root client that (re)connects now gets it in the snapshot.
    const reloaded = await openSock(`ws://127.0.0.1:${port}/ws/chat/${root.paneId}`);
    const session = await reloaded.next((f) => f.t === 'session');
    expect(session.workerQuestions).toEqual([
      expect.objectContaining({
        qid: 'q1',
        from: expect.objectContaining({ paneId: deep.paneId }),
      }),
    ]);

    for (const s of [runner, rootChat, midChat, deepChat, reloaded]) s.sock.close();
  });

  it("delivers the root's answer to the WORKER's runner, and refuses it from elsewhere", async () => {
    const { port, root, mid, deep } = await boot();
    const rootChat = await openSock(`ws://127.0.0.1:${port}/ws/chat/${root.paneId}`);
    const midChat = await openSock(`ws://127.0.0.1:${port}/ws/chat/${mid.paneId}`);
    await settle();
    const runner = await askingWorker(port, deep.paneId);
    await rootChat.next((f) => f.t === 'worker-question');

    const answers = [{ question: 'Which database?', answers: ['Postgres'] }];
    // The mid-chain chat naming the worker is not enough — it was not routed there.
    midChat.send({ t: 'answer', qid: 'q1', pane: deep.paneId, answers });
    await settle();
    expect(runner.frames.some((f) => f.t === 'answer')).toBe(false);

    rootChat.send({ t: 'answer', qid: 'q1', pane: deep.paneId, answers: null });
    rootChat.send({ t: 'ping' });
    await rootChat.next((f) => f.t === 'pong');
    expect(rootChat.frames.some((f) => f.t === 'worker-question-done')).toBe(false);

    rootChat.send({ t: 'answer', qid: 'q1', pane: deep.paneId, answers });
    const got = await runner.next((f) => f.t === 'answer');
    expect(got).toEqual({ t: 'answer', qid: 'q1', answers });

    // The runner resolves it → the root's card is withdrawn.
    runner.send({ t: 'question-done', qid: 'q1' });
    expect(await rootChat.next((f) => f.t === 'worker-question-done')).toEqual({
      t: 'worker-question-done',
      qid: 'q1',
      paneId: deep.paneId,
    });
    // And a late dismiss for it goes nowhere.
    rootChat.send({ t: 'dismiss', qid: 'q1', pane: deep.paneId });
    await settle();
    expect(runner.frames.some((f) => f.t === 'dismiss')).toBe(false);

    for (const s of [runner, rootChat, midChat]) s.sock.close();
  });

  it('a dismiss the runner IGNORES (older build) leaves the question open — nothing says it closed', async () => {
    const { port, root, deep } = await boot();
    const rootChat = await openSock(`ws://127.0.0.1:${port}/ws/chat/${root.paneId}`);
    await settle();
    const runner = await askingWorker(port, deep.paneId);
    await rootChat.next((f) => f.t === 'worker-question');

    rootChat.send({ t: 'dismiss', qid: 'q1', pane: deep.paneId });
    expect(await runner.next((f) => f.t === 'dismiss')).toEqual({ t: 'dismiss', qid: 'q1' });
    // The stale runner sends nothing back. The worker is still blocked, so
    // NO done frame may reach the root — the card must stay where it is.
    await settle(200);
    expect(rootChat.frames.some((f) => f.t === 'worker-question-done')).toBe(false);
    const reloaded = await openSock(`ws://127.0.0.1:${port}/ws/chat/${root.paneId}`);
    const session = await reloaded.next((f) => f.t === 'session');
    expect((session.workerQuestions as Frame[] | undefined)?.map((w) => w.qid)).toEqual(['q1']);

    // …and it is still answerable from the root.
    const answers = [{ question: 'Which database?', answers: ['SQLite'] }];
    rootChat.send({ t: 'answer', qid: 'q1', pane: deep.paneId, answers });
    expect(await runner.next((f) => f.t === 'answer')).toEqual({ t: 'answer', qid: 'q1', answers });

    for (const s of [runner, rootChat, reloaded]) s.sock.close();
  });

  it('a dead worker runner takes its card out of the root', async () => {
    const { port, root, deep } = await boot();
    const rootChat = await openSock(`ws://127.0.0.1:${port}/ws/chat/${root.paneId}`);
    await settle();
    const runner = await askingWorker(port, deep.paneId);
    await rootChat.next((f) => f.t === 'worker-question');
    runner.sock.terminate();
    expect(await rootChat.next((f) => f.t === 'worker-question-done')).toMatchObject({
      qid: 'q1',
      paneId: deep.paneId,
    });
    rootChat.sock.close();
  });

  it("a top-level chat's question stays in that chat and nowhere else", async () => {
    const { port, root, mid } = await boot();
    const rootChat = await openSock(`ws://127.0.0.1:${port}/ws/chat/${root.paneId}`);
    const midChat = await openSock(`ws://127.0.0.1:${port}/ws/chat/${mid.paneId}`);
    await settle();
    const runner = await askingWorker(port, root.paneId);
    await rootChat.next((f) => f.t === 'question' && f.qid === 'q1');
    // Own answer, no pane: unchanged behaviour.
    const answers = [{ question: 'Which database?', answers: ['Postgres'] }];
    rootChat.send({ t: 'answer', qid: 'q1', answers });
    expect(await runner.next((f) => f.t === 'answer')).toEqual({ t: 'answer', qid: 'q1', answers });
    expect(rootChat.frames.some((f) => f.t === 'worker-question')).toBe(false);
    expect(midChat.frames.some((f) => f.t === 'worker-question')).toBe(false);
    for (const s of [runner, rootChat, midChat]) s.sock.close();
  });
});

describe('an open question when the tree changes under it', () => {
  const answers = [{ question: 'Which database?', answers: ['Postgres'] }];

  it('root RETIRES while open → card moves to the next live ancestor, which can answer', async () => {
    const { port, root, mid, deep, tabs, treeChanged } = await boot();
    const rootChat = await openSock(`ws://127.0.0.1:${port}/ws/chat/${root.paneId}`);
    const midChat = await openSock(`ws://127.0.0.1:${port}/ws/chat/${mid.paneId}`);
    await settle();
    const runner = await askingWorker(port, deep.paneId);
    await rootChat.next((f) => f.t === 'worker-question');

    tabs.retire(root.tabId, 'archived');
    treeChanged(root.tabId);
    await rootChat.next((f) => f.t === 'worker-question-done');
    await midChat.next((f) => f.t === 'worker-question' && f.qid === 'q1');

    rootChat.send({ t: 'dismiss', qid: 'q1', pane: deep.paneId });
    await settle();
    expect(runner.frames.some((f) => f.t === 'dismiss')).toBe(false);
    midChat.send({ t: 'answer', qid: 'q1', pane: deep.paneId, answers });
    expect(await runner.next((f) => f.t === 'answer')).toEqual({ t: 'answer', qid: 'q1', answers });
    for (const s of [runner, rootChat, midChat]) s.sock.close();
  });

  it('root is DELETED while open → card moves', async () => {
    const { port, root, mid, deep, tabs, treeChanged } = await boot();
    const midChat = await openSock(`ws://127.0.0.1:${port}/ws/chat/${mid.paneId}`);
    await settle();
    const runner = await askingWorker(port, deep.paneId);
    tabs.delete(root.tabId);
    treeChanged(root.tabId, true);
    await midChat.next((f) => f.t === 'worker-question' && f.qid === 'q1');
    for (const s of [runner, midChat]) s.sock.close();
  });

  it('worker REPARENTED → the new root gets card and control, the old loses both', async () => {
    const { port, root, other, deep, tabs, treeChanged } = await boot();
    const rootChat = await openSock(`ws://127.0.0.1:${port}/ws/chat/${root.paneId}`);
    const otherChat = await openSock(`ws://127.0.0.1:${port}/ws/chat/${other.paneId}`);
    await settle();
    const runner = await askingWorker(port, deep.paneId);
    await rootChat.next((f) => f.t === 'worker-question');

    tabs.setSpawnedBy(deep.tabId, other.tabId);
    treeChanged(deep.tabId);
    await rootChat.next((f) => f.t === 'worker-question-done');
    await otherChat.next((f) => f.t === 'worker-question' && f.qid === 'q1');

    rootChat.send({ t: 'answer', qid: 'q1', pane: deep.paneId, answers });
    await settle();
    expect(runner.frames.some((f) => f.t === 'answer')).toBe(false);
    otherChat.send({ t: 'answer', qid: 'q1', pane: deep.paneId, answers });
    expect(await runner.next((f) => f.t === 'answer')).toEqual({ t: 'answer', qid: 'q1', answers });
    for (const s of [runner, rootChat, otherChat]) s.sock.close();
  });

  it('a REPLACED runner takes its cards with it — root and own chat both', async () => {
    const { port, root, deep } = await boot();
    const rootChat = await openSock(`ws://127.0.0.1:${port}/ws/chat/${root.paneId}`);
    const deepChat = await openSock(`ws://127.0.0.1:${port}/ws/chat/${deep.paneId}`);
    await settle();
    const first = await askingWorker(port, deep.paneId);
    await rootChat.next((f) => f.t === 'worker-question');
    await deepChat.next((f) => f.t === 'question');

    // A successor connects BEFORE the first one has closed, holding no call.
    const second = await openSock(`ws://127.0.0.1:${port}/ws/agent-runner/${deep.paneId}`);
    second.send({ t: 'hello', sid: SID, cwd: '/tmp', pid: 2, turnActive: false });
    await rootChat.next((f) => f.t === 'worker-question-done' && f.qid === 'q1');
    await deepChat.next((f) => f.t === 'question-done' && f.qid === 'q1');
    // …and the root can no longer send clicks into a call nobody holds.
    rootChat.send({ t: 'dismiss', qid: 'q1', pane: deep.paneId });
    await settle();
    expect(second.frames.some((f) => f.t === 'dismiss')).toBe(false);
    for (const s of [first, second, rootChat, deepChat]) s.sock.close();
  });
});
