import type { spawn as nodeSpawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChatEvent } from '@muxpad/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { muxpadTranscriptPath } from '../../chat/TranscriptReader.js';
import type { RunnerFrame } from '../protocol.js';
import {
  createAntigravityBackend,
  parseAgyModels,
  readAgyEvent,
  resolveAgyBin,
} from './antigravity.js';
import type { RunnerHost } from './types.js';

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
  it('takes the conversation id and model out of init', () => {
    expect(
      readAgyEvent({ event: 'init', init: { conversation_id: 'c-1', model: 'gemini-x' } }),
    ).toEqual({ kind: 'init', conversationId: 'c-1', model: 'gemini-x' });
  });

  it('reads a streaming delta and a final whole reply differently', () => {
    expect(
      readAgyEvent({
        event: 'step_update',
        step_update: { step_type: 'agent_response', state: 'ACTIVE', text_delta: 'he' },
      }),
    ).toEqual({ kind: 'text', text: 'he', final: false });
    expect(
      readAgyEvent({
        event: 'step_update',
        step_update: { step_type: 'agent_response', state: 'DONE', text: 'hello' },
      }),
    ).toEqual({ kind: 'text', text: 'hello', final: true });
  });

  it('reads a tool call and its result, including the failure shape', () => {
    expect(
      readAgyEvent({
        event: 'step_update',
        step_update: {
          step_type: 'tool',
          state: 'ACTIVE',
          step_id: 's1',
          tool_name: 'run_command',
          tool_info: { parameters: { cmd: 'ls' } },
        },
      }),
    ).toEqual({ kind: 'tool-start', id: 's1', name: 'run_command', input: { cmd: 'ls' } });
    const done = readAgyEvent({
      event: 'step_update',
      step_update: {
        step_type: 'tool',
        state: 'DONE',
        step_id: 's1',
        tool_name: 'run_command',
        tool_info: { parameters: { cmd: 'ls' }, error: { type: 'E', message: 'boom' } },
      },
    });
    expect(done).toMatchObject({ kind: 'tool-end', id: 's1', ok: false, text: 'boom' });
  });

  it('reads the result, and keeps an ERROR status as an error', () => {
    expect(readAgyEvent({ event: 'result', result: { status: 'SUCCESS' } })).toEqual({
      kind: 'result',
      ok: true,
      error: null,
    });
    expect(
      readAgyEvent({ event: 'result', result: { status: 'ERROR', error: { message: 'nope' } } }),
    ).toEqual({ kind: 'result', ok: false, error: 'nope' });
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
    expect(args.slice(0, 4)).toEqual([
      '-p',
      '--output-format',
      'stream-json',
      '--dangerously-skip-permissions',
    ]);
    // A permission prompt in a spawn-per-turn CLI has nothing to answer it:
    // the turn would hang until the stall watchdog killed it.
    expect(args).not.toContain('--sandbox');
    // The prompt is last, and it is the whole prompt.
    expect(args[args.length - 1]).toContain('hi');
  });

  it('adopts the conversation id and resumes with it next turn', async () => {
    const { b, calls } = await boot();
    b.send('one');
    await tick();
    const first = calls[1]!.child;
    line(first, { event: 'init', init: { conversation_id: 'conv-abc' } });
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
    line(c, { event: 'init', init: { conversation_id: 'c1' } });
    line(c, {
      event: 'step_update',
      step_update: { step_type: 'agent_response', state: 'ACTIVE', text_delta: 'he' },
    });
    line(c, {
      event: 'step_update',
      step_update: { step_type: 'agent_response', state: 'ACTIVE', text_delta: 'llo' },
    });
    line(c, {
      event: 'step_update',
      step_update: { step_type: 'agent_response', state: 'DONE', text: 'hello' },
    });
    line(c, { event: 'result', result: { status: 'SUCCESS' } });
    await tick();
    expect(streamText(frames)).toBe('hello');
    const assistant = readLog('c1').filter((e) => e.kind === 'assistant');
    expect(assistant).toHaveLength(1);
    expect((assistant[0] as { text: string }).text).toBe('hello');
  });

  it('streams a reply that arrives ONLY as a DONE', async () => {
    const { b, frames, calls } = await boot();
    b.send('hi');
    await tick();
    const c = calls[1]!.child;
    line(c, { event: 'init', init: { conversation_id: 'c2' } });
    line(c, {
      event: 'step_update',
      step_update: { step_type: 'agent_response', state: 'DONE', text: 'short' },
    });
    line(c, { event: 'result', result: { status: 'SUCCESS' } });
    await tick();
    expect(streamText(frames)).toBe('short');
  });

  it('ends a failed turn with the archive’s own words', async () => {
    const { b, frames, calls } = await boot();
    b.send('hi');
    await tick();
    const c = calls[1]!.child;
    line(c, { event: 'init', init: { conversation_id: 'c3' } });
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
    expect(calls[2]?.args).toContain('-p');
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
});
