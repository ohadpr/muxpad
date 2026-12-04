import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isMachineMessage } from '@muxpad/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventBus } from '../events.js';
import { AgentQueueStore } from '../store/AgentQueueStore.js';
import { PaneStore } from '../store/PaneStore.js';
import { TabStore } from '../store/TabStore.js';
import { WorkspaceStore } from '../store/WorkspaceStore.js';
import { openDb } from '../store/db.js';
import { TaskStore } from './TaskStore.js';
import { YieldGate } from './YieldGate.js';
import * as lastMessage from './last-message.js';

/**
 * THE GATE, WIRED. Everything here is about the one direction it may fail in:
 * it exists to make the cockpit less likely to stop, and must never be able
 * to trap work inside a chat or talk over the person holding the Stop button.
 */
describe('the anti-yield gate on the turn bus', () => {
  let db: ReturnType<typeof openDb>;
  let dir: string;
  let bus: EventBus;
  let sent: { paneId: string; text: string }[];
  let decided: string;
  let prompts: string[];
  let paneId: string;
  let tabId: string;

  const make = (over: Partial<ConstructorParameters<typeof YieldGate>[0]> = {}) =>
    new YieldGate({
      db,
      events: bus,
      send: (p, text) => {
        sent.push({ paneId: p, text });
        return { status: 'sent' };
      },
      decide: async (prompt) => {
        prompts.push(prompt);
        return decided;
      },
      isOwner: (t) => !t.startsWith('[muxpad'),
      log: () => {},
      ...over,
    });

  const turnDone = async (gate: YieldGate, over: Record<string, unknown> = {}) => {
    gate.start();
    bus.emit({
      type: 'agent_turn',
      pane_id: paneId,
      phase: 'done',
      sid: 's1',
      backend: 'claude',
      ...over,
    } as never);
    await gate.idle();
    gate.stop();
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'muxpad-yield-'));
    db = openDb(':memory:');
    bus = new EventBus();
    sent = [];
    prompts = [];
    decided = '{"verdict":"prod","message":"run the suite","why":"no proof"}';
    const ws = new WorkspaceStore(db).create({ name: 'W' });
    const tab = new TabStore(db).create({ name: 'T', workspace_id: ws.id, layout: '' });
    tabId = tab.id;
    paneId = new PaneStore(db).create({ tab_id: tab.id, startup_cmd: '', face: 'chat' }).id;
    // A readable yield: the owner asked, the chat answered.
    vi.spyOn(lastMessage, 'recentChatEvents').mockResolvedValue([
      { kind: 'user', text: 'make it shorter' },
      { kind: 'assistant', text: 'done' },
    ] as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  /**
   * THE @Home ARTIFACT. The gate prodded a chat whose only readable history
   * was machine-authored, so `pair.ask` was empty and
   * `request: pair.ask || verdict.message` filled it with the gate's OWN
   * message. The hand-back then told the chat:
   *
   *   The request: Do not skip Monday 30 November …
   *   Your own next step was: Do not skip Monday 30 November …
   *
   * Both halves the autopilot's words, presented as the owner's request and
   * as the chat's own plan. The gate's licence is inferring HIS goal; with
   * nothing of his to read there is no goal, so it hands back instead.
   */
  it('will not prod when nothing of the owner is readable', async () => {
    vi.spyOn(lastMessage, 'recentChatEvents').mockResolvedValue([
      // Everything here is machine-authored — a prod and a task hand-back —
      // which `isOwner` rejects, so there is no ask.
      { kind: 'user', text: '[muxpad autopilot] keep the 7:00 routine active' },
      { kind: 'assistant', text: 'nothing changed, it runs Monday' },
    ] as never);
    await turnDone(make());
    expect(sent).toHaveLength(0);
    expect(new TaskStore(db).openFor(tabId)).toBeNull();
  });

  it('never records its own message as the owner request', async () => {
    // The positive half: when there IS an ask, the task carries his words and
    // the gate's message stays in next_step where it belongs.
    await turnDone(make());
    const task = new TaskStore(db).openFor(tabId);
    expect(task?.request).toBe('make it shorter');
    expect(task?.request).not.toBe('run the suite');
    expect(task?.next_step).toBe('run the suite');
  });

  /**
   * A TURN THAT ERRORED IS NOT A YIELD.
   *
   * `task-continue` has refused to continue a failed turn since it was
   * written, and says why: "a crashed turn is not evidence of progress, and
   * re-sending into a broken runner is a loop with a bill attached". The gate
   * has no such guard, and cannot have one — the `agent_turn` schema carries
   * `stopped` and `background` but NOTHING about failure, so a turn that ended
   * `ok: false` reaches the bus indistinguishable from a clean hand-over.
   *
   * The sharpest case is a runner REPLACED mid-turn (ws.ts, the 4001 displace
   * path). That code knows the turn died — it broadcasts `turn-done ok:false,
   * error: 'agent replaced by a newer runner'` — and then emits a bare `done`
   * on the bus. So the gate pays for a model call and prods a chat whose
   * runner has just been torn down, into a socket that is gone.
   */
  it('does not prod a turn that ended in failure', async () => {
    await turnDone(make(), { failed: true });
    expect(sent).toHaveLength(0);
    expect(new TaskStore(db).openFor(tabId)).toBeNull();
  });

  /**
   * TOCTOU: THE CHAT MAY DECLARE ITS OWN TASK WHILE THE GATE IS THINKING.
   *
   * `consider` reads `openFor` at the top, hands over if anything is open —
   * "a declared task is task-continue.ts's business" — and then AWAITS a model
   * call that takes seconds. The check is stale by the time it creates. If the
   * agent ran `muxpad task new` in that window, the gate's `create` lands a
   * SECOND open row.
   *
   * What that costs is the opposite of what `origin` was added for. `openFor`
   * returns the newest, which is the autopilot's, so the chat's OWN plan is
   * orphaned: never handed back, never closed, invisible. The gate's guess
   * does not merely coexist with his agent's plan, it replaces it — and the
   * one-open-task invariant, which the HTTP route upholds by superseding the
   * prior row, is quietly broken from the side.
   */
  it('does not create a second open task if one appeared while it was thinking', async () => {
    const tasks = new TaskStore(db);
    const gate = make({
      decide: async (prompt) => {
        prompts.push(prompt);
        // The agent declares its own task mid-decision, exactly as the CLI
        // would, while the gate is parked on the model.
        tasks.create(tabId, { request: 'the plan the chat chose for itself' });
        return decided;
      },
    });
    await turnDone(gate);

    const open = db
      .prepare("SELECT id, origin, request FROM tasks WHERE tab_id = ? AND state = 'open'")
      .all(tabId) as { origin: string; request: string }[];
    expect(open).toHaveLength(1);
    expect(open[0]?.origin).toBe('agent');
    expect(open[0]?.request).toBe('the plan the chat chose for itself');
    // …and no prod went out, because the chat is no longer yielding.
    expect(sent).toHaveLength(0);
  });

  /**
   * THE PROD MUST NOT RETIRE THE TASK IT JUST CREATED.
   *
   * Everything above stubs `send`, which is why this shipped: on the real
   * road `send` is `submitSend`, which calls `noteHumanForTasks`, which calls
   * `settleAutopilotTasks` when the text is a HUMAN message — and
   * `isHumanMessage` is `!isMachineMessage`, which did not know the
   * bracket-marked prod. So the gate wrote an autopilot task and the very
   * next statement retired it, and neither the budget nor the anti-loop ever
   * governed an autopilot task.
   *
   * So this `send` does what the send road does, in the same order, instead
   * of swallowing the message.
   */
  it('does not retire its own task when the prod travels the real send road', async () => {
    const tasks = new TaskStore(db);
    const gate = make({
      send: (p, text) => {
        sent.push({ paneId: p, text });
        // ws.ts's noteHumanForTasks, reduced to the branch that matters.
        if (!isMachineMessage(text)) {
          tasks.settleAutopilotTasks(tabId);
          tasks.resetBudget(tabId);
        }
        return { status: 'sent' };
      },
    });
    await turnDone(gate);

    expect(sent).toHaveLength(1);
    const open = tasks.openFor(tabId);
    expect(open?.origin).toBe('autopilot');
    // …and the attempt it spent is still spent, so the budget actually bounds
    // the next yield rather than starting over.
    expect(open?.continuations).toBe(1);
  });

  it('prods a chat that yielded with nothing recorded, and writes the task', async () => {
    await turnDone(make());
    expect(sent).toHaveLength(1);
    expect(sent[0]?.text).toContain('run the suite');
    expect(sent[0]?.text).toContain('autopilot');
    // The task the agent should have written — which is what makes the budget
    // and the anti-loop govern the NEXT yield.
    const task = new TaskStore(db).openFor(tabId);
    expect(task?.request).toBe('make it shorter');
    expect(task?.continuations).toBe(1);
  });

  it('asks the model about the owner’s goal, with both sides of the yield', async () => {
    await turnDone(make());
    expect(prompts[0]).toContain('make it shorter');
    expect(prompts[0]).toContain('done');
    expect(prompts[0]).toMatch(/GOAL/);
  });

  it('leaves a chat that is ASKING HIM something — the Investing failure', async () => {
    // The agent ended "Stopping here — the question is yours and I've asked
    // it twice", and the gate prodded it anyway: it answered the GATE, the
    // task handed it back, and by the time he arrived the chat had driven
    // itself into work he did not want. `blocked` does not catch this — that
    // is the ask_user TOOL, and almost every real question is prose.
    vi.spyOn(lastMessage, 'recentChatEvents').mockResolvedValue([
      { kind: 'user', text: 'sort out the reserve' },
      { kind: 'assistant', text: "Stopping here — the question is yours and I've asked it twice." },
    ] as never);
    await turnDone(make());
    expect(sent).toEqual([]);
    // And it costs nothing: no model call for a yield that was never in doubt.
    expect(prompts).toEqual([]);
  });

  it.each([
    ['a question he asked', 'Status', 'the worker box is stopped; the budget card is unchanged.'],
    [
      'work that is already running',
      'build it',
      'Long build in progress (pid 21902), waiting for it.',
    ],
  ])('hands over without paying for a model call: %s', async (_n, ask, closing) => {
    // Both of these were real prods on the gate's first day: "Status" became
    // "Confirm the worker box is stopped, then dry-run the budget script", and three long
    // jobs were nagged six times each while they were simply cooking.
    vi.spyOn(lastMessage, 'recentChatEvents').mockResolvedValue([
      { kind: 'user', text: ask },
      { kind: 'assistant', text: closing },
    ] as never);
    await turnDone(make());
    expect(sent).toEqual([]);
    expect(prompts).toEqual([]);
  });

  it('refuses to send a prod that only says the request back', async () => {
    const ask =
      'Check whether the games site agent has deployed the change that makes the studio tile open';
    decided = JSON.stringify({ verdict: 'prod', message: ask, why: 'not confirmed' });
    vi.spyOn(lastMessage, 'recentChatEvents').mockResolvedValue([
      { kind: 'user', text: ask },
      { kind: 'assistant', text: 'I had a look around.' },
    ] as never);
    await turnDone(make());
    // The model was asked — this one is only knowable after the verdict — but
    // nothing was sent, and no task was opened for a non-instruction.
    expect(prompts).toHaveLength(1);
    expect(sent).toEqual([]);
    expect(new TaskStore(db).openFor(tabId)).toBe(null);
  });

  it('NEVER talks over Stop', async () => {
    await turnDone(make(), { stopped: true });
    expect(sent).toEqual([]);
    expect(prompts).toEqual([]);
  });

  it('leaves a turn with background work alone — it has not yielded', async () => {
    // Backgrounded work starts another turn on its own; prodding races it.
    await turnDone(make(), { background: 1 });
    expect(sent).toEqual([]);
  });

  it('hands over when the model says so', async () => {
    decided = '{"verdict":"deliver","why":"he asked a question"}';
    await turnDone(make());
    expect(sent).toEqual([]);
    expect(new TaskStore(db).openFor(tabId)).toBe(null);
  });

  it.each([
    ['the model throws', () => Promise.reject(new Error('quota'))],
    ['the model returns prose', () => Promise.resolve('I think continue?')],
    ['the model returns nothing', () => Promise.resolve('')],
  ])('hands over when %s', async (_n, decide) => {
    await turnDone(make({ decide: decide as () => Promise<string> }));
    expect(sent).toEqual([]);
    // And leaves no half-written task behind.
    expect(new TaskStore(db).openFor(tabId)).toBe(null);
  });

  it('leaves a chat that DID record a task to the existing machinery', async () => {
    // task-continue.ts has already run by the time this event lands; two
    // systems prodding one chat is a loop with a bill attached.
    new TaskStore(db).create(tabId, { request: 'declared' });
    await turnDone(make());
    expect(sent).toEqual([]);
    expect(prompts).toEqual([]);
  });

  it('leaves sub-chats alone — their reader is the parent', async () => {
    const tabs = new TabStore(db);
    const ws = new WorkspaceStore(db).list()[0];
    const child = tabs.create({
      name: 'worker',
      workspace_id: ws?.id as string,
      layout: '',
      spawned_by: tabId,
    });
    const childPane = new PaneStore(db).create({
      tab_id: child.id,
      startup_cmd: '',
      face: 'chat',
    }).id;
    paneId = childPane;
    await turnDone(make());
    expect(sent).toEqual([]);
  });

  it('says nothing about a chat with no readable transcript', async () => {
    vi.spyOn(lastMessage, 'recentChatEvents').mockResolvedValue(null);
    await turnDone(make());
    expect(sent).toEqual([]);
    expect(prompts).toEqual([]);
  });

  it('does not call the model or prod when messages are already queued', async () => {
    new AgentQueueStore(db).enqueue(paneId, 'already waiting in line');
    await turnDone(make());
    expect(prompts).toEqual([]);
    expect(sent).toEqual([]);
    expect(new TaskStore(db).openFor(tabId)).toBeNull();
  });

  it('does not create an autopilot task or prod if a message queues while decide() is awaiting', async () => {
    const queue = new AgentQueueStore(db);
    const gate = make({
      decide: async (prompt) => {
        prompts.push(prompt);
        queue.enqueue(paneId, 'user typed while gate was thinking');
        return decided;
      },
    });
    await turnDone(gate);
    expect(prompts).toHaveLength(1);
    expect(sent).toEqual([]);
    expect(new TaskStore(db).openFor(tabId)).toBeNull();
  });

  it('does not prod if a new turn started while decide() was awaiting', async () => {
    const gate = make({
      decide: async (prompt) => {
        prompts.push(prompt);
        // Simulate a fast-path user send starting a new turn while decide() is parked.
        bus.emit({
          type: 'agent_turn',
          pane_id: paneId,
          phase: 'start',
          sid: 's1',
          backend: 'claude',
        });
        return decided;
      },
    });
    await turnDone(gate);
    expect(prompts).toHaveLength(1);
    expect(sent).toEqual([]);
    expect(new TaskStore(db).openFor(tabId)).toBeNull();
  });

  it('does not call the model when drainQueue starts the next turn synchronously after done', async () => {
    const gate = make();
    gate.start();
    bus.emit({
      type: 'agent_turn',
      pane_id: paneId,
      phase: 'done',
      sid: 's1',
      backend: 'claude',
    });
    // ws.ts calls drainQueue() synchronously right after emitTurn('done'), which
    // pops the single queued item and emits phase: 'start' before microtasks run.
    bus.emit({
      type: 'agent_turn',
      pane_id: paneId,
      phase: 'start',
      sid: 's1',
      backend: 'claude',
    });
    await gate.idle();
    gate.stop();
    expect(prompts).toEqual([]);
    expect(sent).toEqual([]);
    expect(new TaskStore(db).openFor(tabId)).toBeNull();
  });
});
