/**
 * A SUB-CHAT'S QUESTION HAS TO REACH A CHAT SOMEBODY IS LOOKING AT.
 *
 * A worker started with `muxpad agent new` lives in its parent's work drawer,
 * not in the rail. So when it called `ask_user` the card rendered inside a pane
 * nobody had open, and the worker sat blocked until the user happened to go
 * looking — "sub-chats that ask questions should send those to the main chat
 * because no one is looking at it."
 *
 * This module decides WHERE such a question is also shown, and WHO may answer
 * it from there. ws.ts does the sending; everything with a decision in it is
 * here so it can be tested without a socket.
 *
 * ── THE ANSWER ADDRESS IS THE ASKER'S, NOT THE ROOT'S ───────────────────────
 * The worker's tool call is blocked on ITS OWN qid. The root therefore shows
 * the question under that same qid plus the asker's pane id, and an answer
 * from the root names both. Nothing is re-keyed, so there is no second id to
 * keep in sync and no translation table to get wrong: the frame that reaches
 * the worker's runner is byte-for-byte the one its own card would have sent.
 *
 * ── WHY THE ROOT AND NOT THE NEAREST ANCESTOR ───────────────────────────────
 * A mid-chain sub-agent is NOT a valid destination. It is itself a sub-chat —
 * in its own parent's drawer, out of the rail — so routing to it moves the
 * question from one pane nobody has open to another. It is also an AGENT, and
 * this question was put to the USER; a middle manager cannot answer on the
 * owner's behalf through a card. The only chat in the chain that is a row the
 * user watches is the top one, so that is where it goes. The asker's own pane
 * keeps the card too, so opening the worker still works.
 *
 * "Top" follows the rail's own rule (NavTree `rootOf`, and the
 * sub-chat-drawer note): the climb stops at a parent that is MISSING or
 * RETIRED, because a chat whose parent is gone from the live list is promoted
 * to a top-level row of its own — it IS what the user is looking at. A cycle
 * stops the climb too; it should be impossible, and a routing decision is not
 * the place to find out that it wasn't.
 */
import type { AgentQuestion, QuestionAsker } from '@muxpad/shared';
import type { PaneStore } from '../store/PaneStore.js';
import type { TabStore } from '../store/TabStore.js';

/** The minimum of the tab/pane stores the climb needs. */
export interface RouteLookup {
  /** The tab a pane belongs to, or null if the pane is gone. */
  paneTab(paneId: string): string | null;
  /** A tab's parent pointer and retirement, or null if the tab is gone. */
  tab(tabId: string): { spawned_by: string | null; retired_at: number | null } | null;
  /** The pane that IS a tab's chat (a tab holds one thing), or null. */
  tabPane(tabId: string): string | null;
}

/** The production lookup, over the live tab and pane tables. */
export function storeLookup(tabs: TabStore, panes: PaneStore): RouteLookup {
  return {
    paneTab: (paneId) => panes.getById(paneId)?.tab_id ?? null,
    tab: (tabId) => {
      const t = tabs.clockRow(tabId);
      return t ? { spawned_by: t.spawned_by, retired_at: t.retired_at } : null;
    },
    tabPane: (tabId) => panes.listByTab(tabId)[0]?.id ?? null,
  };
}

/**
 * Where else `paneId`'s questions should be shown: the pane of its top-level
 * ancestor chat, or null when it has none — a top-level chat's question
 * renders in that chat and nowhere else.
 */
export function questionDestination(paneId: string, lookup: RouteLookup): string | null {
  const startTab = lookup.paneTab(paneId);
  if (!startTab) return null;
  let top = startTab;
  const seen = new Set<string>([startTab]);
  for (;;) {
    const parentId = lookup.tab(top)?.spawned_by ?? null;
    if (!parentId || seen.has(parentId)) break;
    const parent = lookup.tab(parentId);
    if (!parent || parent.retired_at !== null) break;
    seen.add(parentId);
    top = parentId;
  }
  if (top === startTab) return null;
  const dest = lookup.tabPane(top);
  return dest && dest !== paneId ? dest : null;
}

/**
 * Which ancestor each OPEN routed question is showing in, by asker then qid.
 *
 * Recorded at the moment the question is presented rather than recomputed at
 * answer time: the tree can change under a waiting question (a parent
 * retires), and the card must be withdrawn from — and answerable from — the
 * place it was actually drawn.
 */
export class QuestionRoutes {
  private readonly byAsker = new Map<string, Map<string, string>>();

  route(asker: string, qid: string, dest: string): void {
    let m = this.byAsker.get(asker);
    if (!m) {
      m = new Map();
      this.byAsker.set(asker, m);
    }
    m.set(qid, dest);
  }

  destOf(asker: string, qid: string): string | undefined {
    return this.byAsker.get(asker)?.get(qid);
  }

  /** Forget one route; returns where it was showing. */
  release(asker: string, qid: string): string | undefined {
    const m = this.byAsker.get(asker);
    const dest = m?.get(qid);
    m?.delete(qid);
    if (m && m.size === 0) this.byAsker.delete(asker);
    return dest;
  }

  /** Forget every route of one asker (its turn ended, or its runner left). */
  releaseAll(asker: string): Array<{ qid: string; dest: string }> {
    const m = this.byAsker.get(asker);
    this.byAsker.delete(asker);
    return m ? [...m].map(([qid, dest]) => ({ qid, dest })) : [];
  }

  /** Every route, as a snapshot (safe to release while iterating). */
  all(): Array<{ asker: string; qid: string; dest: string }> {
    const out: Array<{ asker: string; qid: string; dest: string }> = [];
    for (const [asker, m] of this.byAsker)
      for (const [qid, dest] of m) out.push({ asker, qid, dest });
    return out;
  }

  /** Every open routed question showing in `dest`, for a (re)connecting client. */
  shownAt(dest: string): Array<{ asker: string; qid: string }> {
    const out: Array<{ asker: string; qid: string }> = [];
    for (const [asker, m] of this.byAsker)
      for (const [qid, d] of m) if (d === dest) out.push({ asker, qid });
    return out;
  }
}

type Answers = Array<{ question: string; answers: string[] }>;

/** Shape-check an answer list — a malformed entry would throw in the runner. */
export function isAnswerList(x: unknown): x is Answers {
  return (
    Array.isArray(x) &&
    x.every(
      (a) =>
        a &&
        typeof a.question === 'string' &&
        Array.isArray(a.answers) &&
        a.answers.every((v: unknown) => typeof v === 'string'),
    )
  );
}

/**
 * A chat socket's `answer` / `dismiss`, resolved to the runner that must get
 * it — or null to drop it.
 *
 * Without `pane` (or with the chat's own pane) it is the chat answering its
 * own question, exactly as before. WITH another pane it is an answer to a
 * routed question, and it is accepted only when that question is currently
 * routed to THIS chat: a socket on one chat must not be able to answer any
 * worker on the machine by naming its pane, and a question already answered
 * (its route released) cannot be answered or dismissed a second time.
 */
export function resolveQuestionAction(
  chatPaneId: string,
  msg: { t?: unknown; qid?: unknown; answers?: unknown; pane?: unknown },
  routes: QuestionRoutes,
):
  | { target: string; frame: { t: 'answer'; qid: string; answers: Answers } }
  | { target: string; frame: { t: 'dismiss'; qid: string } }
  | null {
  if (typeof msg.qid !== 'string' || !msg.qid) return null;
  const qid = msg.qid;
  let target = chatPaneId;
  if (msg.pane !== undefined && msg.pane !== chatPaneId) {
    if (typeof msg.pane !== 'string') return null;
    if (routes.destOf(msg.pane, qid) !== chatPaneId) return null;
    target = msg.pane;
  }
  if (msg.t === 'answer') {
    if (!isAnswerList(msg.answers)) return null;
    return { target, frame: { t: 'answer', qid, answers: msg.answers } };
  }
  if (msg.t === 'dismiss') return { target, frame: { t: 'dismiss', qid } };
  return null;
}

/** The frame an ancestor chat receives for a routed question. */
export function workerQuestionFrame(
  qid: string,
  questions: AgentQuestion[],
  from: QuestionAsker,
): { t: 'worker-question'; qid: string; questions: AgentQuestion[]; from: QuestionAsker } {
  return { t: 'worker-question', qid, questions, from };
}

/**
 * Show a question that just reached the FRONT of `asker`'s queue in its
 * top-level ancestor too, if it has one. Returns the destination, or null for
 * a top-level chat (whose question stays where it is). The one function ws.ts
 * calls, so the test of the routing is a test of what ships.
 */
export function presentRouted(
  asker: string,
  qid: string,
  questions: AgentQuestion[],
  deps: {
    lookup: RouteLookup;
    routes: QuestionRoutes;
    describe: (paneId: string) => QuestionAsker | null;
    send: (destPaneId: string, frame: ReturnType<typeof workerQuestionFrame>) => void;
  },
): string | null {
  const dest = questionDestination(asker, deps.lookup);
  if (!dest) return null;
  const from = deps.describe(asker);
  if (!from) return null;
  deps.routes.route(asker, qid, dest);
  deps.send(dest, workerQuestionFrame(qid, questions, from));
  return dest;
}

/** The frame that withdraws a routed card from its ancestor. */
export function workerQuestionDoneFrame(
  asker: string,
  qid: string,
): { t: 'worker-question-done'; qid: string; paneId: string } {
  return { t: 'worker-question-done', qid, paneId: asker };
}

/**
 * RE-DECIDE WHERE EVERY OPEN QUESTION BELONGS, and move the ones that moved.
 *
 * `presentRouted` decides once, when a question reaches the front of its
 * queue. The tree does not hold still while a worker waits:
 *
 *   · the ROOT IT WAS SHOWN IN RETIRES OR IS DELETED — its card leaves the
 *     live view with it, and a worker waiting on a card nobody can see is
 *     the failure this module exists to prevent;
 *   · the worker is REPARENTED — the chat it now belongs to has no card and
 *     cannot answer, while the one it left still can;
 *   · a top-level chat is adopted under another (it becomes a sub-chat), or a
 *     sub-chat's parents all retire (it becomes a top-level row itself).
 *
 * So whenever the tree changes, every open front question is routed again
 * with the same rule, and a changed destination is a MOVE: withdrawn from the
 * old chat (which also revokes its right to answer — authorisation reads the
 * route) and presented in the new one. Routes whose question is no longer
 * open are withdrawn too. Idempotent: an unchanged tree sends nothing.
 */
export function reconcileRoutes(
  open: Iterable<{ asker: string; qid: string; questions: AgentQuestion[] }>,
  deps: {
    lookup: RouteLookup;
    routes: QuestionRoutes;
    describe: (paneId: string) => QuestionAsker | null;
    send: (
      destPaneId: string,
      frame: ReturnType<typeof workerQuestionFrame> | ReturnType<typeof workerQuestionDoneFrame>,
    ) => void;
  },
): void {
  const live = new Set<string>();
  for (const { asker, qid, questions } of open) {
    live.add(`${asker}\u0000${qid}`);
    const want = questionDestination(asker, deps.lookup);
    const from = want ? deps.describe(asker) : null;
    const target = want && from ? want : null;
    const cur = deps.routes.destOf(asker, qid) ?? null;
    if (cur === target) continue;
    if (cur) {
      deps.routes.release(asker, qid);
      deps.send(cur, workerQuestionDoneFrame(asker, qid));
    }
    if (target && from) {
      deps.routes.route(asker, qid, target);
      deps.send(target, workerQuestionFrame(qid, questions, from));
    }
  }
  for (const { asker, qid, dest } of deps.routes.all()) {
    if (live.has(`${asker}\u0000${qid}`)) continue;
    deps.routes.release(asker, qid);
    deps.send(dest, workerQuestionDoneFrame(asker, qid));
  }
}
