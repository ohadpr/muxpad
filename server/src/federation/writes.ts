import { BOOTSTRAP_TAB_NAME } from '@muxpad/shared';
import type Database from 'better-sqlite3';
import type { Hono } from 'hono';
import type { AgentBridge } from '../agent-bridge.js';
import { type BootstrapTabDeps, bootstrapTab } from '../agent-tab.js';
import { canActOnTab, canSeeTab, canSeeWorkspace } from '../team/access.js';
import { runAs } from '../team/actor.js';
import { recordAuthor, stampSend } from '../team/authorship.js';
import type { Principal } from '../team/identity.js';
import type { FedEnv } from './listener.js';

/**
 * THE TWO WRITES: send a message into a chat, and create a chat in a
 * workspace — what a person does from the team app's own rail and composer.
 * Nothing else on this listener writes: the method gate admits POST to
 * exactly these two paths (fedWriteAllowed) and refuses the rest, so this is
 * not a proxy for the main API.
 *
 * WHO: the whois-named caller, as resolved by the listener. No header, no
 * second credential: the same identity the reads use.
 *
 * MAY THEY: decided HERE, by the same rules a browser session of theirs
 * meets (`canSeeTab` then `canActOnTab`, real account): not visible → 404,
 * visible but not theirs to act on → 403.
 *
 * WHAT: the HTTP send route's path exactly — stampSend (a non-owner is tagged
 * `[from <name>]`), agentBridge.send, recordAuthor on acceptance. 202 or 409
 * with the runner's reason, as `POST /api/agent-sessions/:paneId/send`.
 */
export const FED_SEND_PATH = /^\/federation\/v1\/chats\/[A-Za-z0-9_-]{1,64}\/messages$/;
/** The second write: a new chat in one of the peer's workspaces. */
export const FED_CREATE_PATH = /^\/federation\/v1\/workspaces\/[A-Za-z0-9_-]{1,64}\/chats$/;
/** The ONLY paths a non-GET may reach on the federation listener. */
export const fedWriteAllowed = (method: string, path: string) =>
  method === 'POST' && (FED_SEND_PATH.test(path) || FED_CREATE_PATH.test(path));

const MAX_TEXT = 64 * 1024;

export interface FedWriteDeps {
  bridge: AgentBridge | undefined;
  /** What bootstrapTab needs — the same door the team app's "+" goes through. */
  bootstrap?: BootstrapTabDeps;
}

export function mountFederationWrites(db: Database.Database, deps: FedWriteDeps) {
  const bridge = deps.bridge;
  return (app: Hono<FedEnv>) => {
    /**
     * CREATE A CHAT in a workspace, as the team app's own "+" on that
     * workspace's heading does: `POST /api/tabs` with HOUSE_CHAT_CREATE
     * (agent bootstrap, claude, Chat mode), BOOTSTRAP_TAB_NAME, owned by the
     * caller. The gate is the one guard.ts applies to that request — the
     * workspace must be one the caller can see — so this cannot create where
     * the team app would not let them. bootstrapTab is the shared door (the
     * route, the CLI and the cron scheduler all use it): it commits the rows,
     * emits the events the team app's own rail listens to, and spawns the
     * runner on whichever machine that workspace sends new chats to.
     */
    app.post('/federation/v1/workspaces/:wsId/chats', async (c) => {
      const user = c.get('user');
      const wsId = c.req.param('wsId');
      const me: Principal = { kind: 'user', user };
      const ws = db.prepare('SELECT id FROM workspaces WHERE id = ? AND hidden = 0').get(wsId) as
        | { id: string }
        | undefined;
      if (!ws || !canSeeWorkspace(db, me, wsId))
        return c.json({ error: { code: 'not_found', message: 'no such workspace' } }, 404);
      if (!deps.bootstrap)
        return c.json({ error: { code: 'unavailable', message: 'cannot create chats here' } }, 503);
      const created = await runAs(me, () =>
        bootstrapTab(deps.bootstrap as BootstrapTabDeps, {
          workspace_id: wsId,
          name: BOOTSTRAP_TAB_NAME,
          bootstrap: 'agent',
          backend: 'claude',
          mode: 'chat',
        }),
      );
      return c.json({ ...created.tab, workspace_id: wsId }, 201);
    });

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
      const me: Principal = { kind: 'user', user };
      if (!tab || !canSeeTab(db, me, tabId))
        return c.json({ error: { code: 'not_found', message: 'no such chat' } }, 404);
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
