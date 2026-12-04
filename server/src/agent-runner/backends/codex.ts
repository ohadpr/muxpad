// Codex backend — drives OpenAI's `codex` CLI in headless JSON mode
// (`codex exec --json`, resumed by thread_id). Unlike Claude's persistent SDK
// session, this is SPAWN-PER-TURN: each user message runs one `codex exec`
// child whose NDJSON stdout we translate into runner frames, and it writes a
// muxpad-owned normalized transcript log (the server tails that, since Codex
// writes no ~/.claude file).
//
// Known Phase-1 limitations (advertised via caps): no token-level deltas (an
// agent_message arrives whole), no interactive tool approvals (runs under a
// fixed sandbox policy), no subagents, no autonomous turns, and no context
// meter (Codex's exec stream carries usage but not the window size).
import { execFileSync, type spawn as nodeSpawn, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import type { ChatEvent } from '@muxpad/shared';
import { appendTranscriptEvent, migrateTranscript } from '../../chat/TranscriptReader.js';
import { codexHome, readCodexDefaultModel, readCodexModels } from '../../codex-models.js';
import { turnPreamble } from '../preamble.js';

// Provider ids we adopt as the transcript-log filename + hello sid must satisfy
// the server's charset gate, or the hello is rejected and the pane goes dark.
// Reject a non-conforming id rather than silently breaking the pane.
const SID_RE = /^[A-Za-z0-9._-]{1,128}$/;
import { bold, dim } from '../ansi.js';
import type { AgentMode, RunnerFrame } from '../protocol.js';
import { createSelfTitler } from '../self-title.js';
import type { AgentBackend, BackendOptions, RunnerHost } from './types.js';

const CODEX_BIN = process.env.MUXPAD_CODEX_BIN || 'codex';

/**
 * The human-readable sentence out of a codex error, whatever shape it arrived
 * in.
 *
 * Three shapes, all seen in one failing run:
 *   · a plain string;
 *   · `{ message: "…" }` — what `turn.failed` carries, and the reason the old
 *     `typeof err === 'string'` test threw the message away and substituted
 *     "codex turn failed";
 *   · `{ message: "{\"type\":\"error\",\"error\":{\"message\":\"…\"}}" }` — the
 *     provider's own JSON, stringified INTO the message field. Unwrapped,
 *     because the sentence a person needs is the innermost one: "The 'astra'
 *     model is not supported when using Codex with a ChatGPT account."
 *
 * Returns null when there is nothing quotable, so callers keep their own
 * fallback rather than rendering "undefined" at the user.
 */
export function codexErrorText(err: unknown): string | null {
  if (typeof err === 'string') return unwrapProviderJson(err);
  if (!err || typeof err !== 'object') return null;
  const m = (err as { message?: unknown }).message;
  if (typeof m === 'string' && m.trim()) return unwrapProviderJson(m);
  return null;
}

function unwrapProviderJson(text: string): string {
  const t = text.trim();
  if (!t.startsWith('{')) return t;
  try {
    const o = JSON.parse(t) as { error?: { message?: unknown }; message?: unknown };
    const inner = o.error?.message ?? o.message;
    if (typeof inner === 'string' && inner.trim()) return inner.trim();
  } catch {
    // Not JSON after all — the raw text is still the best thing we have.
  }
  return t;
}

// CODEX CANNOT COMMIT UNLESS WE SAY SO, AND THAT IS NOT A WORKTREE PROBLEM.
//
// This used to add the git common dir only when it was OUTSIDE the cwd — i.e.
// for worktrees — on the reasoning that "a normal checkout keeps `.git` inside
// the cwd (already writable), so nothing is added". That reasoning is wrong.
// Codex's `workspace-write` refuses writes to `.git` whether or not it sits
// inside the writable root: it is a deliberate protection for history, not a
// consequence of where the directory lives.
//
// So EVERY codex pane in an ordinary checkout silently could not commit.
// Measured directly, in a scratch repo, with `.git` plainly inside the cwd:
//
//   workspace-write alone        fatal: Unable to create '.git/index.lock':
//                                Operation not permitted
//   + .git in writable_roots     [main dcccf8f] test2 — commit succeeds
//
// It cost three Astra review agents their entire output: they did the work,
// hit this, and one of them reported commit hashes that had never existed
// rather than the refusal. Their 37 files had to be recovered and committed by
// hand. A sandbox that blocks the last step of the job, after the job is done,
// is worse than one that blocks the first.
//
// Granted unconditionally now. The worktree case still works — it is just no
// longer the only case — because the common dir is what we ask git for, and
// that is the right answer in both layouts. Best-effort: any git failure yields
// nothing, which returns the old (broken-but-safe) behaviour rather than a
// crash at backend startup.
/**
 * ── AND IN A LINKED WORKTREE, THE COMMON DIR IS NOT ENOUGH ───────────────
 *
 * `--git-common-dir` is the shared `<main>/.git`, which holds `objects` and
 * `refs` — and in a LINKED WORKTREE it does not hold the two files a commit
 * must write. `HEAD` and `index` live in `<main>/.git/worktrees/<name>/`,
 * which `--absolute-git-dir` is the only way to ask for. Granted the common
 * dir alone, codex under `workspace-write` gets through the object write and
 * fails on the index — the same "job done, last step refused" shape the note
 * above was written about, one layout further in.
 *
 * In an ordinary checkout both flags name the same directory, which is why
 * the set is deduped rather than branched on: there is no layout question to
 * answer, just two names for a thing that may or may not be one thing.
 *
 * Parsed strictly. `rev-parse` with two queries answers two lines and a
 * trailing newline; anything else is a git we do not recognise, and guessing
 * at its output to build a WRITABLE-ROOTS grant is the wrong kind of
 * optimism. Unrecognised yields nothing, which is the old behaviour.
 */
export function gitWritableDirs(cwd: string): string[] {
  try {
    const out = execFileSync(
      'git',
      ['-C', cwd, 'rev-parse', '--git-common-dir', '--absolute-git-dir'],
      {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 3000, // never let a wedged git shim block backend startup
      },
    );
    const [commonDir, gitDir, terminator, ...extra] = out.split('\n');
    if (!commonDir || !gitDir || terminator !== '' || extra.length) return [];
    if (!isAbsolute(gitDir)) return [];
    // realpath both, because the SANDBOX compares resolved paths: on macOS a
    // tmpdir reaches the same directory as /var/... and /private/var/..., and
    // a grant spelled the other way round is not a grant.
    // Returned whether or not they sit inside the cwd — see the note above for
    // why "inside" was never the same thing as "writable".
    return [...new Set([realpathSync(resolve(cwd, commonDir)), realpathSync(gitDir)])];
  } catch {
    return []; // not a git repo, git missing, a path that vanished, etc.
  }
}

// Kill a spawned agent child's DESCENDANTS — the shell commands it ran and, the
// reason this exists, the long-lived dev servers (`vite`, `pnpm dev`) they start.
// Those block the turn, then survive it: when the child exits they reparent to
// launchd and pile up as leaked servers holding ports. The blocking case always
// reaches a kill point (Stop / stall watchdog / pane close) while the child is
// still alive, so its ppid tree is intact — we walk it with `pgrep -P` (macOS +
// Linux) BEFORE signalling the child, and SIGKILL leaves-first. Best-effort; the
// caller signals the child (codex/cursor) itself so it can still exit cleanly.
/**
 * How writable dirs reach codex — as a CONFIG key, never as `--add-dir`.
 *
 * `codex exec` accepts `--add-dir`; `codex exec resume` does NOT. Its usage is
 * `resume --json --skip-git-repo-check --config <key=value> <SESSION_ID>
 * [PROMPT]`, so a resumed turn that needed a writable dir died on
 * `unexpected argument '--add-dir' found` and fell through to the fresh-thread
 * fallback — the pane came back with no memory of its own conversation, and the
 * only trace was one dim line in a log nobody reads.
 *
 * `--config` is accepted by BOTH subcommands and `writable_roots` is the
 * documented equivalent: codex's own sandbox preamble reads "the sandbox
 * permits reading files, and editing files in `cwd` and `writable_roots`". One
 * spelling that works on both paths is the point — a flag only the fresh path
 * understands is exactly how this broke.
 *
 * The value is TOML; JSON.stringify gives correctly quoted and escaped strings
 * for the paths, which may contain spaces.
 */
export function writableRootsArgs(dirs: readonly string[]): string[] {
  if (dirs.length === 0) return [];
  return [
    '-c',
    `sandbox_workspace_write.writable_roots=[${dirs.map((d) => JSON.stringify(d)).join(', ')}]`,
  ];
}

export function killDescendants(pid: number): void {
  const descendants: number[] = [];
  const walk = (p: number) => {
    let kids: number[];
    try {
      kids = execFileSync('pgrep', ['-P', String(p)], { encoding: 'utf8', timeout: 2000 })
        .split('\n')
        .map((s) => Number(s.trim()))
        .filter((n) => Number.isInteger(n) && n > 0);
    } catch {
      return; // no children, or pgrep unavailable
    }
    for (const k of kids) {
      descendants.push(k);
      walk(k);
    }
  };
  walk(pid);
  for (const p of descendants.reverse()) {
    try {
      process.kill(p, 'SIGKILL'); // leaves before their parents
    } catch {
      // already gone
    }
  }
}

/** Model list + the backend's current default, for the chat model picker. */
export type ModelFetch = () => Promise<{
  models: Array<{ value: string; displayName: string }>;
  defaultModel: string | null;
}>;

/** Injectable deps — production uses the real spawner / model fetch; tests
 *  inject fakes so no real CLI, filesystem, or subprocess is touched. */
export interface BackendDeps {
  spawn?: typeof nodeSpawn;
  listModels?: ModelFetch;
}

/** Read Codex's cached model catalog (+ config default) — best-effort.
 *  The parsing lives in codex-models.ts so the launch picker can use the same
 *  reader without needing a live session to have reported one. */
function codexModelFetch(): {
  models: Array<{ value: string; displayName: string }>;
  defaultModel: string | null;
} {
  const home = codexHome();
  return { models: readCodexModels(home), defaultModel: readCodexDefaultModel(home) };
}

export function createCodexBackend(
  host: RunnerHost,
  opts: BackendOptions,
  deps: BackendDeps = {},
): AgentBackend {
  const { emit, log } = host;
  const spawnFn = deps.spawn ?? spawn;
  const listModels: ModelFetch = deps.listModels ?? (async () => codexModelFetch());
  // The codex thread id we resume. Starts from --resume (may be a placeholder
  // minted before the first turn ever ran — see the resume-with-fallback in
  // runTurn) and becomes the real thread_id after `thread.started`.
  let sessionRef: string | null = opts.requestedSid;
  /** Has the full instruction document gone out in this process yet? */
  let sentInstructions = false;
  // The id used for the hello frame + the muxpad transcript log filename. Kept
  // stable so history survives even before codex mints its own thread id.
  let liveSid = opts.requestedSid ?? randomUUID();
  let model = opts.requestedModel;

  // Agent mode — and for codex there is only ONE.
  //
  // Chat mode's defining mechanism is now the in-process `reply` tool (the
  // agent's only user-facing voice; see chat-events.ts and backends/claude.ts).
  // `codex exec` has no in-process tool surface at all, so it cannot host that
  // tool and cannot deliver Chat mode — only a prompt that ASKS for brevity,
  // which is exactly the thing that demonstrably did not work. The old
  // first-message overlay preamble is therefore retired here rather than left
  // as a half-implementation wearing a "Chat" chip.
  //
  // Every door that decides a mode already enforces this (modeForBackend), and
  // ws.ts corrects a stale row on hello. This is the last line of defence: a
  // runner booted from a hand-typed `muxpad agent --backend codex --mode chat`
  // announces the downgrade in the pane's own log rather than pretending.
  if (opts.mode === 'chat') {
    log(dim('chat mode is Claude-only (no in-process reply tool here) — running in Agent mode'));
  }
  function setMode(next: AgentMode): void {
    if (next === 'chat') {
      log(dim('chat mode is Claude-only — this codex session stays in Agent mode'));
    }
  }

  // The sandbox's extra writable roots — the git dir, so the agent can commit
  // its own work. Computed once; the cwd is fixed for a runner's lifetime.
  const extraWritableDirs = gitWritableDirs(process.cwd());
  if (extraWritableDirs.length) {
    log(dim(`codex: granting git write access → ${extraWritableDirs.join(', ')}`));
  }

  const queue: string[] = [];
  let turnActive = false;
  /** The last quotable error codex emitted as a standalone `error` event —
   *  the only place the real sentence appears. Cleared per turn. */
  let lastError: string | null = null;
  let child: ReturnType<typeof spawn> | null = null;
  let interrupted = false;
  let closed = false;
  let authOk = false;
  let resolveDone: (() => void) | null = null;

  let lastStatus: (RunnerFrame & { t: 'status' }) | null = null;
  let modelList: Array<{ value: string; displayName: string }> | null = null;

  // Per-turn transcript buffer. A fresh turn's real thread id isn't known until
  // `thread.started` arrives (and a failed resume changes it again mid-turn), so
  // buffer events until the id is settled, then flush them ALL to the final
  // `<threadId>.jsonl` — otherwise the user message would orphan under the
  // placeholder id the server never tails.
  let turnLog: ChatEvent[] = [];
  let turnCommitted = false;
  /** Has this turn streamed any prose yet? Only the SECOND and later messages
   *  get a leading blank line — one in front of the first would be a paragraph
   *  break around nothing. Same rule as claude.ts. */
  let streamedTextThisTurn = false;
  let lastAnswer = '';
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

  function emitStatus(): void {
    // Codex exposes per-turn token usage but not the model's context window, so
    // we advertise the model (+ the switchable list) but no context meter.
    const frame: RunnerFrame & { t: 'status' } = {
      t: 'status',
      model: model ?? 'codex',
      ...(modelList && modelList.length > 0 ? { models: modelList } : {}),
    };
    lastStatus = frame;
    emit(frame);
  }

  function checkAuth(): Promise<boolean> {
    return new Promise((resolve) => {
      const p = spawnFn(CODEX_BIN, ['login', 'status'], { stdio: 'ignore' });
      p.on('error', () => resolve(false));
      p.on('close', (code) => resolve(code === 0));
    });
  }

  function buildArgs(prompt: string, useResume: boolean): string[] {
    const resuming = useResume && !!sessionRef;
    // Universal muxpad instructions — CODEX injection mechanism: `codex exec`
    // has NO append-instructions surface (its only hook,
    // `-c experimental_instructions_file`, REPLACES the base prompt, and
    // AGENTS.md lives in user-owned dirs muxpad must not write), so fall back
    // to prepending the delimited file content to the FIRST user message of
    // each NEW session — fresh spawns only; a resume already carries it
    // in-thread. Read at spawn time; missing file → nothing injected, no
    // error. The muxpad transcript records the RAW prompt (logEvent runs
    // before this), so rendered chat history stays clean.
    //
    // NO mode overlay rides along any more: codex is Agent-mode only, and
    // Agent mode is by definition the harness exactly as it ships.
    // ONE RULE FOR EVERY HARNESS — see ../preamble.ts. A fresh session gets
    // the full document; every turn after it gets the standing rules, because
    // "a resume already carries it in-thread" was true on day one and false
    // for the four days after (measured: 2,392 turns with zero occurrences of
    // any muxpad rule, and a Slack DM sent as a bot by a pane that had never
    // been told not to).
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
    const head = resuming ? ['exec', 'resume', sessionRef as string] : ['exec'];
    const common = [
      '--json',
      '--skip-git-repo-check',
      // No interactive approval channel in exec — pick a policy up front. The
      // pane's cwd is a trusted dev workspace: allow writes there, plus network
      // (so git/gh/fetch work — off by default under workspace-write, which
      // otherwise leaves the agent unable to reach github and hanging on curl).
      '-c',
      'sandbox_mode="workspace-write"',
      '-c',
      'sandbox_workspace_write.network_access=true',
      '-c',
      'approval_policy="never"',
    ];
    // Make the worktree's external git dir writable so commits work in-place.
    //
    // AS A CONFIG KEY, NOT `--add-dir`, and that is a bug fix rather than a
    // preference. `codex exec` accepts `--add-dir`; `codex exec resume` does
    // NOT — its usage line is `resume --json --skip-git-repo-check --config
    // <key=value> <SESSION_ID> [PROMPT]`. So every resumed turn that needed a
    // writable dir died on `unexpected argument '--add-dir' found` and fell
    // through to the fallback below, which starts a FRESH codex thread. The
    // pane came back with no memory of its own conversation, and the only
    // trace was one dim line in a log nobody reads. Seen on this machine 18
    // times across 5 panes — including a chat that was simply respawned and
    // silently lost a long design brief.
    //
    // `--config` is accepted by both subcommands, and `writable_roots` is the
    // documented equivalent: codex's own sandbox preamble reads "the sandbox
    // permits reading files, and editing files in `cwd` and `writable_roots`".
    // One spelling that works on both paths is the whole point — a flag only
    // the fresh path understands is how this broke in the first place.
    common.push(...writableRootsArgs(extraWritableDirs));
    if (model) common.push('-m', model);
    return [...head, ...common, finalPrompt];
  }

  function finishTurn(ok: boolean, error?: string): void {
    if (!turnActive) return;
    void titler.turnDone(ok);
    turnActive = false;
    child = null;
    // Defensive: a turn that produced no thread.started (spawn error) still
    // flushes its buffered user event so it isn't lost.
    if (!turnCommitted) commitTurnLog();
    // Use the same explicit-report channel as Claude, before turn completion.
    // Reset per turn so a silent or failed turn cannot repeat an older result.
    if (ok && lastAnswer) emit({ t: 'report', text: lastAnswer });
    emit({ t: 'turn-done', ok, ...(error ? { error } : {}) });
    emitStatus();
    // Release the next queued send.
    if (!closed && queue.length > 0) void runTurn();
  }

  function handleEvent(ev: Record<string, unknown>): void {
    const type = ev.type as string | undefined;
    if (type === 'thread.started') {
      const tid = ev.thread_id;
      if (typeof tid === 'string' && SID_RE.test(tid)) {
        // Adopt codex's authoritative thread id: future turns resume it, and
        // the self-heal startup_cmd + transcript log re-point to it via
        // re-hello. This is where the turn's buffered events settle onto the
        // final <threadId>.jsonl.
        sessionRef = tid;
        if (liveSid !== tid) {
          // Carry any prior conversation to the new id's log so a resume that
          // re-mints (or a fresh fallback) doesn't orphan history.
          migrateTranscript(liveSid, tid);
          liveSid = tid;
          emit(hello());
        }
      } else if (typeof tid === 'string') {
        log(dim(`ignoring codex thread id with unexpected charset: ${tid.slice(0, 40)}`));
      }
      commitTurnLog();
    } else if (type === 'item.completed') {
      const item = ev.item as Record<string, unknown> | undefined;
      if (!item) return;
      const itype = item.type as string | undefined;
      if (itype === 'agent_message') {
        const text = typeof item.text === 'string' ? item.text : '';
        if (text) {
          lastAnswer = text;
          // No token deltas from exec — stream the whole message as one chunk
          // for the live view, and land it in the transcript log for history.
          //
          // A BLANK LINE BETWEEN MESSAGES, the same one claude.ts emits
          // between text blocks, and for a sharper reason here. The client
          // subtracts landed text from the live preview by joining the landed
          // blocks (ChatPane's `consumeStreamedText`) and that join is tried
          // with '\n\n' first. Codex sent no separator, so a turn with TWO
          // agent messages — speak, run a tool, speak again — left a preview
          // the subtraction could not line up, and the whole turn's prose drew
          // a second time underneath the committed messages. Reported as
          // "duplication of messages" in a codex chat.
          if (streamedTextThisTurn) emit({ t: 'stream', delta: '\n\n' });
          streamedTextThisTurn = true;
          emit({ t: 'stream', delta: text });
          log(`${bold('codex')} ${text}`);
          logEvent({
            kind: 'assistant',
            id: randomUUID(),
            ts: Date.now(),
            text,
            ...(model ? { model } : {}),
          });
        }
      } else if (itype === 'command_execution') {
        lastAnswer = '';
        const command = typeof item.command === 'string' ? item.command : '';
        const output = typeof item.aggregated_output === 'string' ? item.aggregated_output : '';
        const exit = typeof item.exit_code === 'number' ? item.exit_code : null;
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
    } else if (type === 'turn.completed') {
      finishTurn(true);
    } else if (type === 'turn.failed') {
      // `turn.failed`'s own payload first; the standalone `error` event it
      // follows is the fallback, and between them the user sees the provider's
      // actual words instead of "codex turn failed".
      finishTurn(false, codexErrorText(ev.error) ?? lastError ?? 'codex turn failed');
    } else if (type === 'error') {
      // A TOP-LEVEL ERROR, WHICH HAD NO BRANCH AT ALL.
      //
      // codex emits the real failure here, as a sibling of `turn.failed`
      // rather than inside it. With nothing reading it the message was
      // dropped on the floor and the pane simply went idle — which is how
      // "the 'astra' model is not supported when using Codex with a ChatGPT
      // account" (a 400, returned in under a second) reached the user as an
      // agent that "hangs and never runs", three times.
      //
      // Recorded, not finished on: `turn.failed` follows and owns the
      // transition. This is the only place the WORDS exist.
      lastError = codexErrorText(ev) ?? lastError;
      if (lastError) log(dim(`codex: ${lastError}`));
    }
  }

  async function runTurn(): Promise<void> {
    if (turnActive || queue.length === 0 || closed) return;
    // Claim the turn slot BEFORE any await — checkAuth() suspends, and without
    // this a second send arriving in that window passes the guard again and
    // spawns a second child for the same session (leaking the first, wiping its
    // transcript buffer).
    turnActive = true;
    interrupted = false;
    lastError = null;
    // Per TURN, not per process: the separator rule below is "every message
    // after the first one of this turn".
    streamedTextThisTurn = false;
    lastAnswer = '';
    turnLog = [];
    turnCommitted = false;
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
          error: 'codex is not logged in — switch this agent to Agent log and run `codex login`',
        });
        if (!closed && queue.length > 0) void runTurn(); // drain the rest
        return;
      }
    }
    const prompt = queue.shift();
    if (prompt === undefined) {
      finishTurn(true);
      return;
    }
    emit({ t: 'turn-start' });
    log(`${bold('▸ user')} ${prompt.length > 200 ? `${prompt.slice(0, 200)}…` : prompt}`);
    logEvent({ kind: 'user', id: randomUUID(), ts: Date.now(), text: prompt });

    // Attempt resume when we have a ref; fall back to a FRESH turn if the child
    // exits nonzero before emitting any thread event (a stale/placeholder ref
    // that codex can't resume). Only one fallback per turn.
    let triedFresh = !sessionRef;
    let gotThread = false;
    let finished = false;

    const spawnCodex = (useResume: boolean) => {
      const args = buildArgs(prompt, useResume);
      // stdin IGNORED (not inherited/piped): `codex exec` reads the prompt from
      // its positional arg, but if stdin is an open pipe it ALSO waits on it
      // ("Reading additional input from stdin…") and hangs forever. /dev/null
      // gives it an immediate EOF so it runs the positional prompt.
      const proc = spawnFn(CODEX_BIN, args, {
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
      // StringDecoder so a multibyte UTF-8 codepoint split across two chunks
      // isn't corrupted (a plain d.toString() per chunk mangles it).
      const decoder = new StringDecoder('utf8');
      proc.stdout?.on('data', (d: Buffer) => {
        if (!mine()) return;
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
          if (obj.type === 'thread.started') gotThread = true;
          if (finished) continue;
          handleEvent(obj);
          if (obj.type === 'turn.completed' || obj.type === 'turn.failed') finished = true;
        }
      });
      proc.stderr?.on('data', (d: Buffer) => {
        if (!mine()) return;
        const s = d.toString().trim();
        if (s) log(dim(s.length > 300 ? `${s.slice(0, 300)}…` : s));
      });
      proc.on('error', (e) => {
        if (!mine()) return;
        log(dim(`codex spawn error: ${e.message}`));
        if (!finished) {
          finished = true;
          finishTurn(false, `codex failed to start: ${e.message}`);
        }
      });
      proc.on('close', (code) => {
        if (!mine()) return;
        if (interrupted || closed) {
          // User Stop (or shutdown): mirror Claude — a deliberate interrupt is a
          // CLEAN finish (ok:true), not a red error. `closed` also blocks the
          // fresh-fallback respawn below from resurrecting a child post-shutdown.
          if (turnActive) finishTurn(true);
          return;
        }
        if (!finished && !gotThread && useResume && !triedFresh) {
          // Resume failed before producing anything — retry as a fresh thread.
          triedFresh = true;
          sessionRef = null;
          log(dim('resume failed — starting a fresh codex thread'));
          spawnCodex(false);
          return;
        }
        if (!finished) {
          finished = true;
          finishTurn(code === 0, code === 0 ? undefined : `codex exited (${code})`);
        }
      });
    };
    spawnCodex(!!sessionRef);
  }

  function hello(): RunnerFrame {
    return {
      t: 'hello',
      sid: liveSid,
      cwd: process.cwd(),
      pid: process.pid,
      turnActive,
      backend: 'codex',
    };
  }

  async function start(): Promise<void> {
    process.stdout.write('\x1b]0;✳ codex\x07');
    log(`${bold('muxpad agent')} — codex backend · session ${liveSid}`);
    log(dim(`pane ${host.paneId} · ${process.cwd()}`));
    authOk = await checkAuth();
    if (closed) return;
    if (!authOk) {
      log(dim('codex not logged in — switch this agent to Agent log and run `codex login`'));
    }
    try {
      const { models, defaultModel } = await listModels();
      if (closed) return;
      modelList = models;
      if (!model && defaultModel) model = defaultModel; // highlight the picker's current row
    } catch {
      // best-effort — no picker if the catalog can't be read
    }
    if (closed) return;
    emitStatus();
    // Spawn-per-turn: nothing to loop. Stay alive until shutdown.
    await new Promise<void>((r) => {
      resolveDone = r;
    });
  }

  function send(text: string): void {
    queue.push(text);
    if (!turnActive) void runTurn();
  }

  function stop(): void {
    queue.length = 0;
    if (turnActive) {
      interrupted = true;
      if (child) {
        log(dim('⏹ interrupt — killing codex'));
        if (child.pid) killDescendants(child.pid); // take down any dev server it started
        child.kill('SIGTERM');
      }
    }
  }

  return {
    id: 'codex',
    start,
    send,
    slash: () => log(dim('codex: /compact and /clear are not supported')),
    stop,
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
      interrupted = true; // the child's close handler must not fresh-fallback-respawn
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
