import type Database from 'better-sqlite3';
import { Hono } from 'hono';
import { ClaudeConnector } from '../claude-accounts/connect.js';
import {
  PersonalProfileShared,
  convertToPoolRoot,
  planPoolConversion,
} from '../claude-accounts/enroll.js';
import { type PromptKind, accountHealth, personClaudeState } from '../claude-accounts/health.js';
import { AccountPool, accountDataDir, readAccountConfigOrNull } from '../claude-accounts/pool.js';
import { UserStore } from './UserStore.js';
import { isAdmin, isSignedInAdmin, principalOf, teamAuthConfig } from './identity.js';

/**
 * TEAM ONBOARDING: the welcome, and each person contributing their own Claude
 * subscription to the account pool.
 *
 *   GET    /api/me/claude                   my state: welcomed? connected? asked?
 *   POST   /api/me/claude/welcome           I have seen (or skipped) the welcome
 *   POST   /api/me/claude/dismiss           hide the current prompt
 *   POST   /api/me/claude/connect           start a sign-in → { id, url }
 *   POST   /api/me/claude/connect/:id/code  hand back the code → { ok, … }
 *   DELETE /api/me/claude/connect           abandon the sign-in
 *   GET    /api/team/claude-pool            admins: who contributed, health, usage
 *
 * ONLY A SIGNED-IN PERSON CONNECTS. An agent (a pane key) acting for someone
 * is refused: the sign-in link and the pasted code belong in that person's
 * browser and nowhere near an agent's context or a transcript. And only YOUR
 * state is ever returned from /me — nobody is told about anybody else's
 * account; that is the admin view, and it is a view, not a notification.
 */
type UserCols = { onboarded_at?: number | null; claude_prompt_dismissed?: string | null };

export function teamClaudeRoutes(deps: {
  db: Database.Database;
  dir?: string;
  connector?: ClaudeConnector;
}): Hono {
  const app = new Hono();
  const users = new UserStore(deps.db);
  const dir = () => deps.dir ?? accountDataDir();
  const connector =
    deps.connector ?? new ClaudeConnector(deps.dir === undefined ? {} : { dir: deps.dir });

  /** The person asking, if a person is asking, on a team server. */
  const person = (c: Parameters<typeof principalOf>[0]) => {
    if (teamAuthConfig().mode === 'off') return null;
    const p = principalOf(c);
    return p?.kind === 'user' ? p.user : null;
  };
  const cols = (id: string): UserCols =>
    (deps.db
      .prepare('SELECT onboarded_at, claude_prompt_dismissed FROM users WHERE id = ?')
      .get(id) as UserCols | undefined) ?? {};

  const withPool = <T>(run: (pool: AccountPool | null) => T): T => {
    const pool = AccountPool.open(dir());
    try {
      return run(pool);
    } finally {
      pool?.close();
    }
  };

  /** Why nobody can connect right now, if they cannot: the install's pool
   *  still shares a personal profile (see enroll.ts PersonalProfileShared). */
  const blocked = (): string | null => {
    const config = readAccountConfigOrNull(dir());
    if (!config || config.shared === 'pool') return null;
    return 'Connecting is paused: this team’s account pool still shares one person’s Claude profile. An admin has to move it to a muxpad-owned profile first.';
  };

  const stateFor = (userId: string) =>
    withPool((pool) =>
      personClaudeState(readAccountConfigOrNull(dir())?.accounts ?? [], pool, userId),
    );

  app.get('/me/claude', (c) => {
    const me = person(c);
    if (!me) return c.json({ enabled: false });
    const state = stateFor(me.id);
    const row = cols(me.id);
    let dismissed = (row.claude_prompt_dismissed ?? null) as PromptKind | null;
    // A DISMISSAL ENDS WITH THE CONDITION IT DISMISSED. Hiding "your login
    // died" must not also hide the NEXT time it dies, after a reconnect — so
    // as soon as the state is no longer the one dismissed, forget it.
    if (dismissed && dismissed !== state.needs) {
      deps.db.prepare('UPDATE users SET claude_prompt_dismissed = NULL WHERE id = ?').run(me.id);
      dismissed = null;
    }
    return c.json({
      enabled: true,
      onboarded: !!row.onboarded_at,
      accounts: state.accounts,
      needs: state.needs,
      // ONLY a subscription this person connected that has since failed.
      // Somebody who never connected one is never prompted.
      prompt: state.needs && state.needs !== dismissed ? state.needs : null,
      // Why connecting is not possible right now, for the Settings section
      // and the welcome — information, never a prompt.
      blocked: blocked(),
      pending: connector.pending(me.id),
    });
  });

  app.post('/me/claude/welcome', (c) => {
    const me = person(c);
    if (!me) return c.json({ error: { code: 'forbidden', message: 'people only' } }, 403);
    deps.db
      .prepare('UPDATE users SET onboarded_at = COALESCE(onboarded_at, ?) WHERE id = ?')
      .run(Date.now(), me.id);
    return c.json({ ok: true });
  });

  app.post('/me/claude/dismiss', (c) => {
    const me = person(c);
    if (!me) return c.json({ error: { code: 'forbidden', message: 'people only' } }, 403);
    const { needs } = stateFor(me.id);
    deps.db.prepare('UPDATE users SET claude_prompt_dismissed = ? WHERE id = ?').run(needs, me.id);
    return c.json({ ok: true });
  });

  app.post('/me/claude/connect', async (c) => {
    const me = person(c);
    if (!me)
      return c.json(
        {
          error: {
            code: 'forbidden',
            message: 'only a signed-in person can connect their own Claude subscription',
          },
        },
        403,
      );
    try {
      // `accountId`: reconnect one of MY accounts. Absent: add another —
      // a person may contribute several.
      const body = (await c.req.json().catch(() => null)) as { accountId?: unknown } | null;
      const accountId = typeof body?.accountId === 'string' ? body.accountId : undefined;
      const s = await connector.start({ id: me.id, email: me.email, name: me.name }, accountId);
      return c.json({ id: s.id, url: s.url });
    } catch (error) {
      if (error instanceof PersonalProfileShared)
        return c.json(
          { error: { code: 'pool_not_ready', message: blocked() ?? error.message } },
          409,
        );
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[claude-onboarding] sign-in for ${me.email} could not start: ${message}`);
      return c.json({ error: { code: 'unavailable', message } }, 503);
    }
  });

  app.post('/me/claude/connect/:id/code', async (c) => {
    const me = person(c);
    if (!me) return c.json({ error: { code: 'forbidden', message: 'people only' } }, 403);
    const body = (await c.req.json().catch(() => null)) as { code?: unknown } | null;
    const code = typeof body?.code === 'string' ? body.code : '';
    const result = await connector.submit(c.req.param('id'), me.id, code);
    if (result.ok) {
      deps.db
        .prepare(
          'UPDATE users SET claude_prompt_dismissed = NULL, onboarded_at = COALESCE(onboarded_at, ?) WHERE id = ?',
        )
        .run(Date.now(), me.id);
      console.log(`[claude-onboarding] ${me.email} connected account "${result.account.id}"`);
      return c.json({ ok: true, account: { id: result.account.id, label: result.account.label } });
    }
    return c.json(result);
  });

  app.delete('/me/claude/connect', (c) => {
    const me = person(c);
    if (!me) return c.json({ error: { code: 'forbidden', message: 'people only' } }, 403);
    return c.json({ ok: connector.cancel(me.id) });
  });

  /**
   * THE ADMIN'S VIEW OF THE POOL. Who contributed, which accounts are well,
   * and how full each window is. Never a value: no token, no profile path —
   * nothing here could sign anybody in.
   */
  app.get('/team/claude-pool', (c) => {
    const p = principalOf(c);
    if (teamAuthConfig().mode === 'off' || !isAdmin(p))
      return c.json(
        { error: { code: 'forbidden', message: 'the account pool is for admins' } },
        403,
      );
    const config = readAccountConfigOrNull(dir());
    const people = users.list();
    const byId = new Map(people.map((u) => [u.id, u]));
    return c.json(
      withPool((pool) => ({
        configured: !!config,
        preferred: config?.preferred ?? null,
        accounts: (config?.accounts ?? []).map((a) => {
          const owner = a.owner ? byId.get(a.owner) : undefined;
          return {
            id: a.id,
            label: a.label,
            owner: owner
              ? { id: owner.id, name: owner.name, email: owner.email }
              : a.owner
                ? { id: a.owner, name: null, email: null }
                : null,
            priority: a.priority,
            enabled: a.enabled,
            preferred: a.id === config?.preferred,
            health: accountHealth(pool, a),
            usage: pool?.usage(a.id) ?? [],
          };
        }),
        // A pool that still shares a personal profile, and what moving it
        // would do. Shown to admins; never done without their confirmation.
        conversion: planPoolConversion(dir(), config),
        people: people
          .filter((u) => !u.disabled_at)
          .map((u) => ({
            id: u.id,
            name: u.name,
            email: u.email,
            accounts: (config?.accounts ?? []).filter((a) => a.owner === u.id).map((a) => a.id),
          })),
      })),
    );
  });

  /**
   * MOVE THE POOL OFF A PERSONAL PROFILE — explicitly, by a signed-in admin
   * who has been shown `conversion.consequences` and sends `confirm: true`.
   * The transcripts of muxpad's own Claude chats are copied across so they
   * can still resume; nothing else of the personal history is.
   */
  app.post('/team/claude-pool/convert', async (c) => {
    const p = principalOf(c);
    if (teamAuthConfig().mode === 'off' || !isSignedInAdmin(p))
      return c.json({ error: { code: 'forbidden', message: 'a signed-in admin only' } }, 403);
    const body = (await c.req.json().catch(() => null)) as { confirm?: unknown } | null;
    if (body?.confirm !== true)
      return c.json(
        { error: { code: 'confirm', message: 'send {"confirm": true} after reading the plan' } },
        400,
      );
    const sids = new Set<string>();
    for (const row of deps.db
      .prepare("SELECT current_sid, lineage FROM agent_sessions WHERE assistant = 'claude'")
      .all() as { current_sid: string | null; lineage: string }[]) {
      if (row.current_sid) sids.add(row.current_sid);
      try {
        for (const x of JSON.parse(row.lineage) as unknown[])
          if (typeof x === 'string') sids.add(x);
          else if (x && typeof x === 'object' && typeof (x as { sid?: unknown }).sid === 'string')
            sids.add((x as { sid: string }).sid);
      } catch {
        /* no lineage */
      }
    }
    try {
      const done = convertToPoolRoot(dir(), { sids });
      console.log(
        `[claude-onboarding] pool moved to a muxpad-owned profile: relinked ${done.relinked.join(',') || '-'}, switched off ${done.disabled.join(',') || '-'}, ${done.transcripts} transcripts copied`,
      );
      return c.json({ ok: true, ...done });
    } catch (error) {
      return c.json({ ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  });

  return app;
}
