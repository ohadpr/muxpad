import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { getSessionMessages } from '@anthropic-ai/claude-agent-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ForkError,
  codexRolloutEvents,
  findCodexRollout,
  forkClaudeTranscript,
  forkCodexRollout,
  seedCodexLog,
  uuidv7,
} from './session-fork.js';

let tmp: string;
let prevData: string | undefined;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'muxpad-fork-'));
  prevData = process.env.MUXPAD_DATA_DIR;
  process.env.MUXPAD_DATA_DIR = join(tmp, 'data');
});
afterEach(() => {
  // biome-ignore lint/performance/noDelete: restoring an env var that wasn't set
  if (prevData === undefined) delete process.env.MUXPAD_DATA_DIR;
  else process.env.MUXPAD_DATA_DIR = prevData;
  rmSync(tmp, { recursive: true, force: true });
});

const SRC = 'src-sid';
const read = (p: string) =>
  readFileSync(p, 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));

/** user → assistant(tool_use) → user(tool_result) → assistant(text) → user → assistant */
function writeClaude(extra: unknown[] = []): string {
  const dir = join(tmp, 'projects', '-work-app');
  mkdirSync(dir, { recursive: true });
  const base = { sessionId: SRC, cwd: '/work/app' };
  const rows = [
    { ...base, type: 'user', uuid: 'u1', parentUuid: null, message: { content: 'first ask' } },
    {
      ...base,
      type: 'assistant',
      uuid: 'a1',
      parentUuid: 'u1',
      message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }] },
    },
    { type: 'file-history-snapshot', messageId: 'u1' },
    {
      ...base,
      type: 'user',
      uuid: 'r1',
      parentUuid: 'a1',
      message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] },
    },
    {
      ...base,
      type: 'assistant',
      uuid: 'a2',
      parentUuid: 'r1',
      message: { content: [{ type: 'text', text: 'done' }] },
    },
    { type: 'custom-title', customTitle: 'x', sessionId: SRC },
    { ...base, type: 'user', uuid: 'u2', parentUuid: 'a2', message: { content: 'second ask' } },
    {
      ...base,
      type: 'assistant',
      uuid: 'a3',
      parentUuid: 'u2',
      message: { content: [{ type: 'text', text: 'ok' }] },
    },
    ...extra,
  ];
  const p = join(dir, `${SRC}.jsonl`);
  writeFileSync(p, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);
  return p;
}

describe('forkClaudeTranscript', () => {
  it('resumes from a long checkout path using the installed Claude SDK history reader', async () => {
    vi.stubEnv('CLAUDE_CONFIG_DIR', tmp);
    try {
      const cwd = join(tmp, 'nested-worktree'.repeat(7), 'checkout'.repeat(14));
      mkdirSync(cwd, { recursive: true });
      const fork = forkClaudeTranscript(writeClaude(), { cwd });
      const messages = await getSessionMessages(fork.sid, { dir: cwd });
      expect(messages.map((m) => m.type)).toContain('user');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('copies the chain under a new id, re-minting and re-linking every uuid', () => {
    const src = writeClaude();
    const r = forkClaudeTranscript(src, { newSid: 'new-sid' });
    expect(r.path).toBe(join(dirname(src), 'new-sid.jsonl'));
    expect(r.messages).toBe(6);
    expect(r.cwd).toBe('/work/app');
    const rows = read(r.path);
    // metadata lines are not carried
    expect(rows.map((o) => o.type)).toEqual([
      'user',
      'assistant',
      'user',
      'assistant',
      'user',
      'assistant',
    ]);
    expect(rows.every((o) => o.sessionId === 'new-sid')).toBe(true);
    expect(rows[0].parentUuid).toBeNull();
    for (let i = 1; i < rows.length; i++) expect(rows[i].parentUuid).toBe(rows[i - 1].uuid);
    expect(new Set(rows.map((o) => o.uuid)).has('u1')).toBe(false);
    expect(rows[3].forkedFrom).toEqual({ sessionId: SRC, messageUuid: 'a2' });
    // the source is untouched
    expect(read(src)).toHaveLength(8);
  });

  it('cuts at the end of the turn containing the chosen message', () => {
    const src = writeClaude();
    // a1 is mid-turn: the turn runs on through r1 and a2, and stops before u2.
    const r = forkClaudeTranscript(src, { newSid: 'n2', at: 'a1:0' });
    expect(read(r.path).map((o) => o.forkedFrom.messageUuid)).toEqual(['u1', 'a1', 'r1', 'a2']);
  });

  it('drops a trailing tool call that has no result yet (a busy source)', () => {
    const src = writeClaude([
      { sessionId: SRC, type: 'user', uuid: 'u3', parentUuid: 'a3', message: { content: 'third' } },
      {
        sessionId: SRC,
        type: 'assistant',
        uuid: 'a4',
        parentUuid: 'u3',
        message: { content: [{ type: 'tool_use', id: 't9', name: 'Bash', input: {} }] },
      },
    ]);
    const r = forkClaudeTranscript(src, { newSid: 'n3' });
    const kept = read(r.path).map((o) => o.forkedFrom.messageUuid);
    expect(kept.at(-1)).toBe('u3');
    expect(kept).not.toContain('a4');
  });

  it('refuses an unknown message and never overwrites', () => {
    const src = writeClaude();
    expect(() => forkClaudeTranscript(src, { at: 'nope' })).toThrow(ForkError);
    forkClaudeTranscript(src, { newSid: 'dup' });
    expect(() => forkClaudeTranscript(src, { newSid: 'dup' })).toThrow(/EEXIST/);
  });

  it('ignores an unclosed tool_use on an abandoned branch instead of truncating the live chain', () => {
    const dir = join(tmp, 'projects', '-work-branch');
    mkdirSync(dir, { recursive: true });
    const base = { sessionId: SRC, cwd: '/work/branch' };
    const rows = [
      { ...base, type: 'user', uuid: 'u1', parentUuid: null, message: { content: 'first' } },
      // Abandoned branch (e.g. crashed mid-tool-call or rewound): never got a tool_result.
      {
        ...base,
        type: 'assistant',
        uuid: 'a_dead',
        parentUuid: 'u1',
        message: { content: [{ type: 'tool_use', id: 'tu_dead', name: 'Bash', input: {} }] },
      },
      // Live branch forked off u1 and ran cleanly.
      {
        ...base,
        type: 'assistant',
        uuid: 'a1',
        parentUuid: 'u1',
        message: { content: [{ type: 'text', text: 'retried answer' }] },
      },
      { ...base, type: 'user', uuid: 'u2', parentUuid: 'a1', message: { content: 'follow-up' } },
      {
        ...base,
        type: 'assistant',
        uuid: 'a2',
        parentUuid: 'u2',
        message: { content: [{ type: 'text', text: 'final answer' }] },
      },
    ];
    const p = join(dir, `${SRC}.jsonl`);
    writeFileSync(p, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);

    const r = forkClaudeTranscript(p, { newSid: 'branch-fork' });
    const kept = read(r.path).map((o) => o.forkedFrom.messageUuid);
    expect(kept).toEqual(['u1', 'a1', 'u2', 'a2']);
  });

  it('never slices a split multi-entry assistant message (thinking + pending tool_use) in half', () => {
    const src = writeClaude([
      { sessionId: SRC, type: 'user', uuid: 'u3', parentUuid: 'a3', message: { content: 'third' } },
      {
        sessionId: SRC,
        type: 'assistant',
        uuid: 'a4_think',
        parentUuid: 'u3',
        message: { id: 'msg_split', content: [{ type: 'thinking', thinking: 'hmm' }] },
      },
      {
        sessionId: SRC,
        type: 'assistant',
        uuid: 'a4_tool',
        parentUuid: 'a4_think',
        message: {
          id: 'msg_split',
          content: [{ type: 'tool_use', id: 't_pending', name: 'Read', input: {} }],
        },
      },
    ]);
    const r = forkClaudeTranscript(src, { newSid: 'split-cut' });
    const kept = read(r.path).map((o) => o.forkedFrom.messageUuid);
    expect(kept.at(-1)).toBe('u3');
    expect(kept).not.toContain('a4_think');
    expect(kept).not.toContain('a4_tool');
  });

  it('cuts at the next human turn even when it opens with <muxpad-mode> or user HTML', () => {
    const dir = join(tmp, 'projects', '-work-angle');
    mkdirSync(dir, { recursive: true });
    const base = { sessionId: SRC, cwd: '/work/angle' };
    const rows = [
      { ...base, type: 'user', uuid: 'u1', parentUuid: null, message: { content: 'turn one' } },
      {
        ...base,
        type: 'assistant',
        uuid: 'a1',
        parentUuid: 'u1',
        message: { content: [{ type: 'text', text: 'reply one' }] },
      },
      {
        ...base,
        type: 'user',
        uuid: 'u2',
        parentUuid: 'a1',
        message: { content: '<muxpad-mode>chat</muxpad-mode>\nturn two' },
      },
      {
        ...base,
        type: 'assistant',
        uuid: 'a2',
        parentUuid: 'u2',
        message: { content: [{ type: 'text', text: 'reply two' }] },
      },
      {
        ...base,
        type: 'user',
        uuid: 'u3',
        parentUuid: 'a2',
        message: { content: '<div className="x">fix layout</div>' },
      },
      {
        ...base,
        type: 'assistant',
        uuid: 'a3',
        parentUuid: 'u3',
        message: { content: [{ type: 'text', text: 'reply three' }] },
      },
    ];
    const p = join(dir, `${SRC}.jsonl`);
    writeFileSync(p, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);

    const cut1 = forkClaudeTranscript(p, { newSid: 'cut-mode', at: 'u1' });
    expect(read(cut1.path).map((o) => o.forkedFrom.messageUuid)).toEqual(['u1', 'a1']);

    const cut2 = forkClaudeTranscript(p, { newSid: 'cut-html', at: 'u2' });
    expect(read(cut2.path).map((o) => o.forkedFrom.messageUuid)).toEqual(['u1', 'a1', 'u2', 'a2']);
  });

  it('preserves a valid linear chain across a fork of a fork', () => {
    const src = writeClaude();
    const f1 = forkClaudeTranscript(src, { newSid: 'fork-1' });
    const f2 = forkClaudeTranscript(f1.path, { newSid: 'fork-2' });
    const rows1 = read(f1.path);
    const rows2 = read(f2.path);
    expect(rows2).toHaveLength(rows1.length);
    expect(rows2.every((o) => o.sessionId === 'fork-2')).toBe(true);
    expect(rows2[0].parentUuid).toBeNull();
    for (let i = 1; i < rows2.length; i++) expect(rows2[i].parentUuid).toBe(rows2[i - 1].uuid);
    expect(rows2[0].forkedFrom).toEqual({ sessionId: 'fork-1', messageUuid: rows1[0].uuid });
  });
});

describe('Codex', () => {
  const OLD = '01a1aaaa-0000-7000-8000-000000000001';
  function writeRollout(): string {
    const d = join(tmp, 'codex', 'sessions', '2026', '11', '01');
    mkdirSync(d, { recursive: true });
    const p = join(d, `rollout-2026-11-01T10-00-00-${OLD}.jsonl`);
    const rows = [
      {
        type: 'session_meta',
        payload: { id: OLD, session_id: OLD, cwd: '/work/svc', source: 'cli' },
      },
      { type: 'event_msg', payload: { type: 'thread_settings_applied', thread_id: OLD } },
      {
        type: 'response_item',
        timestamp: '2026-11-01T10:00:01Z',
        payload: {
          type: 'message',
          id: 'm0',
          role: 'user',
          content: [{ type: 'input_text', text: '# AGENTS.md instructions' }],
        },
      },
      {
        type: 'response_item',
        timestamp: '2026-11-01T10:00:02Z',
        payload: {
          type: 'message',
          id: 'm1',
          role: 'user',
          content: [{ type: 'input_text', text: 'hello' }],
        },
      },
      { type: 'response_item', payload: { type: 'reasoning', encrypted_content: 'zz' } },
      {
        type: 'response_item',
        payload: {
          type: 'function_call',
          id: 'f1',
          call_id: 'c1',
          name: 'shell',
          arguments: '{"cmd":"ls"}',
        },
      },
      {
        type: 'response_item',
        payload: { type: 'function_call_output', id: 'o1', call_id: 'c1', output: 'a\nb' },
      },
      {
        type: 'response_item',
        payload: {
          type: 'message',
          id: 'm2',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'two files' }],
        },
      },
    ];
    writeFileSync(p, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);
    return p;
  }

  it('locates a rollout by thread id and rejects path-traversal ids', () => {
    const src = writeRollout();
    expect(findCodexRollout(OLD, join(tmp, 'codex'))).toBe(src);
    expect(findCodexRollout('../etc/passwd', join(tmp, 'codex'))).toBeNull();
    expect(findCodexRollout('missing-id', join(tmp, 'codex'))).toBeNull();
  });

  it('omits a partially written final record from an active Codex parent', () => {
    const src = writeRollout();
    const history = readFileSync(src, 'utf8');
    writeFileSync(src, `${history}{"type":"event_msg"`);
    const fork = forkCodexRollout(src, { home: join(tmp, 'codex') });
    expect(read(fork.path)).toHaveLength(history.trim().split('\n').length);
  });

  it('forks a rollout under a new thread id, rewriting only identity fields', () => {
    const src = writeRollout();
    const r = forkCodexRollout(src, { home: join(tmp, 'codex'), newId: 'new-thread' });
    expect(basename(r.path)).toMatch(/^rollout-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-new-thread\.jsonl$/);
    expect(r.cwd).toBe('/work/svc');
    const rows = read(r.path);
    expect(rows[0].payload).toMatchObject({
      id: 'new-thread',
      session_id: 'new-thread',
      forked_from_id: OLD,
    });
    expect(rows[1].payload.thread_id).toBe('new-thread');
    expect(readFileSync(r.path, 'utf8')).not.toContain(`${OLD.slice(0, 30)}1"`); // no stray old id
    expect(rows).toHaveLength(8);
  });

  it('normalizes a rollout into chat events', () => {
    const events = codexRolloutEvents(readFileSync(writeRollout(), 'utf8'));
    expect(events.map((e) => e.kind)).toEqual(['user', 'tool_use', 'tool_result', 'assistant']);
    expect(events[0]).toMatchObject({ kind: 'user', text: 'hello', id: 'm1' });
    expect(events[1]).toMatchObject({ toolUseId: 'c1', name: 'shell', input: { cmd: 'ls' } });
    expect(events[2]).toMatchObject({ toolUseId: 'c1', text: 'a\nb' });
  });

  it('seeds a muxpad log once, preferring a copy of an existing one', () => {
    const src = writeRollout();
    expect(seedCodexLog('t-new', src)).toBe(true);
    const log = join(tmp, 'data', 'agent-transcripts', 't-new.jsonl');
    expect(read(log).map((e) => e.kind)).toEqual(['user', 'tool_use', 'tool_result', 'assistant']);
    expect(seedCodexLog('t-new', src)).toBe(false); // already there: left alone
    expect(seedCodexLog('t-copy', src, 't-new')).toBe(true);
    expect(readFileSync(join(tmp, 'data', 'agent-transcripts', 't-copy.jsonl'), 'utf8')).toBe(
      readFileSync(log, 'utf8'),
    );
    expect(existsSync(log)).toBe(true);
  });

  it('mints v7 uuids', () => {
    expect(uuidv7(Date.parse('2026-11-14T00:00:00Z'))).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });
});
