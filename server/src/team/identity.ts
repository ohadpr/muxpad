import { timingSafeEqual } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { MiddlewareHandler } from 'hono';
import { apiCredential, isExempt } from '../api-auth.js';
import { verifyPaneKey } from '../pane-key.js';
import { type UserRow, UserStore } from './UserStore.js';
import { runAs } from './actor.js';

/**
 * WHO IS CALLING — team edition (milestone 3).
 *
 * Upstream muxpad has no users: "reachability is authorization". The team
 * fork puts an authenticating reverse proxy in front (oauth2-proxy doing
 * Google sign-in, reachable only over Tailscale — docs/team/SETUP.md) and
 * binds this server to 127.0.0.1, so every BROWSER request arrives with the
 * signed-in person's email in a header the proxy set.
 *
 * Three kinds of caller, in precedence order:
 *
 *   user    a person, from the proxy's email header (browser traffic).
 *   pane    a muxpad CLI / agent runner inside a pane, proving which pane
 *           with the per-pane key (`x-muxpad-pane` + `x-muxpad-pane-key`).
 *           Acts for the pane's OWNER (resolved in M4 via `paneUser`).
 *   system  the install secret (`x-muxpad-key` / Bearer): the server's own
 *           helpers, tunnels, browser hosts, the shared account's shell.
 *
 * TRUST MODEL, stated plainly: everyone shares one Linux account (DECISIONS:
 * "trusted team on one shared Linux account"). Anything running as that
 * account can read the install secret and forge any header on loopback.
 * This layer separates PEOPLE using the web UI and attributes agent actions;
 * it is not a wall between team members' processes. Setting
 * MUXPAD_AUTH_PROXY_SECRET (injected by the proxy) at least stops a stray
 * loopback client from claiming an email.
 */

export type TeamAuthMode = 'off' | 'proxy';

export type Principal =
  | { kind: 'user'; user: UserRow }
  | { kind: 'pane'; paneId: string; user: UserRow | null }
  | { kind: 'system' };

export interface TeamAuthConfig {
  mode: TeamAuthMode;
  emailHeaders: string[];
  nameHeaders: string[];
  allowedDomains: string[];
  allowedEmails: string[];
  admins: string[];
  proxySecret: string | null;
  /** auth=off only: act as this person instead of as `system`. */
  devUser: string | null;
}

const list = (raw: string | undefined): string[] =>
  (raw ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

export function teamAuthConfig(env: NodeJS.ProcessEnv = process.env): TeamAuthConfig {
  const mode: TeamAuthMode =
    (env.MUXPAD_AUTH_MODE ?? '').trim().toLowerCase() === 'proxy' ? 'proxy' : 'off';
  const emailHeaders = list(env.MUXPAD_AUTH_EMAIL_HEADER);
  return {
    mode,
    emailHeaders: emailHeaders.length
      ? emailHeaders
      : ['x-forwarded-email', 'x-auth-request-email'],
    nameHeaders: list(env.MUXPAD_AUTH_NAME_HEADER).length
      ? list(env.MUXPAD_AUTH_NAME_HEADER)
      : ['x-forwarded-preferred-username', 'x-forwarded-user', 'x-auth-request-user'],
    allowedDomains: list(env.MUXPAD_AUTH_ALLOWED_DOMAIN).map((d) => d.replace(/^@/, '')),
    allowedEmails: list(env.MUXPAD_AUTH_ALLOWED_EMAILS),
    admins: list(env.MUXPAD_ADMINS),
    proxySecret: env.MUXPAD_AUTH_PROXY_SECRET?.trim() || null,
    devUser: env.MUXPAD_DEV_USER?.trim().toLowerCase() || null,
  };
}

/** Is this email allowed in at all? Fails CLOSED when nothing is configured. */
export function emailAllowed(email: string, cfg: TeamAuthConfig): boolean {
  const e = email.toLowerCase();
  if (!/^[^@\s]+@[^@\s]+$/.test(e)) return false;
  if (cfg.allowedEmails.includes(e)) return true;
  const domain = e.slice(e.lastIndexOf('@') + 1);
  return cfg.allowedDomains.includes(domain);
}

function eq(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

type HeaderGet = (name: string) => string | null | undefined;

/** Only an explicit header counts for `system` — never the legacy browser
 *  cookie, which would let every browser act as the install. */
function systemCredential(get: HeaderGet): boolean {
  const secret = apiCredential();
  if (!secret) return false;
  const direct = get('x-muxpad-key')?.trim();
  if (direct && eq(direct, secret)) return true;
  const auth = get('authorization')?.trim();
  const m = auth ? /^Bearer\s+(.+)$/i.exec(auth) : null;
  return !!m?.[1] && eq(m[1].trim(), secret);
}

export interface ResolveDeps {
  db: Database.Database;
  config?: TeamAuthConfig;
  /** The pane's owner. Injected so M4 can answer it from the tab rows. */
  paneUser?: (paneId: string) => UserRow | null;
}

let paneUserResolver: ((db: Database.Database, paneId: string) => UserRow | null) | null = null;
/** Installed by the ownership module (M4); absent means "owner unknown". */
export function setPaneUserResolver(
  fn: ((db: Database.Database, paneId: string) => UserRow | null) | null,
): void {
  paneUserResolver = fn;
}

/**
 * Work out who this is. Returns null when nobody is (only possible in
 * `proxy` mode — `off` always answers, so upstream single-user behaviour is
 * the default and every test that never heard of users keeps passing).
 */
export function resolvePrincipal(get: HeaderGet, deps: ResolveDeps): Principal | null {
  const cfg = deps.config ?? teamAuthConfig();
  const users = new UserStore(deps.db);
  const paneOwner = (id: string) =>
    deps.paneUser ? deps.paneUser(id) : (paneUserResolver?.(deps.db, id) ?? null);

  if (cfg.mode === 'proxy') {
    const proxyOk =
      !cfg.proxySecret || eq(get('x-muxpad-proxy-secret')?.trim() ?? '', cfg.proxySecret);
    if (proxyOk) {
      const email = cfg.emailHeaders.map((h) => get(h)?.trim()).find(Boolean);
      if (email) {
        if (!emailAllowed(email, cfg)) return null;
        const name = cfg.nameHeaders.map((h) => get(h)?.trim()).find(Boolean) ?? null;
        const user = users.upsertSeen(email, {
          name: name && name.toLowerCase() !== email.toLowerCase() ? name : null,
          admin: cfg.admins.includes(email.toLowerCase()),
        });
        return { kind: 'user', user };
      }
    }
  }

  const paneId = get('x-muxpad-pane')?.trim();
  const paneKey = get('x-muxpad-pane-key')?.trim();
  if (paneId && paneKey && verifyPaneKey(paneId, paneKey)) {
    return { kind: 'pane', paneId, user: paneOwner(paneId) };
  }

  if (systemCredential(get)) return { kind: 'system' };

  if (cfg.mode === 'off') {
    if (cfg.devUser && emailAllowed(cfg.devUser, { ...cfg, allowedEmails: [cfg.devUser] })) {
      const user = users.upsertSeen(cfg.devUser, { admin: cfg.admins.includes(cfg.devUser) });
      return { kind: 'user', user };
    }
    return { kind: 'system' };
  }
  return null;
}

/** The person a principal acts for, if any. */
export function principalUser(p: Principal | null): UserRow | null {
  if (!p) return null;
  if (p.kind === 'user') return p.user;
  if (p.kind === 'pane') return p.user;
  return null;
}

/** Admins, and the install itself, may act on anything. */
export function isAdmin(p: Principal | null): boolean {
  if (!p) return false;
  if (p.kind === 'system') return true;
  return principalUser(p)?.role === 'admin';
}

const byRequest = new WeakMap<Request, Principal | null>();

/** The principal the middleware resolved for this request. */
export function principalOf(c: { req: { raw: Request } }): Principal | null {
  return byRequest.get(c.req.raw) ?? null;
}

/** Test seam / non-HTTP callers. */
export function setPrincipal(req: Request, p: Principal | null): void {
  byRequest.set(req, p);
}

/**
 * The middleware. Resolves on EVERY request (exempt ones too, so the app
 * shell can know who loaded it) and refuses non-exempt requests with no
 * principal. In `off` mode nothing is ever refused.
 */
export function teamAuth(deps: { db: Database.Database }): MiddlewareHandler {
  return async (c, next) => {
    const get: HeaderGet = (n) => c.req.raw.headers.get(n);
    const p = resolvePrincipal(get, { db: deps.db });
    byRequest.set(c.req.raw, p);
    // Everything downstream (store creates, deep helpers) can ask who this is.
    if (p) return runAs(p, () => next());
    const path = new URL(c.req.url).pathname;
    if (isExempt(path)) return next();
    return c.json(
      {
        error: {
          code: 'unauthenticated',
          message:
            'sign in through the team proxy (Google, over Tailscale), or call from inside a muxpad pane',
        },
      },
      401,
    );
  };
}

/** Same resolution for a raw Node upgrade request (ws.ts). */
export function principalForNodeHeaders(
  headers: Record<string, string | string[] | undefined>,
  db: Database.Database,
): Principal | null {
  return resolvePrincipal(
    (n) => {
      const v = headers[n];
      return (Array.isArray(v) ? v[0] : v) ?? null;
    },
    { db },
  );
}
