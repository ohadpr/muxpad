// DURABLE TASKS end to end, against a REAL isolated instance: HTTP + WS + an
// in-process ptyd on its own unix socket, its own data dir, an ephemeral port,
// and a FAKE runner speaking the /ws/agent-runner protocol.
//
// What only an e2e can prove: that a continuation travels the SAME road a
// human message does — the real `submitSend`, the real durable queue, the real
// one-message-per-turn drain — and that every stop condition actually stops it
// in the live server rather than only in the pure function.
import { mkdtempSync, rmSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type ServerType, serve } from '@hono/node-server';
import type { Tab } from '@muxpad/shared';
import type Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { createAgentBridge } from '../agent-bridge.js';
import { CONTINUATION_LIMIT } from '../chat/task-continue.js';
import { EventBus } from '../events.js';
import { PtydCache } from '../ptyd-cache.js';
import { createApp } from '../server.js';
import { WorkspaceStore } from '../store/WorkspaceStore.js';
import { openDb } from '../store/db.js';
import { type SpawnedPtyd, spawnPtyd } from '../test-helpers/spawnPtyd.js';
import { attachWsServer } from '../ws.js';

const settle = (ms = 50) => new Promise((r) => setTimeout(r, ms));

/** Wait for a CONDITION, never for a duration — cron.test.ts's header has the
 *  measurement that made this the house rule, and the drain this file watches
 *  is the very path that was mistimed there (322ms against a 250ms sleep). */
async function until(what: string, cond: () => boolean | Promise<boolean>, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await cond()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for: ${what}`);
    await settle();
  }
}

describe('durable tasks e2e (isolated instance, fake runner)', { timeout: 30_000 }, () => {
  let server: ServerType;
  let port: number;
  let tmp: string;
  let db: Database.Database;
  let cacheRef: PtydCache;
  // The rail's own read, not a reimplementation of it.
  const statusOf = (paneId: string) => cacheRef.getStatus(paneId, false);
  let ptyd: SpawnedPtyd;
  let wsServer: ReturnType<typeof attachWsServer>;
  let wsId: string;
  const openSockets: WebSocket[] = [];

  beforeAll(async () => {
    tmp = mkdtempSync(join(tmpdir(), 'muxpad-task-e2e-'));
    process.env.MUXPAD_DATA_DIR = tmp;
    db = openDb(join(tmp, 'db.sqlite'));
    const events = new EventBus();
    const agentBridge = createAgentBridge();
    ptyd = await spawnPtyd();
    process.env.MUXPAD_PTYD_SOCKET = ptyd.socketPath;
    const cache = new PtydCache();
    cacheRef = cache;
    cache.attach(ptyd.client);
    const app = createApp({ db, ptyd: ptyd.client, cache, dataDir: tmp, events, agentBridge });
    server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' });
    await new Promise<void>((r) => server.once('listening', () => r()));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('no address');
    port = addr.port;
    wsServer = attachWsServer({
      http: server as unknown as Server,
      db,
      ptyd: ptyd.client,
      cache,
      events,
      agentBridge,
    });
    wsId = new WorkspaceStore(db).create({ name: 'W' }).id;
  });

  afterAll(async () => {
    for (const s of openSockets) {
      try {
        s.close();
      } catch {
        // already gone
      }
    }
    await wsServer.close();
    await ptyd.cleanup();
    await new Promise<void>((r) => server.close(() => r()));
    rmSync(tmp, { recursive: true, force: true });
    // DELETED, not set to undefined: assigning `undefined` to a process.env
    // key stores the STRING "undefined", which a later reader treats as a real
    // path. Measured, after a comment in this repo claimed otherwise.
    Reflect.deleteProperty(process.env, 'MUXPAD_DATA_DIR');
    Reflect.deleteProperty(process.env, 'MUXPAD_PTYD_SOCKET');
  });

  const base = () => `http://127.0.0.1:${port}`;
  const api = async <T>(path: string, init?: RequestInit): Promise<T> => {
    const res = await fetch(`${base()}${path}`, {
      ...init,
      headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
    });
    if (res.status === 204) return undefined as T;
    return (await res.json()) as T;
  };

  async function agentTab() {
    const tab = await api<Tab>('/api/tabs', {
      method: 'POST',
      body: JSON.stringify({ workspace_id: wsId, bootstrap: 'agent', mode: 'chat' }),
    });
    const detail = await api<Tab & { panes: Array<{ id: string }> }>(`/api/tabs/${tab.id}`);
    return { tabId: tab.id, paneId: detail.panes[0]?.id as string };
  }

  async function connectRunner(paneId: string, sid: string) {
    const sock = new WebSocket(`${base().replace('http', 'ws')}/ws/agent-runner/${paneId}`);
    const received: Array<Record<string, unknown>> = [];
    sock.on('message', (d) => received.push(JSON.parse(String(d))));
    await new Promise<void>((res, rej) => {
      sock.once('open', () => res());
      sock.once('error', rej);
    });
    openSockets.push(sock);
    sock.send(JSON.stringify({ t: 'hello', sid, cwd: tmp, pid: 1, turnActive: false }));
    await until('the runner to register', () => received.some((f) => f.t === 'mode'), 5_000);
    return {
      sock,
      sends: () => received.filter((f) => f.t === 'send') as Array<{ text: string }>,
      startTurn: () => sock.send(JSON.stringify({ t: 'turn-start' })),
      background: (live: number) =>
        sock.send(JSON.stringify({ t: 'background', live, commands: [] })),
      endTurn: (ok = true, background?: number) =>
        sock.send(
          JSON.stringify({
            t: 'turn-done',
            ok,
            ...(background === undefined ? {} : { background }),
          }),
        ),
      question: (qid: string) =>
        sock.send(JSON.stringify({ t: 'question', qid, questions: [{ question: 'which?' }] })),
    };
  }

  const declare = (tabId: string, over: Record<string, unknown> = {}) =>
    api<{ task: { id: string } }>(`/api/tabs/${tabId}/tasks`, {
      method: 'POST',
      body: JSON.stringify({
        request: 'ship the sidebar fix',
        criteria: 'the suite is green',
        next_step: 'run the migration against a copy',
        ...over,
      }),
    });
  const patch = (tabId: string, id: string, body: Record<string, unknown>) =>
    api(`/api/tabs/${tabId}/tasks/${id}`, { method: 'PATCH', body: JSON.stringify(body) });
  const read = (tabId: string) =>
    api<{ open: { id: string; continuations: number } | null }>(`/api/tabs/${tabId}/tasks`);

  it('hands an open task back when the turn ends, as an ordinary send', async () => {
    const { tabId, paneId } = await agentTab();
    const runner = await connectRunner(paneId, 'sid-task-1');
    const { task } = await declare(tabId);

    runner.startTurn();
    await settle();
    runner.endTurn();

    await until('the continuation to reach the runner', () => runner.sends().length === 1);
    const text = runner.sends()[0]?.text ?? '';
    expect(text).toContain(`<muxpad-task id="${task.id}" attempt="1"`);
    expect(text).toContain('ship the sidebar fix'); // its own words, read back
    expect(text).toContain('the suite is green');
    // …and the attempt is spent, which is what bounds the loop.
    expect((await read(tabId)).open?.continuations).toBe(1);
  });

  it('does nothing at all for a chat with no task', async () => {
    // The safety property: nothing anybody has ever run changes behaviour
    // until an agent writes a task down.
    const { paneId } = await agentTab();
    const runner = await connectRunner(paneId, 'sid-task-none');
    runner.startTurn();
    await settle();
    runner.endTurn();
    await settle(400);
    expect(runner.sends()).toHaveLength(0);
  });

  it('stops after ONE when the task is not touched — the anti-loop, live', async () => {
    const { tabId, paneId } = await agentTab();
    const runner = await connectRunner(paneId, 'sid-task-stall');
    await declare(tabId);

    // Turn 1 ends → continuation 1.
    runner.startTurn();
    await settle();
    runner.endTurn();
    await until('the first continuation', () => runner.sends().length === 1);

    // The agent burns a turn and records NOTHING. No second continuation,
    // however long we wait — this is the degenerate loop that would otherwise
    // bounce off the same wall six times at full model price.
    runner.startTurn();
    await settle();
    runner.endTurn();
    await settle(600);
    expect(runner.sends()).toHaveLength(1);

    // One recorded step revives it.
    const open = (await read(tabId)).open as { id: string };
    await patch(tabId, open.id, { next_step: 'try the other query plan' });
    runner.startTurn();
    await settle();
    runner.endTurn();
    await until('the continuation after real progress', () => runner.sends().length === 2);
    expect(runner.sends()[1]?.text).toContain('attempt="2"');
  });

  /**
   * THE SUB-CHAT WAIT LOOP, LIVE — and the reason this is an e2e and not a unit test.
   *
   * `shouldContinue` learned to stop on a live background count, but the count
   * reaches it only if the turn-done frame's `background` is actually passed
   * in at the call site — and for the whole life of the gate it was not. The
   * number was read three hundred lines earlier to decorate `agent_turn` and
   * then dropped. A unit test on the pure function passes either way, which
   * is exactly how this shipped: that chat armed a wait on a sub-chat and got
   * its task handed back three times, each turn able to say only "still
   * running".
   */
  it('does not hand a task back while the chat has live background work', async () => {
    const { tabId, paneId } = await agentTab();
    const runner = await connectRunner(paneId, 'sid-task-bg');
    await declare(tabId);

    // The chat started something that outlives the turn — a sub-chat, a
    // backgrounded command — and the frame says so.
    runner.startTurn();
    await settle();
    runner.endTurn(true, 1);
    await settle(600);
    expect(runner.sends()).toHaveLength(0);
    // The attempt is NOT spent either: nothing was tried, so nothing is owed.
    expect((await read(tabId)).open?.continuations).toBe(0);

    // That work lands, the count drops, and the task comes back as normal.
    runner.startTurn();
    await settle();
    runner.endTurn(true, 0);
    await until('the continuation once background work drained', () => runner.sends().length === 1);
    expect(runner.sends()[0]?.text).toContain('attempt="1"');
  });

  /**
   * …AND IT COMES BACK WHEN THAT WORK DRAINS.
   *
   * The other half of the background guard, and the half that was missing: a
   * task correctly declined for `background > 0` was never looked at again,
   * because a command that finishes WITHOUT starting a new turn produces no
   * turn-done. So deferring to your own running job stranded the task until a
   * human spoke — the guard turned a prod into a dead end.
   *
   * An e2e because the only thing that can notice is the background frame
   * handler, and nothing about that is visible to a unit test on
   * `shouldContinue`, which is unchanged and still owns every guard.
   */
  /**
   * A LOST `live: 0` MUST NOT LEAVE THE ROW SAYING "WORKING" FOREVER.
   *
   * Reported as "indicator shows this chat is doing something but I don't see
   * any work". `conn.backgroundLive` was written in two places only — zeroed
   * on register, set by a `background` frame — and the runner "only speaks
   * when the number CHANGES", so a completion that never arrives (the command
   * was killed, the frame was dropped, the task was stopped from outside)
   * pinned the count above zero. `getStatus` reads `backgroundCounts > 0` as
   * `working`, so the row claimed live work with nothing behind it until the
   * runner happened to respawn.
   *
   * Every turn-done already carries a fresh count. Reading it back is the
   * whole fix, and it is the right shape: a NUMBER that only updates on change
   * is exactly what has to be re-read from an authoritative frame. A timeout
   * would be wrong — with no keepalive, nothing separates a 17-minute test run
   * from a lost completion.
   */
  it('reconciles a stale background count from the next turn-done', async () => {
    const { paneId } = await agentTab();
    const runner = await connectRunner(paneId, 'sid-task-phantom');

    // A command is announced and then its completion NEVER arrives.
    runner.startTurn();
    runner.background(2);
    await settle();
    runner.endTurn(true, 2);
    await settle(400);
    expect(statusOf(paneId)).toBe('working');

    // The next turn ends carrying the truth, and the row lets go.
    runner.startTurn();
    await settle();
    runner.endTurn(true, 0);
    await until('the phantom count to clear', () => statusOf(paneId) !== 'working');
    expect(statusOf(paneId)).not.toBe('working');
  });

  it('hands the task back at the moment background work drains', async () => {
    const { tabId, paneId } = await agentTab();
    const runner = await connectRunner(paneId, 'sid-task-drain');
    await declare(tabId);

    // A turn ends with work still running: correctly no continuation.
    runner.startTurn();
    await settle();
    runner.endTurn(true, 1);
    await settle(600);
    expect(runner.sends()).toHaveLength(0);

    // The command finishes. No turn-done follows — this frame is all there is.
    runner.background(0);
    await until('the continuation once the work drained', () => runner.sends().length === 1);
    expect(runner.sends()[0]?.text).toContain('<muxpad-task');
    expect((await read(tabId)).open?.continuations).toBe(1);
  });

  it('does not hand a task back whose own next step says it is waiting', async () => {
    // The count is authoritative but not exhaustive: that chat's wait was armed
    // on ANOTHER pane, so this connection's background count was zero and the
    // only evidence was the chat's own words.
    const { tabId, paneId } = await agentTab();
    const runner = await connectRunner(paneId, 'sid-task-parked');
    await declare(tabId, {
      next_step: 'Investing chat still working on the brief; background wait (b3b12mw8h) armed',
    });

    runner.startTurn();
    await settle();
    runner.endTurn();
    await settle(600);
    expect(runner.sends()).toHaveLength(0);
    expect((await read(tabId)).open?.continuations).toBe(0);
  });

  it('does not continue a task the chat marked done', async () => {
    const { tabId, paneId } = await agentTab();
    const runner = await connectRunner(paneId, 'sid-task-done');
    const { task } = await declare(tabId);
    await patch(tabId, task.id, { state: 'done', evidence: 'commit abc123, suite green' });

    runner.startTurn();
    await settle();
    runner.endTurn();
    await settle(400);
    expect(runner.sends()).toHaveLength(0);
  });

  it('does not talk over a question the chat has asked', async () => {
    const { tabId, paneId } = await agentTab();
    const runner = await connectRunner(paneId, 'sid-task-blocked');
    await declare(tabId);

    runner.startTurn();
    await settle();
    runner.question('q1');
    await settle();
    runner.endTurn();
    await settle(400);
    expect(runner.sends()).toHaveLength(0);
  });

  it('does not re-send into a turn that FAILED', async () => {
    const { tabId, paneId } = await agentTab();
    const runner = await connectRunner(paneId, 'sid-task-failed');
    await declare(tabId);

    runner.startTurn();
    await settle();
    runner.endTurn(false);
    await settle(400);
    expect(runner.sends()).toHaveLength(0);
  });

  /**
   * THE AUTOPILOT'S GUESS DIES WHEN HE SPEAKS — ON THE REAL PATH.
   *
   * `settleAutopilotTasks` had unit tests from the day it was written and had
   * never once run: `noteHumanForTasks` asked `openFor` first and returned
   * early on a hit, so the one case it existed for — an OPEN autopilot task,
   * the that chat case — could not reach it. A unit test that calls the store
   * method directly passes whether or not anybody calls it, which is exactly
   * how this shipped green.
   */
  it('retires an OPEN autopilot task when a human speaks, on the real path', async () => {
    const { tabId, paneId } = await agentTab();
    const runner = await connectRunner(paneId, 'sid-task-auto-open');
    const { task } = await declare(tabId);
    // What the gate writes: an inference about him, not the chat's own plan.
    db.prepare("UPDATE tasks SET origin = 'autopilot' WHERE id = ?").run(task.id);

    await api(`/api/agent-sessions/${paneId}/send`, {
      method: 'POST',
      body: JSON.stringify({ text: 'actually, different question entirely' }),
    });
    await until('the human message to reach the runner', () => runner.sends().length === 1);

    // Retired, not merely budget-reset — so the next turn-done hands back
    // nothing and the chat answers HIM instead of the old guess.
    expect(db.prepare('SELECT state FROM tasks WHERE id = ?').get(task.id)).toEqual({
      state: 'done',
    });
    runner.endTurn();
    await settle(600);
    expect(runner.sends()).toHaveLength(1);
  });

  /**
   * AND A BLOCKED ONE IS A DEAD INFERENCE, NOT A PENDING QUESTION.
   *
   * Measured in the muxpad chat itself: the gate opened an autopilot task
   * telling the agent to restart the server, the agent judged that the
   * owner's call and blocked on his approval, and he then said "TLDR" about
   * something else. `settleAutopilotTasks` matched `open` only, so the
   * blocked row survived and `reopenLatestBlocked` revived it and reset its
   * budget — handing back an instruction to deploy as though he had approved
   * it. He had not.
   */
  it('retires a BLOCKED autopilot task rather than reading any remark as approval', async () => {
    const { tabId, paneId } = await agentTab();
    const runner = await connectRunner(paneId, 'sid-task-auto-blocked');
    const { task } = await declare(tabId);
    db.prepare("UPDATE tasks SET origin = 'autopilot' WHERE id = ?").run(task.id);
    await api(`/api/tabs/${tabId}/tasks/${task.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ state: 'blocked', evidence: 'only he can approve a deploy' }),
    });

    await api(`/api/agent-sessions/${paneId}/send`, {
      method: 'POST',
      body: JSON.stringify({ text: 'TLDR' }),
    });
    await until('the human message to reach the runner', () => runner.sends().length === 1);

    expect(db.prepare('SELECT state FROM tasks WHERE id = ?').get(task.id)).toEqual({
      state: 'done',
    });
    // …and nothing comes back on the next turn-done.
    runner.endTurn();
    await settle(600);
    expect(runner.sends()).toHaveLength(1);
  });

  it('a human message resets the budget, so engaging buys more rope', async () => {
    const { tabId, paneId } = await agentTab();
    const runner = await connectRunner(paneId, 'sid-task-reset');
    const { task } = await declare(tabId);
    // Spend the whole budget by hand, as a run of continuations would.
    for (let i = 0; i < CONTINUATION_LIMIT; i++) {
      await patch(tabId, task.id, { next_step: `step ${i}` });
      db.prepare('UPDATE tasks SET continuations = continuations + 1 WHERE id = ?').run(task.id);
    }
    runner.startTurn();
    await settle();
    runner.endTurn();
    await settle(400);
    expect(runner.sends()).toHaveLength(0); // spent

    // A person says something. That is the one event that makes further
    // autonomous work reasonable again.
    await api(`/api/agent-sessions/${paneId}/send`, {
      method: 'POST',
      body: JSON.stringify({ text: 'carry on' }),
    });
    await until('the human message to reach the runner', () => runner.sends().length === 1);
    expect((await read(tabId)).open?.continuations).toBe(0);
    runner.endTurn();
    await until('a continuation after the reset', () => runner.sends().length === 2);
    expect(runner.sends()[1]?.text).toContain('<muxpad-task');
  });

  it('a continuation is not engagement — it cannot top up its own budget', async () => {
    // If the continuation read as a human message, `resetBudget` would fire on
    // every one of them and the bound would be decorative. This is the test
    // that `isMachineMessage` knows about the new marker.
    const { tabId, paneId } = await agentTab();
    const runner = await connectRunner(paneId, 'sid-task-selffeed');
    await declare(tabId);
    runner.startTurn();
    await settle();
    runner.endTurn();
    await until('the first continuation', () => runner.sends().length === 1);
    expect((await read(tabId)).open?.continuations).toBe(1);
  });

  /**
   * ── A MACHINE-STARTED TURN THAT SAYS NOTHING DOES NOT BOLD THE CHAT ─────
   *
   * The rule existed for cron fires only (`cronSaidNothing`, ws.ts). Its reach
   * was the bug: `Build reading app for 4-year-old` went bold overnight
   * because two of its retired sub-chats reported in, and a report was
   * classified as the owner typing. The owner's principle, verbatim: "sub
   * chats should be a technical detail of main chats… the whole idea is that
   * they do not bother me."
   *
   * A task continuation is the cheapest machine message to produce here, and
   * it exercises the same gate a sub-chat report does — one predicate,
   * `isMachineMessage`, decides for both.
   */
  /** The bold, read where the server WRITES it: `panes.setUnread`. The tab's
   *  own flag is a different fact (a manual mark), and asserting on it would
   *  pass whether or not the gate works — the field is simply absent. */
  const unread = async (tabId: string) => {
    const detail = await api<{ panes: Array<{ unread?: boolean }> }>(`/api/tabs/${tabId}`);
    return detail.panes.some((p) => p.unread === true);
  };

  it('a continuation that produces nothing leaves the chat unbolded', async () => {
    const { tabId, paneId } = await agentTab();
    const runner = await connectRunner(paneId, 'sid-task-quiet');
    await declare(tabId);
    runner.startTurn();
    await settle();
    runner.endTurn();
    await until('the continuation', () => runner.sends().length === 1);
    // CLEAR THE BOLD THE SETUP TURN EARNED. That first turn ends like any
    // other and marks the chat — correctly; it is the CONTINUATION's turn
    // that must not. Without this the assertion would be measuring the wrong
    // turn, which is how the first version of this test failed.
    await api(`/api/tabs/${tabId}/seen`, { method: 'POST' });
    expect(await unread(tabId)).toBe(false);
    // The machine turn runs and ends with nothing to say.
    runner.startTurn();
    await settle();
    runner.endTurn();
    await settle(300);
    expect(await unread(tabId)).toBe(false);
  });

  it('…but a FAILURE still bolds it, whatever started the turn', async () => {
    // The same exception the cron gate makes, for the same reason: nobody is
    // watching, so an error is the news it most needs to be able to deliver.
    const { tabId, paneId } = await agentTab();
    const runner = await connectRunner(paneId, 'sid-task-failbold');
    await declare(tabId);
    runner.startTurn();
    await settle();
    runner.endTurn();
    await until('the continuation', () => runner.sends().length === 1);
    await api(`/api/tabs/${tabId}/seen`, { method: 'POST' });
    runner.startTurn();
    await settle();
    runner.endTurn(false);
    await until('the failure to bold the chat', async () => await unread(tabId), 5_000);
    expect(await unread(tabId)).toBe(true);
  });

  it('a second declared task supersedes the first, keeping one open', async () => {
    const { tabId } = await agentTab();
    const first = await declare(tabId);
    const second = await declare(tabId, { request: 'actually, do the other thing' });
    const after = await read(tabId);
    expect(after.open?.id).toBe(second.task.id);
    const all = await api<{ tasks: Array<{ id: string; state: string; evidence: string | null }> }>(
      `/api/tabs/${tabId}/tasks`,
    );
    const old = all.tasks.find((t) => t.id === first.task.id);
    expect(old?.state).toBe('done');
    expect(old?.evidence).toContain('superseded');
  });

  it('refuses `done` with no evidence, and says why', async () => {
    const { tabId } = await agentTab();
    const { task } = await declare(tabId);
    const res = await fetch(`${base()}/api/tabs/${tabId}/tasks/${task.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ state: 'done' }),
    });
    expect(res.status).toBe(400);
    expect(JSON.stringify(await res.json())).toContain('evidence');
    expect((await read(tabId)).open?.id).toBe(task.id); // still open
  });

  it('will not let one chat close another chat’s task', async () => {
    const a = await agentTab();
    const b = await agentTab();
    const { task } = await declare(a.tabId);
    const res = await fetch(`${base()}/api/tabs/${b.tabId}/tasks/${task.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ state: 'done', evidence: 'not mine to close' }),
    });
    expect(res.status).toBe(404);
    expect((await read(a.tabId)).open?.id).toBe(task.id);
  });
});
