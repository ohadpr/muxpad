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

const capturedPrompts: string[] = [];

vi.mock('../claude-accounts/completion.js', () => ({
  accountCompletion: async function* (args: { prompt: string }) {
    capturedPrompts.push(args.prompt);
    yield { type: 'result', subtype: 'success', result: 'Built the bounded tail reader.' };
  },
}));

import { summarizePane } from './summarize.js';

describe('summarizePane bounded tail read', () => {
  let root: string;
  let prevDataDir: string | undefined;
  let db: Database.Database;
  let paneId: string;

  beforeEach(() => {
    capturedPrompts.length = 0;
    root = mkdtempSync(join(tmpdir(), 'muxpad-summarize-'));
    prevDataDir = process.env.MUXPAD_DATA_DIR;
    process.env.MUXPAD_DATA_DIR = root;
    db = new Database(':memory:');
    runMigrations(db);
    const ws = new WorkspaceStore(db).create({ name: 'W' });
    const tab = new TabStore(db).create({ name: 'T', workspace_id: ws.id, layout: '' });
    const pane = new PaneStore(db).create({ tab_id: tab.id, startup_cmd: 'muxpad agent' });
    paneId = pane.id;
  });

  afterEach(() => {
    // biome-ignore lint/performance/noDelete: restoring an env var that wasn't set
    if (prevDataDir === undefined) delete process.env.MUXPAD_DATA_DIR;
    else process.env.MUXPAD_DATA_DIR = prevDataDir;
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  it('summarizes a transcript larger than V8’s 512 MB string limit without ERR_STRING_TOO_LONG', async () => {
    const sid = 'sid-huge-summary';
    new AgentSessionStore(db).register({ pane_id: paneId, assistant: 'codex', session_id: sid });
    const dir = join(root, 'agent-transcripts');
    mkdirSync(dir, { recursive: true });
    const path = join(dir, `${sid}.jsonl`);

    // 520 MiB sparse file (~20 KB on disk): readFileSync(path, 'utf8') throws
    // ERR_STRING_TOO_LONG, while a bounded tail read handles it in ~1 ms.
    const fd = openSync(path, 'w');
    try {
      const head = `${JSON.stringify({ kind: 'user', id: 'u0', ts: 1, text: 'early' })}\n`;
      const tail =
        `\n${JSON.stringify({ kind: 'user', id: 'u1', ts: 2, text: 'ship report /attachments/out.png' })}\n` +
        `${JSON.stringify({ kind: 'assistant', id: 'a1', ts: 3, text: 'Done — see /attachments/out.png' })}\n`;
      writeSync(fd, head, 0, 'utf8');
      writeSync(fd, tail, 520 * 1024 * 1024, 'utf8');
    } finally {
      closeSync(fd);
    }

    const res = await summarizePane(db, paneId);
    expect(res.summary).toBe('Built the bounded tail reader.');
    expect(res.title).toContain('ship report');
    expect(res.artifacts).toEqual(['out.png']);
    expect(capturedPrompts).toHaveLength(1);
    expect(capturedPrompts[0]).toContain('Done — see /attachments/out.png');
  });
});
