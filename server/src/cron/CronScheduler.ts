import {
  type Cron,
  type CronMarker,
  type CronRun,
  DEFAULT_AGENT_MODE,
  coerceAgentMode,
  messageIsFromCron,
  parseCronMarker,
  renderCronMarker,
} from '@muxpad/shared';
import type Database from 'better-sqlite3';
import { isBackendId } from '../agent-runner/protocol.js';
import { bootstrapTab, deleteTabCascade } from '../agent-tab.js';
import { wrapCarryover } from '../chat/summarize.js';
import type { EventBus } from '../events.js';
import type { PaneOps } from '../node-link/PaneRouter.js';
import { type PtydCache, decorateTab } from '../ptyd-cache.js';
import type { PtydClient } from '../ptyd-client/PtydClient.js';
import { AgentQueueStore } from '../store/AgentQueueStore.js';
import { PaneStore } from '../store/PaneStore.js';
import { TabStore } from '../store/TabStore.js';
import type { TabActivity } from '../tab-activity.js';
import { UserStore } from '../team/UserStore.js';
import { currentPrincipal, runAs } from '../team/actor.js';
import { recordAudit } from '../team/audit.js';
// The tick. ONE `setInterval` over PERSISTED state — never N in-memory timers.
//
// That choice is the whole feature: `crons.next_due_at` lives in SQLite, so a
// server restart (which the dev loop does constantly) neither loses a schedule
// nor drifts it, and a laptop that was asleep can be told what it missed. In-
// memory timers can do neither, which is exactly why the harnesses' own crons
// can't either (docs/plans/2026-08-14-muxpad-cron.md §1).
//
// Everything below is policy on top of ONE injection primitive: `submitSend`.
// There is deliberately no second path into a session — the queue's durability,
// its one-message-per-turn drain, its restart-safety and its 200-message bound
// are all inherited for free, and its return value is the ONLY honest answer to
// "did that land?". Ignoring that return value would rebuild silent failure one
// layer up, which is the entire thing this replaces (§6 risk 1).
import { capBreach } from '../team/costs.js';
import {
  cronMayDrivePane,
  cronOwner,
  cronSuspended,
  cronTargetRefusal,
  tabIsPrivate,
  watchMayRun,
} from '../team/cron-access.js';
import type { Principal } from '../team/identity.js';
import { CronStore } from './CronStore.js';
import { capturedResultAsync } from './say-capture.js';
import { firesDue } from './schedule.js';
import { fireDiedUnstarted } from './stale-fire.js';
import { type WatchReading, runWatch, withWatchReading } from './watch.js';

/** Tick cadence. 30s granularity is ample for agent work and cheap: one
 *  indexed query per pass, nothing else, whether there are 0 crons or 200. */
export const CRON_TICK_MS = 30_000;

/**
 * Skip ticking for this long after boot — the same guard `attachAttentionPush`
 * uses to stop a restart replay re-blasting pushes. Without it, an HMR restart
 * during the dev loop fires every due cron before the runners have re-
 * registered, and every one of those lands as a `rejected` + a fail_streak
 * increment. The grace costs at most one delayed fire; its absence costs
 * spurious auto-disables.
 */
export const CRON_STARTUP_GRACE_MS = 15_000;

/**
 * A slot older than this is a MISSED fire (catch-up territory) rather than
 * simply "this tick's fire arriving a beat late". Three ticks of slack, so a
 * slow pass or a busy event loop can never make a punctual fire look like a
 * recovered outage — and so the `[N missed]` marker means something.
 */
export const CRON_MISSED_GRACE_MS = 3 * CRON_TICK_MS;

/** Auto-disable after this many consecutive failures, with a push. */
export const CRON_FAIL_LIMIT = 3;

/** Context fill above which `on_context` policies engage. */
export const CRON_CONTEXT_HIGH_PCT = 80;

/**
 * Ceiling on ENABLED crons. We deliberately do NOT copy the harnesses' 7-day
 * auto-expiry — a schedule that silently stops is the exact failure this
 * feature exists to remove — so the runaway bound has to be something other
 * than time. A count ceiling is: it can never lose you a job you are still
 * using, and a hundred live schedules already means someone lost track.
 */
export const MAX_ENABLED_CRONS = 100;

export interface CronSchedulerDeps {
  db: Database.Database;
  ptyd: PaneOps;
  cache: PtydCache;
  events: EventBus;
  tabActivity?: TabActivity | undefined;
  /** The ONE injection primitive (ws.ts). Its return value is recorded verbatim. */
  submitSend: (paneId: string, text: string) => { status: string; reason?: string | undefined };
  /** Live turn state for a pane: true/false from the runner registry, null when
   *  no runner is connected. NOT the pty `busy` heuristic. */
  turnActive?: ((paneId: string) => boolean | null) | undefined;
  /** Context-window fill (0-100) for a pane, or null when unknown — no runner
   *  yet, or a backend with no window (codex/cursor). Unknown means `fire`. */
  contextPct?: ((paneId: string) => number | null) | undefined;
  /** Epoch ms of the last HUMAN send into a pane (ws.ts's conn.lastSendAt), or
   *  null. Drives `quiet_mins`. */
  lastHumanSendAt?: ((paneId: string) => number | null) | undefined;
  /** Relay a slash command (`compact`) to a pane's runner. */
  slash?: ((paneId: string, cmd: 'compact') => boolean) | undefined;
  /** Is the pane's agent blocked on a question right now? */
  blocked?: ((paneId: string) => boolean) | undefined;
  /** Push a message to the user's devices (fail-streak auto-disable). */
  notify?: ((title: string, body: string) => void) | undefined;
  /**
   * A handoff briefing for a pane whose session is about to be ROTATED into a
   * fresh tab (`on_context=rotate`) — "here is what the conversation you're
   * taking over had established". null means one couldn't be produced, and
   * the scheduler then refuses to rotate rather than firing blind.
   *
   * Injected as a dependency so the SOURCE is swappable: today it's an ad-hoc
   * transcript summary (chat/summarize.ts); when muxpad grows a per-chat
   * dossier this becomes a dossier read and nothing here changes.
   */
  carryover?: ((paneId: string) => Promise<string | null>) | undefined;
  /** Injectable clock — every test drives time, never sleeps. */
  now?: (() => number) | undefined;
}

export interface CronFireResult {
  outcome: string;
  detail?: string | undefined;
  targetPane?: string | undefined;
  targetTab?: string | undefined;
  /** True when the cron should NOT be re-anchored — it will be retried on the
   *  next tick (quiet-hours deferral only). */
  defer?: boolean;
}

/** Did this fire actually reach a chat? `sent` and `queued` are both delivery
 *  (a queued message drains on the runner's hello); everything else — a
 *  deferral, a skip, an error — means nobody has seen it yet. */
function delivered(r: CronFireResult): boolean {
  return !r.defer && (r.outcome === 'sent' || r.outcome === 'queued');
}

export class CronScheduler {
  readonly store: CronStore;
  private readonly panes: PaneStore;
  private readonly tabs: TabStore;
  private readonly queue: AgentQueueStore;
  private readonly now: () => number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly bootAt: number;
  private ticking = false;
  /**
   * Panes with an in-flight turn this scheduler started, keyed by pane id →
   * cron id — whether submitSend ran it at once or the queue drained it later
   * (see `onTurnStarted`). Two jobs: the `overlap=skip` check (a turn we started is still
   * outstanding) and `close_when_done` (this turn is the one whose end closes
   * the tab). Rebuilt from nothing after a restart, deliberately: the DURABLE
   * half of overlap detection is the queue scan, and the worst case here is
   * one extra fire after a restart, never a missed one.
   */
  private readonly inflight = new Map<string, string>();
  /** Panes whose finishing turn should close their (cron-created) tab. */
  /** pane → the cron_runs row its current turn belongs to, so the row can be
   *  corrected from `queued` when that turn ends. In memory like
   *  `closeOnDone`: a restart loses the correction, which leaves a row
   *  reading `queued` — the behaviour before this existed, never worse. */
  private readonly runOfPane = new Map<string, string>();
  private readonly closeOnDone = new Map<string, { cronId: string; tabId: string }>();
  private unsubscribe: (() => void) | null = null;

  constructor(private readonly deps: CronSchedulerDeps) {
    this.store = new CronStore(deps.db);
    this.panes = new PaneStore(deps.db);
    this.tabs = new TabStore(deps.db);
    this.queue = new AgentQueueStore(deps.db);
    this.now = deps.now ?? Date.now;
    this.bootAt = this.now();
  }

  /** Start the tick and subscribe to turn lifecycle. Mirrors pane-reaper's
   *  unref'd interval so the tick can never hold shutdown open. */
  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), CRON_TICK_MS);
    this.timer.unref?.();
    this.unsubscribe = this.deps.events.subscribe((e) => {
      if (e.type === 'agent_turn' && (e.phase === 'done' || e.phase === 'fatal')) {
        void this.onTurnEnded(e.pane_id, e.phase);
      }
      if (e.type === 'agent_turn' && e.phase === 'start') this.onTurnStarted(e.pane_id, e.queue_id);
      // A pane going away takes its in-flight bookkeeping with it; the cron
      // row itself is handled on the next tick (disable + push), because
      // "your job's target is gone" deserves a notification, not a silent drop.
      if (e.type === 'pane.removed') {
        this.inflight.delete(e.pane_id);
        this.runOfPane.delete(e.pane_id);
        this.closeOnDone.delete(e.pane_id);
      }
    });
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  /**
   * One scheduling pass. Single-flight: a slow new-tab fire (which awaits ptyd)
   * must not let the next interval start a second pass over the same due rows —
   * that is a duplicate-fire race, not a performance question.
   */
  async tick(): Promise<void> {
    if (this.ticking) return;
    const now = this.now();
    if (now - this.bootAt < CRON_STARTUP_GRACE_MS) return;
    this.ticking = true;
    try {
      // A fire whose worker never started leaves a row nothing ever corrects —
      // see stale-fire.ts for the schedule that did this eight mornings
      // running while reporting zero failures. Swept before firing, so a
      // schedule that is broken this way reaches its fail limit instead of
      // looking healthy forever.
      this.sweepUnstartedFires(now);
      for (const cron of this.store.listDue(now)) {
        // Re-read: a long await earlier in this pass may have disabled or
        // deleted this row (auto-disable, a concurrent DELETE).
        const fresh = this.store.getById(cron.id);
        if (!fresh || !fresh.enabled || fresh.next_due_at > now) continue;
        await this.runDue(fresh, now);
      }
    } catch (err) {
      // A throw here would kill the interval callback's promise silently and,
      // worse, leave `ticking` set — a scheduler that never ticks again.
      console.error('[cron] tick failed', err);
    } finally {
      this.ticking = false;
    }
  }

  /**
   * Mark fires whose worker never came up, so a broken schedule can fail.
   *
   * Only the newest in-flight run of each enabled cron: older ones are
   * history, and rewriting the whole table on a 30-second tick to correct
   * something nobody is reading is work for nothing.
   */
  private sweepUnstartedFires(now: number): void {
    for (const cron of this.store.list()) {
      if (!cron.enabled) continue;
      const run = this.store.runs(cron.id, 1)[0];
      if (!run) continue;
      const paneId = run.target_pane ?? null;
      const verdict = fireDiedUnstarted({
        outcome: run.outcome,
        firedAt: run.fired_at,
        now,
        paneId,
        paneExists: paneId ? this.panes.getById(paneId) !== null : false,
        paneDead: paneId ? this.deps.cache.isDead(paneId) : false,
      });
      if (!verdict.dead) continue;
      this.store.finishRun(run.id, 'failed', verdict.why);
      // Through recordOutcome, so the streak moves and CRON_FAIL_LIMIT can
      // retire it. A schedule that cannot start a worker is exactly what that
      // limit is for, and it was the one failure it could not see.
      const streak = this.store.recordOutcome(cron.id, {
        at: now,
        status: `error:${verdict.why}`,
        ok: false,
      });
      console.error(`[cron] ${cron.name}: fire never started — ${verdict.why}`);
      if (streak >= CRON_FAIL_LIMIT) {
        this.store.setEnabled(cron.id, false);
        this.deps.notify?.(
          `cron ${cron.name} disabled`,
          `${streak} fires never started — ${verdict.why}`,
        );
      }
    }
  }

  /** Fire NOW, ignoring the schedule (`muxpad cron run`). Testing a cron before
   *  trusting it is the affordance harness crons structurally cannot offer. */
  async runNow(cronId: string): Promise<CronFireResult | null> {
    const cron = this.store.getById(cronId);
    if (!cron) return null;
    const at = this.now();
    if (cronSuspended(cron, this.deps.db)) {
      const result: CronFireResult = {
        outcome: 'error',
        detail: 'suspended — unowned, or its owner is disabled',
      };
      this.record(cron, at, at, result, { manual: true });
      return result;
    }
    const result = await this.fire(cron, at, 0, at);
    this.record(cron, at, at, result, { manual: true });
    return result;
  }

  // ── Due handling ─────────────────────────────────────────────────────────

  private async runDue(cron: Cron, now: number): Promise<void> {
    // Review R3 (F10): a suspended schedule (unowned in team mode, or its
    // owner disabled) does NO work — no watch subprocess, no fire, no cap
    // bookkeeping. It only moves on to its next slot.
    if (cronSuspended(cron, this.deps.db)) {
      this.store.recordOutcome(cron.id, { at: now, status: 'suspended', ok: false });
      this.store.setNextDue(cron.id, this.store.nextFireAfter(cron.id, now));
      return;
    }
    // Enumerate NOMINAL slots. `next_due_at` carries this cron's deterministic
    // jitter, so the nominal anchor is exactly next_due_at - jitter_ms, and a
    // nominal slot S is due once now >= S + jitter — i.e. S <= now - jitter.
    // Doing the arithmetic here (rather than jittering inside the expression
    // walker) keeps cron-parser answering the one question it is good at.
    const jitter = cron.jitter_ms;
    const { fires: nominal, capped } = firesDue(
      cron.schedule,
      cron.tz,
      cron.next_due_at - jitter,
      now - jitter,
    );
    const fires = nominal.map((t) => t + jitter);
    if (fires.length === 0) {
      // The anchor is due but the expression yields nothing at/before now —
      // only reachable if the schedule was edited under a stale anchor. Re-arm.
      this.store.setNextDue(cron.id, this.store.nextFireAfter(cron.id, now));
      return;
    }
    // Everything older than the grace is a MISSED fire; the newest slot is
    // "this tick's fire" and is never treated as recovery.
    const missed = fires.filter((t) => t < now - CRON_MISSED_GRACE_MS);
    const current = fires[fires.length - 1] as number;

    // ── A WATCH FIRES ONLY WHEN SOMETHING CHANGED ──────────────────────────
    //
    // The due slot is now a CHECK, not a fire. Running the command here costs
    // a subprocess; the alternative costs a model turn — measured on this
    // machine at one full turn every three minutes to discover that nothing
    // had happened, with the silence depending on the agent choosing to stay
    // quiet. A change detector is not a judgement call.
    //
    // A FAILING COMMAND FIRES. `curl` that cannot reach a host, a script with
    // a typo: its output changes, and the agent is the right thing to show it
    // to. Swallowing it would be a watcher that goes silent exactly when the
    // thing it watches breaks.
    //
    // AND THE READING IS NOT BANKED UNTIL SOMEBODY HAS SEEN IT. Marking the
    // change as observed here, before the fire, loses it outright when the
    // fire does not go out: quiet hours defer, `max_open` skips, a dead pane
    // errors — and the next tick then compares against the NEW hash, finds no
    // change, and stays silent about something that did happen. The hash moves
    // only once a fire has actually been delivered (below).
    let seen = false;
    let watched: WatchReading | null = null;
    if (cron.watch_cmd && !watchMayRun(this.deps.db, cron)) {
      // Review R3: the command would run as the server; only an admin's may.
      this.store.recordOutcome(cron.id, {
        at: now,
        status: 'watch:refused (team mode: only an admin’s schedule may run a watch command)',
        ok: false,
      });
      this.store.setNextDue(cron.id, this.store.nextFireAfter(cron.id, now));
      return;
    }
    if (cron.watch_cmd) {
      watched = await this.readWatch(cron);
      // The owner or the row may have changed while the command ran.
      const live = this.store.getById(cron.id);
      if (!live || cronSuspended(live, this.deps.db) || !watchMayRun(this.deps.db, live)) return;
      if (watched.hash === cron.watch_hash) {
        this.store.setWatchHash(cron.id, watched.hash);
        // Not a run. One row per check would bury the fires that matter in a
        // history of nothing happening — the same argument as the quiet-hours
        // deferral above, which also records only a status.
        this.store.recordOutcome(cron.id, { at: now, status: 'watch:unchanged', ok: true });
        this.store.setNextDue(cron.id, this.store.nextFireAfter(cron.id, now - jitter));
        return;
      }
    }

    if (cron.catchup === 'all') {
      // Each tick genuinely matters — enqueue them all. They serialize through
      // the pane's queue (one per turn), so this is a batch, not a stampede.
      let last: CronFireResult | null = null;
      for (const due of fires) {
        const r = await this.fire(cron, due, 0, now, watched);
        this.record(cron, due, now, r, { capped });
        if (delivered(r)) seen = true;
        last = r;
        if (r.defer) break;
      }
      if (last?.defer) return; // quiet hours — keep the anchor, retry next tick
    } else if (cron.catchup === 'skip' && missed.length > 0 && missed.length === fires.length) {
      // Everything due is stale and the policy says drop it. Record ONE row so
      // the history shows the outage rather than a suspicious silence.
      this.store.addRun({
        cron_id: cron.id,
        due_at: current,
        fired_at: now,
        outcome: 'missed',
        detail: `${missed.length} fire(s) dropped (catchup=skip)`,
      });
      this.store.recordOutcome(cron.id, { at: now, status: 'missed', ok: true });
    } else {
      // 'once' (and 'skip' with a live current slot): ONE fire, carrying a
      // marker for whatever was collapsed into it.
      const collapsed = cron.catchup === 'once' ? missed.length : 0;
      const r = await this.fire(cron, current, collapsed, now, watched);
      this.record(cron, current, now, r, { capped });
      if (delivered(r)) seen = true;
      if (r.defer) return; // quiet hours — leave the anchor alone
    }
    // Banked only now: somebody has the reading. A fire that was deferred,
    // skipped or errored leaves the old hash in place, so the next tick sees
    // the change again and tries once more.
    if (watched && seen) this.store.setWatchHash(cron.id, watched.hash);
    // ── A ONE-OFF IS DONE ────────────────────────────────────────────────────
    // It fired; there is no next slot. Rolling it forward is what left two live
    // reminders armed for September 2027 — a dated expression recurs ANNUALLY
    // in cron, which is never what the person writing one meant.
    //
    // Checked after the fire rather than before, so a deferred fire (quiet
    // hours returns above) keeps its anchor and still gets its turn.
    if (cron.once) {
      this.store.retireOnce(cron.id, now);
      return;
    }
    // Re-anchor from the nominal clock (now - jitter), so a jittered fire can't
    // make the NEXT slot slip by another jitter each time — the offset is a
    // constant shift of the schedule, never a compounding drift.
    this.store.setNextDue(cron.id, this.store.nextFireAfter(cron.id, now - jitter));
  }

  /** Persist the verdict: a run row, the cron's last_status, the fail streak,
   *  and — at the limit — the auto-disable + push that stops it failing you
   *  silently. */
  private record(
    cron: Cron,
    dueAt: number,
    firedAt: number,
    result: CronFireResult,
    opts: { capped?: boolean; manual?: boolean } = {},
  ): CronRun | null {
    if (result.defer) {
      // A deferral is not a run. Recording one per 30s tick while the user
      // chats would be the single fastest way to fill cron_runs with noise.
      this.store.recordOutcome(cron.id, { at: firedAt, status: 'deferred:quiet', ok: true });
      return null;
    }
    const failed = result.outcome === 'rejected' || result.outcome.startsWith('error');
    const detail = [result.detail, opts.capped ? 'catch-up list was capped' : null]
      .filter(Boolean)
      .join('; ');
    const run = this.store.addRun({
      cron_id: cron.id,
      due_at: dueAt,
      fired_at: firedAt,
      target_pane: result.targetPane ?? null,
      target_tab: result.targetTab ?? null,
      outcome: result.outcome,
      detail: detail || null,
    });
    // ── SO THE ROW CAN STOP SAYING `queued` ───────────────────────────────
    // What is known at fire time is what the submit answered, and for a
    // `--new-tab` fire that is always `queued`: the worker's pane is still
    // booting, the message waits for its runner's hello, and nothing ever
    // came back to correct the row. Every such run read `queued` forever —
    // which is why `--new-tab` was written down on this machine as broken
    // and watchers were steered onto `--pane`, re-sending a whole
    // conversation every fire. The runs were fine; the row was lying.
    if (!failed && result.targetPane) this.runOfPane.set(result.targetPane, run.id);
    // `last_status` records submitSend's answer VERBATIM where there was one —
    // 'sent' | 'queued' | 'rejected' — prefixed with error: when it failed, so
    // `cron list` shows the real reason instead of a summary of it.
    const status = failed
      ? `error:${result.detail ? result.detail.slice(0, 120) : result.outcome}`
      : result.outcome;
    // A MANUAL `cron run` must not push the schedule toward auto-disable: the
    // user is standing right there watching it fail, and one bad hand-test
    // should not silently retire a working nightly job.
    if (opts.manual) {
      this.store.recordOutcome(cron.id, { at: firedAt, status, ok: !failed });
      return run;
    }
    const streak = this.store.recordOutcome(cron.id, { at: firedAt, status, ok: !failed });
    if (failed && streak >= CRON_FAIL_LIMIT) {
      this.store.setEnabled(cron.id, false);
      // The ⏱ on the nav row is derived from ENABLED crons, so a disable has
      // to re-emit the tab or the glyph lingers until the next 5s poll.
      emitCronTabUpdate(this.deps, cron.target_pane);
      this.deps.notify?.(
        `cron ${cron.name} disabled`,
        `${streak} consecutive failures — last: ${status}. Fix it, then \`muxpad cron resume ${cron.name}\`.`,
      );
      console.error(`[cron] ${cron.name} (${cron.id}) auto-disabled after ${streak} failures`);
    }
    return run;
  }

  // ── Firing ───────────────────────────────────────────────────────────────

  /**
   * One check of this cron's watch command.
   *
   * Runs in the cron's own cwd, so a watch on a repo sees that repo. Bounded
   * by WATCH_TIMEOUT_MS, and a timeout is itself a reading — see watch.ts for
   * why a failure must fire rather than go quiet.
   */
  private readWatch(cron: Cron): Promise<WatchReading> {
    return runWatch(cron.watch_cmd as string, { cwd: cron.cwd ?? null });
  }

  private async fire(
    cron: Cron,
    dueAt: number,
    missed: number,
    now: number,
    watched: WatchReading | null = null,
  ): Promise<CronFireResult> {
    const marker: CronMarker = {
      id: cron.id,
      name: cron.name,
      at: dueAt,
      missed,
      ...(cron.card ? { card: cron.card } : {}),
    };
    const text = renderCronMarker(marker, withWatchReading(cron.prompt, watched));
    // team-muxpad: a fire acts AS the cron's owner, so the tab it opens is
    // theirs (and audited as theirs). An unowned cron fires as the install.
    // team-muxpad M7: a cron whose owner (or target chat) is over a cost cap
    // is switched off instead of fired — it would only be refused, three
    // times, before the failure streak said the same thing less clearly.
    const targetTab = cron.target_pane
      ? (this.panes.getById(cron.target_pane)?.tab_id ?? null)
      : null;
    const owner = cron.owner_id ? new UserStore(this.deps.db).get(cron.owner_id) : null;
    const as: Principal = owner ? { kind: 'user', user: owner } : { kind: 'system' };
    const breach = capBreach(this.deps.db, { ownerId: cron.owner_id ?? null, tabId: targetTab });
    if (breach) {
      this.store.setEnabled(cron.id, false);
      emitCronTabUpdate(this.deps, cron.target_pane);
      this.deps.notify?.(`cron ${cron.name} paused — cost cap`, breach.message);
      // On record as the cron's OWNER, and as the refusal it is (R1, A10).
      runAs(as, () =>
        recordAudit(this.deps.db, {
          verb: 'cron.cost-cap',
          target: cron.id,
          outcome: 'refused',
          detail: { spent: breach.spent, cap: breach.cap, scope: breach.scope },
        }),
      );
      return { outcome: 'error', detail: `cost cap reached (${breach.scope})` };
    }
    return runAs(
      as,
      () =>
        cron.target_kind === 'new-tab'
          ? this.fireNewTab(cron, text, now)
          : this.firePane(cron, text, now, marker),
      { privateByDefault: cron.visibility === 'private' },
    );
  }

  private async firePane(
    cron: Cron,
    text: string,
    now: number,
    marker: CronMarker,
  ): Promise<CronFireResult> {
    const paneId = cron.target_pane;
    if (!paneId) return { outcome: 'error', detail: 'no target chat' };
    const pane = this.panes.getById(paneId);
    if (!pane) {
      // The pane is GONE (deleted, or its tab was). A cron that spins on
      // `error` forever against a target that can never come back is noise, so
      // retire it once, loudly, instead of failing three times first.
      this.store.setEnabled(cron.id, false);
      this.deps.notify?.(
        `cron ${cron.name} disabled`,
        'the chat it runs in no longer exists — point the cron at another chat, or make it --new-tab.',
      );
      console.error(`[cron] ${cron.name} (${cron.id}) disabled — target pane ${paneId} is gone`);
      return { outcome: 'error', detail: 'target chat no longer exists' };
    }
    // team-muxpad (review R1, V9): the OWNER must still be allowed to drive
    // this chat — it may have changed hands or turned private since the
    // schedule was made. Refused before anything is sent, compacted or read.
    if (!cronMayDrivePane(this.deps.db, cron.owner_id, paneId, cron.visibility))
      return {
        outcome: 'error',
        detail: 'the schedule’s owner may not drive that chat',
        targetPane: paneId,
      };
    // FAIL FAST on a dead runner. `dead` means automatic restarts were
    // exhausted — submitSend would reject anyway, but reading it first makes
    // the run history say WHY in one word instead of quoting a paragraph of
    // restart guidance, and it costs no round trip.
    //
    // The RAW bit, deliberately, not `getStatus`: that ranks `working` above
    // `dead` (right for the nav — a spinner says more than a ×) and a dead
    // pane whose pty is still dribbling output would therefore read `working`,
    // silently disarming this guard in precisely the case it exists for.
    if (this.deps.cache.isDead(paneId))
      return { outcome: 'error', detail: 'dead', targetPane: paneId };

    // Don't barge into a live conversation. DEFER (not drop): a cron must not
    // be lost because you happened to be chatting when it came due.
    if (cron.quiet_mins > 0) {
      const last = this.deps.lastHumanSendAt?.(paneId) ?? null;
      if (last !== null && now - last < cron.quiet_mins * 60_000)
        return { outcome: 'deferred', detail: 'quiet', targetPane: paneId, defer: true };
    }

    // Overlap: is THIS cron's previous fire still outstanding? Two signals —
    // a message of ours still sitting in the durable queue, and a turn we
    // started that hasn't ended. Turn state comes from the runner registry
    // (agent_turn / turnActive), never the pty `busy` heuristic, which reads
    // true for a tailing dev server and false for a silently-thinking agent.
    if (cron.overlap === 'skip' && this.isOutstanding(cron.id, paneId))
      return { outcome: 'skipped', detail: 'overlap', targetPane: paneId };

    // Context policy. Unknown fill (no runner yet, or a backend without a
    // window) is treated as `fire` — refusing to run because we can't measure
    // would make codex/cursor panes un-cronnable.
    const pct = this.deps.contextPct?.(paneId) ?? null;
    if (pct !== null && pct > CRON_CONTEXT_HIGH_PCT) {
      if (cron.on_context === 'skip')
        return { outcome: 'skipped', detail: `context ${Math.round(pct)}%`, targetPane: paneId };
      if (cron.on_context === 'rotate') {
        // Where does the rotation LAND? A pane cron carries no workspace of its
        // own, so fall back to the pane's own workspace — the rotated session
        // belongs next to the one it replaced. Resolved BEFORE the (paid,
        // model-backed) briefing so a rotate with nowhere to go fails free.
        const workspaceId = cron.workspace_id ?? this.tabs.getWorkspaceId(pane.tab_id) ?? null;
        if (!workspaceId)
          return {
            outcome: 'error',
            detail: 'rotate: no workspace to rotate into',
            targetPane: paneId,
          };
        // ROTATION MUST CARRY CONTEXT. A fresh tab that knows nothing about
        // the conversation it just replaced doesn't produce a clean answer,
        // it produces a confidently amnesiac one — and it looks identical to
        // a good one. So take a handoff briefing from the pane first and
        // inject it ahead of the prompt.
        //
        // If we can't produce one, DON'T rotate. Losing a fire is recoverable
        // (the next slot comes around, and the run log says why this one
        // didn't); silently amnesiac output is not.
        //
        // The briefing goes INSIDE the cron marker, never ahead of it: the
        // marker is a leading-block grammar (parseCronMarker) that the server's
        // human-send bookkeeping, the runner and the transcript renderer all
        // key on. Prepending the carryover made this fire read as typed by a
        // person to every one of them.
        const carry = await this.carryoverFor(paneId);
        if (!carry)
          return {
            outcome: 'skipped',
            detail: `carryover-failed (context ${Math.round(pct)}%) — refusing to rotate into a blank session`,
            targetPane: paneId,
          };
        // A private chat's carryover lands in a private chat (R1, V9).
        const rotate = () =>
          this.fireNewTab(
            cron,
            renderCronMarker(marker, `${wrapCarryover(carry)}\n\n${cron.prompt}`),
            now,
            workspaceId,
          );
        const r = await (tabIsPrivate(this.deps.db, pane.tab_id)
          ? runAs(currentPrincipal(), rotate, { privateByDefault: true })
          : rotate());
        return {
          ...r,
          detail: [`rotated at ${Math.round(pct)}% context with carryover`, r.detail]
            .filter(Boolean)
            .join('; '),
        };
      }
      if (cron.on_context === 'compact-first') {
        // Both the compact and the prompt queue as normal turns, so ordering
        // is free — no need to wait for the compaction to finish.
        this.deps.slash?.(paneId, 'compact');
      }
    }

    const res = this.deps.submitSend(paneId, text);
    if (res.status === 'sent') this.inflight.set(paneId, cron.id);
    return {
      // VERBATIM. See the header: recording our own summary of submitSend's
      // answer instead of its answer is how silent failure gets rebuilt.
      outcome: res.status,
      ...(res.reason ? { detail: res.reason } : {}),
      targetPane: paneId,
    };
  }

  /** The rotation handoff, guarded: a source that throws is a source that
   *  produced nothing, never a crash inside the tick. */
  private async carryoverFor(paneId: string): Promise<string | null> {
    if (!this.deps.carryover) return null;
    try {
      const text = await this.deps.carryover(paneId);
      return text?.trim() ? text.trim() : null;
    } catch (err) {
      console.error('[cron] carryover source failed', err);
      return null;
    }
  }

  private async fireNewTab(
    cron: Cron,
    text: string,
    _now: number,
    /** Overrides the cron's own workspace — the `rotate` path lands the fresh
     *  session in the ROTATING PANE's workspace, not a column the cron row
     *  never had. */
    workspaceOverride?: string,
  ): Promise<CronFireResult> {
    const workspaceId = workspaceOverride ?? cron.workspace_id;
    if (!workspaceId) return { outcome: 'error', detail: 'no target workspace' };
    if (cronSuspended(cron, this.deps.db))
      return { outcome: 'error', detail: 'unowned schedule — an admin must assign it an owner' };
    if (
      cronTargetRefusal(this.deps.db, cronOwner(this.deps.db, cron.owner_id), {
        workspace_id: workspaceId,
      })
    )
      return { outcome: 'error', detail: 'the schedule’s owner may not use that workspace' };
    // Guardrail: a nightly cron must not leave 30 tabs after a month. Prune
    // the recorded tabs to those that still exist AND are still owed a close,
    // then honour max_open.
    const open = await this.reconcileOpenTabs(cron);
    if (open.length >= cron.max_open) {
      this.store.setOpenTabs(cron.id, open);
      return {
        outcome: 'skipped',
        detail: `max_open ${cron.max_open} reached (${open.length} still open)`,
      };
    }
    const created = await bootstrapTab(this.deps, {
      workspace_id: workspaceId,
      name: cron.name,
      bootstrap: 'agent',
      // No icon — see the note on the same omission in routes/tabs.ts. A
      // stored `⏱` made every scheduled tab identical AND stood in the way of
      // the glyph the generator would give this one about its actual subject,
      // which is far more useful than "this is a cron": a stored glyph is one
      // the generator has to displace rather than fill.

      ...(cron.cwd ? { cwd: cron.cwd } : {}),
      ...(cron.model ? { model: cron.model } : {}),
      // Any harness but Claude has to be named explicitly; Claude is the
      // default a bare `muxpad agent` already means. Written as "not claude"
      // rather than as a list of the others, because a list here is one more
      // place a new backend is quietly dropped on the floor.
      ...(isBackendId(cron.backend) && cron.backend !== 'claude' ? { backend: cron.backend } : {}),
      // A scheduled job's report wants terse and result-first — exactly the
      // Chat-mode contract — so new-tab fires default to it. Pane mode
      // inherits the pane's own mode instead; there is nothing to choose
      // there.
      //
      // `cron.mode` is NULLABLE FREE TEXT read straight off the row, and cron
      // rows were deliberately NOT migrated by the rename (they are the
      // user's schedules, and the column is only ever read here). So it is
      // coerced rather than compared: a pre-rename 'deep' still means Agent
      // mode, a 'do' still means Chat, and anything else — including null —
      // falls to the default.
      //
      // Not re-checked against `cron.backend` here: bootstrapTab runs every
      // mode through modeForBackend, so a codex/cursor cron lands in Agent
      // mode whatever the row says. Enforcing it twice would let the two
      // copies drift; the row stays as the user wrote it because the backend
      // on a schedule is editable and the mode is only read at fire time.
      mode: coerceAgentMode(cron.mode) ?? DEFAULT_AGENT_MODE,
    });
    if (!created.pane)
      return { outcome: 'error', detail: 'the new tab came up with no chat in it' };
    const paneId = created.pane.id;
    this.store.setOpenTabs(cron.id, [...open, created.tab.id]);
    // The runner needs a second or two to register. We do NOT poll for it:
    // submitSend on a runner-owned pane QUEUES, and the queue drains on the
    // runner's hello — the same path a message sent from a phone takes.
    const res = this.deps.submitSend(paneId, text);
    if (cron.close_when_done)
      this.closeOnDone.set(paneId, { cronId: cron.id, tabId: created.tab.id });
    if (res.status === 'sent') this.inflight.set(paneId, cron.id);
    return {
      outcome: res.status,
      ...(res.reason ? { detail: res.reason } : {}),
      targetPane: paneId,
      targetTab: created.tab.id,
    };
  }

  /** Is a fire from `cronId` still outstanding on this pane? */
  private isOutstanding(cronId: string, paneId: string): boolean {
    // Durable half: our message is still waiting in the persisted queue.
    if (this.queue.list(paneId).some((q) => messageIsFromCron(q.text, cronId))) return true;
    // Live half: a turn WE started is still running. Both conditions matter —
    // `turnActive` alone would also block on a turn the human started, and the
    // queue alone misses the (long) window where our message is mid-turn.
    if (this.inflight.get(paneId) !== cronId) return false;
    return this.deps.turnActive?.(paneId) === true;
  }

  // ── Turn lifecycle ───────────────────────────────────────────────────────

  /**
   * A fire that was QUEUED (submitSend said `queued`) becomes in-flight here,
   * at the moment the queue hands it to the runner. Without this the overlap
   * check lost it the instant it was drained: the row is gone from the queue,
   * and `inflight` was only ever set for fires that returned `sent`.
   *
   * Only an explicit queue relay identifies the running message. Echoes and
   * reconnect starts must not claim a queued job: that row may be canceled
   * while the unrelated current turn keeps running. ws emits the queue id
   * synchronously before removing the relayed row.
   */
  private onTurnStarted(paneId: string, queueId?: string): void {
    if (!queueId) return;
    const head = this.queue.peek(paneId);
    if (head?.id !== queueId) return;
    const cronId = parseCronMarker(head.text)?.marker.id;
    if (cronId) this.inflight.set(paneId, cronId);
    else this.inflight.delete(paneId);
  }

  /**
   * Store this fire's spoken text, if its schedule has somewhere to put it.
   *
   * Capture and delivery are deliberately split. This runs inside a
   * synchronous bus handler, so it must not send: `submitSend` into another
   * chat from here would put a stranger's message in the middle of this
   * worker's turn-end, and a destination mid-respawn would lose it with
   * nothing recorded. Writing to the outbox cannot lose it — a restart
   * between the two resumes from the row.
   *
   * Never throws into the caller. A result is a courtesy; a cron's own
   * bookkeeping is not allowed to fail for one.
   */
  private async captureResult(paneId: string, runId: string): Promise<void> {
    try {
      const run = this.store.runById(runId);
      if (!run) return;
      const cron = this.store.getById(run.cron_id);
      if (!cron?.result_tab) return;
      const said = await capturedResultAsync(this.deps.db, paneId, run.fired_at);
      if (said) this.store.setRunResult(runId, said);
    } catch (err) {
      console.error("[cron] could not capture a fire's result", err);
    }
  }

  private async onTurnEnded(paneId: string, phase: 'done' | 'fatal'): Promise<void> {
    this.inflight.delete(paneId);
    // The fire's own row, corrected now that the turn it started has ended.
    // Deleted either way: a second turn in the same pane is the user talking
    // to the worker, not the schedule firing again.
    const runId = this.runOfPane.get(paneId);
    if (runId) {
      this.runOfPane.delete(paneId);
      // ── WHAT THIS FIRE ASKED TO HAVE DELIVERED ─────────────────────────
      // Captured BEFORE the row is settled, and before the tab can be closed
      // by `close_when_done` below: the only durable record of a spoken block
      // is the worker's transcript, and `deleteTabCascade` takes the pane with
      // it. `opening-review` lost nine mornings to exactly this ordering —
      // prose written into a chat that was then deleted.
      //
      // Awaited here so a remote cron worker's transcript read over the host
      // link finishes before `finishRun` and before `close_when_done` tears
      // down the pane. Only when a destination is declared — reading a
      // transcript to find nothing to do with is skipped up front.
      await this.captureResult(paneId, runId);
      this.store.finishRun(runId, phase === 'fatal' ? 'failed' : 'done');
    }
    const pending = this.closeOnDone.get(paneId);
    if (!pending) return;
    this.closeOnDone.delete(paneId);
    // Every session is archived and FTS-searchable (server/src/archive/), so
    // closing a finished cron tab loses nothing — the conversation is still
    // findable with `muxpad search`. Two things still hold it open, because
    // both mean the agent has something FOR YOU that a search won't surface:
    //   - a question is pending (it is blocked, waiting on an answer), and
    //   - an artifact was produced (an attachment on the pane).
    // A `fatal` also keeps the tab: a crashed run is exactly what you want to
    // look at.
    if (phase === 'fatal') {
      this.noteTabKept(pending.cronId, pending.tabId, 'turn ended fatally');
      return;
    }
    if (this.deps.blocked?.(paneId) === true) {
      this.noteTabKept(pending.cronId, pending.tabId, 'a question is pending');
      return;
    }
    if (this.paneHasArtifact(paneId)) {
      this.noteTabKept(pending.cronId, pending.tabId, 'the run produced an artifact');
      return;
    }
    // A turn that ends with live background subagents has NOT delivered — the
    // work it spawned is still out there and its results arrive after this
    // moment. `tab-retire.ts` holds a sub-chat open for exactly this and says
    // the two keep-lists must not drift; it grew this condition and cron did
    // not, which is the drift that header warns about.
    //
    // It matters MORE here than there. Retirement loses a row from the live
    // list and the work keeps running. This path calls `deleteTabCascade`,
    // which kills the pane, which kills the runner, which kills the subagents
    // with it — so the drift did not cost a row, it cost the work. Reachable
    // today: `muxpad cron new --new-tab` defaults `close_when_done` to true,
    // so any scheduled job that launches a background Task and then ends its
    // turn was deleting itself mid-flight.
    //
    // The DURABLE server-owned roster, same source the retirer reads — a
    // background subagent parked in one long tool call emits nothing for
    // minutes, so a pty heuristic would call it finished.
    if (this.deps.cache.getSubagentCount(paneId) > 0) {
      this.noteTabKept(pending.cronId, pending.tabId, 'background agents are still running');
      return;
    }
    // The pane may have more of OUR queued messages (catchup=all) — closing
    // now would drop them. Let the last one close it.
    if (this.queue.count(paneId) > 0) {
      this.closeOnDone.set(paneId, pending);
      return;
    }
    await deleteTabCascade(this.deps, pending.tabId);
    this.store.setOpenTabs(
      pending.cronId,
      this.store.openTabs(pending.cronId).filter((id) => id !== pending.tabId),
    );
  }

  /**
   * THE CLOSE THAT WAS OWED, AFTER A RESTART THAT FORGOT IT.
   *
   * `closeOnDone` is an in-memory map: a `--new-tab` fire records "when this
   * pane's turn ends, delete its tab" and nothing else knows. If the server
   * restarts between the fire and the turn ending — which is every deploy,
   * every `muxpad restart`, every crash — that intent is gone. The tab stays
   * forever, and because `open_tabs` only ever drops ids whose TAB WAS
   * DELETED, it counts against `max_open` for the rest of time.
   *
   * The schedule is then dead, silently. Measured on this machine
   * 2026-11-11: four crons wedged this way, one of them skipping every three
   * hours for two days with `max_open 1 reached (1 still open)` — its fire
   * predated the running server process, so the close died with the old one.
   * Eleven lost runs, no error anywhere, the row in the rail looking like an
   * ordinary chat.
   *
   * So the question is asked again from DURABLE state instead: for each tab
   * still recorded open, is it owed a close right now? The predicate is
   * deliberately the same one {@link onTurnEnded} applies, because the two
   * drifting is how a tab kept for a good reason gets deleted by the other
   * path — and a `kept` run row is the durable record of that decision, which
   * is why the tabs held open on purpose survive this.
   *
   * Returns the ids that are still legitimately open.
   */
  private async reconcileOpenTabs(cron: Cron): Promise<string[]> {
    const recorded = this.store.openTabs(cron.id);
    const kept = new Set(
      this.store
        .runs(cron.id)
        .filter((r) => r.outcome === 'kept' && r.target_tab)
        .map((r) => r.target_tab as string),
    );
    const survivors: string[] = [];
    let closed = 0;
    for (const tabId of recorded) {
      if (this.tabs.getById(tabId) === null) continue; // already gone
      const paneId = this.panes.listByTab(tabId)[0]?.id;
      // A tab we cannot see a pane for is not ours to delete: it may be a
      // multi-pane tab a person has since made their own.
      if (!paneId || !cron.close_when_done || kept.has(tabId)) {
        survivors.push(tabId);
        continue;
      }
      // STILL WORKING, in any of the senses that hold a tab open at turn end.
      // `turnActive` is the runner registry, not the pty heuristic.
      if (
        this.deps.turnActive?.(paneId) === true ||
        this.queue.count(paneId) > 0 ||
        this.deps.blocked?.(paneId) === true ||
        this.deps.cache.getSubagentCount(paneId) > 0 ||
        this.paneHasArtifact(paneId)
      ) {
        survivors.push(tabId);
        // Re-arm, so the close happens the ordinary way when this turn ends
        // rather than waiting for the next fire to come round.
        if (!this.closeOnDone.has(paneId)) {
          this.closeOnDone.set(paneId, { cronId: cron.id, tabId });
        }
        continue;
      }
      await deleteTabCascade(this.deps, tabId);
      closed++;
      this.store.addRun({
        cron_id: cron.id,
        due_at: this.now(),
        fired_at: this.now(),
        target_tab: tabId,
        outcome: 'closed',
        detail: 'closed on reconcile — its close was lost (server restart)',
      });
    }
    if (closed > 0 || survivors.length !== recorded.length) {
      this.store.setOpenTabs(cron.id, survivors);
    }
    return survivors;
  }

  private noteTabKept(cronId: string, tabId: string, why: string): void {
    console.log(`[cron] keeping tab ${tabId} open — ${why}`);
    this.store.addRun({
      cron_id: cronId,
      due_at: this.now(),
      fired_at: this.now(),
      target_tab: tabId,
      outcome: 'kept',
      detail: why,
    });
  }

  private paneHasArtifact(paneId: string): boolean {
    try {
      const row = this.deps.db
        .prepare('SELECT COUNT(*) AS n FROM attachments WHERE pane_id = ?')
        .get(paneId) as { n: number } | undefined;
      return (row?.n ?? 0) > 0;
    } catch {
      return false;
    }
  }
}

/**
 * Re-emit a pane's TAB after a cron's enabled state changed. The nav's ⏱ is
 * derived from ENABLED crons only, so without this a pause/resume/delete only
 * shows up on the client's next 5s poll — and an auto-disable (which happens
 * while nobody is looking) would leave the glyph lying about a dead schedule.
 * Shared with the routes so every write path re-emits identically.
 */
export function emitCronTabUpdate(
  deps: { db: Database.Database; cache: PtydCache; events: EventBus },
  paneId: string | null,
): void {
  if (!paneId) return;
  const pane = new PaneStore(deps.db).getById(paneId);
  if (!pane) return;
  const tab = new TabStore(deps.db).getById(pane.tab_id);
  if (!tab) return;
  deps.events.emit({ type: 'tab.updated', tab: decorateTab(deps.cache, deps.db, tab) });
}
