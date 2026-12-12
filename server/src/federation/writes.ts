import { BOOTSTRAP_TAB_NAME } from '@muxpad/shared';
import type Database from 'better-sqlite3';
import type { Hono } from 'hono';
import { type BootstrapTabDeps, bootstrapTab } from '../agent-tab.js';
import { canSeeWorkspace } from '../team/access.js';
import { runAs } from '../team/actor.js';
import type { Principal } from '../team/identity.js';
import type { FedEnv } from './listener.js';

/**
 * THE ONE WRITE: create a chat in a workspace, as the team app's own "+" does.
 *
 * Everything else a person does in a peer chat happens INSIDE the peer's own
 * UI, framed on the personal side (web PeerChatView): sending, uploading,
 * forking, answering — over the peer's own origin and sign-in, nowhere near
 * this listener. The "+" is the one act that starts on the personal side's
 * native rail, so it is the one write here. The method gate admits POST to
 * exactly this path (fedWriteAllowed) and refuses the rest: not a proxy.
 *
 * WHO: the whois-named caller, as resolved by the listener — the same
 * identity the reads use. No header, no second credential.
 */
export const FED_CREATE_PATH = /^\/federation\/v1\/workspaces\/[A-Za-z0-9_-]{1,64}\/chats$/;
/** The ONLY paths a non-GET may reach on the federation listener. */
export const fedWriteAllowed = (method: string, path: string) =>
  method === 'POST' && FED_CREATE_PATH.test(path);

export interface FedWriteDeps {
  /** What bootstrapTab needs — the same door the team app's "+" goes through. */
  bootstrap?: BootstrapTabDeps;
}

export function mountFederationWrites(db: Database.Database, deps: FedWriteDeps) {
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
      const ct = c.req.header('content-type') ?? '';
      if (!ct.toLowerCase().startsWith('application/json'))
        return c.json(
          {
            error: {
              code: 'unsupported_media_type',
              message: 'content-type must be application/json',
            },
          },
          415,
        );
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
  };
}
