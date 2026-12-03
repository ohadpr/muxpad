// Antigravity backend — drives Google's `agy` in print mode, one spawn per
// turn, resumed by conversation id. Same shape as the Codex and Cursor
// backends; only the stream schema differs.
//
// ── THE SCHEMA, AND WHY IT IS WORTH SPELLING OUT ─────────────────────────
//
// `--output-format stream-json` is NDJSON whose discriminator is `event`, NOT
// `type` — which is the one thing that makes this look like the Cursor
// backend and behave differently. Three event kinds (antigravity.google/docs
// /cli/headless):
//
//   init         once, at the start. `init.conversation_id` is the thing to
//                resume with; `init.model` is what it actually ran.
//   step_update  repeated. `step_update.step_type` says which kind:
//                  agent_response — assistant text. Partial text arrives as
//                    `text_delta` on ACTIVE events and the final DONE carries
//                    the whole thing, so a short reply may be ONE DONE with
//                    no deltas at all. Both paths are handled, and the DONE
//                    is reconciled against what was already streamed rather
//                    than appended — otherwise every short turn says itself
//                    twice.
//                  tool — `tool_name` plus `tool_info` {name, parameters,
//                    output, error?}.
//                  user_input, checkpoint — recorded as nothing; they are
//                    muxpad's own message coming back and a session marker.
//   result       once, at the end. `result.status` is SUCCESS or ERROR.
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
    if (!line || /^(available|models|usage|name\b)/i.test(line)) continue;
    const m = line.match(/^[*\s]*([A-Za-z0-9][\w.:-]*)\s*(?:[-–—]\s*(.*))?$/);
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
  | { kind: 'result'; ok: boolean; error: string | null }
  | { kind: 'ignore' };

export function readAgyEvent(ev: Record<string, unknown>): AgyAction {
  const event = ev.event as string | undefined;
  if (event === 'init') {
    const init = (ev.init ?? {}) as Record<string, unknown>;
    const cid = init.conversation_id;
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
      // A DONE may carry the whole text even when deltas already streamed it,
      // so the caller reconciles; this only reports which of the two it is.
      const delta = step.text_delta;
      const whole = step.text ?? (step as { content?: unknown }).content;
      if (state === 'DONE')
        return { kind: 'text', text: asText(whole) || asText(delta), final: true };
      return { kind: 'text', text: asText(delta) || asText(whole), final: false };
    }
    if (stepType === 'tool') {
      const info = (step.tool_info ?? {}) as Record<string, unknown>;
      const name =
        (typeof step.tool_name === 'string' && step.tool_name) ||
        (typeof info.name === 'string' && info.name) ||
        'tool';
      const id =
        (typeof step.step_id === 'string' && step.step_id) ||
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
    return { kind: 'result', ok, error: ok ? null : (message ?? `agy turn ${status || 'failed'}`) };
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
  const STALL_MS = 3 * 60_000;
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
  function logEvent(event: ChatEvent): void {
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
    stallTimer = setTimeout(() => {
      if (!turnActive || closed || interrupted) return;
      log(dim(`agy silent for ${STALL_MS / 1000}s — ending turn`));
      const proc = child;
      interrupted = true;
      try {
        if (proc?.pid) killDescendants(proc.pid);
        proc?.kill('SIGTERM');
      } catch {
        // already gone
      }
      finishTurn(false, 'agy stopped responding — send again to continue');
    }, STALL_MS);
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
    // `--dangerously-skip-permissions`, and no `--sandbox`: this cockpit runs
    // its agents trusted (Claude's bypassPermissions, cursor's --force), and a
    // permission prompt in a spawn-per-turn CLI has nothing to answer it — the
    // turn would hang until the stall watchdog killed it.
    const args = ['-p', '--output-format', 'stream-json', '--dangerously-skip-permissions'];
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
    args.push(finalPrompt);
    return args;
  }

  function finishTurn(ok: boolean, error?: string): void {
    if (!turnActive) return;
    turnActive = false;
    clearStallWatch();
    startedToolIds.clear();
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
        // ── THE DONE THAT REPEATS ITSELF ────────────────────────────────
        // A DONE carries the whole reply, and the ACTIVE events before it
        // already streamed most of it. Appending both is how a short answer
        // ends up on screen twice. So a final event only contributes what is
        // not already out, and a final that merely restates what streamed
        // contributes nothing.
        let delta = action.text;
        if (action.final) {
          delta = action.text.startsWith(streamed) ? action.text.slice(streamed.length) : '';
          if (!delta) {
            if (streamed)
              logEvent({
                kind: 'assistant',
                id: randomUUID(),
                ts: Date.now(),
                text: streamed,
                ...(model ? { model } : {}),
              });
            return;
          }
        }
        if (!delta) return;
        streamed += delta;
        emit({ t: 'stream', delta });
        log(`${bold('antigravity')} ${delta}`);
        if (action.final) {
          logEvent({
            kind: 'assistant',
            id: randomUUID(),
            ts: Date.now(),
            text: streamed,
            ...(model ? { model } : {}),
          });
        }
        return;
      }
      case 'tool-start':
        recordToolUse(action.id, action.name, action.input);
        return;
      case 'tool-end': {
        recordToolUse(action.id, action.name, action.input);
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
      case 'result':
        finishTurn(action.ok, action.error ?? undefined);
        return;
      default:
        return;
    }
  }

  async function runTurn(): Promise<void> {
    if (turnActive || queue.length === 0 || closed) return;
    turnActive = true;
    if (!binOk) {
      binOk = await checkBin();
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
    const prompt = queue.shift() as string;
    interrupted = false;
    turnLog = [];
    turnCommitted = false;
    startedToolIds.clear();
    streamed = '';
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
      proc.stdout?.on('data', (d: Buffer) => {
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
          handleEvent(obj);
          if (obj.event === 'result') finished = true;
        }
      });
      proc.stderr?.on('data', (d: Buffer) => {
        const s = d.toString().trim();
        if (!s) return;
        stderrTail = s.slice(-300);
        log(dim(s.length > 300 ? `${s.slice(0, 300)}…` : s));
      });
      proc.on('error', (e) => {
        log(dim(`agy spawn error: ${e.message}`));
        if (!finished) {
          finished = true;
          finishTurn(false, `agy failed to start: ${e.message}`);
        }
      });
      proc.on('close', (code) => {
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
          // The stderr tail is the whole value of a non-zero exit here: "not
          // signed in" and "no such model" both arrive this way, and a bare
          // exit code sends somebody reading logs they cannot reach.
          finishTurn(
            code === 0,
            code === 0 ? undefined : `agy exited (${code})${stderrTail ? `: ${stderrTail}` : ''}`,
          );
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
    if (!binOk)
      log(
        dim(
          'agy not found — install it with `curl -fsSL https://antigravity.google/cli/install.sh | bash`, then run `agy` once to sign in',
        ),
      );
    try {
      const { models, defaultModel } = await listModels();
      modelList = models;
      if (!model && defaultModel) model = defaultModel;
    } catch {
      // best-effort
    }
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
      if (turnActive && child) {
        interrupted = true;
        log(dim('⏹ interrupt — killing agy'));
        if (child.pid) killDescendants(child.pid);
        child.kill('SIGTERM');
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
