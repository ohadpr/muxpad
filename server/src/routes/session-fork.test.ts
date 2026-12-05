import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { muxpadTranscriptPath } from '../chat/TranscriptReader.js';
import { codexRolloutPath, findCodexRollout } from '../chat/session-fork.js';
import { openDb } from '../store/db.js';
import { type TestApp, createTestApp } from '../test-helpers/createTestApp.js';
import { extractModelFlag } from './session-fork.js';

const ENV = ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'MUXPAD_DATA_DIR'] as const;

describe('extractModelFlag', () => {
  it('reads single-quoted, unquoted, and equals forms of --model', () => {
    expect(extractModelFlag("muxpad agent --mode chat --model 'claude-opus-4-8[1m]'")).toEqual({
      model: 'claude-opus-4-8[1m]',
    });
    expect(extractModelFlag('muxpad agent --backend codex --model gpt-5.4')).toEqual({
      model: 'gpt-5.4',
    });
    expect(extractModelFlag('muxpad agent --model=sonnet --resume s1')).toEqual({
      model: 'sonnet',
    });
    expect(extractModelFlag('muxpad agent --resume s1')).toEqual({});
    expect(extractModelFlag(null)).toEqual({});
  });
});

describe('POST /api/agent-sessions/:paneId/fork', () => {
  let test: TestApp;
  let db: ReturnType<typeof openDb>;
  let tmp: string;
  let work: string;
  let wsId: string;
  const saved: Record<string, string | undefined> = {};

  beforeEach(async () => {
    tmp = mkdtempSync(join(tmpdir(), 'muxpad-fork-route-'));
    for (const k of ENV) saved[k] = process.env[k];
    process.env.CLAUDE_CONFIG_DIR = join(tmp, 'claude');
    process.env.CODEX_HOME = join(tmp, 'codex');
    process.env.MUXPAD_DATA_DIR = join(tmp, 'data');
    work = join(tmp, 'repo', 'packages', 'sub');
    mkdirSync(work, { recursive: true });
    db = openDb(':memory:');
    test = await createTestApp({ db, dataDir: join(tmp, 'data') });
    wsId = ((await (await post('/api/workspaces', { name: 'W' })).json()) as { id: string }).id;
  });

  afterEach(async () => {
    for (const k of ENV) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    await test.cleanup();
    db.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  function post(path: string, body: unknown) {
    return test.app.request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  function writeClaudeTranscript(sid: string, cwd = work): string {
    const dir = join(tmp, 'claude', 'projects', '-work-sub');
    mkdirSync(dir, { recursive: true });
    const base = { sessionId: sid, cwd };
    const rows = [
      { ...base, type: 'user', uuid: 'u1', parentUuid: null, message: { content: 'first' } },
      {
        ...base,
        type: 'assistant',
        uuid: 'a1',
        parentUuid: 'u1',
        message: { content: [{ type: 'text', text: 'first reply' }] },
      },
      { ...base, type: 'user', uuid: 'u2', parentUuid: 'a1', message: { content: 'second' } },
      {
        ...base,
        type: 'assistant',
        uuid: 'a2',
        parentUuid: 'u2',
        message: { content: [{ type: 'text', text: 'second reply' }] },
      },
    ];
    const p = join(dir, `${sid}.jsonl`);
    writeFileSync(p, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);
    return p;
  }

  async function makeSourceChat(opts: {
    backend: string;
    sid?: string;
    startupCmd?: string;
    mode?: string;
    nodeId?: string;
    cwd?: string;
  }) {
    const t = (await (await post('/api/tabs', { name: 'Main', workspace_id: wsId })).json()) as {
      id: string;
    };
    const pane = (await (
      await post(`/api/tabs/${t.id}/panes`, { shell: '/bin/sh', cwd: opts.cwd ?? work })
    ).json()) as { id: string };
    if (opts.startupCmd) {
      db.prepare('UPDATE panes SET startup_cmd = ? WHERE id = ?').run(opts.startupCmd, pane.id);
    }
    if (opts.mode) {
      db.prepare('UPDATE panes SET mode = ? WHERE id = ?').run(opts.mode, pane.id);
    }
    if (opts.nodeId) {
      db.prepare('UPDATE panes SET node_id = ? WHERE id = ?').run(opts.nodeId, pane.id);
    }
    const reg = await post('/api/agent-sessions/register', {
      pane_id: pane.id,
      assistant: opts.backend,
      ...(opts.sid ? { session_id: opts.sid } : {}),
    });
    expect(reg.status).toBe(201);
    return { tabId: t.id, paneId: pane.id };
  }

  const paneRow = async (paneId: string) =>
    (await (await test.app.request(`/api/panes/${paneId}`)).json()) as {
      startup_cmd: string;
      cwd: string;
      mode: string;
    };

  it('forks a Claude chat as a PEER tab resuming the copy, preserving model, mode, and exact subdirectory cwd', async () => {
    // Make the parent directory a git repo so we verify `exactCwd: true` does
    // NOT snap the forked pane's cwd up to the git root (Claude keys transcripts
    // by the exact cwd where the session ran).
    const repoRoot = join(tmp, 'repo');
    execFileSync('git', ['-C', repoRoot, 'init', '-q']);
    writeClaudeTranscript('src-sid', work);
    const { paneId } = await makeSourceChat({
      backend: 'claude',
      sid: 'src-sid',
      mode: 'chat',
      startupCmd: "muxpad agent --mode chat --model 'claude-opus-4-8[1m]' --resume src-sid",
    });

    const res = await post(`/api/agent-sessions/${paneId}/fork`, { at: 'a1:0' });
    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      name: string;
      spawned_by?: string | null;
      panes: Array<{ id: string }>;
      forked: { from: string; sid: string; messages: number };
    };
    expect(body.name).toBe('Main · fork');
    // Peer, NOT a sub-chat.
    expect(body.spawned_by ?? null).toBeNull();
    expect(body.forked.from).toBe('src-sid');
    expect(body.forked.messages).toBe(2);

    const copy = join(tmp, 'claude', 'projects', '-work-sub', `${body.forked.sid}.jsonl`);
    expect(existsSync(copy)).toBe(true);
    expect(readFileSync(copy, 'utf8').trim().split('\n')).toHaveLength(2);

    const forkedPane = await paneRow(body.panes[0]?.id as string);
    expect(forkedPane.startup_cmd).toBe(
      `muxpad agent --mode chat --model 'claude-opus-4-8[1m]' --resume ${body.forked.sid}`,
    );
    // Must stay in the subdirectory, NOT snapped to repoRoot.
    expect(forkedPane.cwd).toBe(work);
    expect(forkedPane.mode).toBe('chat');
  });

  it('forks a Codex chat whole, copying rollout and muxpad log, and refuses per-message cut', async () => {
    const parentSid = '019a0000-0000-7000-8000-000000000001';
    const rolloutPath = codexRolloutPath(parentSid);
    mkdirSync(dirname(rolloutPath), { recursive: true });
    writeFileSync(
      rolloutPath,
      `${[
        { type: 'session_meta', payload: { id: parentSid, cwd: work } },
        {
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: 'codex context' }],
          },
        },
      ]
        .map((r) => JSON.stringify(r))
        .join('\n')}\n`,
    );
    const { paneId } = await makeSourceChat({
      backend: 'codex',
      sid: parentSid,
      startupCmd: `muxpad agent --backend codex --model 'gpt-5.4' --resume ${parentSid}`,
    });

    // Per-message cut is honestly refused on Codex.
    const cut = await post(`/api/agent-sessions/${paneId}/fork`, { at: 'm1' });
    expect(cut.status).toBe(400);
    expect(((await cut.json()) as { error: { code: string } }).error.code).toBe('unsupported');

    // Whole-chat fork succeeds.
    const res = await post(`/api/agent-sessions/${paneId}/fork`, {});
    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      panes: Array<{ id: string }>;
      forked: { from: string; sid: string };
    };
    expect(body.forked.from).toBe(parentSid);
    expect(body.forked.sid).not.toBe(parentSid);

    const forkedPane = await paneRow(body.panes[0]?.id as string);
    expect(forkedPane.startup_cmd).toBe(
      `muxpad agent --backend codex --model 'gpt-5.4' --resume ${body.forked.sid}`,
    );
    const forkedRollout = findCodexRollout(body.forked.sid);
    expect(forkedRollout).toBeTruthy();
    const firstLine = JSON.parse(
      readFileSync(forkedRollout as string, 'utf8').split('\n')[0] ?? '',
    );
    expect(firstLine.payload).toMatchObject({ id: body.forked.sid, forked_from_id: parentSid });
    expect(readFileSync(muxpadTranscriptPath(body.forked.sid), 'utf8')).toContain('codex context');
  });

  it('refuses Cursor and Antigravity honestly without creating an empty chat', async () => {
    for (const [backend, label] of [
      ['cursor', 'Cursor'],
      ['antigravity', 'Antigravity'],
    ] as const) {
      const { paneId } = await makeSourceChat({ backend, sid: `${backend}-sid` });
      const tabsBefore = (db.prepare('SELECT COUNT(*) AS n FROM tabs').get() as { n: number }).n;

      const res = await post(`/api/agent-sessions/${paneId}/fork`, {});
      expect(res.status).toBe(400);
      const errBody = (await res.json()) as { error: { code: string; message: string } };
      expect(errBody.error.code).toBe('unsupported');
      expect(errBody.error.message).toContain(label);
      expect(errBody.error.message).toMatch(/cannot be forked/i);

      // Critically: no empty tab was silently created.
      const tabsAfter = (db.prepare('SELECT COUNT(*) AS n FROM tabs').get() as { n: number }).n;
      expect(tabsAfter).toBe(tabsBefore);
    }
  });

  it('refuses empty chats, unknown panes, and remote panes', async () => {
    const empty = await makeSourceChat({ backend: 'claude' });
    expect((await post(`/api/agent-sessions/${empty.paneId}/fork`, {})).status).toBe(409);

    expect((await post('/api/agent-sessions/nope/fork', {})).status).toBe(404);

    writeClaudeTranscript('remote-sid');
    const remote = await makeSourceChat({
      backend: 'claude',
      sid: 'remote-sid',
      nodeId: 'trayo-vm',
    });
    const res = await post(`/api/agent-sessions/${remote.paneId}/fork`, {});
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('remote');
  });

  it('discards the copied transcript if tab creation fails', async () => {
    const source = writeClaudeTranscript('rollback-sid');
    const { paneId } = await makeSourceChat({ backend: 'claude', sid: 'rollback-sid' });
    db.exec(
      "CREATE TRIGGER refuse_fork_pane BEFORE INSERT ON panes BEGIN SELECT RAISE(ABORT, 'fixture refusal'); END",
    );
    const res = await post(`/api/agent-sessions/${paneId}/fork`, {});
    expect(res.status).toBe(500);
    // Only the source transcript remains on disk — the unclaimed copy was cleaned up.
    expect(readdirSync(dirname(source))).toEqual(['rollback-sid.jsonl']);
  });

  /**
   * ── A FORK OF A PRIVATE CHAT IS PRIVATE ─────────────────────────────────
   *
   * A fork is a PEER, not a sub-chat — the test above pins that, deliberately —
   * so it never went through the path that makes a CHILD of a private tab
   * private. It took the default, `team`, and forking your own private chat on
   * a team server published the whole transcript to everybody. Two reviewers
   * found it independently; the move and merge paths already refuse the same
   * downgrade.
   */
  describe('fork visibility', () => {
    it('a fork of a PRIVATE chat is private, and still a peer', async () => {
      writeClaudeTranscript('priv-sid', work);
      const { paneId, tabId } = (await makeSourceChat({
        backend: 'claude',
        sid: 'priv-sid',
        mode: 'chat',
        startupCmd: 'muxpad agent --mode chat --resume priv-sid',
      })) as { paneId: string; tabId?: string };
      const src =
        tabId ??
        (db.prepare('SELECT tab_id AS t FROM panes WHERE id = ?').get(paneId) as { t: string }).t;
      db.prepare("UPDATE tabs SET visibility = 'private' WHERE id = ?").run(src);

      const res = await post(`/api/agent-sessions/${paneId}/fork`, { at: 'a1:0' });
      expect(res.status).toBe(201);
      const body = (await res.json()) as {
        id: string;
        visibility?: string;
        spawned_by?: string | null;
      };
      // Stored…
      const row = db.prepare('SELECT visibility AS v FROM tabs WHERE id = ?').get(body.id) as {
        v: string;
      };
      expect(row.v).toBe('private');
      // …and REPORTED, because the route answers with the row it created a
      // moment earlier and would otherwise say `team` about a private tab.
      expect(body.visibility).toBe('private');
      // Still a peer — the fix must not turn a fork into a sub-chat.
      expect(body.spawned_by ?? null).toBeNull();
    });

    it('a fork of a TEAM chat stays team-visible', async () => {
      writeClaudeTranscript('team-sid', work);
      const { paneId } = await makeSourceChat({
        backend: 'claude',
        sid: 'team-sid',
        mode: 'chat',
        startupCmd: 'muxpad agent --mode chat --resume team-sid',
      });
      const res = await post(`/api/agent-sessions/${paneId}/fork`, { at: 'a1:0' });
      const body = (await res.json()) as { id: string; visibility?: string };
      expect(body.visibility).toBe('team');
    });
  });
});
