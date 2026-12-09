// ── CODEX, AS A SESSION RATHER THAN AS A BATCH JOB ────────────────────────
//
// The `codex` backend spawns `codex exec` once per TURN. `codex-app` holds
// ONE `codex app-server` process open for the life of the pane and sends each
// turn into it as a JSON-RPC request. Same provider, same thread storage —
// `codex exec resume <id>` and this both read the same thread — and a
// different cost per message.
//
// Measured on codex-cli 0.174.0, same 26-turn thread, same prompt, medians of
// three:
//
//                        turn total      first visible token
//   codex exec resume    3.1 – 4.3 s     2.7 – 3.9 s
//   app-server turn      1.07 s          0.97 s
//
// plus a ONE-TIME 1.64 s from spawn to a thread that can take a turn.
//
// ── THE LATENCY IS NOT THE MAIN PRIZE ────────────────────────────────────
//
// `codex exec`'s NDJSON carries whole messages, no window size, and no way to
// answer a question — which is why the capability table in types.ts reads
// "no token deltas, no interactive tool approvals, no subagents, no context
// meter" for codex. None of those are limits of Codex. They are limits of
// `exec`. app-server streams `item/agentMessage/delta`, reports
// `modelContextWindow` on `thread/tokenUsage/updated`, asks
// `execCommandApproval` / `applyPatchApproval` as real requests, and emits
// `SubAgentActivityThreadItem`.
//
// This file takes the latency and the streaming. The approvals are ANSWERED
// but not yet routed to the human (see `onServerRequest` below) — doing that
// properly means a question frame and a UI, and a half-wired approval that
// silently says yes would be worse than the honest automatic policy the exec
// backend already runs under.
import { randomUUID } from 'node:crypto';
import type { ChatEvent } from '@muxpad/shared';
import { appendTranscriptEvent, migrateTranscript } from '../../chat/TranscriptReader.js';
import { codexHome, readCodexDefaultModel, readCodexModels } from '../../codex-models.js';
import { bold, dim } from '../ansi.js';
import { turnPreamble } from '../preamble.js';
import type { AgentMode, RunnerFrame } from '../protocol.js';
import { createSelfTitler } from '../self-title.js';
import {
  type AppServerClient,
  type AppServerClientOptions,
  createAppServerClient,
} from './codex-app-client.js';
import { codexErrorText, gitWritableDirs } from './codex.js';
import type { AgentBackend, BackendOptions, RunnerHost } from './types.js';

const CODEX_BIN = process.env.MUXPAD_CODEX_BIN || 'codex';
/** Same gate as codex.ts: a session id becomes a filename and a hello field. */
const SID_RE = /^[A-Za-z0-9._-]{1,128}$/;

export interface CodexAppDeps {
  /** Injected whole in tests — a fake app-server with no child process. */
  createClient?: (opts: AppServerClientOptions) => AppServerClient;
  listModels?: () => Promise<{
    models: Array<{ value: string; displayName: string }>;
    defaultModel: string | null;
  }>;
}

export function createCodexAppBackend(
  host: RunnerHost,
  opts: BackendOptions,
  deps: CodexAppDeps = {},
): AgentBackend {
  const { emit, log } = host;
  const makeClient = deps.createClient ?? createAppServerClient;
  const listModels =
    deps.listModels ??
    (async () => {
      const home = codexHome();
      return { models: readCodexModels(home), defaultModel: readCodexDefaultModel(home) };
    });

  let client: AppServerClient | null = null;
  let threadId: string | null = opts.requestedSid;
  let liveSid = opts.requestedSid ?? randomUUID();
  let model = opts.requestedModel;
  let modelList: Array<{ value: string; displayName: string }> | null = null;
  let contextWindow: number | null = null;
  let tokensUsed: number | null = null;

  const queue: string[] = [];
  let turnActive = false;
  let currentTurnId: string | null = null;
  let interrupted = false;
  let closed = false;
  let lastError: string | null = null;
  /** The LAST completed agent message of this turn — what the `report` frame
   *  carries. Not the concatenation of the turn's messages: a turn that
   *  speaks, runs a tool and speaks again would otherwise report both halves
   *  run together with no separator between them. */
  let lastAnswer = '';
  /** Deltas of the message currently arriving, so a completed item with no
   *  `text` of its own still has its words. */
  let deltaBuf = '';
  /** Has any message landed in this turn? Decides the separator below. */
  let saidAnything = false;
  let streamedTextThisTurn = false;
  let lastStatus: (RunnerFrame & { t: 'status' }) | null = null;
  /** Has THIS RUNNER PROCESS put the full instruction document in-thread? */
  let sentInstructions = false;
  let resolveDone: (() => void) | null = null;
  let finishCurrentTurn: ((ok: boolean, error?: string) => void) | null = null;

  if (opts.mode === 'chat') {
    log(dim('chat mode is Claude-only (no in-process reply tool here) — running in Agent mode'));
  }

  const titler = createSelfTitler({ fresh: !opts.requestedSid, emit, log });
  function logEvent(event: ChatEvent): void {
    titler.observe(event);
    try {
      appendTranscriptEvent(liveSid, event);
    } catch (e) {
      log(dim(`transcript log write failed: ${e instanceof Error ? e.message : String(e)}`));
    }
  }

  function emitStatus(): void {
    // THE CONTEXT METER THE EXEC BACKEND CANNOT HAVE. `thread/tokenUsage/
    // updated` carries `modelContextWindow` beside the usage, so this is the
    // real window and not a guess — and it is omitted until the first turn
    // has reported one rather than defaulted to a number that would be wrong
    // for every model but one.
    const frame: RunnerFrame & { t: 'status' } = {
      t: 'status',
      model: model ?? 'codex',
      ...(modelList && modelList.length > 0 ? { models: modelList } : {}),
      ...(contextWindow && tokensUsed !== null
        ? {
            context: {
              pct: Math.round((tokensUsed / contextWindow) * 100),
              tokens: tokensUsed,
              max: contextWindow,
            },
          }
        : {}),
    };
    lastStatus = frame;
    emit(frame);
  }

  function adoptThreadId(id: unknown): void {
    if (typeof id !== 'string' || !SID_RE.test(id)) return;
    threadId = id;
    if (liveSid === id) return;
    migrateTranscript(liveSid, id);
    liveSid = id;
    emit(hello());
  }

  function finishTurn(ok: boolean, error?: string): void {
    if (!turnActive) return;
    void titler.turnDone(ok);
    turnActive = false;
    currentTurnId = null;
    if (ok && lastAnswer) emit({ t: 'report', text: lastAnswer });
    emit({ t: 'turn-done', ok, ...(error ? { error } : {}) });
    emitStatus();
    if (!closed && queue.length > 0) void runTurn();
  }

  // ── THE SERVER TALKS BACK ────────────────────────────────────────────
  function onNotification(method: string, params: unknown): void {
    const p = (params ?? {}) as Record<string, unknown>;
    switch (method) {
      case 'thread/started':
        adoptThreadId((p.thread as Record<string, unknown> | undefined)?.id ?? p.threadId);
        return;
      case 'turn/started':
        currentTurnId = typeof p.turnId === 'string' ? p.turnId : currentTurnId;
        return;
      case 'item/agentMessage/delta': {
        const delta = typeof p.delta === 'string' ? p.delta : '';
        if (!delta) return;
        // A BLANK LINE BETWEEN MESSAGES, for the reason codex.ts records at
        // length: the client subtracts landed text from the live preview by
        // joining landed blocks with '\n\n' first, and a turn with two agent
        // messages and no separator drew its whole prose twice.
        if (!streamedTextThisTurn && saidAnything) emit({ t: 'stream', delta: '\n\n' });
        streamedTextThisTurn = true;
        deltaBuf += delta;
        emit({ t: 'stream', delta });
        return;
      }
      case 'item/completed': {
        const item = p.item as Record<string, unknown> | undefined;
        if (!item) return;
        const type = item.type as string | undefined;
        if (type === 'agentMessage' || type === 'agent_message') {
          const text = typeof item.text === 'string' && item.text ? item.text : deltaBuf;
          deltaBuf = '';
          if (text) {
            lastAnswer = text;
            saidAnything = true;
            logEvent({
              kind: 'assistant',
              id: randomUUID(),
              ts: Date.now(),
              text,
              ...(model ? { model } : {}),
            });
            log(`${bold('codex')} ${text}`);
          }
          // The next message of this turn needs its own separator.
          streamedTextThisTurn = false;
        } else if (type === 'commandExecution' || type === 'command_execution') {
          const command = typeof item.command === 'string' ? item.command : '';
          const output =
            typeof item.aggregatedOutput === 'string'
              ? item.aggregatedOutput
              : typeof item.aggregated_output === 'string'
                ? item.aggregated_output
                : '';
          const exit =
            typeof item.exitCode === 'number'
              ? item.exitCode
              : typeof item.exit_code === 'number'
                ? item.exit_code
                : null;
          const toolUseId = randomUUID();
          log(`${dim('⚙')} ${dim(command)}`);
          logEvent({
            kind: 'tool_use',
            id: randomUUID(),
            ts: Date.now(),
            toolUseId,
            name: 'shell',
            input: { command },
          });
          logEvent({
            kind: 'tool_result',
            id: randomUUID(),
            ts: Date.now(),
            toolUseId,
            ok: exit === 0,
            ...(output ? { text: output } : {}),
          });
        }
        return;
      }
      case 'thread/tokenUsage/updated': {
        const usage = p.tokenUsage as Record<string, unknown> | undefined;
        const win = usage?.modelContextWindow;
        if (typeof win === 'number' && win > 0) contextWindow = win;
        const total = usage?.total as Record<string, unknown> | undefined;
        const input = total?.inputTokens ?? total?.input_tokens;
        const output = total?.outputTokens ?? total?.output_tokens;
        if (typeof input === 'number') {
          tokensUsed = input + (typeof output === 'number' ? output : 0);
        }
        return;
      }
      case 'turn/completed': {
        const turn = p.turn as Record<string, unknown> | undefined;
        const status = turn?.status;
        // A turn that FAILED still arrives here; its status is the only thing
        // that says so, and taking it as success is how a red turn reads as a
        // silent one.
        if (status === 'failed' || status === 'error') {
          finishTurn(false, codexErrorText(turn?.error) ?? lastError ?? 'codex turn failed');
        } else {
          finishTurn(true);
        }
        finishCurrentTurn = null;
        return;
      }
      case 'error': {
        // The provider's actual words. `willRetry` means the server is still
        // working, so recording it without finishing is the whole handling.
        lastError = codexErrorText(p.error) ?? lastError;
        if (lastError) log(dim(`codex: ${lastError}`));
        if (p.willRetry !== true && turnActive) finishTurn(false, lastError ?? 'codex error');
        return;
      }
      default:
        return;
    }
  }

  // ── AND IT ASKS QUESTIONS ────────────────────────────────────────────
  //
  // Not answering one HANGS THE TURN — the server waits on the reply, and the
  // pane sits there looking alive. Until approvals are routed to the human
  // (a question frame and a UI), the honest thing is the policy the thread
  // was started under: `approvalPolicy: 'never'` means the server should not
  // be asking, so an approval request arriving here is a surprise and is
  // DENIED rather than rubber-stamped — and logged, so the surprise is
  // visible instead of silent.
  async function onServerRequest(method: string, _params: unknown): Promise<unknown> {
    if (method.includes('pproval')) {
      log(dim(`codex asked for approval (${method}) — denied: approvals are not wired up yet`));
      return { decision: 'denied' };
    }
    log(dim(`codex app-server asked for "${method}", which muxpad does not implement`));
    throw new Error(`unsupported server request: ${method}`);
  }

  async function ensureSession(): Promise<void> {
    if (client?.alive()) return;
    const c = makeClient({
      bin: CODEX_BIN,
      cwd: process.cwd(),
      onNotification,
      onServerRequest,
      onLog: (line) => log(dim(line)),
      onExit: (code, signal) => {
        client = null;
        if (closed) return;
        const why = `codex app-server exited (${code ?? signal ?? 'unknown'})`;
        log(dim(why));
        // A turn in flight dies with it, and must be FINISHED or the pane
        // never leaves "thinking".
        if (turnActive) finishTurn(false, why);
      },
    });
    client = c;
    await c.request('initialize', {
      clientInfo: { name: 'muxpad', title: 'muxpad', version: '1' },
    });
    c.notify('initialized', {});
    const writableRoots = gitWritableDirs(process.cwd());
    const common = {
      cwd: process.cwd(),
      sandbox: 'workspace-write',
      approvalPolicy: 'never',
      ...(model ? { model } : {}),
      ...(writableRoots.length
        ? { config: { sandbox_workspace_write: { writable_roots: writableRoots } } }
        : {}),
    };
    // RESUME, THEN FALL BACK — the requested id may be a placeholder minted
    // before the first turn ever ran, exactly as in codex.ts.
    if (threadId) {
      try {
        const res = (await c.request('thread/resume', { threadId, ...common })) as Record<
          string,
          unknown
        >;
        adoptThreadId((res.thread as Record<string, unknown> | undefined)?.id ?? res.threadId);
        return;
      } catch (e) {
        log(dim(`resume failed (${e instanceof Error ? e.message : String(e)}) — starting fresh`));
        threadId = null;
      }
    }
    const res = (await c.request('thread/start', common)) as Record<string, unknown>;
    adoptThreadId((res.thread as Record<string, unknown> | undefined)?.id ?? res.threadId);
  }

  async function runTurn(): Promise<void> {
    if (turnActive || queue.length === 0 || closed) return;
    // Claim the slot BEFORE any await: ensureSession suspends, and a second
    // send arriving in that window would otherwise pass this guard and start
    // a second turn on the same thread.
    turnActive = true;
    interrupted = false;
    lastError = null;
    lastAnswer = '';
    deltaBuf = '';
    saidAnything = false;
    streamedTextThisTurn = false;
    const prompt = queue.shift();
    if (prompt === undefined) {
      turnActive = false;
      return;
    }
    emit({ t: 'turn-start' });
    log(`${bold('▸ user')} ${prompt.length > 200 ? `${prompt.slice(0, 200)}…` : prompt}`);
    logEvent({ kind: 'user', id: randomUUID(), ts: Date.now(), text: prompt });
    try {
      await ensureSession();
      if (closed) return;
      if (interrupted) {
        finishTurn(true);
        return;
      }
      // ── THE RULES, ON EVERY TURN ─────────────────────────────────
      //
      // The same arrangement as codex.ts and for the same measured
      // reason: the full document on this runner's first turn, the
      // standing rules on every turn after it. A four-day-old codex pane
      // was found with 2,392 turns and ZERO occurrences of any muxpad
      // rule, and then DM'd a colleague as a bot. It had never been told.
      //
      // app-server DOES have a system-prompt surface the exec path lacks
      // (`baseInstructions` / `developerInstructions` on `thread/start`),
      // and moving to it would save re-sending the card forever. Not
      // taken here: `baseInstructions` REPLACES codex's own base prompt,
      // and which of the two is additive is a question to answer by
      // measurement rather than by the name. The proven mechanism ships
      // first.
      //
      // The transcript records the RAW prompt — logEvent ran above — so
      // the rendered history stays clean.
      const finalPrompt = turnPreamble({
        prompt,
        instructionsInThread: sentInstructions,
        modeOverlay: null,
      });
      sentInstructions = true;
      await client?.request('turn/start', {
        threadId,
        input: [{ type: 'text', text: finalPrompt }],
        ...(model ? { model } : {}),
      });
      // The turn is now the server's; `turn/completed` finishes it.
    } catch (e) {
      finishTurn(false, e instanceof Error ? e.message : String(e));
    }
  }

  function hello(): RunnerFrame {
    return {
      t: 'hello',
      sid: liveSid,
      cwd: process.cwd(),
      pid: process.pid,
      turnActive,
      backend: 'codex-app',
    };
  }

  async function start(): Promise<void> {
    process.stdout.write('\x1b]0;✳ codex\x07');
    log(`${bold('muxpad agent')} — codex app-server backend · session ${liveSid}`);
    log(dim(`pane ${host.paneId} · ${process.cwd()}`));
    try {
      const { models, defaultModel } = await listModels();
      if (closed) return;
      modelList = models;
      if (!model && defaultModel) model = defaultModel;
    } catch {
      // best-effort — no picker if the catalog cannot be read
    }
    if (closed) return;
    emitStatus();
    // THE SESSION IS NOT OPENED HERE. A pane that is never spoken to should
    // not hold a codex process open, and opening it on the first turn costs
    // the same 1.64 s it would cost now.
    await new Promise<void>((r) => {
      resolveDone = r;
    });
  }

  return {
    id: 'codex-app',
    start,
    send: (text: string) => {
      queue.push(text);
      if (!turnActive) void runTurn();
    },
    slash: (cmd) => {
      if (cmd === 'compact' && client?.alive() && threadId) {
        log(dim('compacting the codex thread'));
        void client.request('thread/compact/start', { threadId }).catch((e: unknown) => {
          log(dim(`compact failed: ${e instanceof Error ? e.message : String(e)}`));
        });
        return;
      }
      log(dim(`codex: /${cmd} is not supported`));
    },
    stop: () => {
      queue.length = 0;
      if (!turnActive) return;
      interrupted = true;
      log(dim('⏹ interrupt'));
      // A real interrupt, not a kill: the thread survives, which is the whole
      // point of holding the session open. `turn/completed` still arrives and
      // finishes the turn.
      void client?.request('turn/interrupt', { threadId, turnId: currentTurnId }).catch(() => {
        // The server may have finished the turn already; its completion
        // notification is the authority either way.
      });
    },
    setModel: (m: string) => {
      model = m;
      log(`${bold('model')} → ${m}`);
      emitStatus();
    },
    setMode: (next: AgentMode) => {
      if (next === 'chat') {
        log(dim('chat mode is Claude-only — this codex session stays in Agent mode'));
      }
    },
    answer: () => {},
    onConnected: () => {
      if (lastStatus) emit(lastStatus);
    },
    hello,
    shutdown: () => {
      closed = true;
      interrupted = true;
      finishCurrentTurn = null;
      client?.close();
      client = null;
      resolveDone?.();
    },
  };
}
