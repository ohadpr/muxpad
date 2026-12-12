// Claude backend — the Anthropic Agent SDK behind the AgentBackend seam. This
// is the entire Claude/SDK surface of the runner: a persistent streaming
// `query()` session, the in-process MCP question/show-files tools, subagent
// progress, self-titling, the context/model status meter, and the turn queue.
// The harness (../index.ts) owns everything provider-neutral and drives this
// through the AgentBackend methods; this file emits frames via `host.emit`.
import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import {
  type Options,
  type SDKUserMessage,
  createSdkMcpServer,
  query,
  tool,
} from '@anthropic-ai/claude-agent-sdk';
import {
  DISALLOWED_DELEGATION_TOOLS,
  LAUNCH_ACK_RE,
  REPLY_ACK,
  blockText,
  isAgentLaunchTool,
  isMachineMessage,
  needsReplyFallback,
  parseCronMarker,
  subagentLabel,
  summarizeToolInput,
  taskNotificationToolUseId,
} from '@muxpad/shared';
import { z } from 'zod';
import { capsAllower, readAgentInstructions } from '../../agent-instructions.js';
import { readChatModeOverlay, wrapModeNote } from '../../agent-modes.js';
// Every lookup here asks "can the SDK resume this session?", and under a
// pooled account it can only resume from the pool root — so the lookup copies
// a pre-pool transcript in first (see findTranscriptForResume).
import { findTranscriptForResume as findTranscript } from '../../chat/TranscriptReader.js';
import {
  type Account,
  AccountPool,
  type QuotaBlock,
  accountEnv,
  assertSharedHistory,
  assistantQuota,
  quotaBlock,
} from '../../claude-accounts/pool.js';
import { bold, dim } from '../ansi.js';
import { stageForSharing } from '../artifacts-stage.js';
import { type AskOutcome, askUserResultText } from '../ask-outcome.js';
import { AuthHealPolicy, authGiveUpNotice, isAuthFailureText } from '../auth-heal.js';
import { BackgroundCommands } from '../background-commands.js';
import { compactionOverrideOnDisk } from '../compaction-settings.js';
import { RECOVERY_COMPACT_INSTRUCTIONS, contextHeal } from '../context-heal.js';
import type { AgentMode, AgentQuestion, NotifyStatus, RunnerFrame } from '../protocol.js';
import { ReplyBlockTracker, replyToolUseId } from '../reply-stream.js';
import {
  classifyAction,
  gateDenyReason,
  gateEnabled,
  gateQuestion,
  isApproval,
} from '../reversibility.js';
import { completeTitle } from '../self-title.js';
import { markSessionCleared, markSessionTurned, sessionHadTurn } from '../session-marks.js';
import { isSilentTurn, proseSpeaks } from '../silent-turn.js';
import { SubagentRoster } from '../subagent-roster.js';
import type { AgentBackend, BackendOptions, RunnerHost } from './types.js';

// Default model for a FRESH agent chat with no explicit `--model` pin: muxpad
// starts new chats on Opus rather than the account/settings default. A resume
// deliberately gets NO default (undefined) so an existing session keeps the
// model it was running — this only steers brand-new chats. Still switchable
// per-session via the model picker (set-model).
const DEFAULT_AGENT_MODEL = 'opus';

/**
 * The universal muxpad instructions (<dataDir>/agent-instructions.md) PLUS —
 * when the pane launched in Chat mode — the Chat-mode overlay
 * (<dataDir>/chat-mode.md), as an SDK `systemPrompt` option.
 *
 * Injection mechanism for the CLAUDE backend, identical for both blocks: the
 * Agent SDK's NATIVE preset+append — the default claude_code system prompt
 * (with CLAUDE.md, settings, skills all loading exactly as before) plus our
 * text appended. Both files missing/empty → undefined, and the option is
 * omitted entirely (inject nothing, no error).
 *
 * Order matters: the standing instructions describe muxpad's CAPABILITIES,
 * the mode overlay describes HOW to behave. Behavior last, so it reads as the
 * most recent (and therefore governing) instruction.
 *
 * Exported for tests: constructing the backend spawns a real SDK session, so
 * the option-building is the testable seam.
 */
export function claudeSystemPromptOption(
  instructions: string | null,
  modeOverlay: string | null = null,
): Options['systemPrompt'] | undefined {
  const append = [instructions, modeOverlay]
    .filter((s): s is string => !!s?.trim())
    .map((s) => s.trim())
    .join('\n\n');
  return append ? { type: 'preset', preset: 'claude_code', append } : undefined;
}

/**
 * The `reply` tool's description, built from the session's LAUNCH mode.
 *
 * A tool description is a system-prompt-strength instruction, and this one used
 * to open with "your plain assistant text is a private scratchpad they never
 * see" in both modes. In Agent mode that is false — plain text is the voice
 * there — and a live Claude, with no way to check, believed it: measured over
 * live Agent-mode turns, three of five called `reply` and then ALSO wrote a
 * closing recap for an audience they thought did not exist, so the user read
 * the same answer twice, the second time in the third person. With the wording
 * below, zero of seven did.
 *
 * Agent mode therefore gets a description that says plainly what is true of
 * it. The tool stays registered (a mid-session switch cannot add tools) but it
 * now advertises itself as inert until the switch note says otherwise.
 *
 * Exported for tests: constructing the backend spawns a real SDK session, so
 * the description-building is the testable seam.
 */
export function replyToolDescription(): string {
  return [
    'Say something to the user. This is your ONLY voice: your plain assistant text is a private scratchpad they never see, and nothing is delivered until it is the content of a reply call.',
    'The screen already shows your tool calls, their diffs and output, every subagent you launched, and the tool you are running right now. Point at that; restating it is what makes a reply long.',
    'A reply is the answer in its first sentence. Lead with the OUTCOME and the ARTIFACT — the destination a file landed in, the link, the command to run. "Done" on its own is not evidence.',
    'One to three lines is the size, and under 400 characters for the whole turn. Real replies look like: "Fixed — `PaneRuntime.spawn` set `tab_id` before the row existed. Suite green." / "~/Documents/2026-taxes.pdf" / "Three agents are on it. I\'ll come back when the last one lands."',
    'One claim, not a survey: the strongest point and its reason, then OFFER the rest ("two smaller ones, want them?"). Prose, not a document — no bold headings, no bulleted survey. If the answer really wants that shape, write it to a file and reply with the path.',
    'Say it in full when it matters: errors the user must act on (message verbatim), security or data-loss warnings, anything irreversible, and any direct request for depth.',
    // ONE reply, at the END. The previous wording asked for "two to four" and
    // measured a median of three per turn at ~1,600 chars each — the model
    // reported every subagent as it returned, so the user got a stream of walls
    // while the work was still running. Progress is already on screen.
    'Send ONE reply, when you have an answer — not as you go. Do not narrate progress or report subagents as they finish; the roster and the working row already show that live. Your reply ends the turn.',
  ].join(' ');
}

/**
 * The `report` tool's description.
 *
 * ── WHY THE DESCRIPTION IS THE WHOLE INSTRUCTION ────────────────────────────
 * There is deliberately nothing about this in the universal agent instructions.
 * A sentence there would be read by every chat in the install — the overwhelming
 * majority of which are not sub-chats and have nobody to report to — and the
 * cost of a general instruction is paid by every session that does not need it.
 * The tool's own description is read at the moment of relevance and nowhere
 * else, which is exactly when a worker is deciding how to finish.
 *
 * ── WHAT IT MUST GET RIGHT ──────────────────────────────────────────────────
 *  · That the audience is ANOTHER AGENT, not a person. The generator this
 *    replaces had a whole rejection pass for reports that addressed the reader
 *    ("As you can see…"), because a summary written for a human reads as
 *    nonsense in an orchestrator's log.
 *  · That it is not a goodbye. A worker may state a result and carry on, and
 *    the last statement wins — otherwise a worker that learns something after
 *    reporting is held to its first answer.
 *  · That NOT calling it is survivable. muxpad still summarises a worker that
 *    said nothing, so this must read as "say it better", never as "say it or
 *    your work is lost" — a tool whose description implies data loss gets
 *    called defensively on every turn.
 *
 * Exported for tests: constructing the backend spawns a real SDK session, so
 * the description is the testable seam.
 */
export function reportToolDescription(): string {
  return [
    'State the RESULT of your work, for the chat that spawned you. This goes in that chat as your report — it is read by the agent coordinating you, not by a person.',
    'Say what you found or changed, and what it means for the work: the outcome, the evidence (a file, a PR, a number, a command), and anything the coordinator must decide. No greeting, no sign-off, no "as you can see" — write it as a finding, not as a message.',
    'ONE SENTENCE. The card that shows this in the other chat clamps to two lines and the rest is a tap away, so a second sentence is a second sentence nobody reads — put the detail in your chat, where they will land if they want it. A url counts as part of the sentence, not as an excuse for another one.',
    'Call it when you HAVE a result, not when you are finishing: it does not end your turn and it does not close anything. You may keep working afterwards, and if you learn something that changes the answer, call it again — the last statement before your work ends is the one delivered.',
    'If you never call it, muxpad summarises your transcript instead and the chat still gets something. This is the version that says what you meant.',
  ].join(' ');
}

/**
 * The `notify` tool's description — the whole UX of this feature.
 *
 * A tool description is a system-prompt-strength instruction, and for a tool
 * whose effect is a vibration in someone's pocket it is also the only thing
 * standing between "the agent can finally reach me" and "I muted muxpad".
 * Two things it has to do that a naive description does not:
 *
 *  - Say when NOT to call it, concretely. muxpad ALREADY pushes when a turn
 *    ends more than two minutes after the user last typed, so the single most
 *    likely misuse is a notify sitting next to the final reply of a normal
 *    turn — two buzzes, the second one worse. That case is named outright.
 *  - Make every non-delivery a NON-EVENT. A model that reads "held" or "no
 *    devices" as a failure will retry, and a retry loop is the exact thing the
 *    rate limit exists to survive. The outcomes are stated as normal, with the
 *    correct fallback (put it in the reply).
 *
 * Exported for tests: constructing the backend spawns a real SDK session, so
 * the description is the testable seam.
 */
export function notifyToolDescription(): string {
  return [
    "Buzz the user on their phone and their desktop — a real push notification on the lock screen, wherever they are. Tapping it opens THIS chat. It is the only way you can reach someone who isn't looking at the screen.",
    'Call it when something cannot wait for the end of the turn: a long run hit a blocker only they can clear, a deploy or a suite failed, a watch they asked you to keep just fired, or you are about to spend a long time on something they should know about now. Also call it once, with the result, at the end of a long autonomous run (a cron, a wakeup, an overnight batch) they are actually waiting on.',
    'Do NOT call it to announce an ordinary finished turn. A turn that ends more than two minutes after the user last typed already notifies them on its own, so a notify next to your final reply just buzzes them twice, the second time with less news. Do not use it for progress updates, for anything that can wait until they next look at the screen, or twice in a minute — this chat sends at most one notification per minute and the rest are dropped.',
    'The `text` IS the notification: one sentence, on a lock screen, all they get until they tap. Name what happened and what it needs — "staging deploy failed: migration 0042 timed out" or "the 40-file rename is done, 3 conflicts need you" — never "check muxpad" or "I have an update".',
    'If you are a SUB-CHAT, the bar is higher still: your work was asked for by another chat and your result is delivered there, so the automatic paths (a question, the end of your turn, a BEL) deliberately do not buzz anybody. Call this only when the user asked you to reach them, or when you have hit something that stops the work and only they can clear.',
    'The result tells you what happened: sent, held because the user is already at a device, no subscribed device on this server, or dropped by the rate limit. None of those is an error and none is a reason to call again — if it was not sent, say the thing in your reply instead.',
  ].join(' ');
}

// ─── The SDK's task lifecycle → the subagent roster ─────────────────────────
// The SDK reports background work on its own channel, independent of the
// message stream: `task_started` / `task_notification` / `task_updated` edges
// and `background_tasks_changed`, the full live-set LEVEL. That channel is the
// roster's source of truth — the message-shape recognisers (a `Task` tool_use,
// a `<task-notification>` text) only cover what the CONVERSATION happens to
// show, and a background agent's end is routinely not in it.
//
// Split out of the session loop because constructing this backend spawns a real
// SDK session: this is the only way the message SHAPES — every one of whose
// id fields is optional — get a unit test.

const TASK_LIFECYCLE_SUBTYPES = new Set([
  'task_started',
  'task_progress',
  'task_notification',
  'task_updated',
  'background_tasks_changed',
]);

export function isTaskLifecycle(subtype: string): boolean {
  return TASK_LIFECYCLE_SUBTYPES.has(subtype);
}

/** The fields we read, all optional exactly as the SDK declares them. */
export interface TaskLifecycleMessage {
  subtype: string;
  task_id?: string;
  tool_use_id?: string;
  tasks?: Array<{ task_id: string; task_type?: string; description?: string }>;
  patch?: { status?: string; is_backgrounded?: boolean };
  /** `task_notification` only: how it ended, in the SDK's words. */
  status?: string;
  summary?: string;
  duration_ms?: number;
}

/** Task ids whose `task_updated` means the task is OVER. */
const TERMINAL_TASK_STATUSES = new Set(['completed', 'failed', 'killed']);

/**
 * Is this launch a BACKGROUND one? Read off the launching tool_use INPUT, which
 * is where the SDK actually states it.
 *
 * This has to come from a typed field, not from prose. The tool_result texts do
 * NOT distinguish the two reliably: probe-verified (0.3.220), a FOREGROUND
 * Agent's completion carries its own `agentId: <task_id>` trailer, and its body
 * is the subagent's report — which, in a codebase whose agents write about
 * launching agents, can say "async agent launched" as easily as the real ack
 * does. Classifying on that text is how a foreground row gets marked background
 * and becomes unreachable by every end-path that applies to it.
 *
 * Default when the flag is absent: sdk-tools.d.ts says of `Agent`'s
 * `run_in_background?: boolean` — "Agents run in the background by default; you
 * will be notified when one completes." The legacy `Task` name carries no such
 * documented default here, so an unflagged `Task` is treated as foreground.
 */
export function isBackgroundLaunch(name: string, input: unknown): boolean {
  const flag = (input as { run_in_background?: unknown } | null | undefined)?.run_in_background;
  if (typeof flag === 'boolean') return flag;
  return name === 'Agent';
}

/** The machine trailer the SDK appends to a FINISHED agent's tool_result
 *  (`<usage>subagent_tokens: … tool_uses: … duration_ms: …</usage>`).
 *  A launch ack never carries one — probe-verified both ways. */
const COMPLETION_TRAILER_RE = /<usage>[\s\S]*?<\/usage>/;

/** Is this tool_result the immediate "launched" ACK rather than a completion? */
export function isLaunchAck(text: string): boolean {
  return !COMPLETION_TRAILER_RE.test(text) && LAUNCH_ACK_RE.test(text);
}

/**
 * The task id a BACKGROUND launch ack carries, or null.
 *
 * Probe-verified (SDK 0.3.220, seventeen background launches across four runs,
 * counting the repro harness's): the top-level `tool_result` for a
 * `run_in_background` Agent call is always shaped
 *
 *     Async agent launched successfully. (…internal metadata…)
 *     agentId: ae957386e1ac03ddb (internal ID - … Use SendMessage with to: '…')
 *     The agent is working in the background. …
 *
 * This is the ONLY tool_use_id ↔ task_id binding that rides in the conversation
 * itself. The `system/task_started` binding is the SDK's, and its `tool_use_id`
 * is declared OPTIONAL — an omitted one leaves the entry with no task id, and an
 * entry with no task id is invisible to BOTH background end-paths
 * (`reconcileBackground` skips it, `doneByTaskId` cannot match it).
 */
export function launchAckTaskId(text: string): string | null {
  if (!isLaunchAck(text)) return null;
  return /\bagentId:\s*([A-Za-z0-9_-]+)/.exec(text)?.[1] ?? null;
}

export function applyTaskLifecycle(
  roster: SubagentRoster,
  msg: TaskLifecycleMessage,
  // The SAME frames carry the other half of this channel — backgrounded Bash,
  // which the roster is built to ignore and which is what still outlives a turn
  // now that subagents are gone. Optional so every existing caller (and every
  // roster test) is unchanged by its arrival; absent simply means nobody is
  // asking about commands.
  commands?: BackgroundCommands,
): void {
  switch (msg.subtype) {
    // Both bind task id ↔ launching tool_use. Ids we never launched (nested
    // agents, background Bash) are ignored inside bindTask. `task_progress` is
    // here purely as a SECOND chance at the binding: it carries the same pair,
    // and `task_started`'s `tool_use_id` is optional.
    case 'task_started':
    case 'task_progress':
      if (msg.tool_use_id && msg.task_id) {
        roster.bindTask(msg.tool_use_id, msg.task_id);
        // Same pair, different question: which transcript line a running
        // command came from. It binds only if the level has reported it.
        commands?.bind(msg.task_id, msg.tool_use_id);
      }
      break;
    case 'task_notification':
      // BOTH keys: `tool_use_id` is optional on this message and `task_id` is
      // not, so keying only on the former would leave an entry with no edge
      // end-path at all whenever the SDK omits it.
      if (msg.tool_use_id) roster.done(msg.tool_use_id);
      if (msg.task_id) {
        roster.doneByTaskId(msg.task_id);
        // `finish`, not `done`: the same edge, plus the one fact the chat
        // cannot read off its own transcript — how it ended. Queued on the
        // commands object for the session loop to report.
        commands?.finish(msg.task_id, {
          status: typeof msg.status === 'string' ? msg.status : 'completed',
          ...(typeof msg.summary === 'string' ? { summary: msg.summary } : {}),
          ...(msg.tool_use_id ? { toolUseId: msg.tool_use_id } : {}),
          ...(typeof msg.duration_ms === 'number' ? { durationMs: msg.duration_ms } : {}),
        });
      }
      break;
    case 'task_updated': {
      if (!msg.task_id) break;
      const status = msg.patch?.status;
      if (status && TERMINAL_TASK_STATUSES.has(status)) {
        roster.doneByTaskId(msg.task_id);
        commands?.done(msg.task_id);
        break;
      }
      // A paused task may leave the live set without dying — see pauseTask.
      if (status === 'paused') roster.pauseTask(msg.task_id);
      else if (status === 'running') roster.resumeTask(msg.task_id);
      // …and so does one that has just been UN-backgrounded. The level doc lists
      // "a foreground agent being backgrounded" as a membership change, so the
      // inverse drops the task from the live set while the agent runs on.
      // Absence must not kill it.
      if (msg.patch?.is_backgrounded === false) roster.pauseTask(msg.task_id);
      else if (msg.patch?.is_backgrounded === true) roster.resumeTask(msg.task_id);
      break;
    }
    case 'background_tasks_changed':
      roster.reconcileBackground((msg.tasks ?? []).map((t) => t.task_id));
      // The authoritative set, read for the other half of its payload. The
      // roster takes ids only; the type is what separates a command from an
      // agent, so this reads the entries rather than the ids.
      commands?.reconcile(msg.tasks ?? []);
      break;
  }
}

/** The SDK message fields the roster reads. Deliberately structural, so a
 *  RECORDED stream can be replayed through this verbatim. */
export interface SubagentStreamMessage {
  type: string;
  subtype?: string;
  parent_tool_use_id?: string | null;
  message?: { content?: unknown };
}

type ContentBlock = {
  type?: string;
  id?: string;
  name?: string;
  input?: unknown;
  text?: string;
  tool_use_id?: string;
  content?: unknown;
};

function blocksOf(msg: SubagentStreamMessage): ContentBlock[] {
  const c = msg.message?.content;
  if (typeof c === 'string') return [{ type: 'text', text: c }];
  return Array.isArray(c) ? (c as ContentBlock[]) : [];
}

/**
 * EVERY roster mutation the SDK message stream can cause, in one place.
 *
 * Extracted from the session loop for one reason: the loop is unreachable from a
 * test (constructing the backend spawns a real SDK session), and the roster's
 * end-paths have now been got wrong twice while its unit tests — which speak the
 * roster's own API, not the SDK's — stayed green. This function speaks the SDK's
 * wire shapes, so `claude.replay.test.ts` can drive it with message streams
 * RECORDED from a real 0.3.220 session and assert the roster empties.
 *
 * Turn-boundary work lives in {@link applyTurnResult}: it needs the turn's own
 * state (was it interrupted?), not just the message.
 */
export function applySubagentMessage(
  roster: SubagentRoster,
  msg: SubagentStreamMessage,
  commands?: BackgroundCommands,
): void {
  if (msg.type === 'system') {
    if (msg.subtype && isTaskLifecycle(msg.subtype)) {
      applyTaskLifecycle(roster, msg as unknown as TaskLifecycleMessage, commands);
    }
    return;
  }

  // The SDK declares `parent_tool_use_id: string | null` on every message that
  // has one — never optional. Match `null` exactly rather than "not a string",
  // so a degraded frame that omits the field is ignored instead of silently
  // treated as top level (where it could both create and retire rows).
  const parent = msg.parent_tool_use_id;

  // Subagent traffic (parent set): live progress on the parent Task row.
  //
  // NOTE this stream also carries NESTED agents' traffic, tagged with the nested
  // tool_use id (probe-verified, 0.3.220). Those ids are not in the roster and
  // `activity` ignores them — a grandchild's launch AND its end both live inside
  // its parent's stream, so an adopted one could never be retired. That adoption
  // is what made `agents:` climb forever.
  if (typeof parent === 'string') {
    if (msg.type !== 'assistant' && msg.type !== 'user') return;
    let lastTool: string | undefined;
    if (msg.type === 'assistant') {
      for (const b of blocksOf(msg)) {
        if (b.type === 'tool_use' && b.name) {
          const arg = summarizeToolInput(b.name, b.input);
          lastTool = arg ? `${b.name}: ${arg}` : b.name;
        }
      }
    }
    roster.activity(parent, lastTool);
    return;
  }

  if (parent !== null) return;

  if (msg.type === 'assistant') {
    // A Task/Agent call is a subagent LAUNCH. Roster it here, at the parent's
    // tool_use: this is the only message carrying the description AND the
    // run_in_background flag, and a background subagent's first child message
    // can be a minute away.
    for (const b of blocksOf(msg)) {
      if (
        b.type === 'tool_use' &&
        b.name &&
        isAgentLaunchTool(b.name) &&
        typeof b.id === 'string'
      ) {
        roster.launch(
          b.id,
          subagentLabel(b.input) || 'subagent',
          isBackgroundLaunch(b.name, b.input),
        );
      }
    }
    return;
  }

  if (msg.type === 'user') {
    // TOP-LEVEL user traffic is where a subagent's END shows up, in two shapes —
    // both must retire the entry, or a finished agent lingers forever now that
    // nothing expires it on a timer:
    //  1. the parent's own tool_result for the Task call (a FOREGROUND
    //     subagent's completion).
    //  2. the `<task-notification>` the harness injects when a BACKGROUND
    //     subagent finishes, which carries the launching tool-use-id.
    //
    // A background launch's immediate ack is NEITHER — but telling it apart from
    // a completion cannot rest on the launch phrase alone. Probe-verified
    // (0.3.220): a FOREGROUND Agent's completion carries its own `agentId:`
    // trailer and its body is the subagent's report, which in this codebase can
    // say "async agent launched" verbatim. What separates them is the machine
    // `<usage>` trailer only a FINISHED agent gets — see isLaunchAck.
    for (const b of blocksOf(msg)) {
      if (b.type === 'tool_result' && typeof b.tool_use_id === 'string') {
        if (!roster.has(b.tool_use_id)) continue;
        const text = blockText(b.content);
        const taskId = launchAckTaskId(text);
        if (taskId) roster.bindBackgroundTask(b.tool_use_id, taskId);
        // An ack that says "launched" but carries no `agentId:` still PROVES the
        // launch happened, which is the fact `retireUnstarted` needs. Binding a
        // null task id records exactly that: acked, not yet bound. Drop this
        // branch and `launchAcked` becomes unreachable — the turn's `result`
        // then retires a live background agent that simply has not reached its
        // first child message yet (probe: up to 44s).
        else if (isLaunchAck(text)) roster.bindBackgroundTask(b.tool_use_id, null);
        else roster.done(b.tool_use_id);
      } else if (b.type === 'text' && typeof b.text === 'string') {
        const id = taskNotificationToolUseId(b.text);
        if (id) roster.done(id);
      }
    }
  }
}

/**
 * The roster work a turn `result` does. Exported for the same reason as
 * {@link applySubagentMessage}: it is policy, and policy the loop hides is
 * policy nothing tests.
 *
 * Emphatically does NOT clear the roster on a successful turn: a
 * `run_in_background` Task routinely outlives the turn that launched it, and
 * clearing here is what made those subagents vanish from the sidebar the instant
 * the turn ended.
 */
export function applyTurnResult(
  roster: SubagentRoster,
  subtype: string,
  interrupted: boolean,
): void {
  // Push any throttled-but-unsent progress.
  roster.flush();
  // A `Task` tool_use that never actually ran — a retracted refusal leg, a call
  // the harness dropped — produces no task_started, no tool_result and no child
  // traffic, so no end-path can reach it. The turn's end is where "it produced
  // nothing at all" becomes decidable.
  roster.retireUnstarted();
  // …and a turn that was STOPPED or FAILED takes its FOREGROUND subagents down
  // with it silently. Its BACKGROUND ones are a different matter: the SDK
  // announces the kills it makes and the level payload at the interrupt still
  // lists the agents earlier turns launched, which keep running. See
  // retireForeground — retiring everything here was deleting live agents.
  if (interrupted) roster.retireForeground('stopped');
  else if (subtype !== 'success') roster.retireForeground('turn failed');
}

export function createClaudeBackend(host: RunnerHost, opts: BackendOptions): AgentBackend {
  const { emit, log } = host;
  const { requestedSid, requestedModel } = opts;
  let accountPool = AccountPool.open();
  if (accountPool) {
    try {
      assertSharedHistory(accountPool.accounts());
    } catch (err) {
      log(
        dim(
          `Claude account pool unusable (${err instanceof Error ? err.message : String(err)}); falling back to default login`,
        ),
      );
      accountPool.close();
      accountPool = null;
    }
  }
  let account = accountPool?.choose(host.paneId, requestedModel ?? 'opus') ?? null;
  // An exhausted pool may construct an idle child, but cannot deliver work.
  if (accountPool && !account) account = accountPool.accounts().find((a) => a.enabled) ?? null;
  if (account) log(dim(`Claude account: ${account.label} (${account.id})`));
  let activeModel: string | null = requestedModel;
  const triedAccounts = new Set<string>();
  let quotaFailure: QuotaBlock | null = null;
  let quotaPaused = false;
  let quotaTimer: ReturnType<typeof setTimeout> | null = null;
  let recoveryGeneration = 0;
  let recoveryInFlight = false;
  let wakeHistoryRecovery: (() => void) | null = null;
  const unresolvedTools = new Set<string>();
  let uncertainToolResult = false;

  // ── Agent mode (⚡ do / 🧠 deep) ──────────────────────────────────────────
  // The LAUNCH mode is the only one that can reach the SDK as system-prompt
  // material (systemPrompt is fixed at query() construction and the Query
  // control surface has no prompt mutator — see agent-modes.ts). A later
  // switch sets `pendingModeNote`, which rides the next user message as a
  // delimited <muxpad-mode> block.
  let currentMode: AgentMode = opts.mode;
  let pendingModeNote: string | null = null;
  function setMode(next: AgentMode): void {
    if (next === currentMode) return;
    currentMode = next;
    pendingModeNote = wrapModeNote(next, readChatModeOverlay(next));
    log(dim(`mode → ${next} (applies from the next message; the live system prompt is fixed)`));
  }

  // The self-heal startup_cmd is written on hello — BEFORE any turn — so a pane
  // can respawn with `--resume <sid>` for a session that never wrote a
  // transcript. `resume` on a transcript-less sid kills the session ("no
  // conversation found"); start fresh UNDER that id instead, exactly like the
  // headless runner's fresh-mode fallback. Either way the pane keeps the id.
  const resumeSid = requestedSid && findTranscript(requestedSid) ? requestedSid : null;
  // A resume we had to drop. Two very different situations wear the same face
  // on disk — see session-marks.ts — and only the mark can tell them apart.
  // When the session DID talk to someone and its transcript is gone anyway,
  // history is being lost right here, and the old log line ("no transcript
  // YET") said the opposite of the truth. Say it plainly, and reach the user:
  // this is not something they can discover by reading a pane log later.
  let lostHistoryNotice: string | null = null;
  if (requestedSid && !resumeSid) {
    if (sessionHadTurn(requestedSid)) {
      log(
        `${bold('⚠ history lost')} — session ${requestedSid} had turns but its transcript is gone; starting a NEW conversation under that id`,
      );
      log(
        dim(
          '  (the transcript lives in <CLAUDE_CONFIG_DIR|~/.claude>/projects/<cwd>/<sid>.jsonl — a pruned dir, a moved config or a changed HOME all land here)',
        ),
      );
      lostHistoryNotice = `${basename(process.cwd())}: the agent lost its conversation — session ${requestedSid.slice(0, 8)} had history but no transcript on disk, so it restarted empty.`;
    } else {
      log(`no transcript yet for ${requestedSid} — starting the session fresh under that id`);
    }
  }
  const sid = requestedSid ?? randomUUID();
  // The id the live session actually runs under — updated if a resume drifts.
  let liveSid = sid;

  /**
   * Remember that this session has a transcript on disk, so a future respawn
   * that cannot find one knows whether that is normal (never used) or a
   * conversation going missing. See session-marks.ts.
   *
   * The mark is written only once `findTranscript` has actually SEEN the file,
   * never merely because a turn happened: the mark's whole meaning is "a
   * transcript existed here", and recording a turn that produced no file would
   * make every later respawn cry wolf. Called at the end of a completed turn —
   * by then the CLI has written it — and at most once per session id.
   */
  let markedSid: string | null = null;
  function markTurn(): void {
    if (markedSid === liveSid) return;
    if (!findTranscript(liveSid)) return;
    markedSid = liveSid;
    markSessionTurned(liveSid);
  }

  // -------------------------------------------------------------------------
  // Turn queue. Sends arriving from chat are serialized: one user turn in
  // flight at a time, the next yielded to the SDK only after the previous
  // turn's result. (The SDK would accept queued messages, but merging/queuing
  // semantics are its own; explicit serialization keeps turn-start/turn-done
  // accounting exact for the chat UI.)
  // -------------------------------------------------------------------------
  const pendingTexts: string[] = [];
  let inTurn = false;
  // Timestamp of the last message seen from the SDK session — the "is a query
  // actually alive" signal the failed-interrupt disambiguation relies on.
  // NOTE: silent stretches inside a long tool call don't advance it, so the
  // quiet-window reset can false-positive there — which is why it never
  // kick()s the queue (see the stop handler).
  let lastSessionActivityAt = 0;
  // The single pending quiet-window check for a failed interrupt.
  let interruptFailTimer: ReturnType<typeof setTimeout> | null = null;
  let interruptRequested = false;
  let wakeQueue: (() => void) | null = null;
  const kick = () => {
    wakeQueue?.();
    wakeQueue = null;
  };

  // ── Self-heal state (see auth-heal.ts for what this is for) ───────────────
  // Bumped every time the SDK session is (re-)spawned. The user-message
  // generator is bound to ONE epoch: a generator left behind by a re-exec must
  // never hand the next user turn to the dead child, so it returns instead.
  let sessionEpoch = 0;
  /** The text of the turn in flight — what a re-exec has to put back. */
  let currentTurnText: string | null = null;
  /** The message in flight is `/clear`, so the id rotation it causes is
   *  DELIBERATE rather than drift. See the init branch. */
  let clearRequested = false;
  /** The auth message seen during the current turn, if any. */
  let authFailureThisTurn: string | null = null;
  /**
   * Tool calls made in the current turn — the classifier's corroboration.
   *
   * A dead credential fails BEFORE the child reaches a model (0.05 s, $0, one
   * message), so it can never have called anything. A turn that did call
   * something was working, and whatever it wrote about auth is a note about
   * auth. In Chat mode that covers the whole normal shape twice over, since
   * the `reply` that ends a good turn is itself a tool call.
   */
  let toolUsesThisTurn = 0;
  const authHeal = new AuthHealPolicy(
    opts.authHealDelaysMs ? { delaysMs: opts.authHealDelaysMs } : {},
  );
  /**
   * Set by the turn-result branch when a turn died of a dead credential; read
   * by the session loop, which is the only place allowed to tear the session
   * down and build another.
   */
  type HealPlan = {
    delayMs: number;
    attempt: number;
    of: number;
    retry: string | null;
    account?: Account;
    reason?: string;
    generation?: number;
  };
  let healPlan: HealPlan | null = null;
  /** Set by shutdown(): a heal parked on its backoff must not resurrect the
   *  session after the runner has been told to die. */
  let shuttingDown = false;

  // -------------------------------------------------------------------------
  // ask_user: the chat-native question tool. Claude Code's own AskUserQuestion
  // is not offered to SDK-hosted sessions (spike-verified), so the runner
  // provides an equivalent through the SDK's in-process MCP server: the model
  // calls it, the question renders as tappable chips in the chat UI, and the
  // tool call blocks until the answer frame comes back (or the turn is
  // interrupted — Stop resolves it so the session never wedges).
  // -------------------------------------------------------------------------
  interface PendingQuestion {
    qid: string;
    /** The frame, kept so a server reconnect can re-deliver the question. */
    frame: RunnerFrame & { t: 'question' };
    resolve: (outcome: AskOutcome) => void;
  }
  const pendingQuestions = new Map<string, PendingQuestion>();

  /**
   * Resolve ONE pending question, exactly once. Answer, dismiss, Stop and
   * shutdown all come through here, and the delete-before-resolve is what
   * makes "first one wins" true: a card dismissed on the phone while the
   * desktop taps an option resolves the call once, and the loser is a no-op.
   */
  function settleQuestion(qid: string, outcome: AskOutcome): boolean {
    const pq = pendingQuestions.get(qid);
    if (!pq) return false;
    pendingQuestions.delete(qid);
    emit({ t: 'question-done', qid });
    pq.resolve(outcome);
    return true;
  }

  function resolveAllQuestions(reason: 'interrupted' | 'shutdown'): void {
    for (const qid of [...pendingQuestions.keys()]) {
      log(dim(`question withdrawn (${reason})`));
      settleQuestion(qid, { kind: 'withdrawn', reason });
    }
  }

  /**
   * Put a question to the user and BLOCK until it is resolved.
   *
   * Extracted from `ask_user` so the reversibility gate can reuse the exact
   * same machinery — same frame, same tappable chips, same `blocked` pane
   * status, same push, same re-delivery on reconnect. A second approval UI
   * would be a second set of bugs and a second thing for the user to learn.
   *
   * Resolves with an {@link AskOutcome}: answered, DISMISSED by the user (the
   * card's close control), or WITHDRAWN (Stop, or runner shutdown). Those are
   * three different facts and a caller must be able to tell them apart — "the
   * user said no" and "nobody said anything" call for different next moves.
   * There is no timer: see the gate's note on why an unanswered question must
   * not lapse.
   */
  function askUser(questions: AgentQuestion[]): Promise<AskOutcome> {
    const qid = randomUUID();
    return new Promise((resolve) => {
      const frame = { t: 'question', qid, questions } as const;
      pendingQuestions.set(qid, { qid, frame, resolve });
      emit(frame);
    });
  }

  // ── LENGTH BUDGETS ARE TARGETS; ONLY STRUCTURE IS A HARD RULE ─────────────
  /**
   * Trim a display string to its budget, marking that it was trimmed. The
   * counterpart to NOT capping these in the schema: something over budget is
   * rendered short, never refused.
   */
  const clampDisplay = (s: string, max: number): string =>
    s.length > max ? `${s.slice(0, max - 1)}…` : s;

  // A zod `.max()` on a tool argument is NOT advice — it reaches the wire
  // schema as `maxLength` and the MCP layer validates against it, so a string
  // one word over budget comes back to the model as a tool ERROR in the middle
  // of a turn. (Checkable from any agent pane: the tool listing a session
  // actually receives shows `mcp__muxpad__notify` with `"maxLength": 180` and
  // these questions with 16/80/300/500 — the exact zod numbers. An older
  // comment in this file asserted the opposite, that both the Anthropic and
  // OpenAI SDKs strip it; they do not, and `reply` was written around that
  // false belief.)
  //
  // For a DISPLAY string the error is strictly worse than the overflow: a
  // 20-character chip label renders a little wide, while a failed `ask_user`
  // leaves an agent blocked on a decision it could not ask about. So the
  // budgets live in the descriptions, where they steer generation, and the
  // handler clamps what it renders.
  //
  // STRUCTURE stays hard — 1–3 questions, 2–5 options — because a one-option
  // question is not a question and no amount of truncation makes it one. That
  // is a thing the model must fix, which is what a tool error is FOR.
  const OptionSchema = z.object({
    label: z.string().min(1).describe('Concise display text (1–5 words; ~80 chars, then trimmed)'),
    description: z
      .string()
      .optional()
      .describe('What choosing this means (~300 chars, then trimmed)'),
  });
  const QuestionSchema = z.object({
    question: z
      .string()
      .min(1)
      .describe('The complete question, ending with a question mark (~500 chars, then trimmed)'),
    header: z
      .string()
      .min(1)
      .describe('Very short chip label, e.g. "Approach" (~16 chars, then trimmed)'),
    multiSelect: z.boolean().optional().describe('Allow selecting multiple options'),
    options: z.array(OptionSchema).min(2).max(5),
  });

  const askUserTool = tool(
    'ask_user',
    'Ask the user 1–3 multiple-choice questions when you are blocked on a decision only they can make. Each question renders as tappable options in the muxpad chat UI (the user may also type a custom answer). Use it sparingly: for reversible choices with a sensible default, proceed without asking. The user can also DISMISS the question; the result then begins `[ask_user: dismissed]` and means they declined to choose — not consent to any option.',
    { questions: z.array(QuestionSchema).min(1).max(3) },
    async (args) => {
      // Clamped HERE rather than at the schema — see the budgets note above.
      const questions: AgentQuestion[] = args.questions.map((qq) => ({
        question: clampDisplay(qq.question, 500),
        header: clampDisplay(qq.header, 16),
        multiSelect: qq.multiSelect === true,
        options: qq.options.map((o) => ({
          label: clampDisplay(o.label, 80),
          ...(o.description ? { description: clampDisplay(o.description, 300) } : {}),
        })),
      }));
      log(`${bold('? asking user')} ${questions.map((qq) => qq.header).join(', ')}`);
      const outcome = await askUser(questions);
      if (outcome.kind === 'answered')
        log(dim(`answered: ${outcome.answers.map((a) => a.answers.join(', ')).join(' · ')}`));
      else log(dim(`question ${outcome.kind}`));
      return { content: [{ type: 'text' as const, text: askUserResultText(outcome) }] };
    },
  );

  // Let the agent SHOW files in the chat: screenshots, videos, or documents.
  // Each local path is copied (server-side, disk-to-disk) into the pane's
  // served attachment dir; the returned served paths go verbatim into the
  // agent's reply, where muxpad renders them by type — images/videos inline
  // (multiple → a gallery), other files as a click-to-open chip. No server to
  // start, no Linear round-trip.
  const showFilesTool = tool(
    'show_files',
    'Show files to the user directly in THIS chat: screenshots, images, videos (mp4/webm), or documents (pdf, csv, txt, json, …). Save the file(s) locally first (e.g. `screencapture`, an ffmpeg/webm recording, or write a report), then pass their ABSOLUTE paths. Each is served and a path returned; include those returned paths in your reply — one per line, bare paths (not markdown links) — and they render inline: images/videos as thumbnails (several → a gallery), other files as a download chip. Use whenever the user asks to see/be shown something, or when a file is the best way to share output.',
    {
      paths: z
        .array(z.string())
        .min(1)
        .describe('Absolute paths of local files to show (images, videos, or documents).'),
    },
    async (args) => {
      const served: string[] = [];
      const failed: string[] = [];
      for (const p of args.paths) {
        const staged = stageForSharing(p);
        try {
          const res = await fetch(`${host.apiUrl}/api/panes/${host.paneId}/attachments/by-path`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ path: staged.path }),
          });
          if (!res.ok) {
            failed.push(`${basename(p)} (${res.status}: ${(await res.text()).slice(0, 120)})`);
            continue;
          }
          const { path } = (await res.json()) as { path: string };
          served.push(path);
        } catch (err) {
          failed.push(`${basename(p)} (${(err as Error).message})`);
        } finally {
          staged.done();
        }
      }
      log(
        `${bold('▸ show_files')} ${dim(`${served.length} shown${failed.length ? `, ${failed.length} failed` : ''}`)}`,
      );
      if (served.length === 0)
        return {
          content: [
            { type: 'text' as const, text: `Could not show any file: ${failed.join('; ')}` },
          ],
          isError: true,
        };
      const lines = [
        'Displayed to the user. Include these exact paths in your reply — one per line, bare paths (not markdown links) — so they render inline:',
        ...served,
      ];
      if (failed.length) lines.push(`(Failed: ${failed.join('; ')})`);
      return { content: [{ type: 'text' as const, text: lines.join('\n') }] };
    },
  );

  // -------------------------------------------------------------------------
  // notify: the agent deliberately reaching the user's DEVICES.
  //
  // Push used to be one heuristic: a turn that ends more than two minutes after
  // the user's last message notifies, everything else doesn't. That is a decent
  // default and it was the ONLY signal, so a five-second turn carrying
  // something urgent could not reach a phone and a ten-minute turn carrying
  // nothing always did. The agent is the one thing in the system that knows
  // which is which; this is where it gets to say so.
  //
  // The runner is a separate process and cannot touch the PushService, so the
  // mechanism is a frame out and a `notify-result` back (see protocol.ts). The
  // round trip is not ceremony: the server owns the rate limit, the presence
  // check and whether any device is even subscribed, and the tool's whole
  // contract is that it tells the model the truth about which of those
  // happened rather than claiming a delivery it cannot observe.
  // -------------------------------------------------------------------------

  /** How long to wait for the server's `notify-result` before giving up on it.
   *  Reached only by a server too old to know the frame — runners are
   *  version-skewed by design — so the answer is a neutral "no acknowledgement",
   *  never a throw that would derail the turn. */
  const NOTIFY_ACK_TIMEOUT_MS = 5_000;
  const pendingNotifies = new Map<string, (status: NotifyStatus | 'no-ack') => void>();

  /** The server's answer to a `notify` (harness → AgentBackend.notifyResult). */
  function notifyResult(nid: string, status: NotifyStatus): void {
    const resolve = pendingNotifies.get(nid);
    if (!resolve) return; // already timed out, or never ours
    pendingNotifies.delete(nid);
    resolve(status);
  }

  /** What the MODEL reads back. Each one says plainly whether the user was
   *  reached and what to do instead — a retry is never the answer. */
  const NOTIFY_RESULT_TEXT: Record<NotifyStatus | 'no-ack', string> = {
    sent: "Sent — it is on the user's devices now.",
    'held-active':
      'Not sent: the user is actively using a device right now, so they can already see this chat. Nothing more to do — this is normal, do not call again.',
    'no-devices':
      'Not sent: no device is subscribed to push on this server, so notifications are a no-op here. Say it in your reply instead; do not call again.',
    'held-subchat':
      "Not sent: this is a sub-agent, and a sub-agent does not ring the user's phone for its ordinary work. Your result reaches the chat that spawned you — put it there. Do not call again.",
    'rate-limited':
      'Dropped: this chat already sent a notification within the last minute. Put this in your reply instead; do not call again.',
    unavailable:
      'Not sent: this server has no push configured. Say it in your reply instead; do not call again.',
    'no-ack':
      'Sent, but the server did not acknowledge it, so delivery is unconfirmed. Do not call again — say it in your reply too.',
  };

  const reportTool = tool(
    'report',
    reportToolDescription(),
    {
      text: z
        .string()
        .min(1)
        .describe(
          'The result, in ONE SENTENCE: outcome, the evidence (a number, a path, a url), and anything they must decide. No greeting, no sign-off, no second sentence.',
        ),
    },
    async (args) => {
      const text = args.text.trim();
      if (!text) {
        return {
          content: [{ type: 'text' as const, text: 'Nothing recorded — `text` was empty.' }],
        };
      }
      // DROPPED, not queued, when the socket is down — the same rule `notify`
      // follows and for the same reason: a frame nobody can receive is latency
      // in the middle of a turn. The generator still covers this worker, which
      // is why the model is told it can simply carry on.
      if (!host.connected()) {
        log(`${bold('✗ report')} ${dim('not connected to muxpad — dropped')}`);
        return {
          content: [
            {
              type: 'text' as const,
              text: 'Not recorded: this chat is not connected to muxpad right now. Carry on — muxpad will summarise your transcript instead.',
            },
          ],
        };
      }
      emit({ t: 'report', text });
      log(`${bold('⇥ report')} ${dim(clampDisplay(text.replace(/\s+/g, ' '), 120))}`);
      return {
        content: [
          {
            type: 'text' as const,
            // NO ACK THEATRE. It says what happened and what the model may do
            // next, because the one thing that must not follow this call is a
            // worker deciding its turn is over.
            text: 'Recorded as your result for the chat that spawned you. It is delivered when your work ends; call again if it changes. Carry on.',
          },
        ],
      };
    },
  );

  const notifyTool = tool(
    'notify',
    notifyToolDescription(),
    {
      text: z
        .string()
        .min(1)
        .describe(
          'The notification body — one sentence, naming what happened and what it needs, in about 180 characters (longer is trimmed). This is all the user sees until they tap it.',
        ),
    },
    async (args) => {
      // Newlines are invisible in a notification body and a lock screen collapses
      // them anyway; do it here so what we log is what they will read.
      //
      // The length is TRIMMED, not refused. It used to be a zod `.max(180)`,
      // which reaches the wire as `maxLength` and fails validation — turning
      // the one call that is only ever made because something cannot wait into
      // a mid-turn tool error, on a tool whose entire contract is "never give
      // the model something to retry". ws.ts clamps the body to the same two
      // lines before it reaches a device; this keeps the pane log honest about
      // what was actually delivered. (Two constants, deliberately equal —
      // NOTIFY_BODY_MAX in ws.ts is the server's own bound on a runner it does
      // not trust to be the same version as itself.)
      const text = clampDisplay(args.text.replace(/\s+/g, ' ').trim(), 180);
      if (!text) {
        return { content: [{ type: 'text' as const, text: 'Nothing sent — `text` was empty.' }] };
      }
      // A frame emitted while the socket is down is DROPPED, not queued (see
      // RunnerHost.emit), so waiting five seconds for an ack that cannot come
      // is pure latency in the middle of a turn.
      if (!host.connected()) {
        log(`${bold('✗ notify')} ${dim('not connected to muxpad — dropped')}`);
        return {
          content: [
            {
              type: 'text' as const,
              text: 'Not sent: this chat is not connected to muxpad right now. Say it in your reply instead.',
            },
          ],
        };
      }
      const nid = randomUUID();
      const status = await new Promise<NotifyStatus | 'no-ack'>((resolve) => {
        const timer = setTimeout(() => {
          pendingNotifies.delete(nid);
          resolve('no-ack');
        }, NOTIFY_ACK_TIMEOUT_MS);
        // Don't hold the process open on an ack that may never come.
        timer.unref?.();
        pendingNotifies.set(nid, (s) => {
          clearTimeout(timer);
          resolve(s);
        });
        emit({ t: 'notify', nid, text });
      });
      log(
        `${bold(status === 'sent' ? '🔔 notify' : '✗ notify')} ${status === 'sent' ? text : dim(`${status} — ${text}`)}`,
      );
      return { content: [{ type: 'text' as const, text: NOTIFY_RESULT_TEXT[status] }] };
    },
  );

  // -------------------------------------------------------------------------
  // reply: the agent's VOICE in Chat mode.
  //
  // The mechanism, not the plea. `chat-mode.md` has asked for brevity since
  // modes shipped and it demonstrably is not enough — you send the agent to do
  // something and it writes back two pages of deliberation and asks a question
  // it could have answered itself. Asking a model to be brief costs it nothing.
  //
  // What works is making deliberation FREE and speech EXPENSIVE: plain
  // assistant text becomes a private scratchpad the user never sees, and the
  // only way to reach them is a deliberate tool call. Reasoning stays
  // unlimited; every user-facing word is now a decision.
  //
  // Registered UNCONDITIONALLY, in both modes, even though only Chat mode
  // hides plain text. A pane that launched in Agent mode and was switched to
  // Chat mid-session cannot gain new tools — `mcpServers` is fixed at query()
  // construction, exactly like `systemPrompt` — and a Chat-mode session with no
  // `reply` tool is a session with no voice at all.
  //
  // …but "in Agent mode the tool is simply an unused one" was WRONG, and a
  // live model proved it: THREE of five Agent-mode turns called `reply`,
  // because the description asserted "your plain assistant text is a private
  // scratchpad they never see" — which in Agent mode is a lie the model has no
  // way to check. The user saw the answer twice: once as the reply bubble,
  // then again as a third-person recap ("Told the user, and offered to…"),
  // because the model wrote its closing prose believing nobody would read it.
  //
  // So the DESCRIPTION is built per-session from the launch mode. It is the
  // one lever available: the text is fixed at query() construction alongside
  // `systemPrompt` and `mcpServers`, and the launch mode is exactly what the
  // system prompt was built from, so the two always agree. A mid-session
  // switch still gets its tool (see wrapModeNote, which restates the contract
  // in-conversation and, in the agent→chat direction, is the thing that
  // overrides this description).
  //
  // Counting lives here because this is the only place a reply can happen, and
  // the turn-result guard below needs the count.
  // -------------------------------------------------------------------------
  let repliesThisTurn = 0;
  /**
   * Has this turn already streamed prose, so a NEW text block needs a blank
   * line in front of it?
   *
   * The preview buffer is a raw concatenation of `text_delta`s, and the SDK
   * emits one text block per paragraph the agent writes — with nothing between
   * them. So two consecutive progress lines arrived as
   * "…what the agent actually did." + "Got the user's asks…" and were drawn as
   * one run-on sentence, "did.Got", for the whole time the turn was live. The
   * landed events are separate and render correctly, so this was only ever
   * visible in the preview — which is exactly where a reader watches a long
   * turn, so it was visible most of the time.
   */
  let streamedTextThisTurn = false;
  /**
   * DID THIS TURN PUT ANYTHING IN THE CHAT?
   *
   * Prose, a reply, or a `muxpad say` — the three ways a turn reaches the log
   * as something to read. Tool calls are not: they collapse into a run nobody
   * expands (`dropSilentCardFires` drops the whole thing, chip included).
   *
   * It exists for the SIDEBAR's bold mark. An hourly card refresh that says
   * nothing was bolding its chat every hour — reported as "@Investing keeps
   * showing as new message but nothing is happening there" — because the
   * server bolds on every turn-done and had no way to tell a turn that spoke
   * from one that did not. See ws.ts's turn-done handler.
   */
  let saidSomethingThisTurn = false;
  // Reply tool calls currently being GENERATED, so their argument deltas can be
  // decoded into speakable text before the call runs (see reply-stream.ts).
  const replyBlocks = new ReplyBlockTracker();
  // The turn's FIRST reply, not its last. The contract asks for one reply that
  // LEADS with the outcome, and allows a short run when there is a genuinely
  // separate second thing — so when a turn does send more than one, the later
  // ones are routinely the caveat ("one note: the calls ran in parallel") and
  // the first one is the answer. A push that quotes the trailing aside tells
  // the user the least useful thing the agent said.
  let firstReplyText = '';
  const replyTool = tool(
    'reply',
    replyToolDescription(),
    {
      text: z.string().min(1).describe(
        // The budget is stated HERE, in prose, as a TARGET rather than a cap —
        // the named exemptions above must stay reachable.
        //
        // It used to be stated here AND enforced as `.max(4000)`, on the
        // reasoning that "a schema maxLength would be theatre — both the
        // Anthropic and OpenAI SDKs strip it off the wire schema". That
        // reasoning was wrong (see the budgets note further up: the constraint
        // is right there in the tool listing a live session receives), so the
        // cap was real — and a reply is the ONE argument where a validation
        // error is unrecoverable in kind. Chat mode has no other channel out:
        // a refused `reply` is a turn that ends with zero replies, which the
        // guard covers by promoting the model's private scratchpad into the
        // user's answer. The 4,200-character security warning the exemption
        // exists for was exactly the shape that hit it.
        'What the user reads. Markdown renders. One to three lines is the normal size; go longer only for an error, a security or data-loss warning, an irreversible action, or when depth was asked for.',
      ),
    },
    async (args, extra) => {
      const text = args.text.trim();
      if (!text) return { content: [{ type: 'text' as const, text: REPLY_ACK }] };
      repliesThisTurn++;
      if (!firstReplyText) firstReplyText = text;
      // Feed the self-titler too: in Chat mode the plain text it would
      // otherwise read is scratchpad, and a title drawn from scratchpad
      // describes the agent's process rather than the conversation.
      if (!titleGenerated && firstAssistantText.length < 500) firstAssistantText += `${text}\n`;
      log(`${bold('↪ reply')} ${text.length > 200 ? `${text.slice(0, 200)}…` : text}`);
      // ── The wire frame ────────────────────────────────────────────────────
      // This used to emit NOTHING, and the reasoning was sound for text: the
      // call is already in the transcript, the transcript tail is how every
      // message reaches an open chat, and a second DELIVERY path would race it
      // and render the reply twice.
      //
      // It does not survive voice. The transcript only has this reply once the
      // whole tool_use block finished generating, and the chat only learns
      // within 250 ms of that — so a voice turn could not start speaking until
      // the agent had stopped talking. `speak` is not a second delivery path:
      // it is a SIGNAL, on a frame kind the chat UI has no branch for, so it
      // cannot draw a bubble however badly a consumer behaves. The transcript
      // remains the one thing that renders.
      //
      // The id is the reply's transcript identity, read from MCP's `_meta`
      // (live-probed — see replyToolUseId), so a consumer can line a spoken
      // reply up with the bubble that appears for it. Missing id → a null,
      // never a throw: an SDK that renames that key costs us correlation, not
      // the reply.
      emit({
        t: 'speak',
        id: replyToolUseId(extra) ?? randomUUID(),
        text,
        n: repliesThisTurn,
      });
      return { content: [{ type: 'text' as const, text: REPLY_ACK }] };
    },
  );

  // -------------------------------------------------------------------------
  // Subagent roster. Subagent messages arrive on the same stream with
  // parent_tool_use_id set; count them per task and forward throttled live
  // progress so the chat's Task row shows "running · N steps · lastTool"
  // instead of sitting inert for minutes.
  //
  // The lifecycle rules (durable, no decay window, the four end-paths that
  // make that safe, and why membership is top-level launches ONLY) live in
  // SubagentRoster — extracted so they are testable without spawning a real
  // SDK session.
  // -------------------------------------------------------------------------
  const subagents = new SubagentRoster(
    (progress) => emit({ t: 'subagent', progress }),
    (line) => log(dim(line)),
  );
  // The other half of the same SDK channel: Bash calls the model backgrounded,
  // which keep running after the turn ends. The roster cannot hold them (no
  // top-level launch to see) and now has nothing else to hold either, since
  // subagents are disallowed above. See background-commands.ts.
  const backgroundCommands = new BackgroundCommands();
  /**
   * The last size the SERVER was told about, so the drain is reported as an
   * EDGE rather than on every level message. The server only needs to know
   * when the answer to "is anything still running" changes.
   */
  let lastBackgroundLive = 0;
  /** The last SET reported, as a sorted id key — see reportBackground. */
  let lastBackgroundKey = '';
  /**
   * The field, only when it says something. Absent already means "nothing
   * running" everywhere that reads it (every other backend sends no such
   * field), so a `background: 0` on every turn-done would be noise on the wire
   * and a change every existing consumer and test had to absorb for nothing.
   */
  const backgroundField = (): { background?: number } =>
    backgroundCommands.size > 0 ? { background: backgroundCommands.size } : {};
  /**
   * `silent: true` when this turn put NOTHING in the chat — no prose, no
   * reply, no `muxpad say`.
   *
   * Only for a turn nobody typed. A human-started turn that ends quiet still
   * marks the chat: somebody is waiting on it, and "it finished" is news even
   * when the agent had nothing to add. A cron's hourly card refresh is the
   * opposite case, and it was bolding its chat every hour for nothing — see
   * ws.ts, which is the only consumer.
   *
   * The field is ABSENT unless true, like `background` above: absent reads as
   * "mark it" everywhere, which is both the old behaviour and what every other
   * backend will keep sending.
   */
  /**
   * ALWAYS SENT, both ways round — see the field's own note in protocol.ts.
   *
   * It used to be `{ silent: true }` or nothing, which left the server unable
   * to tell "this turn spoke" from "this runner is too old to say". That
   * mattered because a runner outlives every deploy: the Investing pane's was
   * three weeks old, so the fix for its hourly card refresher could not reach
   * the one pane that needed it.
   */
  const silentField = (): { silent: boolean } => ({
    silent: isSilentTurn({
      human: turnHuman,
      said: saidSomethingThisTurn,
      replies: repliesThisTurn,
    }),
  });
  const reportBackground = (): void => {
    const commands = backgroundCommands.list();
    const live = commands.length;
    // ── DEDUPED ON THE SET, NOT THE COUNT ──────────────────────────────
    // It compared sizes, which is right for "is anything running" and wrong
    // the moment the chat LISTS them: one command finishing as another starts
    // leaves the count identical and every id stale, so the panel would name
    // work that had already ended.
    //
    // The LAUNCHER is part of the key too. `task_started` can bind a command
    // to its tool_use AFTER the level first reported it, and that binding is
    // the only thing that lets the chat show the command's text and output —
    // keying on ids alone left the chat holding the unbound copy for the
    // command's whole life. Still the set, still no timer: an entry gaining
    // its launcher is a change to what the set says, nothing more.
    const key = commands
      .map((c) => `${c.taskId}:${c.toolUseId ?? ''}`)
      .sort()
      .join(',');
    if (key === lastBackgroundKey) return;
    lastBackgroundKey = key;
    lastBackgroundLive = live;
    emit({
      t: 'background',
      live,
      commands: commands.map((c) => ({
        taskId: c.taskId,
        ...(c.toolUseId ? { toolUseId: c.toolUseId } : {}),
        ...(c.description ? { description: c.description } : {}),
      })),
    });
  };
  /** How often a live roster entry re-announces itself when the SDK is silent. */
  const SUBAGENT_KEEPALIVE_MS = 5_000;
  // Keepalive: re-announce every live entry on a fixed tick so the server's
  // copy (and the per-row busy dot) stays fresh through the long silent tool
  // calls the P1 experiment measured. Cheap — one small frame per live
  // subagent per tick, and nothing at all when the roster is empty.
  const subagentKeepalive = setInterval(() => subagents.announceAll(), SUBAGENT_KEEPALIVE_MS);
  subagentKeepalive.unref?.();

  // -------------------------------------------------------------------------
  // Self-titling. Interactive Claude Code writes `ai-title` records into the
  // transcript; SDK-hosted sessions don't (verified: no ai-title lines, and
  // getSessionInfo().summary just echoes the first prompt). So after the first
  // completed turn of a FRESH session, generate a title ourselves with a cheap
  // one-shot haiku query and send it to the server, which names the pane/tab
  // (user renames always win there). Fire-and-forget — never blocks the queue.
  // -------------------------------------------------------------------------
  let firstUserText: string | null = null;
  let firstAssistantText = '';
  let titleGenerated = false;
  // The current turn's most recent assistant prose — rides along on turn-done so
  // the push notification can say WHAT the agent finished with, not just "done".
  let lastAssistantText = '';
  /** Did a real (non-synthetic, non-error) assistant message land this turn?
   *  See the quota-recovery branch: an answered turn must never be replayed. */
  let answeredThisTurn = false;
  /** The transcript id of {@link lastAssistantText}'s block, so the reply
   *  guard's promoted speech can share an identity with the bubble that
   *  renders for it. Null when the SDK message carried no uuid. */
  let lastAssistantTextId: string | null = null;
  /**
   * Was the CURRENT turn started by somebody who is waiting for an answer?
   *
   * True for a real chat send and for another agent's `muxpad agent send` (both
   * arrive as queued user text, and both have a waiter). False for an
   * autonomous turn — a scheduled wakeup, a background subagent completing, a
   * cron fire — and false for a slash command, which is an instruction to the
   * session rather than a question to the agent. This is the input to the
   * reply guard; see needsReplyFallback.
   */
  let turnHuman = false;
  /** This turn was fired by a cron — see proseSpeaks. */
  let turnCron = false;

  /**
   * EVERYTHING A TURN STARTS CLEAN — in one place, because there are two ways
   * in.
   *
   * A turn begins either from a dequeued message or autonomously (a wakeup or
   * a cron firing inside the persistent session), and each entry used to carry
   * its own hand-written block of sixteen assignments. They were identical
   * bar one field, which is the good case: the bad case is a fifteenth fact
   * added to one of them and not the other, after which it leaks from the
   * previous turn into this one, and only on whichever path nobody edited.
   *
   * The flags this resets are PER-TURN facts. The session's own lifecycle —
   * `shuttingDown`, `quotaPaused`, `recoveryInFlight` — deliberately survives,
   * because those outlive any single turn and resetting them here is how a
   * paused session would quietly resume.
   *
   * `clearRequested` is NOT here: `/clear` only ever arrives as a dequeued
   * message, so the autonomous path has nothing to say about it, and setting
   * it from here would be inventing a transition the caller did not make.
   */
  const beginTurn = (
    text: string | null,
    kind: 'human' | 'cron' | 'relay' | 'slash' | 'autonomous',
  ) => {
    inTurn = true;
    interruptRequested = false;
    lastAssistantText = '';
    answeredThisTurn = false;
    repliesThisTurn = 0;
    streamedTextThisTurn = false;
    saidSomethingThisTurn = false;
    firstReplyText = '';
    currentTurnText = text;
    authFailureThisTurn = null;
    quotaFailure = null;
    unresolvedTools.clear();
    uncertainToolResult = false;
    toolUsesThisTurn = 0;
    turnCron = kind === 'cron';
    // Only a person is owed a reply. A cron is a relay, a slash command talks
    // to the session rather than the agent, and nobody asked for an
    // autonomous turn at all. `relay` is every OTHER thing muxpad injects — a
    // sub-chat's report, a cron result, a rebase briefing, a task
    // continuation — all of which used to land here as `human`.
    turnHuman = kind === 'human';
  };
  /**
   * The message whose send has already triggered ONE compaction.
   *
   * The budget is one per message, and this is the whole of it: a single
   * message can be larger than the window on its own, and compacting the
   * history again cannot make room for it — it would only spend the rest of
   * the conversation in a loop that cannot succeed. See context-heal.ts.
   */
  let contextHealed: string | null = null;

  /** One-line snippet of assistant prose for a push body — strip the loudest
   *  markdown, collapse whitespace, truncate. Empty → undefined (caller falls
   *  back to a generic line). */
  function notifySnippet(text: string): string | undefined {
    const s = text
      .replace(/```[\s\S]*?```/g, ' ') // fenced code
      .replace(/`([^`]+)`/g, '$1') // inline code
      .replace(/\*\*|__|\*|_/g, '') // emphasis
      .replace(/^\s{0,3}#{1,6}\s+/gm, '') // heading markers
      .replace(/^\s*[-*>]\s+/gm, '') // list / quote markers
      .replace(/\s+/g, ' ')
      .trim();
    if (!s) return undefined;
    return s.length > 120 ? `${s.slice(0, 120)}…` : s;
  }

  async function generateTitle(): Promise<void> {
    if (titleGenerated || !firstUserText) return;
    titleGenerated = true;
    try {
      const title = await completeTitle(firstUserText, firstAssistantText);
      if (!title) return;
      log(dim(`titled: ${title}`));
      emit({ t: 'title', title });
      process.stdout.write(`\x1b]0;✳ ${title}\x07`);
    } catch (e) {
      log(dim(`title generation failed: ${e instanceof Error ? e.message : String(e)}`));
    }
  }

  /**
   * The session's user-turn stream, bound to the SDK session epoch that owns
   * it. A re-exec bumps the epoch, so the generator feeding the DEAD child
   * returns rather than racing the new one for the next queued message — the
   * `wakeQueue` slot holds exactly one waiter and both generators want it.
   */
  async function* userMessages(epoch: number): AsyncGenerator<SDKUserMessage> {
    while (epoch === sessionEpoch) {
      while (epoch === sessionEpoch && !inTurn && !quotaPaused && pendingTexts.length > 0) {
        if (accountPool && account) {
          const next = accountPool.choose(
            host.paneId,
            activeModel ?? requestedModel ?? 'opus',
            new Set(),
            account.id,
          );
          if (!next) {
            quotaPaused = true;
            const reason =
              'All Claude accounts are unavailable. Request saved; use /retry after an account resets.';
            // SAVED MEANS MOVED, NOT COPIED.
            //
            // This saved `pendingTexts[0]` and left it in the queue, so one
            // message existed in two places with no memory that they were the
            // same one. Two ways that bit:
            //   · the user does the natural thing after "Request saved" and
            //     retypes it, so the queue becomes [M, M] and it runs twice;
            //   · the user moves on and sends N instead — the next send clears
            //     `quotaPaused`, the loop resumes, and takes the STALE M off
            //     the front of the queue, running the message they had
            //     abandoned instead of the one they just typed.
            // Shifting it out makes the pending row the single copy, which is
            // what `/retry` already assumes when it unshifts it back.
            const saved = pendingTexts.shift() as string;
            accountPool.savePending(host.paneId, liveSid, saved, reason);
            log(reason);
            emit({ t: 'turn-done', ok: false, error: reason });
            break;
          }
          if (next.id !== account.id) {
            if (backgroundCommands.size || subagents.values().length) {
              quotaPaused = true;
              emit({
                t: 'turn-done',
                ok: false,
                error:
                  'Claude account switch is waiting for background work. Use /retry once it finishes.',
              });
              break;
            }
            healPlan = {
              delayMs: 0,
              attempt: 1,
              of: 1,
              retry: null,
              account: next,
              reason: 'previous account is cooling down',
              generation: recoveryGeneration,
            };
            retireSession();
            return;
          }
        }
        const text = pendingTexts.shift() as string;
        if (firstUserText === null) firstUserText = text;
        // A cron fire is a relay, not a person: the scheduler wrote it and
        // nobody is sitting there, so it may legitimately end silent. Read off
        // the message itself (the marker rides the text), exactly as ws.ts's
        // `isHumanMessage` does — a flag would be lost across the durable queue
        // and a server restart. A slash command is the user talking to the
        // SESSION (`/compact`, `/clear`), not asking the agent anything.
        //
        // …AND IT SAID "EXACTLY AS ws.ts DOES" WHILE DOING SOMETHING ELSE.
        // ws.ts asks `isMachineMessage`, which knows every injected type; this
        // asked `parseCronMarker`, which knows one. So a sub-chat's REPORT
        // reached its parent classified as the user typing — the turn could
        // not end quietly, and the parent answered a message nobody sent. That
        // is how `Build reading app for 4-year-old` went bold overnight, and
        // it is the mechanism behind "sub chats keep bugging me" in general.
        // The shared predicate is now the only reader of provenance here.
        beginTurn(
          text,
          parseCronMarker(text) !== null
            ? 'cron'
            : text.startsWith('/')
              ? 'slash'
              : isMachineMessage(text)
                ? 'relay'
                : 'human',
        );
        // `/clear` is the one message whose SIDE EFFECT is a new session id.
        // Remembered from here (not from slash(), which only queues it) so the
        // id rotation it causes can be told apart from a drift nobody asked
        // for — see the init branch. Set per dequeued message, so it is also
        // reset by the next one: a rotation that arrives after the clear's own
        // result still counts, a rotation after the next message does not.
        clearRequested = text === '/clear';
        emit({ t: 'turn-start' });
        log(`${bold('▸ user')} ${text.length > 200 ? `${text.slice(0, 200)}…` : text}`);
        // A pending mode switch rides the next REAL message. Slash commands
        // (`/compact`, `/clear`) are executed in-band by the CLI and must
        // reach it as the bare command — prefixing one would turn it into
        // ordinary prose — so the note stays pending past them.
        let content = text;
        if (pendingModeNote && !text.startsWith('/')) {
          content = `${pendingModeNote}\n\n${text}`;
          pendingModeNote = null;
        }
        yield {
          type: 'user',
          message: { role: 'user', content },
          parent_tool_use_id: null,
        };
      }
      if (epoch !== sessionEpoch) return;
      await new Promise<void>((r) => {
        wakeQueue = r;
      });
    }
  }

  // -------------------------------------------------------------------------
  // The Claude session. Streaming input keeps ONE process alive across every
  // turn — so in-session state (scheduled wakeups, background tasks, warm
  // context) survives between chat messages, which per-turn `claude -p` spawns
  // structurally could not.
  // -------------------------------------------------------------------------
  const startModel = requestedModel ?? (resumeSid ? null : DEFAULT_AGENT_MODEL);

  // Universal muxpad instructions + the launch mode's overlay, read at
  // injection time (session construction). Applies to fresh AND resumed
  // sessions alike — it's session-level system-prompt material, not a
  // message. Agent mode contributes nothing, so an Agent-mode pane's prompt
  // is byte-for-byte what it was before modes existed.
  // The MACHINE decides which connector manuals are described at all: the
  // server passes `MUXPAD_CAPS` for the pane (PaneRuntime), and a capability
  // missing from it has its block cut rather than dangled in front of a chat
  // that will be refused. Unset keeps everything. Read once per runner.
  const muxpadSystemPrompt = claudeSystemPromptOption(
    readAgentInstructions(undefined, capsAllower(process.env.MUXPAD_CAPS)),
    readChatModeOverlay(currentMode),
  );

  // -------------------------------------------------------------------------
  // THE REVERSIBILITY GATE. The verb list and its reasoning live in
  // ../reversibility.ts; this is the wiring, and the three decisions the
  // wiring makes.
  //
  // 1. WHERE IT SITS: `hooks.PreToolUse`, not `canUseTool`. `canUseTool` is the
  //    surface you would reach for and it is UNAVAILABLE here — muxpad runs
  //    `permissionMode: 'bypassPermissions'` (yolo parity, and the reason no
  //    permission prompt can wedge a headless turn) and bypass never consults
  //    it. PreToolUse is the one that still fires, and all three properties the
  //    gate needs are live-probed against SDK 0.3.220 rather than assumed: the
  //    hook FIRES under bypass; an `await` inside it genuinely HOLDS the tool
  //    call (measured to 150 s with no default timeout cutting in); and
  //    `permissionDecision:'deny'` actually stops execution — the probed
  //    command never ran, and the reason came back to the model as an error
  //    tool_result it reported rather than retried.
  //
  // 2. HOW IT LOOKS: `ask_user`'s existing `{t:'question'}` frame — the same
  //    tappable chips, the same `blocked` pane status, the same push, the same
  //    re-delivery after a reconnect. No second approval UI.
  //
  // 3. WHAT EXPIRY DOES: NOTHING. There is no timer, and that is the whole
  //    point. Grok Bot's approval cards lapse into DENIAL while the push that
  //    was supposed to summon you fails to arrive, so unattended work dies
  //    quietly and you never learn you were asked. Here an unanswered gate
  //    just waits — the pane sits `blocked` (top precedence in the nav), the
  //    push has already fired, and the question is re-delivered to every
  //    client that reconnects. A parked turn is VISIBLE; a silently denied one
  //    is not. The only things that resolve a gate other than an answer are
  //    Stop and shutdown, and both mean DENY: dismissal fails closed, always.
  //    (The `timeout` below exists solely so a future SDK default can never
  //    answer on the user's behalf; the contract is "no expiry".)
  const gateOn = gateEnabled(opts.mode, process.env);
  if (gateOn) log(dim('reversibility gate on — irreversible actions will ask first'));

  // An override in ~/.claude/settings.json beats everything below, silently,
  // for every claude process on the machine. The one muxpad wrote on Oct 21
  // outlived its own revert by six days and turned this session's automatic
  // compaction off for all of them. Say it out loud. See compaction-settings.ts.
  const compactionWarning = compactionOverrideOnDisk();
  if (compactionWarning) log(bold(`⚠ ${compactionWarning}`));

  const options: Options = {
    cwd: process.cwd(),
    // ── COMPACTION IS THE HARNESS'S JOB, AND IT ALWAYS WAS ─────────────────
    //
    // There is no `settings` override here on purpose. The whole episode, in
    // two days and three commits:
    //
    //   85ad985  `autoCompactWindow: 200_000`, to stop watcher panes resuming
    //            900k conversations on every fire. It worked on the bill and
    //            moved EVERY chat's compaction five times earlier, to 200k on
    //            a 1M model.
    //      ↓     "i started noticing compaction messages that are very
    //            concerning me … i didn't see these previously" — measured on
    //            a deal thread: two compactions in three hours, 216k → 4.7k
    //            and 167k → 6.3k.
    //   a6d9979  compaction turned OFF entirely, which is not what was asked
    //            for and is strictly worse: at the ceiling every send fails
    //            with `Prompt is too long`, including the one that would ask
    //            for a compaction. The chat is dead, not degraded.
    //      ↓     "up until a week or two ago I never had to deal with
    //            compaction it's probably just happened automatically at the
    //            harness level" — correct, and the right reading of the whole
    //            thing: the complaint was never that compaction exists.
    //
    // So: no window, no disable. The harness compacts when the window is
    // actually running out, which is what it did before any of this and what
    // nobody ever had to think about.
    //
    // THE COST THAT STARTED IT still has a home, and a better one. A watcher
    // resuming an enormous conversation on every fire is a CRON problem, and
    // crons have `on_context=rotate` — summarise, start a fresh session, carry
    // the briefing over (chat/summarize.ts). That targets the panes with the
    // runaway bill instead of every chat a human is sitting in.
    //
    // What muxpad keeps is the part that was genuinely missing: the context
    // meter, the Compact button beside the model chip, and the recovery in
    // context-heal.ts for a send that fails for room anyway.
    // ─── ONE DELEGATION PRIMITIVE, AND IT IS THE SUB-CHAT ────────────────────
    //
    // `disallowedTools` removes a tool from the MODEL'S CONTEXT — it is not a
    // refusal the model discovers by trying. That is the right shape here:
    // there is nothing to teach at the call site, because the alternative is a
    // different command entirely (`muxpad agent new`), and a tool that is
    // visible but always denied spends a turn saying so every time.
    //
    // Why remove them at all, when the instructions already preferred
    // sub-chats: an in-process subagent is work NOBODY CAN SEE. No row in the
    // sidebar, no transcript the cockpit can read, no status, no way for the
    // user to interrupt it — in a product whose whole job is making agent work
    // visible. It also dies with the turn that launched it, which is why a
    // respawn silently loses background subagents, and why the roster needed a
    // leak sweep and a stall detector to paper over a lifecycle muxpad never
    // owned. A sub-chat is a pane: it survives a restart, it can be read
    // tomorrow, and it reports through one path.
    //
    // The RENDERER keeps recognising the LAUNCHER names (see
    // AGENT_LAUNCH_TOOLS): removing the primitive going forward is not the
    // same as deleting the ability to read the logs that already contain it.
    //
    // The disallow list is WIDER than the renderer's — see
    // DISALLOWED_DELEGATION_TOOLS. `Workflow` belongs here and nowhere near
    // the renderer: one call spawns a script of agents (38 of them, in the
    // chat that prompted this), so drawing it as a single launch would state
    // a number wrong by thirty-seven.
    disallowedTools: [...DISALLOWED_DELEGATION_TOOLS],
    ...(gateOn
      ? {
          hooks: {
            PreToolUse: [
              {
                timeout: 604_800,
                hooks: [
                  async (input, _toolUseId, { signal }) => {
                    const pre = input as { tool_name?: string; tool_input?: unknown };
                    if (typeof pre.tool_name !== 'string') return { continue: true };
                    const action = classifyAction(pre.tool_name, pre.tool_input);
                    // The frictionless path, and by far the common one: reads,
                    // builds, tests, local edits, commits — no frame, no chip,
                    // no pause. A gate that fires on those is a gate people
                    // learn to dismiss without reading.
                    if (!action) return { continue: true };
                    log(
                      `${bold('⛔ gate')} ${action.verb} — ${dim(action.detail)} ${dim('(waiting for you; this will not time out)')}`,
                    );
                    const outcome: AskOutcome = await Promise.race([
                      askUser([gateQuestion(action)]),
                      // If the SDK ever DOES abort a hook, it has stopped
                      // waiting for our decision — so there is no decision left
                      // to make except the safe one.
                      new Promise<AskOutcome>((resolve) => {
                        const gone = () => resolve({ kind: 'withdrawn', reason: 'interrupted' });
                        if (signal.aborted) gone();
                        else signal.addEventListener('abort', gone, { once: true });
                      }),
                    ]);
                    // Only an ANSWER can approve. Dismissed and withdrawn both
                    // deny — closing the card is not consent — but each says
                    // which it was (gateDenyReason).
                    if (outcome.kind === 'answered' && isApproval(outcome.answers)) {
                      log(dim(`gate: approved — ${action.detail}`));
                      return {
                        hookSpecificOutput: {
                          hookEventName: 'PreToolUse' as const,
                          permissionDecision: 'allow' as const,
                          permissionDecisionReason: 'The user approved this.',
                        },
                      };
                    }
                    log(dim(`gate: denied (${outcome.kind}) — ${action.detail}`));
                    return {
                      hookSpecificOutput: {
                        hookEventName: 'PreToolUse' as const,
                        permissionDecision: 'deny' as const,
                        permissionDecisionReason: gateDenyReason(outcome),
                      },
                    };
                  },
                ],
              },
            ],
          },
        }
      : {}),
    // NB: the session ANCHOR (`resume` / `sessionId`) is deliberately NOT here
    // — it is the one option that differs between the boot session and a
    // self-heal re-exec, so it is applied by spawnSession() below.
    //
    // Yolo parity with `muxpad claude --dangerously-skip-permissions`. The SDK
    // auto-approves every tool call under bypass (canUseTool is never consulted
    // — spike-verified), so no permission prompt can wedge a headless turn.
    permissionMode: 'bypassPermissions',
    allowDangerouslySkipPermissions: true,
    includePartialMessages: true,
    // Model: an explicit `--model <m>` pin wins; else a fresh chat gets
    // DEFAULT_AGENT_MODEL (Opus) and a resume keeps its own model.
    ...(startModel ? { model: startModel } : {}),
    // The chat-native question tool (Claude Code's own AskUserQuestion is not
    // offered to SDK sessions). alwaysLoad keeps it in the prompt rather than
    // behind tool search — it must be discoverable at the moment of doubt.
    mcpServers: {
      muxpad: createSdkMcpServer({
        name: 'muxpad',
        // AGENT MODE IS RAW: no reply tool at all. It used to be registered in
        // both modes, described as inert in Agent, because `mcpServers` is fixed
        // at query() construction and a mid-session switch cannot add tools.
        // That bought a mid-session switch its voice and cost something worse —
        // a tool the model can see, cannot verify the description of, and DID
        // call: 3 of 5 live Agent turns called it and then wrote a closing recap
        // for an audience they believed could not see them, so the user got the
        // same answer twice, the second time in the third person. Describing a
        // tool as "do not use me" is not a mechanism. Not offering it is.
        //
        // A session switched INTO Chat mid-run therefore has no reply tool. It
        // is not mute: every turn ends with zero replies, so the harness guard
        // promotes the turn's final text into a real bubble. One bubble a turn
        // instead of two to four — which is exactly the documented contract that
        // a mid-session switch is weaker than a fresh pane, and the switch note
        // now says so in those terms rather than naming a tool that isn't there.
        //
        // `notify` is registered in BOTH modes, and unlike `reply` that is not
        // a compromise forced by construction order. It is about REACHING the
        // user, not about how this session speaks, and nothing in its
        // description asserts anything mode-dependent that a model could be
        // misled by. Agent mode is also where it matters most: crons, wakeups
        // and overnight batches all run there, and those are precisely the
        // turns nobody is watching.
        // `report` is registered in BOTH modes, for the same reason `notify`
        // is: it is about reaching the chat that spawned this one, not about
        // how this session speaks. Sub-chats are spawned in agent mode at
        // least as often as in chat mode, and a worker whose mode decided
        // whether it could state its own result would be the kind of surprise
        // this tool exists to remove.
        tools:
          opts.mode === 'chat'
            ? [askUserTool, showFilesTool, notifyTool, reportTool, replyTool]
            : [askUserTool, showFilesTool, notifyTool, reportTool],
        alwaysLoad: true,
      }),
    },
    // Universal agent instructions (<dataDir>/agent-instructions.md) appended
    // to the DEFAULT claude_code system prompt — see claudeSystemPromptOption.
    ...(muxpadSystemPrompt ? { systemPrompt: muxpadSystemPrompt } : {}),
    // No settingSources override: default = user+project+local settings,
    // CLAUDE.md, skills, MCP — same session the terminal TUI would run.
  };

  /**
   * Spawn the SDK session — and therefore the `claude` CHILD PROCESS, which is
   * the entire point of doing this more than once. The CLI reads its OAuth
   * credential at process start and can never re-read it, so a credential that
   * went bad under a live child is only fixable by getting a new child.
   *
   * The anchor is re-decided on every spawn rather than captured at boot: a
   * session that has since drifted (a resume re-minted its id, `/clear` started
   * a new one) must be re-anchored to what it is running NOW, and the same
   * transcript check the boot path does applies — `resume` on a sid with no
   * transcript kills the session, so a transcript-less id starts fresh UNDER
   * itself and the pane keeps its identity either way.
   */
  function spawnSession(anchor: Pick<Options, 'resume' | 'sessionId'>): ReturnType<typeof query> {
    const saved = accountPool?.pending(host.paneId);
    const effectiveAnchor =
      saved?.session === liveSid && saved.requiresHistory ? { resume: liveSid } : anchor;
    return query({
      prompt: userMessages(sessionEpoch),
      options: {
        ...options,
        ...effectiveAnchor,
        ...(activeModel ? { model: activeModel } : {}),
        ...(account ? { env: accountEnv(account) } : {}),
      },
    });
  }

  sessionEpoch = 1;
  let session = spawnSession(resumeSid ? { resume: resumeSid } : { sessionId: sid });

  // -------------------------------------------------------------------------
  // Session status for the chat header: model + context-window fill (+ the
  // model list on the first frame). Refreshed after init, after every turn,
  // and after a model switch; cached for re-delivery on reconnect.
  // -------------------------------------------------------------------------
  let lastStatus: (RunnerFrame & { t: 'status' }) | null = null;
  let modelList: Array<{ value: string; displayName: string; resolvedModel?: string }> | null =
    null;
  // The CONCRETE model the session is actually running (e.g. 'claude-opus-4-8'),
  // captured from the init frame and every assistant message. getContextUsage()
  // reports only the ALIAS ('opus'), so this is the sole reliable source of the
  // exact version — the chat's own self-report is unreliable. Rides the status
  // frame so the picker/chip can show precisely which model is live.

  // Single-flight across ALL callers (init, turn-done, interval, set-model,
  // boot) — concurrent control requests buy nothing and race lastStatus.
  let statusInFlight: Promise<void> | null = null;
  // Bumped when the session id rotates (/clear); an in-flight refresh started
  // against the OLD session must not land its numbers on the new one.
  let statusEpoch = 0;

  function refreshStatus(refetchModels: boolean): Promise<void> {
    if (statusInFlight) return statusInFlight;
    const epoch = statusEpoch;
    statusInFlight = (async () => {
      // The model list is fetched independently of the usage numbers: a failed
      // or unsupported supportedModels() must not gate the context meter, and
      // must not be retried forever — only refetch when explicitly asked (or
      // never yet fetched).
      let freshModels = false;
      if (refetchModels || modelList === null) {
        try {
          const models = await session.supportedModels();
          modelList = models.map((m) => ({
            value: m.value,
            displayName: m.displayName,
            ...(m.resolvedModel ? { resolvedModel: m.resolvedModel } : {}),
          }));
          freshModels = true;
        } catch (e) {
          log(dim(`model list fetch failed: ${e instanceof Error ? e.message : String(e)}`));
          if (modelList === null) modelList = []; // don't retry a doomed call on every tick
        }
      }
      try {
        const usage = await session.getContextUsage();
        if (epoch !== statusEpoch) return; // session rotated mid-fetch — stale numbers
        const frame: RunnerFrame & { t: 'status' } = {
          t: 'status',
          model: usage.model,
          // The exact concrete model (getContextUsage reports only the alias).
          ...(activeModel ? { activeModel } : {}),
          context: {
            pct: Math.round(usage.percentage),
            tokens: usage.totalTokens,
            max: usage.maxTokens,
          },
          // The list rides only frames where it was (re)fetched; the server
          // merges frames so reconnect hellos keep the last known list.
          ...(freshModels && modelList && modelList.length > 0 ? { models: modelList } : {}),
        };
        // Unchanged numbers → nothing to say (the 20s tick during a quiet tool
        // call would otherwise re-broadcast a no-op to every open chat).
        const changed =
          !lastStatus ||
          lastStatus.model !== frame.model ||
          lastStatus.activeModel !== frame.activeModel ||
          lastStatus.context?.pct !== frame.context?.pct ||
          lastStatus.context?.tokens !== frame.context?.tokens ||
          freshModels;
        // The CACHE always carries the model list (a reconnect re-delivers
        // lastStatus as the server's whole snapshot — without the list the
        // chip loses its picker and shows raw ids); the WIRE frame stays slim.
        lastStatus = {
          ...frame,
          ...(modelList && modelList.length > 0 ? { models: modelList } : {}),
        };
        if (changed) emit(frame);
        // ── AND NOTHING IS ACTED ON ─────────────────────────────────────
        // THE FILL IS A READING, NOT A TRIGGER. muxpad compacts nothing on a
        // percentage: the harness already does it near the ceiling, on its
        // own, 25 times in the last 60 sessions on this machine. A second
        // trigger ten points below it was a whole policy layer (threshold,
        // hysteresis, a `/compact` typed into the conversation as if the user
        // had) buying headroom that context-heal.ts already covers. The note
        // there has the full argument.
      } catch (e) {
        // Status is decoration — never let it break the session loop.
        log(dim(`status refresh failed: ${e instanceof Error ? e.message : String(e)}`));
      }
    })().finally(() => {
      statusInFlight = null;
    });
    return statusInFlight;
  }

  // Long agentic turns grow the context for minutes between results — refresh
  // mid-turn too so the chat's fill meter tracks live instead of only moving at
  // rest. Skipped while disconnected (the frame would drop; reconnect re-sends
  // lastStatus); the single-flight above dedups against other callers.
  const statusInterval = setInterval(() => {
    if (inTurn && host.connected()) void refreshStatus(false);
  }, 20_000);

  function hello(): RunnerFrame {
    return {
      t: 'hello',
      sid: liveSid,
      cwd: process.cwd(),
      pid: process.pid,
      turnActive: inTurn || recoveryInFlight || healPlan !== null,
      backend: 'claude',
    };
  }

  /**
   * Reach the user's devices for something the SESSION decided rather than the
   * model — the `notify` tool's frame, with nobody's tool call waiting on the
   * answer. The server still owns the rate limit and the presence check, so the
   * unacknowledged `notify-result` that comes back is simply dropped.
   */
  function notifyUser(text: string): void {
    if (!host.connected()) return;
    emit({ t: 'notify', nid: randomUUID(), text: text.replace(/\s+/g, ' ').trim() });
  }

  /**
   * Retire the `claude` child we have decided is broken — IMMEDIATELY, at the
   * moment of the decision rather than after the back-off.
   *
   * The epoch bump is what makes the retirement real. Until it moves, the
   * generator feeding this child is still the one a fresh `send()` would wake,
   * and during a 60-second back-off rung that is a wide-open window in which
   * the user types something and it is handed to a process that cannot
   * authenticate — and then dies with it. Bumping first, and kicking so the
   * old generator wakes up and returns, leaves new sends sitting in the queue
   * for the replacement to pick up.
   */
  function retireSession(): void {
    sessionEpoch += 1;
    kick();
    try {
      session.close();
    } catch {
      // already gone
    }
  }

  /**
   * Persist the interrupted request and select a bounded, safe quota recovery.
   */
  function recoverQuota(): void {
    if (!quotaFailure || !accountPool || !account) return;
    const failure = quotaFailure;
    quotaFailure = null;
    if (quotaTimer) {
      clearTimeout(quotaTimer);
      quotaTimer = null;
    }
    inTurn = false;
    triedAccounts.add(account.id);
    const unsafe =
      (toolUsesThisTurn > 0 && !findTranscript(liveSid)) ||
      unresolvedTools.size > 0 ||
      uncertainToolResult ||
      backgroundCommands.size > 0 ||
      subagents.values().length > 0;
    // AN ANSWERED TURN IS NOT A LOST ONE.
    //
    // This replayed `currentTurnText` word for word whenever the turn used no
    // tools, without ever asking whether the turn had already SUCCEEDED. But
    // the SDK emits `rate_limit_event` whenever the window CHANGES, so a
    // perfectly good answer followed by the window tipping to rejected looked
    // exactly like a request that never ran — and the user's message was sent
    // again on the next account. One typed message, two turns, two answers,
    // which is precisely the double delivery reported from a real session.
    //
    // The block is still recorded and the account still cools down; the only
    // thing that changes is that nobody re-asks a question that was answered.
    if (answeredThisTurn && toolUsesThisTurn === 0) {
      log(`Claude ${account.id} hit its limit after answering; recording it and not replaying.`);
      currentTurnText = null;
      emit({ t: 'turn-done', ok: true, ...backgroundField() });
      return;
    }
    const retry =
      toolUsesThisTurn > 0
        ? 'Continue the interrupted request from the saved conversation. Completed tool results are authoritative: do not repeat completed actions. Reconcile any uncertain outcome before acting.'
        : currentTurnText;
    const next = unsafe
      ? null
      : accountPool.choose(host.paneId, activeModel ?? 'opus', triedAccounts);
    if (retry !== null)
      accountPool.savePending(host.paneId, liveSid, retry, failure.reason, toolUsesThisTurn > 0);
    currentTurnText = null;
    resolveAllQuestions('interrupted');
    replyBlocks.clear();
    if (!next) {
      quotaPaused = true;
      const reason = unsafe
        ? `Claude ${account.id} hit its limit. Recovery paused because tool/background outcomes need reconciliation. Request saved; check the work before /retry.`
        : 'All Claude accounts are unavailable. Request saved; use /retry after an account resets.';
      log(reason);
      emit({ t: 'turn-done', ok: false, error: reason, ...backgroundField() });
      notifyUser(reason);
      return;
    }
    healPlan = {
      delayMs: 100 + Math.floor(Math.random() * 400),
      attempt: triedAccounts.size,
      of: accountPool.accounts().length,
      retry,
      account: next,
      reason: failure.reason,
      generation: recoveryGeneration,
    };
    if (retry === null) emit({ t: 'turn-done', ok: false, error: failure.reason });
    retireSession();
  }

  async function performHeal(plan: NonNullable<typeof healPlan>): Promise<void> {
    if (plan.delayMs > 0) {
      log(
        dim(
          `recovery: waiting ${Math.round(plan.delayMs / 1000)}s before re-exec ${plan.attempt}/${plan.of}`,
        ),
      );
      await new Promise<void>((r) => {
        const t = setTimeout(r, plan.delayMs);
        t.unref?.();
      });
    }
    if (shuttingDown) return;
    // A transcript can disappear during recovery backoff. Never replace the
    // session or queue a post-tool continuation without its saved history.
    while (
      !shuttingDown &&
      accountPool?.pending(host.paneId)?.requiresHistory &&
      !findTranscript(liveSid)
    ) {
      quotaPaused = true;
      const reason =
        'Claude recovery paused: saved conversation history is unavailable after tools ran. Restore the conversation and use /retry.';
      log(reason);
      emit({ t: 'turn-done', ok: false, error: reason });
      notifyUser(reason);
      await new Promise<void>((resolve) => {
        wakeHistoryRecovery = resolve;
      });
      wakeHistoryRecovery = null;
    }
    if (shuttingDown) return;
    quotaPaused = false;
    if (plan.account) {
      const previous = account?.id;
      account = plan.account;
      const notice = `Claude switched ${previous} → ${account.id}: ${plan.reason ?? 'account unavailable'}`;
      log(notice);
      notifyUser(notice);
    } else {
      log(`${bold('↻ auth')} re-execing the session (attempt ${plan.attempt}/${plan.of})`);
    }
    // Half-generated reply blocks and the status cache belong to the process
    // that is now dead; the new session re-inits and re-reports.
    replyBlocks.clear();
    lastStatus = null;
    statusEpoch += 1;
    if (
      plan.retry !== null &&
      (plan.generation === undefined || plan.generation === recoveryGeneration)
    ) {
      // Retry rejected requests, or continue from recorded results after tools.
      // Both precede later input and are cancelled by Stop during the delay.
      pendingTexts.unshift(plan.retry);
      log(dim('recovery: resuming the interrupted request'));
    }
    session = spawnSession(findTranscript(liveSid) ? { resume: liveSid } : { sessionId: liveSid });
    kick();
  }

  // -------------------------------------------------------------------------
  // AgentBackend surface.
  // -------------------------------------------------------------------------
  function send(text: string): void {
    if (accountPool?.pending(host.paneId)?.requiresHistory && !findTranscript(liveSid)) {
      emit({
        t: 'turn-done',
        ok: false,
        error:
          'Saved history is missing after tools ran. Reconcile completed work and restore the conversation before retrying.',
      });
      return;
    }
    if (wakeHistoryRecovery) {
      if (text.trim() !== '/retry') pendingTexts.push(text);
      wakeHistoryRecovery();
      return;
    }
    triedAccounts.clear();
    quotaPaused = false;
    if (text.trim() === '/retry' && accountPool) {
      const saved = accountPool.pending(host.paneId);
      if (saved && saved.session !== liveSid) {
        emit({
          t: 'turn-done',
          ok: false,
          error:
            'Saved request belongs to another session; resume that conversation before retrying.',
        });
        return;
      }
      if (saved && pendingTexts[0] !== saved.text) pendingTexts.unshift(saved.text);
      if (pendingTexts.length === 0) {
        emit({ t: 'turn-done', ok: false, error: 'No saved Claude request to retry.' });
        return;
      }
      kick();
      return;
    }
    pendingTexts.push(text);
    kick();
  }

  function slash(cmd: 'compact' | 'clear', args?: string): void {
    // Session-management commands ride the normal turn queue so turn accounting
    // stays exact (the CLI executes them in-band).
    //
    // `/compact <instructions>` is the CLI's own form, and muxpad uses it for
    // every compaction it offers: an unguided summary of a long thread is a
    // paragraph standing where the numbers, names and decisions used to be,
    // and this is the one chance to say which of those must survive. The text
    // comes from the button that was pressed (SessionBar), not from here, so
    // what the user agreed to is what gets sent.
    const text = args?.trim() ? `/${cmd} ${args.trim()}` : `/${cmd}`;
    log(dim(`${text.split('\n')[0]} requested from chat`));
    pendingTexts.push(text);
    kick();
  }

  function setModel(model: string): void {
    session
      .setModel(model)
      .then(() => {
        activeModel = model;
        log(`${bold('model')} → ${model}`);
        return refreshStatus(false);
      })
      .catch((e: unknown) => {
        log(dim(`set-model failed: ${e instanceof Error ? e.message : String(e)}`));
      });
  }

  function stop(): void {
    const wasRecovering = recoveryInFlight || healPlan !== null;
    recoveryGeneration++;
    quotaPaused = false;
    accountPool?.clearPending(host.paneId);
    wakeHistoryRecovery?.();
    if (healPlan) healPlan.retry = null;
    // Stop always empties the queue — a user pressing Stop wants pending
    // messages cancelled, not delivered into whatever runs next. This also
    // covers the send-then-immediate-stop pattern where the send is queued
    // but its turn hasn't started yet.
    const hadQueued = pendingTexts.length > 0;
    pendingTexts.length = 0;
    if (inTurn) {
      interruptRequested = true;
      log(dim('⏹ interrupt requested'));
      // A turn parked on ask_user must unblock first or the interrupt has
      // nothing to land on but the tool call.
      resolveAllQuestions('interrupted');
      session.interrupt().catch((e: unknown) => {
        log(dim(`interrupt failed: ${e instanceof Error ? e.message : String(e)}`));
        // Two cases hide behind a rejection: a transient failure while a query
        // is genuinely running (its result will close the turn — do nothing),
        // or accounting drift (inTurn stuck true with no query — nothing will
        // ever close it). Disambiguate by waiting for session silence. ONE
        // timer (repeat Stops reschedule, never stack), and the reset
        // deliberately does NOT kick(): a false positive during a long silent
        // tool call must not inject a queued message into the live query — the
        // next send's own kick releases the queue.
        if (interruptFailTimer !== null) clearTimeout(interruptFailTimer);
        const failedAt = Date.now();
        interruptFailTimer = setTimeout(() => {
          interruptFailTimer = null;
          if (inTurn && lastSessionActivityAt < failedAt) {
            log(dim('no session activity since failed interrupt — resetting turn state'));
            inTurn = false;
            // This path ends the turn WITHOUT a `result`, so the retirement in
            // the result branch never runs. Do it here too, or a Stop that
            // needed the fallback leaves immortal roster entries. Foreground
            // only, for the reason retireForeground gives.
            subagents.retireForeground('stop failed — turn state reset');
            emit({ t: 'turn-done', ok: false, error: 'stop failed — turn state reset' });
          }
        }, 10_000);
      });
    } else if (hadQueued || wasRecovering) {
      // Nothing running, but queued sends were just cancelled: tell the chat
      // views so their optimistic bubbles/working state clear (that content
      // will never reach the transcript).
      log(dim('⏹ stop cancelled queued sends'));
      emit({ t: 'turn-done', ok: true });
    }
    // Stop while fully idle stays a no-op here — the SERVER answers the
    // requesting socket with a per-client turn-done resync.
  }

  /**
   * THE ONE WINDOW ONTO A BACKGROUND COMMAND'S OUTPUT.
   *
   * muxpad does not run these — the SDK does, and the stdout goes to a file
   * the SDK owns. `getTaskOutput` is the SDK's read-only answer to "what has
   * it printed": the last 8 KiB, the same tail its own /tasks view reads, with
   * no model turn. It is implemented on the Query object (0.3.337) but not
   * declared on its type, so it is feature-detected rather than assumed: a
   * build without it answers with an error the chat can show, not silence.
   */
  type TaskOutputReader = (
    taskId: string,
  ) => Promise<{ output?: unknown; total_bytes?: unknown; truncated?: unknown }>;
  function taskOutput(taskId: string): void {
    const read = (session as unknown as { getTaskOutput?: TaskOutputReader }).getTaskOutput;
    if (typeof read !== 'function') {
      emit({ t: 'task-output', taskId, error: 'this SDK build cannot read task output' });
      return;
    }
    read
      .call(session, taskId)
      .then((r) =>
        emit({
          t: 'task-output',
          taskId,
          output: typeof r?.output === 'string' ? r.output : '',
          ...(typeof r?.total_bytes === 'number' ? { totalBytes: r.total_bytes } : {}),
          truncated: r?.truncated === true,
        }),
      )
      .catch((e: unknown) =>
        emit({
          t: 'task-output',
          taskId,
          error: e instanceof Error ? e.message : String(e),
        }),
      );
  }

  function answer(qid: string, answers: unknown): void {
    // A malformed answer is not an answer. It used to resolve `null`, which
    // the tool reported as "dismissed" — a claim about the user that nobody
    // made. Leave the question open instead; the card is still there.
    if (!Array.isArray(answers)) return;
    settleQuestion(qid, {
      kind: 'answered',
      answers: answers as Array<{ question: string; answers: string[] }>,
    });
  }

  function dismiss(qid: string): void {
    if (settleQuestion(qid, { kind: 'dismissed' })) log(dim('question dismissed by the user'));
  }

  function onConnected(): void {
    // The server's per-connection state starts empty — re-deliver any question
    // still blocking the turn so chat clients regain it after a server restart
    // or ws blip, and the latest status so the chat header isn't blank until
    // the next turn.
    for (const pq of pendingQuestions.values()) emit(pq.frame);
    if (lastStatus) emit(lastStatus);
    // A conversation went missing at boot. The socket did not exist then, so
    // this is the first moment the user can be told — and a lost conversation
    // is precisely the kind of thing they must not find out about by noticing
    // an agent has forgotten everything. Once only.
    if (lostHistoryNotice) {
      const notice = lostHistoryNotice;
      lostHistoryNotice = null;
      notifyUser(notice);
    }
    // …and the live subagent roster. This is the piece that used to be missing:
    // the server rebuilt questions and status on reconnect but not the roster,
    // so a background subagent working through a server restart became
    // permanently invisible — nothing would ever re-announce it.
    subagents.announceAll();
    // …and the BACKGROUND COMMAND count, for exactly the same reason and with
    // a worse ending. The server zeroes `backgroundLive` when a connection is
    // born, and `reportBackground` dedupes on the last value it SENT — so
    // after a blip the runner believed the server knew about 2 live commands
    // and the server believed there were none. A turn that ends with
    // background work deliberately does not arm the retirement settle; with
    // the count lost, the worker retired on the next quiet moment and its
    // parent got a green summary of half-done work.
    lastBackgroundLive = -1;
    lastBackgroundKey = '\u0000resend';
    reportBackground();
  }

  async function start(): Promise<void> {
    // Resumed sessions don't emit `init` until their first turn — without a
    // boot-time fetch the chat's session chip stays blank until the user sends
    // something. Two attempts, in case the control channel needs a moment
    // (refreshStatus swallows failures).
    for (const ms of [3_000, 15_000]) {
      setTimeout(() => {
        if (!lastStatus) void refreshStatus(true);
      }, ms);
    }
    // Name the pty deliberately (OSC 0) — otherwise the pane label falls back
    // to whatever the shell last set ("muxpad", the node path, …). The pane's
    // persistent NAME gets the session's AI title via the transcript tail.
    process.stdout.write('\x1b]0;✳ agent\x07');
    log(`${bold('muxpad agent')} — session ${sid}${resumeSid ? ' (resumed)' : ''}`);
    log(dim(`pane id ${host.paneId} · ${process.cwd()}`));
    // Only announced for Chat mode: an Agent-mode pane's log stays
    // byte-identical to the pre-modes output.
    if (currentMode === 'chat') log(dim('chat mode — decisive, terse, result-first'));
    log(dim('drive this session from its chat; this log is the raw terminal view of it'));

    // A turn can also start WITHOUT a user send: scheduled wakeups and crons
    // fire autonomously inside the persistent session (live-verified). Emit
    // turn-start on the first activity so chat shows the typing indicator, the
    // busy dot lights, and Stop works for those turns too.
    //
    // D7: "first activity" used to mean the first assistant TEXT. A cron turn
    // that opens with a 90-second Bash call produces no text at all, so no
    // turn-start was emitted: agentBusy stayed unset, hello reported
    // turnActive:false, and the runner's single log line never crossed the
    // 600ms pty warmup. The pane read idle while genuinely working. It now
    // fires on the first message of ANY kind that belongs to a turn — a tool
    // call, a subagent's traffic, a stream delta — whichever lands first.
    const noteAutonomousTurn = () => {
      if (inTurn) return;
      // An autonomous turn has no text anyone is waiting on, so a re-exec has
      // nothing to put back (see the turn-result branch) — and nobody asked
      // for it, so nobody is owed an answer and the reply guard stays out of
      // the way. (This is the distinction xAI's harness never drew: they
      // applied "you must always reply" everywhere, which is unenforceable,
      // instead of enforcing it where it is true.)
      beginTurn(null, 'autonomous');
      emit({ t: 'turn-start' });
      log(dim('▸ autonomous turn (wakeup/cron/background)'));
    };

    // ── THE SESSION LOOP, once per `claude` CHILD PROCESS ────────────────────
    // It used to be a bare `for await` because there was only ever one child.
    // There can now be a second: a credential that dies under a running child
    // is unfixable from inside it (the CLI reads its OAuth token once, at
    // process start), so the turn-result branch can ask for a re-exec instead
    // of surfacing `Not logged in` and leaving the pane dead until a human
    // notices. `healPlan` is the only thing that brings us back around;
    // anything else that ends the stream ends the runner, exactly as before.
    while (true) {
      healPlan = null;
      try {
        await runSession();
      } catch (error) {
        if (!healPlan && !shuttingDown) throw error;
      }
      const plan = healPlan;
      healPlan = null;
      if (!plan || shuttingDown) return;
      recoveryInFlight = true;
      try {
        await performHeal(plan);
      } finally {
        recoveryInFlight = false;
      }
      if (shuttingDown) return;
    }

    async function runSession(): Promise<void> {
      for await (const msg of session) {
        if (shuttingDown) return;
        lastSessionActivityAt = Date.now();
        // The roster's whole view of the stream, in one testable place. The
        // branches below own the pane's LOG and the wire frames; this owns
        // membership, and nothing else is allowed to touch it.
        applySubagentMessage(
          subagents,
          msg as unknown as SubagentStreamMessage,
          backgroundCommands,
        );
        // An EDGE, not a stream: only a change in "is anything still running"
        // reaches the server, and the drain to zero is the one it acts on.
        reportBackground();
        // …and how each one that just ended, ended. History for the chat's
        // drawer; it changes nothing about what is running.
        for (const ended of backgroundCommands.takeEnded()) {
          emit({ t: 'background-done', command: ended });
        }
        if (msg.type === 'rate_limit_event' && accountPool && account) {
          const info = msg.rate_limit_info as unknown as Record<string, unknown>;
          // EVERY reading, not just the denials. `quotaBlock` below answers
          // "may this proceed"; this keeps the number on the same event, which
          // is the only place "how full is this subscription" is ever stated.
          accountPool.record(account.id, info);
          const block = quotaBlock(info);
          if (block) {
            quotaFailure = block;
            accountPool.block(account.id, block);
            // Some CLI versions park for hours instead of emitting a result.
            // Ask for a clean boundary; the bounded fallback preserves unknown
            // tool outcomes and never replays them.
            if (inTurn && !quotaTimer) {
              void session.interrupt().catch(() => {});
              quotaTimer = setTimeout(() => {
                quotaTimer = null;
                if (quotaFailure && inTurn && !interruptRequested) recoverQuota();
              }, 5_000);
              quotaTimer.unref();
            }
          }
        }
        if (msg.type === 'user' && Array.isArray(msg.message.content)) {
          for (const block of msg.message.content) {
            if (block.type === 'tool_result') {
              unresolvedTools.delete(block.tool_use_id);
              if (block.is_error) uncertainToolResult = true;
              // `muxpad say` IS SPEECH, and it does not come through the
              // model's own voice — it rides a Bash tool_result as a marker
              // and is lifted out at render time (shared/chat-events.ts).
              // A cron that only speaks this way (the shape muxpad's own
              // instructions ask for) would otherwise look silent, and the
              // one fire that HAD something to tell you would be the one that
              // failed to mark the chat.
              //
              // The bare opening tag, not the keyed form: a false positive
              // here only means the chat gets bolded, which is what used to
              // happen to every turn anyway.
              if (!saidSomethingThisTurn && blockText(block.content).includes('<muxpad-said k="'))
                saidSomethingThisTurn = true;
            }
          }
        }
        if (msg.type === 'system' && msg.subtype === 'init') {
          log(dim(`ready · ${msg.model} · ${msg.tools.length} tools`));
          // Init reports the concrete resolved model (e.g. 'claude-opus-4-8').
          if (typeof msg.model === 'string' && msg.model) activeModel = msg.model;
          void refreshStatus(true);
          if (msg.session_id !== liveSid) {
            // Session-id drift (resume minted a new id, /clear started fresh).
            // Re-hello so the server re-points the tail and the self-heal
            // startup_cmd at the real id — and drop the cached status: the old
            // session's context fill must not be re-delivered over the new one.
            log(dim(`session id drifted → ${msg.session_id}`));
            // WHICH KIND OF ROTATION WAS THIS. A resume that re-minted its id
            // leaves the pane pointing at an empty session while the real
            // conversation sits on disk under the old one — a drift, and the
            // resume repair's whole job. A `/clear` leaves the pane pointing
            // at an empty session because the user ASKED for an empty session.
            // On disk they are the same thing, so the repair would walk the
            // pane's history and hand back the conversation that was just
            // cleared, context, cost and all, calling it a recovery. The
            // difference is intent, it exists only here, and this is where it
            // is written down (session-marks.ts).
            if (clearRequested) {
              markSessionCleared(msg.session_id);
              log(dim('  (cleared on purpose — the resume repair will leave it alone)'));
            }
            liveSid = msg.session_id;
            lastStatus = null;
            statusEpoch++;
            emit(hello());
          }
        } else if (msg.type === 'system' && isTaskLifecycle(msg.subtype)) {
          // Roster handled above; nothing else to do with these.
        } else if (msg.type === 'stream_event') {
          const evt = msg.event as {
            type?: string;
            index?: number;
            content_block?: unknown;
            delta?: { type?: string; text?: string; partial_json?: string };
          };
          if (msg.parent_tool_use_id === null) {
            // ANY main-thread stream event means a turn is under way — not just a
            // text delta. A turn that opens with a tool call streams
            // content_block_start for the tool_use long before its complete
            // assistant message lands; waiting for text meant a Bash-first cron
            // turn showed nothing at all (D7).
            //
            // Subagent stream events (parent_tool_use_id set) are deliberately
            // NOT a turn signal: a background subagent legitimately emits them
            // with no turn running (measured — see the roster note above), and
            // treating those as a turn start would open a turn nothing ever
            // closes. Their "working" comes from the durable roster instead.
            noteAutonomousTurn();
            if (
              evt.type === 'content_block_delta' &&
              evt.delta?.type === 'text_delta' &&
              typeof evt.delta.text === 'string'
            ) {
              emit({ t: 'stream', delta: evt.delta.text });
              streamedTextThisTurn = true;
            }
            // A `reply` being TYPED. Its text is a tool ARGUMENT, so it arrives
            // as `input_json_delta` — which this branch used to drop on the
            // floor, because the filter above only ever looked for `text_delta`.
            // That discarded stream is the difference between a voice turn that
            // starts speaking with the first phrase and one that waits for the
            // agent to finish the paragraph. See reply-stream.ts for the decoder
            // and the live-probed shapes.
            else if (evt.type === 'content_block_start' && typeof evt.index === 'number') {
              // A NEW PARAGRAPH, said in the one channel the preview has. The
              // buffer is a bare concatenation of deltas, so without this the
              // previous block's full stop and this block's first word are
              // adjacent characters. Only between TEXT blocks, and only once
              // prose has actually started: a leading blank line, or one in
              // front of a tool_use, would be a paragraph break around nothing.
              const block = evt.content_block as { type?: string } | undefined;
              if (block?.type === 'text' && streamedTextThisTurn) {
                emit({ t: 'stream', delta: '\n\n' });
              }
              replyBlocks.start(evt.index, evt.content_block);
            } else if (
              evt.type === 'content_block_delta' &&
              evt.delta?.type === 'input_json_delta' &&
              typeof evt.delta.partial_json === 'string' &&
              typeof evt.index === 'number'
            ) {
              const spoken = replyBlocks.delta(evt.index, evt.delta.partial_json);
              if (spoken) emit({ t: 'speak-delta', id: spoken.id, delta: spoken.delta });
            } else if (evt.type === 'content_block_stop' && typeof evt.index === 'number') {
              replyBlocks.stop(evt.index);
            }
          }
        } else if (msg.type === 'assistant' && msg.parent_tool_use_id === null) {
          noteAutonomousTurn();
          // Track the concrete model per assistant message so a mid-session switch
          // (setModel) is reflected; refresh the status when it actually changes.
          const m = msg.message.model;
          if (
            !msg.error &&
            typeof m === 'string' &&
            m &&
            m !== '<synthetic>' &&
            m !== activeModel
          ) {
            activeModel = m;
            void refreshStatus(false);
          }
          let msgText = '';
          // The transcript identity of the LAST prose block in this message —
          // `<message uuid>:<block index>` is exactly what
          // normalizeTranscriptLine builds the rendered event's id from. Kept
          // so a promoted (guard) answer can be spoken under the same id as
          // the bubble it promotes; see the guard at the turn's result.
          let msgTextId: string | null = null;
          const blocks = msg.message.content ?? [];
          for (let bi = 0; bi < blocks.length; bi++) {
            const block = blocks[bi] as (typeof blocks)[number];
            if (block.type === 'text' && block.text.trim()) {
              msgText += (msgText ? '\n' : '') + block.text.trim();
              msgTextId = typeof msg.uuid === 'string' ? `${msg.uuid}:${bi}` : null;
              if (!titleGenerated && firstAssistantText.length < 500) {
                firstAssistantText += `${block.text.trim()}\n`;
              }
              // A DEAD CREDENTIAL ARRIVES HERE, as ordinary assistant prose —
              // there is no error subtype and no throw, the turn that follows
              // reports `success`, and this one line is the only signal on the
              // wire. Recorded now, acted on at the turn's result (auth-heal.ts).
              if (isAuthFailureText(block.text)) authFailureThisTurn = block.text.trim();
              log(`${bold('claude')} ${block.text.trim()}`);
            } else if (block.type === 'tool_use') {
              // Counted for the auth classifier: a child that cannot
              // authenticate never reaches a model, so a turn that CALLED
              // something is a turn that was working. See the result branch.
              toolUsesThisTurn++;
              unresolvedTools.add(block.id);
              const arg = summarizeToolInput(block.name, block.input);
              log(`${dim('⚙')} ${block.name}${arg ? dim(` ${arg}`) : ''}`);
            }
          }
          if (accountPool && account) {
            const block = assistantQuota(msg.error, msgText);
            if (block) {
              quotaFailure ??= block;
              accountPool.block(account.id, quotaFailure);
            }
          }
          // Keep the LATEST prose-bearing assistant message as the turn's summary.
          if (msgText) {
            // Prose is the commonest way a turn says something, except in the
            // two places where it is machinery — Chat mode's scratchpad, and a
            // cron fire, whose prose the chat already refuses to promote. See
            // proseSpeaks for the push that disagreed with the log for a
            // weekday hour at a time. `.trim()` because a lone newline is not
            // speech anywhere.
            if (msgText.trim() && proseSpeaks({ mode: currentMode, cron: turnCron }))
              saidSomethingThisTurn = true;
            lastAssistantText = msgText;
            lastAssistantTextId = msgTextId;
            // DID THIS TURN ALREADY ANSWER? A real model wrote it, and it is
            // not the provider's own refusal prose. `recoverQuota` needs this
            // to tell "the request never ran" from "the request ran, and the
            // window closed afterwards" — the two cases it used to replay
            // identically. `<synthetic>` is the CLI's own voice (the "you've
            // hit your limit" line arrives wearing it), and `msg.error` marks
            // a provider error rather than an answer.
            if (!msg.error && msg.message.model !== '<synthetic>') answeredThisTurn = true;
          }
        } else if (msg.type === 'result') {
          // team-muxpad M7: report the running cost for the team's caps.
          if (typeof msg.total_cost_usd === 'number' && msg.session_id) {
            emit({ t: 'usage', session: msg.session_id, total_usd: msg.total_cost_usd });
          }
          if (quotaPaused) {
            inTurn = false;
            // A PARKED CLI THAT FINALLY ANSWERS CLEARS THE SAVED COPY.
            //
            // Recovery parks the turn and saves the message for /retry, but it
            // does not kill the CLI — it cannot, because /retry resumes that
            // very session. Some versions park for hours rather than returning
            // a result, so the window can reopen and the request can complete
            // on its own. Swallowing the result wholesale left the saved copy
            // in the pending table, and a later /retry sent the same message
            // again: one send, two deliveries, by a slower route than the
            // replay above. If it answered, there is nothing left to retry.
            if (answeredThisTurn && accountPool) accountPool.clearPending(host.paneId);
            continue;
          }
          if (quotaTimer) {
            clearTimeout(quotaTimer);
            quotaTimer = null;
          }
          if (quotaFailure && accountPool && account && !interruptRequested) {
            recoverQuota();
            if (healPlan) break;
            continue;
          }
          inTurn = false;
          // A half-generated reply block cannot outlive the turn that was typing
          // it — its index will be reused by the next turn's blocks.
          replyBlocks.clear();
          // Belt-and-braces: no question outlives its turn.
          resolveAllQuestions('interrupted');
          // Push any throttled-but-unsent progress. Deliberately does NOT drop
          // entries: a run_in_background Task routinely outlives the turn that
          // launched it, and clearing here is what made those subagents vanish.
          applyTurnResult(subagents, msg.subtype, interruptRequested);
          const ok = msg.subtype === 'success' || interruptRequested;
          const secs = (msg.duration_ms / 1000).toFixed(1);
          // ── RECOVERABLE-FATAL: the credential, not the turn ───────────────
          // Every other way a turn can fail is about the WORK, and the session
          // that produced it is still good. This one is about the PROCESS: the
          // CLI cached an OAuth token at startup and cannot re-read the store,
          // so this child will fail every turn forever, and a `/login` run
          // anywhere — the thing that actually fixes it — will never reach it.
          // Nothing below applies. No reply-guard promotion (the "reply" would
          // be `Not logged in · Please run /login`, spoken in the agent's
          // voice), no turn-done while we still intend to answer, no cost line.
          //
          // CORROBORATED BY THE TURN, not by the text alone. The classifier
          // matches a short single line that opens and continues like the
          // CLI's error — and a Chat-mode turn's plain text is the model's
          // SCRATCHPAD, whose normal shape is exactly short single-line notes
          // (measured), written here by agents who debug auth for a living. So
          // the turn must also have called NOTHING: the failing child never
          // reaches a model, while any real turn — certainly any Chat turn,
          // whose closing `reply` is itself a tool call — has called
          // something. Without this, a note reading `Not logged in · Please
          // run /login` costs its own session four re-execs and ends in a push
          // telling the user their auth is broken when it is not.
          if (authFailureThisTurn && toolUsesThisTurn > 0) {
            log(
              dim(
                `(auth-looking line in a turn that ran ${toolUsesThisTurn} tool call(s) — treated as prose, not a dead credential)`,
              ),
            );
            authFailureThisTurn = null;
          }
          if (authFailureThisTurn) {
            const message = authFailureThisTurn;
            authFailureThisTurn = null;
            // ── A DEAD CREDENTIAL IS AN ACCOUNT FACT, NOT A SESSION FACT ────
            // The re-exec ladder below assumes the credential MIGHT come back
            // (a token refreshed on disk by another process, a /login that
            // just happened). That is right for one account and wrong for a
            // pool: with a second, healthy subscription sitting there, four
            // re-execs against a signed-out one is four ways to fail at
            // something another account could have done immediately.
            //
            // Observed exactly once and that was enough: a pane whose entire
            // conversation is `Not logged in · Please run /login`, four times,
            // while the other account was eligible and idle. The account was
            // still `preferred`, so every NEW session went the same way.
            //
            // So the fact is recorded on the ACCOUNT, which (a) makes it
            // ineligible for every pane, not just this one, and (b) is what
            // `choose` below reads to hand us somebody else. It is cleared by
            // evidence — a turn that works, or the probe getting an answer.
            if (accountPool && account) {
              accountPool.markCredential(account.id, 'dead', message);
              const next = accountPool.choose(
                host.paneId,
                activeModel ?? requestedModel ?? 'opus',
                new Set([account.id]),
              );
              if (next && next.id !== account.id) {
                log(
                  `${bold('✗ auth')} ${message} ${dim(`— switching to ${next.label} (${next.id})`)}`,
                );
                // NOT a rung of the auth ladder: nothing about this credential
                // is expected to heal, and spending an attempt here would make
                // a successful failover count against a later, genuine retry.
                healPlan = {
                  delayMs: 0,
                  attempt: 1,
                  of: 1,
                  retry: currentTurnText,
                  account: next,
                  reason: 'previous account is signed out',
                  generation: recoveryGeneration,
                };
                if (currentTurnText === null) emit({ t: 'turn-done', ok: false, error: message });
                currentTurnText = null;
                interruptRequested = false;
                retireSession();
                break;
              }
            }
            const decision = authHeal.decide();
            if (decision.kind === 'heal') {
              log(`${bold('✗ auth')} ${message}`);
              // The user's turn is NOT swallowed and NOT reported as failed: it
              // never reached a model (0.05s, $0), so it is re-sent to the new
              // session and the turn stays open across the re-exec — the chat
              // keeps its working indicator and the answer lands in the same
              // turn the user started. An AUTONOMOUS turn has no such text, so
              // its turn-done is emitted here and the re-exec is silent.
              healPlan = {
                delayMs: decision.delayMs,
                attempt: decision.attempt,
                of: decision.of,
                retry: currentTurnText,
                generation: recoveryGeneration,
              };
              if (currentTurnText === null) emit({ t: 'turn-done', ok: false, error: message });
              currentTurnText = null;
              interruptRequested = false;
              // Close the broken child HERE, not after the back-off — see
              // retireSession. It also makes the `break` below trivially safe:
              // the stream is already finishing when the loop asks it to stop.
              retireSession();
              break;
            }
            // Out of attempts, or already given up and inside the re-arm
            // window. Either way this stops being something muxpad can fix, so
            // it becomes something a HUMAN is told about — on their phone, not
            // in a pane log nobody is reading.
            const detail =
              decision.kind === 'give-up'
                ? `${decision.of} re-execs did not help`
                : `re-arming in ${Math.round(decision.rearmInMs / 60_000)} min`;
            log(`${bold('✗ auth')} ${message} ${dim(`(${detail})`)}`);
            if (decision.kind === 'give-up') {
              log(
                `${bold('⚠')} giving up on self-heal — run ${bold('/login')} on this machine; it retries on its own afterwards`,
              );
              notifyUser(authGiveUpNotice(basename(process.cwd()), message));
            }
            currentTurnText = null;
            interruptRequested = false;
            emit({
              t: 'turn-done',
              ok: false,
              error: `${message} — run /login on the muxpad host, then send again`,
            });
            kick();
            void refreshStatus(false);
            continue;
          }
          // A turn that got through on this credential forgives the ladder —
          // and is also the evidence that clears a `dead` mark, since nothing
          // about that mark expires on its own. Only on a TRANSITION: this
          // runs after every turn, and the common case must not be a write.
          authHeal.ok();
          // `state` reads 'ok' once the mark has EXPIRED (see credential()), so
          // testing it alone skipped the clear on exactly the turn that proves
          // the account recovered — the row stayed `dead`, and status went on
          // saying another retry was pending after real work had succeeded.
          // `expiresAt` is non-zero for both halves of that state.
          if (accountPool && account && accountPool.credential(account.id).expiresAt > 0) {
            accountPool.markCredential(account.id, 'ok');
            log(dim(`Claude account ${account.id}: credential works again`));
          }
          if (msg.subtype === 'success' && !interruptRequested) {
            triedAccounts.clear();
            const saved = accountPool?.pending(host.paneId);
            if (saved?.session === liveSid && saved.text === currentTurnText) {
              accountPool?.clearPending(host.paneId);
            }
          }
          const turnText = currentTurnText;
          currentTurnText = null;
          // …and a turn the CLI actually ran has written the transcript a
          // future respawn will look for. Record that it exists, once.
          markTurn();
          // ── THE GUARD ─────────────────────────────────────────────────────
          // A user who sent a message must never get silence. If a turn a human
          // was waiting on ends with zero reply calls, the harness speaks for the
          // agent — falling back to the turn's final assistant text rather than
          // inventing anything, because the fallback has to be something the
          // agent actually said.
          //
          // This half owns the LIVE consequences: the pane log (so the miss is
          // auditable rather than invisible) and the push/notification body,
          // which used to read the last assistant text and must now prefer what
          // was actually spoken. The rendered half lives in the chat client's
          // voice transform, which applies the SAME predicate to the same
          // transcript so a reload shows exactly this text as a real message.
          //
          // WHY PROMOTION AND NOT A FORCED RETRY. Claude Code's equivalent is
          // stronger on paper: it injects a meta message and runs ANOTHER turn,
          // so the model writes a real reply instead of the user reading
          // working-out that was never addressed to them.
          //
          // The first measurement said the guard never fires — zero of 24
          // human-initiated turns in the largest live Chat session, zero of 24
          // across both arms of the brevity A/B — and the reason given was
          // structural: `reply` is Chat mode's only channel out. THAT WAS
          // WRONG, and re-measuring found it: 6 of 10 matched turns, and 4 of
          // 12 in a mixed set, ended with the model answering in plain text
          // and letting this promotion carry it. The misses cluster on
          // ZERO-STAKES turns — a turn whose whole job is one lookup is
          // exactly where reaching for a tool gets skipped.
          //
          // It was fixed by CONTRACT, not by mechanism: a bullet in
          // CHAT_MODE_SEED ("every turn ends with a `reply` — including the
          // easy ones") took it to 0 of 10, Fisher p = 0.011, with reply
          // length unchanged. Note what could NOT have fixed it — the reply
          // tool's own description, which the model had already read and was
          // not consulting. So the promotion stays as the backstop it always
          // was; what changed is that it is a backstop for a thing that does
          // happen.
          //
          // A forced retry still costs more than it buys: a synthetic user
          // message in the transcript (which normalizes to a real user bubble
          // unless a new marker + normalizer + renderer branch hides it), a
          // once-per-turn latch so a model that stays silent cannot loop, and an
          // ordering hazard against the server-side send queue, interrupts and
          // cron fires — all in the turn-result path, which is the one place in
          // this file where a bug is a wedged session. A line of contract text
          // closed the same gap for free. Re-measure before revisiting — and
          // measure the CONTRACT, which is where the fix lives.
          const guarded = needsReplyFallback({
            mode: currentMode,
            humanInitiated: turnHuman,
            replies: repliesThisTurn,
            interrupted: interruptRequested,
            failed: msg.subtype !== 'success',
          });
          if (guarded) {
            log(
              dim(
                lastAssistantText.trim()
                  ? '⚠ turn ended with no reply — speaking its final note for it'
                  : '⚠ turn ended with no reply and nothing to fall back on',
              ),
            );
            // …and SPEAKING it has to mean speaking it. The log line said
            // "speaking its final note for it" while the only two outputs were
            // the pane log and the push body, neither of which is audible:
            // `speak`/`speak-delta` are the entire allow-list a voice session
            // turns into speech (web/src/lib/voice/speak-bridge.ts — `stream`
            // is deliberately NOT one, being the suppressed scratchpad), and
            // they are emitted only inside the reply tool. So a guarded turn
            // reached a live voice session as silence, under a `turn-done
            // ok:true` that says nothing aloud: the user asked out loud, heard
            // nothing, and kept paying for the session until its TTL.
            //
            // A pane switched Agent→Chat mid-session is the sharpest case —
            // mcpServers is fixed at query() construction, so it has NO reply
            // tool and EVERY one of its turns is a guarded turn — and the mic
            // is offered regardless, because the UI reads the mode off the row.
            //
            // Safe to emit exactly here: `guarded` implies repliesThisTurn ===
            // 0 (needsReplyFallback), so no speech has gone out under this
            // turn and nothing can be said twice. It rides the SAME id as the
            // bubble the promoted text renders as, which is what lets a
            // client-side backstop for older runners (they emit no frame at
            // all) dedupe against this instead of doubling it.
            const promoted = lastAssistantText.trim();
            if (promoted) {
              emit({ t: 'speak', id: lastAssistantTextId ?? randomUUID(), text: promoted, n: 1 });
            }
          }
          // Spoken text wins over scratchpad text for the push body; the guard's
          // fallback is the scratchpad, promoted on purpose.
          const summary = notifySnippet(firstReplyText || lastAssistantText);
          if (interruptRequested) {
            log(dim(`⏹ stopped after ${secs}s`));
            emit({
              t: 'turn-done',
              ok: true,
              ...(summary ? { summary } : {}),
              ...backgroundField(),
            });
          } else if (msg.subtype === 'success') {
            // The conversation is moving again; a later overflow is a new
            // situation and gets its own attempt.
            contextHealed = null;
            log(dim(`✓ turn done · ${secs}s · $${msg.total_cost_usd.toFixed(2)}`));
            emit({
              t: 'turn-done',
              ok: true,
              ...(summary ? { summary } : {}),
              ...silentField(),
              // THE TURN IS OVER; THE WORK MAY NOT BE. A command the model
              // backgrounded outlives this frame, and its completion starts the
              // next turn — the shape that delivered four results 5h42m–7h51m
              // late. The retirement settle reads this.
              ...backgroundField(),
            });
            // First completed turn of a fresh session: self-title (resumed
            // sessions keep whatever name their pane/tab already carries).
            if (!resumeSid && !titleGenerated) void generateTitle();
          } else {
            const error = msg.errors?.join('; ') || msg.subtype;
            // ── THE CONTEXT IS FULL, AND THE CHAT IS NOW UNUSABLE ───────────
            //
            // Every send answers `Prompt is too long`, including the one that
            // would ask for a compaction — so there is no way out from inside
            // the conversation. muxpad does not compact on a percentage and
            // still will not; it compacts HERE, after a send has already
            // failed, once per message, and says so. See context-heal.ts for
            // why that is a different decision from the one that was turned
            // off.
            const heal = contextHeal({
              error,
              pending: turnText,
              alreadyTried: contextHealed !== null && contextHealed === (turnText ?? ''),
            });
            if (heal.act === 'compact') {
              contextHealed = turnText ?? '';
              log(`✗ turn failed: ${error} — compacting and retrying`);
              emit({ t: 'turn-done', ok: false, error: heal.notice, ...backgroundField() });
              slash('compact', RECOVERY_COMPACT_INSTRUCTIONS);
              // …and the message the user actually sent goes back on the queue
              // BEHIND it, so the retry runs against the compacted session.
              if (heal.retry) send(heal.retry);
            } else if (heal.act === 'give-up') {
              log(`✗ turn failed: ${error} — compaction did not make room`);
              emit({ t: 'turn-done', ok: false, error: heal.notice, ...backgroundField() });
            } else {
              log(`✗ turn failed: ${error}`);
              emit({ t: 'turn-done', ok, error, ...backgroundField() });
            }
          }
          interruptRequested = false;
          kick(); // release the next queued send, if any
          void refreshStatus(false); // context fill changed with the turn
        }
      }
    }
  }

  function shutdown(): void {
    shuttingDown = true;
    wakeHistoryRecovery?.();
    if (quotaTimer) clearTimeout(quotaTimer);
    accountPool?.close();
    clearInterval(statusInterval);
    clearInterval(subagentKeepalive);
    if (interruptFailTimer !== null) clearTimeout(interruptFailTimer); // no spurious post-shutdown turn-done
    resolveAllQuestions('shutdown');
    // Any notify still waiting on an ack it will never get: unblock the tool
    // call rather than leave it to its 5s timeout during teardown.
    for (const [nid, resolve] of pendingNotifies) {
      pendingNotifies.delete(nid);
      resolve('no-ack');
    }
    try {
      session.close();
    } catch {
      // already gone
    }
  }

  return {
    id: 'claude',
    start,
    send,
    slash,
    stop,
    setModel,
    setMode,
    answer,
    dismiss,
    notifyResult,
    taskOutput,
    onConnected,
    hello,
    shutdown,
  };
}
