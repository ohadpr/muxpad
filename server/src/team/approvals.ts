import type Database from 'better-sqlite3';
import { Hono } from 'hono';
import { monotonicFactory } from 'ulid';
import { canActOnTab, canSeeTab } from './access.js';
import { recordAudit } from './audit.js';
import { isAdmin, principalOf, principalUser, teamAuthConfig } from './identity.js';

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

function expireOld(db: Database.Database): void {
  db.prepare(
    "UPDATE approvals SET state = 'expired', decided_at = ? WHERE state = 'pending' AND created_at < ?",
  ).run(Date.now(), Date.now() - TTL_MS);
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
    // You see the requests on chats you can see.
    return c.json({ approvals: rows.filter((r) => !r.tab_id || canSeeTab(db, p, r.tab_id)) });
  });

  app.get('/:id', (c) => {
    expireOld(db);
    const r = get(c.req.param('id'));
    if (!r || (r.tab_id && !canSeeTab(db, principalOf(c), r.tab_id))) {
      return c.json({ error: { code: 'not_found', message: 'no such approval' } }, 404);
    }
    return c.json(r);
  });

  app.post('/:id/decide', async (c) => {
    const p = principalOf(c);
    const r = get(c.req.param('id'));
    if (!r) return c.json({ error: { code: 'not_found', message: 'no such approval' } }, 404);
    // With team sign-in off there are no people, only the install: the one
    // person at the browser decides. With it on, only a signed-in person.
    const soloInstall = p?.kind === 'system' && teamAuthConfig().mode === 'off';
    if (p?.kind !== 'user' && !soloInstall) {
      return c.json(
        { error: { code: 'forbidden', message: 'only a signed-in person can decide' } },
        403,
      );
    }
    const ownerDecides =
      p?.kind === 'user' &&
      (r.owner_id ? r.owner_id === p.user.id : r.tab_id ? canActOnTab(db, p, r.tab_id) : false);
    const mayDecide = soloInstall || (p?.kind === 'user' && isAdmin(p)) || ownerDecides;
    if (!mayDecide) {
      return c.json(
        { error: { code: 'forbidden', message: "only the chat's owner or an admin can decide" } },
        403,
      );
    }
    if (r.state !== 'pending') {
      return c.json({ error: { code: 'conflict', message: `already ${r.state}` } }, 409);
    }
    const b = (await c.req.json().catch(() => null)) as { approve?: boolean; note?: string } | null;
    const state = b?.approve === true ? 'approved' : 'denied';
    db.prepare(
      'UPDATE approvals SET state = ?, decided_at = ?, decided_by = ?, note = ? WHERE id = ?',
    ).run(state, Date.now(), principalUser(p)?.id ?? null, b?.note?.slice(0, 1000) ?? null, r.id);
    recordAudit(db, { verb: `approval.${state}`, target: r.id, detail: { summary: r.summary } });
    return c.json(get(r.id));
  });

  return app;
}
