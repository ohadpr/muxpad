// Antigravity backend — drives Google's `agy` in print mode, one spawn per
// turn, resumed by conversation id. Same shape as the Codex and Cursor
// backends; only the stream schema differs.
//
// ── THE SCHEMA, AND WHY IT IS WORTH SPELLING OUT ─────────────────────────
//
// `--output-format stream-json` is NDJSON whose discriminator is `event`, NOT
// `type` — which is the one thing that makes this look like the Cursor
// backend and behave differently.
//
// WRITTEN AGAINST REAL OUTPUT (agy 1.5.23), because the published docs are
// wrong in two places that both fail silently:
//
//   init         once. `conversation_id` is at the TOP LEVEL of the event,
//                NOT inside `init` where the docs put it — read the doc's
//                way and you adopt no id, so every turn starts a new
//                conversation and the pane has no memory. `init` itself
//                carries cwd, the tool list and permission_mode, and no
//                model at all.
//   step_update  repeated, with `step_index` as the step's id.
//                  agent_response — assistant text, as `text_delta`, on
//                    ACTIVE **and on DONE**. The docs say the DONE carries
//                    the whole reply; it does not, it carries the LAST
//                    delta (often just "\n"). So deltas simply accumulate
//                    and DONE ends the step. Treating DONE as the whole
//                    reply drops the tail of every answer.
//                  tool — `tool_name`, `tool_info` {name, parameters,
//                    output}, and an `error` object when it fails.
//                  user_input, checkpoint — nothing to render; they are
//                    muxpad's own message coming back, and a marker.
//   result       once. `status` is SUCCESS or ERROR, and `response` holds
//                the full reply — which is the authority when a turn
//                produced no deltas at all.
//
// ── WHAT THIS BACKEND DOES NOT DO ────────────────────────────────────────
//
// Chat mode, sub-agents, ask_user, notify, /compact and /clear — exactly the
// Codex/Cursor row of the table in backends/types.ts, and for the same
// reason: those are built on an in-process tool surface, and a spawn-per-turn
// CLI has none. `agy` does run sub-agents of its own (`subagent_info` on a
// step), but they are ITS agents, not muxpad's roster, so they are logged as
// tool activity rather than claimed as muxpad sub-chats.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import type { ChatEvent } from '@muxpad/shared';
import { appendTranscriptEvent, migrateTranscript } from '../../chat/TranscriptReader.js';
import { bold, dim } from '../ansi.js';
import { turnPreamble } from '../preamble.js';
import type { AgentMode, RunnerFrame } from '../protocol.js';
import { createSelfTitler } from '../self-title.js';
import { type BackendDeps, type ModelFetch, killDescendants } from './codex.js';
import type { AgentBackend, BackendOptions, RunnerHost } from './types.js';

/**
 * WHERE `agy` IS, and why PATH alone is not the answer.
 *
 * The official installer puts the binary in `~/.local/bin`, which is on an
 * interactive shell's PATH and frequently NOT on the PATH a launchd-started
 * runner inherits. A backend that works in a terminal and reports "not
 * installed" from a pane would be indistinguishable from a broken install, so
 * the documented location is tried explicitly before giving up.
 */
export function resolveAgyBin(
  env: NodeJS.ProcessEnv = process.env,
  exists: (p: string) => boolean = existsSync,
): string {
  const override = env.MUXPAD_AGY_BIN;
  if (override) return override;
  const home = env.HOME || homedir();
  const installed = join(home, '.local', 'bin', 'agy');
  return exists(installed) ? installed : 'agy';
}

/** A conversation id must satisfy the server's sid charset gate or the pane
 *  goes dark on hello — reject a non-conforming id instead of adopting it. */
const SID_RE = /^[A-Za-z0-9._-]{1,128}$/;

/**
 * Parse `agy models`. Best-effort, and deliberately loose: the command's
 * output is not a documented contract, so this reads the two shapes it can
 * actually be (a JSON array, or one model per line with an optional display
 * name and a default marker) and returns nothing rather than guessing.
 */
export function parseAgyModels(out: string): {
  models: Array<{ value: string; displayName: string }>;
  defaultModel: string | null;
} {
  const trimmed = out.trim();
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      const rows = Array.isArray(parsed)
        ? parsed
        : ((parsed as { models?: unknown[] }).models ?? []);
      const models: Array<{ value: string; displayName: string }> = [];
      let defaultModel: string | null = null;
      for (const r of rows) {
        if (typeof r === 'string') {
          models.push({ value: r, displayName: r });
          continue;
        }
        const o = r as Record<string, unknown>;
        const value = typeof o.id === 'string' ? o.id : typeof o.name === 'string' ? o.name : null;
        if (!value) continue;
        const displayName =
          typeof o.display_name === 'string'
            ? o.display_name
            : typeof o.displayName === 'string'
              ? o.displayName
              : value;
        if (o.default === true) defaultModel = value;
        models.push({ value, displayName });
      }
      return { models, defaultModel };
    } catch {
      return { models: [], defaultModel: null };
    }
  }
  const models: Array<{ value: string; displayName: string }> = [];
  let defaultModel: string | null = null;
  for (const raw of trimmed.split('\n')) {
    const line = raw.trim();
    // A heading, a blank, or prose. A model line starts with its id.
    // `Fetching available models…` is the real one this skips — measured, not
    // imagined: it is the first line `agy models` prints.
    if (!line || /^(fetching|available|models|usage|name\b)/i.test(line)) continue;
    // TAB-separated is what agy 1.5.23 actually emits
    // (`gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)`). A dash is
    // accepted too, because that is the shape its siblings use and a parser
    // that only knows one of them silently returns an empty picker.
    const m = line.match(/^[*\s]*([A-Za-z0-9][\w.:-]*)(?:[\t ]+[-–—]?[\t ]*(.*))?$/);
    if (!m) continue;
    const value = m[1] as string;
    const rest = (m[2] ?? '').trim();
    if (/\(?(current|default)\)?/i.test(rest) || line.startsWith('*')) defaultModel = value;
    const displayName = rest.replace(/\s*\(?(current,?\s*)?default\)?\s*/i, '').trim() || value;
    models.push({ value, displayName });
  }
  return { models, defaultModel };
}

function agyModelFetch(spawnFn: typeof spawn, bin: string): ReturnType<ModelFetch> {
  return new Promise((resolve) => {
    const p = spawnFn(bin, ['models'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    p.stdout?.on('data', (d: Buffer) => {
      out += d.toString();
    });
    p.on('error', () => resolve({ models: [], defaultModel: null }));
    p.on('close', () => resolve(parseAgyModels(out)));
  });
}

/**
 * One NDJSON line, turned into what muxpad does about it.
 *
 * A pure function over the parsed object, so every branch is testable without
 * a process: the schema is the part most likely to drift, and a parser only
 * exercised through a spawned binary is a parser nobody checks.
 */
export type AgyAction =
  | { kind: 'init'; conversationId: string | null; model: string | null }
  | { kind: 'text'; text: string; final: boolean }
  | { kind: 'tool-start'; id: string; name: string; input: unknown }
  | { kind: 'tool-end'; id: string; name: string; input: unknown; ok: boolean; text: string }
  /** `response` is the whole reply, and the ONLY source of it when a turn
   *  emitted no deltas at all. */
  | { kind: 'result'; ok: boolean; error: string | null; response: string }
  | { kind: 'ignore' };

export function readAgyEvent(ev: Record<string, unknown>): AgyAction {
  const event = ev.event as string | undefined;
  // THE ID IS ON THE EVENT, not in the payload — see the note at the top of
  // this file. The payload is checked too, so a build that moves it back
  // keeps working rather than silently losing the conversation.
  const init = (ev.init ?? {}) as Record<string, unknown>;
  const cid = typeof ev.conversation_id === 'string' ? ev.conversation_id : init.conversation_id;
  if (event === 'init') {
    const model = init.model;
    return {
      kind: 'init',
      conversationId: typeof cid === 'string' ? cid : null,
      model: typeof model === 'string' ? model : null,
    };
  }
  if (event === 'step_update') {
    const step = (ev.step_update ?? {}) as Record<string, unknown>;
    const stepType = step.step_type as string | undefined;
    const state = String(step.state ?? '').toUpperCase();
    if (stepType === 'agent_response') {
      // DELTAS ACCUMULATE, including the one on the DONE. The docs say DONE
      // carries the whole reply; measured, it carries the last delta — often
      // just a newline — so reconciling against it drops the tail of every
      // answer. `final` means "this step is over", nothing more.
      const delta = asText(step.text_delta);
      return { kind: 'text', text: delta, final: state === 'DONE' };
    }
    if (stepType === 'tool') {
      const info = (step.tool_info ?? {}) as Record<string, unknown>;
      const name =
        (typeof step.tool_name === 'string' && step.tool_name) ||
        (typeof info.name === 'string' && info.name) ||
        'tool';
      // `step_index` is what agy actually stamps, and it pairs the ACTIVE
      // with its DONE. Falling back to the name would merge two concurrent
      // calls to the same tool into one row.
      const id =
        step.step_index !== undefined
          ? `step-${String(step.step_index)}`
          : (typeof step.step_id === 'string' && step.step_id) ||
            (typeof step.id === 'string' && step.id) ||
            `${name}:${state}`;
      const input = info.parameters ?? {};
      if (state === 'DONE') {
        const error = info.error as Record<string, unknown> | undefined;
        const message = error && typeof error.message === 'string' ? error.message : '';
        return {
          kind: 'tool-end',
          id,
          name,
          input,
          ok: !error,
          text: message || asText(info.output),
        };
      }
      return { kind: 'tool-start', id, name, input };
    }
    return { kind: 'ignore' };
  }
  if (event === 'result') {
    const result = (ev.result ?? {}) as Record<string, unknown>;
    const status = String(result.status ?? '').toUpperCase();
    const err = result.error;
    const message =
      typeof err === 'string'
        ? err
        : err &&
            typeof err === 'object' &&
            typeof (err as { message?: unknown }).message === 'string'
          ? ((err as { message: string }).message as string)
          : null;
    const ok = status === 'SUCCESS' && !message;
    return {
      kind: 'result',
      ok,
      error: ok ? null : (message ?? `agy turn ${status || 'failed'}`),
      response: asText(result.response),
    };
  }
  return { kind: 'ignore' };
}

/** Tool output and model text both arrive as a string, an object, or nothing. */
function asText(v: unknown): string {
  if (typeof v === 'string') return v;
  if (v == null) return '';
  try {
    return JSON.stringify(v);
  } catch {
    return '';
  }
}

export function createAntigravityBackend(
  host: RunnerHost,
  opts: BackendOptions,
  deps: BackendDeps & { bin?: string } = {},
): AgentBackend {
  const { emit, log } = host;
  const spawnFn = deps.spawn ?? spawn;
  const AGY_BIN = deps.bin ?? resolveAgyBin();
  const listModels: ModelFetch = deps.listModels ?? (() => agyModelFetch(spawnFn, AGY_BIN));
  let sessionRef: string | null = opts.requestedSid;
  let sentInstructions = false;
  let liveSid = opts.requestedSid ?? randomUUID();
  let model = opts.requestedModel;

  // Agent mode only — see the note at the top of this file and the table in
  // backends/types.ts. Chat mode is built on the in-process `reply` tool.
  if (opts.mode === 'chat') {
    log(dim('chat mode is Claude-only (no in-process reply tool here) — running in Agent mode'));
  }
  function setMode(next: AgentMode): void {
    if (next === 'chat') {
      log(dim('chat mode is Claude-only — this Antigravity session stays in Agent mode'));
    }
  }

  const queue: string[] = [];
  let turnActive = false;
  let child: ReturnType<typeof spawn> | null = null;
  let interrupted = false;
  let closed = false;
  let binOk = false;
  let resolveDone: (() => void) | null = null;
  let lastStatus: (RunnerFrame & { t: 'status' }) | null = null;
  let modelList: Array<{ value: string; displayName: string }> | null = null;
  // Same quiet-period watchdog as Cursor's, for the same reason: a
  // spawn-per-turn CLI that stops emitting leaves the chat looking stuck with
  // Stop still armed, and there is no other signal that the turn is over.
  //
  // ── A RUNNING TOOL IS NOT A STALLED CLI ──────────────────────────────────
  //
  // `agy` emits nothing at all for the whole duration of a tool call, so this
  // watchdog counted a working agent as a dead one. Measured: a worker asked
  // to measure build and suite timings ran `run_command`, went quiet while it
  // worked, and was killed at exactly 180s with `agy silent for 180s — ending
  // turn`. muxpad then had no assistant message to summarise, so the chat that
  // dispatched it was told the worker "never ran". It ran; we shot it.
  //
  // Any task that shells out to an install, a build or this repo's own test
  // suites — 6+ minutes for the server serial project — is unreachable under a
  // 3-minute silence rule. So silence is measured from the last thing we HEARD
  // when idle, and from the start of the tool when one is in flight, with a
  // ceiling that is about the tool rather than about the CLI.
  //
  // It is not simply a bigger number: a CLI that dies while a tool is in
  // flight is still caught, just later, and one that dies between tools is
  // still caught in three minutes.
  // ── AND THREE MINUTES WAS STILL WRONG WHEN NOTHING IS "IN FLIGHT" ──────
  //
  // The tool-call budget below fixed the case we had seen. It did not fix the
  // case we had not: `agy` dispatches its OWN sub-agents, and while they run
  // it emits nothing and there is no `tool-start` to key on. Measured, again,
  // on a worker that had just said "dispatched four sub-agents — waiting for
  // them to return": killed at exactly 180s, mid-sentence.
  //
  // There is no event to wait for, so the number has to carry it. What the
  // watchdog is actually FOR is a HUNG process: a CLI that dies closes its
  // stdout and the `close` handler ends the turn in milliseconds, which is
  // the common case and is not this. A hang noticed after ten minutes instead
  // of three costs a chat that looks busy for a while longer — and Stop is
  // right there. Killing a working agent costs the whole turn, and the user
  // is told it "never ran".
  const STALL_MS = 10 * 60_000;
  /** A single tool call may be quiet this long before we call it dead. Longer
   *  than the server serial suite (measured 360–560s), with room to spare. */
  const TOOL_STALL_MS = 20 * 60_000;
  /** Tool calls started and not yet ended, by id. Non-empty = work in flight. */
  const toolsInFlight = new Set<string>();
  let stallTimer: ReturnType<typeof setTimeout> | null = null;
  /** What this turn has already streamed, so a final DONE that repeats the
   *  whole reply does not say it twice. */
  let streamed = '';

  let turnLog: ChatEvent[] = [];
  let turnCommitted = false;
  const startedToolIds = new Set<string>();
  function writeEvent(event: ChatEvent): void {
    try {
      appendTranscriptEvent(liveSid, event);
    } catch (e) {
      log(dim(`transcript log write failed: ${e instanceof Error ? e.message : String(e)}`));
    }
  }
  // Names the chat after its first exchange — fresh sessions only.
  const titler = createSelfTitler({ fresh: !opts.requestedSid, emit, log });
  function logEvent(event: ChatEvent): void {
    titler.observe(event);
    if (turnCommitted) writeEvent(event);
    else turnLog.push(event);
  }
  function commitTurnLog(): void {
    turnCommitted = true;
    for (const ev of turnLog) writeEvent(ev);
    turnLog = [];
  }

  function clearStallWatch(): void {
    if (stallTimer) {
      clearTimeout(stallTimer);
      stallTimer = null;
    }
  }
  function armStallWatch(): void {
    clearStallWatch();
    if (!turnActive || closed) return;
    const budget = toolsInFlight.size > 0 ? TOOL_STALL_MS : STALL_MS;
    stallTimer = setTimeout(() => {
      if (!turnActive || closed || interrupted) return;
      log(dim(`agy silent for ${budget / 1000}s — ending turn`));
      const proc = child;
      interrupted = true;
      try {
        if (proc?.pid) killDescendants(proc.pid);
        proc?.kill('SIGTERM');
      } catch {
        // already gone
      }
      finishTurn(false, 'agy stopped responding — send again to continue');
    }, budget);
  }

  function emitStatus(): void {
    const frame: RunnerFrame & { t: 'status' } = {
      t: 'status',
      model: model ?? 'antigravity',
      ...(modelList && modelList.length > 0 ? { models: modelList } : {}),
    };
    lastStatus = frame;
    emit(frame);
  }

  /** Is the binary there at all? `agy` has no `status` verb, so presence is
   *  what can be checked without a network call; a sign-in problem surfaces
   *  as the turn's own error, verbatim. */
  function checkBin(): Promise<boolean> {
    return new Promise((resolve) => {
      const p = spawnFn(AGY_BIN, ['--version'], { stdio: 'ignore' });
      p.on('error', () => resolve(false));
      p.on('close', (code) => resolve(code === 0));
    });
  }

  function buildArgs(prompt: string, useResume: boolean): string[] {
    // ── `-p` TAKES THE NEXT ARGUMENT, so it goes LAST and ATTACHED ──────
    //
    // This is not a style choice. `agy -p --output-format stream-json …` is
    // accepted and does the wrong thing — agy answers:
    //
    //   Error: -p took "--output-format" as its prompt, so the intended
    //   prompt was left as an argument and ignored.
    //
    // which is the whole turn, silently spent on the wrong prompt, on every
    // message. The flags go first and the prompt is attached with `=`, which
    // is the form agy's own error message asks for.
    //
    // `--dangerously-skip-permissions`, and no `--sandbox`: this cockpit runs
    // its agents trusted (Claude's bypassPermissions, cursor's --force), and a
    // permission prompt in a spawn-per-turn CLI has nothing to answer it — the
    // turn would hang until the stall watchdog killed it.
    const args = ['--output-format', 'stream-json', '--dangerously-skip-permissions'];
    const resuming = useResume && !!sessionRef;
    // Universal muxpad instructions, prepended to the first user message of a
    // new session — the same fallback codex and cursor use, for the same
    // reason: `agy` takes its rules from user-owned config files muxpad must
    // not write. See ../preamble.ts; the rule is ONE rule for every harness.
    const finalPrompt = turnPreamble({
      prompt,
      instructionsInThread: resuming && sentInstructions,
      modeOverlay: null,
    });
    sentInstructions = true;
    if (resuming) args.push('--conversation', sessionRef as string);
    if (model) args.push('--model', model);
    args.push(`-p=${finalPrompt}`);
    return args;
  }

  function finishTurn(ok: boolean, error?: string): void {
    if (!turnActive) return;
    void titler.turnDone(ok);
    turnActive = false;
    clearStallWatch();
    startedToolIds.clear();
    // A turn that ended with tools still open must not carry them into the
    // next one, or the first silence there would be judged on the tool budget.
    toolsInFlight.clear();
    streamed = '';
    const proc = child;
    child = null;
    if (!turnCommitted) commitTurnLog();
    emit({ t: 'turn-done', ok, ...(error ? { error } : {}) });
    emitStatus();
    if (proc && !proc.killed) {
      setTimeout(() => {
        try {
          proc.kill('SIGTERM');
        } catch {
          // already gone
        }
      }, 2_000);
    }
    if (!closed && queue.length > 0) void runTurn();
  }

  function recordToolUse(id: string, name: string, input: unknown): void {
    if (startedToolIds.has(id)) return;
    startedToolIds.add(id);
    log(`${dim('⚙')} ${dim(name)}…`);
    logEvent({ kind: 'tool_use', id: randomUUID(), ts: Date.now(), toolUseId: id, name, input });
  }

  function handleEvent(ev: Record<string, unknown>): void {
    const action = readAgyEvent(ev);
    switch (action.kind) {
      case 'init': {
        const sid = action.conversationId;
        if (sid && SID_RE.test(sid)) {
          sessionRef = sid;
          if (liveSid !== sid) {
            migrateTranscript(liveSid, sid);
            liveSid = sid;
            emit(hello());
          }
        } else if (sid) {
          log(dim(`ignoring agy conversation id with unexpected charset: ${sid.slice(0, 40)}`));
        }
        if (action.model && !model) model = action.model;
        commitTurnLog();
        return;
      }
      case 'text': {
        // Deltas accumulate — including the one on the DONE. The assistant
        // transcript entry is written once, at `result`, from everything that
        // arrived; writing it here would miss a turn whose text came only
        // from `result.response`.
        if (!action.text) return;
        streamed += action.text;
        emit({ t: 'stream', delta: action.text });
        log(`${bold('antigravity')} ${action.text}`);
        return;
      }
      case 'tool-start':
        recordToolUse(action.id, action.name, action.input);
        // The CLI goes silent for the whole call; re-arm on the longer budget.
        toolsInFlight.add(action.id);
        armStallWatch();
        return;
      case 'tool-end': {
        recordToolUse(action.id, action.name, action.input);
        toolsInFlight.delete(action.id);
        armStallWatch();
        log(`${dim('⚙')} ${dim(action.name)}`);
        logEvent({
          kind: 'tool_result',
          id: randomUUID(),
          ts: Date.now(),
          toolUseId: action.id,
          ok: action.ok,
          ...(action.text ? { text: action.text } : {}),
        });
        return;
      }
      case 'result': {
        // NOTHING STREAMED, BUT THERE IS AN ANSWER. A turn can finish with no
        // agent_response deltas at all (a tool-only turn that ends with a
        // summary, a reply short enough to arrive whole). `result.response`
        // is the full text and the only place it exists, so a silent turn
        // gets its words rather than an empty bubble.
        if (!streamed && action.response) {
          streamed = action.response;
          emit({ t: 'stream', delta: action.response });
          log(`${bold('antigravity')} ${action.response}`);
        }
        if (streamed) {
          logEvent({
            kind: 'assistant',
            id: randomUUID(),
            ts: Date.now(),
            text: streamed,
            ...(model ? { model } : {}),
          });
        }
        finishTurn(action.ok, action.error ?? undefined);
        return;
      }
      default:
        return;
    }
  }

  async function runTurn(): Promise<void> {
    if (turnActive || queue.length === 0 || closed) return;
    turnActive = true;
    interrupted = false;
    turnLog = [];
    turnCommitted = false;
    startedToolIds.clear();
    streamed = '';
    if (!binOk) {
      binOk = await checkBin();
      if (closed) {
        turnActive = false;
        return;
      }
      if (interrupted) {
        finishTurn(true);
        return;
      }
      if (!binOk) {
        turnActive = false;
        queue.shift();
        emit({ t: 'turn-start' });
        emit({
          t: 'turn-done',
          ok: false,
          error:
            'agy is not installed — run `curl -fsSL https://antigravity.google/cli/install.sh | bash`, then sign in by running `agy` once in a terminal',
        });
        if (!closed && queue.length > 0) void runTurn();
        return;
      }
    }
    const prompt = queue.shift();
    if (prompt === undefined) {
      finishTurn(true);
      return;
    }
    emit({ t: 'turn-start' });
    armStallWatch();
    log(`${bold('▸ user')} ${prompt.length > 200 ? `${prompt.slice(0, 200)}…` : prompt}`);
    logEvent({ kind: 'user', id: randomUUID(), ts: Date.now(), text: prompt });

    let triedFresh = !sessionRef;
    let gotInit = false;
    let finished = false;
    let stderrTail = '';

    const spawnAgy = (useResume: boolean) => {
      const args = buildArgs(prompt, useResume);
      const proc = spawnFn(AGY_BIN, args, {
        cwd: process.cwd(),
        env: process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      child = proc;
      let buf = '';
      const decoder = new StringDecoder('utf8');
      /** Everything below ignores a child that has been SUPERSEDED by the
       *  fresh-start respawn: `child` is reassigned the moment that happens,
       *  so identity is the test. Without it the old process's `close` lands
       *  after the new one has started and finishes the turn out from under
       *  it. */
      const mine = () => child === proc;
      proc.stdout?.on('data', (d: Buffer) => {
        if (!mine()) return;
        armStallWatch();
        buf += decoder.write(d);
        let nl: number;
        // biome-ignore lint/suspicious/noAssignInExpressions: line-split loop
        while ((nl = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          let obj: Record<string, unknown>;
          try {
            obj = JSON.parse(line);
          } catch {
            continue;
          }
          if (obj.event === 'init') gotInit = true;
          if (finished) continue;
          // ── A CONVERSATION THAT IS GONE ANSWERS WITH A `result` ────────
          //
          // Measured against agy 1.5.23: `--conversation <unknown-uuid>`
          // emits NO init and one `result` with status ERROR,
          // `conversation "…" not found`, and exits 0.
          //
          // The close-handler fallback below cannot catch that, because by
          // then the result has already ended the turn — so a pane whose
          // conversation agy has pruned would fail EVERY turn, forever, with
          // nothing to recover it. The same aged-out-session case cursor
          // handles, arriving by a different door.
          //
          // `!gotInit` is the test rather than the message: "the session
          // never started" is the fact, and it does not depend on wording
          // that is not a contract.
          if (obj.event === 'result' && !gotInit && useResume && !triedFresh) {
            triedFresh = true;
            sessionRef = null;
            log(dim('that conversation is gone — starting a fresh one'));
            try {
              proc.kill('SIGTERM');
            } catch {
              // already gone
            }
            spawnAgy(false);
            return;
          }
          handleEvent(obj);
          if (obj.event === 'result') finished = true;
        }
      });
      proc.stderr?.on('data', (d: Buffer) => {
        if (!mine()) return;
        const s = d.toString().trim();
        if (!s) return;
        // 600, not 300: agy reports a quota wall as a JSON object whose
        // useful half ("Individual quota reached … Resets in 162h31m1s") sits
        // past the first 300 characters.
        stderrTail = s.slice(-600);
        log(dim(s.length > 600 ? `${s.slice(0, 600)}…` : s));
      });
      proc.on('error', (e) => {
        if (!mine()) return;
        log(dim(`agy spawn error: ${e.message}`));
        if (!finished) {
          finished = true;
          finishTurn(false, `agy failed to start: ${e.message}`);
        }
      });
      proc.on('close', (code) => {
        if (!mine()) return;
        if (interrupted || closed) {
          if (turnActive) finishTurn(true);
          return;
        }
        // A conversation id that no longer exists fails before `init`. One
        // retry from scratch, exactly as cursor does for an aged-out cloud
        // session — the alternative is a pane that can never speak again.
        if (!finished && !gotInit && useResume && !triedFresh) {
          triedFresh = true;
          sessionRef = null;
          log(dim('resume failed (conversation may be gone) — starting fresh'));
          spawnAgy(false);
          return;
        }
        if (!finished) {
          finished = true;
          // ── NO `result` MEANS THE TURN FAILED, WHATEVER THE EXIT CODE ──
          //
          // This read `code === 0` as success, and a turn that produced
          // nothing was therefore reported as a SUCCESSFUL empty turn.
          // Measured, on five review agents at once: agy hit
          // `RESOURCE_EXHAUSTED (code 429): Individual quota reached` mid-work
          // and stopped. One of the five printed it on stderr; four printed
          // nothing at all and exited 0. All five reported success with no
          // output, so the only account anyone got of a hard quota wall was
          // "this worker produced no assistant messages".
          //
          // A print-mode run that is going to succeed ALWAYS emits `result`
          // (it carries the status and the full response). So its absence is
          // the failure, and the exit code is not evidence of anything —
          // a dead conversation exits 0 too.
          //
          // The stderr tail is the whole value here: "not signed in", "no
          // such model" and the quota wall all arrive that way, and a bare
          // code sends somebody to logs they cannot reach.
          const why = stderrTail || `agy exited (${code}) without finishing the turn`;
          finishTurn(false, why);
        }
      });
    };
    spawnAgy(!!sessionRef);
  }

  function hello(): RunnerFrame {
    return {
      t: 'hello',
      sid: liveSid,
      cwd: process.cwd(),
      pid: process.pid,
      turnActive,
      backend: 'antigravity',
    };
  }

  async function start(): Promise<void> {
    process.stdout.write('\x1b]0;✳ antigravity\x07');
    log(`${bold('muxpad agent')} — antigravity backend · conversation ${liveSid}`);
    log(dim(`pane ${host.paneId} · ${process.cwd()}`));
    binOk = await checkBin();
    if (closed) return;
    if (!binOk)
      log(
        dim(
          'agy not found — install it with `curl -fsSL https://antigravity.google/cli/install.sh | bash`, then run `agy` once to sign in',
        ),
      );
    try {
      const { models, defaultModel } = await listModels();
      if (closed) return;
      modelList = models;
      if (!model && defaultModel) model = defaultModel;
    } catch {
      // best-effort
    }
    if (closed) return;
    emitStatus();
    await new Promise<void>((r) => {
      resolveDone = r;
    });
  }

  return {
    id: 'antigravity',
    start,
    send: (text: string) => {
      queue.push(text);
      if (!turnActive) void runTurn();
    },
    slash: () => log(dim('antigravity: /compact and /clear are not supported')),
    stop: () => {
      queue.length = 0;
      if (turnActive) {
        interrupted = true;
        if (child) {
          log(dim('⏹ interrupt — killing agy'));
          if (child.pid) killDescendants(child.pid);
          child.kill('SIGTERM');
        }
      }
    },
    setModel: (m: string) => {
      model = m;
      log(`${bold('model')} → ${m}`);
      emitStatus();
    },
    setMode,
    answer: () => {},
    onConnected: () => {
      if (lastStatus) emit(lastStatus);
    },
    hello,
    shutdown: () => {
      closed = true;
      interrupted = true;
      clearStallWatch();
      if (child) {
        try {
          if (child.pid) killDescendants(child.pid);
          child.kill('SIGTERM');
        } catch {
          // already gone
        }
      }
      resolveDone?.();
    },
  };
}
