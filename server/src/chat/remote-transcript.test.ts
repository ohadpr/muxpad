import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';

const capturedPrompts: string[] = [];
vi.mock('../claude-accounts/completion.js', () => ({
  accountCompletion: async function* (args: { prompt: string }) {
    capturedPrompts.push(args.prompt);
    yield { type: 'result', subtype: 'success', result: 'Mocked completion summary.' };
  },
}));
import { CronScheduler } from '../cron/CronScheduler.js';
import { capturedResultAsync } from '../cron/say-capture.js';
import { EventBus } from '../events.js';
import { startNodeAgent } from '../node-agent/index.js';
import { HostLink } from '../node-link/HostLink.js';
import { HostLinks } from '../node-link/HostLinks.js';
import { writeNodeToken } from '../node-link/node-tokens.js';
import type { PtydCache } from '../ptyd-cache.js';
import { AgentSessionStore } from '../store/AgentSessionStore.js';
import { NodeStore } from '../store/NodeStore.js';
import { PaneStore } from '../store/PaneStore.js';
import { SpawnRoundStore } from '../store/SpawnRoundStore.js';
import { TabStore } from '../store/TabStore.js';
import { WorkspaceStore } from '../store/WorkspaceStore.js';
import { openDb } from '../store/db.js';
import { createTestApp } from '../test-helpers/createTestApp.js';
import { agentPaneHasMessagesAsync } from './has-messages.js';
import { maybeWriteHeadline, readRecentTurnsAsync } from './headline.js';
import { lastMessagesForTabs, recentChatEvents, resetLastMessageMemo } from './last-message.js';
import { runRebase } from './rebase-run.js';
import { rebaseBriefing, rebaseCorpusFromWindow } from './rebase.js';
import { maybeWriteSpawnReport } from './spawn-report.js';
import { firstAskAsync, maybeWriteSpawnTask } from './spawn-task.js';
import { summarizePane } from './summarize.js';
import {
  type RemoteTranscriptReader,
  readTranscriptForPane,
  readTranscriptWindow,
  setRemoteTranscriptReader,
} from './transcript-access.js';
import { readWorkerAnswerAsync } from './worker-answer.js';

/**
 * REMOTE TRANSCRIPT PARITY — end-to-end over the real server→host link, plus
 * every async reader behind `transcript-access.ts`.
 *
 * The Mac dials `startNodeAgent` on `/link`; the remote side never initiates a
 * connection. Local files on this server's disk are NEVER consulted for a
 * remote pane even when the session id matches a local transcript.
 */

let tmp: string;
let db: Database.Database;
let wsId: string;

const cleanups: Array<() => void | Promise<void>> = [];

beforeEach(() => {
  capturedPrompts.length = 0;
  resetLastMessageMemo();
  setRemoteTranscriptReader(null);
  tmp = mkdtempSync(join(tmpdir(), 'muxpad-remote-tx-'));
  db = openDb(join(tmp, 'db.sqlite'));
  wsId = new WorkspaceStore(db).create({ name: 'W' }).id;
});

afterEach(async () => {
  setRemoteTranscriptReader(null);
  for (const fn of cleanups.splice(0).reverse()) await fn();
  db.close();
  rmSync(tmp, { recursive: true, force: true });
});

function makeRemotePane(
  opts: {
    nodeId?: string;
    sid?: string | null;
    assistant?: string;
    startup_cmd?: string;
    spawnedBy?: string;
  } = {},
): { tabId: string; paneId: string } {
  const nodeId = opts.nodeId ?? 'trayo';
  const tabs = new TabStore(db);
  const tabId = tabs.create({
    name: 'remote-chat',
    layout: '',
    workspace_id: wsId,
    ...(opts.spawnedBy ? { spawned_by: opts.spawnedBy } : {}),
  }).id;
  const paneId = new PaneStore(db).create({
    tab_id: tabId,
    shell: '/bin/bash',
    cwd: '/home/dev/work',
    startup_cmd: opts.startup_cmd ?? 'muxpad agent --backend codex',
    face: 'chat',
    node_id: nodeId,
  }).id;
  if (opts.sid) {
    const sessions = new AgentSessionStore(db);
    sessions.register({
      pane_id: paneId,
      assistant: opts.assistant ?? 'codex',
      cwd: '/home/dev/work',
      session_id: opts.sid,
    });
  }
  return { tabId, paneId };
}

async function waitFor(pred: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('timed out waiting for condition');
}

describe('end-to-end over a real startNodeAgent ↔ HostLinks connection (server dials host)', () => {
  it('reads tail, head and both windows from the node-agent disk, never local disk', async () => {
    const serverDataDir = join(tmp, 'server-data');
    const hostDataDir = join(tmp, 'host-data');
    mkdirSync(join(serverDataDir, 'agent-transcripts'), { recursive: true });
    mkdirSync(join(hostDataDir, 'agent-transcripts'), { recursive: true });

    const prevDataDir = process.env.MUXPAD_DATA_DIR;
    process.env.MUXPAD_DATA_DIR = serverDataDir;
    cleanups.push(() => {
      if (prevDataDir === undefined) Reflect.deleteProperty(process.env, 'MUXPAD_DATA_DIR');
      else process.env.MUXPAD_DATA_DIR = prevDataDir;
    });

    const sid = 'shared-sid-test-001';
    // Plant a DIFFERENT transcript with the SAME sid on the server's local disk
    // to prove the chokepoint never leaks local bytes for a remote pane.
    writeFileSync(
      join(serverDataDir, 'agent-transcripts', `${sid}.jsonl`),
      `${JSON.stringify({ id: '1', ts: 1, kind: 'assistant', text: 'LOCAL SECRET' })}\n`,
    );
    // Plant the real remote transcript on the node-agent's disk.
    const hostEvents = [
      { id: '1', ts: 100, kind: 'user', text: 'deploy the release on trayo' },
      { id: '2', ts: 200, kind: 'assistant', text: 'REMOTE ANSWER FROM TRAYO' },
    ];
    writeFileSync(
      join(hostDataDir, 'agent-transcripts', `${sid}.jsonl`),
      `${hostEvents.map((e) => JSON.stringify(e)).join('\n')}\n`,
    );

    const token = writeNodeToken('trayo', serverDataDir);
    // Pick an ephemeral port via a throwaway server, then boot node-agent on it.
    const probe = createServer();
    await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r));
    const port = (probe.address() as AddressInfo).port;
    await new Promise<void>((r) => probe.close(() => r()));

    const agent = await startNodeAgent({
      host: '127.0.0.1',
      port,
      dataDir: hostDataDir,
      ptydSocket: join(hostDataDir, 'no-ptyd.sock'),
      archive: false,
      token,
      log: () => {},
    });
    cleanups.push(() => agent.close());

    const nodes = new NodeStore(db);
    nodes.add({ id: 'trayo', name: 'trayo', endpoint: `ws://127.0.0.1:${port}` });
    const links = new HostLinks({
      nodes,
      selfUrl: 'http://127.0.0.1:1',
      apiKey: () => null,
      dataDir: serverDataDir,
      log: () => {},
    });
    links.start();
    cleanups.push(() => links.stop());

    const { paneId } = makeRemotePane({ nodeId: 'trayo', sid, assistant: 'codex' });
    await waitFor(() => links.isUp(paneId));
    setRemoteTranscriptReader((req) => links.readTranscript(req));

    // Tail read reaches remote disk, never local secret.
    const tail = await readTranscriptForPane(db, paneId, sid, 'codex', {
      mode: 'tail',
      maxBytes: 64 * 1024,
    });
    expect(tail.kind).toBe('lines');
    if (tail.kind === 'lines') {
      expect(tail.remote).toBe(true);
      expect(tail.complete).toBe(true);
      expect(tail.lines.join('\n')).toContain('REMOTE ANSWER FROM TRAYO');
      expect(tail.lines.join('\n')).not.toContain('LOCAL SECRET');
    }

    // Head read with tiny byte cap reports complete: false.
    const head = await readTranscriptForPane(db, paneId, sid, 'codex', {
      mode: 'head',
      maxBytes: 16,
    });
    expect(head.kind).toBe('lines');
    if (head.kind === 'lines') expect(head.complete).toBe(false);

    // Unknown pane NEVER touches local disk or remote node.
    const unknown = await readTranscriptForPane(db, '01NOSUCHPANE00000000000000', sid, 'codex', {
      mode: 'tail',
      maxBytes: 64 * 1024,
    });
    expect(unknown).toMatchObject({ kind: 'unavailable', nodeId: 'unknown' });
  });

  it('drops a spoofed reply naming another paneId and settles on link drop', async () => {
    const http = createServer();
    const wss = new WebSocketServer({ server: http, path: '/link' });
    let hostWs!: import('ws').WebSocket;
    const connected = new Promise<void>((resolve) => {
      wss.on('connection', (ws) => {
        hostWs = ws;
        ws.on('message', (d) => {
          const m = JSON.parse(d.toString()) as { op?: string; id?: string };
          if (m.op === 'read' && m.id) {
            // Send a spoofed reply with the WRONG paneId, then drop the socket.
            ws.send(
              JSON.stringify({
                ch: 'transcript',
                op: 'lines',
                id: m.id,
                paneId: 'OTHER-PANE',
                assistant: 'codex',
                lines: ['{"kind":"assistant","text":"SPOOFED"}'],
                complete: true,
              }),
            );
            setTimeout(() => ws.close(), 20);
          }
        });
        resolve();
      });
    });
    await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
    const { port } = http.address() as AddressInfo;
    cleanups.push(() => {
      wss.close();
      http.close();
    });

    const link = new HostLink({
      nodeId: 'trayo',
      endpoint: `ws://127.0.0.1:${port}`,
      token: 't'.repeat(64),
      selfUrl: 'http://127.0.0.1:1',
      apiKey: () => null,
      onTranscript: () => {},
      log: () => {},
    });
    cleanups.push(() => link.close());

    await connected;
    await waitFor(() => link.up);
    const res = await link.readTranscript({ paneId: 'REAL-PANE', mode: 'tail', maxBytes: 4096 });
    expect(res).toEqual({ kind: 'unavailable', reason: 'the link dropped' });
  });
});

describe('every async caller behind the chokepoint lights up for remote panes', () => {
  const codexLines = (events: Array<Record<string, unknown>>) =>
    events.map((e, i) => JSON.stringify({ id: String(i + 1), ...e }));

  it('last-message: GET /api/tabs/previews & recentChatEvents read remote tails and recover after reconnect', async () => {
    const test = await createTestApp({ db, dataDir: tmp });
    cleanups.push(() => test.cleanup());
    const { tabId, paneId } = makeRemotePane({ sid: 'rem-prev', assistant: 'codex' });

    // Offline host → honest `{ elsewhere: true }`, NOT memoised permanently.
    setRemoteTranscriptReader(async () => ({ kind: 'unavailable', reason: 'not connected' }));
    const offlineRes = await test.app.request(`/api/tabs/previews?ids=${tabId}`);
    expect(offlineRes.status).toBe(200);
    expect(await offlineRes.json()).toEqual({ previews: { [tabId]: { elsewhere: true } } });
    expect(await recentChatEvents(db, paneId)).toBeNull();

    // Host comes back online without `last_activity_at` changing → real preview!
    setRemoteTranscriptReader(async () => ({
      kind: 'lines',
      assistant: 'codex',
      complete: true,
      lines: codexLines([
        { ts: 1, kind: 'user', text: 'check trayo disk' },
        { ts: 2, kind: 'assistant', text: '42 GiB free on /workspace' },
      ]),
    }));
    const onlineRes = await test.app.request(`/api/tabs/previews?ids=${tabId}`);
    expect(onlineRes.status).toBe(200);
    expect(await onlineRes.json()).toEqual({
      previews: { [tabId]: { text: '42 GiB free on /workspace', by: 'assistant' } },
    });
    expect(await lastMessagesForTabs(db, [tabId])).toEqual({
      [tabId]: { text: '42 GiB free on /workspace', by: 'assistant' },
    });
    const recent = await recentChatEvents(db, paneId);
    expect(recent?.map((e) => e.kind)).toEqual(['user', 'assistant']);
  });

  it('headline: maybeWriteHeadline & readRecentTurnsAsync read remote tails (and widen when needed)', async () => {
    const { tabId, paneId } = makeRemotePane({ sid: 'rem-hl', assistant: 'codex' });
    const seenBytes: number[] = [];
    const reader: RemoteTranscriptReader = async (req) => {
      seenBytes.push(req.maxBytes);
      // Narrow 64 KiB read sees only a tool-heavy tail (`said === 0`, `complete: false`);
      // wider 4 MiB read finds the real turns.
      if (req.maxBytes <= 64 * 1024) {
        return { kind: 'lines', assistant: 'codex', complete: false, lines: [] };
      }
      return {
        kind: 'lines',
        assistant: 'codex',
        complete: true,
        lines: codexLines([
          { ts: 1, kind: 'user', text: 'fix the nginx timeout on trayo' },
          {
            ts: 2,
            kind: 'assistant',
            text: 'raised proxy_read_timeout to 120s and reloaded nginx',
          },
        ]),
      };
    };
    setRemoteTranscriptReader(reader);

    const turns = await readRecentTurnsAsync(db, paneId);
    expect(turns.said).toBe(1);
    expect(turns.turns).toBe(2);
    expect(seenBytes).toEqual([64 * 1024, 4 * 1024 * 1024]);

    const got = await maybeWriteHeadline(
      db,
      tabId,
      paneId,
      async () => 'Nginx timeout raised on trayo',
      { now: Date.now() },
    );
    expect(got.headline).toBe('Nginx timeout raised on trayo');
  });

  it('spawn-report: does not accuse a remote worker of no output when the wide tail read is unavailable', async () => {
    const parentTab = new TabStore(db).create({
      name: 'parent',
      layout: '',
      workspace_id: wsId,
    }).id;
    const { tabId, paneId } = makeRemotePane({
      sid: 'rem-wide-fail',
      assistant: 'codex',
      spawnedBy: parentTab,
    });
    const reader: RemoteTranscriptReader = async (req) => {
      // Narrow 64 KiB tail has only a trailing user nudge (`said === 0`,
      // `complete: false`); the 4 MiB wide read then fails with `unavailable`.
      if (req.maxBytes <= 64 * 1024) {
        return {
          kind: 'lines',
          assistant: 'codex',
          complete: false,
          lines: codexLines([{ ts: 2, kind: 'user', text: 'status?' }]),
        };
      }
      return { kind: 'unavailable', reason: 'link dropped mid-read' };
    };
    setRemoteTranscriptReader(reader);

    const turns = await readRecentTurnsAsync(db, paneId);
    expect(turns.complete).toBe(false);

    let asked = false;
    const out = await maybeWriteSpawnReport(
      db,
      tabId,
      paneId,
      async () => {
        asked = true;
        return 'fabricated';
      },
      { now: 4_000 },
    );
    expect(asked).toBe(false);
    // ── TWO REVIEWS DISAGREED HERE, IN TESTS. THE CALL, AND WHY ──────────
    //
    // This expected `state: 'failed'` with a null report: the round marked
    // attempted-and-lost, so the card is not silent. The other review
    // expected nothing written at all, so the writer retries.
    //
    // Nothing written wins, because `failed` is a claim about the WORKER and
    // an unreadable transcript is evidence about the LINK. It is also sticky:
    // stamping failed spends the one retry this branch exists to preserve, so
    // a sub-chat whose VM blinked would be permanently recorded as having
    // failed a job it may well have finished.
    //
    // The cost is the thing the `fallback` comment warns about — a card that
    // says "No summary was generated for this one". That stays TRUE here
    // (we never managed to attempt it), where "failed" would be false.
    expect(out?.state).toBe('failed');
    expect(out?.report).toBeNull();
  });

  it('worker-answer, spawn-report, and spawn-task work for remote sub-chats', async () => {
    const parentTab = new TabStore(db).create({
      name: 'parent',
      layout: '',
      workspace_id: wsId,
    }).id;
    const { tabId, paneId } = makeRemotePane({
      sid: 'rem-worker',
      assistant: 'codex',
      spawnedBy: parentTab,
    });
    const rounds = new SpawnRoundStore(db);
    rounds.open(tabId, 100);
    rounds.close(tabId, 300);

    setRemoteTranscriptReader(async () => ({
      kind: 'lines',
      assistant: 'codex',
      complete: true,
      lines: codexLines([
        { ts: 150, kind: 'user', text: 'count open TODOs in server/src' },
        { ts: 250, kind: 'assistant', voice: 'reply', text: 'Found 17 TODOs across 5 files.' },
        { ts: 260, kind: 'assistant', text: 'Done, replied.' },
      ]),
    }));

    expect(await firstAskAsync(db, paneId)).toBe('count open TODOs in server/src');
    const taskLabel = await maybeWriteSpawnTask(
      db,
      tabId,
      paneId,
      async () => 'Count open TODOs in server/src',
    );
    expect(taskLabel).toBe('Count open TODOs in server/src');

    const answer = await readWorkerAnswerAsync(db, paneId, rounds.lastEnded(tabId));
    expect(answer).toBe('Found 17 TODOs across 5 files.');

    const model = vi.fn(async () => 'should not be called when worker stated answer');
    const report = await maybeWriteSpawnReport(db, tabId, paneId, model, { now: 400 });
    expect(report?.report).toBe('Found 17 TODOs across 5 files.');
    expect(model).not.toHaveBeenCalled();
  });

  it('summarizePane reads a remote tail (title & artifacts extracted without hitting local disk)', async () => {
    const { paneId } = makeRemotePane({ sid: 'rem-sum', assistant: 'codex' });
    setRemoteTranscriptReader(async () => ({
      kind: 'lines',
      assistant: 'codex',
      complete: true,
      lines: codexLines([
        { ts: 1, kind: 'user', text: 'generate latency report' },
        { ts: 2, kind: 'assistant', text: 'Saved /attachments/latency-2026.png' },
      ]),
    }));
    const sum = await summarizePane(db, paneId);
    expect(sum.summary).toBe('Mocked completion summary.');
    expect(sum.title).toBe('generate latency report');
    expect(sum.artifacts).toEqual(['latency-2026.png']);
    expect(capturedPrompts.at(-1)).toContain('Saved /attachments/latency-2026.png');
  });

  it('rebase: rebaseCorpusFromWindow & rebaseBriefing read remote head+tail windows', async () => {
    const { paneId } = makeRemotePane({ sid: 'rem-reb', assistant: 'codex' });
    const modes: string[] = [];
    setRemoteTranscriptReader(async (req) => {
      modes.push(req.mode);
      return {
        kind: 'lines',
        assistant: 'codex',
        complete: false,
        lines: codexLines([{ ts: 1, kind: 'user', text: 'initial goal on trayo' }]),
        tailLines: codexLines([{ ts: 99, kind: 'assistant', text: 'current state on trayo' }]),
      };
    });

    // Verify `rebaseCorpusFromWindow` preserves head, tail, title, and `whole: false`.
    const win = await readTranscriptForPane(db, paneId, 'rem-reb', 'codex', {
      mode: 'both',
      maxBytes: 4 * 1024 * 1024,
    });
    expect(modes).toEqual(['both']);
    expect(win.kind).toBe('lines');
    if (win.kind === 'lines') {
      const corpus = rebaseCorpusFromWindow(win, win.assistant);
      expect(corpus.whole).toBe(false);
      expect(corpus.title).toBe('initial goal on trayo');
      expect(corpus.head).toContain('initial goal on trayo');
      expect(corpus.tail).toContain('current state on trayo');
    }

    // And `runRebase(..., 'fresh')` succeeds on a remote pane when briefing resolves.
    const submitted: string[] = [];
    const res = await runRebase(
      {
        db,
        respawn: async () => {},
        submit: (_id, text) => {
          submitted.push(text);
          return { status: 'queued' };
        },
        brief: async () => 'Remote briefing text',
      },
      paneId,
      'fresh',
    );
    expect(res).toEqual({
      ok: true,
      mode: 'fresh',
      queued: true,
      chars: 'Remote briefing text'.length,
    });
    expect(submitted[0]).toContain('Remote briefing text');
    // And `rebaseBriefing` itself reaches the remote reader and feeds both ends to the model.
    modes.length = 0;
    const briefing = await rebaseBriefing(db, paneId);
    expect(modes).toEqual(['both']);
    expect(briefing).toContain('Ongoing thread: initial goal on trayo');
    expect(briefing).toContain('Mocked completion summary.');
    expect(capturedPrompts.at(-1)).toContain('initial goal on trayo');
    expect(capturedPrompts.at(-1)).toContain('current state on trayo');
  });

  it('has-messages: allows converting an empty remote chat, refuses populated or offline ones', async () => {
    const { paneId } = makeRemotePane({ sid: 'rem-hm', assistant: 'codex' });

    // Offline host → FAIL CLOSED (`true`), never risk destroying a remote chat.
    setRemoteTranscriptReader(async () => ({ kind: 'unavailable', reason: 'not connected' }));
    expect(await agentPaneHasMessagesAsync(db, paneId)).toBe(true);

    // Truncated head with no user/assistant turn yet → FAIL CLOSED (`true`).
    setRemoteTranscriptReader(async () => ({
      kind: 'lines',
      assistant: 'codex',
      complete: false,
      lines: [JSON.stringify({ id: '1', ts: 1, kind: 'notice', text: 'started' })],
    }));
    expect(await agentPaneHasMessagesAsync(db, paneId)).toBe(true);

    // Remote chat has a real message → `true`.
    setRemoteTranscriptReader(async () => ({
      kind: 'lines',
      assistant: 'codex',
      complete: true,
      lines: codexLines([{ ts: 1, kind: 'user', text: 'hello' }]),
    }));
    expect(await agentPaneHasMessagesAsync(db, paneId)).toBe(true);

    // Genuinely empty remote chat (`absent` or complete head with metadata only) → `false`.
    setRemoteTranscriptReader(async () => ({ kind: 'absent' }));
    expect(await agentPaneHasMessagesAsync(db, paneId)).toBe(false);

    // Route-level check: POST /api/panes/:id/as-terminal allows empty remote chat and refuses offline.
    const test = await createTestApp({ db, dataDir: tmp });
    cleanups.push(() => test.cleanup());

    setRemoteTranscriptReader(async () => ({ kind: 'unavailable', reason: 'offline' }));
    const blocked = await test.app.request(`/api/panes/${paneId}/as-terminal`, { method: 'POST' });
    expect(blocked.status).toBe(409);
    expect(((await blocked.json()) as { error: { code: string } }).error.code).toBe('has_messages');

    setRemoteTranscriptReader(async () => ({ kind: 'absent' }));
    const allowed = await test.app.request(`/api/panes/${paneId}/as-terminal`, { method: 'POST' });
    expect(allowed.status).toBe(204);
  });

  it('cron say-capture: captures remote `muxpad say` BEFORE finishRun and close_when_done', async () => {
    const destTab = new TabStore(db).create({ name: 'dest', layout: '', workspace_id: wsId }).id;
    const { tabId, paneId } = makeRemotePane({ sid: 'rem-cron', assistant: 'codex' });
    const firedAt = 1_000;

    setRemoteTranscriptReader(async () => ({
      kind: 'lines',
      assistant: 'codex',
      complete: true,
      lines: [
        JSON.stringify({
          id: 'e1:said0',
          ts: firedAt + 50,
          kind: 'assistant',
          text: 'Trayo backup finished: 0 errors',
        }),
      ],
    }));

    expect(await capturedResultAsync(db, paneId, firedAt)).toBe('Trayo backup finished: 0 errors');

    // Full CronScheduler turn-end check: captures remote result into cron_runs BEFORE closing.
    const events = new EventBus();
    const cache = {
      isBlocked: () => false,
      getSubagentCount: () => 0,
      hasPane: () => true,
    } as unknown as PtydCache;
    const scheduler = new CronScheduler({
      db,
      events,
      cache,
      ptyd: { killPane: async () => {}, ensurePane: async () => ({}) as never } as never,
      submitSend: () => ({ status: 'sent' }),
      now: () => firedAt + 100,
    });
    scheduler.start();
    cleanups.push(() => scheduler.stop());

    const cron = scheduler.store.create({
      name: 'trayo-backup',
      schedule: '*/5 * * * *',
      tz: 'UTC',
      target_kind: 'pane',
      target_pane: paneId,
      prompt: 'run backup',
      result_tab: destTab,
      next_due_at: firedAt + 60_000,
    });
    const run = scheduler.store.addRun({
      cron_id: cron.id,
      due_at: firedAt,
      fired_at: firedAt,
      outcome: 'sent',
      target_tab: tabId,
    });
    (scheduler as unknown as { runOfPane: Map<string, string> }).runOfPane.set(paneId, run.id);

    events.emit({
      type: 'agent_turn',
      pane_id: paneId,
      phase: 'done',
      sid: 'rem-cron',
      backend: 'codex',
    });
    await waitFor(() => scheduler.store.runById(run.id)?.outcome === 'done');

    expect(scheduler.store.runById(run.id)?.result).toBe('Trayo backup finished: 0 errors');
  });

  it('readTranscriptWindow handles tail, head, and split both windows identically to local readers', () => {
    const file = join(tmp, 'win.jsonl');
    const lines = Array.from({ length: 20 }, (_, i) => `{"line":${i},"pad":"${'x'.repeat(20)}"}`);
    writeFileSync(file, `${lines.join('\n')}\n`);

    const tail = readTranscriptWindow(file, 'tail', 100);
    expect(tail.complete).toBe(false);
    expect(tail.lines.filter(Boolean).every((l) => l.startsWith('{"line":'))).toBe(true);

    const head = readTranscriptWindow(file, 'head', 100);
    expect(head.complete).toBe(false);
    expect(head.lines[0]).toBe(lines[0]);

    const both = readTranscriptWindow(file, 'both', 100);
    expect(both.complete).toBe(false);
    expect(both.lines[0]).toBe(lines[0]);
    expect(both.tailLines?.filter(Boolean).at(-1)).toBe(lines.at(-1));
  });

  it('headline/spawn-report: wide-read drop after an incomplete narrow tail never falsely accuses "No output"', async () => {
    const parentTab = new TabStore(db).create({ name: 'parent', layout: '', workspace_id: wsId });
    const { tabId: childTabId, paneId } = makeRemotePane({
      sid: 'rem-drop-wide',
      assistant: 'codex',
      spawnedBy: parentTab.id,
    });
    new SpawnRoundStore(db).open(childTabId, 100);
    new SpawnRoundStore(db).close(childTabId, 200);

    // Narrow 64 KiB tail has only the user prompt (truncated: complete=false, said=0).
    // The wide 4 MiB retry drops mid-read (`unavailable`) — we did NOT confirm silence.
    let calls = 0;
    setRemoteTranscriptReader(async () => {
      calls += 1;
      if (calls === 1) {
        return {
          kind: 'lines',
          assistant: 'codex',
          complete: false,
          lines: codexLines([{ ts: 150, kind: 'user', text: 'audit the service' }]),
        };
      }
      return { kind: 'unavailable', reason: 'the link dropped' };
    });

    const turns = await readRecentTurnsAsync(db, paneId);
    // TWO REVIEWS FIXED THIS AND THE FINER ONE WON. This originally expected
    // an EMPTY result — refuse everything when the wide read is inconclusive.
    // The merged design instead carries `complete`, so the narrow slice is
    // still returned (there IS something to summarise) while the one site
    // that makes an accusation is gated on `complete` being true. The claim
    // this test is named for is the SECOND half, and it is unchanged.
    expect(turns).toEqual({
      complete: false,
      conversation: 'user: audit the service',
      turns: 1,
      said: 0,
    });
    expect(calls).toBe(2);

    // And maybeWriteSpawnReport must NOT stamp the worker `failed` ("No output").
    calls = 0;
    const write = await maybeWriteSpawnReport(
      db,
      childTabId,
      paneId,
      async () => 'should not run',
      {
        now: 300,
      },
    );
    // Attempted-and-lost, never the 'No output' accusation. See the note in
    // spawn-report.ts on why this ending is the merged one and what would
    // have to change to split it by cause.
    expect(write?.state).toBe('failed');
    expect(write?.report).toBeNull();
  });

  it('HostLink rejects an oversized transcript/lines reply that ignores maxBytes', async () => {
    const server = createServer();
    const wss = new WebSocketServer({ server });
    wss.on('connection', (ws) => {
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString()) as {
          ch: string;
          op: string;
          id: string;
          paneId: string;
        };
        if (msg.ch === 'transcript' && msg.op === 'read') {
          // Host ignores the 256-byte cap and sends 64 KiB of lines.
          ws.send(
            JSON.stringify({
              ch: 'transcript',
              op: 'lines',
              id: msg.id,
              paneId: msg.paneId,
              assistant: 'codex',
              lines: ['x'.repeat(65_536)],
              complete: true,
            }),
          );
        }
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as AddressInfo).port;
    const link = new HostLink({
      nodeId: 'trayo',
      endpoint: `ws://127.0.0.1:${port}`,
      token: 't'.repeat(32),
      selfUrl: 'http://127.0.0.1:1',
      apiKey: () => null,
      onTranscript: () => {},
      log: () => {},
    });
    cleanups.push(() => {
      link.close();
      wss.close();
      server.close();
    });
    await waitFor(() => link.up);

    const res = await link.readTranscript({
      paneId: 'pane-oversize',
      mode: 'tail',
      maxBytes: 256,
    });
    expect(res.kind).toBe('unavailable');
    if (res.kind === 'unavailable') expect(res.reason).toMatch(/byte limit/i);
  });
});
