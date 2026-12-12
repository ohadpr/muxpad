import type Database from 'better-sqlite3';
import { Hono } from 'hono';
import { emitCronTabUpdate } from '../cron/CronScheduler.js';
import type { EventBus } from '../events.js';
import { type PtydCache, decorateTab, decorateWorkspace } from '../ptyd-cache.js';
import { TabStore } from '../store/TabStore.js';
import { WorkspaceStore } from '../store/WorkspaceStore.js';
import { UserStore, isDisabled } from './UserStore.js';
import { canActOnTab, canSeeTab } from './access.js';
import { resolveCronId, viewerTabFilter } from './access.js';
import { actorUserId } from './actor.js';
import { listAudit } from './audit.js';
import { usageSummary } from './costs.js';
import { cronTargetRefusal, cronTouchesPrivate, tabIsPrivate } from './cron-access.js';
import {
  isAdmin,
  isConfiguredAdmin,
  isSignedInAdmin,
  principalOf,
  principalUser,
  teamAuthConfig,
} from './identity.js';
import { recheckLiveSockets } from './live-access.js';
import { isVisibility } from './ownership.js';
import { setPersonDisabled } from './revoke.js';

/**
 * `GET /api/me`, `GET /api/users`, `PATCH /api/users/:id` — the people part
 * of team-muxpad. Mounted under `/api`.
 */
export function teamUserRoutes(deps: {
  db: Database.Database;
  events?: EventBus;
  cache?: PtydCache;
}): Hono {
  const app = new Hono();
  const users = new UserStore(deps.db);

  app.get('/me', (c) => {
    const p = principalOf(c);
    const cfg = teamAuthConfig();
    return c.json({
      mode: cfg.mode,
      kind: p?.kind ?? null,
      user: principalUser(p),
      admin: isAdmin(p),
      // oauth2-proxy's own endpoint; the web UI links to it in proxy mode.
      signOutUrl: cfg.mode === 'proxy' ? '/oauth2/sign_out' : null,
    });
  });

  app.get('/users', (c) => c.json({ users: users.list() }));

  /**
   * The audit log (M6), newest first. Admins and the install only: it names
   * every person's acts, including refused ones. `?user=<email|id>`,
   * `?verb=<prefix>` (e.g. `slack.`), `?before=<id>` to page, `?limit=`.
   */
  app.get('/audit', (c) => {
    const p = principalOf(c);
    if (!isAdmin(p))
      return c.json({ error: { code: 'forbidden', message: 'the audit log is for admins' } }, 403);
    const who = c.req.query('user');
    const userId = who ? (who.includes('@') ? (users.byEmail(who)?.id ?? '-') : who) : undefined;
    const before = Number(c.req.query('before') ?? 0) || undefined;
    const limit = Number(c.req.query('limit') ?? 100) || 100;
    const rows = listAudit(deps.db, {
      userId,
      verb: c.req.query('verb') || undefined,
      before,
      limit,
    });
    return c.json({
      entries: rows.map((r) => ({ ...r, detail: r.detail ? JSON.parse(r.detail) : null })),
    });
  });

  /**
   * What the caller may do with one chat — the web UI's read-only switch.
   * Answered by the server so the client never re-implements the rule.
   */
  app.get('/team/access/tab/:id', (c) => {
    const p = principalOf(c);
    const id = c.req.param('id');
    if (!canSeeTab(deps.db, p, id)) return c.json({ error: { code: 'not_found' } }, 404);
    const row = deps.db
      .prepare('SELECT owner_id, visibility FROM tabs WHERE id = ? OR slug = ?')
      .get(id, id) as { owner_id: string | null; visibility: string } | undefined;
    const owner = row?.owner_id ? users.get(row.owner_id) : null;
    return c.json({
      canAct: canActOnTab(deps.db, p, id),
      visibility: row?.visibility === 'private' ? 'private' : 'team',
      owner: owner ? { id: owner.id, email: owner.email, name: owner.name } : null,
      mine: !!owner && owner.id === principalUser(p)?.id,
    });
  });

  app.patch('/users/:id', async (c) => {
    // Decisions about PEOPLE — roles and spending caps — are made by a
    // signed-in admin, not by an agent acting for one or by the install key.
    if (!isSignedInAdmin(principalOf(c))) {
      return c.json(
        { error: { code: 'forbidden', message: 'a signed-in admin must make this change' } },
        403,
      );
    }
    const body = (await c.req.json().catch(() => null)) as {
      role?: unknown;
      daily_cap_usd?: unknown;
      disabled?: unknown;
    } | null;
    const id = c.req.param('id');
    if (!users.get(id))
      return c.json({ error: { code: 'not_found', message: 'no such user' } }, 404);
    const role = body?.role;
    const cap = body?.daily_cap_usd;
    const disabled = body?.disabled;
    if (role === undefined && cap === undefined && disabled === undefined)
      return c.json(
        {
          error: {
            code: 'invalid_request',
            message: 'send role, daily_cap_usd and/or disabled',
          },
        },
        400,
      );
    if (disabled !== undefined && typeof disabled !== 'boolean')
      return c.json(
        { error: { code: 'invalid_request', message: 'disabled must be true or false' } },
        400,
      );
    if (disabled === true && id === actorUserId())
      return c.json(
        { error: { code: 'conflict', message: 'an admin cannot disable themselves' } },
        409,
      );
    if (role !== undefined && role !== 'member' && role !== 'admin') {
      return c.json(
        { error: { code: 'invalid_request', message: 'role must be member|admin' } },
        400,
      );
    }
    if (cap !== undefined && cap !== null && !(typeof cap === 'number' && cap > 0 && cap < 1e6)) {
      return c.json(
        {
          error: {
            code: 'invalid_request',
            message: 'daily_cap_usd must be a positive number, or null for the team default',
          },
        },
        400,
      );
    }
    const target = users.get(id);
    if (role === 'member' && target && isConfiguredAdmin(target.email)) {
      return c.json(
        {
          error: {
            code: 'conflict',
            message: `${target.email} is an admin by configuration (MUXPAD_ADMINS) and would be re-promoted on their next request; remove them there first`,
          },
        },
        409,
      );
    }
    if (role === 'member' && id === actorUserId()) {
      return c.json(
        { error: { code: 'conflict', message: 'an admin cannot demote themselves' } },
        409,
      );
    }
    if (role === 'member' && target?.role === 'admin') {
      const otherAdmin = deps.db
        .prepare(
          "SELECT 1 FROM users WHERE role = 'admin' AND disabled_at IS NULL AND id != ? LIMIT 1",
        )
        .get(id);
      if (!otherAdmin) {
        return c.json(
          { error: { code: 'conflict', message: 'at least one active admin must remain' } },
          409,
        );
      }
    }
    if (role !== undefined) {
      users.setRole(id, role);
      // A demoted admin's open sockets lose what only an admin could see.
      recheckLiveSockets();
    }
    if (cap !== undefined) users.setDailyCap(id, cap as number | null);
    if (disabled !== undefined) setPersonDisabled(deps.db, id, disabled, actorUserId());
    return c.json(users.get(id));
  });

  /**
   * Model spend over the last 24h (M7), per person and per chat, with the caps
   * in force. Visible to the whole team: one shared account pays for it all.
   */
  app.get('/team/usage', (c) => {
    // Review R1 (A6): a member's chat rows are the chats they can see.
    const p = principalOf(c);
    const viewer = !p || p.kind === 'system' || isAdmin(p) ? undefined : viewerTabFilter(deps.db);
    return c.json(usageSummary(deps.db, Date.now(), viewer));
  });

  /**
   * Team-visible ⇄ private (M4). The guard (guard.ts) has already checked
   * that the caller owns the row or is an admin — the URL is `/tabs/:id/…`,
   * `/workspaces/:id/…`, `/crons/:ref/…`, so it follows the same rule as
   * every other write on those rows.
   */
  const readVisibility = async (c: { req: { json: () => Promise<unknown> } }) => {
    const body = (await c.req.json().catch(() => null)) as { visibility?: unknown } | null;
    return isVisibility(body?.visibility) ? body.visibility : null;
  };
  const bad = { error: { code: 'invalid_request', message: 'visibility must be team|private' } };
  const missing = { error: { code: 'not_found', message: 'not found' } };

  app.put('/tabs/:id/visibility', async (c) => {
    const v = await readVisibility(c);
    if (!v) return c.json(bad, 400);
    const tabs = new TabStore(deps.db);
    const tab = tabs.getById(c.req.param('id')) ?? tabs.getBySlug(c.req.param('id'));
    if (!tab) return c.json(missing, 404);
    // Claiming an unowned row by making it private: it must stay visible to SOMEONE.
    deps.db
      .prepare('UPDATE tabs SET visibility = ?, owner_id = COALESCE(owner_id, ?) WHERE id = ?')
      .run(v, actorUserId(), tab.id);
    // Sub-chats follow their parent INTO privacy, at every depth (review R1,
    // V8: only direct children used to). Sharing a parent shares only the
    // parent: a sub-chat its owner made private on purpose stays private.
    if (v === 'private')
      deps.db
        .prepare(
          `WITH RECURSIVE sub(id) AS (
             SELECT id FROM tabs WHERE spawned_by = ?
             UNION SELECT t.id FROM tabs t JOIN sub ON t.spawned_by = sub.id)
           UPDATE tabs SET visibility = 'private' WHERE id IN (SELECT id FROM sub)`,
        )
        .run(tab.id);
    // Review R3 (live #4): schedules that run in or report to a chat that is
    // now private (or its sub-chats) become private with it.
    if (v === 'private')
      deps.db
        .prepare(
          `WITH RECURSIVE sub(id) AS (
             SELECT ? UNION SELECT t.id FROM tabs t JOIN sub ON t.spawned_by = sub.id)
           UPDATE crons SET visibility = 'private'
            WHERE target_pane IN (SELECT p.id FROM panes p WHERE p.tab_id IN (SELECT id FROM sub))
               OR result_tab IN (SELECT id FROM sub)`,
        )
        .run(tab.id);
    const fresh = tabs.getById(tab.id);
    if (fresh && deps.events && deps.cache) {
      deps.events.emit({ type: 'tab.updated', tab: decorateTab(deps.cache, deps.db, fresh) });
    }
    return c.json({ id: tab.id, visibility: v });
  });

  app.put('/workspaces/:id/visibility', async (c) => {
    const v = await readVisibility(c);
    if (!v) return c.json(bad, 400);
    const ws = new WorkspaceStore(deps.db);
    const w = ws.getById(c.req.param('id')) ?? ws.getBySlug(c.req.param('id'));
    if (!w) return c.json(missing, 404);
    deps.db
      .prepare(
        'UPDATE workspaces SET visibility = ?, owner_id = COALESCE(owner_id, ?) WHERE id = ?',
      )
      .run(v, actorUserId(), w.id);
    if (v === 'private') {
      // Making a workspace private also hides crons scoped to it (directly,
      // or via tabs/panes inside it) so their prompts do not leak to the team.
      deps.db
        .prepare(
          `UPDATE crons SET visibility = 'private'
            WHERE workspace_id = ?
               OR result_tab IN (SELECT id FROM tabs WHERE workspace_id = ?)
               OR target_pane IN (
                 SELECT p.id FROM panes p JOIN tabs t ON t.id = p.tab_id WHERE t.workspace_id = ?
               )`,
        )
        .run(w.id, w.id, w.id);
      recheckLiveSockets();
    }
    const fresh = ws.getById(w.id);
    if (fresh && deps.events && deps.cache) {
      deps.events.emit({
        type: 'workspace.updated',
        workspace: decorateWorkspace(deps.cache, deps.db, fresh),
      });
    }
    return c.json({ id: w.id, visibility: v });
  });

  app.put('/crons/:ref/visibility', async (c) => {
    const v = await readVisibility(c);
    if (!v) return c.json(bad, 400);
    const ref = c.req.param('ref');
    // Exactly the row the guard authorized — never every same-named one (V10).
    const id = resolveCronId(deps.db, ref);
    if (!id) return c.json(missing, 404);
    // Review R3 (live #4): a schedule touching anything private stays private.
    if (v === 'team') {
      const row = deps.db
        .prepare('SELECT target_pane, result_tab, workspace_id FROM crons WHERE id = ?')
        .get(id) as
        | { target_pane: string | null; result_tab: string | null; workspace_id: string | null }
        | undefined;
      if (row && cronTouchesPrivate(deps.db, row))
        return c.json(
          {
            error: {
              code: 'conflict',
              message: 'this schedule runs in or reports to a private chat, so it stays private',
            },
          },
          409,
        );
    }
    // A private schedule's prompt lands in its chat: that chat must be
    // private too (review R2, F6). The fire path refuses it as well.
    if (v === 'private') {
      const row = deps.db
        .prepare('SELECT p.tab_id FROM crons c JOIN panes p ON p.id = c.target_pane WHERE c.id = ?')
        .get(id) as { tab_id: string } | undefined;
      if (row && !tabIsPrivate(deps.db, row.tab_id))
        return c.json(
          {
            error: {
              code: 'conflict',
              message: 'this schedule runs in a team-visible chat — make that chat private first',
            },
          },
          409,
        );
    }
    deps.db.prepare('UPDATE crons SET visibility = ? WHERE id = ?').run(v, id);
    recheckLiveSockets();
    if (deps.events && deps.cache)
      emitCronTabUpdate({ db: deps.db, cache: deps.cache, events: deps.events }, cronTarget(id));
    return c.json({ ref, id, visibility: v });
  });

  /**
   * ADOPTING A ROW (review R2, D2/D3). An unowned row — imported from a solo
   * install, or orphaned when its owner's account went — is an admin's until
   * one is assigned. Admin-only, and audited by the mutation hooks.
   */
  const readOwner = async (c: { req: { json: () => Promise<unknown> } }) => {
    const body = (await c.req.json().catch(() => null)) as { email?: unknown } | null;
    return typeof body?.email === 'string'
      ? new UserStore(deps.db).byEmail(body.email.trim().toLowerCase())
      : null;
  };
  const notAdmin = { error: { code: 'forbidden', message: 'only an admin can assign an owner' } };
  const noUser = {
    error: { code: 'not_found', message: 'no such person (they must sign in once)' },
  };
  const cronTarget = (id: string) =>
    (
      deps.db.prepare('SELECT target_pane FROM crons WHERE id = ?').get(id) as
        | { target_pane: string | null }
        | undefined
    )?.target_pane ?? null;

  for (const [table, lookup] of [
    ['tabs', 'SELECT id FROM tabs WHERE id = ? OR slug = ?'],
    ['workspaces', 'SELECT id FROM workspaces WHERE id = ? OR slug = ?'],
    ['apps', 'SELECT id FROM apps WHERE id = ? OR slug = ?'],
  ] as const) {
    app.put(`/${table}/:id/owner`, async (c) => {
      if (!isSignedInAdmin(principalOf(c))) return c.json(notAdmin, 403);
      const user = await readOwner(c);
      if (!user) return c.json(noUser, 404);
      if (isDisabled(user))
        return c.json({ error: { code: 'conflict', message: `${user.email} is disabled` } }, 409);
      const ref = c.req.param('id');
      const row = deps.db.prepare(lookup).get(ref, ref) as { id: string } | undefined;
      if (!row) return c.json(missing, 404);
      deps.db.prepare(`UPDATE ${table} SET owner_id = ? WHERE id = ?`).run(user.id, row.id);
      if (table === 'tabs' && deps.events && deps.cache) {
        const fresh = new TabStore(deps.db).getById(row.id);
        if (fresh)
          deps.events.emit({ type: 'tab.updated', tab: decorateTab(deps.cache, deps.db, fresh) });
      }
      recheckLiveSockets();
      return c.json({ id: row.id, owner: user.email });
    });
  }

  app.put('/crons/:ref/owner', async (c) => {
    if (!isSignedInAdmin(principalOf(c))) return c.json(notAdmin, 403);
    const user = await readOwner(c);
    if (!user) return c.json(noUser, 404);
    if (isDisabled(user))
      return c.json({ error: { code: 'conflict', message: `${user.email} is disabled` } }, 409);
    const id = resolveCronId(deps.db, c.req.param('ref'));
    if (!id) return c.json(missing, 404);
    const cron = deps.db
      .prepare('SELECT target_pane, workspace_id, result_tab FROM crons WHERE id = ?')
      .get(id) as {
      target_pane: string | null;
      workspace_id: string | null;
      result_tab: string | null;
    };
    // The new owner must be able to drive everything the schedule names.
    const why = cronTargetRefusal(deps.db, { kind: 'user', user }, cron);
    if (why) return c.json({ error: { code: 'conflict', message: why } }, 409);
    deps.db.prepare('UPDATE crons SET owner_id = ? WHERE id = ?').run(user.id, id);
    if (deps.events && deps.cache)
      emitCronTabUpdate({ db: deps.db, events: deps.events, cache: deps.cache }, cronTarget(id));
    recheckLiveSockets();
    return c.json({ id, owner: user.email });
  });

  return app;
}
