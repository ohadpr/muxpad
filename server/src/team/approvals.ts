import type Database from 'better-sqlite3';
import { Hono } from 'hono';
import { monotonicFactory } from 'ulid';
import { canSeeTab } from './access.js';
import { recordAudit } from './audit.js';
import { type Principal, isAdmin, principalOf, principalUser, teamAuthConfig } from './identity.js';
import { freshPrincipal } from './live-access.js';

const ulid = monotonicFactory();

/**
 * OWNER APPROVAL FOR RISKY ACTIONS (milestone 5).
 *
 * DECISIONS: "None for safe actions (Slack posts, opening PRs) … Risky actions
 * (deploys, prod writes) need the owner's approval." Safe actions go straight
 * through their connectors. For a risky one the agent runs
 *
 *     muxpad approval request "deploy api@abc123 to prod"
 *
 * which files a request here against the chat's OWNER, shows Approve / Deny
 * in that chat for the owner (or an admin), and blocks until someone decides.
 *
 * Only a signed-in PERSON can decide. An agent cannot approve its own request
 * — not through its pane key, and not through the install secret either.
 * (Within the shared-account trust model an agent that ignores its
 * instructions can still run anything; this is the sanctioned path, recorded
 * in the audit log, not a sandbox.)
 */

export interface ApprovalRow {
  id: string;
  pane_id: string | null;
  tab_id: string | null;
  owner_id: string | null;
  requested_by: string | null;
  summary: string;
  detail: string | null;
  state: 'pending' | 'approved' | 'denied' | 'expired';
  created_at: number;
  decided_at: number | null;
  decided_by: string | null;
  note: string | null;
}

const TTL_MS = 24 * 60 * 60_000;

/** Inclusive deadline: at exactly 24h a request is expired, for reads AND
 *  for the decision write (review R1, C7). */
function expireOld(db: Database.Database, now = Date.now()): void {
  db.prepare(
    "UPDATE approvals SET state = 'expired', decided_at = ? WHERE state = 'pending' AND created_at <= ?",
  ).run(now, now - TTL_MS);
}

/**
 * Who may see a request (review R1, C6/C8). Its chat's visibility while the
 * chat exists; once it is gone (or there never was one), only the person it
 * was filed against or by — never "everyone", which is what a missing tab
 * used to mean. Admins, the install and solo mode see all.
 */
function approvalVisible(db: Database.Database, p: Principal | null, r: ApprovalRow): boolean {
  if (teamAuthConfig().mode === 'off' || p?.kind === 'system' || isAdmin(p)) return true;
  if (!p) return false;
  const me = principalUser(p)?.id ?? null;
  const tabExists = r.tab_id && !!db.prepare('SELECT 1 FROM tabs WHERE id = ?').get(r.tab_id);
  if (tabExists) return canSeeTab(db, p, r.tab_id as string);
  return !!me && (r.owner_id === me || r.requested_by === me);
}

export function approvalsRoutes(deps: { db: Database.Database }): Hono {
  const app = new Hono();
  const db = deps.db;
  const get = (id: string) =>
    (db.prepare('SELECT * FROM approvals WHERE id = ?').get(id) as ApprovalRow | undefined) ?? null;

  app.post('/', async (c) => {
    const p = principalOf(c);
    const b = (await c.req.json().catch(() => null)) as {
      summary?: string;
      detail?: string;
    } | null;
    const summary = b?.summary?.trim();
    if (!summary)
      return c.json({ error: { code: 'invalid_request', message: 'summary is required' } }, 400);
    const paneId = p?.kind === 'pane' ? p.paneId : null;
    const tab = paneId
      ? ((db
          .prepare(
            'SELECT t.id, t.owner_id FROM panes p JOIN tabs t ON t.id = p.tab_id WHERE p.id = ?',
          )
          .get(paneId) as { id: string; owner_id: string | null } | undefined) ?? null)
      : null;
    // Review R1 (C8): in team mode a request is filed BY AN AGENT in a chat
    // that has an owner — the person who will be asked. A request from a
    // person, the install, or an unowned legacy chat has nobody to ask.
    if (teamAuthConfig().mode === 'proxy' && !tab?.owner_id) {
      recordAudit(db, { verb: 'approval.request', target: paneId, outcome: 'refused' });
      return c.json(
        {
          error: {
            code: 'forbidden',
            message: 'approvals are requested by an agent, from a chat that has an owner',
          },
        },
        403,
      );
    }
    const row: ApprovalRow = {
      id: ulid(),
      pane_id: paneId,
      tab_id: tab?.id ?? null,
      owner_id: tab?.owner_id ?? null,
      requested_by: principalUser(p)?.id ?? null,
      summary: summary.slice(0, 500),
      detail: b?.detail?.slice(0, 4000) ?? null,
      state: 'pending',
      created_at: Date.now(),
      decided_at: null,
      decided_by: null,
      note: null,
    };
    db.prepare(
      `INSERT INTO approvals (id, pane_id, tab_id, owner_id, requested_by, summary, detail, state, created_at)
       VALUES (@id, @pane_id, @tab_id, @owner_id, @requested_by, @summary, @detail, @state, @created_at)`,
    ).run(row);
    recordAudit(db, { verb: 'approval.request', target: row.id, detail: { summary: row.summary } });
    return c.json(row, 201);
  });

  app.get('/', (c) => {
    expireOld(db);
    const p = principalOf(c);
    const state = c.req.query('state');
    const tab = c.req.query('tab');
    const where: string[] = [];
    const args: unknown[] = [];
    if (state) {
      where.push('state = ?');
      args.push(state);
    }
    if (tab) {
      where.push('(tab_id = ? OR tab_id IN (SELECT id FROM tabs WHERE slug = ?))');
      args.push(tab, tab);
    }
    const rows = db
      .prepare(
        `SELECT * FROM approvals ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC LIMIT 200`,
      )
      .all(...args) as ApprovalRow[];
    // You see the requests on chats you can see (and your own, once the chat
    // is gone).
    return c.json({ approvals: rows.filter((r) => approvalVisible(db, p, r)) });
  });

  app.get('/:id', (c) => {
    expireOld(db);
    const r = get(c.req.param('id'));
    if (!r || !approvalVisible(db, principalOf(c), r)) {
      return c.json({ error: { code: 'not_found', message: 'no such approval' } }, 404);
    }
    return c.json(r);
  });

  app.post('/:id/decide', async (c) => {
    // Review R1 (C5): the body is read and validated BEFORE anything is
    // decided, so no await sits between the check and the write.
    const b = (await c.req.json().catch(() => null)) as {
      approve?: unknown;
      note?: unknown;
    } | null;
    // Review R2 (D5): and WHO decides is read after that await too — the role
    // as it is now, not as it was when the request began. Everything from
    // here to the conditional write is synchronous.
    const p = freshPrincipal(db, principalOf(c));
    if (typeof b?.approve !== 'boolean')
      return c.json(
        { error: { code: 'invalid_request', message: 'approve must be true or false' } },
        400,
      );
    const note = typeof b.note === 'string' ? b.note.slice(0, 1000) : null;
    const id = c.req.param('id');
    const r = get(id);
    if (!r || !approvalVisible(db, p, r))
      return c.json({ error: { code: 'not_found', message: 'no such approval' } }, 404);
    const refuse = (message: string) => {
      recordAudit(db, { verb: 'approval.decide', target: r.id, outcome: 'refused' });
      return c.json({ error: { code: 'forbidden', message } }, 403);
    };
    // With team sign-in off there are no people, only the install: the one
    // person at the browser decides. With it on, only a signed-in person.
    const soloInstall = p?.kind === 'system' && teamAuthConfig().mode === 'off';
    if (p?.kind !== 'user' && !soloInstall) return refuse('only a signed-in person can decide');
    // The OWNER it was filed against, or an admin. A legacy request with no
    // owner is an admin's to settle — not "anyone who may act on an unowned
    // chat", which is everyone (review R1, C8).
    const ownerDecides = p?.kind === 'user' && !!r.owner_id && r.owner_id === p.user.id;
    if (!(soloInstall || (p?.kind === 'user' && isAdmin(p)) || ownerDecides))
      return refuse("only the chat's owner or an admin can decide");
    const state = b.approve ? 'approved' : 'denied';
    const now = Date.now();
    // ONE conditional write decides the winner: still pending AND not past
    // its deadline. The audit row commits with it.
    const won = db.transaction(() => {
      const changed = db
        .prepare(
          `UPDATE approvals SET state = ?, decided_at = ?, decided_by = ?, note = ?
            WHERE id = ? AND state = 'pending' AND created_at > ?`,
        )
        .run(state, now, principalUser(p)?.id ?? null, note, r.id, now - TTL_MS).changes;
      if (changed === 1)
        recordAudit(db, {
          verb: `approval.${state}`,
          target: r.id,
          detail: { summary: r.summary },
        });
      return changed === 1;
    })();
    if (!won) {
      expireOld(db, now);
      const cur = get(r.id);
      return c.json(
        { error: { code: 'conflict', message: `already ${cur?.state ?? 'gone'}` } },
        409,
      );
    }
    return c.json(get(r.id));
  });

  return app;
}
