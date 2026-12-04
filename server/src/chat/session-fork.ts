// FORK A SESSION — a new session id that starts with another one's history.
//
// Done on disk, by the server, BEFORE the new chat's runner exists, rather than
// by asking the runner for the SDK's `forkSession`. The reason is respawns:
// muxpad's whole durability story is "the pane's startup command is
// `muxpad agent --resume <sid>`", and with the SDK flag the forked id is not
// known until the child's init frame — a respawn in that window resumes the
// SOURCE, i.e. two chats appending to one conversation. A fork that already
// exists as a file has none of that: the new chat is an ordinary `--resume`
// from its first boot, through every machine already in place (findTranscript,
// history replay, has-messages, the resume repair).
//
// The Claude copy follows what Claude Code's own `--fork-session` writes,
// measured on a forked transcript: every chain line is copied, its `uuid`
// re-minted and `parentUuid` re-linked, `sessionId` set to the new id, and
// `forkedFrom: {sessionId, messageUuid}` added. Metadata lines (titles, cost
// state, queue ops, file-history snapshots) are not carried.
//
// Codex rewrites only the thread id in the rollout's own identity fields and
// copies every other line byte-for-byte. That is best effort — the rollout
// format moves between Codex versions, and Codex forks whole only.
import { randomBytes, randomUUID } from 'node:crypto';
import {
  constants,
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { type ChatEvent, isPlumbingUserText } from '@muxpad/shared';
import type Database from 'better-sqlite3';
import { codexHome } from '../codex-models.js';
import {
  claudeProjectSlug,
  findTranscript,
  muxpadLocate,
  muxpadTranscriptDir,
  muxpadTranscriptPath,
} from './TranscriptReader.js';

export type ForkableBackend = 'claude' | 'codex';

type Obj = Record<string, unknown>;

const SID_RE = /^[A-Za-z0-9._-]{1,128}$/;

function parseLines(raw: string): Array<Obj | null> {
  return raw.split('\n').map((l) => {
    if (!l.trim()) return null;
    try {
      const o = JSON.parse(l);
      return o && typeof o === 'object' ? (o as Obj) : null;
    } catch {
      return null;
    }
  });
}

/** Write a file that must not already exist — a fork never overwrites. */
function writeExclusive(path: string, body: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(path, 'wx');
  try {
    writeFileSync(fd, body);
  } catch (error) {
    rmSync(path, { force: true });
    throw error;
  } finally {
    closeSync(fd);
  }
}

// ── Claude ───────────────────────────────────────────────────────────────────

const CHAIN_TYPES = new Set(['user', 'assistant', 'attachment', 'system']);

function isChain(o: Obj): boolean {
  return typeof o.uuid === 'string' && CHAIN_TYPES.has(String(o.type)) && 'parentUuid' in o;
}

function contentBlocks(o: Obj): Array<Obj> {
  const c = (o.message as { content?: unknown } | undefined)?.content;
  return Array.isArray(c) ? (c.filter((b) => b && typeof b === 'object') as Obj[]) : [];
}

/** Synthetic Claude Code XML wrappers that sit inside `user` entries but are
 *  not turns a person typed. Narrower than `startsWith('<')` because muxpad's
 *  own Chat-mode (`<muxpad-mode>`) and `@mention` (`<muxpad-mention>`) prompts
 *  — as well as a user pasting HTML/JSX — legitimately start with `<`. */
function isHarnessPlumbing(text: string): boolean {
  const t = text.trimStart();
  return (
    isPlumbingUserText(t) ||
    t.startsWith('<system-reminder>') ||
    t.startsWith('<task-notification>')
  );
}

/** A prompt a person typed (not a tool result, not harness plumbing). */
function isHumanPrompt(o: Obj): boolean {
  if (o.type !== 'user' || o.isMeta === true || o.isSidechain === true) return false;
  const c = (o.message as { content?: unknown } | undefined)?.content;
  if (typeof c === 'string') return c.trim().length > 0 && !isHarnessPlumbing(c);
  const blocks = contentBlocks(o);
  if (blocks.some((b) => b.type === 'tool_result')) return false;
  return blocks.some(
    (b) =>
      b.type === 'text' &&
      typeof b.text === 'string' &&
      b.text.trim().length > 0 &&
      !isHarnessPlumbing(b.text),
  );
}

/** Claude Code writes one JSONL entry per content block of an assistant API
 *  message (thinking, text, tool_use), all sharing `message.id`. */
function assistantMessageId(o: Obj): string | null {
  if (o.type !== 'assistant') return null;
  const id = (o.message as { id?: unknown } | undefined)?.id;
  return typeof id === 'string' && id ? id : null;
}

/**
 * Walk the active linear conversation from its newest non-sidechain entry back
 * along `parentUuid` (and `logicalParentUuid` across `compact_boundary`),
 * stepping through non-chain bookkeeping entries (like `progress`) without
 * carrying them.
 *
 * Walking the tree instead of scanning the file flatly drops abandoned/rewound
 * branches and sidechains: without this, a single unclosed `tool_use` on an
 * earlier crashed or rewound branch stays in the open-tool set forever and
 * truncates every subsequent turn out of the fork.
 */
function activeChain(lines: Array<Obj | null>, targetUuid?: string | null): Obj[] {
  const byUuid = new Map<string, Obj>();
  let leaf: Obj | null = null;
  for (const o of lines) {
    if (!o || typeof o.uuid !== 'string') continue;
    byUuid.set(o.uuid, o);
    if (isChain(o) && o.isSidechain !== true) leaf = o;
  }
  if (!leaf) return [];
  const walkFrom = (start: Obj): Obj[] => {
    const rev: Obj[] = [];
    const seen = new Set<string>();
    let cur: Obj | undefined = start;
    while (cur && typeof cur.uuid === 'string' && !seen.has(cur.uuid)) {
      seen.add(cur.uuid);
      if (isChain(cur) && cur.isSidechain !== true) rev.push(cur);
      const nextId: string | null =
        typeof cur.parentUuid === 'string'
          ? cur.parentUuid
          : typeof cur.logicalParentUuid === 'string'
            ? cur.logicalParentUuid
            : null;
      cur = nextId ? byUuid.get(nextId) : undefined;
    }
    rev.reverse();
    return rev;
  };
  const main = walkFrom(leaf);
  if (targetUuid && !main.some((o) => o.uuid === targetUuid)) {
    const target = byUuid.get(targetUuid);
    if (target && isChain(target) && target.isSidechain !== true) {
      return walkFrom(target);
    }
  }
  return main;
}

export interface ClaudeForkResult {
  path: string;
  sid: string;
  /** Chain lines carried into the fork. */
  messages: number;
  /** The directory where the fork resumes. */
  cwd: string | null;
}

/**
 * Copy a Claude transcript into a new session beside it.
 *
 * `at` (a message uuid, or a ChatEvent id `<uuid>:<n>`) cuts the history at
 * the END OF THE TURN that message belongs to — the next prompt a person typed
 * starts what is left out. A cut in the middle of a turn would leave a tool
 * call with no result, which the API refuses on the very next message.
 *
 * For the same reason the copy always ends at a CONSISTENT point: trailing
 * lines are dropped back to the last place where every tool call has its
 * result. That matters for the case this exists for — forking a chat that is
 * busy right now, mid-tool-call.
 */
export function forkClaudeTranscript(
  srcPath: string,
  opts: { newSid?: string; at?: string | null; cwd?: string } = {},
): ClaudeForkResult {
  const newSid = opts.newSid ?? randomUUID();
  const lines = parseLines(readFileSync(srcPath, 'utf8'));
  const atUuid = opts.at ? opts.at.split(':')[0] : null;
  const chain = activeChain(lines, atUuid);
  if (chain.length === 0) throw new ForkError('empty', 'that session has no messages to fork');
  const oldSid = typeof chain[0]?.sessionId === 'string' ? (chain[0].sessionId as string) : null;

  // 1. The turn cut.
  let end = chain.length; // exclusive
  if (atUuid) {
    const idx = chain.findIndex((o) => o.uuid === atUuid);
    if (idx === -1) throw new ForkError('not_found', 'that message is not in this session');
    end = chain.length;
    for (let i = idx + 1; i < chain.length; i++) {
      if (isHumanPrompt(chain[i] as Obj)) {
        end = i;
        break;
      }
    }
  }

  // 2. The consistency cut: the last index (exclusive) at which no tool call
  //    is waiting for its result AND we are not mid-way through a multi-entry
  //    assistant message sharing one `message.id` (e.g. a `thinking` entry
  //    whose sibling `tool_use` entry is still awaiting its result).
  const open = new Set<string>();
  let consistent = 0;
  for (let i = 0; i < end; i++) {
    const o = chain[i] as Obj;
    for (const b of contentBlocks(o)) {
      if (b.type === 'tool_use' && typeof b.id === 'string') open.add(b.id);
      if (b.type === 'tool_result' && typeof b.tool_use_id === 'string') open.delete(b.tool_use_id);
    }
    const mid = assistantMessageId(o);
    const nextMid = i + 1 < end ? assistantMessageId(chain[i + 1] as Obj) : null;
    const sameAssistantMsg = mid !== null && mid === nextMid;
    if (open.size === 0 && !sameAssistantMsg) consistent = i + 1;
  }
  const kept = chain.slice(0, consistent);
  if (kept.length === 0)
    throw new ForkError('empty', 'nothing to fork yet — the first turn has not finished a step');

  // 3. Re-mint and re-link.
  const remap = new Map<string, string>();
  for (const o of kept) remap.set(o.uuid as string, randomUUID());
  let prev: string | null = null;
  let cwd: string | null = null;
  const out: string[] = [];
  for (const o of kept) {
    const oldUuid = o.uuid as string;
    const uuid = remap.get(oldUuid) as string;
    const parent =
      typeof o.parentUuid === 'string' ? (remap.get(o.parentUuid) ?? prev) : (o.parentUuid ?? null);
    const next: Obj = { ...o, uuid, parentUuid: parent, sessionId: newSid };
    if (typeof o.logicalParentUuid === 'string')
      next.logicalParentUuid = remap.get(o.logicalParentUuid) ?? prev;
    if (typeof o.sourceToolAssistantUUID === 'string')
      next.sourceToolAssistantUUID =
        remap.get(o.sourceToolAssistantUUID) ?? o.sourceToolAssistantUUID;
    next.forkedFrom = { sessionId: oldSid, messageUuid: oldUuid };
    if (typeof o.cwd === 'string') {
      cwd = o.cwd;
      if (opts.cwd) next.cwd = opts.cwd;
    }
    out.push(JSON.stringify(next));
    prev = uuid;
  }
  const project =
    opts.cwd && opts.cwd !== cwd
      ? join(dirname(dirname(srcPath)), claudeProjectSlug(realpathSync(opts.cwd)))
      : dirname(srcPath);
  const path = join(project, `${newSid}.jsonl`);
  writeExclusive(path, `${out.join('\n')}\n`);
  return { path, sid: newSid, messages: kept.length, cwd: opts.cwd ?? cwd };
}

export class ForkError extends Error {
  constructor(
    readonly code: 'empty' | 'not_found' | 'unsupported',
    message: string,
  ) {
    super(message);
  }
}

// ── Codex ────────────────────────────────────────────────────────────────────

/** Locate a Codex rollout file by thread id under `<home>/sessions/YYYY/MM/DD`.
 *  Returns the most recently modified match, or null if absent. */
export function findCodexRollout(id: string, home = codexHome()): string | null {
  if (!SID_RE.test(id)) return null;
  let bestPath: string | null = null;
  let bestMtime = -1;
  const walk = (dir: string, depth: number) => {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const n of names) {
      const p = join(dir, n);
      if (depth < 3) {
        // YYYY/MM/DD hierarchy — bounded to three levels.
        walk(p, depth + 1);
        continue;
      }
      if (!n.startsWith('rollout-') || !n.endsWith(`-${id}.jsonl`)) continue;
      try {
        const st = statSync(p);
        if (st.isFile() && st.mtimeMs > bestMtime) {
          bestPath = p;
          bestMtime = st.mtimeMs;
        }
      } catch {
        // vanished between readdir and stat
      }
    }
  };
  walk(join(home, 'sessions'), 0);
  return bestPath;
}

/** RFC 9562 UUIDv7 — the shape Codex mints thread ids in. */
export function uuidv7(now = Date.now()): string {
  const b = randomBytes(16);
  const ts = BigInt(now);
  for (let i = 0; i < 6; i++) b[i] = Number((ts >> BigInt(8 * (5 - i))) & 0xffn);
  b[6] = ((b[6] as number) & 0x0f) | 0x70;
  b[8] = ((b[8] as number) & 0x3f) | 0x80;
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

const pad = (n: number) => String(n).padStart(2, '0');

/** `sessions/YYYY/MM/DD/rollout-YYYY-MM-DDTHH-MM-SS-<id>.jsonl`, local time,
 *  which is where and how Codex itself names one. */
export function codexRolloutPath(id: string, home = codexHome(), at = new Date()): string {
  const d = `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
  const t = `${pad(at.getHours())}-${pad(at.getMinutes())}-${pad(at.getSeconds())}`;
  return join(
    home,
    'sessions',
    String(at.getFullYear()),
    pad(at.getMonth() + 1),
    pad(at.getDate()),
    `rollout-${d}T${t}-${id}.jsonl`,
  );
}

const CODEX_ID_KEYS = ['id', 'session_id', 'thread_id'];

/**
 * Copy a Codex rollout under a new thread id. Identity fields at the top of
 * each payload that name the OLD thread are rewritten; every other line is
 * carried as-is, so the history the model sees is exactly the source's.
 */
export function forkCodexRollout(
  srcPath: string,
  opts: { newId?: string; home?: string; cwd?: string } = {},
): { path: string; sid: string; cwd: string | null } {
  const newId = opts.newId ?? uuidv7();
  const raw = readFileSync(srcPath, 'utf8');
  const rawLines = raw.split('\n');
  // An active parent can be in the middle of its last JSONL record.
  const tail = rawLines.at(-1);
  if (tail?.trim() && !parseLines(tail)[0]) rawLines.pop();
  const first = parseLines(rawLines[0] ?? '')[0];
  const meta = first?.type === 'session_meta' ? (first.payload as Obj | undefined) : undefined;
  const oldId = typeof meta?.id === 'string' ? meta.id : null;
  if (!oldId) throw new ForkError('unsupported', 'that Codex rollout has no session_meta');
  const cwd = typeof meta?.cwd === 'string' ? meta.cwd : null;
  const out: string[] = [];
  for (const line of rawLines) {
    if (!line.trim()) continue;
    // Byte-for-byte unless the line names the old id at all.
    if (!line.includes(oldId)) {
      out.push(line);
      continue;
    }
    let o: Obj;
    try {
      o = JSON.parse(line) as Obj;
    } catch {
      out.push(line);
      continue;
    }
    const p = o.payload as Obj | undefined;
    if (p && typeof p === 'object') {
      for (const k of CODEX_ID_KEYS) if (p[k] === oldId) p[k] = newId;
      if (o.type === 'session_meta') {
        p.forked_from_id = oldId;
        if (opts.cwd) p.cwd = opts.cwd;
      }
    }
    out.push(JSON.stringify(o));
  }
  const path = codexRolloutPath(newId, opts.home);
  writeExclusive(path, `${out.join('\n')}\n`);
  return { path, sid: newId, cwd: opts.cwd ?? cwd };
}

/** Prepare a separately resumable history before starting its runner. */
export interface StoredSessionFork {
  path: string;
  sid: string;
  cwd: string | null;
  messages?: number;
  logPath?: string;
}

export function forkStoredSession(
  backend: ForkableBackend,
  sid: string,
  opts: { cwd?: string; at?: string | null } = {},
): StoredSessionFork {
  if (backend === 'claude') {
    const src = findTranscript(sid);
    if (!src) throw new ForkError('empty', 'this chat has no transcript on disk yet');
    return forkClaudeTranscript(src, opts);
  }
  const src = findCodexRollout(sid);
  if (!src) throw new ForkError('empty', 'no Codex rollout on disk for this chat');
  const fork = forkCodexRollout(src, opts);
  try {
    return seedCodexLog(fork.sid, fork.path, sid)
      ? { ...fork, logPath: muxpadTranscriptPath(fork.sid) }
      : fork;
  } catch (error) {
    rmSync(fork.path, { force: true });
    throw error;
  }
}

/** A launch can throw after committing its pane. Keep anything that pane needs to resume. */
export function discardUnclaimedFork(db: Database.Database, fork: StoredSessionFork): boolean {
  if (db.prepare('SELECT 1 FROM panes WHERE startup_cmd LIKE ?').get(`% --resume ${fork.sid}`))
    return false;
  rmSync(fork.path, { force: true });
  if (fork.logPath) rmSync(fork.logPath, { force: true });
  return true;
}

const TOOL_TEXT_MAX = 8 * 1024;

function outputText(v: unknown): string {
  if (typeof v === 'string') return v;
  if (Array.isArray(v))
    return v
      .map((c) =>
        c && typeof c === 'object' && typeof (c as Obj).text === 'string' ? (c as Obj).text : '',
      )
      .join('');
  if (v && typeof v === 'object' && typeof (v as Obj).output === 'string')
    return (v as Obj).output as string;
  return '';
}

/**
 * A Codex rollout as muxpad ChatEvents — what the chat view reads for a codex
 * pane (the runner writes the same log as it streams). Messages, tool calls
 * and their results; developer prompts, injected AGENTS.md/environment blocks,
 * reasoning (encrypted) and telemetry are not conversation and are skipped.
 */
export function codexRolloutEvents(raw: string): ChatEvent[] {
  const events: ChatEvent[] = [];
  let n = 0;
  for (const o of parseLines(raw)) {
    if (!o || o.type !== 'response_item') continue;
    const p = o.payload as Obj | undefined;
    if (!p) continue;
    const ts = typeof o.timestamp === 'string' ? Date.parse(o.timestamp) || null : null;
    const id = typeof p.id === 'string' ? p.id : `codex:${n}`;
    n++;
    if (p.type === 'message' && Array.isArray(p.content)) {
      const blocks = p.content as Obj[];
      if (p.role === 'user') {
        const text = blocks
          .filter((c) => c.type === 'input_text' && typeof c.text === 'string')
          .map((c) => (c.text as string).trim())
          .filter((t) => t && !t.startsWith('<') && !t.startsWith('# AGENTS.md'))
          .join('\n');
        if (text) events.push({ kind: 'user', id, ts, text });
      } else if (p.role === 'assistant') {
        const text = blocks
          .filter((c) => c.type === 'output_text' && typeof c.text === 'string')
          .map((c) => c.text as string)
          .join('');
        if (text.trim()) events.push({ kind: 'assistant', id, ts, text });
      }
    } else if (p.type === 'function_call' || p.type === 'custom_tool_call') {
      const callId = typeof p.call_id === 'string' ? p.call_id : id;
      let input: unknown = p.type === 'custom_tool_call' ? { input: p.input } : p.arguments;
      if (typeof input === 'string') {
        try {
          input = JSON.parse(input);
        } catch {
          input = { arguments: input };
        }
      }
      events.push({
        kind: 'tool_use',
        id,
        ts,
        toolUseId: callId,
        name: typeof p.name === 'string' ? p.name : 'tool',
        input,
      });
    } else if (p.type === 'function_call_output' || p.type === 'custom_tool_call_output') {
      const callId = typeof p.call_id === 'string' ? p.call_id : id;
      const text = outputText(p.output);
      events.push({
        kind: 'tool_result',
        id,
        ts,
        toolUseId: callId,
        ok: true,
        ...(text
          ? { text: text.length > TOOL_TEXT_MAX ? `${text.slice(0, TOOL_TEXT_MAX)}…` : text }
          : {}),
      });
    }
  }
  return events;
}

/**
 * Give a Codex thread a muxpad chat log, so a forked codex chat opens WITH its
 * history rather than empty. A log that already exists is left alone (that is
 * muxpad's own record, and better than one rebuilt from the rollout).
 * `copyFrom` names a muxpad log to copy instead — a fork of a muxpad codex chat
 * carries the exact log its source shows.
 */
export function seedCodexLog(sid: string, rolloutPath: string, copyFrom?: string | null): boolean {
  if (muxpadLocate(sid)) return false;
  mkdirSync(muxpadTranscriptDir(), { recursive: true });
  const src = copyFrom ? muxpadLocate(copyFrom) : null;
  if (src) {
    copyFileSync(src, muxpadTranscriptPath(sid), constants.COPYFILE_EXCL);
    return true;
  }
  if (!existsSync(rolloutPath)) return false;
  const events = codexRolloutEvents(readFileSync(rolloutPath, 'utf8'));
  writeExclusive(
    muxpadTranscriptPath(sid),
    events.length ? `${events.map((e) => JSON.stringify(e)).join('\n')}\n` : '',
  );
  return true;
}
