// ── A JSON-RPC CLIENT FOR `codex app-server` ──────────────────────────────
//
// The codex backend we ship spawns `codex exec` once per TURN. That is a
// process start, a config load, an auth check and a replay of the whole
// thread before the model is reached — measured at ~7 s of fixed cost on
// every message, against ~0 for Claude's persistent SDK session.
//
// `codex app-server` is the protocol the Codex desktop app speaks: one
// long-lived process, newline-delimited JSON-RPC over stdio, a thread that
// stays open, and a turn that is a REQUEST rather than a spawn. Measured on
// codex-cli 0.174.0, this machine: 1.64 s from spawn to a thread that can
// take a turn, paid ONCE, and three consecutive turns of 3.00 / 2.72 / 4.07 s
// end to end, including model time.
//
// This file is the transport only — framing, correlation, and the two
// directions of traffic. It knows nothing about muxpad frames; the backend
// above it does the translating. Keeping the seam here is what makes the
// thing testable without a codex binary.
//
// ── WHY THE SERVER→CLIENT DIRECTION IS NOT OPTIONAL ───────────────────────
//
// app-server does not only notify. It REQUESTS: `execCommandApproval`,
// `applyPatchApproval`, `item/permissions/requestApproval`. A client that
// ignores those is not a quiet client, it is a HUNG one — the turn waits on
// an answer that never comes, and the pane sits there looking alive. So an
// unanswered request is a protocol error here, not a missing feature, and
// `onServerRequest` is required rather than optional.
import { type spawn as nodeSpawn, spawn as realSpawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';

export interface JsonRpcMessage {
  jsonrpc: '2.0';
  id?: number | string;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export interface AppServerClientOptions {
  /** The codex binary. */
  bin: string;
  /** Arguments after the binary — production passes `['app-server']`. */
  args?: readonly string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  /** Injectable for tests; production uses node's. */
  spawn?: typeof nodeSpawn;
  /** A server→client NOTIFICATION (no id, no answer expected). */
  onNotification: (method: string, params: unknown) => void;
  /**
   * A server→client REQUEST. Resolve with the result, or reject to send back
   * a JSON-RPC error. See the note above: not answering hangs the turn.
   */
  onServerRequest: (method: string, params: unknown) => Promise<unknown>;
  /** stderr from the child, line by line, for the pane's agent log. */
  onLog?: (line: string) => void;
  /** The child exited. Everything in flight has already been rejected. */
  onExit: (code: number | null, signal: NodeJS.Signals | null) => void;
}

/** A line that is not JSON at all. Kept as its own type because the first
 *  thing a wrong `--arg` does is print a usage block onto stdout, and
 *  "unparseable line" is a far better log than a swallowed parse error. */
export class AppServerProtocolError extends Error {}

export interface AppServerClient {
  /** Send a request and resolve with its result. Rejects on a JSON-RPC error,
   *  on child exit, and on {@link close}. */
  request<T = unknown>(method: string, params?: unknown): Promise<T>;
  /** Send a notification. Nothing comes back, by definition. */
  notify(method: string, params?: unknown): void;
  /** Kill the child and reject everything in flight. Idempotent. */
  close(): void;
  /** True until the child exits or {@link close} is called. */
  alive(): boolean;
}

export function createAppServerClient(opts: AppServerClientOptions): AppServerClient {
  const spawnFn = opts.spawn ?? realSpawn;
  const child = spawnFn(opts.bin, [...(opts.args ?? ['app-server'])], {
    cwd: opts.cwd,
    env: opts.env ?? process.env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let nextId = 0;
  let closed = false;
  const pending = new Map<number, { resolve: (v: never) => void; reject: (e: Error) => void }>();

  // ── FRAMING ──────────────────────────────────────────────────────────
  // Newline-delimited JSON. A StringDecoder rather than `String(chunk)`
  // because a multi-byte character split across two chunk boundaries is a
  // corrupt message, and the model writes a lot of them.
  const decoder = new StringDecoder('utf8');
  let buf = '';

  const fail = (err: Error): void => {
    const waiting = [...pending.values()];
    pending.clear();
    for (const p of waiting) p.reject(err);
  };

  const answer = (id: number | string, result: unknown): void => {
    if (closed) return;
    child.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
  };
  const answerError = (id: number | string, message: string): void => {
    if (closed) return;
    // -32603 "internal error": the client could not produce an answer. The
    // server's own retry/abort policy then applies, which is the behaviour we
    // want — far better than silence.
    child.stdin?.write(
      `${JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32603, message } })}\n`,
    );
  };

  const dispatch = (msg: JsonRpcMessage): void => {
    // A RESPONSE to something we sent: it has an id AND no method.
    if (msg.id !== undefined && msg.method === undefined) {
      const waiting = typeof msg.id === 'number' ? pending.get(msg.id) : undefined;
      if (!waiting) return; // late answer to a request we already gave up on
      pending.delete(msg.id as number);
      if (msg.error) waiting.reject(new Error(msg.error.message || 'codex app-server error'));
      else waiting.resolve(msg.result as never);
      return;
    }
    if (msg.method === undefined) return;
    // A REQUEST from the server: it has both a method and an id.
    if (msg.id !== undefined) {
      const id = msg.id;
      opts
        .onServerRequest(msg.method, msg.params)
        .then((result) => answer(id, result))
        .catch((e: unknown) => answerError(id, e instanceof Error ? e.message : String(e)));
      return;
    }
    opts.onNotification(msg.method, msg.params);
  };

  child.stdout?.on('data', (chunk: Buffer) => {
    buf += decoder.write(chunk);
    let nl: number;
    // biome-ignore lint/suspicious/noAssignInExpressions: the index is the loop condition
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let msg: JsonRpcMessage;
      try {
        msg = JSON.parse(line) as JsonRpcMessage;
      } catch {
        opts.onLog?.(`app-server: unparseable line: ${line.slice(0, 200)}`);
        continue;
      }
      dispatch(msg);
    }
  });

  let errBuf = '';
  child.stderr?.on('data', (chunk: Buffer) => {
    errBuf += chunk.toString('utf8');
    let nl: number;
    // biome-ignore lint/suspicious/noAssignInExpressions: the index is the loop condition
    while ((nl = errBuf.indexOf('\n')) >= 0) {
      const line = errBuf.slice(0, nl);
      errBuf = errBuf.slice(nl + 1);
      if (line.trim()) opts.onLog?.(line);
    }
  });

  child.on('exit', (code, signal) => {
    const was = closed;
    closed = true;
    fail(new Error(`codex app-server exited (${code ?? signal ?? 'unknown'})`));
    if (!was) opts.onExit(code, signal);
  });
  // A spawn that never produced a process at all (ENOENT) must reject the
  // same way an exit does, or the first request hangs for ever.
  child.on('error', (err) => {
    const was = closed;
    closed = true;
    fail(err instanceof Error ? err : new Error(String(err)));
    if (!was) opts.onExit(null, null);
  });

  return {
    request<T>(method: string, params?: unknown): Promise<T> {
      if (closed) return Promise.reject(new Error('codex app-server is not running'));
      const id = ++nextId;
      const p = new Promise<T>((resolve, reject) => {
        pending.set(id, { resolve: resolve as (v: never) => void, reject });
      });
      child.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      return p;
    },
    notify(method: string, params?: unknown): void {
      if (closed) return;
      child.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
    },
    close(): void {
      if (closed) return;
      closed = true;
      fail(new Error('codex app-server client closed'));
      child.kill();
    },
    alive(): boolean {
      return !closed;
    },
  };
}
