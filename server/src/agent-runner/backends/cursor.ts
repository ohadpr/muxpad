// Cursor backend — drives `cursor-agent -p --output-format stream-json`
// spawn-per-turn, resumed by session_id. Same shape as the Codex backend; the
// stream schema differs (Claude-Code-ish: system/init → assistant → tool_call →
// result). We DON'T pass --stream-partial-output, so each assistant message
// arrives whole (one stream chunk) — no cumulative-delta reconstruction.
//
// IMPORTANT caveat: Cursor sessions are CLOUD-backed. Resume is a network call
// into Cursor's backend, not a local-file replay — an offline/aged-out session
// can't rehydrate. We still persist a muxpad-owned transcript log so the pane
// keeps its RENDERED history even when the cloud session is gone; resume itself
// is best-effort (falls back to a fresh session on failure).
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import type { ChatEvent } from '@muxpad/shared';
import { appendTranscriptEvent, migrateTranscript } from '../../chat/TranscriptReader.js';
import { bold, dim } from '../ansi.js';
import { turnPreamble } from '../preamble.js';
import type { AgentMode, RunnerFrame } from '../protocol.js';
import { createSelfTitler } from '../self-title.js';
import { type BackendDeps, type ModelFetch, killDescendants } from './codex.js';
import type { AgentBackend, BackendOptions, RunnerHost } from './types.js';

const CURSOR_BIN = process.env.MUXPAD_CURSOR_BIN || 'cursor-agent';
// Adopted session ids must satisfy the server's sid charset gate or the pane
// goes dark on hello — reject a non-conforming id instead.
const SID_RE = /^[A-Za-z0-9._-]{1,128}$/;

/** Parse `cursor-agent --list-models` — lines are `slug - Display Name`, with
 *  the active one marked `(current, default)`. Best-effort. */
function cursorModelFetch(spawnFn: typeof spawn): ReturnType<ModelFetch> {
  return new Promise((resolve) => {
    const p = spawnFn(CURSOR_BIN, ['--list-models'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    p.stdout?.on('data', (d: Buffer) => {
      out += d.toString();
    });
    p.on('error', () => resolve({ models: [], defaultModel: null }));
    p.on('close', () => {
      const models: Array<{ value: string; displayName: string }> = [];
      let defaultModel: string | null = null;
      for (const raw of out.split('\n')) {
        const m = raw.match(/^(\S+)\s+-\s+(.+)$/);
        if (!m) continue;
        const value = m[1] as string;
        if (/\(current, default\)/.test(m[2] as string)) defaultModel = value;
        const displayName = (m[2] as string).replace(/\s*\(current, default\)\s*/, '').trim();
        models.push({ value, displayName });
      }
      resolve({ models, defaultModel });
    });
  });
}

export function createCursorBackend(
  host: RunnerHost,
  opts: BackendOptions,
  deps: BackendDeps = {},
): AgentBackend {
  const { emit, log } = host;
  const spawnFn = deps.spawn ?? spawn;
  const listModels: ModelFetch = deps.listModels ?? (() => cursorModelFetch(spawnFn));
  let sessionRef: string | null = opts.requestedSid;
  /** Has the full instruction document gone out in this process yet? */
  let sentInstructions = false;
  let liveSid = opts.requestedSid ?? randomUUID();
  let model = opts.requestedModel;

  // Agent mode — and for cursor there is only ONE, identical to codex's
  // reasoning: Chat mode is built on the in-process `reply` tool, cursor-agent
  // has no in-process tool surface, so it cannot deliver Chat mode and will
  // not claim to. See backends/codex.ts for the full note.
  if (opts.mode === 'chat') {
    log(dim('chat mode is Claude-only (no in-process reply tool here) — running in Agent mode'));
  }
  function setMode(next: AgentMode): void {
    if (next === 'chat') {
      log(dim('chat mode is Claude-only — this cursor session stays in Agent mode'));
    }
  }

  const queue: string[] = [];
  let turnActive = false;
  let child: ReturnType<typeof spawn> | null = null;
  let interrupted = false;
  let closed = false;
  let authOk = false;
  let resolveDone: (() => void) | null = null;
  let lastStatus: (RunnerFrame & { t: 'status' }) | null = null;
  let modelList: Array<{ value: string; displayName: string }> | null = null;
  // Quiet-period watchdog: Cursor sometimes finishes its last tool and then
  // never emits `result` (live-verified: 20+ minute hangs with Stop still
  // armed). If NDJSON goes silent this long mid-turn, end the turn so the
  // chat stops looking stuck. Model think gaps in the wild top out ~90s.
  const STALL_MS = 3 * 60_000;
  let stallTimer: ReturnType<typeof setTimeout> | null = null;

  // Per-turn transcript buffer — flushed to the final <sessionId>.jsonl once
  // system/init settles the id (see the Codex backend for the rationale).
  let turnLog: ChatEvent[] = [];
  let turnCommitted = false;
  // toolCallId → already emitted a tool_use (so completed only needs a result).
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
    stallTimer = setTimeout(() => {
      if (!turnActive || closed || interrupted) return;
      log(dim(`cursor-agent silent for ${STALL_MS / 1000}s — ending turn`));
      const proc = child;
      interrupted = true; // block close-handler fresh-fallback
      try {
        if (proc?.pid) killDescendants(proc.pid); // reap a blocking dev server
        proc?.kill('SIGTERM');
      } catch {
        // already gone
      }
      finishTurn(
        false,
        'cursor-agent stopped responding — tap Stop was not needed; send again to continue',
      );
    }, STALL_MS);
  }

  function emitStatus(): void {
    const frame: RunnerFrame & { t: 'status' } = {
      t: 'status',
      model: model ?? 'cursor',
      ...(modelList && modelList.length > 0 ? { models: modelList } : {}),
    };
    lastStatus = frame;
    emit(frame);
  }

  function checkAuth(): Promise<boolean> {
    return new Promise((resolve) => {
      const p = spawnFn(CURSOR_BIN, ['status'], { stdio: 'ignore' });
      p.on('error', () => resolve(false));
      p.on('close', (code) => resolve(code === 0));
    });
  }

  function buildArgs(prompt: string, useResume: boolean): string[] {
    // `--sandbox disabled`: cursor-agent otherwise inherits a sandbox from
    // config that restricts network (and writes), so a command that reaches the
    // network — curl, git, gh — silently blocks and the turn hangs on "Working…".
    // We already run fully trusted here (--force --trust), matching Claude's
    // bypassPermissions in this cockpit, so the sandbox only adds friction.
    const args = [
      '-p',
      '--output-format',
      'stream-json',
      '--trust',
      '--force',
      '--sandbox',
      'disabled',
    ];
    const resuming = useResume && !!sessionRef;
    // Universal muxpad instructions — CURSOR injection mechanism:
    // cursor-agent has NO system-prompt/instructions flag (checked `--help`;
    // its rules live in user-owned .cursor/rules dirs muxpad must not write),
    // so — same fallback as codex — prepend the delimited file content to the
    // FIRST user message of each NEW session (fresh spawns only; resumes carry
    // it in-thread). Read at spawn time; missing file → nothing injected, no
    // error. The muxpad transcript records the RAW prompt (logEvent runs
    // before this), so rendered chat history stays clean.
    //
    // NO mode overlay: cursor is Agent-mode only — see currentMode above.
    // ONE RULE FOR EVERY HARNESS — see ../preamble.ts. Identical to codex's,
    // and that is the point: this logic was copied between the two backends
    // and was wrong in both, which is how a rule ends up holding on one
    // harness and evaporating on another.
    const finalPrompt = turnPreamble({
      prompt,
      // Per RUNNER, not per session: a resumed session gets the document back
      // on the first turn after a pane start (its own compaction may have
      // eaten it), and every turn after that gets the card. See ../preamble.ts
      // for why `resuming` alone is a question this backend cannot answer.
      instructionsInThread: resuming && sentInstructions,
      modeOverlay: null,
    });
    sentInstructions = true;
    if (resuming) args.push('--resume', sessionRef as string);
    if (model) args.push('--model', model);
    args.push(finalPrompt);
    return args;
  }

  function finishTurn(ok: boolean, error?: string): void {
    if (!turnActive) return;
    void titler.turnDone(ok);
    turnActive = false;
    clearStallWatch();
    startedToolIds.clear();
    const proc = child;
    child = null;
    if (!turnCommitted) commitTurnLog();
    emit({ t: 'turn-done', ok, ...(error ? { error } : {}) });
    emitStatus();
    // Reap — stream-json CLIs (Claude + Cursor) can hang after emitting
    // `result`; don't leave a zombie holding the session.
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

  function extractResultText(result: Record<string, unknown> | undefined): string {
    if (!result) return '';
    const success = result.success as Record<string, unknown> | undefined;
    if (success) {
      if (typeof success.stdout === 'string') return success.stdout;
      if (typeof success.content === 'string') return success.content;
    }
    const denied = result.permissionDenied as Record<string, unknown> | undefined;
    if (denied && typeof denied.error === 'string') return denied.error;
    return '';
  }

  function toolNameFromCall(
    tc: Record<string, unknown>,
  ): { name: string; wrap: Record<string, unknown> } | null {
    // Prefer the *ToolCall payload key over metadata siblings (toolCallId,
    // hookAdditionalContexts, startedAtMs, …).
    for (const key of Object.keys(tc)) {
      if (!key.endsWith('ToolCall')) continue;
      const wrap = tc[key];
      if (wrap && typeof wrap === 'object') {
        return { name: key.replace(/ToolCall$/, ''), wrap: wrap as Record<string, unknown> };
      }
    }
    return null;
  }

  function toolCallIdOf(ev: Record<string, unknown>, tc: Record<string, unknown>): string {
    if (typeof ev.call_id === 'string' && ev.call_id) return ev.call_id;
    if (typeof tc.toolCallId === 'string' && tc.toolCallId) return tc.toolCallId;
    return randomUUID();
  }

  function handleEvent(ev: Record<string, unknown>): void {
    const type = ev.type as string | undefined;
    if (type === 'system' && ev.subtype === 'init') {
      const sid = ev.session_id;
      if (typeof sid === 'string' && SID_RE.test(sid)) {
        sessionRef = sid;
        if (liveSid !== sid) {
          migrateTranscript(liveSid, sid); // carry history across a re-mint/fallback
          liveSid = sid;
          emit(hello());
        }
      } else if (typeof sid === 'string') {
        log(dim(`ignoring cursor session id with unexpected charset: ${sid.slice(0, 40)}`));
      }
      if (typeof ev.model === 'string' && !model) model = ev.model;
      commitTurnLog();
    } else if (type === 'assistant') {
      // No --stream-partial-output → each assistant message arrives whole.
      const message = ev.message as { content?: Array<Record<string, unknown>> } | undefined;
      let text = '';
      for (const block of message?.content ?? []) {
        if (block.type === 'text' && typeof block.text === 'string') text += block.text;
      }
      if (text) {
        emit({ t: 'stream', delta: text });
        log(`${bold('cursor')} ${text}`);
        logEvent({
          kind: 'assistant',
          id: randomUUID(),
          ts: Date.now(),
          text,
          ...(model ? { model } : {}),
        });
      }
    } else if (type === 'tool_call') {
      const tc = ev.tool_call as Record<string, unknown> | undefined;
      if (!tc) return;
      const parsed = toolNameFromCall(tc);
      if (!parsed) return;
      const { name, wrap } = parsed;
      const toolUseId = toolCallIdOf(ev, tc);
      if (ev.subtype === 'started') {
        if (startedToolIds.has(toolUseId)) return;
        startedToolIds.add(toolUseId);
        log(`${dim('⚙')} ${dim(name)}…`);
        logEvent({
          kind: 'tool_use',
          id: randomUUID(),
          ts: Date.now(),
          toolUseId,
          name,
          input: wrap.args ?? {},
        });
      } else if (ev.subtype === 'completed') {
        const result = wrap.result as Record<string, unknown> | undefined;
        const ok = !!result?.success;
        const text = extractResultText(result);
        if (!startedToolIds.has(toolUseId)) {
          // Started event missed (or filtered) — still record the use so the
          // result has something to pair with.
          startedToolIds.add(toolUseId);
          logEvent({
            kind: 'tool_use',
            id: randomUUID(),
            ts: Date.now(),
            toolUseId,
            name,
            input: wrap.args ?? {},
          });
        }
        log(`${dim('⚙')} ${dim(name)}`);
        logEvent({
          kind: 'tool_result',
          id: randomUUID(),
          ts: Date.now(),
          toolUseId,
          ok,
          ...(text ? { text } : {}),
        });
      }
    } else if (type === 'result') {
      const ok = ev.subtype === 'success' && ev.is_error !== true;
      finishTurn(
        ok,
        ok ? undefined : typeof ev.result === 'string' ? ev.result : 'cursor turn failed',
      );
    }
  }

  async function runTurn(): Promise<void> {
    if (turnActive || queue.length === 0 || closed) return;
    // Claim the slot before the checkAuth() await so a second send in that
    // window can't spawn a second child for the same session (see codex).
    turnActive = true;
    interrupted = false;
    turnLog = [];
    turnCommitted = false;
    startedToolIds.clear();
    if (!authOk) {
      authOk = await checkAuth();
      if (closed) {
        turnActive = false;
        return;
      }
      if (interrupted) {
        finishTurn(true);
        return;
      }
      if (!authOk) {
        turnActive = false;
        queue.shift();
        emit({ t: 'turn-start' });
        emit({
          t: 'turn-done',
          ok: false,
          error:
            'cursor-agent is not logged in — switch this agent to Agent log and run `cursor-agent login`',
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

    const spawnCursor = (useResume: boolean) => {
      const args = buildArgs(prompt, useResume);
      const proc = spawnFn(CURSOR_BIN, args, {
        cwd: process.cwd(),
        env: process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      child = proc;
      /** A CHILD THAT HAS BEEN SUPERSEDED STOPS BEING HEARD.
       *
       * `child` is reassigned the moment the next turn spawns, so identity is
       * the test. Without it a previous turn's late `close` — a process that
       * emitted its result and took another second to exit, or one the stall
       * watchdog SIGTERMed — lands after the NEXT turn has started and
       * finishes that turn out from under it: `turn-done` for work still
       * running, and the chat goes quiet with the agent still going.
       *
       * Found by an adversarial read of all four backends against each other:
       * antigravity grew this guard when the fresh-start respawn made the
       * race easy to hit, and these two were left with the same shape and no
       * guard. */
      const mine = () => child === proc;
      let buf = '';
      const decoder = new StringDecoder('utf8'); // avoid multibyte corruption across chunks
      proc.stdout?.on('data', (d: Buffer) => {
        if (!mine()) return;
        armStallWatch(); // any NDJSON activity resets the quiet-period timer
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
          if (obj.type === 'system' && obj.subtype === 'init') gotInit = true;
          if (finished) continue;
          handleEvent(obj);
          if (obj.type === 'result') finished = true;
        }
      });
      proc.stderr?.on('data', (d: Buffer) => {
        if (!mine()) return;
        const s = d.toString().trim();
        if (s) log(dim(s.length > 300 ? `${s.slice(0, 300)}…` : s));
      });
      proc.on('error', (e) => {
        if (!mine()) return;
        log(dim(`cursor spawn error: ${e.message}`));
        if (!finished) {
          finished = true;
          finishTurn(false, `cursor-agent failed to start: ${e.message}`);
        }
      });
      proc.on('close', (code) => {
        if (!mine()) return;
        if (interrupted || closed) {
          // Deliberate Stop/shutdown → clean finish (ok:true), mirror Claude;
          // `closed` also blocks a post-shutdown fresh-fallback respawn.
          if (turnActive) finishTurn(true);
          return;
        }
        if (!finished && !gotInit && useResume && !triedFresh) {
          triedFresh = true;
          sessionRef = null;
          log(dim('resume failed (cloud session may be gone) — starting fresh'));
          spawnCursor(false);
          return;
        }
        if (!finished) {
          finished = true;
          finishTurn(code === 0, code === 0 ? undefined : `cursor-agent exited (${code})`);
        }
      });
    };
    spawnCursor(!!sessionRef);
  }

  function hello(): RunnerFrame {
    return {
      t: 'hello',
      sid: liveSid,
      cwd: process.cwd(),
      pid: process.pid,
      turnActive,
      backend: 'cursor',
    };
  }

  async function start(): Promise<void> {
    process.stdout.write('\x1b]0;✳ cursor\x07');
    log(`${bold('muxpad agent')} — cursor backend · session ${liveSid}`);
    log(dim(`pane ${host.paneId} · ${process.cwd()}`));
    authOk = await checkAuth();
    if (closed) return;
    if (!authOk)
      log(
        dim(
          'cursor-agent not logged in — switch this agent to Agent log and run `cursor-agent login`',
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
    id: 'cursor',
    start,
    send: (text: string) => {
      queue.push(text);
      if (!turnActive) void runTurn();
    },
    slash: () => log(dim('cursor: /compact and /clear are not supported')),
    stop: () => {
      queue.length = 0;
      if (turnActive) {
        interrupted = true;
        if (child) {
          log(dim('⏹ interrupt — killing cursor-agent'));
          if (child.pid) killDescendants(child.pid); // take down any dev server it started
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
      interrupted = true; // block the child close handler's fresh-fallback respawn
      clearStallWatch();
      if (child) {
        try {
          if (child.pid) killDescendants(child.pid); // don't leak its dev servers
          child.kill('SIGTERM');
        } catch {
          // already gone
        }
      }
      resolveDone?.();
    },
  };
}
