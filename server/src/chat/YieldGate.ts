import type Database from 'better-sqlite3';
import type { EventBus } from '../events.js';
import { AgentQueueStore } from '../store/AgentQueueStore.js';
import { PaneStore } from '../store/PaneStore.js';
import { TabStore } from '../store/TabStore.js';
import { TaskStore } from './TaskStore.js';
import { recentChatEvents } from './last-message.js';
import { CONTINUATION_LIMIT } from './task-continue.js';
import {
  type YieldVerdict,
  asksTheOwner,
  hardStop,
  ownerAskedAQuestion,
  parseVerdict,
  prodAddsNothing,
  renderYieldProd,
  reportsWorkInFlight,
  yieldPair,
  yieldPrompt,
} from './yield-gate.js';

/**
 * THE ANTI-YIELD GATE, WIRED — a subscriber on the turn bus.
 *
 * This is HeadlineWriter's shape on purpose: watch `agent_turn`/`done`, read
 * the finished turn, ask a small model one question, write the answer back.
 * The first attempt hooked the socket handler instead and was backed out —
 * the frame handler is the most delicate code in the server and this needs
 * none of it.
 *
 * WHAT IT DOES, ONCE: a chat tries to hand the controls back with no task
 * recorded. The gate decides whether the owner would call that done. If not,
 * it writes the task the agent should have written and sends one prod — after
 * which every guard in task-continue.ts governs the NEXT yield, because by
 * then there is a task for them to govern. That is the point of synthesising
 * it: six chats out of 2,434 ever declared one, so the budget and the
 * anti-loop have never had anything to count.
 *
 * ── EVERYTHING HERE FAILS TOWARD HANDING OVER ───────────────────────────
 *
 * No pane, no tab, no transcript, no model, a model that errors or times out,
 * a reply that will not parse: all of them leave the yield exactly as it was
 * found. The gate may only ever make the cockpit LESS likely to stop.
 */
export class YieldGate {
  private readonly db: Database.Database;
  private readonly events: EventBus;
  private readonly send: (paneId: string, text: string) => { status: string; reason?: string };
  private readonly decide: (prompt: string) => Promise<string>;
  private readonly isOwner: (text: string) => boolean;
  private readonly log: (line: string) => void;
  private unsubscribe: (() => void) | null = null;
  private pending: Promise<unknown> = Promise.resolve();
  private readonly inFlight = new Set<string>();
  /** Per-pane turn generation bumped on every `agent_turn` event (start/done/fatal).
   *  Detects both a synchronous `drainQueue` turn-start landing before `consider`
   *  runs on the microtask and a new turn starting while `decide()` is awaiting. */
  private readonly turnEpoch = new Map<string, number>();

  constructor(opts: {
    db: Database.Database;
    events: EventBus;
    /** The ordinary send road, so a prod is indistinguishable from any other
     *  message: same durable queue, same drain, same Stop button. */
    send: (paneId: string, text: string) => { status: string; reason?: string };
    /** One tool-free completion. Injected so the decision is testable without
     *  a model and so the account pool stays the caller's concern. */
    decide: (prompt: string) => Promise<string>;
    /** "A person said this" — the send road's own predicate. */
    isOwner: (text: string) => boolean;
    log?: (line: string) => void;
  }) {
    this.db = opts.db;
    this.events = opts.events;
    this.send = opts.send;
    this.decide = opts.decide;
    this.isOwner = opts.isOwner;
    this.log = opts.log ?? ((l) => console.log(l));
  }

  start(): void {
    this.unsubscribe = this.events.subscribe((e) => {
      if (e.type !== 'agent_turn') return;
      const epoch = (this.turnEpoch.get(e.pane_id) ?? 0) + 1;
      this.turnEpoch.set(e.pane_id, epoch);
      if (e.phase !== 'done') return;
      // Stop means stop. It is not advice.
      if (e.stopped) return;
      // A TURN THAT ERRORED IS NOT A YIELD. Nothing was handed over; something
      // broke. `task-continue` has always refused these — "a crashed turn is
      // not evidence of progress, and re-sending into a broken runner is a
      // loop with a bill attached" — and the gate could not see it until the
      // bus carried it. See AgentTurnEventSchema.failed.
      if (e.failed) return;
      // A turn that backgrounded work has not yielded: that work will start
      // another turn on its own, and prodding now races it.
      if (typeof e.background === 'number' && e.background > 0) return;
      this.pending = this.pending.then(() => this.consider(e.pane_id, epoch)).catch(() => {});
    });
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  /** In-flight work settles (tests await this between assertions). */
  async idle(): Promise<void> {
    await this.pending;
  }

  private async consider(paneId: string, epoch: number): Promise<void> {
    if (!this.unsubscribe || this.turnEpoch.get(paneId) !== epoch) return;
    if (this.inFlight.has(paneId)) return;
    const pane = new PaneStore(this.db).getById(paneId);
    if (!pane) return;
    const tabId = pane.tab_id;
    const tabs = new TabStore(this.db);
    const tab = tabs.getById(tabId);
    if (!tab) return;
    const tasks = new TaskStore(this.db);
    const queue = new AgentQueueStore(this.db);
    const open = tasks.openFor(tabId);

    const stop = hardStop({
      // A declared task is task-continue.ts's business, not this gate's: it
      // has already run by the time this event lands.
      task: open,
      spawned: !!tab.spawned_by,
      queued: queue.count(paneId),
      blocked: false,
      stopped: false,
      turnFailed: false,
      // Honest zero, not a stub: the subscriber above RETURNS on a nonzero
      // background count, so a chat with live work never reaches this call.
      background: 0,
    });
    if (stop || open) return;

    const events = await recentChatEvents(this.db, paneId);
    if (!events || events.length === 0) return;
    const pair = yieldPair(events, this.isOwner);
    // Nothing the owner said, nothing the chat said: there is no yield here
    // to have an opinion about.
    if (!pair.ask && !pair.closing) return;
    // ─── NO ASK, NO INFERENCE ────────────────────────────────────────────
    //
    // The gate's entire licence is inferring HIS goal — `yieldPrompt` asks
    // "what is the owner's goal here, what would he answer". With no message of
    // his to read, there is no goal to infer and the gate would be writing
    // its own brief and then calling it his.
    //
    // The artifact that shows it, from the @Home chat: the hand-back read
    //   The request: Do not skip Monday 30 November …
    //   Your own next step was: Do not skip Monday 30 November …
    // Both halves are the autopilot's own words, presented to the chat as
    // the owner's request and as the chat's own plan. Neither was true, and
    // `request: pair.ask || verdict.message` is the line that did it.
    //
    // Failing closed here costs a false negative when his message has
    // scrolled out of the event window — the chat just hands back, which is
    // this module's default and the cheap direction.
    if (!pair.ask) {
      this.log(`[yield] ${tabId}: handed over — nothing of his to infer a goal from`);
      return;
    }
    // A CHAT THAT IS ASKING HIM SOMETHING IS ALREADY YIELDING TO HIM, and
    // deliberately. Checked here rather than left to the model, because the
    // model got it wrong on exactly this case and the cost was a chat driven
    // further into work he did not want. See asksTheOwner.
    if (asksTheOwner(pair.closing)) {
      this.log(`[yield] ${tabId}: handed over — the chat is asking him something`);
      return;
    }
    // HE ASKED A QUESTION: the answer IS the deliverable. Deterministic,
    // because the model turned "Status" into a work order — see
    // ownerAskedAQuestion for that prod and the other one like it.
    if (ownerAskedAQuestion(pair.ask)) {
      this.log(`[yield] ${tabId}: handed over — he asked a question`);
      return;
    }
    // Parked on something already running is not stuck. Three tasks spent the
    // whole budget being nagged while they were simply cooking.
    if (reportsWorkInFlight(pair.closing)) {
      this.log(`[yield] ${tabId}: handed over — work is already in flight`);
      return;
    }

    this.inFlight.add(paneId);
    try {
      const raw = await this.decide(yieldPrompt(pair));
      const verdict: YieldVerdict = parseVerdict(raw);
      if (verdict.kind !== 'prod') {
        this.log(`[yield] ${tabId}: handed over — ${verdict.why}`);
        return;
      }
      // A prod that only says the request back is not an instruction, and
      // sending it costs a turn to learn nothing.
      if (prodAddsNothing(pair.ask, verdict.message)) {
        this.log(`[yield] ${tabId}: handed over — the prod only restated the request`);
        return;
      }
      // ─── THE CHECK AT THE TOP IS NOW SECONDS OLD ──────────────────────
      //
      // `openFor` was read before `decide`, and `decide` is a model call. If
      // the chat declared its own task in that window — `muxpad task new`,
      // which is exactly what an agent does when it decides to keep going —
      // then creating here lands a SECOND open row, and `openFor` returns the
      // newest, so the chat's OWN plan is orphaned: never handed back, never
      // closed, invisible. The gate's guess would replace his agent's plan
      // instead of deferring to it, which is the inversion `origin` exists to
      // prevent. The HTTP route keeps the one-open-task invariant by
      // superseding the prior row; this would have broken it from the side.
      //
      // Re-read and hand over. `inFlight` does not help: it serialises the
      // GATE against itself, not against the agent.
      if (tasks.openFor(tabId)) {
        this.log(`[yield] ${tabId}: handed over — the chat declared its own task meanwhile`);
        return;
      }
      // Same TOCTOU window: if another turn started (e.g. the user spoke on the
      // idle fast path) or a message queued while `decide()` was parked on the
      // model, hand over instead of creating a stale autopilot task and prodding
      // over the new work.
      if (!this.unsubscribe || this.turnEpoch.get(paneId) !== epoch || queue.count(paneId) > 0) {
        this.log(`[yield] ${tabId}: handed over — new work arrived while deciding`);
        return;
      }
      // The task the agent should have written. Everything downstream — the
      // budget, the progress rule, the chat's own task UI — works from here.
      const task = tasks.create(tabId, {
        // Not `pair.ask || verdict.message`: an empty ask returned above, so
        // the request is always HIS words, never the gate's own.
        request: pair.ask,
        next_step: verdict.message,
        // Marked as the gate's INFERENCE, not the chat's plan, so the owner
        // speaking retires it — see TaskStore.settleAutopilotTasks.
        origin: 'autopilot',
      });
      // Stamp BEFORE the send, as the continuation path does: a send that is
      // relayed and then fails to record its attempt is an unbounded loop.
      tasks.noteContinuation(task.id);
      const out = this.send(
        paneId,
        renderYieldProd(verdict, { attempt: 1, limit: CONTINUATION_LIMIT }),
      );
      this.log(
        out.status === 'rejected'
          ? `[yield] ${tabId}: prod refused — ${out.reason ?? 'no reason'}`
          : `[yield] ${tabId}: prodded — ${verdict.why}`,
      );
    } catch (err) {
      // Including the model being unavailable. The yield stands.
      this.log(`[yield] ${tabId}: handed over — the gate failed (${String(err)})`);
    } finally {
      this.inFlight.delete(paneId);
    }
  }
}
