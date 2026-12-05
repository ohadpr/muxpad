import type Database from 'better-sqlite3';
import { currentPrincipal } from './actor.js';
import { principalUser } from './identity.js';

/**
 * THE AUDIT LOG (milestones 5–6): who did what, through which chat, when.
 *
 * Append-only by construction — the table has triggers that refuse UPDATE and
 * DELETE — and written for every outward or destructive act: Slack posts,
 * GitHub PRs, publishes, approvals, deletes, visibility changes. The actor
 * comes from the request/cron context (actor.ts), so callers only name the
 * verb and target.
 *
 * Never throws: an audit write that fails is logged, and the act it records
 * has already happened.
 */
export interface AuditInput {
  verb: string;
  target?: string | null;
  outcome?: 'ok' | 'failed' | 'refused';
  detail?: Record<string, unknown> | null;
}

export interface AuditRow {
  id: number;
  at: number;
  actor_kind: string;
  user_id: string | null;
  user_email: string | null;
  pane_id: string | null;
  tab_id: string | null;
  verb: string;
  target: string | null;
  outcome: string;
  detail: string | null;
}

export function recordAudit(db: Database.Database, input: AuditInput): void {
  try {
    const p = currentPrincipal();
    const user = principalUser(p);
    const paneId = p?.kind === 'pane' ? p.paneId : null;
    const tab = paneId
      ? ((
          db.prepare('SELECT tab_id FROM panes WHERE id = ?').get(paneId) as
            | { tab_id: string }
            | undefined
        )?.tab_id ?? null)
      : null;
    db.prepare(
      `INSERT INTO audit_log (at, actor_kind, user_id, user_email, pane_id, tab_id, verb, target, outcome, detail)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      Date.now(),
      p?.kind ?? 'unknown',
      user?.id ?? null,
      user?.email ?? null,
      paneId,
      tab,
      input.verb,
      input.target ?? null,
      input.outcome ?? 'ok',
      input.detail ? JSON.stringify(input.detail) : null,
    );
  } catch (e) {
    console.error('[audit] write failed', input.verb, e);
  }
}

export function listAudit(
  db: Database.Database,
  opts: {
    limit?: number | undefined;
    before?: number | undefined;
    userId?: string | undefined;
    verb?: string | undefined;
  } = {},
): AuditRow[] {
  const where: string[] = [];
  const args: unknown[] = [];
  if (opts.before) {
    where.push('id < ?');
    args.push(opts.before);
  }
  if (opts.userId) {
    where.push('user_id = ?');
    args.push(opts.userId);
  }
  if (opts.verb) {
    where.push('verb LIKE ?');
    args.push(`${opts.verb}%`);
  }
  const limit = Math.min(Math.max(opts.limit ?? 100, 1), 500);
  return db
    .prepare(
      `SELECT * FROM audit_log ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`,
    )
    .all(...args, limit) as AuditRow[];
}
