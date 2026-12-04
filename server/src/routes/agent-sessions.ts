import { BASELINE_AGENT_MODE, type ChatEvent, normalizeTranscriptLine } from '@muxpad/shared';
import type Database from 'better-sqlite3';
import { type Context, Hono } from 'hono';
import { z } from 'zod';
import type { AgentBridge } from '../agent-bridge.js';
import { findTranscript, identityNormalize, muxpadLocate } from '../chat/TranscriptReader.js';
import { readTailLines } from '../chat/has-messages.js';
import type { EventBus } from '../events.js';
import type { PaneOps } from '../node-link/PaneRouter.js';
import type { PtydClient } from '../ptyd-client/PtydClient.js';
import { AgentSessionStore } from '../store/AgentSessionStore.js';
import { InboundMessageStore } from '../store/InboundMessageStore.js';
import { LOCAL_NODE_ID, NodeStore } from '../store/NodeStore.js';
import { PaneStore } from '../store/PaneStore.js';
import { canActOnPane } from '../team/access.js';
import { recordAuthor, stampSend } from '../team/authorship.js';
import { isAdmin, principalOf, teamAuthConfig } from '../team/identity.js';
import { sessionAccessFilter, sessionClaimRefused } from '../team/session-access.js';

// How much of a transcript's tail to read when serving /transcript. Bounds
// the read on multi-GB transcripts; comfortably holds the max `tail` events
// (image-heavy lines run to hundreds of KB, hence the generous window).
const TRANSCRIPT_TAIL_BYTES = 4 * 1024 * 1024;

// Session ids become a filename (`<sid>.jsonl`) that the tail resolves by
// scanning project dirs — so constrain the charset to prevent a crafted id
// (`../…`, absolute paths) from making the reader probe/stream arbitrary files.
const SessionId = z.string().regex(/^[A-Za-z0-9._-]{1,128}$/);

const RegisterSchema = z.object({
  pane_id: z.string().min(1),
  assistant: z.string().optional(),
  cwd: z.string().optional(),
  session_id: SessionId.optional(),
  pid: z.number().int().positive().optional(),
});

const HookSchema = z.object({
  pane_id: z.string().min(1),
  session_id: SessionId,
  source: z.string().optional(),
});

/**
 * Agent-session tracking. Because muxpad owns every Claude launch (the
 * `muxpad claude` wrapper), discovery is deterministic, not fs-watched:
 *   - `POST /register` — the wrapper, at launch, with the minted --session-id.
 *   - `POST /hook` — the SessionStart hook the wrapper installs, on every
 *     start / resume / compact / fork, with the real provider session-id.
 * See docs/plans/2026-07-01-web-chat-session-switching.md.
 */
export function agentSessionsRoutes(deps: {
  db: Database.Database;
  ptyd: PaneOps;
  events?: EventBus;
  agentBridge?: AgentBridge;
}): Hono {
  const app = new Hono();
  const store = new AgentSessionStore(deps.db);
  const emitChange = (paneId: string) =>
    deps.events?.emit({ type: 'agent_session.updated', pane_id: paneId });

  // Shared view mode (terminal | chat) for the session — persisted so the
  // choice propagates across devices (switch to chat on desktop → mobile shows
  // chat too, instead of an empty terminal whose Claude was taken over).
  app.post('/:paneId/view-mode', async (c) => {
    const body = z
      .object({ mode: z.enum(['terminal', 'chat']) })
      .parse(await c.req.json().catch(() => ({})));
    store.setViewMode(c.req.param('paneId'), body.mode);
    // Push (don't wait for the poll): other devices flip their face live.
    emitChange(c.req.param('paneId'));
    return c.body(null, 204);
  });

  // Deliver a user message to the pane's connected agent runner — HTTP
  // counterpart of the chat socket's `send` frame, for the CLI's
  // `muxpad agent new "message"` flow (and anything else scripted). Only
  // runner-owned panes: no headless-spawn fallback, none of its guard
  // cascade. 409 with a reason while the runner is still booting — callers
  // poll; the runner registers within a few seconds of pane spawn.
  //
  // `from_pane` is WHO IS SENDING — `$MUXPAD_PANE_ID`, which every process
  // inside a muxpad pane carries, so `muxpad agent send` can say which chat it
  // ran in. Optional, and its absence is a real answer rather than a gap: the
  // web composer is the human, and a human message renders exactly as it always
  // has. See InboundMessageStore for what is stored and why it is not the text.
  app.post('/:paneId/send', async (c) => {
    const body = z
      .object({
        text: z
          .string()
          .min(1)
          .max(64 * 1024),
        from_pane: z.string().min(1).max(128).optional(),
      })
      .parse(await c.req.json().catch(() => ({})));
    const paneId = c.req.param('paneId');
    // Identity batch: the sender is the request's VERIFIED identity. A person
    // not owning the chat is tagged for the agent; an agent's `from_pane` is
    // its own pane key, not the body's claim (team mode).
    const sender = principalOf(c);
    const text = stampSend(deps.db, sender, paneId, body.text);
    const fromPane =
      teamAuthConfig().mode !== 'off' && sender?.kind === 'pane'
        ? sender.paneId
        : teamAuthConfig().mode !== 'off' && sender?.kind === 'user'
          ? undefined
          : body.from_pane;
    const res = deps.agentBridge?.send(paneId, text) ?? {
      ok: false as const,
      reason: 'agent relay unavailable',
    };
    if (res.ok) recordAuthor(deps.db, sender, paneId, text);
    // ONLY ON ACCEPTANCE, and only when somebody claimed to be a pane.
    // Provenance for a message that was refused would put a card on a bubble
    // that never appears. A QUEUED message is accepted — it arrives when the
    // current turn ends, which is exactly the delayed delivery the text-keyed
    // join exists to survive.
    if (res.ok && fromPane) recordInbound(paneId, fromPane, text);
    return c.json(res, res.ok ? 202 : 409);
  });

  /**
   * INTERRUPT the pane's in-flight turn — the Stop button over HTTP.
   *
   * 200 `{stopped:true}` when a turn was relayed a stop, 200 `{stopped:false}`
   * when there was nothing running. Both are successes: "it was already idle"
   * is the answer to "stop it", not an error, and a caller scripting a
   * recovery sweep should not have to tell a no-op from a failure.
   */
  app.post('/:paneId/stop', (c) => {
    const paneId = c.req.param('paneId');
    // A PANE THAT DOES NOT EXIST IS NOT "ALREADY IDLE". Both used to answer
    // `{stopped:false}`, so a typo'd pane id printed "no turn was running" and
    // exited 0 — a recovery script would have reported success at stopping
    // something it never reached.
    if (!store.getByPane(paneId) && !new PaneStore(deps.db).getById(paneId))
      return c.json(
        { error: { code: 'not_found', message: 'no chat or agent with that pane id' } },
        404,
      );
    const stopped = deps.agentBridge?.stop(paneId) ?? false;
    return c.json({ stopped });
  });

  /**
   * Note that a message arrived in this pane's chat, from another chat.
   *
   * Both ends are resolved pane → TAB here, because a chat is a tab: the
   * receiving conversation is drawn per tab, and the sender has to survive its
   * pane being respawned under it. An unresolvable SENDER is recorded as null
   * rather than dropped — muxpad knows a send happened and cannot name a chat
   * behind it, and saying so is better than an invented attribution.
   *
   * Never throws into the send path. This is an annotation on a message that has
   * already been accepted by the runner; a failure here must cost the card, not
   * the delivery.
   */
  function recordInbound(toPaneId: string, fromPaneId: string, text: string): void {
    try {
      const panes = new PaneStore(deps.db);
      const to = panes.getById(toPaneId);
      if (!to) return; // nothing to hang the record on
      // A chat does not brief itself — a pane sending into its own chat is the
      // agent talking to itself, and a "from" card on that says nothing.
      const from = panes.getById(fromPaneId);
      if (from?.tab_id === to.tab_id) return;
      new InboundMessageStore(deps.db).record({
        tabId: to.tab_id,
        text,
        fromTabId: from?.tab_id ?? null,
      });
    } catch {
      // A card is worth strictly less than a delivered message.
    }
  }

  /**
   * team-muxpad (review R1, V2): registration and the SessionStart hook name
   * their pane in the BODY, which the URL guard cannot see. They are writes
   * bound to that pane: an agent may write only its own, a person only one
   * they may act on — and a session id already tied to a chat the caller
   * cannot read is not theirs to rebind (that would point this chat's
   * transcript at another chat's history).
   */
  const sessionWriteRefused = (c: Context, paneId: string, sid?: string): boolean => {
    if (teamAuthConfig().mode === 'off') return false;
    const p = principalOf(c);
    if (p?.kind === 'system' || isAdmin(p)) return false;
    if (!p) return true;
    if (p.kind === 'pane' && p.paneId !== paneId) return true;
    if (!canActOnPane(deps.db, p, paneId)) return true;
    // Review R2 (F4): moving a session needs rights over where it was, not
    // just the right to read it.
    return sessionClaimRefused(deps.db, p, paneId, sid);
  };
  const refusedWrite = (c: Context) =>
    c.json({ error: { code: 'forbidden', message: 'not your session to register' } }, 403);

  app.post('/register', async (c) => {
    const body = RegisterSchema.parse(await c.req.json().catch(() => ({})));
    if (sessionWriteRefused(c, body.pane_id, body.session_id)) return refusedWrite(c);
    const session = store.register(body);
    emitChange(body.pane_id);
    return c.json(session, 201);
  });

  app.post('/hook', async (c) => {
    const body = HookSchema.parse(await c.req.json().catch(() => ({})));
    if (sessionWriteRefused(c, body.pane_id, body.session_id)) return refusedWrite(c);
    const session = store.recordSessionId(body.pane_id, body.session_id);
    // Unknown pane = a session muxpad didn't launch. Out of scope; ack softly
    // so the hook (which runs inside Claude) never surfaces an error.
    if (!session) return c.json({ ok: false, reason: 'no agent session for that pane id' }, 202);
    emitChange(body.pane_id);
    return c.json(session);
  });

  // `turn_active`: the runner registry's real turn state (true mid-turn,
  // false idle, false when no runner is connected). Deliberately NOT the
  // pane's `status`/`busy`, which is broader by design — it stays `working`
  // while a background subagent outlives the turn that launched it, and on a
  // runner-LESS pane it tracks raw pty output. This is the narrow "is a turn
  // in flight right now" that `muxpad agent wait` needs.
  const turnActive = (paneId: string): boolean => deps.agentBridge?.turnActive(paneId) === true;

  // Every tracked session. `mode` is joined in from the PANE row (the source
  // of truth for Chat / Agent mode) rather than duplicated onto agent_sessions:
  // the mode belongs to the pane and must survive a session being re-minted.
  app.get('/', (c) => {
    const panes = new PaneStore(deps.db);
    return c.json(
      store.list().map((s) => ({
        ...s,
        mode: panes.getById(s.pane_id)?.mode ?? BASELINE_AGENT_MODE,
        turn_active: turnActive(s.pane_id),
      })),
    );
  });

  // Last N normalized transcript events for a pane's session, as JSONL —
  // role/text/tool-use ChatEvents, whatever the backend. CLI consumers must
  // never have to parse raw backend formats (Claude's projects JSONL vs the
  // muxpad-normalized log); the same TranscriptReader machinery the chat
  // socket uses does the translation here.
  app.get('/:paneId/transcript', (c) => {
    const paneId = c.req.param('paneId');
    const sess = store.getByPane(paneId);
    if (!sess) return c.json({ error: 'no agent session for that pane id' }, 404);
    const sid = sess.current_sid;
    if (!sid) return c.json({ error: 'session has no transcript yet' }, 404);
    // Review R2 (F4): the history this sid resolves to belongs to whichever
    // pane the durable record names; the caller must be able to read THAT.
    const recorded = (
      deps.db.prepare('SELECT pane_id FROM session_history WHERE sid = ?').get(sid) as
        | { pane_id: string | null }
        | undefined
    )?.pane_id;
    if (recorded && recorded !== paneId && !sessionAccessFilter(deps.db, principalOf(c))(recorded))
      return c.json({ error: 'transcript not found' }, 404);
    // ── A REMOTE PANE'S HISTORY IS NOT ON THIS DISK ────────────────────
    //
    // The locators below search by SESSION ID on this machine, with no idea
    // which machine the pane belongs to. A trust review showed what that
    // allows: a host reports its own pane's sid as some PERSONAL chat's sid
    // (the runner hello checks the sid's shape and nothing more) and then
    // reads that conversation back through this very route, which is
    // correctly scoped to its own pane and still hands over the wrong
    // history. Session ids are not secret — they sit in `startup_cmd` as
    // `--resume <sid>`.
    //
    // Gated on the pane living here. Remote history must come from its own
    // host over the link; until that exists, 404 is the honest answer.
    if (new NodeStore(deps.db).nodeForPane(paneId) !== LOCAL_NODE_ID)
      return c.json(
        { error: 'this agent runs on another machine; its history is not available here' },
        409,
      );
    // Claude writes ~/.claude/projects/**/<sid>.jsonl; codex/cursor write the
    // muxpad-normalized log. Same locator cascade as the summarize route.
    const path = (sess.assistant === 'claude' ? findTranscript(sid) : null) ?? muxpadLocate(sid);
    if (!path) return c.json({ error: 'transcript not found' }, 404);
    const tailQ = Number(c.req.query('tail') ?? 100);
    const tail = Number.isInteger(tailQ) && tailQ > 0 ? Math.min(tailQ, 1000) : 100;
    const normalize = sess.assistant === 'claude' ? normalizeTranscriptLine : identityNormalize;
    let lines: string[];
    try {
      lines = readTailLines(path, TRANSCRIPT_TAIL_BYTES);
    } catch {
      return c.json({ error: 'transcript unreadable' }, 404);
    }
    const events: ChatEvent[] = [];
    for (const line of lines) {
      if (!line.trim()) continue;
      let obj: unknown;
      try {
        obj = JSON.parse(line);
      } catch {
        continue; // torn/garbage line — skip, never break the feed
      }
      events.push(...normalize(obj));
    }
    const body = events
      .slice(-tail)
      .map((e) => JSON.stringify(e))
      .join('\n');
    return c.text(body ? `${body}\n` : '', 200, { 'content-type': 'application/x-ndjson' });
  });

  app.get('/by-pane/:paneId', (c) => {
    const paneId = c.req.param('paneId');
    const session = store.getByPane(paneId);
    if (!session) return c.json({ error: 'not found' }, 404);
    return c.json({ ...session, turn_active: turnActive(paneId) });
  });

  return app;
}
