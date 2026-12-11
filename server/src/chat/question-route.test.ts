// A SUB-CHAT'S QUESTION REACHES THE ROOT, AND THE ROOT'S ANSWER REACHES IT.
//
// The routing decisions run against the REAL tab/pane tables (in-memory db),
// and the deep worker is the REAL Claude backend behind the fake SDK — so the
// last test is the whole chain the brief asked to be proven: a worker two
// levels down calls `ask_user`, the card shows in the root, the root answers,
// and the worker's own blocked tool call returns that answer.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@anthropic-ai/claude-agent-sdk', () => import('../test-helpers/fakeAgentSdk.js'));

import { ASK_DISMISSED_TAG } from '../agent-runner/ask-outcome.js';
import { createClaudeBackend } from '../agent-runner/backends/claude.js';
import type { RunnerFrame } from '../agent-runner/protocol.js';
import { PaneStore } from '../store/PaneStore.js';
import { TabStore } from '../store/TabStore.js';
import { WorkspaceStore } from '../store/WorkspaceStore.js';
import { runMigrations } from '../store/migrations.js';
import {
  fakeMcpTool,
  fakeSession,
  mcpExtra,
  resetFakeAgentSdk,
} from '../test-helpers/fakeAgentSdk.js';
import {
  QuestionRoutes,
  presentRouted,
  questionDestination,
  reconcileRoutes,
  resolveQuestionAction,
  storeLookup,
  workerQuestionDoneFrame,
} from './question-route.js';

let dataDir: string;
beforeAll(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'muxpad-qroute-'));
  process.env.MUXPAD_DATA_DIR = dataDir;
  return () => rmSync(dataDir, { recursive: true, force: true });
});
afterEach(() => resetFakeAgentSdk());

let tabs: TabStore;
let panes: PaneStore;
let wsId: string;
beforeEach(() => {
  const db = new Database(':memory:');
  runMigrations(db);
  tabs = new TabStore(db);
  panes = new PaneStore(db);
  wsId = new WorkspaceStore(db).create({ name: 'W' }).id;
});

/** One chat: a tab holding one pane, optionally spawned by another chat. */
function chat(name: string, parent?: { tabId: string }) {
  const tab = tabs.create({
    name,
    layout: 'p',
    workspace_id: wsId,
    spawned_by: parent?.tabId ?? null,
  });
  const pane = panes.create({ tab_id: tab.id, shell: '/bin/cat', cwd: '/tmp' });
  return { tabId: tab.id, paneId: pane.id, name };
}

const lookup = () => storeLookup(tabs, panes);

describe('where a question goes', () => {
  it('a top-level chat keeps its question to itself', () => {
    const root = chat('root');
    expect(questionDestination(root.paneId, lookup())).toBeNull();
  });

  it('a direct child routes to its parent', () => {
    const root = chat('root');
    const kid = chat('kid', root);
    expect(questionDestination(kid.paneId, lookup())).toBe(root.paneId);
  });

  it('a grandchild routes to the ROOT, skipping the mid-chain sub-agent', () => {
    const root = chat('root');
    const mid = chat('mid', root);
    const deep = chat('deep', mid);
    expect(questionDestination(deep.paneId, lookup())).toBe(root.paneId);
  });

  it('a retired ancestor stops the climb — the rail promotes the chat below it', () => {
    const root = chat('root');
    const mid = chat('mid', root);
    const deep = chat('deep', mid);
    tabs.retire(root.tabId, 'archived');
    expect(questionDestination(deep.paneId, lookup())).toBe(mid.paneId);
    tabs.retire(mid.tabId, 'archived');
    expect(questionDestination(deep.paneId, lookup())).toBeNull();
  });

  it('survives a spawned_by cycle', () => {
    const a = chat('a');
    const b = chat('b', a);
    tabs.update(a.tabId, { spawned_by: b.tabId } as never);
    // Whatever it picks, it must terminate and never route to itself.
    const d = questionDestination(b.paneId, lookup());
    expect(d).not.toBe(b.paneId);
  });

  it('an unknown pane routes nowhere', () => {
    expect(questionDestination('nope', lookup())).toBeNull();
  });
});

describe('who may answer from where', () => {
  it('a chat answers its own question with no pane named — unchanged behaviour', () => {
    const r = resolveQuestionAction(
      'root',
      { t: 'answer', qid: 'q1', answers: [{ question: 'x', answers: ['A'] }] },
      new QuestionRoutes(),
    );
    expect(r).toEqual({
      target: 'root',
      frame: { t: 'answer', qid: 'q1', answers: [{ question: 'x', answers: ['A'] }] },
    });
  });

  it('a routed question is answerable only from the chat it was routed to', () => {
    const routes = new QuestionRoutes();
    routes.route('worker', 'q1', 'root');
    const msg = { t: 'dismiss', qid: 'q1', pane: 'worker' };
    expect(resolveQuestionAction('root', msg, routes)).toEqual({
      target: 'worker',
      frame: { t: 'dismiss', qid: 'q1' },
    });
    expect(resolveQuestionAction('other-chat', msg, routes)).toBeNull();
    // Not routed (never was, or already settled): refused, not relayed.
    expect(resolveQuestionAction('root', { ...msg, qid: 'q2' }, routes)).toBeNull();
    routes.release('worker', 'q1');
    expect(resolveQuestionAction('root', msg, routes)).toBeNull();
  });

  it('rejects malformed answers', () => {
    const routes = new QuestionRoutes();
    expect(
      resolveQuestionAction('root', { t: 'answer', qid: 'q', answers: [{ q: 1 }] }, routes),
    ).toBeNull();
    expect(resolveQuestionAction('root', { t: 'answer', answers: [] }, routes)).toBeNull();
  });
});

describe('a worker two levels deep asks; the root answers', () => {
  /** A real Claude backend standing in for the deep worker's runner. */
  function bootWorker(paneId: string) {
    const sent: RunnerFrame[] = [];
    const backend = createClaudeBackend(
      {
        emit: (f) => void sent.push(f),
        log: () => {},
        connected: () => true,
        paneId,
        apiUrl: 'http://127.0.0.1:1',
      },
      { requestedSid: null, requestedModel: null, mode: 'chat' },
    );
    const session = fakeSession();
    const loop = backend.start().catch(() => {});
    return {
      backend,
      sent,
      async stop() {
        session.end();
        await new Promise((r) => setTimeout(r, 10));
        await loop;
      },
    };
  }

  /** What ws.ts does with frames: route the question, deliver the answer. */
  function wire(worker: ReturnType<typeof bootWorker>, workerPane: string) {
    const routes = new QuestionRoutes();
    const inbox = new Map<string, Array<Record<string, unknown>>>();
    const toChat = (pane: string, f: Record<string, unknown>) => {
      const list = inbox.get(pane) ?? [];
      list.push(f);
      inbox.set(pane, list);
    };
    const pump = () => {
      for (const f of worker.sent.splice(0)) {
        if (f.t === 'question') {
          toChat(workerPane, f as never);
          presentRouted(workerPane, f.qid, f.questions, {
            lookup: lookup(),
            routes,
            describe: (p) => {
              const tab = tabs.getById(panes.getById(p)?.tab_id ?? '');
              return tab ? { paneId: p, tabId: tab.id, name: tab.name } : null;
            },
            send: (dest, frame) => toChat(dest, frame),
          });
        } else if (f.t === 'question-done') {
          toChat(workerPane, f as never);
          const dest = routes.release(workerPane, f.qid);
          if (dest) toChat(dest, workerQuestionDoneFrame(workerPane, f.qid));
        }
      }
    };
    /** A chat socket on `chatPane` sends `msg`; deliver it as ws.ts would. */
    const fromChat = (chatPane: string, msg: Record<string, unknown>) => {
      const r = resolveQuestionAction(chatPane, msg, routes);
      if (!r) return false;
      expect(r.target).toBe(workerPane); // only the deep worker has a runner here
      if (r.frame.t === 'answer') worker.backend.answer(r.frame.qid, r.frame.answers);
      else worker.backend.dismiss?.(r.frame.qid);
      return true;
    };
    return { routes, inbox, pump, fromChat };
  }

  const ask = () =>
    fakeMcpTool('ask_user').handler(
      {
        questions: [
          {
            question: 'Which database?',
            header: 'DB',
            options: [{ label: 'Postgres' }, { label: 'SQLite' }],
          },
        ],
      } as never,
      mcpExtra('toolu_ask'),
    );

  it('the deep worker unblocks with the value chosen in the root', async () => {
    const root = chat('Plan the migration');
    const mid = chat('mid coordinator', root);
    const deep = chat('schema worker', mid);
    const worker = bootWorker(deep.paneId);
    const w = wire(worker, deep.paneId);

    let settled = false;
    const call = ask().then((r) => {
      settled = true;
      return r;
    });
    await new Promise((r) => setTimeout(r, 10));
    w.pump();

    // The card is in the ROOT, named for the worker that asked, under the
    // worker's own qid — and NOT in the mid-chain coordinator.
    const shown = w.inbox.get(root.paneId)?.find((f) => f.t === 'worker-question') as {
      qid: string;
      from: { paneId: string; name: string };
    };
    expect(shown).toBeDefined();
    expect(shown.from).toMatchObject({ paneId: deep.paneId, name: 'schema worker' });
    expect(w.inbox.get(mid.paneId)).toBeUndefined();
    expect(settled).toBe(false);

    // A chat that the question was NOT routed to cannot answer it.
    expect(
      w.fromChat(mid.paneId, {
        t: 'answer',
        qid: shown.qid,
        pane: deep.paneId,
        answers: [{ question: 'Which database?', answers: ['SQLite'] }],
      }),
    ).toBe(false);
    await new Promise((r) => setTimeout(r, 10));
    expect(settled).toBe(false);

    // The root answers.
    expect(
      w.fromChat(root.paneId, {
        t: 'answer',
        qid: shown.qid,
        pane: deep.paneId,
        answers: [{ question: 'Which database?', answers: ['Postgres'] }],
      }),
    ).toBe(true);
    const result = await call;
    expect(result.content[0]?.text).toContain('→ Postgres');
    expect(result.content[0]?.text).not.toContain(ASK_DISMISSED_TAG);

    // And the card is withdrawn from the root, and its route forgotten.
    w.pump();
    expect(w.inbox.get(root.paneId)).toContainEqual({
      t: 'worker-question-done',
      qid: shown.qid,
      paneId: deep.paneId,
    });
    expect(w.routes.shownAt(root.paneId)).toEqual([]);
    // A second answer — or a dismiss — after the fact goes nowhere.
    expect(w.fromChat(root.paneId, { t: 'dismiss', qid: shown.qid, pane: deep.paneId })).toBe(
      false,
    );
    await worker.stop();
  });

  it('dismissing in the root unblocks the deep worker with an explicit dismissal', async () => {
    const root = chat('root');
    const mid = chat('mid', root);
    const deep = chat('deep', mid);
    const worker = bootWorker(deep.paneId);
    const w = wire(worker, deep.paneId);
    const call = ask();
    await new Promise((r) => setTimeout(r, 10));
    w.pump();
    const shown = w.inbox.get(root.paneId)?.find((f) => f.t === 'worker-question') as {
      qid: string;
    };
    expect(w.fromChat(root.paneId, { t: 'dismiss', qid: shown.qid, pane: deep.paneId })).toBe(true);
    const result = await call;
    expect(result.content[0]?.text.startsWith(ASK_DISMISSED_TAG)).toBe(true);
    await worker.stop();
  });
});

describe('an OPEN question follows the tree when it changes', () => {
  // The decision used to be made once, when the question was presented. These
  // cases all change the tree AFTER that — the order the earlier retire test
  // never covered.
  const QS = [
    {
      question: 'Which database?',
      header: 'DB',
      multiSelect: false,
      options: [{ label: 'Postgres' }, { label: 'SQLite' }],
    },
  ];
  function rig() {
    const routes = new QuestionRoutes();
    const sent: Array<{ dest: string; t: unknown }> = [];
    const deps = {
      lookup: lookup(),
      routes,
      describe: (p: string) => {
        const tab = tabs.getById(panes.getById(p)?.tab_id ?? '');
        return tab ? { paneId: p, tabId: tab.id, name: tab.name } : null;
      },
      send: (dest: string, f: { t: unknown }) => void sent.push({ dest, t: f.t }),
    };
    const present = (asker: string) => presentRouted(asker, 'q1', QS, deps);
    const reconcile = (asker: string) =>
      reconcileRoutes([{ asker, qid: 'q1', questions: QS }], deps);
    const canAnswer = (chatPane: string, asker: string) =>
      resolveQuestionAction(chatPane, { t: 'dismiss', qid: 'q1', pane: asker }, routes) !== null;
    return { routes, sent, present, reconcile, canAnswer };
  }

  it('root RETIRES while the question is open → it moves to the next live ancestor', () => {
    const root = chat('root');
    const mid = chat('mid', root);
    const deep = chat('deep', mid);
    const r = rig();
    expect(r.present(deep.paneId)).toBe(root.paneId);
    tabs.retire(root.tabId, 'archived');
    r.sent.length = 0;
    r.reconcile(deep.paneId);
    expect(r.sent).toEqual([
      { dest: root.paneId, t: 'worker-question-done' },
      { dest: mid.paneId, t: 'worker-question' },
    ]);
    expect(r.canAnswer(mid.paneId, deep.paneId)).toBe(true);
    expect(r.canAnswer(root.paneId, deep.paneId)).toBe(false);
  });

  it('root is DELETED while the question is open → it moves too', () => {
    const root = chat('root');
    const mid = chat('mid', root);
    const deep = chat('deep', mid);
    const r = rig();
    r.present(deep.paneId);
    tabs.delete(root.tabId);
    r.sent.length = 0;
    r.reconcile(deep.paneId);
    expect(r.sent).toContainEqual({ dest: mid.paneId, t: 'worker-question' });
    expect(r.routes.destOf(deep.paneId, 'q1')).toBe(mid.paneId);
  });

  it('every ancestor retires → the card leaves them; the worker is its own row now', () => {
    const root = chat('root');
    const kid = chat('kid', root);
    const r = rig();
    r.present(kid.paneId);
    tabs.retire(root.tabId, 'archived');
    r.sent.length = 0;
    r.reconcile(kid.paneId);
    expect(r.sent).toEqual([{ dest: root.paneId, t: 'worker-question-done' }]);
    expect(r.routes.all()).toEqual([]);
  });

  it('the worker is REPARENTED → the new root gets the card and the control, the old loses both', () => {
    const a = chat('A');
    const b = chat('B');
    const kid = chat('kid', a);
    const r = rig();
    expect(r.present(kid.paneId)).toBe(a.paneId);
    tabs.setSpawnedBy(kid.tabId, b.tabId);
    r.sent.length = 0;
    r.reconcile(kid.paneId);
    expect(r.sent).toEqual([
      { dest: a.paneId, t: 'worker-question-done' },
      { dest: b.paneId, t: 'worker-question' },
    ]);
    expect(r.canAnswer(b.paneId, kid.paneId)).toBe(true);
    expect(r.canAnswer(a.paneId, kid.paneId)).toBe(false);
  });

  it('a top-level chat ADOPTED under another starts showing there', () => {
    const a = chat('A');
    const b = chat('B');
    const r = rig();
    expect(r.present(a.paneId)).toBeNull();
    tabs.setSpawnedBy(a.tabId, b.tabId);
    r.reconcile(a.paneId);
    expect(r.sent).toEqual([{ dest: b.paneId, t: 'worker-question' }]);
  });

  it('an unchanged tree sends nothing', () => {
    const root = chat('root');
    const kid = chat('kid', root);
    const r = rig();
    r.present(kid.paneId);
    r.sent.length = 0;
    r.reconcile(kid.paneId);
    r.reconcile(kid.paneId);
    expect(r.sent).toEqual([]);
  });

  it('a route whose question is no longer open is withdrawn', () => {
    const root = chat('root');
    const kid = chat('kid', root);
    const r = rig();
    r.present(kid.paneId);
    r.sent.length = 0;
    reconcileRoutes([], {
      lookup: lookup(),
      routes: r.routes,
      describe: () => null,
      send: (dest, f) => void r.sent.push({ dest, t: f.t }),
    });
    expect(r.sent).toEqual([{ dest: root.paneId, t: 'worker-question-done' }]);
  });
});
