// muxpad crons — the shared vocabulary for the server-owned scheduler
// (docs/plans/2026-08-14-muxpad-cron.md). Two things live here:
//
//   1. The wire shapes (`Cron`, `CronRun`) the API returns and the CLI/web
//      render, so the server and every client agree on one definition.
//   2. The in-transcript FIRE MARKER — the delimited block prepended to a
//      cron's injected prompt. The SERVER writes it and the CHAT CLIENT
//      renders it, so the two must agree byte-for-byte; a hand-kept second
//      copy of this grammar is exactly how a marker starts leaking into the
//      conversation as raw XML.
import { z } from 'zod';

/** Where a fire lands. `pane` = the warm session; `new-tab` = a clean room. */
export const CronTargetKindSchema = z.enum(['pane', 'new-tab']);
export type CronTargetKind = z.infer<typeof CronTargetKindSchema>;

/** What to do about fires that came due while the server was down. */
export const CronCatchupSchema = z.enum(['once', 'skip', 'all']);
export type CronCatchup = z.infer<typeof CronCatchupSchema>;

/** What to do when this cron's PREVIOUS fire is still outstanding. */
export const CronOverlapSchema = z.enum(['skip', 'queue']);
export type CronOverlap = z.infer<typeof CronOverlapSchema>;

/** Pane mode only: what to do when the pane's context window is nearly full. */
export const CronOnContextSchema = z.enum(['fire', 'compact-first', 'rotate', 'skip']);
export type CronOnContext = z.infer<typeof CronOnContextSchema>;

export const CronSchema = z.object({
  id: z.string(),
  // team-muxpad: who owns this row (users.id; null = team-shared) and whether
  // the team can see it. Optional so an upstream server's rows still parse.
  owner_id: z.string().nullable().optional(),
  visibility: z.enum(['team', 'private']).optional(),
  name: z.string(),
  /** Five-field cron expression (a friendly grammar compiles down to this). */
  schedule: z.string(),
  /** IANA zone, e.g. 'America/Los_Angeles'. Never a UTC offset. */
  tz: z.string(),
  prompt: z.string(),
  target_kind: CronTargetKindSchema,
  target_pane: z.string().nullable(),
  workspace_id: z.string().nullable(),
  cwd: z.string().nullable(),
  model: z.string().nullable(),
  backend: z.string().nullable(),
  /** Agent mode for a new-tab fire ('chat' by default — a scheduled job's
   *  report wants terse and result-first). Ignored for a pane target, where
   *  the fire inherits the pane's live session and its existing mode.
   *
   *  Free text, read through `coerceAgentMode` at fire time: these rows were
   *  deliberately left un-migrated by the chat/agent rename, so a schedule
   *  written before it still says 'do'/'deep' and still means the same thing. */
  mode: z.string().nullable(),
  enabled: z.boolean(),
  /** DEAD. Was "the agent's reply is plumbing too", defaulting to false — see
   *  migration 44 for why the default was the bug and `speak` is the replacement.
   *  Kept so a row written before the change still parses. */
  fold: z.boolean().default(false),
  /** DEAD, like `fold` beside it. Both were flags on the SCHEDULE answering a
   *  question that belongs to the fire — see `muxpad say`. */
  speak: z.boolean().default(false),
  /** The card this job writes, if any — see CronMarker.card. A fire that
   *  updated it and said nothing renders nothing in the conversation. */
  card: z.string().nullable().default(null),
  /**
   * WHERE THIS JOB'S RESULT GOES — a chat (tab) id, or null.
   *
   * A cron has always said where it RUNS. It has never said where its OUTPUT
   * belongs, and the two are different questions the moment a job runs in a
   * fresh, disposable worker: `opening-review` fired every morning from 21 to
   * 29 October, logged `sent` every time, and talked to nobody, because its
   * prose stayed in a chat that was then deleted.
   *
   * Resolved to a live pane at SEND time, which is the other half of the fix:
   * two watchers currently forward their own results with a pane id frozen
   * into their prompt text, so the destination is only correct until that pane
   * is replaced.
   *
   * Null means exactly today's behaviour — whatever the worker says stays in
   * the worker's own chat. There is deliberately no default: routing every
   * cron's final prose somewhere is what turns a "no change" watcher into a
   * daily message, and silence is a feature of this scheduler.
   */
  result_tab: z.string().nullable().default(null),
  /**
   * Fire ONCE, then retire.
   *
   * Set explicitly (`--once`) or inferred at creation from a DATED expression —
   * one naming both a month and a day-of-month, which has always been this
   * product's idiom for "do this once" because there was no other way to say
   * it. The old advice was to delete the row by hand afterwards; measured
   * compliance with that was zero, and two live reminders were sitting armed
   * for 2027 as a result.
   */
  once: z.boolean(),
  /**
   * A shell command the SERVER runs at each due slot. The fire happens only
   * when its output has CHANGED since the last run; `watch_hash` is what it
   * hashed to then.
   *
   * The alternative, measured on this machine, is a prompt that says "say
   * nothing unless X changed" and an agent turn burned every interval to
   * discover that nothing did — plus a watcher that stays quiet only as long
   * as the model stays disciplined. A change detector is not a judgement
   * call, so it does not belong to the model.
   */
  watch_cmd: z.string().nullable().default(null),
  watch_hash: z.string().nullable().default(null),
  catchup: CronCatchupSchema,
  overlap: CronOverlapSchema,
  on_context: CronOnContextSchema,
  quiet_mins: z.number().int().nonnegative(),
  /** new-tab only: how many of this cron's tabs may be open at once. */
  max_open: z.number().int().positive(),
  /** new-tab only: close the spawned tab when its turn finishes cleanly. */
  close_when_done: z.boolean(),
  /** Deterministic per-cron offset (ms) folded into `next_due_at`, so N daily
   *  crons don't stampede at :00. Derived from the id, never random. */
  jitter_ms: z.number().int().nonnegative(),
  /** When it will ACTUALLY fire next — nominal slot + jitter. Every surface
   *  shows this, never the nominal time. */
  next_due_at: z.number(),
  last_fire_at: z.number().nullable(),
  last_status: z.string().nullable(),
  fail_streak: z.number().int().nonnegative(),
  created_at: z.number(),
});
export type Cron = z.infer<typeof CronSchema>;

export const CronRunSchema = z.object({
  id: z.string(),
  cron_id: z.string(),
  due_at: z.number(),
  fired_at: z.number(),
  target_pane: z.string().nullable(),
  target_tab: z.string().nullable(),
  /** VERBATIM from submitSend where one happened (`sent` | `queued` |
   *  `rejected`), else our own verdict (`skipped` | `missed` | `error`). */
  outcome: z.string(),
  detail: z.string().nullable(),
  /**
   * What this fire asked to have delivered — the text it spoke with
   * `muxpad say` — or null for the overwhelmingly common case of a fire that
   * had nothing to report.
   *
   * Null is not a failure. A watcher that checks something every weekday
   * should say nothing on the days nothing happened, and that is what null
   * records: not "we lost it", but "there was nothing".
   */
  result: z.string().nullable().default(null),
  /**
   * THE RECEIPT, and the reason this feature is not just forwarding.
   *
   * Stamped once a send has been ACCEPTED by the destination — a different
   * fact from "the turn ended", which is all a run row has ever carried.
   * `result IS NOT NULL AND delivered_at IS NULL` is the outbox: a result that
   * could not be handed over stays there and makes the run FAIL, rather than
   * logging `sent` at a reader that does not exist.
   */
  delivered_at: z.number().nullable().default(null),
});
export type CronRun = z.infer<typeof CronRunSchema>;

// ── The in-transcript fire marker ───────────────────────────────────────────

export interface CronMarker {
  /** Cron id — the durable handle the overlap check matches on. */
  id: string;
  name: string;
  /** Epoch ms of the slot this fire is FOR (not when it was delivered). */
  at: number | null;
  /** Fires collapsed into this one by `catchup=once`. 0 for a normal fire. */
  missed: number;
  /**
   * THE CARD THIS JOB WRITES — and therefore where its output GOES.
   *
   * A cron already said where it RUNS (`target_kind`, `target_pane`). It could
   * not say where its output belongs, so that fact was being encoded with a
   * rendering flag, which is why the flag kept needing re-explaining: the
   * author was asked to reason about transcript rendering when what they know
   * is "this job's output is the `market` card".
   *
   * With this declared the rule writes itself. A fire that updated its card and
   * said nothing has nothing to tell the CONVERSATION, so it renders nothing at
   * all — no chip, no fold. The card's own freshness rail is the liveness
   * signal, attached to the thing it is about rather than six screens up the
   * log. And anything the agent actually says breaks the silence and brings the
   * chip back, which covers the case the audit trail exists for: the fire that
   * broke is the one that speaks.
   */
  card?: string;
}

const CRON_OPEN = /^\s*<muxpad-cron\b([^>]*)>([\s\S]*?)<\/muxpad-cron>\s*/;

function attr(attrs: string, name: string): string | null {
  const m = attrs.match(new RegExp(`\\b${name}="([^"]*)"`));
  return m ? (m[1] as string) : null;
}

/**
 * Wrap a cron's prompt with its fire marker. The block is a real instruction
 * to the agent (it says where the message came from) AND the render hook the
 * chat client keys on — one string, so the two can't drift.
 */
export function renderCronMarker(marker: CronMarker, prompt: string): string {
  const missed = marker.missed > 0 ? ` missed="${marker.missed}"` : '';
  const at = marker.at !== null ? ` at="${marker.at}"` : '';
  // Stamped per fire, like `fold`. A card added to a schedule later does not
  // retroactively silence the fires that were conversational at the time —
  // which is right: they were.
  const card = marker.card ? ` card="${marker.card}"` : '';
  const note =
    marker.missed > 0
      ? `Delivered by the muxpad cron "${marker.name}" — a scheduled job, not a human. ${marker.missed} earlier fire(s) were missed while muxpad was offline and are collapsed into this one.`
      : `Delivered by the muxpad cron "${marker.name}" — a scheduled job, not a human.`;
  return `<muxpad-cron id="${marker.id}" name="${marker.name}"${at}${missed}${card}>\n${note}\n</muxpad-cron>\n\n${prompt}`;
}

/**
 * Split a delivered cron message back into its marker and the prompt the user
 * actually wrote. Returns null for ordinary text — including text that merely
 * MENTIONS the tag somewhere in the middle, since only a leading block is a
 * marker we produced.
 */
export function parseCronMarker(text: string): { marker: CronMarker; body: string } | null {
  const m = text.match(CRON_OPEN);
  if (!m) return null;
  const attrs = m[1] ?? '';
  const id = attr(attrs, 'id');
  const name = attr(attrs, 'name');
  if (!id || !name) return null;
  const atRaw = attr(attrs, 'at');
  const missedRaw = attr(attrs, 'missed');
  const at = atRaw !== null && /^\d+$/.test(atRaw) ? Number(atRaw) : null;
  const missed = missedRaw !== null && /^\d+$/.test(missedRaw) ? Number(missedRaw) : 0;
  const card = attr(attrs, 'card');
  return {
    marker: {
      id,
      name,
      at,
      missed,
      ...(card ? { card } : {}),
    },
    body: text.slice(m[0].length),
  };
}

/** Does this queued/injected message belong to `cronId`? The overlap check's
 *  predicate — matched on the DURABLE id, never the (renameable) name. */
export function messageIsFromCron(text: string, cronId: string): boolean {
  return parseCronMarker(text)?.marker.id === cronId;
}
