// FORK A CHAT — copy its transcript on disk into a fresh session id and open
// a PEER chat that `--resume`s the copy.
//
// Mounted under /api/agent-sessions next to agentSessionsRoutes:
//   POST /:paneId/fork   { at?: string, name?: string }
//
// Why peer, never sub-chat (`spawned_by` omitted): a sub-chat is delegated
// work that reports back into its parent and retires itself when done. A fork
// is a conversation the user intends to sit in alongside the original, while
// the original keeps running untouched.
//
// Why server-side copy before spawn (not SDK `forkSession`): the new pane's
// startup_cmd is `muxpad agent … --resume <newSid>` from its very first boot,
// so there is no window in which a respawn would resume the SOURCE session and
// leave two live processes appending to one transcript.
import { statSync } from 'node:fs';
import { type AgentMode, coerceAgentMode } from '@muxpad/shared';
import type Database from 'better-sqlite3';
import { Hono } from 'hono';
import { z } from 'zod';
import { bootstrapTab } from '../agent-tab.js';
import {
  ForkError,
  type StoredSessionFork,
  discardUnclaimedFork,
  forkStoredSession,
} from '../chat/session-fork.js';
import { transcriptIsLocal } from '../chat/transcript-access.js';
import type { EventBus } from '../events.js';
import type { PaneOps } from '../node-link/PaneRouter.js';
import { type PtydCache, decoratePane } from '../ptyd-cache.js';
import { AgentSessionStore } from '../store/AgentSessionStore.js';
import { inheritVisibility } from '../team/ownership.js';
import { LOCAL_NODE_ID } from '../store/NodeStore.js';
import { PaneStore } from '../store/PaneStore.js';
import { TabStore } from '../store/TabStore.js';

export interface SessionForkDeps {
  db: Database.Database;
  ptyd: PaneOps;
  cache: PtydCache;
  events: EventBus;
}

const err = (code: string, message: string) => ({ error: { code, message } });

function isDir(p: string | null): p is string {
  if (!p) return false;
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

const BACKEND_LABELS: Record<string, string> = {
  claude: 'Claude',
  codex: 'Codex',
  cursor: 'Cursor',
  antigravity: 'Antigravity',
};

/**
 * Extract `--model <id>` from a pane's startup command so a fork runs on the
 * same pinned model as its source.
 *
 * Handles BOTH the single-quoted form `agentStartupCmd` writes (`--model
 * 'claude-opus-4-8[1m]'`) and unquoted/equals forms (`--model opus`,
 * `--model=opus`). Matching only unquoted tokens silently drops every model
 * pinned through `agentStartupCmd` because of the surrounding quotes.
 */
export function extractModelFlag(cmd: string | null): { model?: string } {
  if (!cmd) return {};
  const m = /--model(?:\s+|=)(?:'([A-Za-z0-9._[\]-]{1,64})'|([A-Za-z0-9._[\]-]{1,64}))/.exec(cmd);
  const model = m?.[1] ?? m?.[2];
  return model ? { model } : {};
}

export function sessionForkRoutes(deps: SessionForkDeps): Hono {
  const app = new Hono();
  const tabs = new TabStore(deps.db);
  const panes = new PaneStore(deps.db);
  const sessions = new AgentSessionStore(deps.db);

  app.post('/:paneId/fork', async (c) => {
    const paneId = c.req.param('paneId');
    const body = z
      .object({
        /** Cut at the end of the turn containing this message (ChatEvent id or
         *  transcript uuid). Claude only; omitted = the whole chat. */
        at: z
          .string()
          .regex(/^[A-Za-z0-9:._-]{1,200}$/)
          .optional(),
        name: z.string().max(200).optional(),
      })
      .parse(await c.req.json().catch(() => ({})));

    const pane = panes.getById(paneId);
    const sess = sessions.getByPane(paneId);
    if (!pane || !sess) return c.json(err('not_found', 'no agent chat with that pane id'), 404);

    // Through the transcript-access chokepoint: a remote pane's history lives
    // on its own machine's disk, never this one's.
    if (!transcriptIsLocal(deps.db, paneId))
      return c.json(err('remote', 'this chat runs on another machine; fork it there'), 409);

    // Check backend support BEFORE emptiness so Cursor/Antigravity always get
    // an honest refusal rather than a misleading "no conversation yet" — and
    // never silently produce an empty chat.
    const backend = sess.assistant;
    if (backend !== 'claude' && backend !== 'codex') {
      const label = (backend && BACKEND_LABELS[backend]) || backend || 'this';
      return c.json(
        err(
          'unsupported',
          `${label} chats cannot be forked — only Claude and Codex history can be copied on disk`,
        ),
        400,
      );
    }
    if (backend === 'codex' && body.at) {
      return c.json(
        err('unsupported', 'Codex chats can only be forked whole — use Fork in the composer bar'),
        400,
      );
    }

    const sid = sess.current_sid;
    if (!sid) return c.json(err('empty', 'this chat has no conversation yet'), 409);

    const tab = tabs.getById(pane.tab_id);
    const workspace_id = tabs.getWorkspaceId(pane.tab_id);
    if (!tab || !workspace_id) return c.json(err('not_found', 'no tab for that pane'), 404);

    let forked: StoredSessionFork;
    try {
      forked = forkStoredSession(backend, sid, { at: body.at ?? null });
    } catch (e) {
      if (e instanceof ForkError) {
        const status = e.code === 'not_found' ? 404 : e.code === 'unsupported' ? 400 : 409;
        return c.json(err(e.code, e.message), status);
      }
      throw e;
    }

    const cwd = isDir(forked.cwd) ? forked.cwd : (pane.cwd ?? undefined);
    const created = await bootstrapTab(deps, {
      workspace_id,
      name: body.name?.trim() || `${tab.name} · fork`,
      bootstrap: 'agent',
      backend,
      mode: (coerceAgentMode(pane.mode) as AgentMode | null) ?? undefined,
      ...extractModelFlag(pane.startup_cmd),
      ...(cwd ? { cwd } : {}),
      exactCwd: true,
      resume: forked.sid,
      // The transcript copy was written on THIS disk (locality checked above).
      node_id: LOCAL_NODE_ID,
    }).catch((error) => {
      discardUnclaimedFork(deps.db, forked);
      throw error;
    });
    // ── A FORK OF A PRIVATE CHAT IS PRIVATE ─────────────────────────────
    //
    // A fork is a PEER, not a sub-chat — it gets its own row in the rail, and
    // that is pinned by a test — so it does not go through the parent path
    // that makes a child of a private tab private (team/ownership.ts). It
    // took the default instead, `team`, and forking your own private chat on
    // a team server published the entire transcript to everybody. Found
    // independently by two reviewers; the move and merge paths already refuse
    // exactly this downgrade.
    //
    // Done after creation rather than by naming a parent, because naming a
    // parent would make it a sub-chat and that is a different product.
    // On a personal install it is a no-op: one person, nobody to hide from.
    const visibility = inheritVisibility(deps.db, tab.id, created.tab.id);

    return c.json(
      {
        ...created.tab,
        visibility,
        workspace_id,
        panes: created.pane ? [decoratePane(deps.cache, created.pane, deps.db)] : [],
        forked: { from: sid, sid: forked.sid, messages: forked.messages ?? null },
      },
      201,
    );
  });

  return app;
}
