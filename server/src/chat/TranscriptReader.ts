import {
  appendFileSync,
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { type ChatEvent, expandChatEvent, normalizeTranscriptLine } from '@muxpad/shared';
import { poolProjectsDir } from '../claude-accounts/pool.js';

/**
 * muxpad-owned normalized transcript log — used by backends (Codex/Cursor) that
 * don't write a Claude-format JSONL file. The runner appends ready-made
 * ChatEvents here as it streams a turn; the server tails it with the identity
 * normalizer below. Keyed by the backend's session ref (stable across resume).
 */
export function muxpadTranscriptDir(): string {
  return join(process.env.MUXPAD_DATA_DIR ?? join(homedir(), '.muxpad'), 'agent-transcripts');
}
export function muxpadTranscriptPath(sid: string): string {
  return join(muxpadTranscriptDir(), `${sid}.jsonl`);
}
/** Locator for a muxpad log (mirrors findTranscript's null-until-exists shape). */
export function muxpadLocate(sid: string): string | null {
  const p = muxpadTranscriptPath(sid);
  try {
    return statSync(p).isFile() ? p : null;
  } catch {
    return null;
  }
}
/** Our own log lines already ARE ChatEvents — no schema translation. Still
 *  passed through `expandChatEvent`, which splits a cron fire's marker off its
 *  prompt exactly as the Claude path does, so every backend renders a fire the
 *  same way. */
export function identityNormalize(obj: unknown): ChatEvent[] {
  return obj && typeof obj === 'object' ? expandChatEvent(obj as ChatEvent) : [];
}
/** Append one ChatEvent to a session's muxpad log (best-effort, creates dir). */
export function appendTranscriptEvent(sid: string, event: ChatEvent): void {
  const p = muxpadTranscriptPath(sid);
  mkdirSync(muxpadTranscriptDir(), { recursive: true });
  appendFileSync(p, `${JSON.stringify(event)}\n`);
}

/**
 * Move a session's accumulated log to a new id. Codex/Cursor mint a fresh
 * provider id when a resume re-mints or falls back to a new session; the log is
 * keyed by that id and the server tails whatever id the runner hellos, so
 * without this the pre-change conversation would orphan under the old filename.
 * Best-effort: prepends the old history to the (usually empty) new file, then
 * removes the old one. No-op if there's no old log or the ids match.
 */
export function migrateTranscript(oldSid: string, newSid: string): void {
  if (!oldSid || oldSid === newSid) return;
  const oldPath = muxpadTranscriptPath(oldSid);
  let prior: Buffer;
  try {
    if (!statSync(oldPath).isFile()) return;
    prior = readFileSync(oldPath);
  } catch {
    return; // no prior log to carry over
  }
  try {
    mkdirSync(muxpadTranscriptDir(), { recursive: true });
    const newPath = muxpadTranscriptPath(newSid);
    let existing: Buffer | null = null;
    try {
      existing = readFileSync(newPath);
    } catch {
      // new file doesn't exist yet — the common case
    }
    // Old history first, then anything already under the new id. Write to a
    // temp file + atomic rename so a crash mid-write can't truncate/lose an
    // existing new-id log.
    const combined = existing ? Buffer.concat([prior, existing]) : prior;
    const tmp = `${newPath}.migrating`;
    writeFileSync(tmp, combined);
    renameSync(tmp, newPath);
    rmSync(oldPath, { force: true });
  } catch {
    // best-effort — leave both files rather than lose data
  }
}

/**
 * Claude's project-directory name for a working directory.
 *
 * Non-alphanumeric characters collapse to `-`; paths whose slug exceeds 200
 * characters keep the first 200 characters plus a base-36 hash of the original
 * path — matching what `@anthropic-ai/claude-agent-sdk` computes when locating
 * a session transcript by `dir`.
 */
export function claudeProjectSlug(path: string): string {
  const slug = path.replace(/[^a-zA-Z0-9]/g, '-');
  if (slug.length <= 200) return slug;
  let hash = 0;
  for (let i = 0; i < path.length; i++) hash = (Math.imul(hash, 31) + path.charCodeAt(i)) | 0;
  return `${slug.slice(0, 200)}-${Math.abs(hash).toString(36)}`;
}

/** ~/.claude/projects (or $CLAUDE_CONFIG_DIR/projects) — the server's own
 *  login. Where transcripts are unless the account pool owns them. */
export function ownProjectsDir(): string {
  const base = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
  return join(base, 'projects');
}

/** Where Claude transcripts are written: the muxpad pool profile's `projects`
 *  when the account pool is in pool mode (claude-accounts/pool.ts
 *  `poolProjectsDir`), otherwise the server's own login's. */
export function projectsDir(): string {
  return poolProjectsDir() ?? ownProjectsDir();
}

/**
 * Locate a session's transcript by its id. The filename IS the session-id
 * (a UUID) and is globally unique, so we scan project dirs for `<sid>.jsonl`
 * rather than trying to invert the lossy cwd→dir-name encoding (the encoding
 * collapses every non-alphanumeric char to `-`, so it isn't reversible —
 * opcode/CloudCLI hit the same wall). Returns null until the file exists
 * (Claude creates it on the first prompt, not at launch).
 */
export function findTranscript(sid: string, dir?: string): string | null {
  if (dir !== undefined) return findTranscriptIn(sid, dir);
  // A chat that started before the install moved to the pool wrote its file
  // under the server's own login; one that started after, under the pool.
  // Look where new files go first, then where old ones are.
  const pool = poolProjectsDir();
  return (pool && findTranscriptIn(sid, pool)) || findTranscriptIn(sid, ownProjectsDir());
}

/**
 * `findTranscript`, for code about to RESUME the session under a pooled
 * account.
 *
 * A pooled account's `projects` is the pool root, so the SDK resumes only
 * from there. A chat that began before the install moved to the pool has its
 * file under the server's own login instead: found, then not resumable — the
 * session would fail or silently start empty. So the file is COPIED into the
 * pool (same project slug, original left in place) and the pool path is
 * returned. Only this session's file, and only when asked to resume it.
 */
export function findTranscriptForResume(sid: string): string | null {
  const pool = poolProjectsDir();
  const found = findTranscript(sid);
  if (!pool || !found || found.startsWith(`${pool}/`)) return found;
  try {
    const slug = basename(dirname(found));
    const destDir = join(pool, slug);
    mkdirSync(destDir, { recursive: true, mode: 0o700 });
    const dest = join(destDir, `${sid}.jsonl`);
    if (!existsSync(dest)) copyFileSync(found, dest);
    return dest;
  } catch {
    return found;
  }
}

function findTranscriptIn(sid: string, dir: string): string | null {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return null;
  }
  // A session can have MORE than one `<sid>.jsonl` — Claude keys the transcript
  // dir by cwd, so switching an agent's folder makes it write a fresh file under
  // the new cwd's project dir while the old one lingers. Return the MOST RECENTLY
  // MODIFIED match so the tail follows the file Claude is actually appending to,
  // not a stale one (first-dir-wins would silently freeze the chat post-switch).
  let best: { path: string; mtime: number } | null = null;
  for (const d of entries) {
    const candidate = join(dir, d, `${sid}.jsonl`);
    try {
      const st = statSync(candidate);
      if (st.isFile() && (!best || st.mtimeMs > best.mtime)) {
        best = { path: candidate, mtime: st.mtimeMs };
      }
    } catch {
      // not this dir
    }
  }
  return best?.path ?? null;
}

export type TailPhase = 'history' | 'live' | 'older';

export interface TranscriptTailOpts {
  onEvents: (events: ChatEvent[], phase: TailPhase) => void;
  /**
   * Fired with the session's AI-generated title whenever an `ai-title` record
   * passes through the tail (Claude writes one after the first turn and on
   * topic shifts). Not fired for `older` pages — back-scrolling must never
   * regress the name to an earlier title. Used to auto-name agent panes/tabs.
   */
  onTitle?: (title: string) => void;
  /** Override the projects dir (tests). */
  dir?: string;
  /**
   * How to find the session's transcript file. Default: Claude's
   * `findTranscript` (scan ~/.claude/projects for `<sid>.jsonl`). Non-Claude
   * backends pass {@link muxpadLocate} to read the runner-written normalized log.
   */
  locate?: (sid: string) => string | null;
  /**
   * How to turn one raw JSONL line-object into ChatEvents. Default: Claude's
   * `normalizeTranscriptLine`. Non-Claude backends pass {@link identityNormalize}
   * (their log lines already ARE ChatEvents).
   */
  normalize?: (obj: unknown) => ChatEvent[];
  /** Poll interval for `start()`. Tests drive `tick()` directly instead. */
  pollMs?: number;
  /**
   * When set, the initial history load reads only the last ~this many bytes of
   * the file (snapped to a line boundary) instead of the whole thing — so
   * opening a chat with a 90 MB transcript doesn't ship 90 MB over the socket.
   * Older history is fetched on demand via {@link loadOlder}. Undefined = load
   * the whole file (the original behaviour).
   */
  tailBytes?: number;
  /**
   * Grow the initial tail window (up to 8× tailBytes) until it holds at
   * least this many complete lines — a fixed byte window starves on
   * image-heavy transcripts whose single lines run to hundreds of KB.
   * Default 30; tests pin it lower to exercise pure byte-window paging.
   */
  minHistoryLines?: number;
}

const NL = 0x0a; // '\n' — newline byte, for line-boundary math on the raw buffer

/**
 * Tails a Claude transcript file for one session id: emits `history` (either the
 * whole file, or just the recent tail when `tailBytes` is set), then streams
 * appended lines as `live`. Byte-offset based with a carry buffer, so a
 * half-written trailing line is never parsed until its newline lands. If the
 * file shrinks (a `/compact` rewrite), it resets and re-emits as `history` — the
 * client dedupes by event id.
 *
 * With `tailBytes`, `loadOlder()` walks backward a chunk at a time (emitting
 * `older`) so the client can page in earlier messages on scroll-up. All offset
 * math is on raw bytes (not decoded chars) so multibyte UTF-8 can't desync it.
 *
 * S1 (docs/plans/2026-07-01-...) confirmed this is safe against a live writer:
 * lines land newline-delimited and atomically.
 */
export class TranscriptTail {
  private offset = 0; // live read pointer — sits at EOF after init
  private carry = ''; // trailing partial line, prepended to the next live read
  private historyStart = 0; // byte offset of the oldest loaded line (for loadOlder)
  private initialized = false;
  private path: string | null = null;
  private timer: ReturnType<typeof setInterval> | undefined;
  private closed = false;

  constructor(
    private readonly sid: string,
    private readonly opts: TranscriptTailOpts,
  ) {}

  /** Begin polling. Fires an immediate tick, then every `pollMs` (default 250). */
  start(): void {
    this.tick();
    this.timer = setInterval(() => this.tick(), this.opts.pollMs ?? 250);
  }

  /** One read cycle. Public so tests can drive it without timers. */
  tick(): void {
    if (this.closed) return;
    if (!this.path) {
      const locate = this.opts.locate ?? ((sid) => findTranscript(sid, this.opts.dir));
      this.path = locate(this.sid);
      if (!this.path) return; // file not created yet (no first prompt)
    }
    let size: number;
    try {
      size = statSync(this.path).size;
    } catch {
      this.path = null; // vanished (moved/deleted); re-resolve next tick
      return;
    }
    if (!this.initialized) {
      // Set BEFORE loadHistory: its failure paths reset `initialized` to false
      // to retry next tick — assigning after the call would clobber that signal
      // and the next tick would misread the whole file as a `live` append.
      this.initialized = true;
      this.loadHistory(size);
      return;
    }
    if (size < this.offset) {
      // File shrank → rewrite/compaction. Reset and re-load history.
      this.offset = 0;
      this.carry = '';
      this.historyStart = 0;
      this.loadHistory(size);
      return;
    }
    if (size > this.offset) {
      const buf = this.readBytes(this.offset, size);
      if (!buf) return;
      this.offset = size;
      const text = this.carry + buf.toString('utf8');
      const parts = text.split('\n');
      this.carry = parts.pop() ?? ''; // trailing (possibly partial) line
      this.emit(parts, 'live');
    }
  }

  /**
   * Page in the chunk of history immediately before what's already loaded.
   * Emits those events as `older` (chronological). Returns true if still more
   * history remains before this batch, false once the file start is reached.
   */
  loadOlder(): boolean {
    if (this.closed || !this.path || this.historyStart <= 0) return false;
    const to = this.historyStart; // always a line boundary (byte after a '\n')
    const tb = this.opts.tailBytes ?? 65536;
    // The page must start on a COMPLETE line boundary before `to` or
    // historyStart can't move. A single giant line (base64 image pastes run
    // to hundreds of KB) can swallow a whole window two ways: no newline at
    // all, or its terminating newline as the window's very last byte
    // (`to - 1`) — the partial-line snap then lands exactly back on `to`,
    // emitting nothing and spinning hasMore=true forever (the "chat shows
    // one message and can't scroll" bug). Scan BACKWARD one window at a
    // time, each iteration reading only the newly extended chunk — a line
    // spanning k windows costs one pass over its bytes, not O(k²) re-reads
    // of an ever-growing range.
    let from = Math.max(0, to - tb);
    let chunkEnd = to;
    let lineStart = -1;
    for (;;) {
      if (from === 0) {
        // Reached the file start — no partial leading line to snap past.
        lineStart = 0;
        break;
      }
      const chunk = this.readBytes(from, chunkEnd);
      if (!chunk) return false;
      // First newline in this chunk, ignoring the boundary newline at
      // `to - 1` itself (it yields lineStart === to: zero progress).
      let nl = chunk.indexOf(NL);
      if (chunkEnd === to && nl === chunk.length - 1) nl = -1;
      if (nl !== -1) {
        lineStart = from + nl + 1;
        break;
      }
      chunkEnd = from;
      from = Math.max(0, from - tb);
    }
    this.historyStart = lineStart;
    const out = this.readBytes(lineStart, to);
    if (!out) return false;
    // The range ends at `to` (a line boundary), so the last split part is ''
    // — no carry to manage here; emit() skips blank lines.
    this.emit(out.toString('utf8').split('\n'), 'older');
    return this.historyStart > 0;
  }

  private loadHistory(size: number): void {
    const tb = this.opts.tailBytes;
    if (!tb || size <= tb) {
      // Whole file as history.
      const buf = this.readBytes(0, size);
      if (!buf) {
        this.initialized = false;
        return;
      }
      this.historyStart = 0;
      this.offset = size;
      const parts = buf.toString('utf8').split('\n');
      this.carry = parts.pop() ?? '';
      this.emit(parts, 'history');
      return;
    }
    // Tail only — but RECORD-count-aware, not a blind byte window: on
    // image-heavy transcripts (single lines run to hundreds of KB) a fixed
    // byte tail can hold under one screenful of records, forcing the client
    // into a burst of older-pages on every open. Grow the window until it
    // holds a reasonable number of complete lines, within a hard byte cap.
    const MIN_HISTORY_LINES = this.opts.minHistoryLines ?? 30;
    const maxWin = Math.min(size, tb * 8);
    let win = tb;
    let buf: Buffer | null = null;
    let nl = -1;
    for (;;) {
      buf = this.readBytes(size - win, size);
      if (!buf) {
        this.initialized = false;
        return;
      }
      nl = buf.indexOf(NL);
      if (win >= maxWin) break;
      if (nl !== -1) {
        let lines = 0;
        for (let i = nl; i !== -1 && lines < MIN_HISTORY_LINES; i = buf.indexOf(NL, i + 1)) {
          lines++;
        }
        if (lines >= MIN_HISTORY_LINES) break;
      }
      win = Math.min(win * 2, maxWin);
    }
    const from = size - win;
    if (nl === -1 && win < size) {
      // NO NEWLINE IN THE WHOLE WINDOW, on a file bigger than the window.
      //
      // This used to `readBytes(0, size)` — the ENTIRE transcript — and that is
      // the one thing windowing exists to prevent. `maxWin` is 8 × 128 KB, so
      // this fires whenever a transcript's final record exceeds 1 MB, and these
      // files already contain such records: the pane this was found on has six
      // lines over 1 MB in a 130 MB transcript. One of them landing last would
      // have shipped 130 MB through a websocket on every open.
      //
      // There is nothing useful to show here either way: the window holds the
      // TAIL of one record whose beginning is outside it, so it cannot be
      // parsed, and reading from 0 only buys a record so large the client
      // cannot render it. So history is empty and the tail goes live from EOF —
      // the chat is thin rather than hung, and it says so.
      //
      // `carry` is deliberately NOT seeded with the partial: it is the back
      // half of a record, and gluing the next append onto it would manufacture
      // one corrupt line instead of dropping one unreadable one.
      console.warn(
        `[transcript] ${this.path}: no record boundary in the last ${win} bytes of ${size} — history skipped, tailing live (a single record exceeds the window)`,
      );
      this.historyStart = size;
      this.offset = size;
      this.carry = '';
      this.emit([], 'history');
      return;
    }
    if (win >= size) {
      // The window reaches the file start — `buf` already holds the whole file,
      // which is bounded by maxWin, so this is a genuine full read.
      this.historyStart = 0;
      this.offset = size;
      const parts = buf.toString('utf8').split('\n');
      this.carry = parts.pop() ?? '';
      this.emit(parts, 'history');
      return;
    }
    this.historyStart = from + nl + 1;
    this.offset = size;
    const parts = buf.toString('utf8', nl + 1).split('\n');
    this.carry = parts.pop() ?? ''; // trailing partial (a live writer at EOF)
    this.emit(parts, 'history');
  }

  /** Read [from, to) as a Buffer; null if the file rotated out from under us. */
  private readBytes(from: number, to: number): Buffer | null {
    const len = to - from;
    if (len <= 0) return Buffer.alloc(0);
    try {
      const fd = openSync(this.path as string, 'r');
      const buf = Buffer.allocUnsafe(len);
      try {
        readSync(fd, buf, 0, len, from);
      } finally {
        closeSync(fd);
      }
      return buf;
    } catch {
      // Rotated/removed between statSync and open (a /compact rewrite or a
      // resume rotating the file). Never throw out of the poll timer — drop the
      // path and re-resolve next tick.
      this.path = null;
      return null;
    }
  }

  private emit(lines: string[], phase: TailPhase): void {
    const events: ChatEvent[] = [];
    for (const line of lines) {
      if (!line.trim()) continue;
      let obj: unknown;
      try {
        obj = JSON.parse(line);
      } catch {
        continue; // torn/garbage line — skip, never break the feed
      }
      if (
        phase !== 'older' &&
        this.opts.onTitle &&
        typeof obj === 'object' &&
        obj !== null &&
        (obj as { type?: unknown }).type === 'ai-title' &&
        typeof (obj as { aiTitle?: unknown }).aiTitle === 'string'
      ) {
        this.opts.onTitle((obj as { aiTitle: string }).aiTitle);
      }
      events.push(...(this.opts.normalize ?? normalizeTranscriptLine)(obj));
    }
    if (events.length) this.opts.onEvents(events, phase);
  }

  close(): void {
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
  }
}
