import { execFile, execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import * as pty from 'node-pty';
import { isServiceSecretVar } from '../team/service-secrets.js';
import { RingBuffer } from './RingBuffer.js';
import { disownPty, ownPty, sweepStrayPtmx } from './ptmx-leak.js';
import { type AppUrlMarker, PtyScanner } from './pty-scanner.js';

// Debounce window between a URL/marker sighting and the (async) confirm pass.
// Coalesces the burst a server emits as it boots; the confirm itself is also
// re-run on the manager's 10s poll, so this only governs first-surface latency.
const execFileAsync = promisify(execFile);

const RING_CAPACITY = 2 * 1024 * 1024; // 2MB

/**
 * Minimum gap between `activity` ticks forwarded for a pane. ptyd's job here is
 * only to surface the RAW "this pane produced output" signal — the busy/idle
 * *policy* (how long quiet means done, what counts) lives on the main server,
 * so it can change with a server-only restart instead of a ptyd bounce that
 * kills every terminal (same split as app-url detection). A heavy stream (e.g.
 * Claude's spinner redrawing ~10×/s) would otherwise fan a control event per
 * chunk; throttling to one tick per this interval bounds that to ≤4/s/pane
 * while still giving the server far finer resolution than its decay window
 * needs. Mechanism, not policy — kept here precisely because it never needs to
 * be tuned for behavior.
 */
const ACTIVITY_THROTTLE_MS = 250;

/**
 * Absolute path to the repo's `scripts/` directory. Resolved relative to
 * this file rather than `process.cwd()` because in `pnpm dev` the daemon's
 * cwd is `server/`, not the repo root. The directory layout (file at
 * `server/src/runtime/PaneRuntime.ts` for source, `server/dist/runtime/…`
 * after build) is `../../../scripts` either way — three levels up to the
 * repo root, then `scripts/`.
 */
const SCRIPTS_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
  'scripts',
);
const MUXPAD_BIN_PATH = path.join(SCRIPTS_DIR, 'muxpad');

/**
 * Make a `ps args=` line readable as a pane label. Strips the leading
 * absolute path from argv[0] (so /usr/local/bin/pnpm dev:tui → pnpm
 * dev:tui) and collapses runs of whitespace. Deliberately does NOT
 * try to unwrap `node script.js …` style invocations — predictability
 * beats prettiness.
 */
export function prettifyCommand(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return trimmed;
  const tokens = trimmed.split(/\s+/);
  if (tokens.length === 0) return trimmed;
  tokens[0] = basename(tokens[0]!);
  return tokens.join(' ');
}

function basename(p: string): string {
  const slash = p.lastIndexOf('/');
  return slash >= 0 ? p.slice(slash + 1) : p;
}

/**
 * Strip env vars that signal "we're running inside an npm/pnpm script". If the
 * daemon was launched via `pnpm dev`, pnpm sets these on its child (this
 * process) and they would otherwise leak into every spawned shell, causing
 * subsequent npm/pnpm invocations inside the shell to behave as nested-script
 * runs (capturing stdio, breaking TUIs that need a real TTY, etc.).
 *
 * We keep PNPM_HOME and similar user-level config vars since those are
 * permanent settings, not script-run indicators.
 */
export function sanitizeEnv(parent: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(parent)) {
    if (typeof v !== 'string') continue;
    if (k.startsWith('npm_')) continue;
    if (k === 'INIT_CWD') continue;
    if (k === 'PNPM_SCRIPT_SRC_DIR') continue;
    if (k === 'NODE_OPTIONS') continue;
    // The terminal that launched the daemon may have exported COLUMNS/LINES.
    // If we forwarded them, child processes that prefer the env var over
    // TIOCGWINSZ (some TUI frameworks do) would render at the launching
    // terminal's old size instead of the actual pane size.
    if (k === 'COLUMNS' || k === 'LINES') continue;
    // Review R1 (critical): server-only secrets never reach a pane, whose
    // output streams to every browser watching it (team/service-secrets.ts).
    if (isServiceSecretVar(k)) continue;
    out[k] = v;
  }
  return out;
}

export interface PaneRuntimeSpec {
  id: string;
  shell: string;
  startup_cmd?: string | null | undefined;
  cwd: string;
  env?: Record<string, string> | null | undefined;
  /**
   * Parent tab id. Optional because some unit tests construct runtimes
   * without a real DB. When present, exposed to the spawned shell as
   * `MUXPAD_TAB_ID` so the in-pane CLI wrapper can default `--tab` to it.
   */
  tab_id?: string | undefined;
  /**
   * Parent workspace id (the tab's workspace_id). Optional for the same
   * reason as `tab_id`. Exposed as `MUXPAD_WORKSPACE_ID`.
   */
  workspace_id?: string | undefined;
  /**
   * The connectors this pane's MACHINE is allowed to use, as the broker scopes
   * them (connectors/scope.ts). Exposed as `MUXPAD_CAPS` so the agent runner
   * can leave out the manual for a capability that will be refused here.
   *
   * Absent means "nobody told me", which keeps every capability described —
   * advertising one the user does not have is a bad minute, and hiding one
   * they do have is a feature they never find.
   */
  capabilities?: readonly string[] | undefined;
}

type Listener<T extends unknown[]> = (...args: T) => void;

/**
 * Hands the pty's file descriptor back to the kernel.
 *
 * WHY THIS IS NOT NODE-PTY'S JOB, apparently. Its `_close()` only flips a few
 * flags — `readable = false`, a no-op `write` — and the descriptor is released
 * when the read stream wrapping it is DESTROYED. On exit it tries to arrange
 * that behind a macOS-specific timeout ("sometimes the socket never gets
 * closed"), and when that path does not run the fd is simply kept.
 *
 * Kept fds are not free. Every pty needs an open handle on `/dev/ptmx`, and
 * macOS caps those at `kern.tty.ptmx_max` — 511 on this machine. Measured on a
 * live daemon after a day of panes coming and going: 505 handles held, 72 ptys
 * actually in use, 362 of the daemon's descriptors in the kernel's `(revoked)`
 * state — the pty long gone, the descriptor still ours. Six short of the
 * ceiling, at which point NOTHING can spawn: not a browser, not an app, not a
 * plain terminal tab. The whole cockpit stops being able to open anything, and
 * the error it reports is about something else entirely.
 *
 * So we ask, rather than hoping. Idempotent — `destroy()` closes a socket that
 * may already be closed, which is a no-op — and defensive about the method
 * existing at all, because it is on the concrete UnixTerminal rather than the
 * IPty interface we hold.
 */
export function releasePtyHandle(process: unknown, onError?: (err: unknown) => void): boolean {
  const destroy = (process as { destroy?: () => void } | null)?.destroy;
  if (typeof destroy !== 'function') return false;
  try {
    destroy.call(process);
    return true;
  } catch (err) {
    // A descriptor we failed to release is a slow leak; one that throws here
    // and takes the exit handler with it is every pane on the machine.
    onError?.(err);
    return false;
  }
}

export class PaneRuntime extends EventEmitter {
  private process: pty.IPty | null = null;

  /** The pty master descriptor, so it can be disowned when the shell dies. */
  private ptyFd = -1;
  private buffer = new RingBuffer(RING_CAPACITY);
  private exited = false;
  private exitCode = 0;
  private startupTimer: NodeJS.Timeout | null = null;
  /**
   * Why this runtime stopped (or will stop). Set to 'killed' just before any
   * server-initiated kill (manager.kill, manager.killAll); otherwise stays
   * 'natural' so the WS bridge knows to tell clients "the shell exited on
   * its own" → clients clean up the layout. This is the protocol-level
   * disambiguation between user-typed-exit and daemon-shutdown.
   */
  private exitCause: 'natural' | 'killed' = 'natural';
  // PTY size is last-writer-wins: any client's resize is applied
  // immediately. The correctness guarantee lives on the CLIENT: only a
  // visible browser tab sends resize frames (see `mayDriveResize` in
  // web/src/components/XtermPane.tsx). A hidden/backgrounded/bfcache'd tab
  // — the phantom that previously shrank the PTY out from under the active
  // viewer — stays silent, so last-writer-wins only ever arbitrates among
  // tabs the user is actually looking at. We keep just the set of connected
  // client ids for clientCount() / liveness.
  private connectedClients = new Set<string>();
  cols = 80;
  rows = 24;
  // True iff this pane has emitted a "real" BEL (\x07) since the user
  // last interacted with it. Set by the scanner in the output callback;
  // cleared by write() (user typed) or markSeen() (user opened the
  // workspace tab). The workspace list endpoint folds these into a
  // per-workspace attention flag so the tab bar can render a dot.
  private needsAttention = false;
  // Timestamp (ms) of the last `activity` tick we emitted for this pane.
  // Throttles the raw output-activity signal to one per ACTIVITY_THROTTLE_MS;
  // the busy/idle decay it feeds is computed on the main server.
  private lastActivityEmit = 0;
  // Latest terminal title set by an OSC 0/1/2 sequence in PTY output.
  // Updated in real-time by the scanner; exposed via getCurrentTitle().
  private currentTitle: string | null = null;
  // Streaming state-machine scanner for the byte stream — extracts BEL
  // and OSC title events without building intermediate strings beyond
  // the OSC payload. See pty-scanner.ts.
  private scanner = new PtyScanner();

  constructor(public readonly spec: PaneRuntimeSpec) {
    super();
    this.setMaxListeners(100);
  }

  start(): void {
    if (this.process) return;
    // The daemon may bind a non-localhost interface (Tailscale IP,
    // 0.0.0.0) via MUXPAD_HOST. It only listens on the address it bound,
    // so the spawned shell must hit that same address — "localhost"
    // connection-refuses when the daemon bound a specific non-loopback IP.
    // A wildcard bind is the exception: 0.0.0.0/:: isn't a connectable
    // address (Darwin only sometimes routes it to loopback) but does listen
    // on loopback, so map it there. Port comes from MUXPAD_PORT (same env
    // var the daemon reads at startup).
    const apiPort = process.env.MUXPAD_PORT ?? '7777';
    const boundHost = process.env.MUXPAD_HOST;
    const apiHost =
      !boundHost || boundHost === '0.0.0.0' || boundHost === '::' ? '127.0.0.1' : boundHost;
    const env: Record<string, string> = {
      ...sanitizeEnv(process.env),
      ...(this.spec.env ?? {}),
      TERM: 'xterm-256color',
      // Expose the muxpad wrapper script so spawned shells can find it
      // on PATH and reference the absolute path via $MUXPAD_BIN. The
      // wrapper script also uses MUXPAD_BIN being set to detect "we're
      // inside a muxpad pane" and refuse otherwise.
      MUXPAD_BIN: MUXPAD_BIN_PATH,
      PATH: `${SCRIPTS_DIR}:${process.env.PATH ?? ''}`,
      // Identity + endpoint for the in-pane CLI wrapper. The wrapper
      // reads these so `muxpad pane new` (no flags) creates a sibling
      // in the current tab; `muxpad tab new` (no flags) creates a tab
      // in the current workspace; etc.
      // ── A REMOTE PANE IS TOLD WHERE TO CALL ───────────────────────────
      //
      // Default: this machine's own server. But `apiHost`/`apiPort` are read
      // from the PTYD PROCESS'S environment, and on a remote host that
      // resolves to 127.0.0.1:7777 where nothing is listening. A pane there
      // must dial its own muxpad-node instead, which relays to the server
      // over the link.
      //
      // Honoured explicitly rather than by moving `spec.env` below this
      // block: that would let a caller override MUXPAD_PANE_ID and the rest
      // of the pane's identity, which the in-pane CLI trusts.
      MUXPAD_API_URL: this.spec.env?.MUXPAD_API_URL ?? `http://${apiHost}:${apiPort}`,
      MUXPAD_PANE_ID: this.spec.id,
      MUXPAD_TAB_ID: this.spec.tab_id ?? '',
      MUXPAD_WORKSPACE_ID: this.spec.workspace_id ?? '',
      // ── WHICH CONNECTOR MANUALS THIS PANE IS EVEN SHOWN ───────────────
      //
      // The broker scopes Slack to one machine and the mail archive to
      // another (connectors/scope.ts). A pane that cannot use one has no
      // business being handed its manual: the capability is advertised to
      // exactly the context that must never have it, and the chat finds out
      // by trying. Comma-separated names; ABSENT means "no policy to hand",
      // which keeps everything, because silently removing a capability the
      // user does have is the worse failure.
      ...(this.spec.capabilities ? { MUXPAD_CAPS: this.spec.capabilities.join(',') } : {}),
      // Suppress oh-my-zsh's "Would you like to check for updates? [Y/n]"
      // prompt. Without this it fires on the first pane of the day and
      // eats the first character of any startup_cmd as its answer.
      DISABLE_AUTO_UPDATE: 'true',
      DISABLE_UPDATE_PROMPT: 'true',
    };
    // Always spawn the shell interactively (no `-c`). When startup_cmd is set,
    // it's auto-typed into the shell so that when it exits the user is left
    // at a prompt — same scrollback, same cwd, same pane.
    // THE ONLY pty.spawn IN THE TREE. The tripwire below assumes it: a pty
    // descriptor this process holds and nobody registered is, by that argument,
    // leaked. A second spawn site elsewhere would make its own live ptys look
    // like strays — harmless while the sweep only counts, a closed terminal if
    // MUXPAD_PTMX_SWEEP=close is ever set. If you add one, call ownPty() with
    // its master descriptor. Verified by grep at the time of writing: this is
    // the sole `import * as pty from 'node-pty'` in server/src.
    this.process = pty.spawn(this.spec.shell, [], {
      name: 'xterm-256color',
      cols: this.cols,
      rows: this.rows,
      cwd: this.spec.cwd,
      env,
    });
    // Claim this pty, then look for pty descriptors nobody claims. node-pty is
    // pinned to a version that does not leak them, so the expected answer is
    // none; a non-zero count means that stopped being true and the daemon is on
    // its way to the kern.tty.ptmx_max ceiling again. Counted, not closed — see
    // ptmx-leak.ts for why that trade changed once the leak was fixed upstream.
    this.ptyFd = (this.process as unknown as { _fd?: number })._fd ?? -1;
    ownPty(this.ptyFd);
    const sweep = sweepStrayPtmx();
    if (sweep.strays.length > 0) {
      const which = sweep.strays.join(',');
      console.error(
        `[ptmx] ${sweep.strays.length} pty descriptor(s) belong to nobody (${which}), mode=${sweep.mode}, closed=${sweep.closed}. node-pty is leaking again — check the node-pty pin in server/package.json.`,
      );
    }
    this.process.onData((data) => {
      const ev = this.scanner.feed(data);
      if (ev.bel && !this.needsAttention) {
        this.needsAttention = true;
        // Emit only on the false→true transition so the manager can
        // eagerly broadcast a pane.updated without waiting for the next
        // cmd-poll tick. Each subsequent BEL within the same "unseen"
        // window is intentionally suppressed.
        this.emit('attention-changed', true);
      }
      if (ev.title !== undefined) this.currentTitle = ev.title;
      // App-url detection: ptyd only *extracts* raw sightings here (cheap,
      // sync). Host classification + the listening probe + tracking live on
      // the main server (see ptyd-cache / app-url-detector), so that logic
      // can change with a server-only restart instead of a ptyd bounce that
      // kills every terminal. Forward the raw lists for the server to judge.
      if (ev.urls !== undefined || ev.markers !== undefined) {
        this.emit('urls-seen', ev.urls ?? [], ev.markers ?? []);
      }
      // Forward a throttled raw "output happened" tick. The main server folds
      // these into a busy/idle state (with its own decay window) — see
      // PtydCache. We only signal that output occurred; the policy lives there.
      const now = Date.now();
      if (now - this.lastActivityEmit >= ACTIVITY_THROTTLE_MS) {
        this.lastActivityEmit = now;
        this.emit('activity');
      }
      this.buffer.push(data);
      this.emit('output', data);
    });
    this.process.onExit(({ exitCode }) => {
      this.exited = true;
      this.exitCode = exitCode;
      // Give the descriptor back BEFORE anyone reacts to the exit. A listener
      // that spawns a replacement pane — which is exactly what the serve
      // supervisor does — would otherwise be asking for a pty while this one
      // still holds the slot it just finished with.
      releasePtyHandle(this.process);
      // A recycled number must not keep looking like ours.
      disownPty(this.ptyFd);
      this.emit('exit', exitCode);
    });
    if (this.spec.startup_cmd) {
      // Small delay so the shell has time to print its prompt first; harmless
      // for headless shells, makes the UX nicer for interactive ones. Tracked
      // so kill() can cancel before we try to write to a dead PTY.
      const cmd = this.spec.startup_cmd;
      this.startupTimer = setTimeout(() => {
        this.startupTimer = null;
        if (this.exited) return;
        try {
          this.process?.write(`${cmd}\n`);
        } catch {
          // PTY closed in the gap; ignore.
        }
      }, 50);
    }
  }

  write(data: string): void {
    this.process?.write(data);
    if (this.needsAttention) {
      this.needsAttention = false;
      // Emit on the true→false transition so the manager broadcasts the
      // clear immediately. Symmetric with the false→true emit in onData;
      // without this the cleared state would wait for the next cmd-poll
      // tick (~10s) to reach the cache and the UI dot would linger.
      // Emitted AFTER the PTY write so "attention cleared" implies the
      // user input actually reached the shell.
      this.emit('attention-changed', false);
    }
  }

  /** True iff this pane has rung BEL since the user last interacted with it. */
  getNeedsAttention(): boolean {
    return this.needsAttention;
  }

  /** Clear the attention flag without writing input (e.g. user opened the tab). */
  markSeen(): void {
    if (this.needsAttention) {
      this.needsAttention = false;
      // See write() — emit so the clear broadcasts eagerly, not on the
      // next 10s cmd-poll tick.
      this.emit('attention-changed', false);
    }
  }

  /** Latest terminal title emitted via OSC 0/1/2, or null if no title set yet. */
  getCurrentTitle(): string | null {
    return this.currentTitle;
  }

  /**
   * Best-effort async lookup of the foreground process command in this
   * pane's controlling tty. Used as a fallback display name when the
   * running program doesn't set a terminal title. Returns null if the
   * process is gone, ps doesn't behave as expected, or the foreground
   * pgid couldn't be resolved.
   *
   * Async (vs the older execFileSync version) so polling many panes in
   * parallel doesn't block the event loop while ps runs. The two ps
   * calls per pane each cost a few ms; in aggregate that adds up.
   */
  async getForegroundCommand(): Promise<string | null> {
    if (!this.process || this.exited) return null;
    try {
      // tpgid = the process group ID currently in the foreground of the
      // pty's controlling terminal. For a shell sitting at a prompt this
      // equals the shell's own pid. While running e.g. `vim` it's vim.
      const tpgidResult = await execFileAsync(
        'ps',
        ['-p', String(this.process.pid), '-o', 'tpgid='],
        { timeout: 1500, encoding: 'utf-8' },
      );
      const tpgid = Number(tpgidResult.stdout.trim());
      if (!Number.isFinite(tpgid) || tpgid <= 0) return null;
      // Prefer `args=` (full command line) over `comm=` (basename only)
      // so we can show "pnpm dev:tui" instead of just "pnpm" or "node".
      const argsResult = await execFileAsync('ps', ['-p', String(tpgid), '-o', 'args='], {
        timeout: 1500,
        encoding: 'utf-8',
      });
      const args = argsResult.stdout.trim();
      if (!args) return null;
      return prettifyCommand(args);
    } catch {
      return null;
    }
  }

  /**
   * Report a client's terminal size. Last-writer-wins: the PTY adopts this
   * size immediately. Correctness against phantom/stale viewers is enforced
   * client-side — only a visible tab sends resizes (see the connectedClients
   * comment near the field declaration). Also registers the client id so
   * clientCount() reflects it even if this is its first message.
   */
  setClientSize(clientId: string, cols: number, rows: number): void {
    this.connectedClients.add(clientId);
    if (cols < 1 || rows < 1) return;
    // Sanity floor, mirroring the web client's MIN_COLS/MIN_ROWS: a
    // well-behaved client never sends below 20x5 (its fit paths refuse
    // to), so anything smaller is a buggy/stale client measuring a
    // degenerate viewport. Observed in the wild as an 8x4 SIGWINCH storm
    // from a backgrounded mobile browser that blanked every other view of
    // the pane. proxyAttach drops these before they reach a running ptyd;
    // this guard makes ptyd itself safe once it's eventually restarted.
    // Kept below real device minimums — a large-font phone is ~36 cols.
    if (cols < 20 || rows < 5) {
      console.warn(
        `[size] pane=${this.spec.id} client=${clientId.slice(-6)} REJECTED sub-floor ${cols}x${rows}`,
      );
      return;
    }
    if (cols === this.cols && rows === this.rows) return;
    const prevCols = this.cols;
    const prevRows = this.rows;
    this.cols = cols;
    this.rows = rows;
    if (!this.process) return;
    try {
      this.process.resize(cols, rows);
    } catch (err) {
      // PTY may have exited mid-resize. Roll back our local tracker so the
      // next resize call won't dedup against state we never applied.
      this.cols = prevCols;
      this.rows = prevRows;
      const stack = err instanceof Error && err.stack ? err.stack : undefined;
      console.error(
        `[size] pane=${this.spec.id} client=${clientId.slice(-6)} FAILED ${prevCols}x${prevRows} → ${cols}x${rows} err=${String(err)}${stack ? `\n${stack}` : ''}`,
      );
    }
  }

  /**
   * Drop a client from the connected set (call on disconnect). The PTY keeps
   * its last size — there is no recompute. The next resize from any remaining
   * (visible) client updates it.
   */
  removeClient(clientId: string): void {
    this.connectedClients.delete(clientId);
  }

  /** Number of clients currently connected to this pane. */
  clientCount(): number {
    return this.connectedClients.size;
  }

  kill(signal: NodeJS.Signals = 'SIGHUP'): void {
    this.exitCause = 'killed';
    if (this.startupTimer) {
      clearTimeout(this.startupTimer);
      this.startupTimer = null;
    }
    if (!this.process || this.exited) return;
    try {
      this.process.kill(signal);
    } catch {
      // Already dead.
    }
  }

  getExitCause(): 'natural' | 'killed' {
    return this.exitCause;
  }

  isExited(): boolean {
    return this.exited;
  }

  getExitCode(): number {
    return this.exitCode;
  }

  snapshot(): string {
    return this.buffer.snapshot();
  }

  /**
   * Best-effort lookup of the shell's current working directory via lsof on
   * the PTY process pid. Reflects wherever the user cd'd to inside the shell,
   * which is what we want when spawning a sibling pane that should "inherit"
   * the cwd. Returns null if the process is gone or lsof isn't available.
   */
  getCurrentCwd(): string | null {
    if (!this.process || this.exited) return null;
    try {
      const output = execFileSync(
        'lsof',
        ['-p', String(this.process.pid), '-F', 'n', '-a', '-d', 'cwd'],
        { timeout: 1500, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] },
      );
      for (const line of output.split('\n')) {
        // lsof -F n prefixes name fields with 'n'
        if (line.startsWith('n/')) return line.slice(1);
      }
    } catch {
      // lsof missing, process gone, or timed out
    }
    return null;
  }

  override on(event: 'output', listener: Listener<[string]>): this;
  override on(event: 'exit', listener: Listener<[number]>): this;
  override on(event: 'attention-changed', listener: Listener<[boolean]>): this;
  override on(event: 'activity', listener: Listener<[]>): this;
  override on(event: 'urls-seen', listener: Listener<[string[], AppUrlMarker[]]>): this;
  override on(event: string, listener: (...args: any[]) => void): this {
    return super.on(event, listener);
  }

  override off(event: 'output', listener: Listener<[string]>): this;
  override off(event: 'exit', listener: Listener<[number]>): this;
  override off(event: 'attention-changed', listener: Listener<[boolean]>): this;
  override off(event: 'activity', listener: Listener<[]>): this;
  override off(event: 'urls-seen', listener: Listener<[string[], AppUrlMarker[]]>): this;
  override off(event: string, listener: (...args: any[]) => void): this {
    return super.off(event, listener);
  }
}
