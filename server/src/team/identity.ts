import { timingSafeEqual } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { MiddlewareHandler } from 'hono';
import { apiCredential, isExempt } from '../api-auth.js';
import { verifyPaneKey } from '../pane-key.js';
import { type UserRow, UserStore, isDisabled } from './UserStore.js';
import { runAs } from './actor.js';
import { serviceSecret } from './service-secrets.js';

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
 * it is not a wall between team members' processes.
 *
 * Review R1 hardening:
 *   · proxy mode REQUIRES MUXPAD_AUTH_PROXY_SECRET, injected by the proxy on
 *     every request. Without it the server refuses to start, and at request
 *     time an email header with no (or a wrong) proof names nobody. A local
 *     client can no longer claim a person just by sending a header; it would
 *     have to read the secret off disk, which is the accepted same-UID limit.
 *   · an unknown MUXPAD_AUTH_MODE fails CLOSED (refuse to start; refuse every
 *     request), instead of silently meaning "off".
 *   · a request that names a pane must prove it: a missing or wrong pane key
 *     is refused in proxy mode, never upgraded to the install.
 */

export type TeamAuthMode = 'off' | 'proxy';

export type Principal =
  | { kind: 'user'; user: UserRow }
  | { kind: 'pane'; paneId: string; user: UserRow | null }
  | { kind: 'system' };

export interface TeamAuthConfig {
  /** `proxy` also for an UNKNOWN value — see `invalidMode`. */
  mode: TeamAuthMode;
  /** The unrecognised MUXPAD_AUTH_MODE, if any. Everything is refused. */
  invalidMode: string | null;
  emailHeaders: string[];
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
  const raw = (env.MUXPAD_AUTH_MODE ?? '').trim().toLowerCase();
  // Unset and `off` are the upstream default. Anything else that is not
  // `proxy` is a typo, and a typo must not be the thing that turns sign-in off:
  // it behaves as proxy mode with nobody admitted (and boot refuses it).
  const invalidMode = raw === '' || raw === 'off' || raw === 'proxy' ? null : raw;
  const mode: TeamAuthMode = raw === '' || raw === 'off' ? 'off' : 'proxy';
  const emailHeaders = list(env.MUXPAD_AUTH_EMAIL_HEADER);
  return {
    mode,
    invalidMode,
    emailHeaders: emailHeaders.length
      ? emailHeaders
      : ['x-forwarded-email', 'x-auth-request-email'],
    allowedDomains: list(env.MUXPAD_AUTH_ALLOWED_DOMAIN).map((d) => d.replace(/^@/, '')),
    allowedEmails: list(env.MUXPAD_AUTH_ALLOWED_EMAILS),
    admins: list(env.MUXPAD_ADMINS),
    proxySecret: serviceSecret('MUXPAD_AUTH_PROXY_SECRET', env)?.trim() || null,
    devUser: env.MUXPAD_DEV_USER?.trim().toLowerCase() || null,
  };
}

/**
 * Why this configuration must not boot, or null. Called before the server
 * binds (index.ts): a misconfigured team install refuses to start rather than
 * running open.
 */
export function teamAuthStartupError(env: NodeJS.ProcessEnv = process.env): string | null {
  const cfg = teamAuthConfig(env);
  if (cfg.invalidMode)
    return `MUXPAD_AUTH_MODE=${cfg.invalidMode} is not a mode; use "proxy" (team sign-in) or "off" (single user).`;
  if (cfg.mode !== 'proxy') return null;
  if (!cfg.proxySecret)
    return 'MUXPAD_AUTH_MODE=proxy needs MUXPAD_AUTH_PROXY_SECRET, injected by the auth proxy on every request (docs/team/SETUP.md §3). Without it any local process could claim to be anyone.';
  if (cfg.proxySecret.length < 16)
    return 'MUXPAD_AUTH_PROXY_SECRET must be at least 16 characters (openssl rand -hex 24).';
  if (!cfg.allowedDomains.length && !cfg.allowedEmails.length)
    return 'MUXPAD_AUTH_MODE=proxy needs MUXPAD_AUTH_ALLOWED_DOMAIN or MUXPAD_AUTH_ALLOWED_EMAILS; with neither, nobody can sign in.';
  return null;
}

/** Emails listed in MUXPAD_ADMINS are admins by CONFIGURATION (re-promoted on
 *  every sign-in), so a role change in the UI cannot demote them. */
export function isConfiguredAdmin(email: string, cfg: TeamAuthConfig = teamAuthConfig()): boolean {
  return cfg.admins.includes(email.toLowerCase());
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

/** A pane's CURRENT owner (for re-deciding access on a live socket). */
export function currentPaneUser(db: Database.Database, paneId: string): UserRow | null {
  return paneUserResolver?.(db, paneId) ?? null;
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

  if (cfg.invalidMode) return null;

  if (cfg.mode === 'proxy') {
    // The proof is MANDATORY: no configured secret means no header is trusted.
    const proxyOk =
      !!cfg.proxySecret && eq(get('x-muxpad-proxy-secret')?.trim() ?? '', cfg.proxySecret);
    if (proxyOk) {
      const email = cfg.emailHeaders.map((h) => get(h)?.trim()).find(Boolean);
      if (email) {
        if (!emailAllowed(email, cfg)) return null;
        // Review R3 (live #5): NO display name from a header. oauth2-proxy
        // passes through any header it does not inject itself, and Google ID
        // tokens carry no preferred_username — so the name fell through to
        // `X-Forwarded-User`, which the browser sent: Bob signed Slack posts
        // and PR bodies as "boss@trayo.ai". A person is their verified email
        // (shown as its local part); a name stored by an older build is
        // forgotten here.
        let user = users.upsertSeen(email, {
          admin: cfg.admins.includes(email.toLowerCase()),
        });
        if (user.name !== null) user = users.forgetName(user.id) ?? user;
        // Review R2 (D3): a disabled person is nobody, however they sign in.
        if (isDisabled(user)) return null;
        return { kind: 'user', user };
      }
    }
  }

  const paneId = get('x-muxpad-pane')?.trim();
  const paneKey = (get('x-muxpad-pane-key') ?? get('x-muxpad-pane-proof'))?.trim();
  if (paneId && paneKey && verifyPaneKey(paneId, paneKey)) {
    // In team mode a key speaks only for a pane that EXISTS: a deleted
    // chat's key (still a valid HMAC forever) is nobody (review R1).
    if (cfg.mode === 'proxy' && !deps.db.prepare('SELECT 1 FROM panes WHERE id = ?').get(paneId))
      return null;
    const owner = paneOwner(paneId);
    // Review R2 (D3): nor does a disabled person's agent speak for them.
    if (cfg.mode === 'proxy' && isDisabled(owner)) return null;
    return { kind: 'pane', paneId, user: owner };
  }
  // A caller that NAMES a pane and cannot prove it is refused in team mode —
  // never quietly promoted to the install because it also sent the key.
  if (cfg.mode === 'proxy' && paneId) return null;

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

/** Admins, and the install itself, may act on anything. With team sign-in
 *  off (and no simulated person) there is ONE person, so a pane's caller is
 *  as entitled as the install: team rules must not bite the solo install. */
export function isAdmin(p: Principal | null): boolean {
  if (!p) return false;
  if (p.kind === 'system') return true;
  if (p.kind === 'pane') {
    const cfg = teamAuthConfig();
    if (cfg.mode === 'off' && !cfg.devUser) return true;
  }
  return principalUser(p)?.role === 'admin';
}

/** A signed-in PERSON who is an admin — what decisions about people
 *  (roles, spending caps) need in team mode. An agent acting for an admin,
 *  and the install key, are not that. */
export function isSignedInAdmin(p: Principal | null): boolean {
  if (teamAuthConfig().mode === 'off') return isAdmin(p);
  return p?.kind === 'user' && p.user.role === 'admin';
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
/**
 * ONE PATH, ONE MEANING (review R2, critical). The guard, the audit hooks and
 * the exemptions read the URL's serialized path; Hono routes on a DECODED
 * one and decodes params again. `/%61pi/tabs` was "static, exempt" to the
 * former and `/api/tabs` to the latter; `/api/tabs/%30…` named no row to the
 * guard (allowed, so the handler can 404) and a real one to the handler. In
 * team mode a percent-escape anywhere in an API, browser or socket path is
 * refused outright — no legitimate client sends one there (ids, slugs, cron
 * names and profiles are all plain ASCII).
 */
export function ambiguousPath(rawPath: string): boolean {
  if (!rawPath.includes('%')) return false;
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return true;
  }
  return /^\/+(api|browser|ws)(\/|$)/i.test(decoded) || /^\/+(api|browser|ws)(\/|$)/i.test(rawPath);
}

export function teamAuth(deps: { db: Database.Database }): MiddlewareHandler {
  return async (c, next) => {
    if (teamAuthConfig().mode !== 'off' && ambiguousPath(new URL(c.req.url).pathname))
      return c.json(
        { error: { code: 'bad_request', message: 'percent-encoded API paths are not accepted' } },
        400,
      );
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
  try {
    return resolvePrincipal(
      (n) => {
        const v = headers[n];
        return (Array.isArray(v) ? v[0] : v) ?? null;
      },
      { db },
    );
  } catch (e) {
    // The raw upgrade listener has no framework error path: anything thrown
    // here would take the daemon down. Malformed input is a refusal.
    console.warn('[team] upgrade identity refused:', e instanceof Error ? e.message : e);
    return null;
  }
}
