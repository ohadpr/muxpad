import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChatEvent } from '@muxpad/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { muxpadTranscriptPath } from '../../chat/TranscriptReader.js';
import type { RunnerFrame } from '../protocol.js';
import type { AppServerClient, AppServerClientOptions } from './codex-app-client.js';
import { createCodexAppBackend } from './codex-app.js';
import type { RunnerHost } from './types.js';

// A fresh session self-titles through a real haiku call; never from a test.
vi.mock('../../claude-accounts/completion.js', () => ({
  accountCompletion: async function* () {
    // yields nothing: no title
  },
}));

/**
 * A FAKE APP-SERVER, speaking the real protocol.
 *
 * It answers requests the way codex does — `thread/start` returns a thread,
 * `turn/start` returns immediately and the TURN ends later on a notification —
 * because the ordering is the thing most likely to be got wrong: a backend
 * that finished the turn when `turn/start` resolved would look right in every
 * test that only counts frames.
 */
function fakeServer(opts?: { resumeFails?: boolean }) {
  const sent: Array<{ method: string; params: unknown }> = [];
  let onNotification: AppServerClientOptions['onNotification'] = () => {};
  let onServerRequest: AppServerClientOptions['onServerRequest'] = async () => ({});
  let onExit: AppServerClientOptions['onExit'] = () => {};
  let alive = true;
  let closes = 0;
  const createClient = (o: AppServerClientOptions): AppServerClient => {
    onNotification = o.onNotification;
    onServerRequest = o.onServerRequest;
    onExit = o.onExit;
    alive = true;
    return {
      request: async <T>(method: string, params?: unknown): Promise<T> => {
        sent.push({ method, params });
        if (method === 'thread/resume') {
          if (opts?.resumeFails) throw new Error('no such thread');
          return { thread: { id: 'thread-resumed' } } as T;
        }
        if (method === 'thread/start') return { thread: { id: 'thread-new' } } as T;
        return {} as T;
      },
      notify: (method: string, params?: unknown) => void sent.push({ method, params }),
      close: () => {
        closes++;
        alive = false;
      },
      alive: () => alive,
    };
  };
  return {
    createClient,
    sent,
    methods: () => sent.map((s) => s.method),
    note: (method: string, params: unknown) => onNotification(method, params),
    ask: (method: string, params: unknown) => onServerRequest(method, params),
    die: (code = 1) => {
      alive = false;
      onExit(code, null);
    },
    closes: () => closes,
  };
}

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
const types = (frames: RunnerFrame[]) => frames.map((f) => f.t);
const tick = () => new Promise((r) => setTimeout(r, 0));
const noModels = async () => ({ models: [], defaultModel: null });
function readLog(sid: string): ChatEvent[] {
  const p = muxpadTranscriptPath(sid);
  if (!existsSync(p)) return [];
  return readFileSync(p, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as ChatEvent);
}

describe('codex app-server backend', () => {
  let dataDir: string;
  let prev: string | undefined;
  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'codex-app-'));
    prev = process.env.MUXPAD_DATA_DIR;
    process.env.MUXPAD_DATA_DIR = dataDir;
  });
  afterEach(() => {
    // biome-ignore lint/performance/noDelete: restoring an env var
    if (prev === undefined) delete process.env.MUXPAD_DATA_DIR;
    else process.env.MUXPAD_DATA_DIR = prev;
    rmSync(dataDir, { recursive: true, force: true });
  });

  async function boot(requestedSid: string | null = null, server = fakeServer()) {
    const { host, frames, logs } = makeHost();
    const b = createCodexAppBackend(
      host,
      { requestedSid, requestedModel: null, mode: 'agent' },
      { createClient: server.createClient, listModels: noModels },
    );
    void b.start();
    await tick();
    return { b, host, frames, logs, server };
  }

  it('opens NO session until the first turn', async () => {
    const { server } = await boot();
    expect(server.methods()).toEqual([]);
  });

  it('runs a turn: initialize → thread/start → turn/start, streaming deltas', async () => {
    const { b, frames, server } = await boot();
    b.send('hello');
    await tick();
    expect(server.methods()).toEqual(['initialize', 'initialized', 'thread/start', 'turn/start']);
    server.note('turn/started', { threadId: 'thread-new', turnId: 't1' });
    server.note('item/agentMessage/delta', { delta: 'Hel', threadId: 'thread-new', turnId: 't1' });
    server.note('item/agentMessage/delta', { delta: 'lo', threadId: 'thread-new', turnId: 't1' });
    expect(frames.filter((f) => f.t === 'stream').map((f) => f.delta)).toEqual(['Hel', 'lo']);
    // STILL RUNNING. The turn ends on the notification, not on the request.
    expect(types(frames)).not.toContain('turn-done');
    server.note('item/completed', {
      item: { type: 'agentMessage', text: 'Hello' },
      threadId: 'thread-new',
      turnId: 't1',
    });
    server.note('turn/completed', { threadId: 'thread-new', turn: { status: 'completed' } });
    await tick();
    expect(types(frames)).toContain('turn-done');
    expect(frames.find((f) => f.t === 'turn-done')).toMatchObject({ ok: true });
  });

  it('two messages in one turn: a separator between them, and the LAST one is the report', async () => {
    // The separator is the bug codex.ts records at length — without it the
    // client's preview subtraction cannot line up and the turn's prose draws
    // twice. The report is the second half: concatenating a turn's messages
    // would hand chat "speak-then-speak-again" run together.
    const { b, frames, server } = await boot();
    b.send('go');
    await tick();
    const msg = (text: string) => {
      for (const ch of text) {
        server.note('item/agentMessage/delta', { delta: ch, threadId: 't', turnId: 't1' });
      }
      server.note('item/completed', {
        item: { type: 'agentMessage', text },
        threadId: 't',
        turnId: 't1',
      });
    };
    msg('first');
    msg('second');
    server.note('turn/completed', { threadId: 't', turn: { status: 'completed' } });
    await tick();
    const streamed = frames
      .filter((f) => f.t === 'stream')
      .map((f) => f.delta)
      .join('');
    expect(streamed).toBe('first\n\nsecond');
    expect(frames.find((f) => f.t === 'report')).toMatchObject({ text: 'second' });
  });

  it('a completed message with no text of its own keeps the words it streamed', async () => {
    const { b, frames, server } = await boot();
    b.send('go');
    await tick();
    server.note('item/agentMessage/delta', { delta: 'streamed only', threadId: 't', turnId: 't1' });
    server.note('item/completed', { item: { type: 'agentMessage' }, threadId: 't', turnId: 't1' });
    server.note('turn/completed', { threadId: 't', turn: { status: 'completed' } });
    await tick();
    expect(frames.find((f) => f.t === 'report')).toMatchObject({ text: 'streamed only' });
  });

  it('a FAILED turn is red, not silent', async () => {
    const { b, frames, server } = await boot();
    b.send('go');
    await tick();
    server.note('turn/completed', {
      threadId: 'thread-new',
      turn: { status: 'failed', error: { message: 'model is not supported' } },
    });
    await tick();
    expect(frames.find((f) => f.t === 'turn-done')).toMatchObject({
      ok: false,
      error: expect.stringContaining('not supported'),
    });
  });

  it('a resume that fails falls back to a fresh thread instead of dying', async () => {
    const server = fakeServer({ resumeFails: true });
    const { b, frames } = await boot('old-thread', server);
    b.send('go');
    await tick();
    expect(server.methods()).toContain('thread/resume');
    expect(server.methods()).toContain('thread/start');
    server.note('turn/completed', { threadId: 'thread-new', turn: { status: 'completed' } });
    await tick();
    expect(frames.find((f) => f.t === 'turn-done')).toMatchObject({ ok: true });
  });

  it('the context meter reports the model window the exec backend cannot see', async () => {
    const { b, frames, server } = await boot();
    b.send('go');
    await tick();
    server.note('thread/tokenUsage/updated', {
      threadId: 'thread-new',
      turnId: 't1',
      tokenUsage: { modelContextWindow: 400_000, total: { inputTokens: 90_000, outputTokens: 0 } },
    });
    server.note('turn/completed', { threadId: 'thread-new', turn: { status: 'completed' } });
    await tick();
    const status = frames.filter((f) => f.t === 'status').at(-1);
    expect(status).toMatchObject({ context: { tokens: 90_000, max: 400_000, pct: 23 } });
  });

  it('a session that dies mid-turn FINISHES the turn', async () => {
    // Otherwise the pane never leaves "thinking" — the failure mode that
    // makes a dead agent look like a slow one.
    const { b, frames, server } = await boot();
    b.send('go');
    await tick();
    server.die(1);
    await tick();
    expect(frames.find((f) => f.t === 'turn-done')).toMatchObject({ ok: false });
  });

  it('an approval request is ANSWERED — an unanswered one hangs the turn', async () => {
    const { b, logs, server } = await boot();
    b.send('go');
    await tick();
    await expect(server.ask('execCommandApproval', { command: 'rm -rf /' })).resolves.toEqual({
      decision: 'denied',
    });
    expect(logs.join('\n')).toContain('denied');
  });

  it('stop INTERRUPTS the turn and keeps the session', async () => {
    const { b, server } = await boot();
    b.send('go');
    await tick();
    b.stop();
    await tick();
    expect(server.methods()).toContain('turn/interrupt');
    expect(server.closes()).toBe(0);
  });

  it('writes the user message and the answer to the transcript log', async () => {
    const { b, server } = await boot();
    b.send('ping');
    await tick();
    server.note('item/completed', {
      item: { type: 'agentMessage', text: 'pong' },
      threadId: 'thread-new',
      turnId: 't1',
    });
    server.note('turn/completed', { threadId: 'thread-new', turn: { status: 'completed' } });
    await tick();
    const events = readLog('thread-new');
    expect(events.map((e) => e.kind)).toEqual(['user', 'assistant']);
    expect(events[1]).toMatchObject({ text: 'pong' });
  });

  it('a second send during a turn waits rather than starting a second turn', async () => {
    const { b, server } = await boot();
    b.send('one');
    b.send('two');
    await tick();
    expect(server.methods().filter((m) => m === 'turn/start')).toHaveLength(1);
    server.note('turn/completed', { threadId: 'thread-new', turn: { status: 'completed' } });
    await tick();
    expect(server.methods().filter((m) => m === 'turn/start')).toHaveLength(2);
  });

  it('shutdown closes the session', async () => {
    const { b, server } = await boot();
    b.send('go');
    await tick();
    b.shutdown();
    expect(server.closes()).toBe(1);
  });
});

describe('the rules reach a codex-app session', () => {
  // A pane that was never told the rules is the failure agent-instructions.ts
  // records: 2,392 turns, zero occurrences, and a Slack DM sent as a bot.
  let dataDir: string;
  let prev: string | undefined;
  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'codex-app-rules-'));
    prev = process.env.MUXPAD_DATA_DIR;
    process.env.MUXPAD_DATA_DIR = dataDir;
  });
  afterEach(() => {
    // biome-ignore lint/performance/noDelete: restoring an env var
    if (prev === undefined) delete process.env.MUXPAD_DATA_DIR;
    else process.env.MUXPAD_DATA_DIR = prev;
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('prepends them to the turn input, and the TRANSCRIPT keeps the raw prompt', async () => {
    const server = fakeServer();
    const { host, frames: _f } = makeHost();
    const b = createCodexAppBackend(
      host,
      { requestedSid: null, requestedModel: null, mode: 'agent' },
      { createClient: server.createClient, listModels: noModels },
    );
    void b.start();
    await tick();
    b.send('do the thing');
    await tick();
    const start = server.sent.find((s) => s.method === 'turn/start');
    const input = (start?.params as { input: Array<{ text: string }> }).input[0]!.text;
    expect(input).not.toBe('do the thing');
    expect(input).toContain('do the thing');
    expect(input.length).toBeGreaterThan('do the thing'.length + 100);
    server.note('turn/completed', { threadId: 'thread-new', turn: { status: 'completed' } });
    await tick();
    // The rendered history is the user's words, not muxpad's.
    expect(readLog('thread-new')[0]).toMatchObject({ kind: 'user', text: 'do the thing' });
  });

  it('re-asserts them on EVERY turn — a long session must not drift', async () => {
    const server = fakeServer();
    const { host } = makeHost();
    const b = createCodexAppBackend(
      host,
      { requestedSid: null, requestedModel: null, mode: 'agent' },
      { createClient: server.createClient, listModels: noModels },
    );
    void b.start();
    await tick();
    b.send('one');
    await tick();
    server.note('turn/completed', { threadId: 'thread-new', turn: { status: 'completed' } });
    await tick();
    b.send('two');
    await tick();
    const starts = server.sent.filter((s) => s.method === 'turn/start');
    expect(starts).toHaveLength(2);
    const second = (starts[1]?.params as { input: Array<{ text: string }> }).input[0]!.text;
    expect(second).not.toBe('two');
    expect(second).toContain('two');
  });
});
