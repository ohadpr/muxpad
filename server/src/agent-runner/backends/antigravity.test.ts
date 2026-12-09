import type { spawn as nodeSpawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChatEvent } from '@muxpad/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { muxpadTranscriptPath } from '../../chat/TranscriptReader.js';
import type { RunnerFrame } from '../protocol.js';
import {
  createAntigravityBackend,
  parseAgyModels,
  readAgyEvent,
  resolveAgyBin,
} from './antigravity.js';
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

/**
 * ── THE SCHEMA IS THE RISK, SO THE SCHEMA IS WHAT IS TESTED ─────────────
 *
 * `agy --output-format stream-json` keys on `event`, not `type`, and nests
 * every payload under a key of the same name. That is one character away from
 * the Cursor backend this was modelled on, and a parser that quietly matches
 * nothing produces a pane that runs, streams no text, and ends every turn
 * looking successful. So the line reader is a pure function and every branch
 * is exercised here without a process.
 */
interface FakeChild extends EventEmitter {
  stdout: EventEmitter;
  stderr: EventEmitter;
  kill: () => void;
  killed: boolean;
}
function fakeSpawner() {
  const calls: { bin: string; args: string[]; child: FakeChild }[] = [];
  const spawn = ((bin: string, args: string[]) => {
    const child = new EventEmitter() as FakeChild;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.killed = false;
    child.kill = () => {
      child.killed = true;
    };
    calls.push({ bin, args: args ?? [], child });
    return child;
  }) as unknown as typeof nodeSpawn;
  return { spawn, calls };
}
const line = (c: FakeChild, obj: unknown) =>
  c.stdout.emit('data', Buffer.from(`${JSON.stringify(obj)}\n`));
const tick = () => new Promise((r) => setTimeout(r, 0));
const noModels = async () => ({ models: [], defaultModel: null });
function makeHost() {
  const frames: RunnerFrame[] = [];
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
function readLog(sid: string): ChatEvent[] {
  const p = muxpadTranscriptPath(sid);
  if (!existsSync(p)) return [];
  return readFileSync(p, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as ChatEvent);
}
const streamText = (frames: RunnerFrame[]) =>
  frames
    .filter((f): f is RunnerFrame & { t: 'stream'; delta: string } => f.t === 'stream')
    .map((f) => f.delta)
    .join('');

describe('readAgyEvent', () => {
  it('takes the conversation id off the EVENT, where agy actually puts it', () => {
    // VERBATIM from agy 1.5.23. The published docs put the id inside `init`;
    // it is at the top level. Reading the doc's way adopts no id, so every
    // turn starts a new conversation and the pane has no memory — which is
    // invisible until somebody notices the agent has forgotten the thread.
    expect(
      readAgyEvent({
        event: 'init',
        conversation_id: 'a15067e5-6a77-404f-b67d-b11ecfaf6d5a',
        init: { cwd: '/tmp', tools: [], permission_mode: 'always-proceed' },
      }),
    ).toEqual({
      kind: 'init',
      conversationId: 'a15067e5-6a77-404f-b67d-b11ecfaf6d5a',
      model: null,
    });
  });

  it('still reads an id nested in init, if a later build moves it back', () => {
    expect(
      readAgyEvent({ event: 'init', init: { conversation_id: 'c-1', model: 'gemini-x' } }),
    ).toEqual({ kind: 'init', conversationId: 'c-1', model: 'gemini-x' });
  });

  it('reads the DONE as the LAST delta, not as the whole reply', () => {
    // Measured: the DONE for an agent_response carries `text_delta`, usually
    // just "\n". The docs say it carries the whole reply. Believing them
    // drops the tail of every answer.
    expect(
      readAgyEvent({
        event: 'step_update',
        step_update: { step_type: 'agent_response', state: 'ACTIVE', text_delta: 'hello from a' },
      }),
    ).toEqual({ kind: 'text', text: 'hello from a', final: false });
    expect(
      readAgyEvent({
        event: 'step_update',
        step_update: { step_type: 'agent_response', state: 'DONE', text_delta: '\n' },
      }),
    ).toEqual({ kind: 'text', text: '\n', final: true });
  });

  it('reads a tool call and its result — shape taken verbatim from agy', () => {
    const start = readAgyEvent({
      event: 'step_update',
      step_update: {
        conversation_id: '4f4d813b',
        step_index: 2,
        state: 'ACTIVE',
        step_type: 'tool',
        tool_name: 'run_command',
        tool_info: { name: 'run_command', parameters: { CommandLine: 'echo probe-ok' } },
      },
    });
    expect(start).toEqual({
      kind: 'tool-start',
      // `step_index` pairs the ACTIVE with its DONE. Keying on the tool NAME
      // would merge two concurrent calls to the same tool into one row.
      id: 'step-2',
      name: 'run_command',
      input: { CommandLine: 'echo probe-ok' },
    });
    const done = readAgyEvent({
      event: 'step_update',
      step_update: {
        step_index: 2,
        state: 'DONE',
        step_type: 'tool',
        tool_name: 'run_command',
        tool_info: { name: 'run_command', parameters: {}, output: 'Command output:\nprobe-ok' },
      },
    });
    expect(done).toMatchObject({ kind: 'tool-end', id: 'step-2', ok: true });
    expect((done as { text: string }).text).toContain('probe-ok');
  });

  it('reports a failed tool with the error message, not the output', () => {
    const done = readAgyEvent({
      event: 'step_update',
      step_update: {
        step_index: 3,
        state: 'DONE',
        step_type: 'tool',
        tool_name: 'run_command',
        tool_info: { parameters: {}, error: { type: 'E', message: 'boom' } },
      },
    });
    expect(done).toMatchObject({ kind: 'tool-end', ok: false, text: 'boom' });
  });

  it('reads the result, and keeps an ERROR status as an error', () => {
    expect(
      readAgyEvent({
        event: 'result',
        result: { status: 'SUCCESS', response: 'hello from antigravity\n' },
      }),
    ).toEqual({
      kind: 'result',
      ok: true,
      error: null,
      // The full reply, and the only place it exists when a turn streamed
      // nothing at all.
      response: 'hello from antigravity\n',
    });
    expect(
      readAgyEvent({ event: 'result', result: { status: 'ERROR', error: { message: 'nope' } } }),
    ).toMatchObject({ kind: 'result', ok: false, error: 'nope' });
  });

  it('ignores the step types that are not ours to render', () => {
    for (const step_type of ['user_input', 'checkpoint', 'something_new']) {
      expect(readAgyEvent({ event: 'step_update', step_update: { step_type } })).toEqual({
        kind: 'ignore',
      });
    }
    // And a Cursor-shaped line, which is the mistake this schema invites.
    expect(readAgyEvent({ type: 'assistant', message: { content: [] } })).toEqual({
      kind: 'ignore',
    });
  });
});

describe('resolveAgyBin', () => {
  it('prefers the installer’s own location over PATH', () => {
    // `~/.local/bin` is on an interactive shell's PATH and routinely NOT on a
    // launchd-started runner's, so "it works in my terminal" is exactly the
    // report this prevents.
    expect(resolveAgyBin({ HOME: '/u/ohad' } as NodeJS.ProcessEnv, () => true)).toBe(
      '/u/ohad/.local/bin/agy',
    );
    expect(resolveAgyBin({ HOME: '/u/ohad' } as NodeJS.ProcessEnv, () => false)).toBe('agy');
  });

  it('an explicit override wins over both', () => {
    expect(
      resolveAgyBin(
        { HOME: '/u/ohad', MUXPAD_AGY_BIN: '/opt/agy' } as NodeJS.ProcessEnv,
        () => true,
      ),
    ).toBe('/opt/agy');
  });
});

describe('parseAgyModels', () => {
  it('reads a JSON listing', () => {
    expect(
      parseAgyModels('[{"id":"gemini-3-pro","display_name":"Gemini 3 Pro","default":true}]'),
    ).toEqual({
      models: [{ value: 'gemini-3-pro', displayName: 'Gemini 3 Pro' }],
      defaultModel: 'gemini-3-pro',
    });
  });

  it('reads a plain listing and finds the default', () => {
    const out = parseAgyModels(
      'Available models:\ngemini-3-pro - Gemini 3 Pro (default)\nfast - Fast',
    );
    expect(out.models).toEqual([
      { value: 'gemini-3-pro', displayName: 'Gemini 3 Pro' },
      { value: 'fast', displayName: 'Fast' },
    ]);
    expect(out.defaultModel).toBe('gemini-3-pro');
  });

  it('returns nothing rather than guessing at output it cannot read', () => {
    expect(parseAgyModels('')).toEqual({ models: [], defaultModel: null });
    expect(parseAgyModels('{bad json')).toEqual({ models: [], defaultModel: null });
  });
});

describe('antigravity backend', () => {
  let dataDir: string;
  let prev: string | undefined;
  beforeEach(() => {
    titleResult = null;
    titlePrompts.length = 0;
    dataDir = mkdtempSync(join(tmpdir(), 'agy-'));
    prev = process.env.MUXPAD_DATA_DIR;
    process.env.MUXPAD_DATA_DIR = dataDir;
  });
  afterEach(() => {
    // biome-ignore lint/performance/noDelete: restoring an env var
    if (prev === undefined) delete process.env.MUXPAD_DATA_DIR;
    else process.env.MUXPAD_DATA_DIR = prev;
    rmSync(dataDir, { recursive: true, force: true });
  });

  async function boot(requestedSid: string | null = null) {
    const { host, frames, logs } = makeHost();
    const { spawn, calls } = fakeSpawner();
    const b = createAntigravityBackend(
      host,
      { requestedSid, requestedModel: null, mode: 'agent' },
      { spawn, listModels: noModels, bin: 'agy' },
    );
    b.start();
    await tick();
    calls[0]?.child.emit('close', 0); // `agy --version` exits 0
    await tick();
    return { b, frames, logs, calls };
  }

  it('runs a turn in print mode with no sandbox and no permission prompt', async () => {
    const { b, calls } = await boot();
    b.send('hi');
    await tick();
    const args = calls[1]?.args ?? [];
    // ── `-p` TAKES THE NEXT ARGUMENT ──────────────────────────────────
    // `agy -p --output-format stream-json …` is ACCEPTED and spends the turn
    // on the wrong prompt — agy's own words: `-p took "--output-format" as
    // its prompt, so the intended prompt was left as an argument and
    // ignored`. Silent, and on every message. So flags first, prompt last
    // and attached with `=`, which is the form that error asks for.
    expect(args.slice(0, 3)).toEqual([
      '--output-format',
      'stream-json',
      '--dangerously-skip-permissions',
    ]);
    expect(args).not.toContain('-p');
    expect(args[args.length - 1]).toMatch(/^-p=/);
    expect(args[args.length - 1]).toContain('hi');
    // A permission prompt in a spawn-per-turn CLI has nothing to answer it:
    // the turn would hang until the stall watchdog killed it.
    expect(args).not.toContain('--sandbox');
  });

  it('adopts the conversation id and resumes with it next turn', async () => {
    const { b, calls } = await boot();
    b.send('one');
    await tick();
    const first = calls[1]!.child;
    line(first, { event: 'init', conversation_id: 'conv-abc', init: {} });
    line(first, { event: 'result', result: { status: 'SUCCESS', conversation_id: 'conv-abc' } });
    await tick();
    b.send('two');
    await tick();
    const args = calls[2]?.args ?? [];
    expect(args).toContain('--conversation');
    expect(args[args.indexOf('--conversation') + 1]).toBe('conv-abc');
  });

  it('SAYS A SHORT REPLY ONCE, not twice', async () => {
    // The DONE event carries the whole reply and the ACTIVE events already
    // streamed most of it. Appending both is how every short answer ends up
    // on screen twice — the single most likely way to get this wrong.
    const { b, frames, calls } = await boot();
    b.send('hi');
    await tick();
    const c = calls[1]!.child;
    line(c, { event: 'init', conversation_id: 'c1', init: {} });
    const say = (state: string, text_delta: string) =>
      line(c, {
        event: 'step_update',
        step_update: { step_type: 'agent_response', state, text_delta },
      });
    // Verbatim from a real turn: two ACTIVE deltas, then a DONE carrying
    // "\n". Treating the DONE as the whole reply drops that newline;
    // treating it as a repeat and skipping it drops it too.
    say('ACTIVE', 'hello from a');
    say('ACTIVE', 'ntigravity');
    say('DONE', '\n');
    line(c, {
      event: 'result',
      result: { status: 'SUCCESS', response: 'hello from antigravity\n' },
    });
    await tick();
    expect(streamText(frames)).toBe('hello from antigravity\n');
    // ONE transcript entry, written at the result from everything that
    // arrived — not one per delta, and not two.
    const assistant = readLog('c1').filter((e) => e.kind === 'assistant');
    expect(assistant).toHaveLength(1);
    expect((assistant[0] as { text: string }).text).toBe('hello from antigravity\n');
  });

  it('speaks a turn that streamed NOTHING, from result.response', async () => {
    const { b, frames, calls } = await boot();
    b.send('hi');
    await tick();
    const c = calls[1]!.child;
    line(c, { event: 'init', conversation_id: 'c2', init: {} });
    // A tool-only turn, or a reply short enough that agy sent no deltas.
    // `result.response` is the only place the words exist; without this the
    // chat shows an empty bubble above a successful turn.
    line(c, { event: 'result', result: { status: 'SUCCESS', response: 'short' } });
    await tick();
    expect(streamText(frames)).toBe('short');
    expect(readLog('c2').filter((e) => e.kind === 'assistant')).toHaveLength(1);
  });

  it('ends a failed turn with the archive’s own words', async () => {
    const { b, frames, calls } = await boot();
    b.send('hi');
    await tick();
    const c = calls[1]!.child;
    line(c, { event: 'init', conversation_id: 'c3', init: {} });
    line(c, {
      event: 'result',
      result: { status: 'ERROR', error: { message: 'quota exhausted' } },
    });
    await tick();
    const done = frames.find((f) => f.t === 'turn-done') as { ok: boolean; error?: string };
    expect(done.ok).toBe(false);
    expect(done.error).toBe('quota exhausted');
  });

  it('says so, once, when agy is not installed — and does not spawn a turn', async () => {
    const { host, frames } = makeHost();
    const { spawn, calls } = fakeSpawner();
    const b = createAntigravityBackend(
      host,
      { requestedSid: null, requestedModel: null, mode: 'agent' },
      { spawn, listModels: noModels, bin: 'agy' },
    );
    b.start();
    await tick();
    calls[0]?.child.emit('error', new Error('ENOENT'));
    await tick();
    b.send('hi');
    await tick();
    // IT PROBES AGAIN, and that is deliberate: the fix for "not installed" is
    // to install it, and re-checking here means the next message works
    // without respawning the pane. So the send costs one more `--version`.
    calls[1]?.child.emit('error', new Error('ENOENT'));
    await tick();
    const done = frames.find((f) => f.t === 'turn-done') as { ok: boolean; error?: string };
    expect(done.ok).toBe(false);
    expect(done.error).toContain('install.sh');
    // Two probes and NO turn: nothing was spawned with a prompt.
    expect(calls).toHaveLength(2);
    expect(calls.every((c) => c.args[0] === '--version')).toBe(true);
  });

  it('starts working the moment agy appears, with no respawn', async () => {
    const { host, frames } = makeHost();
    const { spawn, calls } = fakeSpawner();
    const b = createAntigravityBackend(
      host,
      { requestedSid: null, requestedModel: null, mode: 'agent' },
      { spawn, listModels: noModels, bin: 'agy' },
    );
    b.start();
    await tick();
    calls[0]?.child.emit('error', new Error('ENOENT')); // not installed at launch
    await tick();
    b.send('hi');
    await tick();
    calls[1]?.child.emit('close', 0); // …installed by the time it is asked
    await tick();
    expect(calls[2]?.args.some((a) => a.startsWith('-p='))).toBe(true);
    expect(frames.some((f) => f.t === 'turn-start')).toBe(true);
  });

  it('declines Chat mode out loud rather than wearing the label', async () => {
    const { host, logs } = makeHost();
    const { spawn } = fakeSpawner();
    createAntigravityBackend(
      host,
      { requestedSid: null, requestedModel: null, mode: 'chat' },
      { spawn, listModels: noModels, bin: 'agy' },
    );
    expect(logs.join('\n')).toContain('chat mode is Claude-only');
  });

  it('titles a fresh session after its first completed turn, and skips resumed sessions', async () => {
    titleResult = 'Deploy checklist review';
    const { b, frames, calls } = await boot();
    b.send('check the deploy checklist');
    await tick();
    const turn = calls[1]!.child;
    line(turn, { event: 'init', conversation_id: 'conv-title', init: {} });
    line(turn, {
      event: 'result',
      result: { status: 'SUCCESS', conversation_id: 'conv-title', response: 'All checks green.' },
    });
    turn.emit('close', 0);
    await tick();
    expect(frames).toContainEqual({ t: 'title', title: 'Deploy checklist review' });
    expect(titlePrompts).toHaveLength(1);
    expect(titlePrompts[0]).toContain('check the deploy checklist');
    expect(titlePrompts[0]).toContain('All checks green.');

    titlePrompts.length = 0;
    const resumed = await boot('conv-existing');
    resumed.b.send('anything else');
    await tick();
    const rTurn = resumed.calls[1]!.child;
    line(rTurn, {
      event: 'result',
      result: { status: 'SUCCESS', conversation_id: 'conv-existing', response: 'Nope.' },
    });
    rTurn.emit('close', 0);
    await tick();
    expect(resumed.frames.filter((f) => f.t === 'title')).toHaveLength(0);
    expect(titlePrompts).toHaveLength(0);
  });
});

/**
 * ── THE REAL OUTPUT, KEPT ────────────────────────────────────────────────
 *
 * Captured from `agy models` (1.5.23) on the machine this was built for. It
 * is TAB-separated, with a "Fetching…" line in front — and the first parser
 * written from the docs matched neither, so it returned an empty list and the
 * picker would have offered only "Default" with four real models on screen in
 * a terminal. Pinned verbatim, because that is the only way this stays true.
 */
describe('parseAgyModels, against what agy actually prints', () => {
  const REAL = [
    'Fetching available models...',
    'gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)',
    'gemini-4-hydrogen-xhigh\tGemini 4 Hydrogen (XHigh)',
    'gemini-4-hydrogen-medium\tGemini 4 Hydrogen (Medium)',
    'gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)',
  ].join('\n');

  it('reads every model, and drops the status line', () => {
    const { models, defaultModel } = parseAgyModels(REAL);
    expect(models).toEqual([
      { value: 'gemini-4-hydrogen-high', displayName: 'Gemini 4 Hydrogen (High)' },
      { value: 'gemini-4-hydrogen-xhigh', displayName: 'Gemini 4 Hydrogen (XHigh)' },
      { value: 'gemini-4-hydrogen-medium', displayName: 'Gemini 4 Hydrogen (Medium)' },
      { value: 'gemini-4-hydrogen-low', displayName: 'Gemini 4 Hydrogen (Low)' },
    ]);
    // agy marks no default in this output, and inventing one would pin a
    // model muxpad chose rather than letting agy pick its own.
    expect(defaultModel).toBeNull();
  });
});

/**
 * ── A CONVERSATION agy HAS PRUNED MUST NOT STRAND THE PANE ──────────────
 *
 * Measured against agy 1.5.23: `--conversation <unknown-uuid>` emits NO
 * `init` and one `result` with status ERROR and
 * `conversation "…" not found`, then exits 0.
 *
 * The close-handler fallback cannot catch that — the result has already
 * ended the turn — so without this a pane whose conversation was pruned
 * fails EVERY turn, forever, with nothing able to recover it. The same
 * aged-out-session case the cursor backend handles, arriving by a different
 * door.
 */
describe('a resume into a conversation that is gone', () => {
  let dataDir: string;
  let prev: string | undefined;
  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'agy-gone-'));
    prev = process.env.MUXPAD_DATA_DIR;
    process.env.MUXPAD_DATA_DIR = dataDir;
  });
  afterEach(() => {
    // biome-ignore lint/performance/noDelete: restoring an env var
    if (prev === undefined) delete process.env.MUXPAD_DATA_DIR;
    else process.env.MUXPAD_DATA_DIR = prev;
    rmSync(dataDir, { recursive: true, force: true });
  });

  async function bootResuming(sid: string) {
    const { host, frames, logs } = makeHost();
    const { spawn, calls } = fakeSpawner();
    const b = createAntigravityBackend(
      host,
      { requestedSid: sid, requestedModel: null, mode: 'agent' },
      { spawn, listModels: noModels, bin: 'agy' },
    );
    b.start();
    await tick();
    calls[0]?.child.emit('close', 0);
    await tick();
    return { b, frames, logs, calls };
  }

  it('starts a fresh one instead of failing the turn', async () => {
    const { b, frames, calls } = await bootResuming('dead-conversation');
    b.send('hello');
    await tick();
    expect(calls[1]?.args).toContain('--conversation');
    // The verbatim shape agy answers with.
    line(calls[1]!.child, {
      event: 'result',
      result: {
        conversation_id: 'dead-conversation',
        status: 'ERROR',
        response: '',
        error: 'conversation "dead-conversation" not found',
      },
    });
    await tick();
    // A SECOND spawn, with no --conversation, carrying the same prompt.
    expect(calls).toHaveLength(3);
    expect(calls[2]?.args).not.toContain('--conversation');
    expect(calls[2]?.args[calls[2]!.args.length - 1]).toContain('hello');
    // And the turn has NOT been reported as failed in the meantime.
    expect(frames.filter((f) => f.t === 'turn-done')).toHaveLength(0);
  });

  it('the superseded child’s close does not end the new turn', async () => {
    // The old process exits after being killed, and its `close` lands after
    // the replacement has started. Without an identity check it finishes the
    // turn out from under the spawn that is actually running.
    const { b, frames, calls } = await bootResuming('dead-conversation');
    b.send('hello');
    await tick();
    line(calls[1]!.child, {
      event: 'result',
      result: { status: 'ERROR', error: 'conversation "x" not found' },
    });
    await tick();
    calls[1]?.child.emit('close', 0); // the superseded one, late
    await tick();
    expect(frames.filter((f) => f.t === 'turn-done')).toHaveLength(0);
    // …and the live one still finishes the turn normally.
    line(calls[2]!.child, { event: 'init', conversation_id: 'fresh-1', init: {} });
    line(calls[2]!.child, { event: 'result', result: { status: 'SUCCESS', response: 'hi' } });
    await tick();
    const done = frames.filter((f) => f.t === 'turn-done');
    expect(done).toHaveLength(1);
    expect((done[0] as { ok: boolean }).ok).toBe(true);
  });

  it('gives up after ONE retry, and the second failure reaches the user', async () => {
    const { b, frames, calls } = await bootResuming('dead-conversation');
    b.send('hello');
    await tick();
    line(calls[1]!.child, {
      event: 'result',
      result: { status: 'ERROR', error: 'conversation "x" not found' },
    });
    await tick();
    // The fresh one fails too. That is a real error, not a stale id, so it
    // must END the turn rather than respawn again — a retry loop here would
    // spend the user's quota on a wall.
    line(calls[2]!.child, { event: 'result', result: { status: 'ERROR', error: 'quota' } });
    await tick();
    expect(calls).toHaveLength(3);
    const done = frames.filter((f) => f.t === 'turn-done');
    expect(done).toHaveLength(1);
    expect(done[0]).toMatchObject({ ok: false, error: 'quota' });
  });
});

/**
 * ── THE RULES HAVE TO ACTUALLY ARRIVE ───────────────────────────────────
 *
 * This is the invariant with a body count. A four-day-old codex pane was
 * measured at 2,392 turns and 6.5 MB of transcript containing ZERO
 * occurrences of the instruction block, because "a resume already carries it
 * in-thread" is true on day one and false forever after. That pane then DM'd
 * a colleague on Slack as a bot, unapproved, with a token it read off disk —
 * three things the instructions forbid in as many words.
 *
 * Antigravity is the third backend with no system prompt, so it inherits the
 * same arrangement and the same way of getting it wrong. These assert the
 * arrangement from OUTSIDE: what is in the argv agy is handed.
 */
describe('muxpad’s instructions reach agy', () => {
  let dataDir: string;
  let prev: string | undefined;
  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'agy-rules-'));
    prev = process.env.MUXPAD_DATA_DIR;
    process.env.MUXPAD_DATA_DIR = dataDir;
  });
  afterEach(() => {
    // biome-ignore lint/performance/noDelete: restoring an env var
    if (prev === undefined) delete process.env.MUXPAD_DATA_DIR;
    else process.env.MUXPAD_DATA_DIR = prev;
    rmSync(dataDir, { recursive: true, force: true });
  });

  const promptOf = (args: string[]) => {
    const last = args[args.length - 1] ?? '';
    return last.startsWith('-p=') ? last.slice(3) : last;
  };

  async function boot() {
    const { host, frames } = makeHost();
    const { spawn, calls } = fakeSpawner();
    const b = createAntigravityBackend(
      host,
      { requestedSid: null, requestedModel: null, mode: 'agent' },
      { spawn, listModels: noModels, bin: 'agy' },
    );
    b.start();
    await tick();
    calls[0]?.child.emit('close', 0);
    await tick();
    return { b, frames, calls };
  }

  it('wraps them in the delimiter, on the very first turn', async () => {
    const { b, calls } = await boot();
    b.send('do a thing');
    await tick();
    const p = promptOf(calls[1]?.args ?? []);
    expect(p).toContain('<muxpad-instructions>');
    expect(p).toContain('</muxpad-instructions>');
    // The user's own words survive, after the block rather than inside it.
    expect(p.endsWith('do a thing')).toBe(true);
  });

  it('keeps sending the standing rules on EVERY turn after it', async () => {
    const { b, calls } = await boot();
    b.send('one');
    await tick();
    const c = calls[1]!.child;
    line(c, { event: 'init', conversation_id: 'c-rules', init: {} });
    line(c, { event: 'result', result: { status: 'SUCCESS', response: 'ok' } });
    await tick();
    b.send('two');
    await tick();
    const p = promptOf(calls[2]?.args ?? []);
    // Still wrapped, still present — this is the half codex lost.
    expect(p).toContain('<muxpad-instructions>');
    expect(p).toContain("muxpad's standing rules");
    expect(p.endsWith('two')).toBe(true);
  });

  it('a resumed RUNNER gets the whole document back on its first turn', async () => {
    // Keyed on the process, not the session: a long conversation may have
    // compacted the document away, and a pane start is the cheap observable
    // edge at which to put it back.
    const { host } = makeHost();
    const { spawn, calls } = fakeSpawner();
    const b = createAntigravityBackend(
      host,
      { requestedSid: 'existing-conv', requestedModel: null, mode: 'agent' },
      { spawn, listModels: noModels, bin: 'agy' },
    );
    b.start();
    await tick();
    calls[0]?.child.emit('close', 0);
    await tick();
    b.send('after a restart');
    await tick();
    const args = calls[1]?.args ?? [];
    expect(args).toContain('--conversation');
    expect(promptOf(args)).toContain('<muxpad-instructions>');
  });
});

/**
 * ── A TURN THAT PRODUCED NOTHING IS NOT A SUCCESSFUL TURN ───────────────
 *
 * Measured, on five review agents at once: agy hit
 * `RESOURCE_EXHAUSTED (code 429): Individual quota reached` part-way through
 * and stopped. One of the five printed it on stderr; four printed nothing at
 * all and exited 0. The backend read `code === 0` as success, so all five
 * reported a successful empty turn — and the only account anyone got of a
 * hard quota wall was "this worker produced no assistant messages".
 *
 * A print-mode run that is going to succeed ALWAYS emits `result`; it
 * carries the status and the whole response. So its ABSENCE is the failure,
 * and the exit code is evidence of nothing — a dead conversation exits 0 as
 * well.
 */
describe('a turn that ends without a result', () => {
  let dataDir: string;
  let prev: string | undefined;
  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'agy-noresult-'));
    prev = process.env.MUXPAD_DATA_DIR;
    process.env.MUXPAD_DATA_DIR = dataDir;
  });
  afterEach(() => {
    // biome-ignore lint/performance/noDelete: restoring an env var
    if (prev === undefined) delete process.env.MUXPAD_DATA_DIR;
    else process.env.MUXPAD_DATA_DIR = prev;
    rmSync(dataDir, { recursive: true, force: true });
  });

  async function boot() {
    const { host, frames } = makeHost();
    const { spawn, calls } = fakeSpawner();
    const b = createAntigravityBackend(
      host,
      { requestedSid: null, requestedModel: null, mode: 'agent' },
      { spawn, listModels: noModels, bin: 'agy' },
    );
    b.start();
    await tick();
    calls[0]?.child.emit('close', 0);
    await tick();
    return { b, frames, calls };
  }

  it('FAILS even on exit 0 — four of the five died exactly this way', async () => {
    const { b, frames, calls } = await boot();
    b.send('review the repo');
    await tick();
    const c = calls[1]!.child;
    line(c, { event: 'init', conversation_id: 'c-quota', init: {} });
    line(c, {
      event: 'step_update',
      step_update: { step_type: 'tool', state: 'DONE', step_index: 1, tool_name: 'read_file' },
    });
    c.emit('close', 0); // …and simply stops. No result.
    await tick();
    const done = frames.find((f) => f.t === 'turn-done') as { ok: boolean; error?: string };
    expect(done.ok).toBe(false);
    expect(done.error).toContain('without finishing the turn');
  });

  it('hands back what agy said on stderr, which is the only diagnosis there is', async () => {
    const { b, frames, calls } = await boot();
    b.send('review the repo');
    await tick();
    const c = calls[1]!.child;
    line(c, { event: 'init', conversation_id: 'c-quota2', init: {} });
    c.stderr.emit(
      'data',
      Buffer.from(
        'AGY_ERROR: {"short_error":"RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 162h31m1s."}',
      ),
    );
    c.emit('close', 0);
    await tick();
    const done = frames.find((f) => f.t === 'turn-done') as { ok: boolean; error?: string };
    expect(done.ok).toBe(false);
    // The useful half sits past the first 300 characters of that payload,
    // which is why the tail is 600.
    expect(done.error).toContain('Individual quota reached');
    expect(done.error).toContain('Resets in');
  });

  it('a deliberate Stop is still a clean finish, not this', async () => {
    // Interrupt sets `interrupted`, and the close handler answers that first
    // — otherwise every Stop would be reported to the user as a failure.
    const { b, frames, calls } = await boot();
    b.send('long job');
    await tick();
    const c = calls[1]!.child;
    line(c, { event: 'init', conversation_id: 'c-stop', init: {} });
    b.stop();
    c.emit('close', 0);
    await tick();
    const done = frames.find((f) => f.t === 'turn-done') as { ok: boolean };
    expect(done.ok).toBe(true);
  });

  describe('stop and shutdown during preflight checkBin()', () => {
    it('stop() while runTurn awaits checkBin() ends the turn cleanly without crashing or spawning', async () => {
      const { host, frames } = makeHost();
      const { spawn, calls } = fakeSpawner();
      const b = createAntigravityBackend(
        host,
        { requestedSid: null, requestedModel: null, mode: 'agent' },
        { spawn, listModels: noModels, bin: 'agy' },
      );
      b.send('cancel me');
      await tick();
      expect(calls).toHaveLength(1);
      const binProc = calls[0]!.child;

      b.stop();
      binProc.emit('close', 0);
      await tick();

      expect(calls).toHaveLength(1);
      expect(frames.some((f) => f.t === 'turn-done' && f.ok)).toBe(true);
      expect((b.hello() as { turnActive: boolean }).turnActive).toBe(false);

      b.send('next turn');
      await tick();
      expect(calls).toHaveLength(2);
    });

    it('shutdown() while runTurn awaits checkBin() does not spawn a child afterwards', async () => {
      const { host, frames } = makeHost();
      const { spawn, calls } = fakeSpawner();
      const b = createAntigravityBackend(
        host,
        { requestedSid: null, requestedModel: null, mode: 'agent' },
        { spawn, listModels: noModels, bin: 'agy' },
      );
      b.send('after shutdown');
      await tick();
      expect(calls).toHaveLength(1);
      const binProc = calls[0]!.child;

      b.shutdown();
      binProc.emit('close', 0);
      await tick();

      expect(calls).toHaveLength(1);
      expect(frames.filter((f) => f.t === 'turn-start')).toHaveLength(0);
    });

    it('shutdown() while start() awaits checkBin() resolves start() without hanging or fetching models', async () => {
      const { host } = makeHost();
      const { spawn, calls } = fakeSpawner();
      let listedModels = false;
      const b = createAntigravityBackend(
        host,
        { requestedSid: null, requestedModel: null, mode: 'agent' },
        {
          spawn,
          listModels: async () => {
            listedModels = true;
            return { models: [], defaultModel: null };
          },
          bin: 'agy',
        },
      );
      let settled = false;
      const done = b.start().then(() => {
        settled = true;
      });
      await tick();
      const binProc = calls[0]!.child;
      b.shutdown();
      binProc.emit('close', 0);
      await Promise.race([done, new Promise((r) => setTimeout(r, 100))]);
      expect(settled).toBe(true);
      expect(listedModels).toBe(false);
    });
  });
});

/**
 * ── A RUNNING TOOL IS NOT A STALLED CLI ──────────────────────────────────
 *
 * `agy` emits nothing for the whole duration of a tool call. The quiet-period
 * watchdog counted that as a dead CLI and killed the turn at exactly 180s —
 * measured on a worker asked to time this repo's builds and suites, which did
 * the obvious thing and shelled out. muxpad then had no assistant message to
 * summarise, so the chat that dispatched it was told the worker "never ran".
 *
 * Any task that touches an install, a build, or the server serial project
 * (measured 360–560s) is unreachable under a three-minute silence rule.
 */
describe('the stall watchdog and a tool that takes its time', () => {
  async function bootForStall() {
    const { host, frames, logs } = makeHost();
    const { spawn, calls } = fakeSpawner();
    const b = createAntigravityBackend(
      host,
      { requestedSid: null, requestedModel: null, mode: 'agent' },
      { spawn, listModels: noModels, bin: 'agy' },
    );
    b.start();
    await vi.advanceTimersByTimeAsync(0);
    calls[0]?.child.emit('close', 0);
    await vi.advanceTimersByTimeAsync(0);
    return { b, frames, logs, calls };
  }

  it('does not kill a turn while a tool call is in flight', async () => {
    vi.useFakeTimers();
    try {
      const { b, frames, logs, calls } = await bootForStall();
      b.send('measure the suites');
      await vi.advanceTimersByTimeAsync(0);
      const child = calls[calls.length - 1]?.child;
      if (!child) throw new Error('no spawn');
      line(child, {
        event: 'step_update',
        step_update: {
          step_type: 'tool',
          state: 'ACTIVE',
          step_index: 1,
          tool_name: 'run_command',
        },
      });
      await vi.advanceTimersByTimeAsync(0);
      // Well past the idle budget, and silent throughout — which is exactly
      // what a long command looks like from here.
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(frames.some((f) => f.t === 'turn-done')).toBe(false);
      expect(logs.join('\n')).not.toContain('silent for');
    } finally {
      vi.useRealTimers();
    }
  });

  it('survives agy running its OWN sub-agents, which emit no tool event', async () => {
    // The case the tool budget did not cover. `agy` dispatches sub-agents of
    // its own and goes silent while they work — no `tool-start`, so nothing is
    // "in flight" — and a worker was killed at exactly 180s mid-sentence,
    // right after saying it had dispatched four of them and was waiting.
    vi.useFakeTimers();
    try {
      const { b, frames, logs, calls } = await bootForStall();
      b.send('audit four areas');
      await vi.advanceTimersByTimeAsync(0);
      const child = calls[calls.length - 1]?.child;
      if (!child) throw new Error('no spawn');
      line(child, {
        event: 'step_update',
        step_update: { step_type: 'agent_response', state: 'ACTIVE', text_delta: 'dispatched…' },
      });
      await vi.advanceTimersByTimeAsync(0);
      // Four minutes of silence with NOTHING in flight: once fatal, now fine.
      await vi.advanceTimersByTimeAsync(4 * 60_000);
      expect(logs.join('\n')).not.toContain('silent for');
      expect(frames.some((f) => f.t === 'turn-done')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('still catches a CLI that goes quiet BETWEEN tools, on the short budget', async () => {
    vi.useFakeTimers();
    try {
      const { b, frames, logs, calls } = await bootForStall();
      b.send('do a thing');
      await vi.advanceTimersByTimeAsync(0);
      const child = calls[calls.length - 1]?.child;
      if (!child) throw new Error('no spawn');
      for (const state of ['ACTIVE', 'DONE'])
        line(child, {
          event: 'step_update',
          step_update: { step_type: 'tool', state, step_index: 1, tool_name: 'read_file' },
        });
      await vi.advanceTimersByTimeAsync(0);
      // The tool ended, so silence is judged on the idle budget again.
      await vi.advanceTimersByTimeAsync(10 * 60_000 + 1_000);
      expect(logs.join('\n')).toContain('silent for');
      expect(frames.some((f) => f.t === 'turn-done')).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
