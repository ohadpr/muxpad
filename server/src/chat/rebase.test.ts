import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentSessionStore } from '../store/AgentSessionStore.js';
import { PaneStore } from '../store/PaneStore.js';
import { TabStore } from '../store/TabStore.js';
import { WorkspaceStore } from '../store/WorkspaceStore.js';
import { runMigrations } from '../store/migrations.js';

const capturedRebasePrompts: string[] = [];

vi.mock('../claude-accounts/completion.js', () => ({
  accountCompletion: async function* (args: { prompt: string }) {
    capturedRebasePrompts.push(args.prompt);
    yield { type: 'result', subtype: 'success', result: 'Goal: keep working on storage.' };
  },
}));

import { rebaseBriefing, rebaseCorpus, rebasePrompt, wrapRebase } from './rebase.js';

/**
 * What goes INTO the briefing decides what the next session believes about a
 * piece of work it cannot see. That is worth checking against fixtures.
 */
const user = (text: string) =>
  JSON.stringify({ type: 'user', message: { role: 'user', content: text } });
const asst = (text: string) =>
  JSON.stringify({
    type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'text', text }] },
  });

describe('the corpus a rebase reads', () => {
  it('takes the whole thing when it is short, and says so', () => {
    const raw = [user('build me a thing'), asst('done'), user('now fix it')].join('\n');
    const c = rebaseCorpus(raw, 'claude');
    expect(c.whole).toBe(true);
    // No separate opening: with no gap the tail IS the conversation, and a model
    // shown the same turns twice reports the opening as if it recurred at the end.
    expect(c.head).toBe('');
    expect(c.tail).toContain('build me a thing');
    expect(c.tail).toContain('now fix it');
  });

  it('takes both ends of a long one, and marks the gap', () => {
    const middle = Array.from({ length: 4000 }, (_, i) => asst(`step ${i}`));
    const raw = [user('THE ORIGINAL ASK'), ...middle, user('THE LATEST WORD')].join('\n');
    const c = rebaseCorpus(raw, 'claude');
    expect(c.whole).toBe(false);
    expect(c.head).toContain('THE ORIGINAL ASK');
    expect(c.tail).toContain('THE LATEST WORD');
    // The opening must NOT be in the tail: that is what makes the gap honest.
    expect(c.tail).not.toContain('THE ORIGINAL ASK');
  });

  it('labels the thread with the first thing the user asked', () => {
    const raw = [asst('hello'), user('port the broker to linux'), asst('ok')].join('\n');
    expect(rebaseCorpus(raw, 'claude').title).toBe('port the broker to linux');
  });

  it('survives a truncated or non-JSON line', () => {
    // A live transcript's last line is routinely half-written.
    const raw = [user('still here'), '{"type":"assis', ''].join('\n');
    expect(rebaseCorpus(raw, 'claude').tail).toContain('still here');
  });
});

describe('the prompt', () => {
  const c = rebaseCorpus([user('a'), asst('b')].join('\n'), 'claude');

  it('asks for the reasons behind decisions, not just the decisions', () => {
    // A decision whose reason is lost gets relitigated, which is the most
    // expensive thing a rebased chat can do.
    expect(rebasePrompt(c)).toMatch(/REASONS/);
    expect(rebasePrompt(c)).toMatch(/rejected/);
  });

  it('asks for the tool and environment talk to be LEFT OUT', () => {
    // The whole point: that half is stale, and the new session gets it fresh.
    const p = rebasePrompt(c);
    expect(p).toMatch(/EXCLUDE/);
    expect(p).toMatch(/tools, commands, flags/);
  });

  it('tells the model not to bridge a gap it cannot see', () => {
    const long = rebaseCorpus(
      [user('start'), ...Array.from({ length: 4000 }, (_, i) => asst(`s${i}`))].join('\n'),
      'claude',
    );
    expect(rebasePrompt(long)).toMatch(/Do not invent what happened in the gap/);
    // …and the short case must not claim a gap that does not exist.
    expect(rebasePrompt(c)).toMatch(/complete conversation follows/);
  });
});

describe('the wrapper', () => {
  it('says the history is gone from the window and the tools are the new ones', () => {
    // The single failure mode of this feature is a fresh agent that
    // half-remembers the old build.
    const w = wrapRebase('goal: ship it');
    expect(w).toContain('<muxpad-rebase>');
    expect(w).toMatch(/NOT in your window/);
    expect(w).toMatch(/CURRENT instructions/);
    expect(w).toContain('goal: ship it');
  });
});

describe('rebaseBriefing on oversized transcripts', () => {
  let root: string;
  let prevDataDir: string | undefined;
  let db: Database.Database;
  let paneId: string;

  beforeEach(() => {
    capturedRebasePrompts.length = 0;
    root = mkdtempSync(join(tmpdir(), 'muxpad-rebase-'));
    prevDataDir = process.env.MUXPAD_DATA_DIR;
    process.env.MUXPAD_DATA_DIR = root;
    db = new Database(':memory:');
    runMigrations(db);
    const ws = new WorkspaceStore(db).create({ name: 'W' });
    const tab = new TabStore(db).create({ name: 'T', workspace_id: ws.id, layout: '' });
    paneId = new PaneStore(db).create({ tab_id: tab.id, startup_cmd: 'muxpad agent' }).id;
  });

  afterEach(() => {
    // biome-ignore lint/performance/noDelete: restoring an env var that wasn't set
    if (prevDataDir === undefined) delete process.env.MUXPAD_DATA_DIR;
    else process.env.MUXPAD_DATA_DIR = prevDataDir;
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  it('reads head and tail of a >512 MB transcript without readFileSync overflow', async () => {
    const sid = 'sid-huge-rebase';
    new AgentSessionStore(db).register({ pane_id: paneId, assistant: 'codex', session_id: sid });
    const dir = join(root, 'agent-transcripts');
    mkdirSync(dir, { recursive: true });
    const path = join(dir, `${sid}.jsonl`);

    // 520 MiB sparse file (~20 KB on disk): readFileSync throws ERR_STRING_TOO_LONG.
    const fd = openSync(path, 'w');
    try {
      const head = `${JSON.stringify({ kind: 'user', id: 'u0', ts: 1, text: 'THE OPENING GOAL' })}\n`;
      const tail = `\n${JSON.stringify({ kind: 'assistant', id: 'a9', ts: 2, text: 'THE LATEST STATE' })}\n`;
      writeSync(fd, head, 0, 'utf8');
      writeSync(fd, tail, 520 * 1024 * 1024, 'utf8');
    } finally {
      closeSync(fd);
    }

    const briefing = await rebaseBriefing(db, paneId);
    expect(briefing).toContain('Ongoing thread: THE OPENING GOAL');
    expect(briefing).toContain('Goal: keep working on storage.');
    expect(capturedRebasePrompts).toHaveLength(1);
    expect(capturedRebasePrompts[0]).toContain('THE OPENING GOAL');
    expect(capturedRebasePrompts[0]).toContain('THE LATEST STATE');
    expect(capturedRebasePrompts[0]).toContain('gap between them');
  });
});
