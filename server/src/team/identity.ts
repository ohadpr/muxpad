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
 *
 * TAILSCALE MODE (`MUXPAD_AUTH_MODE=tailscale`) — see docs/team/TAILSCALE-AUTH.md.
 * For a tailnet-only deployment published with `tailscale serve`: being on
 * the tailnet IS the authorisation, and the person is whoever Tailscale says
 * they are: `tailscale-user-login`, which serve derives from WhoIs on the
 * connection. `tailscale-user-name` is NOT taken (review: codex/antigravity
 * #4) — it is whatever the member typed into their IdP profile, so "Ohad" or
 * "boss@trayo.ai" is one profile edit away; the R3 live #5 rule holds in
 * every mode: a person is their login. What makes the login header worth
 * anything:
 *   · `tailscale serve` DELETES any incoming `Tailscale-User-*` before setting
 *     its own (ipn/ipnlocal/serve.go addTailscaleIdentityHeaders; verified
 *     live — a forged login sent through serve arrived as the real one);
 *   · this server refuses to boot in this mode on anything but loopback, so
 *     the only paths to it are `serve` and a process on this machine;
 *   · a Funnel request (`tailscale-funnel-request`) is refused OUTRIGHT, before
 *     any credential is looked at — no pane key, no install key — on HTTP
 *     (teamAuth) and on the WebSocket upgrade (ws.ts), shell included.
 * The residual is the one already documented above: a process on this box
 * can talk to loopback and claim anyone. Wider than proxy mode in one place —
 * on a multi-account box ANY local account can, and the UID split alone does
 * not close it (it needs a serve-only unix socket; UID-SPLIT-PLAN.md). Each mode reads
 * ONLY its own identity headers: proxy mode never looks at `tailscale-user-*`
 * and tailscale mode never looks at `x-forwarded-email` or the proxy secret.
 */

export type TeamAuthMode = 'off' | 'proxy' | 'tailscale';

export type Principal =
  | { kind: 'user'; user: UserRow }
  | { kind: 'pane'; paneId: string; user: UserRow | null }
  | { kind: 'system' };

export interface TeamAuthConfig {
  /** `proxy` also for an UNKNOWN value — see `invalidMode`. Anything but
   *  `off` is a TEAM server; nothing downstream of identity should care which
   *  mode named the person. */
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
  /** MUXPAD_HOST, as the server will bind it (config.ts default included). */
  host: string;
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
  const known = raw === '' || raw === 'off' || raw === 'proxy' || raw === 'tailscale';
  const invalidMode = known ? null : raw;
  const mode: TeamAuthMode =
    raw === '' || raw === 'off' ? 'off' : raw === 'tailscale' ? 'tailscale' : 'proxy';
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
    // Exactly config.ts's reading: an EMPTY MUXPAD_HOST is bound as given.
    host: env.MUXPAD_HOST ?? '127.0.0.1',
  };
}

/** Is MUXPAD_HOST a LITERAL IPv4 loopback address (127.0.0.0/8)?
 *
 * A name — `localhost` included — is refused: what it resolves to is
 * /etc/hosts' decision, not a guarantee, and this check is what keeps the
 * identity headers unforgeable from the network. An empty or wildcard host
 * is every interface.
 *
 * IPv6 loopback (`::1`, `[::1]`) is refused too, though it IS loopback: the
 * rest of the server cannot run on it. `listen` rejects the bracketed form,
 * and with the bare form index.ts still builds http://127.0.0.1:<port> and
 * PaneRuntime builds http://::1:<port> (not a URL). A check that approves a
 * bind the server then half-runs on is worse than a refusal. */
export function isLoopbackHost(host: string): boolean {
  const m = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host.trim());
  return !!m && m.slice(1).every((o) => Number(o) <= 255);
}

const isIpv6 = (host: string) => host.includes(':');

/**
 * Why this configuration must not boot, or null. Called before the server
 * binds (index.ts): a misconfigured team install refuses to start rather than
 * running open.
 */
export function teamAuthStartupError(env: NodeJS.ProcessEnv = process.env): string | null {
  const cfg = teamAuthConfig(env);
  if (cfg.invalidMode)
    return `MUXPAD_AUTH_MODE=${cfg.invalidMode} is not a mode; use "tailscale" (team, identity from tailscale serve), "proxy" (team sign-in proxy) or "off" (single user).`;
  if (cfg.mode === 'tailscale') {
    // The identity headers are only as good as the path that set them. On
    // loopback, the paths are `tailscale serve` (which strips forgeries) and
    // processes on this machine (the documented same-box residual). Bound to
    // a tailnet or LAN address, ANY peer could send `tailscale-user-login`.
    if (isIpv6(cfg.host))
      return `MUXPAD_AUTH_MODE=tailscale: IPv6 binds are not supported (MUXPAD_HOST="${cfg.host}"). Use MUXPAD_HOST=127.0.0.1 and \`tailscale serve --https=<port> http://127.0.0.1:<port>\`.`;
    if (!isLoopbackHost(cfg.host))
      return `MUXPAD_AUTH_MODE=tailscale needs the server bound to loopback (MUXPAD_HOST=127.0.0.1, got "${cfg.host}"): it trusts the tailscale-user-* headers, which only \`tailscale serve\` may set, and anything that can reach the port directly could forge them. Publish it with \`tailscale serve --https=<port> http://127.0.0.1:<port>\` instead (docs/team/TAILSCALE-AUTH.md).`;
    return null;
  }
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

/** Is this email allowed in at all? Fails CLOSED when nothing is configured
 *  — except in tailscale mode, where the tailnet invitation IS the allowlist
 *  and the domain/email lists, when someone sets them, are an extra filter. */
export function emailAllowed(email: string, cfg: TeamAuthConfig): boolean {
  const e = email.toLowerCase();
  if (!/^[^@\s]+@[^@\s]+$/.test(e)) return false;
  // An identity is shown in chips, `[from …]` tags and attribution: nothing
  // invisible or reordering may be part of one (any mode).
  if (hasInvisibleOrControl(e)) return false;
  if (cfg.mode === 'tailscale' && !cfg.allowedDomains.length && !cfg.allowedEmails.length)
    return true;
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

/**
 * RFC 2047 decoding of a `tailscale-user-*` value. Tailscale Q-encodes any
 * non-ASCII value (`=?utf-8?q?Jos=C3=A9?=`, tailscale#11603) and leaves ASCII
 * untouched, so "José" would otherwise be shown as its encoding. Adjacent
 * encoded-words are joined without the whitespace between them (RFC 2047 §6.2).
 * LOSSLESS: nothing is dropped or shortened here — the login is an account
 * key, and a lossy key merges two people.
 */
function decodeRfc2047(raw: string | null | undefined): string {
  if (!raw) return '';
  const word = /=\?([^?\s]+)\?([qQbB])\?([^?\s]*)\?=/g;
  const joined = raw.replace(/(\?=)\s+(?==\?)/g, '$1');
  const out = joined.replace(word, (whole, charset: string, enc: string, text: string) => {
    if (!/^utf-?8$/i.test(charset)) return whole;
    try {
      const bytes =
        enc.toLowerCase() === 'b'
          ? Buffer.from(text, 'base64')
          : Buffer.from(
              text
                .replace(/_/g, ' ')
                .replace(/=([0-9A-Fa-f]{2})/g, (_m, h: string) =>
                  String.fromCharCode(Number.parseInt(h, 16)),
                ),
              'latin1',
            );
      return bytes.toString('utf8');
    } catch {
      return whole;
    }
  });
  return out;
}

/**
 * Characters that must never be part of an identity: controls (Cc — C0, DEL
 * and C1 including CSI), format characters (Cf — zero-width, BiDi overrides
 * such as U+202E RLO and U+2066 LRI, U+200F RLM, soft hyphen), and every
 * separator (Zs incl. U+00A0 NBSP, Zl U+2028, Zp U+2029). Review #5: the
 * old filter stopped only ASCII C0 and DEL.
 */
const INVISIBLE_OR_CONTROL = /[\p{Cc}\p{Cf}\p{Zs}\p{Zl}\p{Zp}]/u;
export function hasInvisibleOrControl(s: string): boolean {
  return INVISIBLE_OR_CONTROL.test(s);
}

/** Longest login accepted: an email address's RFC 5321 limit. */
export const MAX_TAILSCALE_LOGIN = 254;

/**
 * The LOGIN, which is the account key: decoded, lowercased, and otherwise
 * exactly as sent. Never shortened or cleaned — a login that would need it
 * (too long; a control, invisible, BiDi or space character) is REFUSED
 * (`ok: false`), because
 * truncation made two logins sharing their first 120 characters one account,
 * and one of them possibly an admin. Empty means "no login header".
 */
export function tailscaleLogin(
  raw: string | null | undefined,
): { ok: true; login: string } | { ok: false; why: string } | null {
  const login = decodeRfc2047(raw).trim().toLowerCase();
  if (!login) return null;
  if (login.length > MAX_TAILSCALE_LOGIN)
    return { ok: false, why: `longer than ${MAX_TAILSCALE_LOGIN} characters` };
  if (hasInvisibleOrControl(login))
    return { ok: false, why: 'contains control, invisible or space characters' };
  return { ok: true, login };
}

/** In tailscale mode, a request that came through Funnel — the public
 *  internet. Refused before ANY credential is considered (HTTP and upgrade). */
export function isFunnelRequest(get: HeaderGet, cfg: TeamAuthConfig = teamAuthConfig()): boolean {
  return cfg.mode === 'tailscale' && !!get('tailscale-funnel-request');
}

/** Who tailscale serve says this is, or null. Read ONLY in tailscale mode. */
function tailscaleIdentity(get: HeaderGet): { login: string } | null {
  const login = tailscaleLogin(get('tailscale-user-login'));
  if (!login?.ok) return null;
  return { login: login.login };
}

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
 * a team mode — `off` always answers, so upstream single-user behaviour is
 * the default and every test that never heard of users keeps passing).
 */
export function resolvePrincipal(get: HeaderGet, deps: ResolveDeps): Principal | null {
  const cfg = deps.config ?? teamAuthConfig();
  const users = new UserStore(deps.db);
  const paneOwner = (id: string) =>
    deps.paneUser ? deps.paneUser(id) : (paneUserResolver?.(deps.db, id) ?? null);

  if (cfg.invalidMode) return null;
  // Funnel is nobody, and not "nobody yet": a funnel request carrying a pane
  // key or the install key is still the public internet.
  if (isFunnelRequest(get, cfg)) return null;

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

  if (cfg.mode === 'tailscale') {
    const who = tailscaleIdentity(get);
    if (who) {
      if (!emailAllowed(who.login, cfg)) return null;
      // NO display name from `tailscale-user-name` — the same decision as
      // proxy mode (review R3, live #5), reached again for this mode by review
      // #4. serve stops a BROWSER forging the header, but the value is the
      // member's own IdP profile name: Bob renames his Google profile "Ohad"
      // (or "boss@trayo.ai") and every [from …] tag and Slack attribution,
      // which prefer user.name, would carry it. The login is the part
      // Tailscale vouches for (WhoIs on the connection), so a person is their
      // login, shown as its local part. A name an earlier build stored from
      // this header is forgotten.
      let user = users.upsertSeen(who.login, { admin: cfg.admins.includes(who.login) });
      if (user.name !== null) user = users.forgetName(user.id) ?? user;
      if (isDisabled(user)) return null;
      return { kind: 'user', user };
    }
  }

  const paneId = get('x-muxpad-pane')?.trim();
  const paneKey = (get('x-muxpad-pane-key') ?? get('x-muxpad-pane-proof'))?.trim();
  if (paneId && paneKey && verifyPaneKey(paneId, paneKey)) {
    // In team mode a key speaks only for a pane that EXISTS: a deleted
    // chat's key (still a valid HMAC forever) is nobody (review R1).
    if (cfg.mode !== 'off' && !deps.db.prepare('SELECT 1 FROM panes WHERE id = ?').get(paneId))
      return null;
    const owner = paneOwner(paneId);
    // Review R2 (D3): nor does a disabled person's agent speak for them.
    if (cfg.mode !== 'off' && isDisabled(owner)) return null;
    return { kind: 'pane', paneId, user: owner };
  }
  // A caller that NAMES a pane and cannot prove it is refused in team mode —
  // never quietly promoted to the install because it also sent the key.
  if (cfg.mode !== 'off' && paneId) return null;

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
    // Funnel: refused outright, exempt paths (the shell, health) included.
    if (isFunnelRequest(get))
      return c.json({ error: { code: 'unauthenticated', ...explainUnauthenticated(get) } }, 401);
    const p = resolvePrincipal(get, { db: deps.db });
    byRequest.set(c.req.raw, p);
    // Everything downstream (store creates, deep helpers) can ask who this is.
    if (p) return runAs(p, () => next());
    const path = new URL(c.req.url).pathname;
    if (isExempt(path)) return next();
    return c.json({ error: { code: 'unauthenticated', ...explainUnauthenticated(get) } }, 401);
  };
}

/**
 * WHY NOBODY. The web app used to spin forever on a 401 it already had in
 * hand (measured: /api/health 200, /api/workspaces 401, UI "loading" — four
 * probes to diagnose). The refusal now says who the server thinks you are,
 * what was missing, and what to do; the UI shows it as a page (SignedOut).
 * It names only what the caller itself sent — nothing about anyone else.
 */
export interface UnauthenticatedReason {
  message: string;
  mode: TeamAuthMode | 'invalid';
  /** Who the request claimed to be, if anyone (the caller's own header). */
  claimed: string | null;
  /** What to do about it, in one sentence. */
  hint: string;
}

export function explainUnauthenticated(
  get: HeaderGet,
  cfg: TeamAuthConfig = teamAuthConfig(),
): UnauthenticatedReason {
  if (cfg.invalidMode)
    return {
      mode: 'invalid',
      claimed: null,
      message: `this server's MUXPAD_AUTH_MODE=${cfg.invalidMode} is not a mode, so it admits nobody`,
      hint: 'the server admin must fix MUXPAD_AUTH_MODE and restart it',
    };
  if (isFunnelRequest(get, cfg))
    return {
      mode: cfg.mode,
      claimed: null,
      message:
        'this request came through Tailscale Funnel (the public internet); nobody is admitted that way',
      hint: 'open muxpad from a device on the tailnet instead',
    };
  if (get('x-muxpad-pane'))
    return {
      mode: cfg.mode,
      claimed: null,
      message:
        'this request names a pane but its pane key is missing, wrong, or for a deleted chat',
      hint: 'call from inside a live muxpad pane (the CLI sends the key itself)',
    };
  if (cfg.mode === 'tailscale') {
    const parsed = tailscaleLogin(get('tailscale-user-login'));
    if (parsed && !parsed.ok)
      return {
        mode: cfg.mode,
        claimed: null,
        message: `the Tailscale login on this request was refused: ${parsed.why}`,
        hint: 'sign in to the tailnet with an ordinary account',
      };
    const login = parsed?.login;
    if (login)
      return {
        mode: cfg.mode,
        claimed: login,
        message: emailAllowed(login, cfg)
          ? `Tailscale says you are ${login}, and that account is disabled here`
          : `Tailscale says you are ${login}, which this server's MUXPAD_AUTH_ALLOWED_DOMAIN / MUXPAD_AUTH_ALLOWED_EMAILS do not admit`,
        hint: 'ask an admin of this muxpad to let that account in',
      };
    return {
      mode: cfg.mode,
      claimed: null,
      message:
        'no Tailscale identity on this request: it reached muxpad without going through `tailscale serve` (e.g. http://127.0.0.1:<port> or the raw port), or from a tagged device, which Tailscale does not name',
      hint: 'open muxpad at its tailnet https:// address (the one `tailscale serve` publishes), from a device signed in as a person',
    };
  }
  if (cfg.mode === 'proxy') {
    const email = cfg.emailHeaders.map((h) => get(h)?.trim()).find(Boolean) ?? null;
    const proofOk =
      !!cfg.proxySecret && eq(get('x-muxpad-proxy-secret')?.trim() ?? '', cfg.proxySecret);
    if (email && proofOk)
      return {
        mode: cfg.mode,
        claimed: email.toLowerCase(),
        message: emailAllowed(email, cfg)
          ? `signed in as ${email.toLowerCase()}, and that account is disabled here`
          : `signed in as ${email.toLowerCase()}, which this server's allowed domains/emails do not admit`,
        hint: 'ask an admin of this muxpad to let that account in',
      };
    return {
      mode: cfg.mode,
      claimed: null,
      message:
        'no signed-in person on this request: it did not come through the team sign-in proxy',
      hint: 'open muxpad at the address its sign-in proxy serves (Google, over Tailscale), or call from inside a muxpad pane',
    };
  }
  return { mode: cfg.mode, claimed: null, message: 'not signed in', hint: 'reload the page' };
}

/** A raw Node upgrade request that came through Funnel (tailscale mode). */
export function funnelUpgrade(headers: Record<string, string | string[] | undefined>): boolean {
  const v = headers['tailscale-funnel-request'];
  return isFunnelRequest(() => (Array.isArray(v) ? v[0] : v) ?? null);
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
