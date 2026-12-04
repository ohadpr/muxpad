import type { spawn as nodeSpawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChatEvent } from '@muxpad/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { muxpadTranscriptPath } from '../../chat/TranscriptReader.js';
import type { RunnerFrame } from '../protocol.js';
import { createCursorBackend } from './cursor.js';
import type { RunnerHost } from './types.js';

// A fresh session self-titles through a real haiku call; never from a test.
// Tests that assert self-titling configure `titleResult` directly.
let titleResult: string | null = null;
const titlePrompts: string[] = [];
vi.mock('../../claude-accounts/completion.js', () => ({
  accountCompletion: async function* (args: { prompt: string }) {
    titlePrompts.push(args.prompt);
    if (titleResult) yield { type: 'result', subtype: 'success', result: titleResult };
  },
}));

interface FakeChild extends EventEmitter {
  stdout: EventEmitter;
  stderr: EventEmitter;
  kill: () => void;
  killed: boolean;
}
function fakeSpawner() {
  const calls: { args: string[]; child: FakeChild }[] = [];
  const spawn = ((_bin: string, args: string[]) => {
    const child = new EventEmitter() as FakeChild;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.killed = false;
    child.kill = () => {
      child.killed = true;
    };
    calls.push({ args: args ?? [], child });
    return child;
  }) as unknown as typeof nodeSpawn;
  return { spawn, calls };
}
const line = (c: FakeChild, obj: unknown) =>
  c.stdout.emit('data', Buffer.from(`${JSON.stringify(obj)}\n`));
const closeChild = (c: FakeChild, code = 0) => c.emit('close', code);
const tick = () => new Promise((r) => setTimeout(r, 0));
const noModels = async () => ({ models: [], defaultModel: null });
function makeHost() {
  const frames: RunnerFrame[] = [];
  // The pane's terminal face. Kept, not discarded: a backend that DECLINES to
  // do something (chat mode, which is Claude-only) has the log as its only way
  // to say so, and "it announced the collapse" is the assertion.
  const logs: string[] = [];
  const host: RunnerHost = {
    emit: (f) => frames.push(f),
    log: (l) => void logs.push(l),
    connected: () => true,
    paneId: 'pane-1',
    apiUrl: 'http://localhost',
  };
  return { host, frames, logs };
}
const types = (frames: RunnerFrame[]) => frames.map((f) => f.t);
function readLog(sid: string): ChatEvent[] {
  const p = muxpadTranscriptPath(sid);
  if (!existsSync(p)) return [];
  return readFileSync(p, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as ChatEvent);
}

describe('cursor backend', () => {
  let dataDir: string;
  let prev: string | undefined;
  beforeEach(() => {
    titleResult = null;
    titlePrompts.length = 0;
    dataDir = mkdtempSync(join(tmpdir(), 'cursor-'));
    prev = process.env.MUXPAD_DATA_DIR;
    process.env.MUXPAD_DATA_DIR = dataDir;
  });
  afterEach(() => {
    // biome-ignore lint/performance/noDelete: restoring an env var
    if (prev === undefined) delete process.env.MUXPAD_DATA_DIR;
    else process.env.MUXPAD_DATA_DIR = prev;
    rmSync(dataDir, { recursive: true, force: true });
  });

  /**
   * ── A SUPERSEDED CHILD MUST STOP BEING HEARD ────────────────────────────
   *
   * A process that has been replaced can still emit. `child` is reassigned
   * the moment the next turn spawns, so identity is the test — and the
   * closure's own `finished` flag is NOT enough, because the paths that end a
   * turn WITHOUT a `result` (Stop, the stall watchdog) leave it false. The
   * old child's `close` then arrives while the next turn is live, sees
   * `!finished`, and finishes the turn that is currently running: `turn-done`
   * for work still in flight, and the chat goes quiet with the agent still
   * going.
   *
   * Stop is the fast way to reach it; the stall watchdog is the same path
   * three minutes later. Found by an adversarial read of the four backends
   * against each other — antigravity grew this guard when its fresh-start
   * respawn made the race easy to hit, and codex and cursor were left with
   * the same shape and no guard.
   */
  it('a stalled turn’s child cannot end the NEXT turn when it finally exits', async () => {
    const { b, frames, calls } = await boot();
    b.send('hang');
    b.send('next'); // queued behind it
    await tick();
    const first = calls[1]!.child;
    line(first, { type: 'system', subtype: 'init', session_id: 'sess-stall' });
    await tick();
    vi.useFakeTimers();
    try {
      // The watchdog ends turn 1 WITHOUT a result, so turn 1's `finished`
      // stays false — and it immediately starts turn 2 on a new child while
      // the SIGTERMed first process is still alive.
      first.stdout.emit('data', Buffer.from('\n'));
      await vi.advanceTimersByTimeAsync(3 * 60_000);
      expect(frames.filter((f) => f.t === 'turn-done')).toHaveLength(1);
      expect(calls).toHaveLength(3);
      const doneBefore = frames.filter((f) => f.t === 'turn-done').length;
      // …and only now does the old process actually exit.
      closeChild(first, 0);
      await vi.advanceTimersByTimeAsync(0);
      expect(frames.filter((f) => f.t === 'turn-done')).toHaveLength(doneBefore);
      // The live turn still ends on its own events, exactly once.
      line(calls[2]!.child, { type: 'result', subtype: 'success' });
      await vi.advanceTimersByTimeAsync(0);
      expect(frames.filter((f) => f.t === 'turn-done')).toHaveLength(doneBefore + 1);
    } finally {
      vi.useRealTimers();
    }
  });

  async function boot(requestedSid: string | null = null) {
    const { host, frames } = makeHost();
    const { spawn, calls } = fakeSpawner();
    const b = createCursorBackend(
      host,
      { requestedSid, requestedModel: null, mode: 'agent' },
      { spawn, listModels: noModels },
    );
    b.start();
    await tick();
    closeChild(calls[0]!.child, 0); // auth: `cursor-agent status` exits 0
    await tick();
    return { b, host, frames, calls };
  }

  it('runs a turn: init → assistant(whole) → result(success), adopts session id via re-hello', async () => {
    const { b, frames, calls } = await boot();
    b.send('ping');
    await tick();
    const turn = calls[1]!.child;
    expect(calls[1]!.args.slice(0, 3)).toEqual(['-p', '--output-format', 'stream-json']);
    line(turn, { type: 'system', subtype: 'init', session_id: 'cur-1', model: 'Auto' });
    line(turn, {
      type: 'user',
      message: { role: 'user', content: [{ type: 'text', text: 'ping' }] },
    });
    line(turn, { type: 'assistant', message: { content: [{ type: 'text', text: 'pong' }] } });
    line(turn, { type: 'result', subtype: 'success', is_error: false, result: 'pong' });
    closeChild(turn, 0);
    await tick();
    expect(types(frames)).toEqual(
      expect.arrayContaining(['turn-start', 'stream', 'turn-done', 'status']),
    );
    expect((frames.find((f) => f.t === 'stream') as { delta: string }).delta).toBe('pong');
    expect((frames.find((f) => f.t === 'turn-done') as { ok: boolean }).ok).toBe(true);
    const hello = frames.find((f) => f.t === 'hello') as { sid: string; backend: string };
    expect(hello.sid).toBe('cur-1');
    expect(hello.backend).toBe('cursor');
    // The `user` echo from cursor is ignored (we log our own user event once).
    expect(readLog('cur-1').map((e) => e.kind)).toEqual(['user', 'assistant']);
  });

  it('logs a completed tool_call as tool_use + tool_result', async () => {
    const { b, calls } = await boot();
    b.send('go');
    await tick();
    const turn = calls[1]!.child;
    line(turn, { type: 'system', subtype: 'init', session_id: 'cur-t' });
    line(turn, {
      type: 'tool_call',
      subtype: 'completed',
      call_id: 'call-1',
      tool_call: {
        shellToolCall: { args: { command: 'ls' }, result: { success: { stdout: 'x\n' } } },
        toolCallId: 'call-1',
        hookAdditionalContexts: [],
      },
    });
    line(turn, { type: 'result', subtype: 'success' });
    closeChild(turn, 0);
    await tick();
    const log = readLog('cur-t');
    expect(log.map((e) => e.kind)).toEqual(['user', 'tool_use', 'tool_result']);
    expect((log[1] as { name: string; toolUseId: string }).name).toBe('shell');
    expect((log[1] as { toolUseId: string }).toolUseId).toBe('call-1');
    expect((log[2] as { ok: boolean; toolUseId: string }).ok).toBe(true);
    expect((log[2] as { toolUseId: string }).toolUseId).toBe('call-1');
  });

  it('emits tool_use on started and pairs the result on completed (stable call_id)', async () => {
    const { b, calls } = await boot();
    b.send('go');
    await tick();
    const turn = calls[1]!.child;
    line(turn, { type: 'system', subtype: 'init', session_id: 'cur-st' });
    line(turn, {
      type: 'tool_call',
      subtype: 'started',
      call_id: 'call-await-1',
      tool_call: {
        awaitToolCall: { args: { taskId: '9', blockUntilMs: 15000 } },
        toolCallId: 'call-await-1',
      },
    });
    await tick();
    let log = readLog('cur-st');
    expect(log.map((e) => e.kind)).toEqual(['user', 'tool_use']);
    expect((log[1] as { name: string; toolUseId: string }).name).toBe('await');
    expect((log[1] as { toolUseId: string }).toolUseId).toBe('call-await-1');

    line(turn, {
      type: 'tool_call',
      subtype: 'completed',
      call_id: 'call-await-1',
      tool_call: {
        awaitToolCall: {
          args: { taskId: '9', blockUntilMs: 15000 },
          result: { success: { content: 'matched' } },
        },
        toolCallId: 'call-await-1',
      },
    });
    line(turn, { type: 'result', subtype: 'success' });
    closeChild(turn, 0);
    await tick();
    log = readLog('cur-st');
    expect(log.map((e) => e.kind)).toEqual(['user', 'tool_use', 'tool_result']);
    expect((log[2] as { toolUseId: string; ok: boolean }).toolUseId).toBe('call-await-1');
    expect((log[2] as { ok: boolean }).ok).toBe(true);
  });

  it('ends the turn when cursor-agent goes quiet mid-turn (stall watchdog)', async () => {
    const { b, frames, calls } = await boot();
    b.send('hang');
    await tick();
    const turn = calls[1]!.child;
    line(turn, { type: 'system', subtype: 'init', session_id: 'cur-hang' });
    line(turn, {
      type: 'tool_call',
      subtype: 'completed',
      call_id: 'c1',
      tool_call: {
        shellToolCall: { args: { command: 'echo' }, result: { success: { stdout: 'ok' } } },
      },
    });
    await tick();
    expect(frames.some((f) => f.t === 'turn-done')).toBe(false);
    // Stall timer was armed under real timers; switch to fake and re-arm via
    // a quiet NDJSON heartbeat so advanceTimers drives the watchdog.
    vi.useFakeTimers();
    try {
      turn.stdout.emit('data', Buffer.from('\n'));
      await vi.advanceTimersByTimeAsync(3 * 60_000);
      const done = frames.find((f) => f.t === 'turn-done') as { ok: boolean; error?: string };
      expect(done).toBeTruthy();
      expect(done.ok).toBe(false);
      expect(done.error).toMatch(/stopped responding/i);
      expect(turn.killed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a failed result closes the turn as not-ok', async () => {
    const { b, frames, calls } = await boot();
    b.send('go');
    await tick();
    const turn = calls[1]!.child;
    line(turn, { type: 'system', subtype: 'init', session_id: 'cur-f' });
    line(turn, { type: 'result', subtype: 'error', is_error: true, result: 'boom' });
    closeChild(turn, 0);
    await tick();
    const done = frames.find((f) => f.t === 'turn-done') as { ok: boolean; error?: string };
    expect(done.ok).toBe(false);
    expect(done.error).toBe('boom');
  });

  it('surfaces a logged-out backend as a clear turn-done', async () => {
    const { host, frames } = makeHost();
    const { spawn, calls } = fakeSpawner();
    const b = createCursorBackend(
      host,
      { requestedSid: null, requestedModel: null, mode: 'agent' },
      { spawn, listModels: noModels },
    );
    b.start();
    await tick();
    closeChild(calls[0]!.child, 1);
    await tick();
    b.send('hi');
    await tick();
    closeChild(calls[1]!.child, 1);
    await tick();
    const done = frames.find((f) => f.t === 'turn-done') as { ok: boolean; error?: string };
    expect(done.ok).toBe(false);
    expect(done.error).toMatch(/not logged in/i);
  });

  it('falls back to a fresh session when resume exits before init (cloud session gone)', async () => {
    const { b, calls } = await boot('stale-cloud-id');
    b.send('hi');
    await tick();
    expect(calls[1]!.args).toContain('--resume');
    expect(calls[1]!.args).toContain('stale-cloud-id');
    // Sandbox off, or network commands (curl/git/gh) block and the turn hangs.
    expect(calls[1]!.args.join(' ')).toContain('--sandbox disabled');
    closeChild(calls[1]!.child, 1);
    await tick();
    expect(calls[2]!.args).not.toContain('--resume');
    const fresh = calls[2]!.child;
    line(fresh, { type: 'system', subtype: 'init', session_id: 'cur-new' });
    line(fresh, { type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }] } });
    line(fresh, { type: 'result', subtype: 'success' });
    closeChild(fresh, 0);
    await tick();
    expect(readLog('cur-new').map((e) => e.kind)).toEqual(['user', 'assistant']);
  });

  it('stop kills the child and closes the turn CLEANLY (ok:true, mirrors Claude)', async () => {
    const { b, frames, calls } = await boot();
    b.send('long');
    await tick();
    const turn = calls[1]!.child;
    line(turn, { type: 'system', subtype: 'init', session_id: 'cur-s' });
    b.stop();
    expect(turn.killed).toBe(true);
    closeChild(turn, 143);
    await tick();
    const done = frames.filter((f) => f.t === 'turn-done').at(-1) as {
      ok: boolean;
      error?: string;
    };
    expect(done.ok).toBe(true);
    expect(done.error).toBeUndefined();
  });

  it('two sends racing the auth check spawn exactly ONE turn child', async () => {
    const { host } = makeHost();
    const { spawn, calls } = fakeSpawner();
    const b = createCursorBackend(
      host,
      { requestedSid: null, requestedModel: null, mode: 'agent' },
      {
        spawn,
        listModels: noModels,
      },
    );
    b.start();
    b.send('a');
    b.send('b');
    await tick();
    // Resolve every pending `cursor-agent status` (boot's + the turn's).
    for (const c of calls) if (c.args[0] === 'status') closeChild(c.child, 0);
    await tick();
    const turnSpawns = calls.filter((c) => c.args[0] === '-p');
    expect(turnSpawns.length).toBe(1);
  });

  it('migrates prior history to a fresh session id on resume-fallback', async () => {
    const { b, calls } = await boot('old-cloud');
    const { appendTranscriptEvent } = await import('../../chat/TranscriptReader.js');
    appendTranscriptEvent('old-cloud', { kind: 'user', id: 'p1', ts: 1, text: 'earlier q' });
    appendTranscriptEvent('old-cloud', { kind: 'assistant', id: 'p2', ts: 2, text: 'earlier a' });
    b.send('next');
    await tick();
    closeChild(calls[1]!.child, 1); // resume fails → fresh
    await tick();
    const fresh = calls[2]!.child;
    line(fresh, { type: 'system', subtype: 'init', session_id: 'cur-fresh' });
    line(fresh, { type: 'assistant', message: { content: [{ type: 'text', text: 'new a' }] } });
    line(fresh, { type: 'result', subtype: 'success' });
    closeChild(fresh, 0);
    await tick();
    expect(readLog('cur-fresh').map((e) => (e as { text?: string }).text)).toEqual([
      'earlier q',
      'earlier a',
      'next',
      'new a',
    ]);
    expect(readLog('old-cloud')).toEqual([]);
  });

  it('prepends the full instructions to a NEW session, and the standing rules to every turn after', async () => {
    writeFileSync(join(dataDir, 'agent-instructions.md'), 'use muxpad publish\n');
    const { b, calls } = await boot();
    b.send('hi');
    await tick();
    // Fresh session → delimited instructions ride the prompt arg…
    expect(calls[1]!.args.at(-1)).toBe(
      '<muxpad-instructions>\nuse muxpad publish\n</muxpad-instructions>\n\nhi',
    );
    const turn = calls[1]!.child;
    line(turn, { type: 'system', subtype: 'init', session_id: 'cur-instr' });
    line(turn, { type: 'result', subtype: 'success' });
    closeChild(turn, 0);
    await tick();
    // …but the muxpad transcript records the RAW prompt (chat stays clean).
    expect((readLog('cur-instr')[0] as { text: string }).text).toBe('hi');
    // ── A RESUME RE-ASSERTS THE NON-NEGOTIABLES ──────────────────────────
    // It used to send the bare prompt, on the reasoning that "a resume
    // already carries it in-thread". True on day one, false ever after: the
    // block is a MESSAGE, and messages are summarised and compacted away.
    b.send('again');
    await tick();
    expect(calls[2]!.args).toContain('--resume');
    const resumed = calls[2]!.args.at(-1) as string;
    expect(resumed.endsWith('again')).toBe(true);
    expect(resumed).toContain('muxpad slack post');
    expect(resumed).not.toContain('use muxpad publish');
  });

  it('missing instructions file → the standing rules alone, no error', async () => {
    // No document to read is not a reason to send NOTHING — the file is
    // generated at boot and can be absent or empty, and the card is compiled
    // in. See codex.test.ts for the same assertion and the reasoning.
    const { b, calls } = await boot();
    b.send('plain');
    await tick();
    const sent = calls[1]!.args.at(-1) as string;
    expect(sent).toContain('muxpad slack post');
    expect(sent.endsWith('plain')).toBe(true);
  });

  it('gives the full document to the FIRST turn after a pane start, resume or not', async () => {
    // THE CURSOR-SPECIFIC HOLE THIS CLOSES. muxpad mints a placeholder session
    // id the moment a pane connects and writes it into the pane's startup
    // command as `--resume <id>`. `cursor-agent --resume <id-it-has-never-
    // seen>` does NOT fail — it opens a brand new session under that id — so
    // a cursor pane that restarted before anybody typed looked like a resume
    // forever and never saw the document at all. Keying the document on the
    // PROCESS rather than the session makes that difference stop mattering.
    writeFileSync(join(dataDir, 'agent-instructions.md'), 'use muxpad publish\n');
    const { b, calls } = await boot('cur-placeholder');
    b.send('after a restart');
    await tick();
    expect(calls[1]!.args).toContain('--resume');
    const first = calls[1]!.args.at(-1) as string;
    expect(first).toContain('use muxpad publish');
    expect(first.endsWith('after a restart')).toBe(true);
    const turn = calls[1]!.child;
    line(turn, { type: 'system', subtype: 'init', session_id: 'cur-placeholder' });
    line(turn, { type: 'result', subtype: 'success' });
    closeChild(turn, 0);
    await tick();
    b.send('and again');
    await tick();
    const second = calls[2]!.args.at(-1) as string;
    expect(second).not.toContain('use muxpad publish');
    expect(second).toContain('muxpad slack post');
  });

  // ── Chat mode ───────────────────────────────────────────────────────────
  // There isn't one here — same as codex. Chat IS Claude (modeForBackend),
  // because the mode is built on the in-process `reply` tool and cursor-agent
  // has no in-process tool surface. What these pin is the COLLAPSE.

  async function bootMode(mode: 'chat' | 'agent', requestedSid: string | null = null) {
    const { host, frames, logs } = makeHost();
    const { spawn, calls } = fakeSpawner();
    const b = createCursorBackend(
      host,
      { requestedSid, requestedModel: null, mode },
      { spawn, listModels: noModels },
    );
    b.start();
    await tick();
    closeChild(calls[0]!.child, 0);
    await tick();
    return { b, host, frames, logs, calls };
  }

  it('a chat-mode request is collapsed to Agent mode — no overlay, and it says so', async () => {
    // Chat IS Claude (modeForBackend): Chat mode is built on the in-process
    // `reply` tool and cursor-agent has no in-process tool surface. A stale
    // row or a hand-typed startup command can still ask for it; the runner
    // announces the collapse in the pane's own log rather than injecting a
    // contract the harness cannot honour.
    writeFileSync(join(dataDir, 'agent-instructions.md'), 'use muxpad publish\n');
    writeFileSync(join(dataDir, 'chat-mode.md'), 'be terse\n');
    const { b, calls, logs } = await bootMode('chat');
    b.send('hi');
    await tick();
    expect(calls[1]!.args.at(-1)).toBe(
      '<muxpad-instructions>\nuse muxpad publish\n</muxpad-instructions>\n\nhi',
    );
    expect(logs.some((l) => /Claude-only/i.test(l))).toBe(true);
  });

  it('deep mode injects NOTHING extra — byte-identical to the pre-mode prompt', async () => {
    writeFileSync(join(dataDir, 'agent-instructions.md'), 'use muxpad publish\n');
    writeFileSync(join(dataDir, 'chat-mode.md'), 'be terse\n');
    const { b, calls } = await bootMode('agent');
    b.send('hi');
    await tick();
    expect(calls[1]!.args.at(-1)).toBe(
      '<muxpad-instructions>\nuse muxpad publish\n</muxpad-instructions>\n\nhi',
    );
  });

  it('chat mode with no chat-mode.md → nothing injected, no error', async () => {
    const { b, calls } = await bootMode('chat');
    b.send('hi');
    await tick();
    // The standing rules still ride along (preamble.ts) — what must be absent
    // is a <muxpad-mode> block, because there is no overlay to deliver.
    const sent = calls[1]!.args.at(-1) as string;
    expect(sent).not.toContain('<muxpad-mode>');
    expect(sent.endsWith('hi')).toBe(true);
  });

  it('a mid-session switch to Chat changes NOTHING about the prompt', async () => {
    // There is no contract to announce: this session is Agent mode and stays
    // Agent mode. The old in-band <muxpad-mode> note is retired along with the
    // overlay it used to carry.
    writeFileSync(join(dataDir, 'chat-mode.md'), 'be terse\n');
    const { b, calls, logs } = await bootMode('agent');
    b.send('first');
    await tick();
    const t1 = calls[1]!.child;
    line(t1, { type: 'system', subtype: 'init', session_id: 'cur-mode' });
    line(t1, { type: 'result', subtype: 'success' });
    closeChild(t1, 0);
    await tick();

    b.setMode('chat');
    b.send('second');
    await tick();
    expect(calls[2]!.args).toContain('--resume');
    // The PROMPT is the message plus muxpad's standing rules (preamble.ts)
    // and nothing else: no <muxpad-mode> note, which is what this test is
    // about. Asserting an exact string here made it a test of two things,
    // and the second one changed.
    const sent = calls[2]!.args.at(-1) as string;
    expect(sent.endsWith('second')).toBe(true);
    expect(sent).not.toContain('<muxpad-mode>');
    expect(sent).not.toContain('be terse');
    expect(logs.some((l) => /Claude-only/i.test(l))).toBe(true);
  });

  it('re-setting the SAME mode is a no-op (the server sends it on every hello)', async () => {
    writeFileSync(join(dataDir, 'chat-mode.md'), 'be terse\n');
    const { b, calls } = await bootMode('agent');
    b.send('first');
    await tick();
    const t1 = calls[1]!.child;
    line(t1, { type: 'system', subtype: 'init', session_id: 'cur-same' });
    line(t1, { type: 'result', subtype: 'success' });
    closeChild(t1, 0);
    await tick();
    b.setMode('agent');
    b.send('second');
    await tick();
    // The PROMPT is the message plus muxpad's standing rules (preamble.ts)
    // and nothing else: no <muxpad-mode> note, which is what this test is
    // about. Asserting an exact string here made it a test of two things,
    // and the second one changed.
    const sent = calls[2]!.args.at(-1) as string;
    expect(sent.endsWith('second')).toBe(true);
    expect(sent).not.toContain('<muxpad-mode>');
    expect(sent).not.toContain('be terse');
  });

  it('advertises its model list + default in the status frame (the picker)', async () => {
    const { host, frames } = makeHost();
    const { spawn, calls } = fakeSpawner();
    const b = createCursorBackend(
      host,
      { requestedSid: null, requestedModel: null, mode: 'agent' },
      {
        spawn,
        listModels: async () => ({
          models: [
            { value: 'auto', displayName: 'Auto' },
            { value: 'composer-2.5', displayName: 'Composer 2.5' },
          ],
          defaultModel: 'auto',
        }),
      },
    );
    b.start();
    await tick();
    closeChild(calls[0]!.child, 0);
    await tick();
    const status = frames.find((f) => f.t === 'status') as {
      model: string;
      models?: Array<{ value: string }>;
    };
    expect(status.model).toBe('auto');
    expect(status.models?.map((m) => m.value)).toEqual(['auto', 'composer-2.5']);
  });

  describe('stop and shutdown during preflight checkAuth()', () => {
    it('stop() while runTurn awaits checkAuth() ends the turn cleanly without crashing or spawning', async () => {
      const { host, frames } = makeHost();
      const { spawn, calls } = fakeSpawner();
      const b = createCursorBackend(
        host,
        { requestedSid: null, requestedModel: null, mode: 'agent' },
        { spawn, listModels: noModels },
      );
      b.send('cancel me');
      await tick();
      expect(calls).toHaveLength(1);
      const authProc = calls[0]!.child;

      b.stop();
      closeChild(authProc, 0);
      await tick();

      expect(calls).toHaveLength(1);
      expect(frames.some((f) => f.t === 'turn-done' && f.ok)).toBe(true);
      expect((b.hello() as { turnActive: boolean }).turnActive).toBe(false);

      b.send('next turn');
      await tick();
      expect(calls).toHaveLength(2);
    });

    it('shutdown() while runTurn awaits checkAuth() does not spawn a child afterwards', async () => {
      const { host, frames } = makeHost();
      const { spawn, calls } = fakeSpawner();
      const b = createCursorBackend(
        host,
        { requestedSid: null, requestedModel: null, mode: 'agent' },
        { spawn, listModels: noModels },
      );
      b.send('after shutdown');
      await tick();
      expect(calls).toHaveLength(1);
      const authProc = calls[0]!.child;

      b.shutdown();
      closeChild(authProc, 0);
      await tick();

      expect(calls).toHaveLength(1);
      expect(frames.filter((f) => f.t === 'turn-start')).toHaveLength(0);
    });

    it('shutdown() while start() awaits checkAuth() resolves start() without hanging or fetching models', async () => {
      const { host } = makeHost();
      const { spawn, calls } = fakeSpawner();
      let listedModels = false;
      const b = createCursorBackend(
        host,
        { requestedSid: null, requestedModel: null, mode: 'agent' },
        {
          spawn,
          listModels: async () => {
            listedModels = true;
            return { models: [], defaultModel: null };
          },
        },
      );
      let settled = false;
      const done = b.start().then(() => {
        settled = true;
      });
      await tick();
      const authProc = calls[0]!.child;
      b.shutdown();
      closeChild(authProc, 0);
      await Promise.race([done, new Promise((r) => setTimeout(r, 100))]);
      expect(settled).toBe(true);
      expect(listedModels).toBe(false);
    });
  });

  describe('self-titling', () => {
    it('titles a fresh session after its first completed turn, and skips resumed sessions', async () => {
      titleResult = 'Fix login redirect';
      const { b, frames, calls } = await boot();
      b.send('fix the login redirect');
      await tick();
      const turn = calls[1]!.child;
      line(turn, { type: 'system', subtype: 'init', session_id: 'cur-title', model: 'Auto' });
      line(turn, {
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'Patched the callback URL.' }] },
      });
      line(turn, { type: 'result', subtype: 'success', is_error: false, result: 'Patched.' });
      closeChild(turn, 0);
      await tick();
      expect(frames).toContainEqual({ t: 'title', title: 'Fix login redirect' });
      expect(titlePrompts).toHaveLength(1);
      expect(titlePrompts[0]).toContain('fix the login redirect');
      expect(titlePrompts[0]).toContain('Patched the callback URL.');

      titlePrompts.length = 0;
      const resumed = await boot('cur-existing');
      resumed.b.send('more');
      await tick();
      const rTurn = resumed.calls[1]!.child;
      line(rTurn, { type: 'result', subtype: 'success', is_error: false, result: 'ok' });
      closeChild(rTurn, 0);
      await tick();
      expect(resumed.frames.filter((f) => f.t === 'title')).toHaveLength(0);
      expect(titlePrompts).toHaveLength(0);
    });
  });
});
