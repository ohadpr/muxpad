import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import type Database from 'better-sqlite3';
import { LOCAL_NODE_ID, NodeStore } from '../store/NodeStore.js';
import { findTranscript, muxpadLocate } from './TranscriptReader.js';

/**
 * MAY THIS SERVER READ THIS PANE'S TRANSCRIPT FROM ITS OWN DISK?
 *
 * ── WHY A CHOKEPOINT, AND WHY THE RETURN TYPE IS NOT `string | null` ─────
 *
 * The transcript locators search BY SESSION ID on the server's filesystem,
 * with no notion of which machine a pane belongs to. A trust review found what
 * that allows: a compromised host reports its own pane's sid as some PERSONAL
 * chat's sid — the runner `hello` validates the sid's SHAPE and nothing more —
 * and the server then serves that conversation as the remote pane's history.
 * Session ids are not secret; they sit in plain sight as `--resume <sid>`.
 *
 * I first "fixed" this at two call sites and wrote a commit saying the server
 * "never" reads its own disk for another machine's chat. A second review
 * counted the readers: there were seven, and I had gated two. The remaining
 * five were `has-messages`, `worker-answer`, `headline`'s `readRecentTurns`,
 * `summarize` and the archiver. One chokepoint closes all of them, and a new
 * reader that forgets to ask simply has no path to call.
 *
 * ── THE THREE ANSWERS MUST STAY APART ────────────────────────────────────
 *
 * `string | null` would be a trap, because `null` reads naturally as "there is
 * no transcript" — and for one caller that is the DESTRUCTIVE answer.
 * `agentPaneHasMessages` treats "no file" as "this chat never spoke", and its
 * own comment says a false negative there is a destroyed conversation. So a
 * remote pane must make it answer TRUE, not false.
 *
 * Hence a discriminated result. A caller has to decide what "not mine to read"
 * means for its own job, and cannot get there by accident:
 *
 *   local     · the pane is here and the file is at `path`
 *   absent    · the pane is here and has written nothing yet
 *   elsewhere · the pane lives on another machine. NOT absent. Whatever the
 *               safe direction is for this caller, it is not "no history".
 *
 * ── REMOTE READS STILL GO THROUGH THIS CHOKEPOINT ────────────────────────
 *
 * {@link readTranscriptForPane} is the async counterpart for callers that can
 * wait on the host link. It asks {@link transcriptForPane} first: local panes
 * read this disk, unknown panes are refused without touching disk or network,
 * and remote panes ask ONLY the link belonging to `access.nodeId` for a
 * bounded head/tail window of that machine's file.
 */
export type TranscriptAccess =
  | { kind: 'local'; path: string }
  | { kind: 'absent' }
  | { kind: 'elsewhere'; nodeId: string };

/** Which bounded window of a transcript to read. */
export type TranscriptReadMode = 'tail' | 'head' | 'both';

/** Bounded lines read from one transcript file (local or remote). */
export interface TranscriptWindow {
  /** For `tail`, the tail lines; for `head`, the head lines; for `both`, the
   *  head lines (or the whole file when `complete` is true). */
  lines: string[];
  /** Present only for `both` when the file exceeded `2 * maxBytes`. */
  tailLines?: string[];
  /** True when the window covered the entire file. Load-bearing for
   *  `agentPaneHasMessages` (so a truncated head with no user turn yet still
   *  fails closed) and for `rebaseBriefing` (so a short chat is not split
   *  into duplicate opening/recent sections). */
  complete: boolean;
}

/** Answer from the remote host link for one bounded transcript read. */
export type RemoteTranscriptRead =
  | {
      kind: 'lines';
      lines: string[];
      tailLines?: string[];
      complete: boolean;
      assistant: string;
    }
  | { kind: 'absent' }
  | { kind: 'unavailable'; reason: string };

/** Transport hook wired at boot to `HostLinks.readTranscript`. */
export type RemoteTranscriptReader = (req: {
  nodeId: string;
  paneId: string;
  sid?: string | null;
  assistant?: string | null;
  mode: TranscriptReadMode;
  maxBytes: number;
}) => Promise<RemoteTranscriptRead>;

/** Result of {@link readTranscriptForPane}. Keeps `absent` apart from
 *  `unavailable` for the same reason {@link TranscriptAccess} does: an
 *  unreachable remote host is NOT an empty chat. */
export type TranscriptLinesResult =
  | {
      kind: 'lines';
      lines: string[];
      tailLines?: string[];
      complete: boolean;
      assistant: string;
      remote: boolean;
    }
  | { kind: 'absent' }
  | { kind: 'unavailable'; nodeId: string; reason: string };

let installedRemoteReader: RemoteTranscriptReader | null = null;

/**
 * Install the process-wide remote transcript reader (wired once in `index.ts`
 * to `HostLinks.readTranscript`, or swapped per test).
 *
 * Registered on the chokepoint rather than threaded through every route,
 * writer and scheduler signature: every async reader goes through
 * {@link readTranscriptForPane}, so one hook lights up every caller while
 * still allowing explicit per-call `remote` overrides in unit tests.
 */
export function setRemoteTranscriptReader(reader: RemoteTranscriptReader | null): void {
  installedRemoteReader = reader;
}

/**
 * Read a bounded head, tail, or head+tail window of a JSONL file as complete
 * lines, dropping any partial line cut at a byte boundary.
 *
 * Shared between local reads in {@link readTranscriptForPane} and the node
 * agent's `transcript/read` handler so local and remote callers see identical
 * line-splitting and `complete` semantics regardless of where the file lives.
 */
export function readTranscriptWindow(
  path: string,
  mode: TranscriptReadMode,
  maxBytes: number,
): TranscriptWindow {
  const cap = Math.max(1, Math.floor(maxBytes));
  const fd = openSync(path, 'r');
  try {
    const size = fstatSync(fd).size;
    if (size <= 0) return { lines: [], complete: true };

    const readRange = (from: number, len: number): Buffer => {
      const buf = Buffer.allocUnsafe(len);
      let off = 0;
      while (off < len) {
        const n = readSync(fd, buf, off, len - off, from + off);
        if (n <= 0) break;
        off += n;
      }
      return buf.subarray(0, off);
    };

    if (mode === 'tail') {
      const from = Math.max(0, size - cap);
      let text = readRange(from, size - from).toString('utf8');
      if (from > 0) {
        // Snap past the (possibly partial) first line so we never parse a torn one.
        const nl = text.indexOf('\n');
        text = nl === -1 ? '' : text.slice(nl + 1);
      }
      return { lines: text.split('\n'), complete: from === 0 };
    }

    if (mode === 'head') {
      const len = Math.min(size, cap);
      const lines = readRange(0, len).toString('utf8').split('\n');
      // A truncated read almost certainly cut the last line in half.
      if (len < size) lines.pop();
      return { lines, complete: len >= size };
    }

    // mode === 'both'
    if (size <= cap * 2) {
      return { lines: readRange(0, size).toString('utf8').split('\n'), complete: true };
    }
    const headLines = readRange(0, cap).toString('utf8').split('\n');
    headLines.pop(); // drop trailing partial line at the byte boundary
    const tailRaw = readRange(size - cap, cap).toString('utf8');
    const nl = tailRaw.indexOf('\n');
    const tailText = nl === -1 ? '' : tailRaw.slice(nl + 1);
    return {
      lines: headLines,
      tailLines: tailText.split('\n'),
      complete: false,
    };
  } finally {
    closeSync(fd);
  }
}

/**
 * Resolve a pane's transcript, refusing anything that is not this machine's.
 *
 * `assistant` picks the locator cascade: Claude writes
 * `~/.claude/projects/**<sid>.jsonl`, codex/cursor write the muxpad-normalised
 * log. Unknown/absent is treated as non-Claude, which is the cheaper lookup
 * and the correct one for every backend muxpad writes itself.
 *
 * A pane with NO ROW is `elsewhere`, not `local`. {@link NodeStore.nodeForPane}
 * maps a missing pane to `local` — correct for its own purpose, since that is
 * the pre-migration meaning — but here it would turn "I have never heard of
 * this pane" into "go ahead and search my disk by this id", which is precisely
 * the sid-swap the chokepoint exists to stop.
 */
export function transcriptForPane(
  db: Database.Database,
  paneId: string,
  sid: string | null | undefined,
  assistant?: string | null,
): TranscriptAccess {
  const row = db.prepare('SELECT node_id FROM panes WHERE id = ?').get(paneId) as
    | { node_id: string | null }
    | undefined;
  if (!row) return { kind: 'elsewhere', nodeId: 'unknown' };
  const nodeId = row.node_id ?? LOCAL_NODE_ID;
  if (nodeId !== LOCAL_NODE_ID) return { kind: 'elsewhere', nodeId };
  if (!sid) return { kind: 'absent' };
  const path = (assistant === 'claude' ? findTranscript(sid) : null) ?? muxpadLocate(sid);
  return path ? { kind: 'local', path } : { kind: 'absent' };
}

/**
 * Read a bounded window of a pane's transcript — from this disk when local, or
 * over the pane's host link when remote.
 *
 * Security invariants preserved from {@link transcriptForPane}:
 *   · A remote pane NEVER searches this server's disk; its read goes only to
 *     the link belonging to `access.nodeId`.
 *   · An unknown pane (no row in `panes`) returns `unavailable` immediately —
 *     never touches disk, never dials a host.
 *   · An unreachable host returns `unavailable`, NEVER `absent`, so callers
 *     like `agentPaneHasMessagesAsync` and `lastMessagesForTabs` can still
 *     distinguish "offline" from "empty chat".
 */
export async function readTranscriptForPane(
  db: Database.Database,
  paneId: string,
  sid: string | null | undefined,
  assistant: string | null | undefined,
  opts: {
    mode: TranscriptReadMode;
    maxBytes: number;
    /** Test seam: overrides the process-wide reader when provided. */
    remote?: RemoteTranscriptReader | null;
  },
): Promise<TranscriptLinesResult> {
  const access = transcriptForPane(db, paneId, sid, assistant);
  if (access.kind === 'absent') return { kind: 'absent' };
  if (access.kind === 'local') {
    try {
      const win = readTranscriptWindow(access.path, opts.mode, opts.maxBytes);
      return {
        kind: 'lines',
        lines: win.lines,
        ...(win.tailLines ? { tailLines: win.tailLines } : {}),
        complete: win.complete,
        assistant: assistant ?? 'claude',
        remote: false,
      };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return { kind: 'absent' };
      return {
        kind: 'unavailable',
        nodeId: LOCAL_NODE_ID,
        reason: (err as Error).message || 'unreadable transcript',
      };
    }
  }
  if (access.nodeId === 'unknown') {
    return { kind: 'unavailable', nodeId: 'unknown', reason: 'unknown pane' };
  }
  const reader = opts.remote !== undefined ? opts.remote : installedRemoteReader;
  if (!reader) {
    return {
      kind: 'unavailable',
      nodeId: access.nodeId,
      reason: 'no remote transcript reader configured',
    };
  }
  try {
    const res = await reader({
      nodeId: access.nodeId,
      paneId,
      sid: sid ?? null,
      assistant: assistant ?? null,
      mode: opts.mode,
      maxBytes: opts.maxBytes,
    });
    if (res.kind === 'absent') return { kind: 'absent' };
    if (res.kind === 'unavailable') {
      return { kind: 'unavailable', nodeId: access.nodeId, reason: res.reason };
    }
    return {
      kind: 'lines',
      lines: res.lines,
      ...(res.tailLines ? { tailLines: res.tailLines } : {}),
      complete: res.complete,
      assistant: res.assistant,
      remote: true,
    };
  } catch (err) {
    return {
      kind: 'unavailable',
      nodeId: access.nodeId,
      reason: (err as Error).message || 'remote transcript read failed',
    };
  }
}

/**
 * Is this pane's history readable here at all?
 *
 * For the callers that only need the yes/no and have their own handling for
 * the file itself. Deliberately NOT a `path` helper — that would re-create the
 * `string | null` trap one layer up.
 */
export function transcriptIsLocal(db: Database.Database, paneId: string): boolean {
  const row = db.prepare('SELECT node_id FROM panes WHERE id = ?').get(paneId) as
    | { node_id: string | null }
    | undefined;
  return !!row && (row.node_id ?? LOCAL_NODE_ID) === LOCAL_NODE_ID;
}

/**
 * The NAME of the machine a pane runs on, or null when it runs here.
 *
 * Null for local is the whole point: callers use it as "is this remote", so
 * there is one question and not two. A node row deleted from under a live pane
 * is named by its id rather than reported as local — that is the single thing
 * an indicator like this must never get wrong.
 */
export function remoteHostName(db: Database.Database, paneId: string): string | null {
  const row = db.prepare('SELECT node_id FROM panes WHERE id = ?').get(paneId) as
    | { node_id: string | null }
    | undefined;
  const nodeId = row?.node_id ?? LOCAL_NODE_ID;
  if (nodeId === LOCAL_NODE_ID) return null;
  return new NodeStore(db).get(nodeId)?.name ?? nodeId;
}

/** The node a pane belongs to, for a message that names the machine. */
export function nodeLabelForPane(db: Database.Database, paneId: string): string {
  return new NodeStore(db).get(new NodeStore(db).nodeForPane(paneId))?.name ?? 'another machine';
}
