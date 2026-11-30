/**
 * THE ANTI-YIELD GATE — what happens when a chat tries to hand the controls
 * back to the owner.
 *
 * ── THE PROBLEM, MEASURED ────────────────────────────────────────────────
 *
 * "The main chat is too fragile in the sense that all it takes is the harness
 * deciding it's done and calling the tool that tells me, and bam, work is
 * halted until I approve or answer a stupid question."
 *
 * muxpad already had an answer to this: `task-continue.ts`, a continuation
 * budget of six, an anti-loop that stops a circling task at two, wired at
 * turn end. It opens with `if (!task) return { continue: false }` — autonomy
 * had to be ASKED for by writing a task down. Measured on this install: six
 * tasks ever declared, across 2,434 chats, by four of them; eighteen
 * continuations spent across some 27,500 turns. The mechanism was sound and
 * effectively dead, because declaring a task is exactly the bookkeeping a
 * model skips when it believes it is nearly finished.
 *
 * So the gate replaces the opt-in with a judgement, and writes the task the
 * agent should have written — which makes every guard downstream (the budget,
 * the progress rule, the UI) work unchanged.
 *
 * ── IT IS AUTOPILOT, NOT A PILOT ─────────────────────────────────────────
 *
 * One way, and only at a YIELD. It never interrupts a working agent, never
 * escalates, never rings anybody: "this is an anti yield mechanism". The only
 * moment it has an opinion is the moment work would otherwise stop.
 *
 * And the standard does not move with where the owner is. Bolder at 3am was
 * offered and declined — "doesn't matter, this is like autopilot" — so the
 * same question gets the same answer whether he is at the keyboard or asleep.
 *
 * ── WHAT IT ASKS ITSELF ──────────────────────────────────────────────────
 *
 * Not "is this report any good". The question is his: "what is the owner's goal
 * here, and would he consider this done — or what would he answer this with,
 * or what follow-up clarification, proof, scale or capability would he ask
 * for?" That framing is the product, so it lives in `yieldPrompt` where a
 * test can hold it, not in a string somewhere.
 *
 * ── THE ONE RULE THAT IS NOT NEGOTIABLE ──────────────────────────────────
 *
 * Every unknown resolves to DELIVER. A model that errors, times out, returns
 * something unparseable, or simply has no view hands the turn to the owner,
 * because that is the behaviour muxpad had before this existed. The gate may
 * only ever make the cockpit *less* likely to stop; it must never be able to
 * trap work inside a chat.
 */
import type { ChatEvent } from '@muxpad/shared';
import type { Task } from './TaskStore.js';
import { CONTINUATION_LIMIT, type ContinueContext } from './task-continue.js';

/**
 * What the gate decided. `prod` is the message injected back into the chat —
 * the answer, the clarification, or the next instruction — in the gate's own
 * voice (see `YIELD_SPEAKER`), never in the owner's.
 */
export type YieldVerdict =
  | { kind: 'deliver'; why: string }
  | { kind: 'prod'; message: string; why: string };

/**
 * The gate speaks as ITSELF, never as the owner, and this is not only about
 * the chat's label.
 *
 * Every word the owner has ever typed is archived, and that archive is the
 * only record of what he actually wants — it is what a future version of this
 * gate learns "what would the owner answer" FROM. A machine that writes in his
 * voice poisons its own training data, quietly and irreversibly, and nothing
 * downstream could ever tell the two apart again.
 */
export const YIELD_SPEAKER = 'muxpad';

/** Everything the gate needs that is not the conversation itself. */
export interface YieldContext extends ContinueContext {
  /** The open task, if the chat (or a previous prod) declared one. */
  task: Task | null;
  /** Is this a sub-chat? Its parent is its reader; the gate leaves it alone. */
  spawned: boolean;
}

/**
 * The reasons to hand over that no judgement may overrule, in the order they
 * are checked. Returns the reason, or null when the gate is allowed an
 * opinion.
 *
 * These are deliberately the same conditions `shouldContinue` already stops
 * on, plus the two that are about the gate itself. They are hard because each
 * one means the chat is waiting for something only a person can supply, and
 * prodding there is muxpad talking over the answer it asked for.
 */
export function hardStop(ctx: YieldContext): string | null {
  if (ctx.spawned) return 'a sub-chat reports to its parent, not to the owner';
  if (ctx.stopped) return 'the turn was stopped';
  if (ctx.blocked) return 'the chat is waiting on a question it asked';
  if (ctx.turnFailed) return 'the turn ended in failure';
  if (ctx.queued > 0) return 'work is already queued';
  const task = ctx.task;
  if (task && task.state === 'open') {
    if (task.continuations >= CONTINUATION_LIMIT) return 'the continuation budget is spent';
    // A prod is EARNED by progress. `continued_from` holds the `updated_at`
    // the last one was spent against: unchanged means the chat went round the
    // same loop, and the second lap is where that stops.
    if (task.continued_from !== null && task.updated_at <= task.continued_from) {
      return 'nothing moved since the last prod';
    }
  }
  return null;
}

/**
 * IS THIS CHAT ASKING THE OWNER SOMETHING?
 *
 * The gate's worst failure, from the Investing chat: the agent ended with
 * "Stopping here — the question is yours and I've asked it twice", and the
 * gate prodded it anyway. The agent then answered the GATE, the task handed
 * it back again, and by the time the owner arrived the chat had driven itself
 * deeper into work he did not want — "why are you dealing with my taxes?
 * that's for another chat".
 *
 * `hardStop`'s `blocked` only catches a STRUCTURED question (the ask_user
 * tool). An agent that writes "I need you to tell me X" in prose is yielding
 * just as deliberately, and that prose is the common case by far.
 *
 * Deliberately liberal. A false positive costs one hand-over that might have
 * been a prod — which is the behaviour muxpad had before the gate existed. A
 * false negative talks over a direct question to the owner, which is the one
 * thing it must never do.
 */
const ASKS_OWNER =
  /\b(only you can|i need you to|need(s)? your (answer|call|decision|input)|your call|up to you|tell me (which|what|whether|the)|let me know|stopping here|waiting on you|can you (confirm|tell|decide)|which (do you|would you)|shall i)\b/i;

export function asksTheOwner(closing: string): boolean {
  const text = closing.trim();
  if (!text) return false;
  if (ASKS_OWNER.test(text)) return true;
  // A turn whose LAST line is a question is putting it to the reader. Only
  // the last — a question in the middle is usually rhetorical, or one the
  // chat went on to answer itself.
  const last =
    text
      .split('\n')
      .filter((l) => l.trim())
      .pop() ?? '';
  return last.trim().endsWith('?');
}

/**
 * DID HE ASK A QUESTION? Then the answer is the deliverable.
 *
 * From the gate's first day of real use, two of its prods:
 *
 *   he said "Status"            → prod: "Confirm the worker box is stopped, then
 *                                 dry-run card.py against the $30k…"
 *   he said "All good? You      → prod: "Add the model-release watchers for
 *   doing a good job hunting…"    the SDK repos, Hugging Face uploads…"
 *
 * He asked how things were going and the gate sent the chat off to do work.
 * That is the complaint in its purest form — "if I ask a question it can come
 * in after the answer with a stupid request" — and it is deterministic, so it
 * should never have been left to a model's judgement.
 *
 * An IMPERATIVE with a question mark is still work ("can you fix the bar?"),
 * so the opening verb is checked: a request to DO something is not this.
 */
const ASKING_VERBS =
  /^(fix|add|make|build|run|change|do|write|update|remove|delete|move|rename|implement|refactor|ship|push|commit|try|go|continue|carry on|finish|check|look|find|get|send|draft|set|turn|put|give)\b/i;
/** Short, information-shaped openers that carry no question mark at all. */
/**
 * English question word order: an auxiliary followed by its SUBJECT. An
 * imperative never has one, which is what separates "do we keep this?" from
 * "do the migration".
 */
const AUX_INVERSION =
  /^(do|does|did|is|are|was|were|should|shall|can|could|would|will|have|has|had|am)\s+(i|we|you|u|it|they|he|she|this|that|these|those|there|my|our|your)\b/i;
/**
 * A TAG QUESTION APPENDED TO A BRIEF IS NOT AN ENQUIRY.
 *
 * "…two paragraphs of context… does that make sense?" is him checking he was
 * understood, not asking for an answer instead of the work. A 400-character
 * length cutoff used to stand in for this and cost 28% of his real questions;
 * naming the construction costs none of them.
 */
/**
 * Matched at the sentence TAIL, which is where a tag question lives. Anchored
 * at the head it did the opposite of its job twice over: it missed the brief
 * it was written for (the tag is at the end, the sentence starts with
 * context) and it vetoed 45 of his real questions that merely OPEN with one
 * of these words — "ok so do we need the migration?" is an enquiry.
 */
const CONFIRMATORY =
  /(?:\b(?:does|do) (?:that|this|it) make sense|\bmakes? sense|\bsounds? (?:good|right)|(?:^|,\s*)(?:ok|okay|right|correct|agreed|clear|fair enough))\s*\?$/i;
/** A wh-opener short enough that the whole message is the question. */
const BARE_WH = /^(what|whats|what's|which|who|whos|who's|why|how|hows|how's)\b/i;
const STATUS_ASK = new RegExp(
  [
    // Unambiguous: nothing else in English opens this way.
    "^(tldr|tl;dr|where are we|how('s| is) it going|all good|any news",
    "|state of play|what('s| is) (the )?(status|state|latest))\\b",
    // AMBIGUOUS, AND THE OVERFIT THE CORPUS CAUGHT. `update`, `status`,
    // `progress`, `summary` and `recap` are all equally imperative openers:
    // "update the broker and then run the installer" was reading as a request
    // for a status report, which hands the gate over on a plain instruction.
    // A following DETERMINER means the word has an object and is therefore a
    // verb — "update the broker", "recap that thread". Without one it is him
    // asking — "status", "update me", "summary of the day".
    '|^(status|update|progress|summary|recap)\\b(?!\\s+(the|a|an|my|our|your|this|that|these|those|all|both|every|each)\\b)',
  ].join(''),
  'i',
);

export function ownerAskedAQuestion(ask: string): boolean {
  const text = ask.trim();
  if (!text) return false;
  if (STATUS_ASK.test(text)) return true;
  // ── A QUESTION ANYWHERE, NOT ONLY AT THE END ─────────────────────────────
  //
  // This was `text.endsWith('?')` behind a 400-character brief cutoff, and
  // measured against 959 interrogative messages of his it missed 268 — 28%.
  // The cause was structural rather than a missing word: he routinely pairs a
  // question with an instruction or appends an attachment path, so the
  // question is simply not the last thing in the message. Every one of these
  // was read as "he asked nothing", which is what lets the gate prod over a
  // question he actually asked:
  //
  //   "who's using the server? check stats for the last 7 days."
  //   "Are the US markets open right now? If yes: run the card script."
  //   "Is this the drain hole? /Users/…/attachments/d0c19b18.jpg"
  //
  // So each SENTENCE is judged, and one genuine enquiry anywhere is enough.
  // The brief cutoff goes with it: a long brief that ends in a real question
  // is still a question, and length was only ever a proxy for "no question
  // here" — which the per-sentence test answers directly.
  // ── A SHORT WH-QUESTION WITH NO QUESTION MARK ──────────────────────────
  // "What's new on slack", "WHICH ONE TO PICK", "Why patio AP off", "How's
  // today" — he drops the mark constantly, and each of these is unambiguous.
  // Kept SHORT and kept to {what, which, who, why, how} on purpose: `when`
  // and `where` open circumstantial clauses, and "when hovering over the
  // lights there's always an empty white box" is a BUG REPORT, not a
  // question. Length is the guard against a long narrative that merely
  // opens with one of these.
  if (text.length <= 80 && BARE_WH.test(text)) return true;
  for (const piece of text.split(/(?<=\?)\s+|(?<=[.!])\s+|\n+/)) {
    const sentence = piece.trim();
    if (!sentence.endsWith('?')) continue;
    if (CONFIRMATORY.test(sentence)) continue;
    // "Can you fix the bar?" is a request wearing a question mark. The
    // politeness comes off before the verb is read, or every polite
    // instruction reads as an enquiry — the gate's old failure in reverse.
    const bare = sentence.replace(/^\s*(please\s+)?(can|could|would|will)\s+(you|u)\s+/i, '');
    // …EXCEPT WHEN IT OFFERS A CHOICE. "Would you do shelf or rack mounted?"
    // strips to "do shelf or rack mounted?", whose first word is in
    // ASKING_VERBS, so a plain choice between two options read as an order to
    // build both. An "X or Y?" is him asking, whatever verb follows.
    if (/\bor\b/i.test(bare)) return true;
    // ── AUXILIARY INVERSION IS A QUESTION, NOT AN ORDER ──────────────────
    // "do we keep the per-workspace settings then?", "do i need to upgrade
    // tailscale?", "do u have full context?" — all real, all his, and all
    // read as imperatives because `do` heads ASKING_VERBS. An auxiliary
    // followed by a SUBJECT is English question word order; an imperative
    // never has a subject. That distinction is the whole rule.
    if (AUX_INVERSION.test(bare)) return true;
    if (ASKING_VERBS.test(bare)) continue;
    return true;
  }
  return false;
}

/**
 * IS THE CHAT PARKED ON SOMETHING THAT IS ALREADY RUNNING?
 *
 * Three tasks spent the ENTIRE budget of six this way, and their recorded
 * next steps say why: "2300/7200 cached answers validated", "1900/3580
 * validated", "Native accepted 9/600,225 votes". Long jobs, proceeding
 * normally, reporting progress — and the gate prodded each of them six times.
 * The anti-loop could not stop it, because progress WAS being recorded, which
 * is exactly what earns another continuation.
 *
 * A chat waiting on something it already started has not yielded in the sense
 * the gate exists for. It is not stuck; it is cooking. Six model calls and
 * six injected turns bought nothing.
 */
const WORK_IN_FLIGHT = new RegExp(
  [
    // ── (A) SOMETHING IS RUNNING RIGHT NOW ───────────────────────────────
    '\\b(is|are) running\\b|\\brunning in (the )?background\\b',
    '|\\bin[\\s-]progress\\b|\\bstill (running|working|waiting|going)\\b',
    '|\\bunder ?way\\b|\\bpid \\d+',
    // ── (B) SOMETHING ELSE WILL WAKE THE AGENT ───────────────────────────
    // The clearest statement that the next mover is not the agent.
    '|\\bwake[sd]? me\\b|\\bre-?invokes? me\\b|\\bwill report when\\b',
    '|\\bnothing to do until\\b',
    // ── (C) AN EXPLICIT WAIT — BUT NOT A SUBORDINATE "BEFORE" CLAUSE ─────
    // "Before waiting on the part number, look up the seal" is an ACTION
    // that mentions a wait, and it was the one false positive the corpus
    // found. The lookbehind is what separates the two.
    '|(?<!before )\\bwait(s|ing)? (for|on)\\b',
    // ── (D) A SCHEDULE OR WATCHER IS ARMED ───────────────────────────────
    // Any job noun may sit between the handle and the adjective: "background
    // wait (b3b12mw8h) armed", "halfday-close cron armed for 10:11 PT".
    '|\\b(wait|cron|watcher|timer|job)\\b[^.\\n]{0,40}?\\barmed\\b',
    // ── (E) DEFERRED UNTIL A JOB ENDS ────────────────────────────────────
    // "When the current batch finishes, check …". Note this deliberately
    // does NOT fire on "after the midnight restart" or "before handing
    // back": it needs a COMPLETION verb, not merely a time reference.
    // PRESENT/FUTURE ONLY. `finished`/`completed` were here and they say the
    // opposite of a wait: "after the build completed, run the tests" is an
    // ACTION, and it blocked continuations for as long as that next step
    // stood. Found by adversarial review.
    '|\\b(once|when|after) [^.\\n]{0,60}?\\b(finishes|completes|exits|lands)\\b',
  ].join(''),
  'i',
);

/**
 * A PROGRESS RATIO, WHICH NEEDS ARITHMETIC AND SO CANNOT BE A REGEX.
 *
 * "2300/7200 cached answers validated" is the real shape and it was matched
 * with a pattern — which also matched a DATE ("reconciliation for 11/27
 * complete") and a small fraction ("the 3/4 review is done"), both of which
 * then blocked continuations. Found by adversarial review.
 *
 * Two conditions a progress ratio meets and those do not: the denominator is
 * genuinely large, and the pair is not a plausible calendar date.
 */
function progressRatio(text: string): boolean {
  const num = (s: string) => Number(s.replace(/,/g, ''));
  for (const m of text.matchAll(/(\d[\d,]*)\s*\/\s*(\d[\d,]*)\b([^.\n]{0,60})/g)) {
    const a = num(m[1] ?? '');
    const b = num(m[2] ?? '');
    if (!Number.isFinite(a) || !Number.isFinite(b)) continue;
    // A month/day pair is a date, not progress. 11/27, 3/4, 12/31.
    if (a <= 12 && b <= 31) continue;
    // Progress counts up toward a total, and the total is not tiny.
    if (!(a <= b && b >= 20)) continue;
    if (/\b(done|validated|processed|complete|remaining|reviewed|published)\b/i.test(m[3] ?? ''))
      return true;
  }
  return false;
}

export function reportsWorkInFlight(closing: string): boolean {
  // The GLUED uppercase status token, which has no word boundary before it
  // ("checkpointIN_PROGRESS"). Kept case-SENSITIVE and separate so that an
  // ordinary hyphenated word containing the letters — "join-progress needs a
  // hyphen fix" — does not match. Found by adversarial review.
  if (/IN_PROGRESS/.test(closing)) return true;
  if (WORK_IN_FLIGHT.test(closing)) return true;
  return progressRatio(closing);
}

/**
 * A PROD THAT ONLY REPEATS THE REQUEST IS NOT A PROD.
 *
 * Observed: he asked "Check whether the games site agent has deployed the
 * change…" and the gate's instruction was that sentence again, verbatim. The
 * chat learns nothing, the budget pays, and the reader sees a machine
 * repeating them back to themselves.
 */
export function prodAddsNothing(ask: string, message: string): boolean {
  const norm = (t: string) =>
    t
      .toLowerCase()
      .replace(/[^a-z0-9 ]+/g, ' ')
      .split(/\s+/)
      .filter(Boolean);
  const a = norm(ask);
  const m = norm(message);
  if (a.length < 4 || m.length < 4) return false;
  const bag = new Set(a);
  const shared = m.filter((w) => bag.has(w)).length;
  // Nearly every word of the prod already appears in the ask, and it is no
  // longer than the ask: it is a restatement, not an instruction.
  return shared / m.length > 0.85 && m.length <= a.length + 3;
}

/**
 * The gate's own question, as sent to the model.
 *
 * `ask` is the last thing the OWNER said and it is the single most important
 * input: when his message was itself a question, the answer IS the
 * deliverable and the turn is correctly over. Most of the gate's value is in
 * not getting that one wrong.
 */
export function yieldPrompt(input: { ask: string; closing: string }): string {
  return [
    'You are the autopilot of a developer cockpit. A chat is about to hand control',
    'back to its owner. Decide whether it should.',
    '',
    'Ask yourself, in this order:',
    "  1. What is the owner's GOAL here — not the literal words, the outcome he wants?",
    '  2. Would he consider that goal DONE?',
    '  3. If the chat is asking him something, what would HE answer? Answer it',
    '     yourself when the answer is knowable — from the repo, from what he has',
    '     already said, or from any choice that is reversible. He would rather you',
    '     decided and told him than stopped and asked.',
    '  4. What follow-up would he ask for — clarification, proof it works, scale,',
    '     or a capability he obviously wants next? If there is an obvious one,',
    '     that is the next instruction, not a question for him.',
    '',
    'Hand over (DELIVER) when: his message was a question and it has been answered;',
    'the goal is genuinely met; the chat has put a question to HIM and is waiting;',
    'the decision left is irreversible, costs real money, reaches another person,',
    'or is a matter of his taste with no precedent.',
    '',
    'THE SHAPE HE WANTS IS PART OF THE GOAL. If this chat shows him asking for it',
    'shorter — "TLDR", "too long", "just the answer", "in one line" — then a',
    'correct answer delivered at five times the length is not done, and the prod',
    'is to say it again in the shape he asked for, not to do more work. The same',
    'goes the other way: if he asked to see the reasoning, a bare conclusion is',
    'not done either. Match what he has actually been asking this chat for.',
    '',
    'Otherwise PROD: write the next instruction, in the imperative, to the agent.',
    'Say what to do and why he would want it. One or two sentences. Never speak as',
    'the owner and never invent an opinion of his you cannot point at.',
    '',
    'THE SMALLEST NEXT STEP, not an audit. A prod is one move — the thing that',
    'would have made his ask answered. Asking for a full reconciliation when one',
    'figure was unexplained, or a survey when one file was unchecked, spends his',
    'chat on work he did not want and reads as nagging. If the gap is one number,',
    'ask for that number.',
    '',
    'Reply with one line of JSON and nothing else:',
    '  {"verdict":"deliver","why":"..."}',
    '  {"verdict":"prod","message":"...","why":"..."}',
    '"why" is one short clause, for a human reading the log.',
    '',
    '--- What the owner last said ---',
    input.ask.slice(0, 4000) || '(nothing — the chat began on its own)',
    '',
    '--- How the chat is ending ---',
    input.closing.slice(0, 4000) || '(it said nothing)',
  ].join('\n');
}

/**
 * Read the model's line. EVERY failure answers `deliver`, including a prod
 * with no message in it — see the module note: the gate may make the cockpit
 * less likely to stop, never more likely to trap.
 */
export function parseVerdict(raw: string): YieldVerdict {
  const line = raw.trim();
  const start = line.indexOf('{');
  const end = line.lastIndexOf('}');
  if (start < 0 || end <= start) return { kind: 'deliver', why: 'no verdict in the reply' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(line.slice(start, end + 1));
  } catch {
    return { kind: 'deliver', why: 'the verdict was not JSON' };
  }
  const o = parsed as { verdict?: unknown; message?: unknown; why?: unknown };
  const why = typeof o.why === 'string' && o.why.trim() ? o.why.trim() : 'no reason given';
  if (o.verdict !== 'prod') return { kind: 'deliver', why };
  const message = typeof o.message === 'string' ? o.message.trim() : '';
  if (!message) return { kind: 'deliver', why: 'a prod with nothing to say' };
  return { kind: 'prod', message, why };
}

/**
 * THE PROD, AS THE AGENT RECEIVES IT — and it is told who is speaking.
 *
 * The alternative was a prod that reads like an ordinary instruction, which
 * buys ordinary compliance. It was rejected for the failure it creates: an
 * agent that believes the owner asked for something, does a day of work on
 * it, and tells him so later. Naming the autopilot costs a little compliance
 * and buys the safety valve — an agent that can answer "this one really does
 * need him", which a silent gate has no way to hear.
 *
 * So the message says three things: who is speaking, what to do and why he
 * would want it, and how to refuse. The refusal is deliberately cheap: one
 * line and stop. Anything that makes pushing back expensive turns the valve
 * into decoration.
 */
export function renderYieldProd(
  verdict: Extract<YieldVerdict, { kind: 'prod' }>,
  budget: { attempt: number; limit: number },
): string {
  return [
    `[${YIELD_SPEAKER} autopilot — not the owner, and he has not seen this turn]`,
    '',
    verdict.message,
    '',
    `Why you are getting this instead of handing back: ${verdict.why}.`,
    `Continuation ${budget.attempt} of ${budget.limit}; they are spent by finishing,`,
    'not by trying, so record what moved.',
    '',
    // WITHOUT THIS LINE THE LOOP COSTS A ROUND TRIP EVERY TIME. Observed on
    // the gate's first real prod: the work was done, committed and pushed,
    // the turn ended, and the task — which the gate itself had written —
    // came back untouched because nobody had closed it. The prod explained
    // how to REFUSE and never how to FINISH.
    'When the work is finished, close the task with the evidence (commands run,',
    'results seen) in the same turn instead of ending without closing it.',
    '',
    // WHAT HE ACTUALLY SEES WHEN HE COMES BACK. Reported from the Investing
    // chat: "when I come in what I see is the agent's final clarification to
    // the anti yield request. I want the actual final result." The prod is
    // machinery he never read, so a reply addressed to IT buries the thing he
    // asked for under an answer to a question he never asked.
    'Your closing message is what the owner will see, and he has not read this one.',
    'So answer HIS last request in it — lead with the result, not with a reply to',
    'this prod. Do not recap what the autopilot told you to do.',
    '',
    'If this genuinely needs the owner — it is irreversible, it costs money, it reaches',
    'another person, or it is his taste with no precedent — say so in one line and',
    'stop. That reaches him. Do not argue with this message; either carry on or',
    'name the thing only he can settle.',
  ].join('\n');
}

/**
 * THE TWO SIDES OF THE YIELD, out of a transcript tail.
 *
 * `ask` is the last thing the OWNER said and `closing` is everything the
 * chat has said since — not just its final paragraph, because a turn that
 * ends "…and that's the last of it" means nothing without the three findings
 * above it.
 *
 * A machine message is not an ask. Continuations, cron fires and sub-chat
 * reports all arrive as user-role events, and treating one as a fresh
 * instruction is how the gate would measure a turn against its own previous
 * prod. `isOwner` decides that — the caller passes the same predicate the
 * send road uses, so there is one definition of "a person said this".
 */
export function yieldPair(
  events: readonly ChatEvent[],
  isOwner: (text: string) => boolean,
): { ask: string; closing: string } {
  let askAt = -1;
  let ask = '';
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (!e || e.kind !== 'user' || e.folded) continue;
    const text = (e.text ?? '').trim();
    if (!text || !isOwner(text)) continue;
    ask = text;
    askAt = i;
    break;
  }
  const said: string[] = [];
  for (let i = askAt + 1; i < events.length; i++) {
    const e = events[i];
    if (!e || e.kind !== 'assistant') continue;
    const text = (e.text ?? '').trim();
    if (text) said.push(text);
  }
  return { ask, closing: said.join('\n\n') };
}
