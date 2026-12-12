import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { MiddlewareHandler } from 'hono';
import { recordAudit } from './audit.js';

/**
 * WHAT GOES IN THE AUDIT LOG FROM THE HTTP API (milestone 6).
 *
 * The connectors and approvals record their own lines (they know the outcome
 * Slack or GitHub gave). Everything else that changes who-runs-what is caught
 * here, generically, after the route has answered: a rule names the verb and
 * which path segment is the target, and a 2xx/3xx response is an act that
 * happened. Refusals by the guard (403/404) are recorded as `refused` so a
 * teammate poking at someone's private chat shows up too.
 *
 * The request body is never stored — only its sha256 and size, so the log
 * can prove WHICH prompt/command was sent without becoming a second copy of
 * every transcript.
 */
interface Rule {
  method: string;
  re: RegExp;
  verb: string;
}

const ID = '([^/]+)';
const RULES: Rule[] = [
  { method: 'POST', re: /^\/api\/workspaces\/?$/, verb: 'workspace.create' },
  { method: 'DELETE', re: new RegExp(`^/api/workspaces/${ID}$`), verb: 'workspace.delete' },
  { method: 'POST', re: /^\/api\/tabs\/?$/, verb: 'tab.create' },
  { method: 'DELETE', re: new RegExp(`^/api/tabs/${ID}$`), verb: 'tab.delete' },
  { method: 'POST', re: new RegExp(`^/api/tabs/${ID}/archive$`), verb: 'tab.archive' },
  { method: 'POST', re: new RegExp(`^/api/tabs/${ID}/merge$`), verb: 'tab.merge' },
  { method: 'POST', re: new RegExp(`^/api/tabs/${ID}/panes$`), verb: 'pane.spawn' },
  { method: 'PUT', re: new RegExp(`^/api/tabs/${ID}/visibility$`), verb: 'tab.visibility' },
  {
    method: 'PUT',
    re: new RegExp(`^/api/workspaces/${ID}/visibility$`),
    verb: 'workspace.visibility',
  },
  { method: 'DELETE', re: new RegExp(`^/api/panes/${ID}$`), verb: 'pane.delete' },
  { method: 'POST', re: new RegExp(`^/api/panes/${ID}/respawn$`), verb: 'pane.respawn' },
  { method: 'POST', re: new RegExp(`^/api/panes/${ID}/send$`), verb: 'pane.send' },
  { method: 'POST', re: new RegExp(`^/api/panes/${ID}/stop$`), verb: 'pane.stop' },
  // Review R1 (A10): what the CLI and the UI actually call.
  { method: 'POST', re: new RegExp(`^/api/agent-sessions/${ID}/send$`), verb: 'pane.send' },
  { method: 'POST', re: new RegExp(`^/api/agent-sessions/${ID}/stop$`), verb: 'pane.stop' },
  { method: 'POST', re: new RegExp(`^/api/panes/${ID}/input$`), verb: 'pane.input' },
  { method: 'POST', re: new RegExp(`^/api/panes/${ID}/move$`), verb: 'pane.move' },
  { method: 'POST', re: new RegExp(`^/api/tabs/${ID}/move$`), verb: 'tab.move' },
  { method: 'POST', re: /^\/api\/agent-launch\/?$/, verb: 'agent.launch' },
  { method: 'POST', re: /^\/api\/crons\/?$/, verb: 'cron.create' },
  { method: 'PATCH', re: new RegExp(`^/api/crons/${ID}$`), verb: 'cron.update' },
  { method: 'DELETE', re: new RegExp(`^/api/crons/${ID}$`), verb: 'cron.delete' },
  { method: 'POST', re: new RegExp(`^/api/crons/${ID}/run$`), verb: 'cron.run' },
  { method: 'PUT', re: new RegExp(`^/api/crons/${ID}/visibility$`), verb: 'cron.visibility' },
  { method: 'PUT', re: new RegExp(`^/api/tabs/${ID}/owner$`), verb: 'tab.owner' },
  { method: 'PUT', re: new RegExp(`^/api/workspaces/${ID}/owner$`), verb: 'workspace.owner' },
  { method: 'PUT', re: new RegExp(`^/api/apps/${ID}/owner$`), verb: 'app.owner' },
  { method: 'PUT', re: new RegExp(`^/api/crons/${ID}/owner$`), verb: 'cron.owner' },
  { method: 'POST', re: /^\/api\/apps\/?$/, verb: 'app.create' },
  { method: 'PATCH', re: new RegExp(`^/api/apps/${ID}$`), verb: 'app.update' },
  { method: 'DELETE', re: new RegExp(`^/api/apps/${ID}$`), verb: 'app.delete' },
  { method: 'POST', re: new RegExp(`^/api/apps/${ID}/start$`), verb: 'app.start' },
  { method: 'POST', re: new RegExp(`^/api/apps/${ID}/stop$`), verb: 'app.stop' },
  { method: 'POST', re: /^\/api\/publish\/?$/, verb: 'publish' },
  { method: 'DELETE', re: new RegExp(`^/api/publish/${ID}$`), verb: 'publish.delete' },
  { method: 'POST', re: new RegExp(`^/api/publish/${ID}/lifespan$`), verb: 'publish.lifespan' },
  { method: 'PUT', re: /^\/api\/publish\/base$/, verb: 'publish.base' },
  { method: 'DELETE', re: /^\/api\/publish\/base$/, verb: 'publish.base' },
  { method: 'POST', re: /^\/api\/publish\/tunnel$/, verb: 'publish.tunnel' },
  { method: 'DELETE', re: /^\/api\/publish\/tunnel$/, verb: 'publish.tunnel' },
  { method: 'POST', re: new RegExp(`^/api/agent-sessions/${ID}/fork$`), verb: 'session.fork' },
  { method: 'PATCH', re: new RegExp(`^/api/users/${ID}$`), verb: 'user.role' },
  // Onboarding. The code's body is hashed like every other body here and the
  // hash is all that is kept: the code itself is single-use and PKCE-bound.
  { method: 'POST', re: /^\/api\/me\/claude\/connect$/, verb: 'claude.connect.start' },
  { method: 'POST', re: new RegExp(`^/api/me/claude/connect/${ID}/code$`), verb: 'claude.connect' },
  { method: 'POST', re: /^\/api\/team\/claude-pool\/convert$/, verb: 'claude.pool.convert' },
];

export function auditRuleFor(
  method: string,
  path: string,
): { verb: string; target: string | null } | null {
  for (const r of RULES) {
    if (r.method !== method) continue;
    const m = r.re.exec(path);
    if (m) return { verb: r.verb, target: m[1] ? decodeURIComponent(m[1]) : null };
  }
  return null;
}

/** Mounted on `/api/*` right after the auth middleware, before the guard. */
export function auditMutations(deps: { db: Database.Database }): MiddlewareHandler {
  return async (c, next) => {
    const method = c.req.method;
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return next();
    const rule = auditRuleFor(method, new URL(c.req.url).pathname);
    if (!rule) return next();
    let digest: { sha256: string; bytes: number } | null = null;
    try {
      // The exact BYTES received (review R1, A13): a decoded string would
      // count UTF-16 units and hash a repaired copy of malformed input.
      const raw = Buffer.from(await c.req.raw.clone().arrayBuffer());
      if (raw.length)
        digest = { sha256: createHash('sha256').update(raw).digest('hex'), bytes: raw.length };
    } catch {
      /* a body we cannot read is still an act worth recording */
    }
    await next();
    const status = c.res.status;
    if (status === 401) return; // nobody to name
    let target = rule.target;
    // A 200 that carries a refusal (`{ ok: false }`, e.g. a cron run held by
    // a cost cap) is not an act that happened (review R1, A10).
    let refusedInBody = false;
    if (status < 300 && c.res.headers.get('content-type')?.includes('json')) {
      try {
        refusedInBody = ((await c.res.clone().json()) as { ok?: unknown }).ok === false;
      } catch {
        /* not an object */
      }
    }
    // A create names its new row from the response.
    if (!target && status < 300 && c.res.headers.get('content-type')?.includes('json')) {
      try {
        const body = (await c.res.clone().json()) as Record<string, unknown>;
        const id = body.id ?? body.slug ?? body.name;
        if (typeof id === 'string') target = id;
      } catch {
        /* no id to name */
      }
    }
    recordAudit(deps.db, {
      verb: rule.verb,
      target,
      outcome: refusedInBody
        ? 'refused'
        : status < 400
          ? 'ok'
          : status === 403 || status === 404
            ? 'refused'
            : 'failed',
      detail: { status, ...(digest ? { body: digest } : {}) },
    });
  };
}
