// Canonical chat-event model. Claude Code (and later Codex/Cursor) persist a
// session as a JSONL transcript; `normalizeTranscriptLine` turns one raw line
// into zero or more of these events so the web chat view renders from a single
// shape regardless of the provider's on-disk format.
//
// See docs/plans/2026-07-01-web-chat-session-switching.md.

import { type MentionedChat, parseMentionContext, stripMentionContext } from './chat-context.js';
import { parseCronMarker } from './cron.js';
import { parseSpawnDelivery } from './spawn-delivery.js';
import type { AgentMode } from './types.js';

export interface StructuredPatchHunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: string[];
}

export interface ChatDiff {
  filePath?: string;
  patch: StructuredPatchHunk[];
}

interface Base {
  /** Stable id (line uuid + block index) — React key + client-side dedupe. */
  id: string;
  /** Epoch ms, or null if the line carried no parseable timestamp. */
  ts: number | null;
}

export interface UserTextEvent extends Base {
  kind: 'user';
  text: string;
  /** Exact mention identities survive removal of the agent-only envelope. */
  mentions?: MentionedChat[];
  /**
   * This "message" is PLUMBING — a folded cron's injected instruction.
   *
   * It is a real delivered message (muxpad does not write the transcript, it
   * tails the harness's own file) so it cannot simply be dropped; but nobody
   * typed it and nobody rereads it, so it belongs in the collapsed run with the
   * tool calls rather than as a bubble or behind a second, separate caret on
   * the chip. See `expandCronFire`.
   */
  folded?: boolean;
  /**
   * WHAT the folded thing is, so the run can name it.
   *
   * Absent means an injected prompt, which is what folding was invented for.
   * `'report'` is a batch of finished sub-chats delivered into this chat: the
   * run header has to say "3 reports" and not "3 prompts", because a reader
   * who opens it looking for an instruction and finds somebody else's results
   * has been told the wrong thing about their own log. Carried on the event
   * rather than sniffed from the text downstream — the renderer cannot see the
   * envelope, which was stripped two layers up.
   */
  fold?: 'prompt' | 'report';
}
export interface AssistantTextEvent extends Base {
  kind: 'assistant';
  text: string;
  model?: string;
  /**
   * How this text reached the user. Absent = ordinary assistant prose, which
   * is user-facing in Agent mode and in every pre-Chat-voice transcript.
   *
   *  'reply'    — the agent called muxpad's {@link REPLY_TOOL_NAME} tool. This
   *               is deliberate speech, and the ONLY kind in Chat mode. Set by
   *               {@link normalizeTranscriptLine}, so it survives a reload and
   *               is indexed by the archive as assistant text (a tool_use row
   *               would not be — see Archiver's INDEXED_KINDS).
   *  'private'  — Chat mode demoted plain assistant text to the private
   *               scratchpad. Set by the CLIENT's voice transform at render
   *               time, never written to disk: the transcript and the archive
   *               keep the full record, the UI folds it away.
   *  'fallback' — the harness guard promoted this text because a turn a human
   *               was waiting on ended with no reply call at all. See
   *               {@link needsReplyFallback}.
   */
  voice?: 'reply' | 'private' | 'fallback';
}
export interface ThinkingEvent extends Base {
  kind: 'thinking';
  text: string;
}
export interface ToolUseEvent extends Base {
  kind: 'tool_use';
  toolUseId: string;
  name: string;
  input: unknown;
}
export interface ToolResultEvent extends Base {
  kind: 'tool_result';
  toolUseId: string;
  ok: boolean;
  text?: string;
  diff?: ChatDiff;
}
/**
 * A harness "control" message — Claude Code injects these into the transcript as
 * user-role text (background-task updates, session reminders). They are not
 * things a human typed, so we render them as a bespoke notice chip rather than a
 * raw `<task-notification>…` chat bubble. `variant` drives the icon/styling.
 */
export interface NoticeEvent extends Base {
  kind: 'notice';
  /** 'cron' is muxpad's own: a scheduled fire landed in this conversation.
   *  It is NOT a status — the pane's existing `working` covers the activity —
   *  just a durable "this turn was started by pr-sweep, not by you" chip in
   *  the transcript where the message actually is.
   *
   *  'interrupted' is the harness's own "[Request interrupted by user]" —
   *  the durable record that a turn was STOPPED. Chat mode's reply guard
   *  reads it (see applyChatVoice): a stopped turn is silence the user asked
   *  for, so its scratchpad must never be promoted into a bubble. Without a
   *  transcript-level marker a reload cannot tell a stopped turn from a
   *  silent one, and the two halves of the guard would disagree. */
  variant: 'task' | 'reminder' | 'cron' | 'interrupted' | 'report' | 'compacted';
  text: string;
  /** Secondary line, e.g. a task-notification's status. */
  detail?: string;
  /**
   * WHAT A COLLAPSED CHIP IS STANDING IN FOR.
   *
   * A run of cron fires with nothing visible between them collapses into one
   * chip — "6 schedules · 11 fires · last 01:49 PM" — and the fires it
   * absorbed are removed from the rendered log. That summary is readable and
   * unopenable: "I see it but I can't dig to understand what these are."
   *
   * So the chip carries its own evidence: one row per schedule, how many
   * times it fired in the run, and when it last did. Present ONLY on a
   * collapsed group — a single fire is already the whole truth and gets no
   * disclosure (see the notice renderer for why a notice is otherwise a mark
   * and not a control).
   */
  fired?: Array<{ name: string; fires: number; lastTs: number | null }>;
  /**
   * Content folded behind a caret — present only when there IS something to
   * unfold. A quiet cron's prompt lives here instead of in a bubble of its own:
   * the fire stays in the log and stays inspectable, while the plumbing it
   * injected stops taking up the conversation.
   */
  body?: string;
  /**
   * For a 'cron' notice: the card this job declared as its output.
   *
   * Present means the conversation is not where this job's result belongs — so
   * a fire that wrote its card and said nothing is dropped from the rendered
   * log entirely (see `dropSilentCardFires`). Carried on the event for the same
   * reason the fire's own flags were: it is a fact about the SCHEDULE, and inferring it from
   * the shape of what follows is how four previous bugs in this feature
   * started.
   */
  card?: string;
  /**
   * For a 'report' notice: the child tab ids the delivery covered.
   *
   * Carried so the renderer can tell whether this chip is saying anything the
   * COMPLETION CARDS do not already say. One finished worker was drawing three
   * rows — a launch card, a completion card with its report, and this — and the
   * third is only worth a row when the cards are not there (they are capped).
   */
  from?: string[];
  /** For a task-notification: the parent Task/Agent tool-use id it reports on.
   *  Lets the live roster match a subagent's FINISH to its launch reliably —
   *  a background agent's own tool_result is only the immediate launch ack. */
  toolUseId?: string;
}

export type ChatEvent =
  | UserTextEvent
  | AssistantTextEvent
  | ThinkingEvent
  | ToolUseEvent
  | ToolResultEvent
  | NoticeEvent;

// ── Chat mode's voice: the `reply` tool ─────────────────────────────────────
// In Chat mode the agent's plain assistant text is an INNER MONOLOGUE the user
// never sees — a private scratchpad — and `reply` is its only voice. Reasoning
// is unlimited and free; every user-facing word costs a deliberate tool call.
// Deliberation is HIDDEN, not summarised.
//
// These three constants are the contract between the runner (which registers
// the tool, backends/claude.ts) and everything that reads a transcript back
// (the normalizer below, the web chat, the archive). Two hand-kept copies of a
// tool name is how a reply silently starts rendering as a raw tool row.

/** The tool's on-the-wire name. The Agent SDK prefixes in-process MCP tools
 *  `mcp__<server>__<tool>`, and our server is `muxpad`. Matched EXACTLY — a
 *  user's own MCP server exposing a `reply` tool must never be promoted into
 *  muxpad's chat bubbles. */
export const REPLY_TOOL_NAME = 'mcp__muxpad__reply';

/**
 * What the tool hands back to the model — and the marker the normalizer drops.
 *
 * A reply's tool_use is rendered as the assistant's MESSAGE, not as a tool row,
 * so its paired tool_result has nothing to attach to and would surface as an
 * orphan "result" row under every single reply. The ack is a fixed sentinel
 * precisely so one stateless line of JSONL can be recognised as that plumbing:
 * a transcript line carries a `tool_use_id` but not the tool's NAME.
 */
export const REPLY_ACK = 'Delivered to the user. [muxpad-reply]';

export function isReplyTool(name: string | undefined | null): boolean {
  return name === REPLY_TOOL_NAME;
}

/**
 * `muxpad say` — AGENT MODE'S WAY OF ADDRESSING THE PERSON.
 *
 * Chat mode has the `reply` tool: an agent that means to speak to you calls it,
 * and `voice: 'reply'` is exempt from every fold in the product. Agent mode is
 * the harness exactly as it ships and registers no muxpad tools at all, so it
 * had no way to make that distinction — which is why a cron's output in an
 * agent pane was all-or-nothing, and why the first two attempts at fixing it
 * were a flag on the schedule and then a list of acknowledgement words.
 *
 * So the CLI carries it. `muxpad say "…"` prints this marker, the marker lands
 * in the Bash tool_result like any other output, and the normalizer lifts it
 * out as an assistant message with `voice: 'reply'`.
 *
 * RIDING THE TRANSCRIPT RATHER THAN A TABLE OF ITS OWN. The alternative was a
 * server-side store the client fetches and injects, like browser moments — a
 * new table, a new route, and placement logic that has already been the source
 * of three separate bugs about things piling at the wrong edge of a
 * partially-loaded log. A marker in the transcript carries the tool result's
 * own timestamp and sits where that result sits.
 *
 * ── AND IT IS KEYED, BECAUSE THE FIRST VERSION WAS NOT ─────────────────────
 * Without a key, ANY tool output containing the marker speaks in the agent's
 * voice: `cat` a file that mentions it, run the test suite, fetch a page — or,
 * most pointedly, `grep -rn muxpad-said .` while working on this feature,
 * which prints the literal three times and would have said all three out loud.
 * An adversarial review found it by reading this repository's own fixtures.
 *
 * The key is a random per-install value the server mints once and the CLI asks
 * for. It is NOT a security boundary — an agent may legitimately speak, so
 * there is nothing to defend against — it exists so that text which merely
 * CONTAINS the marker cannot be mistaken for an invocation of it. Per-install
 * and stable rather than per-boot, because a transcript is re-read for months
 * and a rotating key would un-say everything said before the last restart.
 *
 * The CLOSING tag carries it too, so a message quoting `</muxpad-said>` cannot
 * truncate itself.
 */
let currentSayKey: string | null = null;

/** Set once at server boot. Null means "do not lift" — the shape a caller
 *  that has no key should get, rather than a guess. */
export function setSayKey(key: string | null): void {
  currentSayKey = key;
}

export function sayKey(): string | null {
  return currentSayKey;
}

const KEY_RE = /^[a-f0-9]{16,64}$/;

/** What `muxpad say` prints. Exported so the CLI test can assert the shape
 *  against the parser rather than against a copy of it. */
export function renderSaid(text: string, key: string): string {
  return `<muxpad-said k="${key}">${text}</muxpad-said:${key}>`;
}

/**
 * Pull any spoken blocks out of a tool result.
 *
 * `rest` is what is left for the tool_result row itself — a command that said
 * something and also printed its own output keeps the output, and one that
 * only said something leaves nothing, so no empty result row is rendered.
 *
 * A block whose key does not match is left exactly where it is: it is not a
 * failed invocation, it is a piece of text that happens to look like one.
 */
export function splitSaid(
  text: string,
  key: string | null = currentSayKey,
): { said: string[]; rest: string } {
  if (!key || !KEY_RE.test(key) || !text.includes(`<muxpad-said k="${key}">`)) {
    return { said: [], rest: text };
  }
  const re = new RegExp(`<muxpad-said k="${key}">([\\s\\S]*?)</muxpad-said:${key}>`, 'g');
  const said: string[] = [];
  const rest = text.replace(re, (_m, body: string) => {
    const t = body.trim();
    if (t) said.push(t);
    return '';
  });
  return { said, rest: rest.trim() };
}

/**
 * The harness's own record that a turn was STOPPED — Claude Code writes it as
 * a user-role text block (`[Request interrupted by user]`, or `…by user for
 * tool use]` when the interrupt landed inside a tool call).
 *
 * It is recognised here, in the normalizer's vocabulary, because the reply
 * guard needs it on BOTH sides. The runner knows a turn was interrupted from
 * its own `interruptRequested` flag and correctly stays quiet
 * ({@link needsReplyFallback}'s `interrupted` rule). The chat client has only
 * the transcript — and before this marker was recognised, a reload (or the
 * render right after Stop) saw a human turn with zero replies and promoted
 * the agent's private scratchpad into a real bubble. Pressing Stop would put
 * words on screen that the agent never chose to say, which is the one thing
 * this whole mechanism exists to prevent.
 */
export function isInterruptMarker(text: string): boolean {
  return /^\s*\[Request interrupted by user\b/.test(text);
}

/** The text a `reply` call is delivering, or '' if the input is malformed. */
export function replyTextOf(input: unknown): string {
  if (input && typeof input === 'object') {
    const t = (input as { text?: unknown }).text;
    if (typeof t === 'string') return t;
  }
  return '';
}

/**
 * THE GUARD, as one predicate — did this turn leave a waiting human in silence?
 *
 * xAI's Grok Bot spends ~800 prompt words on "ack ≠ delivery" and its single
 * most-reported bug is still the agent reasoning about replying, never calling
 * the tool, and the user seeing nothing: "A scheduled routine can mark
 * succeeded and still never show a message. The work ran. Status is ok. I get
 * no chat bubble." A prompt cannot make this true; a harness can. So this is
 * decided in CODE at the turn-result boundary.
 *
 * It lives in @muxpad/shared with exactly one rule and two callers — the
 * runner (which turns a fired guard into the push/notification summary) and the
 * chat renderer (which promotes the turn's final text into a real bubble). If
 * those two disagreed, a user would get a push about a message that isn't in
 * the chat, or a bubble the notification never mentioned.
 *
 * The distinction that matters: a SELF-INITIATED wake — a cron fire, a
 * background subagent finishing, a scheduled wakeup — legitimately ends silent.
 * Nobody is waiting. A turn a human started may not.
 */
/**
 * WHICH BLOCK OF A TURN'S PROSE IS THE ANSWER — not always the last one.
 *
 * Returns an index into `blocks`, or -1 when there is nothing to choose.
 *
 * The naive rule is "the last thing it said", and a turn's final words are
 * very often a status note rather than its result: "Transcription of the 9
 * chunks is running (~3 min)… Waiting on it". Measured over one pane's 131
 * promoted turns, 18 of them hid an earlier block of more than 300 characters
 * that was LONGER than the one shown — in the worst case the finding ("the
 * 08:00 bulletin ran ~8 minutes… it was being cut ~3 min short") stayed
 * private while the status line was promoted.
 *
 * So: the last block, unless an earlier one is materially bigger. The
 * thresholds come from that measurement rather than from taste — interim notes
 * in healthy sessions have a median length of 133 characters, real
 * deliverables run to four figures, so "three times longer AND past 300"
 * separates them without being able to fire on two ordinary paragraphs.
 *
 * SHARED because two callers now need the same answer to the same question:
 * the chat client, promoting a Chat-mode turn that made no `reply` call, and
 * the server, giving a VOICE session something to say about an Agent-mode
 * turn (which has no `reply` tool at all). Two copies of this rule would
 * drift, and the drift would be invisible — each side would be promoting a
 * different sentence from the same turn.
 */
export function pickSpokenBlock(blocks: readonly string[]): number {
  const sized = blocks.map((text, i) => ({ i, len: text.trim().length })).filter((b) => b.len > 0);
  const last = sized[sized.length - 1];
  if (!last) return -1;
  const biggest = sized.reduce((a, b) => (b.len > a.len ? b : a), last);
  return biggest.i !== last.i && biggest.len >= 300 && biggest.len >= last.len * 3
    ? biggest.i
    : last.i;
}

export function needsReplyFallback(turn: {
  mode: AgentMode;
  /** Did a person (or another agent's `muxpad agent send`) start this turn? */
  humanInitiated: boolean;
  /** How many `reply` calls the turn made. */
  replies: number;
  /** The user pressed Stop — silence is what they asked for. */
  interrupted?: boolean;
  /** The turn errored; the UI already says so, and inventing prose over an
   *  error reads as the agent papering over a crash. */
  failed?: boolean;
}): boolean {
  // Agent mode never needs this: plain assistant text IS the voice there.
  if (turn.mode !== 'chat') return false;
  if (!turn.humanInitiated) return false;
  if (turn.interrupted || turn.failed) return false;
  return turn.replies === 0;
}

/**
 * One multiple-choice question an agent poses to the user mid-turn (the
 * runner's ask_user tool). Rendered as tappable chips in the chat UI; the
 * answer resolves the blocked tool call. Shared between the agent-runner
 * protocol (server) and the chat client.
 */
export interface AgentQuestion {
  question: string;
  /** Short chip label, e.g. "Approach". */
  header: string;
  multiSelect: boolean;
  options: Array<{ label: string; description?: string }>;
}

/**
 * WHO IS ASKING, for a question that was raised by a SUB-CHAT and shown in an
 * ancestor chat instead (server/src/chat/question-route.ts).
 *
 * A sub-chat lives in its parent's work drawer, not in the rail, so a question
 * it asks renders in a pane nobody has open and the worker blocks until it is
 * noticed. The server therefore also shows it in the ROOT chat — and a card
 * there with no name on it is worse than none when three workers are running,
 * so the asker travels with it. `paneId` is also the ADDRESS the answer goes
 * back to: the worker is blocked on its own qid, which the root reuses as-is.
 */
export interface QuestionAsker {
  paneId: string;
  tabId: string;
  /** The worker's display name — its tab name, else its pane name. */
  name: string;
  /** For navigation to a worker that is not in this chat's own drawer. */
  workspaceSlug?: string;
  tabSlug?: string;
}

/** A question routed up from a sub-chat: the worker's own qid, unchanged. */
export interface WorkerQuestion {
  qid: string;
  questions: AgentQuestion[];
  from: QuestionAsker;
}

/**
 * Live progress of one subagent (Task tool call), keyed by its tool-use id.
 *
 * This is a ROSTER ENTRY, not a heartbeat. The server holds it from the launch
 * until an explicit finish (`done`) or its runner's death — deliberately NOT on
 * a decay timer. Measured (P1 experiment, 2026-08): a background subagent
 * parked in one long tool call emits ZERO frames for 44s+ while plainly alive,
 * so any timeout short enough to be useful is also short enough to be wrong.
 */
export interface SubagentProgress {
  toolUseId: string;
  /** Messages seen from the subagent so far — a coarse "it's alive" counter. */
  steps: number;
  /** Most recent tool the subagent invoked, e.g. "Bash: pnpm test". */
  lastTool?: string;
  /** The launch description ("audit the status pipeline"), when the runner saw
   *  the launching tool_use. Lets a (re)connecting client name the row without
   *  the transcript — which the 128 KB history window may have scrolled past. */
  label?: string;
  /** Epoch ms of the runner's last REAL observed activity for this subagent
   *  (never bumped by the keepalive — the keepalive re-sends this value
   *  unchanged). Drives the per-row busy/quiet dot; roster MEMBERSHIP never
   *  depends on it. */
  seenAt?: number;
  /** Terminal notice: this subagent is finished — drop it from the roster.
   *  The only way an entry leaves, short of its runner dying. */
  done?: boolean;
}

/**
 * Session status pushed by the agent runner: current model, context-window
 * fill, and (when freshly fetched) the available models. ONE definition for
 * the whole runner→server→web pipeline — hand-kept copies of cross-boundary
 * shapes are how fields silently vanish between hops.
 */
export interface AgentSessionStatus {
  model: string;
  /** The CONCRETE model actually running (e.g. 'claude-opus-4-8'), when the
   *  backend can report it. `model` may be a friendly alias ('opus'); this is
   *  the exact version, so the UI can show precisely which model is live. */
  activeModel?: string;
  /** Context-window fill. OPTIONAL: backends without a context-window notion
   *  (or that don't expose one in their stream — Codex/Cursor) omit it and the
   *  chat header simply hides the meter chip. */
  context?: { pct: number; tokens: number; max: number };
  models?: Array<{ value: string; displayName: string; resolvedModel?: string }>;
}

/**
 * Runtime validator for a status frame arriving off the wire from a runner
 * (version skew is normal: runners only pick up new code when their pane
 * respawns). Returns a sanitized copy or null — an unvalidated frame that
 * reaches a client render is an app-wide crash.
 */
export function sanitizeAgentStatus(raw: unknown): AgentSessionStatus | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.model !== 'string') return null;
  // Context is optional (Codex/Cursor don't stream a window). When present it
  // must be fully-formed numbers; a malformed context is dropped, not fatal.
  const ctx = o.context as Record<string, unknown> | undefined;
  const validContext =
    typeof ctx === 'object' &&
    ctx !== null &&
    typeof ctx.pct === 'number' &&
    typeof ctx.tokens === 'number' &&
    typeof ctx.max === 'number';
  const models = Array.isArray(o.models)
    ? o.models
        .filter(
          (m): m is { value: string; displayName: string; resolvedModel?: string } =>
            typeof m === 'object' &&
            m !== null &&
            typeof (m as Record<string, unknown>).value === 'string' &&
            typeof (m as Record<string, unknown>).displayName === 'string',
        )
        .map((m) => ({
          value: m.value,
          displayName: m.displayName,
          ...(typeof m.resolvedModel === 'string' ? { resolvedModel: m.resolvedModel } : {}),
        }))
    : undefined;
  return {
    model: o.model,
    ...(typeof o.activeModel === 'string' && o.activeModel ? { activeModel: o.activeModel } : {}),
    ...(validContext
      ? {
          context: {
            pct: ctx.pct as number,
            tokens: ctx.tokens as number,
            max: ctx.max as number,
          },
        }
      : {}),
    ...(models && models.length > 0 ? { models } : {}),
  };
}

function tsOf(raw: Record<string, unknown>): number | null {
  const t = raw.timestamp;
  if (typeof t !== 'string') return null;
  const ms = Date.parse(t);
  return Number.isNaN(ms) ? null : ms;
}

// User string content that is muxpad/CLI plumbing, not something a human typed:
// the injected caveat preamble and slash-command wrappers. Rendering these as
// chat bubbles is pure noise (opcode/claude-code-webui filter the same).
export function isPlumbingUserText(text: string): boolean {
  const t = text.trimStart();
  return (
    t.startsWith('Caveat: The messages below') ||
    t.startsWith('<local-command-caveat>') ||
    t.startsWith('<command-name>') ||
    t.startsWith('<command-message>') ||
    t.startsWith('<local-command-stdout>') ||
    t.startsWith('<user-prompt-submit-hook>')
  );
}

/** First `<tag>…</tag>` inner text, trimmed; undefined if the tag is absent. */
function extractTag(xml: string, tag: string): string | undefined {
  const m = xml.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`));
  return m?.[1]?.trim();
}

// ── Subagent lifecycle recognisers ──────────────────────────────────────────
// Shared because the RUNNER (which owns the durable roster) and the WEB chat
// (which renders it) must agree byte-for-byte on what a launch and a finish
// look like. Two hand-kept copies of these rules is how a roster starts
// disagreeing with the list right next to it.

/**
 * The harness's in-process delegation tools, by name.
 *
 * THEY ARE NO LONGER OFFERED — the runner passes this list as
 * `disallowedTools`, so the model never sees them and muxpad has ONE
 * delegation primitive, the sub-chat. The names stay here because the
 * transcript still has to render every launch that happened before that, and
 * because the disallow list and the renderer must not drift: a tool removed
 * under one name and recognised under another is a launch that renders as a
 * bare tool row in the log it already occupies.
 */
export const AGENT_LAUNCH_TOOLS = ['Agent', 'Task'] as const;

/**
 * EVERY harness tool that starts work muxpad cannot show — the `disallowedTools`
 * list, which is a superset of the launchers above.
 *
 * `Workflow` is the one that was missing, and it is the worst of them: a single
 * call spawns a SCRIPT of agents. Measured on this install, in a chat where the
 * owner asked for "sub-agents, judges and all that crap": four Workflow calls,
 * **38 agent transcripts** under `subagents/workflows/`, and not one of them a
 * row he could read, interrupt or even know about. His next two messages were
 * "i don't see sub-chats" and "huh? wtf are workflows?".
 *
 * It got there honestly, which is why prose alone was never going to hold. The
 * Workflow tool treats "orchestrate this with subagents, in the user's own
 * words" as an opt-in, and that is exactly what he had said — he meant muxpad
 * sub-chats, the rows on his screen. Two vocabularies, one word, and the
 * harness's meaning won because its tool was in the context.
 *
 * SEPARATE FROM `AGENT_LAUNCH_TOOLS` ON PURPOSE. That list is also what the
 * transcript RENDERER keys on to draw a launch, and a Workflow call is not one
 * subagent — rendering it as one would state a number that is wrong by
 * thirty-seven. Disallowing is about what the model may DO; recognising is
 * about what the log can HONESTLY draw, and here they genuinely differ.
 */
export const DISALLOWED_DELEGATION_TOOLS = [...AGENT_LAUNCH_TOOLS, 'Workflow'] as const;

/** A Task/Agent tool call — a subagent LAUNCH. Historical transcripts only. */
export function isAgentLaunchTool(name: string): boolean {
  return (AGENT_LAUNCH_TOOLS as readonly string[]).includes(name);
}

/** The human description of a subagent launch, from the launching tool input. */
export function subagentLabel(input: unknown): string {
  if (input && typeof input === 'object') {
    const d = (input as { description?: unknown }).description;
    if (typeof d === 'string' && d.trim()) return d.trim().slice(0, 80);
  }
  return '';
}

/**
 * A BACKGROUND agent's tool_result is the immediate "launched" ack, NOT a
 * completion — so it must not be read as "this agent finished". A FOREGROUND
 * agent's result IS its completion. This tells them apart.
 */
export const LAUNCH_ACK_RE = /agent launched successfully|async agent launched/i;

/** Flatten an SDK tool_result `content` (string, or a block array) to text. */
export function blockText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((b) =>
      b && typeof b === 'object' && (b as { type?: string }).type === 'text'
        ? String((b as { text?: unknown }).text ?? '')
        : '',
    )
    .join(' ');
}

/**
 * The launching tool-use id carried by a `<task-notification>` — the harness's
 * "your background subagent finished" injection. Returns null for anything
 * else, including a notification that predates the tool-use-id field.
 */
export function taskNotificationToolUseId(text: string): string | null {
  if (!text.includes('<task-notification>')) return null;
  const inner = extractTag(text, 'task-notification');
  if (inner === undefined) return null;
  return extractTag(inner, 'tool-use-id') ?? null;
}

/**
 * Inner text when the WHOLE string (mod surrounding whitespace) is a single
 * `<tag>…</tag>` block; null otherwise. Checking both edges — not just the
 * opening tag — matters: Claude Code also PREPENDS reminders to real user
 * messages, and those must stay user bubbles, not lose the user's text.
 */
function wholeTagContent(content: string, tag: string): string | null {
  const t = content.trim();
  const open = `<${tag}>`;
  const close = `</${tag}>`;
  if (!t.startsWith(open) || !t.endsWith(close)) return null;
  // The first closing tag must be the final one, or there's real text
  // sandwiched between two wrapper blocks.
  if (t.indexOf(close) !== t.length - close.length) return null;
  return t.slice(open.length, t.length - close.length).trim();
}

/**
 * Recognise a harness control message (a whole user string that IS one wrapper
 * tag) and turn it into a NoticeEvent. Returns null for ordinary user text —
 * including messages that merely have a reminder prepended/appended around what
 * the human typed — so only standalone control messages are intercepted.
 */
function interruptNotice(id: string, ts: number | null): NoticeEvent {
  return { kind: 'notice', id, ts, variant: 'interrupted', text: 'Stopped' };
}

function parseNotice(content: string, id: string, ts: number | null): NoticeEvent | null {
  const task = wholeTagContent(content, 'task-notification');
  if (task !== null) {
    const status = extractTag(task, 'status');
    const toolUseId = extractTag(task, 'tool-use-id');
    return {
      kind: 'notice',
      id,
      ts,
      variant: 'task',
      text: extractTag(task, 'summary') || 'Background task update',
      ...(status ? { detail: status } : {}),
      ...(toolUseId ? { toolUseId } : {}),
    };
  }
  const reminder = wholeTagContent(content, 'system-reminder');
  if (reminder) return { kind: 'notice', id, ts, variant: 'reminder', text: reminder };
  return null;
}

/**
 * A message delivered by a muxpad cron arrives as `<muxpad-cron …>…</…>` +
 * the prompt. Split it into a marker CHIP and the prompt bubble, so the
 * transcript reads "⏱ pr-sweep · 09:00" followed by what was actually asked —
 * rather than a wall of XML, or (worse) a chip that swallowed the prompt.
 *
 * Returns null for anything that isn't a cron fire. Exported because the two
 * transcript shapes reach it by different roads: Claude's raw JSONL through
 * `normalizeTranscriptLine`, and codex/cursor's already-normalized muxpad log
 * through `expandChatEvent`.
 */
export function expandCronFire(text: string, id: string, ts: number | null): ChatEvent[] | null {
  const parsed = parseCronMarker(text);
  if (!parsed) return null;
  const { marker, body } = parsed;
  // ─── THE INJECTED PROMPT IS ALWAYS PLUMBING ──────────────────────────────
  // This used to branch: a `--fold` cron collapsed its prompt, an ordinary one
  // printed it as a bubble. That put the flag on the wrong axis, and the
  // Investing chat shows it — `nw-close` is deliberately NOT folded because its
  // reply is worth reading, and the result is six lines of
  //
  //   "Run: python3 scripts/nw_oneline.py CLOSE — then PRINT that exact line as
  //    your chat reply AND send it as a PushNotification… On error print+push
  //    'NW close snapshot failed'."
  //
  // sitting above the answer. Nobody has ever re-read that. It is an
  // instruction a schedule injected, not something a person said, and that is
  // true whatever the flag says.
  //
  // AND MUXPAD ALREADY EDITS THIS MESSAGE. The `<muxpad-cron …>` marker is the
  // first half of the very same injected string and is hidden from display
  // without anybody calling it a rewrite of history. Folding the second half is
  // the same act on the same message, not a new category — which is why this
  // needs no lookup of what the flag was at delivery time, and why it cleans up
  // the back-scroll without re-rendering a single word anybody wrote.
  //
  // What `--fold` still controls is the turn's OUTPUT: whether the agent's own
  // prose is demoted too (see foldCronTurns). Prompt and output were two
  // decisions wearing one flag.
  const notice: NoticeEvent = {
    kind: 'notice',
    // Distinct id from the user bubble's — they are two React rows.
    id: `${id}:cron`,
    ts,
    variant: 'cron',
    text: marker.name,
    ...(marker.card ? { card: marker.card } : {}),
    ...(marker.missed > 0
      ? { detail: `${marker.missed} missed fire${marker.missed === 1 ? '' : 's'} collapsed` }
      : {}),
  };
  // The chip is a MARK, not a control: it says a schedule fired and nothing
  // else. The prompt joins the same collapsed run as the tool calls the fire
  // produced, because it is the same kind of thing — it used to hang behind a
  // caret on the chip, which gave one fire two separate disclosures.
  const prompt = body.trim();
  return prompt ? [notice, { kind: 'user', id, ts, text: prompt, folded: true }] : [notice];
}

/**
 * ── A COMPACTION IS A MARK, NOT A MESSAGE ────────────────────────────────
 *
 * When a session runs out of room the harness summarises it and reopens the
 * conversation with that summary as a USER message — "This session is being
 * continued from a previous conversation that ran out of context." followed
 * by the whole summary, which routinely runs to thousands of words.
 *
 * It rendered as an ordinary bubble, so the chat showed a wall of
 * "1. Primary Request and Intent:" in the middle of a conversation about
 * signal archives, in the voice of someone who never typed it. Reported as
 * "not a big fan of showing the user the compaction mechanics, at least not
 * dumping the entire compaction message into the chat".
 *
 * Same treatment as a cron fire and a sub-chat delivery, which arrive by the
 * same door and for the same reason — a user-role message is the only way
 * into a conversation, so everything injected wears that costume. The mark
 * says it happened; the summary stays one disclosure away for the times you
 * want to know what survived.
 *
 * Matched on the harness's own opening sentence rather than on a muxpad
 * marker, because muxpad does not write this one — the harness does, on both
 * its own automatic path and `/compact`. A wording change upstream
 * makes this stop firing, which degrades to today's behaviour rather than to
 * a wrong one.
 */
/**
 * The harness's own opening sentence, and nothing looser.
 *
 * It used to allow a bare `ran out of`, which folds a human continuation
 * beginning "…a previous conversation that ran out of time" into a false
 * "Compacted" notice. There is no provenance on these messages — a compaction
 * arrives as a user-role message exactly like a typed one — so the match is
 * the only guard there is, and it has to be the whole sentence.
 */
const COMPACTION_OPENER =
  /^this session is being continued from a previous conversation that (?:ran out of context|is being summarized)\b/im;

/**
 * How far in the opener may be, and why it is allowed to be anywhere at all.
 *
 * The harness sometimes puts its OWN preamble in front — observed 8 times on
 * this machine, every one of them led by
 * `<artifact-content-authored-by-others/>` and a sentence about treating
 * restated content as data. `^`-anchored at character zero, the match failed
 * and the whole summary rendered as a bubble in the voice of someone who
 * never typed it: the exact defect the notice exists to prevent, reported
 * again as "i still see compacting messages sometimes inside chat".
 *
 * So the opener is matched at the start of a LINE within the first stretch of
 * the message. That is still the whole sentence, verbatim, on a line of its
 * own — a human would have to type it exactly to collide — and the preamble
 * stays inside the folded copy rather than being guessed at and stripped.
 */
const COMPACTION_PREAMBLE_CHARS = 1500;

/**
 * Is this user text the summary a compacted session reopens with? Exported for
 * the transcript rebase (server/src/chat/transcript-rebase.ts), which DROPS
 * these — the same match that folds one here is what removes one there, so a
 * summary can never be hidden on screen and still replayed to the model.
 */
export function isCompactionText(text: string): boolean {
  return COMPACTION_OPENER.test(text.trimStart().slice(0, COMPACTION_PREAMBLE_CHARS));
}

export function expandCompaction(text: string, id: string, ts: number | null): ChatEvent[] | null {
  const t = text.trimStart();
  if (!isCompactionText(t)) return null;
  const notice: NoticeEvent = {
    kind: 'notice',
    // Distinct id from the bubble's — they are two React rows.
    id: `${id}:compacted`,
    ts,
    variant: 'compacted',
    text: 'Compacted — the earlier conversation was summarised',
  };
  // FOLDED, like a cron's injected prompt. Kept rather than dropped: what a
  // compaction decided to keep is occasionally the thing you need, and it is
  // the only copy — the turns it replaced are gone from the agent's context.
  return [notice, { kind: 'user', id, ts, text: t, folded: true }];
}

/**
 * The history a transcript rebase puts in front of the turns it replays
 * (server/src/chat/rebase.ts `wrapHistory`). Same treatment as a compaction,
 * which it replaces: a mark that says the earlier part is summarised, with the
 * summary one disclosure away. Same notice variant on purpose — to a reader
 * both mean "what is above this line is a summary, not the conversation".
 */
export function expandHistory(text: string, id: string, ts: number | null): ChatEvent[] | null {
  const t = text.trimStart();
  if (!t.startsWith('<muxpad-history>')) return null;
  const notice: NoticeEvent = {
    kind: 'notice',
    id: `${id}:history`,
    ts,
    variant: 'compacted',
    text: 'Rebased — the earlier part of this chat is summarised',
  };
  return [notice, { kind: 'user', id, ts, text: t, folded: true }];
}

/**
 * A batch of finished sub-chat reports arrives as `<muxpad-delivery …>…</…>` +
 * the reports themselves. Same split as `expandCronFire`, for the same reason:
 * the parent's transcript should read "⇤ 3 sub-agents reported" followed by what
 * they said, not a wall of XML — and a human did not type any of it.
 *
 * Returns null for anything that isn't a delivery.
 */
export function expandSpawnDelivery(
  text: string,
  id: string,
  ts: number | null,
): ChatEvent[] | null {
  const parsed = parseSpawnDelivery(text);
  if (!parsed) return null;
  const { marker, body } = parsed;
  const notice: NoticeEvent = {
    kind: 'notice',
    // Distinct id from the bubble's — they are two React rows.
    id: `${id}:report`,
    ts,
    variant: 'report',
    text: `${marker.count} sub-agent${marker.count === 1 ? '' : 's'} reported`,
    ...(marker.from.length > 0 ? { from: marker.from } : {}),
  };
  const reports = body.trim();
  // FOLDED, like a cron's injected prompt and for the same reason: nobody typed
  // this. It arrived as a user-role message because that is the only door into
  // a harness transcript, and rendering it as one put a wall of somebody
  // else's results in the reader's own voice — directly under the "⇤ 3
  // sub-agents reported" chip and the per-child completion cards that already
  // say it. Three drawings of one event.
  //
  // FOLDED AND NOT DROPPED, though the cards carry the same reports: the cards
  // are CAPPED (MAX_SPAWN_CARDS), so on the fan-outs where this matters most —
  // dozens of children — dropping the body would be the only copy gone. A
  // collapsed run keeps it inspectable at the cost of one chip.
  return reports
    ? [notice, { kind: 'user', id, ts, text: reports, folded: true, fold: 'report' as const }]
    : [notice];
}

/**
 * Post-process an ALREADY-normalized event (the codex/cursor muxpad log,
 * whose lines are ChatEvents on disk). Today its only job is splitting a cron
 * fire out of a user bubble — the Claude path gets the same treatment inside
 * `normalizeTranscriptLine`, so both backends render a fire identically.
 */
export function expandChatEvent(event: ChatEvent): ChatEvent[] {
  // `muxpad say` reaches this path too — codex and cursor write their tool
  // results here already normalized, so the lift has to happen on both roads
  // or the same command speaks on one backend and is swallowed on another.
  if (event.kind === 'tool_result') {
    const { said, rest } = splitSaid(event.text ?? '');
    if (said.length === 0) return [event];
    const { text: _dropped, ...bare } = event;
    const row: ChatEvent = rest ? { ...event, text: rest } : bare;
    return [
      row,
      ...said.map(
        (spoken, k): ChatEvent => ({
          kind: 'assistant',
          id: `${event.id}:said${k}`,
          ts: event.ts,
          text: spoken,
          voice: 'reply',
        }),
      ),
    ];
  }
  if (event.kind !== 'user') return [event];
  return (
    expandCronFire(event.text, event.id, event.ts) ??
    expandSpawnDelivery(event.text, event.id, event.ts) ??
    expandCompaction(event.text, event.id, event.ts) ?? [forDisplay(event)]
  );
}

/**
 * A user message as the READER should see it.
 *
 * Strips the `<muxpad-context>` block an `@mention` appends — the handles for
 * the chats the message referenced. The AGENT needs them (it reads the harness's
 * own transcript, not this), and the reader does not: they typed
 * "what did @Investing decide?" and that is what their bubble must say, with the
 * mention rendering as a chip the way it always has.
 *
 * Without this the block is simply printed under every mention, which is the
 * same defect the cron marker had in the queue preview — muxpad's plumbing
 * shown to the person it was hidden from.
 */
function forDisplay(event: ChatEvent & { kind: 'user' }): ChatEvent {
  const shown = stripMentionContext(event.text);
  if (shown === event.text) return event;
  const mentions = parseMentionContext(event.text);
  return { ...event, text: shown, ...(mentions.length ? { mentions } : {}) };
}

/**
 * One-line human summary of a tool call's input — the argument shown next to
 * the verb in collapsed tool rows (web chat) and the runner's terminal log.
 * Picks the most identifying string field, collapses whitespace, truncates.
 */
export function summarizeToolInput(_name: string, input: unknown): string {
  if (input && typeof input === 'object') {
    const o = input as Record<string, unknown>;
    for (const k of [
      'command',
      'file_path',
      'path',
      'pattern',
      'url',
      'description',
      'prompt',
      'query',
    ]) {
      if (typeof o[k] === 'string' && o[k]) {
        const v = (o[k] as string).replace(/\s+/g, ' ').trim();
        return v.length > 160 ? `${v.slice(0, 160)}…` : v;
      }
    }
    try {
      return JSON.stringify(o).slice(0, 200);
    } catch {
      return '';
    }
  }
  return '';
}

// A tool_result's `content` is either a string or an array of text blocks.
function flattenContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((b) => {
        if (typeof b === 'string') return b;
        if (b && typeof b === 'object' && typeof (b as { text?: unknown }).text === 'string')
          return (b as { text: string }).text;
        return '';
      })
      .join('');
  }
  return '';
}

function diffOf(raw: Record<string, unknown>): ChatDiff | undefined {
  const tur = raw.toolUseResult;
  if (!tur || typeof tur !== 'object') return undefined;
  const patch = (tur as { structuredPatch?: unknown }).structuredPatch;
  if (!Array.isArray(patch) || patch.length === 0) return undefined;
  const filePath = (tur as { filePath?: unknown }).filePath;
  return {
    ...(typeof filePath === 'string' ? { filePath } : {}),
    patch: patch as StructuredPatchHunk[],
  };
}

/**
 * Normalize one parsed transcript line into chat events. Returns [] for lines
 * that carry no conversational content (mode/system/attachment/queue/
 * file-history-snapshot/etc.), for sub-agent sidechain lines, and for meta
 * plumbing. A single assistant line can yield several events (text + tool_use).
 *
 * Defensive by contract: the JSONL schema is internal/undocumented, so anything
 * unexpected yields [] rather than throwing — the caller streams many lines and
 * one weird line must never break the feed.
 */
export function normalizeTranscriptLine(line: unknown): ChatEvent[] {
  if (!line || typeof line !== 'object') return [];
  const raw = line as Record<string, unknown>;
  if (raw.isSidechain === true) return []; // sub-agent internals
  if (raw.isMeta === true) return [];
  const type = raw.type;
  const uuid = typeof raw.uuid === 'string' ? raw.uuid : '';
  const ts = tsOf(raw);
  const message = raw.message as Record<string, unknown> | undefined;

  if (type === 'user') {
    const content = message?.content;
    if (typeof content === 'string') {
      if (!content.trim() || isPlumbingUserText(content)) return [];
      const id = uuid || `u:${ts}`;
      if (isInterruptMarker(content)) return [interruptNotice(id, ts)];
      const notice = parseNotice(content, id, ts);
      if (notice) return [notice];
      // A cron fire is a user message with a leading marker block — chip +
      // prompt, never raw XML in a bubble.
      const cron = expandCronFire(content, id, ts);
      if (cron) return cron;
      // …and so is a batch of sub-chat reports.
      const reports = expandSpawnDelivery(content, id, ts);
      if (reports) return reports;
      // …and so is the summary the harness reopens a compacted session with.
      const compacted = expandCompaction(content, id, ts);
      if (compacted) return compacted;
      // …and so is the history a transcript rebase leads with.
      const history = expandHistory(content, id, ts);
      if (history) return history;
      // An `@mention`'s handles are for the agent, not the reader — see
      // `forDisplay`.
      return [forDisplay({ kind: 'user', id, ts, text: content })];
    }
    if (Array.isArray(content)) {
      const out: ChatEvent[] = [];
      const diff = diffOf(raw);
      content.forEach((block, i) => {
        // The interrupt marker arrives in EITHER shape — a bare string when the
        // turn was stopped between steps, a one-element text block when it was
        // stopped inside a tool call. The array form used to be dropped whole
        // (this branch only ever read tool_result blocks), so the stop left no
        // trace at all in the rendered transcript.
        if (
          block &&
          typeof block === 'object' &&
          (block as { type?: string }).type === 'text' &&
          typeof (block as { text?: unknown }).text === 'string' &&
          isInterruptMarker((block as { text: string }).text)
        ) {
          out.push(interruptNotice(`${uuid}:${i}`, ts));
          return;
        }
        if (
          block &&
          typeof block === 'object' &&
          (block as { type?: string }).type === 'tool_result'
        ) {
          const b = block as { tool_use_id?: string; is_error?: boolean; content?: unknown };
          const text = flattenContent(b.content);
          // The `reply` tool's ack — pure plumbing for a call that is already
          // rendered as the assistant's own message. Its tool_use never becomes
          // a tool row, so keeping this would put an orphan "result" row under
          // every reply. See REPLY_ACK for why the match is on a sentinel.
          if (text.trim() === REPLY_ACK) return;
          // `muxpad say` rides out in a command's stdout. Lift it into a real
          // message so it survives every fold; what the command printed BESIDES
          // the marker stays on the tool row where it belongs.
          const { said, rest } = splitSaid(text);
          out.push({
            kind: 'tool_result',
            id: `${uuid}:${i}`,
            ts,
            toolUseId: typeof b.tool_use_id === 'string' ? b.tool_use_id : '',
            ok: b.is_error !== true,
            ...(rest ? { text: rest } : {}),
            ...(diff ? { diff } : {}),
          });
          said.forEach((spoken, k) => {
            out.push({
              kind: 'assistant',
              id: `${uuid}:${i}:said${k}`,
              ts,
              text: spoken,
              voice: 'reply',
            });
          });
        }
      });
      return out;
    }
    return [];
  }

  if (type === 'assistant') {
    const content = message?.content;
    if (!Array.isArray(content)) return [];
    const model = typeof message?.model === 'string' ? (message.model as string) : undefined;
    const out: ChatEvent[] = [];
    content.forEach((block, i) => {
      if (!block || typeof block !== 'object') return;
      const b = block as {
        type?: string;
        text?: unknown;
        thinking?: unknown;
        id?: string;
        name?: string;
        input?: unknown;
      };
      const id = `${uuid}:${i}`;
      if (b.type === 'text' && typeof b.text === 'string') {
        if (b.text.trim())
          out.push({ kind: 'assistant', id, ts, text: b.text, ...(model ? { model } : {}) });
      } else if (b.type === 'thinking' && typeof b.thinking === 'string') {
        if (b.thinking.trim()) out.push({ kind: 'thinking', id, ts, text: b.thinking });
      } else if (b.type === 'tool_use') {
        // A `reply` call IS the assistant speaking — normalize it to assistant
        // TEXT here rather than leaving it a tool row. Doing it in the
        // normalizer (not at render time) is what makes a reply behave like
        // every other message everywhere at once: the archive indexes it
        // (INDEXED_KINDS covers 'assistant', not 'tool_use'), search can jump
        // to it, the scroll memory can anchor on it, `muxpad agent transcript`
        // prints it, and the headline writer reads it.
        if (isReplyTool(b.name)) {
          const spoken = replyTextOf(b.input);
          if (spoken.trim())
            out.push({
              kind: 'assistant',
              id,
              ts,
              text: spoken,
              voice: 'reply',
              ...(model ? { model } : {}),
            });
          return;
        }
        out.push({
          kind: 'tool_use',
          id,
          ts,
          toolUseId: typeof b.id === 'string' ? b.id : '',
          name: typeof b.name === 'string' ? b.name : '',
          input: b.input ?? {},
        });
      }
    });
    return out;
  }

  return [];
}
