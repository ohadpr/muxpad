import type Database from 'better-sqlite3';
import { monotonicFactory } from 'ulid';
import type { SpawnReportWrite } from './TabStore.js';

const ulid = monotonicFactory();

/**
 * ONE ROUND of a worker's life: given a job, finished that job.
 *
 * A sub-chat is not one job. It is handed successive ones — `muxpad agent send`
 * revives the retired chat and starts fresh work — and both cards were anchored
 * to `created_at` and `retired_at`, which happen once per TAB. Measured on the
 * real database: the chat writing this had five user messages against a single
 * pair of timestamps, so four of its five rounds were invisible to the person
 * who asked for them.
 *
 * `ended_at` NULL means the round is running. There is at most one of those per
 * child at a time, which is the invariant every method here is written around —
 * a worker cannot be given a second job while it is mid-turn, because the send
 * queues (AgentQueueStore) and arrives as the NEXT round.
 */
export interface SpawnRound {
  id: string;
  tab_id: string;
  started_at: number;
  /**
   * WHICH PARENT TURN DISPATCHED THIS ROUND — the parent's own
   * `clock_started_at` at the moment it opened.
   *
   * It is the delivery barrier's real question. "Were these two spawned by
   * the same request" was answered by TIME, and a measured case defeated the
   * proxy: two dispatches 4.5 minutes apart, from two different user
   * messages, were treated as one fan-out and a finished report was held ten
   * minutes behind an unrelated sibling.
   *
   * The parent's `clock_started_at`, which is written only by the
   * user-message path — never by output, never by a glance — so every child
   * of one turn carries the same value and a later dispatch carries a
   * different one. Null for rounds that predate the column; those fall back
   * to the window.
   */
  parent_turn: number | null;
  /** Null while this round is running. */
  ended_at: number | null;
  report: string | null;
  report_state: string | null;
  artifacts: string[];
  /**
   * When this round's result was put into the PARENT's conversation.
   *
   * Null means "not yet", which is exactly the queue `ReportDelivery` drains —
   * so a round that never had a result to deliver must not sit NULL forever.
   * See `abandon`.
   */
  delivered_at: number | null;
  /**
   * When this round was last REOPENED (`reopen`), or null if it never was.
   *
   * `started_at` cannot move — it is when the person handed the job over, and
   * the card is anchored to it — but a reopen throws away the result the round
   * had, so the round's real end is owed a summary of its own. The report gate
   * reads this as the moment the round's CURRENT stretch of work began. See
   * `shouldConsiderSpawnReport`.
   */
  reopened_at: number | null;
  /**
   * When this round was settled WITH NOBODY TO TELL, or null.
   *
   * `delivered_at` says the parent has it; this says the round is finished
   * with and the parent never did. They are stamped together, because an
   * abandoned round must leave the delivery queue — the sweep looks at
   * unstamped rounds every minute — and the distinction is what lets a
   * REVIVED parent be handed the results it missed (`undeliverAbandoned`).
   * Before this column existed, archiving a parent threw its workers'
   * results away for good: 21 rounds on this machine.
   */
  abandoned_at: number | null;
}

interface RawRound {
  id: string;
  tab_id: string;
  started_at: number;
  ended_at: number | null;
  report: string | null;
  report_state: string | null;
  artifacts: string | null;
  delivered_at: number | null;
  reopened_at: number | null;
  parent_turn: number | null;
  abandoned_at: number | null;
}

function toRound(r: RawRound): SpawnRound {
  let artifacts: string[] = [];
  try {
    const v = r.artifacts ? JSON.parse(r.artifacts) : [];
    if (Array.isArray(v)) artifacts = v.filter((x): x is string => typeof x === 'string');
  } catch {
    // A malformed value reads as none — it is a link list, and the honest
    // degradation is showing no links.
  }
  return {
    id: r.id,
    tab_id: r.tab_id,
    started_at: r.started_at,
    parent_turn: r.parent_turn ?? null,
    ended_at: r.ended_at,
    report: r.report,
    report_state: r.report_state,
    artifacts,
    delivered_at: r.delivered_at,
    reopened_at: r.reopened_at,
    abandoned_at: r.abandoned_at ?? null,
  };
}

const COLUMNS =
  'id, tab_id, started_at, ended_at, report, report_state, artifacts, delivered_at, reopened_at, parent_turn, abandoned_at';
/**
 * The same list, qualified for the joined queries below.
 *
 * DERIVED, not typed out again. Both parent-scoped queries need `r.`-prefixed
 * columns, and spelling them by hand is how `delivered_at` would reach
 * `toRound` as `undefined` the next time a column is added here — the
 * two-surfaces-one-value defect this corpus keeps paying for.
 */
const R_COLUMNS = COLUMNS.split(', ')
  .map((c) => `r.${c}`)
  .join(', ');

/**
 * THE QUEUE, as one WHERE fragment over `spawn_rounds r JOIN tabs t`. Takes one
 * parameter: the `orphanedBefore` cutoff (NULL disables that arm).
 *
 * `t.id <> t.spawned_by`: a tab that is its own parent would be handed its own
 * report, which opens a round, which reports, which is handed back — a genuine
 * infinite loop. spawned_by is not a foreign key and nothing constrains it, so
 * the guard is here rather than assumed.
 */
const PENDING_CLAUSE = `t.id <> t.spawned_by
            AND r.ended_at IS NOT NULL
            AND r.delivered_at IS NULL
            AND (r.report IS NOT NULL OR r.report_state IS NOT NULL OR r.ended_at < ?)`;

export class SpawnRoundStore {
  constructor(private readonly db: Database.Database) {}

  /**
   * A worker was handed new work. Opens a round unless one is already open.
   *
   * IDEMPOTENT ON AN OPEN ROUND, and that is the whole safety of putting this on
   * `noteUserMessage`: that fires for every message into an agent pane, so a
   * user who sends three lines while the worker is mid-turn must not create
   * three rounds. The second and third are part of the round already running —
   * the queue delivers them to the same turn.
   *
   * Returns the round id when it opened one, null when it did not.
   */
  open(tabId: string, at: number = Date.now(), parentTurn: number | null = null): string | null {
    if (this.openRound(tabId)) return null;
    const id = ulid();
    this.db
      .prepare('INSERT INTO spawn_rounds (id, tab_id, started_at, parent_turn) VALUES (?, ?, ?, ?)')
      .run(id, tabId, at, parentTurn);
    return id;
  }

  /**
   * That round ended. Writes the result onto it and stamps the end.
   *
   * Closes the OPEN round, and does nothing when there is none — a worker whose
   * rounds predate this table finishes turns with nothing to close, and that has
   * to be a no-op rather than an invented round with no beginning.
   */
  /**
   * CLOSE EVERY ROUND WHOSE ASKER IS GONE, however it went.
   *
   * A round is a question — "what did this worker produce for the chat that
   * asked?" — and nothing closes one but the SUB-CHAT lifecycle. A chat that
   * is no longer a sub-chat never reaches that code again, so its round stays
   * `ended_at IS NULL` for ever.
   *
   * `TabStore.delete` already closes the rounds of the children it orphans,
   * and that is the right place for the common case. This is the backstop, for
   * two reasons that are both real:
   *
   *   · ITS OWN COMMENT NAMES THREE DOORS — the tab delete, the workspace
   *     delete looping over tabs, and AppRegistry dropping a tab whose last
   *     pane went away — and says that three hand-written copies of one rule
   *     is how two of them end up disagreeing. A door that forgets leaves a
   *     round open and nothing notices.
   *
   *   · A FIX DOES NOT REPAIR THE ROWS THAT PROVOKED IT. The delete-path fix
   *     was written against a round that had been open 945 hours. That round
   *     is still open — 46 days when this was written — because the fix only
   *     runs on future deletions. One sweep settles it and every other like it.
   *
   * Marked delivered as well as ended, for the reason the delete path gives:
   * there is nobody left to deliver to, and an undelivered round is what the
   * delivery sweep looks for every minute. Any report already written stays on
   * the row; what ends is the claim that somebody is waiting for it.
   *
   * `spawned_by IS NULL` counts as gone, and so does a `spawned_by` naming a
   * tab that no longer exists — the two shapes an orphan comes in, since there
   * is no foreign key by design (migrations v27).
   */
  closeOrphaned(at: number = Date.now()): number {
    return this.db
      .prepare(
        `UPDATE spawn_rounds SET ended_at = ?, delivered_at = COALESCE(delivered_at, ?)
          WHERE ended_at IS NULL
            AND tab_id IN (
              SELECT t.id FROM tabs t
               WHERE t.spawned_by IS NULL
                  OR NOT EXISTS (SELECT 1 FROM tabs p WHERE p.id = t.spawned_by)
            )`,
      )
      .run(at, at).changes;
  }

  close(tabId: string, at: number, write?: SpawnReportWrite | null): boolean {
    const open = this.openRound(tabId);
    if (!open) return false;
    this.db
      .prepare(
        `UPDATE spawn_rounds
            SET ended_at = ?,
                report = COALESCE(?, report),
                report_state = COALESCE(?, report_state),
                artifacts = COALESCE(?, artifacts)
          WHERE id = ?`,
      )
      .run(
        at,
        write?.report ?? null,
        write?.state ?? null,
        // COALESCE throughout so a later write cannot ERASE what an earlier one
        // found. The report lands asynchronously, after the round is closed by
        // the turn-end — see `writeResult`.
        write?.artifacts?.length ? JSON.stringify(write.artifacts) : null,
        open.id,
      );
    return true;
  }

  /**
   * UNDO THE MOST RECENT CLOSE — the job was not over after all.
   *
   * The counterpart to `reviveChat`, and it has to exist for the same reason:
   * retiring a worker mid-job and closing its round are one mistake, so undoing
   * one without the other leaves a worse state than either. With the round shut
   * and none open, the work it went on to do belonged to NOTHING — `close` had
   * nothing to close, and `writeResult` (which finds the most recently ENDED
   * round) attached the new summary to the round that had already reported,
   * overwriting the card that was there and drawing no new one. The second half
   * of the job vanished into the first.
   *
   * REOPENS RATHER THAN OPENING A NEW ONE, because it was one job. The user
   * asked for it once; a log that grows a second pair of cards because the
   * server changed its mind about when the work ended is reporting on our
   * bookkeeping, not on their worker. A genuinely NEW job still opens a new
   * round — that arrives as a user message, through `open` (TabActivity).
   *
   * The premature REPORT goes with it: it was generated over an unfinished
   * transcript, and the real one lands at the real end. The ARTIFACTS stay —
   * they are a regex over work that actually happened, and a published url does
   * not stop existing because the job turned out to have more in it.
   *
   * Stamps `reopened_at`, and that stamp is load-bearing: the report gate
   * rate-limits by "did this round begin after the last attempt", and a reopened
   * round's `started_at` is always BEFORE the attempt whose result this just
   * discarded. Without it the real end of the job read as a retry of the
   * premature one, the gate refused it inside the half hour, and the round
   * closed with no result at all — invisible to the delivery queue, so the
   * parent heard nothing until a restart's recovery sweep found it. Measured
   * live: four children, 5h42m–7h51m late, every one of them a turn started by
   * a background-task notification after the settle had already closed it.
   *
   * Does nothing when a round is already open (there is no mistake to undo) or
   * when this child has never had one.
   *
   * ── AND NOTHING WHEN THE RESULT WAS ALREADY DELIVERED ────────────────────
   *
   * The whole premise of a reopen is "we closed this job too early". A round
   * whose report has REACHED THE PARENT refutes that premise: the parent has
   * read it and acted on it, possibly by merging the work. Reopening it anyway
   * clears `delivered_at`, so the next close delivered the same job a second
   * time as if it were new — and an orchestrator that acts on a result it has
   * already acted on does the follow-up work twice. Five rounds in this
   * install carry `reopened_at`.
   *
   * So a delivered round is left closed and a NEW round is opened instead,
   * which is what a turn after a delivered result actually is: the next job.
   */
  reopen(tabId: string, at: number = Date.now()): boolean {
    if (this.openRound(tabId)) return false;
    const last = this.db
      .prepare(
        `SELECT ${COLUMNS} FROM spawn_rounds
          WHERE tab_id = ? AND ended_at IS NOT NULL
          ORDER BY ended_at DESC, started_at DESC LIMIT 1`,
      )
      .get(tabId) as RawRound | undefined;
    if (!last) return false;
    if (last.delivered_at !== null) return this.open(tabId, at) !== null;
    this.db
      .prepare(
        `UPDATE spawn_rounds SET ended_at = NULL, report = NULL, report_state = NULL,
            delivered_at = NULL, reopened_at = ? WHERE id = ?`,
      )
      .run(at, last.id);
    return true;
  }

  /**
   * Attach a result to a captured closure (or the latest for synchronous callers).
   *
   * The report is generated by a model call that takes up to thirty seconds, and
   * the round is closed synchronously at turn-end — so by the time there are
   * sentences to write, the round they describe is already closed. This is how
   * they find each other again: async callers pass the captured id and end stamp.
   * A reopened or reclosed round rejects the stale write. `close` does not wait: retirement
   * must never sit behind a model.
   *
   * ── AND A ROUND THE PARENT HAS ALREADY BEEN TOLD ABOUT IS CLOSED TO IT ───
   *
   * `delivered_at IS NULL` is the last clause, and it is about honesty rather
   * than races. The ordinary order is close → summarise → deliver, so this
   * costs the normal path nothing. What it stops is the LATE summary: a round
   * that ran past `RESULT_GRACE_MS` is delivered as "(no report)" and stamped
   * `failed`, and a generation landing afterwards used to overwrite that with
   * `ok` and sentences — leaving the card reading "done", with a summary, that
   * the parent was told did not exist. One worker, described two opposite
   * ways, which is the contradiction the `failed` stamp exists to remove.
   *
   * The late sentences are dropped, not shown. They are still in the
   * transcript, and a card that agrees with the message is worth more than a
   * card that is first to speak.
   */
  writeResult(tabId: string, write: SpawnReportWrite, closure?: SpawnRound): boolean {
    const last = closure ?? this.lastEnded(tabId);
    if (!last) return false;
    const result = this.db
      .prepare(
        `UPDATE spawn_rounds SET report = ?, report_state = ?,
            artifacts = COALESCE(?, artifacts)
          WHERE id = ? AND tab_id = ? AND ended_at = ? AND delivered_at IS NULL`,
      )
      .run(
        write.report,
        write.state,
        write.artifacts?.length ? JSON.stringify(write.artifacts) : null,
        last.id,
        tabId,
        last.ended_at,
      );
    return result.changes > 0;
  }

  /**
   * The round that ended MOST RECENTLY, or null.
   *
   * The one a result belongs to: rounds are closed synchronously at the end of
   * the work and the summary arrives up to thirty seconds later, so "the round
   * being reported on" is always a closed one. Shared by `writeResult`, which
   * attaches the sentences, and by the report gate, which needs the round's
   * START to tell a new job from a retry.
   */
  lastEnded(tabId: string): SpawnRound | null {
    const r = this.db
      .prepare(
        `SELECT ${COLUMNS} FROM spawn_rounds
          WHERE tab_id = ? AND ended_at IS NOT NULL
          ORDER BY ended_at DESC, started_at DESC LIMIT 1`,
      )
      .get(tabId) as RawRound | undefined;
    return r ? toRound(r) : null;
  }

  /** The round currently running for this child, or null. */
  openRound(tabId: string): SpawnRound | null {
    const r = this.db
      .prepare(
        `SELECT ${COLUMNS} FROM spawn_rounds
          WHERE tab_id = ? AND ended_at IS NULL ORDER BY started_at DESC LIMIT 1`,
      )
      .get(tabId) as RawRound | undefined;
    return r ? toRound(r) : null;
  }

  /** Every round this child has had, oldest first. */
  listByTab(tabId: string): SpawnRound[] {
    const rows = this.db
      .prepare(`SELECT ${COLUMNS} FROM spawn_rounds WHERE tab_id = ? ORDER BY started_at ASC`)
      .all(tabId) as RawRound[];
    return rows.map(toRound);
  }

  /**
   * Rounds of `parentTabId`'s children whose RESULT IS WAITING to be delivered.
   *
   * Finished (`ended_at`), carrying something to say, and never delivered. The
   * "something to say" clause is `report IS NOT NULL OR report_state IS NOT
   * NULL` and it is what keeps the queue honest: a round can close with neither
   * while its summary is still being generated, and delivering that as an empty
   * section would race the sentences that land seconds later.
   *
   * ─── BUT NOT FOREVER ────────────────────────────────────────────────────
   * `orphanedBefore` is the other half of that clause. A round that closed
   * before it and STILL has no result is not waiting for anything — the
   * generator ran (or was never reached) and wrote nothing — and leaving it out
   * of the queue means the parent is never told the worker finished. That was
   * the shape of a 7h51m-late delivery: the round closed, the report gate
   * declined, nothing was written, and the only thing that ever found it again
   * was a restart. An orchestrator whose only wake signal is this message
   * cannot afford "eventually"; it is owed "finished, no summary" now.
   *
   * Oldest first, because that is the order the parent's message lists them in
   * and the order a reader expects a batch to have happened in.
   */
  undeliveredByParent(parentTabId: string, orphanedBefore?: number): SpawnRound[] {
    const rows = this.db
      .prepare(
        `SELECT ${R_COLUMNS}
           FROM spawn_rounds r JOIN tabs t ON t.id = r.tab_id
          WHERE t.spawned_by = ? AND ${PENDING_CLAUSE}
          ORDER BY r.ended_at ASC, r.started_at ASC`,
      )
      .all(parentTabId, orphanedBefore ?? null) as RawRound[];
    return rows.map(toRound);
  }

  /**
   * Every parent with at least one round `undeliveredByParent` would return —
   * the whole queue in one query rather than a scan of every tab. The SAME
   * clause, so the sweep cannot skip a parent the flush would have served.
   */
  parentsWithUndelivered(orphanedBefore?: number): string[] {
    return (
      this.db
        .prepare(
          `SELECT DISTINCT t.spawned_by AS parent_id
             FROM spawn_rounds r JOIN tabs t ON t.id = r.tab_id
            WHERE t.spawned_by IS NOT NULL AND ${PENDING_CLAUSE}`,
        )
        .all(orphanedBefore ?? null) as Array<{ parent_id: string }>
    ).map((r) => r.parent_id);
  }

  /**
   * When each of `parentTabId`'s children that is STILL MID-ROUND started.
   *
   * The batch barrier's input: a sibling that just finished waits on the ones
   * still working rather than sending a message of its own — but only on those
   * from the SAME fan-out, which the caller decides from these start times (see
   * `BATCH_SPAWN_WINDOW_MS`). An open round is the right signal and a pane's
   * `status` is not — the round spans the whole job (a worker pausing between
   * two turns is not finished), which is the distinction `JOB_SETTLE_MS`
   * exists to draw.
   *
   * NOT A LIVENESS CHECK, and the caller must not treat it as one: a worker
   * whose runner died mid-round leaves its round open forever, so a barrier
   * built on this alone would hold its siblings' reports for good. The hold is
   * bounded in time for exactly that case — see `BATCH_MAX_HOLD_MS`.
   */
  /**
   * Every still-running child of this parent, with the two facts the delivery
   * barrier needs: when its round started, and which parent TURN dispatched
   * it. The turn is the real answer to "same fan-out?"; the start is the
   * fallback for rounds that predate the column.
   */
  openRoundsByParent(parentTabId: string): Array<{ startedAt: number; parentTurn: number | null }> {
    return this.db
      .prepare(
        `SELECT r.started_at AS startedAt, r.parent_turn AS parentTurn
             FROM spawn_rounds r JOIN tabs t ON t.id = r.tab_id
            WHERE t.spawned_by = ? AND t.id <> t.spawned_by AND r.ended_at IS NULL`,
      )
      .all(parentTabId) as Array<{ startedAt: number; parentTurn: number | null }>;
  }

  /**
   * Stamp these rounds delivered. Returns how many rows moved.
   *
   * Scoped to rows that are still NULL so a double call cannot re-stamp (and
   * cannot report a second success for the same work). The caller stamps BEFORE
   * it sends and reverts on refusal — see `undeliver` — because of the two ways
   * a non-transactional send can go wrong, delivering a batch twice is much the
   * worse one.
   */
  markDelivered(ids: readonly string[], at: number): number {
    if (ids.length === 0) return 0;
    const stmt = this.db.prepare(
      'UPDATE spawn_rounds SET delivered_at = ? WHERE id = ? AND delivered_at IS NULL',
    );
    return this.db.transaction(() => {
      let n = 0;
      for (const id of ids) n += stmt.run(at, id).changes;
      return n;
    })();
  }

  /**
   * SETTLED WITH NOBODY TO TELL — stamped delivered AND abandoned, together.
   *
   * The pair is the point. `delivered_at` takes the round out of the delivery
   * queue, which it has to be (the sweep retries unstamped rounds once a
   * minute, for ever); `abandoned_at` records that the parent never actually
   * read it, so `undeliverAbandoned` can hand it over if the parent comes
   * back. Before the second half existed, archiving a parent lost its
   * workers' results permanently.
   */
  markAbandoned(ids: readonly string[], at: number): number {
    if (ids.length === 0) return 0;
    const stmt = this.db.prepare(
      `UPDATE spawn_rounds SET delivered_at = COALESCE(delivered_at, ?), abandoned_at = ?
        WHERE id = ? AND abandoned_at IS NULL`,
    );
    return this.db.transaction(() => {
      let n = 0;
      for (const id of ids) n += stmt.run(at, at, id).changes;
      return n;
    })();
  }

  /**
   * THE PARENT CAME BACK — put its abandoned results back in the queue.
   *
   * Called when an archived chat is revived. Only rounds this code abandoned
   * are touched (`abandoned_at IS NOT NULL`), so a result the parent genuinely
   * read is never re-sent — the one failure this feature must not have.
   *
   * Returns how many went back, which is 0 for every chat that was archived
   * with nothing outstanding.
   */
  undeliverAbandoned(parentTabId: string): number {
    return this.db
      .prepare(
        `UPDATE spawn_rounds SET delivered_at = NULL, abandoned_at = NULL
          WHERE abandoned_at IS NOT NULL
            AND tab_id IN (
              SELECT id FROM tabs
               WHERE spawned_by = ?
                 -- EXCEPT A WORKER WHOSE DELIVERY IS OFF. Its rounds are
                 -- abandoned BY DESIGN, once each, as they land — not because
                 -- there was nobody to tell. Re-queueing them would hand a
                 -- revived parent every report --deliver=none exists to
                 -- suppress, in one go: for the standing triage agent that
                 -- asked for the mode, a day of "ignored X" at once.
                 AND COALESCE(spawn_deliver, '') != 'none'
            )`,
      )
      .run(parentTabId).changes;
  }

  /**
   * WRITE A VERDICT ON A ROUND THAT HAS NONE — by id, with no closure check.
   *
   * `writeResult` is for the summariser: it carries sentences and refuses a
   * round that has been reopened since. This is for the DELIVERY, which has
   * just told the parent `failed` about a round that said nothing, and has to
   * leave that same verdict where every card reads it. Without it the message
   * said failed and the drawer said done, about one worker, at the same time —
   * and the reassuring one was on the thing you look at.
   *
   * Scoped to rounds that are still silent (`report_state IS NULL AND report IS
   * NULL`), so a late result that beat this write is never overwritten.
   */
  markStateIfSilent(ids: readonly string[], state: 'failed'): number {
    if (ids.length === 0) return 0;
    const stmt = this.db.prepare(
      `UPDATE spawn_rounds SET report_state = ?
        WHERE id = ? AND report_state IS NULL AND report IS NULL`,
    );
    return this.db.transaction(() => {
      let n = 0;
      for (const id of ids) n += stmt.run(state, id).changes;
      return n;
    })();
  }

  /**
   * Undo `markDelivered` — the send was refused, so it never arrived.
   *
   * SCOPED TO THE STAMP IT IS UNDOING (`at`), not a blanket clear by id. A bare
   * `delivered_at = NULL WHERE id = ?` would resurrect a round that had been
   * delivered for real at some earlier moment, re-sending a result the parent
   * already acted on — the one failure this feature must not have. Matching the
   * stamp makes the call an exact inverse of the write that preceded it, so it
   * can only ever undo its own work.
   */
  undeliver(ids: readonly string[], at: number): number {
    if (ids.length === 0) return 0;
    const stmt = this.db.prepare(
      'UPDATE spawn_rounds SET delivered_at = NULL WHERE id = ? AND delivered_at = ?',
    );
    return this.db.transaction(() => {
      let n = 0;
      for (const id of ids) n += stmt.run(id, at).changes;
      return n;
    })();
  }

  /**
   * Every round of every child of `parentTabId`, keyed by child.
   *
   * ONE query for a whole conversation rather than one per card: a parent with
   * thirty children is the case this exists for, and thirty round-trips to draw
   * one log is the shape of problem the corpus already solved once.
   */
  listByParent(parentTabId: string): Map<string, SpawnRound[]> {
    const rows = this.db
      .prepare(
        `SELECT ${R_COLUMNS}
           FROM spawn_rounds r JOIN tabs t ON t.id = r.tab_id
          WHERE t.spawned_by = ?
          ORDER BY r.started_at ASC`,
      )
      .all(parentTabId) as RawRound[];
    const out = new Map<string, SpawnRound[]>();
    for (const raw of rows) {
      const list = out.get(raw.tab_id) ?? [];
      list.push(toRound(raw));
      out.set(raw.tab_id, list);
    }
    return out;
  }
  /**
   * How many rounds this worker has had, including the one being reported.
   *
   * A round is one dispatch: the first brief, then one per send-back. So this
   * is the number of times a parent has asked this worker to do the work —
   * and nothing anywhere BOUNDS that. An adversarial review checked for a cap
   * and found none: open rounds are serialised (`openRound`) but successive
   * ones are unlimited, `MAX_QUEUED_SENDS` counts pending messages and never
   * fills on a sequential exchange, and retirement explicitly accommodates
   * revival.
   *
   * The count is surfaced in the delivery rather than enforced, because a
   * hard cap would break the long iteration this feature exists to enable.
   * What it removes is the excuse: an orchestrator cannot lose track of how
   * many times it has been round this loop when the number is in front of it.
   */
  roundCount(tabId: string): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS n FROM spawn_rounds WHERE tab_id = ?')
      .get(tabId) as { n: number } | undefined;
    return row?.n ?? 0;
  }
}
