import type { Cron, CronRun } from '@muxpad/shared';
import type Database from 'better-sqlite3';
import { monotonicFactory } from 'ulid';
import { ownerFields, stampNewRow } from '../team/ownership.js';
import { isDatedSchedule, nextAfter, scheduleJitterMs } from './schedule.js';

const ulid = monotonicFactory();

/**
 * How many runs we keep per cron. The run log's whole job is turning silence
 * into a record you can look at — 50 is several weeks of a daily job and half
 * a day of a 15-minute one, which is the window anyone actually reads. Trimmed
 * on every insert (one indexed DELETE), because "prune it later" is how a
 * table that grows once per fire becomes the biggest thing in the DB.
 */
export const CRON_RUNS_KEEP = 50;

interface CronRow {
  id: string;
  owner_id?: string | null;
  visibility?: string | null;
  name: string;
  schedule: string;
  tz: string;
  prompt: string;
  target_kind: string;
  target_pane: string | null;
  workspace_id: string | null;
  /** Nullable on every row written before migration 58. */
  result_tab: string | null;
  cwd: string | null;
  model: string | null;
  backend: string | null;
  mode: string | null;
  enabled: number;
  once: number;
  fold: number;
  speak: number;
  card: string | null;
  watch_cmd: string | null;
  watch_hash: string | null;
  catchup: string;
  overlap: string;
  on_context: string;
  quiet_mins: number;
  jitter_ms: number;
  max_open: number;
  close_when_done: number;
  open_tabs: string;
  next_due_at: number;
  last_fire_at: number | null;
  last_status: string | null;
  fail_streak: number;
  created_at: number;
}

export interface CronCreateInput {
  name: string;
  schedule: string;
  tz: string;
  prompt: string;
  target_kind: 'pane' | 'new-tab';
  target_pane?: string | null;
  workspace_id?: string | null;
  /** Where results go — see `Cron.result_tab`. Independent of where it runs. */
  result_tab?: string | null;
  cwd?: string | null;
  model?: string | null;
  backend?: string | null;
  mode?: string | null;
  catchup?: string;
  overlap?: string;
  on_context?: string;
  quiet_mins?: number;
  max_open?: number;
  close_when_done?: boolean;
  /** The NOMINAL next slot. `create` adds this cron's deterministic jitter and
   *  stores the sum — every reader sees when it will actually fire. */
  next_due_at: number;
  /** Render the delivered PROMPT collapsed behind a caret. See CronMarker. */
  fold?: boolean;
  /** The card this job writes — see CronMarker.card. */
  card?: string | null;
  /** Fire once, then retire. Omitted means "infer from the schedule" — see
   *  `isDatedSchedule`. Pass it to override the inference either way. */
  once?: boolean;
  /** Run this at each due slot and fire only when its output changed. */
  watch_cmd?: string | null;
}

/** SQLite access for `crons` + `cron_runs`. No policy — see CronScheduler. */
export class CronStore {
  constructor(private readonly db: Database.Database) {}

  create(input: CronCreateInput): Cron {
    const id = ulid();
    // Deterministic, id-derived offset so N daily crons don't all fire in the
    // same second. Stored alongside the jittered `next_due_at` so the nominal
    // slot is recoverable exactly (next_due_at - jitter_ms) instead of being
    // re-derived — a re-derivation would drift the moment the estimate moved.
    const jitter = scheduleJitterMs(id, input.schedule, input.tz, input.next_due_at);
    this.db
      .prepare(
        `INSERT INTO crons (
           id, name, schedule, tz, prompt, target_kind, target_pane, workspace_id,
           cwd, model, backend, mode, enabled, catchup, overlap, on_context,
           quiet_mins, jitter_ms, max_open, close_when_done, open_tabs, next_due_at,
           last_fire_at, last_status, fail_streak, created_at, once, fold, card,
           watch_cmd, result_tab
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, '[]', ?, NULL, NULL, 0, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.name,
        input.schedule,
        input.tz,
        input.prompt,
        input.target_kind,
        input.target_pane ?? null,
        input.workspace_id ?? null,
        input.cwd ?? null,
        input.model ?? null,
        input.backend ?? null,
        input.mode ?? null,
        input.catchup ?? 'once',
        input.overlap ?? 'skip',
        input.on_context ?? 'fire',
        input.quiet_mins ?? 0,
        jitter,
        input.max_open ?? 1,
        input.close_when_done ? 1 : 0,
        input.next_due_at + jitter,
        Date.now(),
        // Explicit wins; otherwise the SCHEDULE decides. A dated expression has
        // always meant "once" here — this just stops it being a convention
        // somebody has to remember to clean up after.
        (input.once ?? isDatedSchedule(input.schedule)) ? 1 : 0,
        input.fold ? 1 : 0,
        input.card ?? null,
        input.watch_cmd ?? null,
        input.result_tab ?? null,
      );
    // team-muxpad: a cron fires as whoever created it.
    stampNewRow(this.db, 'crons', id);
    return this.getById(id) as Cron;
  }

  getById(id: string): Cron | null {
    const r = this.db.prepare('SELECT * FROM crons WHERE id = ?').get(id) as CronRow | undefined;
    return r ? rowToCron(r) : null;
  }

  /** Resolve by id OR (case-insensitive) name — the CLI accepts both, since a
   *  ulid is not something a human retypes. Ambiguous names resolve to the
   *  oldest match; `cron list` shows the ids to disambiguate with. */
  resolve(ref: string): Cron | null {
    return (
      this.getById(ref) ??
      (() => {
        const r = this.db
          .prepare('SELECT * FROM crons WHERE name = ? COLLATE NOCASE ORDER BY created_at ASC')
          .get(ref) as CronRow | undefined;
        return r ? rowToCron(r) : null;
      })()
    );
  }

  list(): Cron[] {
    return (this.db.prepare('SELECT * FROM crons ORDER BY created_at ASC').all() as CronRow[]).map(
      rowToCron,
    );
  }

  /** Enabled crons whose slot has arrived. The tick's ONE query per pass. */
  listDue(now: number): Cron[] {
    return (
      this.db
        .prepare('SELECT * FROM crons WHERE enabled = 1 AND next_due_at <= ? ORDER BY next_due_at')
        .all(now) as CronRow[]
    ).map(rowToCron);
  }

  /** Enabled crons targeting any of `paneIds` — the sidebar's ⏱ source. */
  listEnabledByPanes(paneIds: string[]): Cron[] {
    if (paneIds.length === 0) return [];
    const marks = paneIds.map(() => '?').join(',');
    return (
      this.db
        .prepare(
          `SELECT * FROM crons WHERE enabled = 1 AND target_kind = 'pane' AND target_pane IN (${marks})`,
        )
        .all(...paneIds) as CronRow[]
    ).map(rowToCron);
  }

  delete(id: string): boolean {
    const n = this.db.prepare('DELETE FROM crons WHERE id = ?').run(id).changes;
    this.db.prepare('DELETE FROM cron_runs WHERE cron_id = ?').run(id);
    return n > 0;
  }

  /**
   * A one-off has fired. Retire it: disabled, status `done`, row kept.
   *
   * Kept rather than deleted on purpose — "it ran and it is done" and "it never
   * existed" are different facts and only one of them is true. The row holds
   * the history, stays in `cron list`, and can be re-enabled if the job turns
   * out to be wanted again.
   */
  retireOnce(id: string, at: number): void {
    this.db
      .prepare("UPDATE crons SET enabled = 0, last_status = 'done', last_fire_at = ? WHERE id = ?")
      .run(at, id);
  }

  setEnabled(id: string, enabled: boolean, reanchorFrom?: number): void {
    if (reanchorFrom !== undefined) {
      // Re-anchoring on RESUME is what stops a paused-for-a-week cron waking up
      // to a week of catch-up it was deliberately not meant to run.
      const at = this.nextFireAfter(id, reanchorFrom);
      this.db
        .prepare('UPDATE crons SET enabled = ?, next_due_at = ?, fail_streak = 0 WHERE id = ?')
        .run(enabled ? 1 : 0, at, id);
    } else {
      this.db.prepare('UPDATE crons SET enabled = ? WHERE id = ?').run(enabled ? 1 : 0, id);
    }
  }

  /**
   * When this cron next FIRES after `from` — the nominal slot plus its stored
   * jitter. ONE place computes it, so the tick's re-anchor, a resume and an
   * edit can't disagree about what "next" means.
   */
  nextFireAfter(id: string, from: number): number {
    const c = this.getById(id);
    if (!c) return from;
    return nextAfter(c.schedule, c.tz, from) + c.jitter_ms;
  }

  /** Apply an edit to the schedule/zone/prompt and re-anchor. The jitter is
   *  recomputed because its CAP depends on the interval — a cron moved from
   *  daily to every-2-minutes must not keep a 27-minute offset. */
  reschedule(
    id: string,
    opts: { schedule: string; tz: string; prompt: string; from: number },
  ): void {
    const jitter = scheduleJitterMs(id, opts.schedule, opts.tz, opts.from);
    this.db
      .prepare(
        'UPDATE crons SET prompt = ?, schedule = ?, tz = ?, jitter_ms = ?, next_due_at = ? WHERE id = ?',
      )
      .run(
        opts.prompt,
        opts.schedule,
        opts.tz,
        jitter,
        nextAfter(opts.schedule, opts.tz, opts.from) + jitter,
        id,
      );
  }

  /** How many crons are currently enabled — the runaway guard's input. */
  countEnabled(): number {
    return (
      this.db.prepare('SELECT COUNT(*) AS n FROM crons WHERE enabled = 1').get() as { n: number }
    ).n;
  }

  setNextDue(id: string, at: number): void {
    this.db.prepare('UPDATE crons SET next_due_at = ? WHERE id = ?').run(at, id);
  }

  /** Record the verdict of a fire. `ok` resets the failure streak; anything
   *  else increments it (see CronScheduler's auto-disable). */
  recordOutcome(id: string, opts: { at: number; status: string; ok: boolean }): number {
    this.db
      .prepare(
        `UPDATE crons SET last_fire_at = ?, last_status = ?,
           fail_streak = CASE WHEN ? THEN 0 ELSE fail_streak + 1 END
         WHERE id = ?`,
      )
      .run(opts.at, opts.status, opts.ok ? 1 : 0, id);
    return (
      (
        this.db.prepare('SELECT fail_streak AS n FROM crons WHERE id = ?').get(id) as
          | { n: number }
          | undefined
      )?.n ?? 0
    );
  }

  addRun(run: {
    cron_id: string;
    due_at: number;
    fired_at: number;
    target_pane?: string | null;
    target_tab?: string | null;
    outcome: string;
    detail?: string | null;
  }): CronRun {
    const id = ulid();
    this.db
      .prepare(
        `INSERT INTO cron_runs (id, cron_id, due_at, fired_at, target_pane, target_tab, outcome, detail)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        run.cron_id,
        run.due_at,
        run.fired_at,
        run.target_pane ?? null,
        run.target_tab ?? null,
        run.outcome,
        run.detail ?? null,
      );
    // Trim in the same call that grows it — the only way the bound is real.
    this.db
      .prepare(
        `DELETE FROM cron_runs WHERE cron_id = ?
            -- A RESULT STILL WAITING TO BE HANDED OVER IS NOT HISTORY.
            --
            -- The trim keeps the newest 50 runs, which the comment on
            -- CRON_RUNS_KEEP calls "a day of a 15-minute one". A schedule that
            -- fires that often with its destination down would therefore
            -- DELETE the oldest undelivered results — silently, with nothing
            -- recording that a result was lost, which is precisely the failure
            -- this whole feature exists to end.
            --
            -- Bounded, so this cannot grow without limit: a row is only
            -- protected while it is in the outbox, and three sweeps (about
            -- three minutes) move it to 'failed' either way.
            AND NOT (result IS NOT NULL AND delivered_at IS NULL AND outcome <> 'failed')
            AND id NOT IN (
              SELECT id FROM cron_runs WHERE cron_id = ? ORDER BY fired_at DESC, id DESC LIMIT ?
            )`,
      )
      .run(run.cron_id, run.cron_id, CRON_RUNS_KEEP);
    return {
      id,
      cron_id: run.cron_id,
      due_at: run.due_at,
      fired_at: run.fired_at,
      target_pane: run.target_pane ?? null,
      target_tab: run.target_tab ?? null,
      outcome: run.outcome,
      detail: run.detail ?? null,
      // A fresh run has nothing to deliver yet: the result is captured at
      // turn-end and the receipt is stamped after a send is accepted.
      result: null,
      delivered_at: null,
    };
  }

  /**
   * The outcome a run turned out to have, once its turn ended.
   *
   * `addRun` records what the SUBMIT answered — 'sent' or 'queued' — because
   * that is all that is known at fire time. For a `--new-tab` fire the answer
   * is always 'queued' (the worker's pane is still booting), and nothing ever
   * came back to say otherwise: every such run read `queued` forever, long
   * after the worker had done the work and closed its own tab.
   *
   * That cost more than a wrong column. It is why `--new-tab` was recorded in
   * this machine's notes as broken and watchers were steered to `--pane`
   * instead, which re-sends a whole conversation on every fire. The runs were
   * fine; the row was lying.
   *
   * Only ever moves a run that is still in flight, so a `kept`/`closed` row
   * written by the reconciler is never overwritten by a late turn-end.
   */
  finishRun(runId: string, outcome: 'done' | 'failed', detail?: string | null): void {
    this.db
      .prepare(
        `UPDATE cron_runs SET outcome = ?, detail = COALESCE(?, detail)
         WHERE id = ? AND outcome IN ('sent', 'queued')`,
      )
      .run(outcome, detail ?? null, runId);
  }

  /**
   * STORE WHAT A FIRE ASKED TO HAVE DELIVERED, for a run still in flight.
   *
   * Guarded the same way `finishRun` is, and for the same reason: a `kept` or
   * `closed` row written by the reconciler is a settled verdict, and a late
   * turn-end must not reopen it by hanging a result on it.
   *
   * Idempotent on content: two turn-ends for one run (which the catch-up path
   * can produce) write the same text rather than appending it twice.
   */
  setRunResult(runId: string, result: string): void {
    this.db
      .prepare(
        `UPDATE cron_runs SET result = ?
          WHERE id = ? AND outcome IN ('sent', 'queued') AND delivered_at IS NULL`,
      )
      .run(result, runId);
  }

  /**
   * THE OUTBOX — results captured and not yet handed over.
   *
   * `result IS NOT NULL AND delivered_at IS NULL`, joined to the schedule for
   * its destination. Ordered oldest first so a backlog drains in the order the
   * fires happened; a person reading two mornings of a watcher at once wants
   * yesterday above today.
   *
   * A run whose cron has since lost its `result_tab` (or been deleted) is NOT
   * returned, and that is deliberate: the destination is the schedule's, so a
   * schedule that no longer declares one has nowhere for this to go. The row
   * keeps its text and stays undelivered, which is the honest record.
   */
  outbox(
    limit = 20,
  ): Array<{ runId: string; cronId: string; cronName: string; tabId: string; result: string }> {
    const rows = this.db
      .prepare(
        `SELECT r.id AS runId, c.id AS cronId, c.name AS cronName,
                c.result_tab AS tabId, r.result AS result
           FROM cron_runs r
           JOIN crons c ON c.id = r.cron_id
          WHERE r.result IS NOT NULL
            AND r.delivered_at IS NULL
            -- A RUN ALREADY GIVEN UP ON IS SETTLED, and must leave the queue.
            -- Without this clause it never does: failDelivery marks the row
            -- and leaves result and delivered_at exactly as they were, so
            -- the sweep returns it again, retries it three more times, fails
            -- it again and bumps the schedule's streak again — every three
            -- minutes, for ever. An undeliverable result retried for ever is
            -- the original bug with more logging.
            --
            -- The text STAYS on the row. It is still the record of what the
            -- fire produced, and 'cron show' reads it to print RESULT
            -- UNDELIVERED beside the outcome.
            AND r.outcome <> 'failed'
            AND c.result_tab IS NOT NULL
          ORDER BY r.fired_at ASC, r.id ASC
          LIMIT ?`,
      )
      .all(limit) as Array<{
      runId: string;
      cronId: string;
      cronName: string;
      tabId: string;
      result: string;
    }>;
    return rows;
  }

  /**
   * THE RECEIPT. Stamped only once a send has been ACCEPTED.
   *
   * Separate from `finishRun` because they answer different questions, and
   * conflating them is the bug this feature exists for: `opening-review` logged
   * `sent` every morning for nine days — the submit had succeeded — while
   * nobody ever read a word of it. "The turn ended" and "the result arrived"
   * are two facts, and only one of them was ever recorded.
   */
  markDelivered(runId: string, at: number = Date.now()): void {
    this.db
      .prepare('UPDATE cron_runs SET delivered_at = ? WHERE id = ? AND delivered_at IS NULL')
      .run(at, runId);
  }

  /** One run, by id — for the turn-end that needs to know which schedule and
   *  which fire it belongs to. Cast straight across like `runs()` beside it:
   *  the columns and the type have the same names. */
  runById(id: string): CronRun | null {
    return (
      (this.db.prepare('SELECT * FROM cron_runs WHERE id = ?').get(id) as CronRun | undefined) ??
      null
    );
  }

  /**
   * THE RESULT COULD NOT BE HANDED OVER — mark the run, however it ended.
   *
   * NOT `finishRun`, and that distinction is the whole reason this exists.
   * `finishRun` only moves a row still reading `sent`/`queued`, because its
   * job is to correct what the submit answered once the turn it started has
   * ended. By the time a delivery has been retried and given up on, that
   * correction has already happened and the row says `done` — so routing this
   * through `finishRun` would silently do nothing, and the schedule would go
   * on looking healthy while nobody heard from it. Which is the bug.
   *
   * Guarded on `delivered_at IS NULL` instead: a result that DID land can
   * never be marked failed by a late sweep.
   */
  failDelivery(runId: string, detail: string): void {
    this.db
      .prepare(
        `UPDATE cron_runs SET outcome = 'failed', detail = ?
          WHERE id = ? AND delivered_at IS NULL`,
      )
      .run(detail, runId);
  }

  /** Set (or clear) where a schedule's results go. */
  setResultTab(id: string, tabId: string | null): void {
    this.db.prepare('UPDATE crons SET result_tab = ? WHERE id = ?').run(tabId, id);
  }

  /**
   * Move a new-tab cron to another workspace — and therefore, usually, to
   * another machine.
   *
   * Separate from `reschedule` because it changes WHERE the work happens, not
   * WHEN: the anchor and the jitter are untouched, so a daily job stays on its
   * slot. See the route for the eight mornings this cost.
   */
  setWorkspace(id: string, workspaceId: string): void {
    this.db.prepare('UPDATE crons SET workspace_id = ? WHERE id = ?').run(workspaceId, id);
  }

  /** Remember what the watch command's output hashed to, so the next slot can
   *  tell whether anything happened. Written whether or not it fired: the
   *  point of reference is the LAST OBSERVATION, not the last fire. */
  setWatchHash(id: string, hash: string): void {
    this.db.prepare('UPDATE crons SET watch_hash = ? WHERE id = ?').run(hash, id);
  }

  runs(cronId: string, limit = CRON_RUNS_KEEP): CronRun[] {
    return this.db
      .prepare('SELECT * FROM cron_runs WHERE cron_id = ? ORDER BY fired_at DESC, id DESC LIMIT ?')
      .all(cronId, limit) as CronRun[];
  }

  /** Tab ids this cron has open (new-tab mode), as last recorded. */
  openTabs(id: string): string[] {
    const r = this.db.prepare('SELECT open_tabs FROM crons WHERE id = ?').get(id) as
      | { open_tabs: string }
      | undefined;
    if (!r) return [];
    try {
      const parsed = JSON.parse(r.open_tabs);
      return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
    } catch {
      return [];
    }
  }

  setOpenTabs(id: string, tabIds: string[]): void {
    this.db.prepare('UPDATE crons SET open_tabs = ? WHERE id = ?').run(JSON.stringify(tabIds), id);
  }
}

function rowToCron(r: CronRow): Cron {
  return {
    ...ownerFields(r),
    id: r.id,
    name: r.name,
    schedule: r.schedule,
    tz: r.tz,
    prompt: r.prompt,
    target_kind: r.target_kind === 'new-tab' ? 'new-tab' : 'pane',
    target_pane: r.target_pane,
    workspace_id: r.workspace_id,
    result_tab: r.result_tab ?? null,
    cwd: r.cwd,
    model: r.model,
    backend: r.backend,
    mode: r.mode,
    enabled: r.enabled === 1,
    once: r.once === 1,
    fold: r.fold === 1,
    speak: false,
    card: r.card ?? null,
    watch_cmd: r.watch_cmd ?? null,
    watch_hash: r.watch_hash ?? null,
    catchup: r.catchup === 'skip' || r.catchup === 'all' ? r.catchup : 'once',
    overlap: r.overlap === 'queue' ? 'queue' : 'skip',
    on_context:
      r.on_context === 'compact-first' || r.on_context === 'rotate' || r.on_context === 'skip'
        ? r.on_context
        : 'fire',
    quiet_mins: r.quiet_mins,
    jitter_ms: r.jitter_ms,
    max_open: r.max_open,
    close_when_done: r.close_when_done === 1,
    next_due_at: r.next_due_at,
    last_fire_at: r.last_fire_at,
    last_status: r.last_status,
    fail_streak: r.fail_streak,
    created_at: r.created_at,
  };
}
