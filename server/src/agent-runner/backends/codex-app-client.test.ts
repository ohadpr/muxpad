import type { spawn as nodeSpawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { createAppServerClient } from './codex-app-client.js';

interface FakeChild extends EventEmitter {
  stdout: EventEmitter;
  stderr: EventEmitter;
  stdin: { write: (s: string) => void };
  kill: (sig?: string) => void;
  killed: boolean;
}
function fakeSpawner() {
  const written: string[] = [];
  let child!: FakeChild;
  const spawn = (() => {
    const c = new EventEmitter() as FakeChild;
    c.stdout = new EventEmitter();
    c.stderr = new EventEmitter();
    c.stdin = { write: (s: string) => void written.push(s) };
    c.killed = false;
    c.kill = () => {
      c.killed = true;
    };
    child = c;
    return c;
  }) as unknown as typeof nodeSpawn;
  return {
    spawn,
    written,
    child: () => child,
    sentMessages: () => written.map((w) => JSON.parse(w.trim()) as Record<string, unknown>),
  };
}
const feed = (c: FakeChild, s: string) => c.stdout.emit('data', Buffer.from(s));
const tick = () => new Promise((r) => setTimeout(r, 0));

function make(overrides: Partial<Parameters<typeof createAppServerClient>[0]> = {}) {
  const f = fakeSpawner();
  const notes: Array<{ method: string; params: unknown }> = [];
  const logs: string[] = [];
  const exits: Array<number | null> = [];
  const client = createAppServerClient({
    bin: 'codex',
    cwd: '/tmp',
    spawn: f.spawn,
    onNotification: (method, params) => void notes.push({ method, params }),
    onServerRequest: async () => ({ ok: true }),
    onLog: (l) => void logs.push(l),
    onExit: (code) => void exits.push(code),
    ...overrides,
  });
  return { client, f, notes, logs, exits };
}

describe('codex app-server client', () => {
  it('correlates a response to its request', async () => {
    const { client, f } = make();
    const p = client.request<{ v: number }>('thread/start', { cwd: '/tmp' });
    const sent = f.sentMessages()[0]!;
    expect(sent).toMatchObject({ jsonrpc: '2.0', method: 'thread/start', id: 1 });
    feed(f.child(), `${JSON.stringify({ jsonrpc: '2.0', id: 1, result: { v: 7 } })}\n`);
    await expect(p).resolves.toEqual({ v: 7 });
  });

  it('rejects on a JSON-RPC error, with the server’s own words', async () => {
    const { client, f } = make();
    const p = client.request('thread/resume', {});
    feed(
      f.child(),
      `${JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'no such thread' } })}\n`,
    );
    await expect(p).rejects.toThrow('no such thread');
  });

  it('reassembles a message split across chunks, and a multi-byte character split across them', async () => {
    // The model writes a lot of “smart quotes”; a naive String(chunk) turns a
    // split one into U+FFFD and the JSON no longer parses.
    const { client: _c, f, notes } = make();
    const msg = `${JSON.stringify({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { delta: '…ok' } })}\n`;
    const bytes = Buffer.from(msg, 'utf8');
    const cut = bytes.indexOf(Buffer.from('…', 'utf8')) + 1; // mid-character
    feed(f.child(), bytes.subarray(0, cut) as unknown as string);
    feed(f.child(), bytes.subarray(cut) as unknown as string);
    expect(notes).toEqual([{ method: 'item/agentMessage/delta', params: { delta: '…ok' } }]);
  });

  it('delivers several messages arriving in ONE chunk', async () => {
    const { f, notes } = make();
    const two =
      `${JSON.stringify({ jsonrpc: '2.0', method: 'a', params: 1 })}\n` +
      `${JSON.stringify({ jsonrpc: '2.0', method: 'b', params: 2 })}\n`;
    feed(f.child(), two);
    expect(notes.map((n) => n.method)).toEqual(['a', 'b']);
  });

  it('ANSWERS a server request — not answering hangs the turn', async () => {
    const onServerRequest = vi.fn(async () => ({ decision: 'approved' }));
    const { f } = make({ onServerRequest });
    feed(
      f.child(),
      `${JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'execCommandApproval', params: { c: 'ls' } })}\n`,
    );
    await tick();
    expect(onServerRequest).toHaveBeenCalledWith('execCommandApproval', { c: 'ls' });
    const reply = f.sentMessages().at(-1)!;
    expect(reply).toEqual({ jsonrpc: '2.0', id: 9, result: { decision: 'approved' } });
  });

  it('answers a server request it CANNOT handle with an error, not with silence', async () => {
    const { f } = make({ onServerRequest: async () => Promise.reject(new Error('nope')) });
    feed(f.child(), `${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'mystery' })}\n`);
    await tick();
    expect(f.sentMessages().at(-1)).toMatchObject({ id: 3, error: { message: 'nope' } });
  });

  it('an unparseable line is logged, and does not stop the next message', async () => {
    const { f, notes, logs } = make();
    feed(f.child(), 'error: unexpected argument --nope\n');
    feed(f.child(), `${JSON.stringify({ jsonrpc: '2.0', method: 'after' })}\n`);
    expect(logs.join()).toContain('unparseable');
    expect(notes.map((n) => n.method)).toEqual(['after']);
  });

  it('child exit rejects everything in flight', async () => {
    const { client, f, exits } = make();
    const p = client.request('turn/start', {});
    f.child().emit('exit', 1, null);
    await expect(p).rejects.toThrow(/exited/);
    expect(exits).toEqual([1]);
    expect(client.alive()).toBe(false);
  });

  it('a spawn that never started (ENOENT) rejects instead of hanging', async () => {
    const { client, f } = make();
    const p = client.request('initialize', {});
    f.child().emit('error', new Error('spawn codex ENOENT'));
    await expect(p).rejects.toThrow('ENOENT');
  });

  it('close is idempotent and rejects in-flight work once', async () => {
    const { client, f, exits } = make();
    const p = client.request('x');
    client.close();
    client.close();
    await expect(p).rejects.toThrow(/closed/);
    expect(f.child().killed).toBe(true);
    expect(exits).toEqual([]); // close is ours; it is not an exit event
  });

  it('a late answer to a request nobody waits on is ignored', async () => {
    const { f } = make();
    expect(() =>
      feed(f.child(), `${JSON.stringify({ jsonrpc: '2.0', id: 404, result: {} })}\n`),
    ).not.toThrow();
  });
});
