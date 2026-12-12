import type Database from 'better-sqlite3';
import type { Hono } from 'hono';
import type { AgentBridge } from '../agent-bridge.js';
import { canActOnTab, canSeeTab } from '../team/access.js';
import { recordAuthor, stampSend } from '../team/authorship.js';
import type { Principal } from '../team/identity.js';
import type { FedEnv } from './listener.js';
import { memberLens } from './scope.js';

/**
 * THE ONE WRITE: a person sending a message into a chat, over federation.
 *
 * The owner's Mac shows his team chats with the ordinary composer; pressing
 * send lands here. Nothing else on this listener writes — the listener's
 * method gate admits POST to exactly FED_SEND_PATH and refuses the rest
 * (listener.ts), so this is not a proxy for the main API.
 *
 * WHO: the whois-named caller, as resolved by the listener. No header, no
 * second credential: the same identity the reads use.
 *
 * MAY THEY: decided HERE, by the same rule the browser composer meets
 * (`canActOnTab` with the caller's real account — an admin is an admin, as in
 * a browser session of theirs). The chat must also be one federation would
 * SHOW them (member lens), so a send can never reach a chat the list hides:
 * not visible → 404, visible but not theirs to act on → 403.
 *
 * WHAT: the HTTP send route's path exactly — stampSend (a non-owner is tagged
 * `[from <name>]`), agentBridge.send, recordAuthor on acceptance. 202 or 409
 * with the runner's reason, as `POST /api/agent-sessions/:paneId/send`.
 */
export const FED_SEND_PATH = /^\/federation\/v1\/chats\/[A-Za-z0-9_-]{1,64}\/messages$/;

const MAX_TEXT = 64 * 1024;

export function mountFederationSend(db: Database.Database, bridge: AgentBridge | undefined) {
  return (app: Hono<FedEnv>) => {
    app.post('/federation/v1/chats/:tabId/messages', async (c) => {
      const user = c.get('user');
      const tabId = c.req.param('tabId');
      const body = (await c.req.json().catch(() => null)) as { text?: unknown } | null;
      const text = typeof body?.text === 'string' ? body.text : '';
      if (!text.trim() || text.length > MAX_TEXT)
        return c.json({ error: { code: 'bad_request', message: 'text is required' } }, 400);
      const tab = db
        .prepare('SELECT id FROM tabs WHERE id = ? AND retired_at IS NULL')
        .get(tabId) as { id: string } | undefined;
      if (!tab || !canSeeTab(db, memberLens(user), tabId))
        return c.json({ error: { code: 'not_found', message: 'no such chat' } }, 404);
      const me: Principal = { kind: 'user', user };
      if (!canActOnTab(db, me, tabId))
        return c.json(
          { error: { code: 'forbidden', message: "you can't send to this chat" } },
          403,
        );
      const pane = db
        .prepare(
          `SELECT p.id FROM panes p JOIN agent_sessions s ON s.pane_id = p.id
            WHERE p.tab_id = ? ORDER BY p.created_at LIMIT 1`,
        )
        .get(tabId) as { id: string } | undefined;
      if (!pane) return c.json({ ok: false, reason: 'this chat has no agent to send to' }, 409);
      const delivered = stampSend(db, me, pane.id, text);
      const res = bridge?.send(pane.id, delivered) ?? {
        ok: false as const,
        reason: 'agent relay unavailable',
      };
      if (res.ok) recordAuthor(db, me, pane.id, delivered);
      return c.json(res, res.ok ? 202 : 409);
    });
  };
}
