/**
 * THE JOIN — a finished sub-chat's result, delivered into its parent's chat.
 *
 * A child finishing has never resumed its parent. The report landed on the
 * child's row, the parent's row went bold, and the parent's AGENT learned
 * nothing: to find out, it had to be holding a background `muxpad agent wait`
 * per child, with the right pane id and the exit code checked. Measured on the
 * live database: 114 of 192 tabs are sub-chats, 104 of them belong to three
 * orchestrators (fan-outs of 16, 23 and 65) — and 20 of 105 children that
 * retired `delivered` delivered no report at all.
 *
 * So the server delivers it, as a real message into the parent's conversation.
 * The server is the right author for exactly the reason the hands-off design
 * worried about: a worker that CRASHED never reaches a reporting step, and that
 * is precisely when the parent most needs telling. `agent wait` cannot cover
 * that case; a retirement hook can.
 *
 * ── WHY A MARKER AND NOT PLAIN TEXT ────────────────────────────────────────
 * The same two jobs `renderCronMarker` does, and this follows its shape so the
 * two cannot drift:
 *
 *   TO THE AGENT   the block is a real instruction. It says the message came
 *                  from muxpad rather than from a person, which an orchestrator
 *                  needs in order to know it is reading a result rather than
 *                  being asked a question.
 *   TO THE CLIENT  it is the render hook. A delivery is drawn as a report card,
 *                  not as a user bubble — a human never typed it.
 *
 * And to the SERVER it is the third thing, which is why `isMachineMessage`
 * lives here: `lastHumanSendAt` gates push suppression and a cron's
 * `quiet_mins`, both of which ask "is a person typing right now". A batch of
 * reports landing is not a person, and counting it as one would suppress the
 * notification for the very turn the user is waiting on.
 */

import { parseCronMarker } from './cron.js';
import { parseTaskMarker } from './task-marker.js';

/** One child's result, as it goes into the parent's message. */
export interface SpawnDeliveryEntry {
  /** The child's TAB id — the durable handle, stable across pane respawns. */
  tabId: string;
  /** The child's name, for the human reading the card. */
  name: string;
  /** `ok` | `crashed` | `awaiting` | `none` | `failed`, or null if never set. */
  state: string | null;
  /** The report text. Null for a child that stopped without producing one. */
  report: string | null;
  /** Published urls the child produced. */
  artifacts?: string[];
  /**
   * How many times this worker has been asked to do the work — the first
   * brief plus every send-back since.
   *
   * Surfaced, not enforced. Nothing in muxpad bounds this loop (verified: no
   * round cap, and the queue limit counts pending messages so a sequential
   * exchange never reaches it), and a hard cap would break the long iteration
   * the feature exists to enable. What a count removes is the excuse — an
   * orchestrator cannot lose track of how many times it has been round a loop
   * when the number is in front of it.
   */
  rounds?: number;
  /**
   * THE CHILD'S OWN TASK, when it still has an open one.
   *
   * ─── A GENERATED SUMMARY MAY NOT OUTRANK A RECORDED FACT ─────────────────
   * Reported from a live run: the delivery for one worker read "Show HN run
   * complete, report published, task marked done" while the task was OPEN with
   * a next step recorded and `run.lock` held by a live PID. The parent nearly
   * relayed that completion to the user.
   *
   * The summary is written by a model reading a transcript, so it can say
   * anything; the task is written by the worker itself through `muxpad task`,
   * so it is a statement of record. When they disagree the record wins, and
   * the delivery says so in its own voice rather than hoping the reader
   * notices the contradiction.
   *
   * Absent for a worker with no open task, which is the ordinary case and
   * renders exactly as it did before this existed.
   */
  openTask?: { nextStep: string | null };
  /**
   * Where the FULL report was written, when it was too long to inline.
   *
   * The inline text is a preview in that case; this is the whole thing. A
   * parent reviewing work needs all of it — truncation is exactly the wrong
   * economy for the one message whose job is to be acted on — but a 65-way
   * fan-out of unabridged reports is a context window, not a message. A file
   * is both: small to mention, complete to read.
   */
  reportPath?: string;
  /**
   * The child's agent PANE — the handle `muxpad agent send` takes.
   *
   * Without it the parent could read a result and not act on it: the message
   * carried tab ids, and sending a worker back needs a pane. So the one thing
   * an orchestrator most needs after reading a report — "go and fix this" —
   * required a lookup it had no reason to know how to do, and the path of
   * least resistance was to hand the whole thing to the human instead.
   */
  paneId?: string;
}

export interface SpawnDeliveryMarker {
  /** How many children this message reports on. */
  count: number;
  /** Their tab ids, in the order the body lists them. */
  from: string[];
}

/**
 * `<muxpad-delivery>`, NOT `<muxpad-report>`.
 *
 * The directed-mention round trip (web/src/lib/chat-mention.ts) already owns
 * `<muxpad-report>` for a different thing — one chat answering another — and
 * its parser is TOLERANT BY CONSTRUCTION: it requires only a leading tag, so a
 * batch of sub-chat reports matched it and would have rendered as "a report
 * from t1,t2". Two features sharing a tag name is a trap whichever way the
 * ordering happens to fall today.
 */
const REPORT_OPEN = /^\s*<muxpad-delivery\b([^>]*)>([\s\S]*?)<\/muxpad-delivery>\s*/;

function attr(attrs: string, name: string): string | null {
  const m = attrs.match(new RegExp(`\\b${name}="([^"]*)"`));
  return m ? (m[1] as string) : null;
}

/**
 * TOTAL BODY BUDGET for the reports in one message, in characters.
 *
 * A 65-child fan-out is a real shape in this install, and 65 unabridged
 * reports is not a message — it is a context window. The budget is split
 * between the children rather than applied per child, so the message has a
 * ceiling no fan-out size can breach.
 */
export const DELIVERY_BODY_BUDGET = 24_000;
/** No child's report is cut below this, however many siblings there are. */
export const DELIVERY_MIN_PER_CHILD = 240;
/**
 * …and none gets more than this inline, even when it is the only one.
 *
 * NOT a limit on what the parent can read — see `reportPath`. A report longer
 * than this is written to a file in full and the path travels with it, so the
 * message stays a message and nothing is lost. Before that existed this cap
 * was a hard ceiling on a worker's output: a 6,000-character code review
 * arrived as its first 1,200 characters, cut mid-word, and the parent
 * reviewed a fragment while believing it had the report.
 */
export const DELIVERY_MAX_PER_CHILD = 1_200;

/** Per-child character budget for `n` children. */
export function perChildBudget(n: number): number {
  if (n <= 0) return DELIVERY_MAX_PER_CHILD;
  const share = Math.floor(DELIVERY_BODY_BUDGET / n);
  return Math.min(DELIVERY_MAX_PER_CHILD, Math.max(DELIVERY_MIN_PER_CHILD, share));
}

function clip(text: string, budget: number): string {
  const t = text.trim();
  if (t.length <= budget) return t;
  // Cut on a word so the tail is not half a token, and SAY it was cut — a
  // silently truncated report reads as a worker that stopped mid-sentence.
  const head = t.slice(0, budget);
  const sp = head.lastIndexOf(' ');
  return `${(sp > budget * 0.6 ? head.slice(0, sp) : head).trimEnd()}… [report truncated]`;
}

/**
 * "You have been round this loop N times."
 *
 * Silent for the first two, which are ordinary: a brief and one correction is
 * the loop working. From the third it says so, and from the fifth it says to
 * stop — the point at which "not converging" has stopped being a risk and
 * become an observation.
 */
function roundNote(rounds: number | undefined): string {
  if (!rounds || rounds < 3) return '';
  if (rounds >= 5)
    return `\n\nYou have sent this worker back ${rounds - 1} times and it is not converging. Stop iterating and bring it to the person, with what you have and what is still wrong.`;
  return `\n\nThis is attempt ${rounds} for this worker. If the next one does not land it, take it to the person rather than going round again.`;
}

/** `ok` is the uninteresting case and says nothing a reader needs. */
function stateNote(state: string | null): string {
  if (!state || state === 'ok') return '';
  if (state === 'crashed') return ' — CRASHED, this is muxpad reporting, not the worker';
  if (state === 'awaiting') return ' — stopped to ask a question';
  if (state === 'failed') return ' — muxpad could not summarise this one';
  if (state === 'none') return ' — produced no report';
  return ` — ${state}`;
}

/**
 * Render a batch of finished children as one message for the parent.
 *
 * ONE message for a batch, never one per child: a 23-way fan-out landing as 23
 * separate sends is 23 turns, and the orchestrator wanted the join, not a
 * drip. The batch barrier that decides WHEN this is called lives server-side
 * (chat/report-delivery.ts); this only knows how to say it.
 */
/**
 * THE RECORD, PLACED DIRECTLY UNDER THE SUMMARY THAT MAY CONTRADICT IT.
 *
 * A worker's report is generated by a model reading a transcript; its task is
 * written by the worker itself through `muxpad task`. One is a description,
 * the other is a statement of record, and when a delivery said "run complete,
 * task marked done" over a task that was still open — with a next step
 * recorded and a lock held by a live process — the parent nearly relayed the
 * completion to the user.
 *
 * So the note sits immediately after the report text rather than in a footer:
 * the contradiction has to be unmissable at the point it is read, by a parent
 * that is about to decide whether the job is finished.
 *
 * Deliberately NOT a suppression of the summary. Editing a worker's own words
 * would hide what it believes, which is exactly what a reviewer needs to see
 * when it is wrong.
 */
function openTaskNote(open: { nextStep: string | null } | undefined): string {
  if (!open) return '';
  const next = open.nextStep?.trim();
  return `\n\n**Its task is still OPEN** — whatever the summary above says, this worker has not recorded the job as done.${
    next ? ` Its own next step: ${next}` : ''
  }`;
}

export function renderSpawnDelivery(entries: readonly SpawnDeliveryEntry[]): string {
  const n = entries.length;
  const budget = perChildBudget(n);
  const ids = entries.map((e) => e.tabId).join(',');
  const subject = n === 1 ? 'sub-chat' : 'sub-chats';
  /**
   * ── THIS IS WORK TO REVIEW, NOT NEWS TO RELAY ──────────────────────────
   *
   * The note used to end "act on them, or carry on if nothing is needed",
   * which reads as permission to do nothing. The observed result: a parent
   * read the report, summarised it to the human, and ENDED ITS TURN — and
   * the human then sent it back with the correction the parent could have
   * made itself. "99% of the time I need to send it back to do something,
   * and an agent can surely do a better job at that than me."
   *
   * So the note names the loop instead, and the per-child line below carries
   * the handle that makes the loop possible.
   */
  const note = [
    `Delivered by muxpad: ${n} ${subject} you spawned ${n === 1 ? 'has' : 'have'} finished.`,
    'This is muxpad reporting a result, not a human asking a question.',
    'You do not need to poll or wait for these.',
    'REVIEW each result against what you asked for before you say anything to the human:',
    'if it is incomplete, wrong, or not what you briefed, send that worker back with',
    'specific corrections using the command under its heading — it keeps its context,',
    'so you are resuming the job, not restarting it.',
    'Come back to the person when the work is right, or when it needs a decision only they can make.',
  ].join(' ');
  const body = entries
    .map((e) => {
      const head = `## ${e.name}${stateNote(e.state)}`;
      const full = e.report ?? '';
      const clipped = full.trim().length > budget;
      const text = e.report ? clip(e.report, budget) : '(no report)';
      // Only when it was actually cut: a path on a report you have read in
      // full is noise, and it would teach a parent to go and read the file
      // every time.
      const whole = clipped && e.reportPath ? `\n\nFull report: \`${e.reportPath}\`` : '';
      const links = e.artifacts?.length ? `\n\nArtifacts: ${e.artifacts.join(' ')}` : '';
      // The handle, under the result it belongs to — so "send it back" is one
      // line away from the thing being judged, not a lookup.
      //
      // A CRASHED worker has none, and is told so explicitly rather than
      // silently: its runner exhausted its restarts, so a send to it is
      // refused outright, and a parent that tried would spend a turn finding
      // that out. The alternative is named because "no handle" on its own
      // reads as "nothing to do here", which is not true — the work still
      // needs doing, by somebody new.
      const back = e.paneId
        ? `\n\nSend back: \`muxpad agent send ${e.paneId} "<what to change>"\``
        : e.state === 'crashed'
          ? '\n\nThis worker cannot be resumed — its agent died. Spawn a fresh one with `muxpad agent new` if the work still needs doing.'
          : '';
      return `${head}\n\n${text}${openTaskNote(e.openTask)}${whole}${links}${back}${roundNote(e.rounds)}`;
    })
    .join('\n\n');
  return `<muxpad-delivery count="${n}" from="${ids}">\n${note}\n</muxpad-delivery>\n\n${body}`;
}

/**
 * Split a delivered report message back into its marker and the body.
 *
 * Returns null for ordinary text, including text that merely MENTIONS the tag
 * somewhere in the middle — only a leading block is one we produced. Same rule,
 * and the same reason, as `parseCronMarker`.
 */
export function parseSpawnDelivery(
  text: string,
): { marker: SpawnDeliveryMarker; body: string } | null {
  const m = text.match(REPORT_OPEN);
  if (!m) return null;
  const attrs = m[1] ?? '';
  const countRaw = attr(attrs, 'count');
  if (countRaw === null || !/^\d+$/.test(countRaw)) return null;
  const from = (attr(attrs, 'from') ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  return { marker: { count: Number(countRaw), from }, body: text.slice(m[0].length) };
}

/**
 * Was this message written by MUXPAD rather than by a person?
 *
 * The predicate behind `lastHumanSendAt`, which asks one question — "is a human
 * typing into this chat right now" — and is read by two gates that both get the
 * wrong answer if a machine send counts:
 *
 *   PUSH SUPPRESSION   a turn answered within the suppress window of your own
 *                      send is a conversation you are watching, so it does not
 *                      buzz your phone. A fan-out landing at 3am is the exact
 *                      opposite, and counting it as your typing would mute the
 *                      one notification you were waiting for.
 *   CRON `quiet_mins`  "don't barge into a live conversation" — a report
 *                      arriving is not a live conversation, and deferring a due
 *                      cron behind one is a fire lost to bookkeeping.
 *
 * Both markers, in one place, because the list is the thing that gets forgotten:
 * `isHumanMessage` was `parseCronMarker(text) === null` and every new injected
 * message type after cron would have silently read as human.
 */
/**
 * Every muxpad-authored block that can arrive as a "message", by its LEADING
 * tag — the two below have no parser of their own and are matched here rather
 * than being left out of the one predicate that is supposed to know them all.
 *
 *   <muxpad-cron-result>  a schedule's result, delivered to the chat it was
 *                         addressed to (cron/result-delivery.ts)
 *   <muxpad-rebase>       the briefing handed to a rebased session
 *                         (chat/rebase.ts)
 *
 * Leading only, like every other parser here: text that merely MENTIONS a tag
 * mid-message is prose about muxpad, not a message from it.
 */
const BARE_MACHINE_TAGS = /^\s*<muxpad-(?:cron-result|rebase)\b/;

/**
 * THE ANTI-YIELD PROD, WHICH IS AS MACHINE-AUTHORED AS ANY TAG ABOVE.
 *
 * It opens `[muxpad autopilot — …]` rather than `<muxpad-…>`, because it is
 * addressed TO the agent and meant to be read as prose, so it was invisible
 * to every check here — and `isHumanMessage` is literally
 * `!isMachineMessage`, so the gate's own message counted as the owner
 * speaking. Three things followed, all wrong and all silent:
 *
 *   · `noteHumanForTasks` ran on it, and `settleAutopilotTasks` retired the
 *     autopilot task the gate had created ONE STATEMENT EARLIER — so the
 *     continuation budget and the movedSince anti-loop never governed an
 *     autopilot task at all, and the gate could prod fresh on every yield;
 *   · `lastHumanSendAt` moved, which is the "has a person engaged recently"
 *     signal the push gate reads;
 *   · `resetBudget` handed a fresh six to any task that WAS open.
 *
 * Matched on the bracket opener only, and anchored, under the same rule as
 * the tags: prose that merely quotes the mark is prose.
 */
const AUTOPILOT_PROD = /^\s*\[muxpad autopilot\b/;

export function isMachineMessage(text: string): boolean {
  return (
    parseCronMarker(text) !== null ||
    parseSpawnDelivery(text) !== null ||
    parseTaskMarker(text) !== null ||
    BARE_MACHINE_TAGS.test(text) ||
    AUTOPILOT_PROD.test(text)
  );
}
