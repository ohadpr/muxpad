import type { Server } from 'node:http';
import { serve } from '@hono/node-server';
import type Database from 'better-sqlite3';
import { type Context, Hono } from 'hono';
import { isTailscaleAddress } from '../tailnet-hostname.js';
import { type UserRow, UserStore, isDisabled } from '../team/UserStore.js';
import {
  type TeamAuthConfig,
  emailAllowed,
  tailscaleLogin,
  teamAuthConfig,
} from '../team/identity.js';
import type { Whois } from './whois.js';
import { fedWriteAllowed } from './writes.js';

/**
 * THE FEDERATION LISTENER — the team instance's door for another muxpad.
 *
 * The owner's personal muxpad (his Mac) dials this to show his team chats in
 * his own UI. It is NOT a node link: the team instance keeps every row, every
 * owner and every visibility decision; the caller only ever receives what the
 * team instance decided that PERSON may see.
 *
 * ── WHO IS CALLING: WHOIS ON THE SOCKET, NEVER A HEADER ──────────────────
 * The caller is whoever tailscaled says owns the connection's SOURCE ADDRESS
 * (LocalAPI whois, whois.ts). It is derived from the WireGuard peer map, so
 * the peer cannot pick it. The owner's rule: "the VM would see me as myself
 * not my mac because i'm me via my mac" — a personal device resolves to its
 * person, and that person is the principal.
 *
 * No header is read for identity here. Not `tailscale-user-*` (a serve-path
 * mechanism, and nothing on this port came through serve), not the install
 * key, not a pane key. A request carrying any of them is judged exactly as
 * one carrying none. That is the point of a separate listener: the main
 * listener's identity rules (loopback-only, header-trusting) never meet this
 * port's (tailnet-only, whois-trusting). TAILSCALE-AUTH.md, "Federation".
 *
 * ── WHERE IT LISTENS ──────────────────────────────────────────────────────
 * On a literal tailnet IPv4 address only, and only in tailscale mode (the
 * mode whose users ARE tailnet logins). Loopback would make every caller
 * 127.0.0.1, which whois cannot name; 0.0.0.0 would accept the LAN. Both are
 * refused at boot ({@link federationStartupError}), and a connection from a
 * non-tailnet source is refused before whois is even asked.
 *
 * ── ALMOST READ-ONLY ──────────────────────────────────────────────────────
 * GET/HEAD plus the single workspace chat-creation POST in writes.ts; every
 * other method is refused with 405 before route lookup. Browser requests
 * carrying Origin/Referer/Sec-Fetch-* headers are refused to prevent CSRF over
 * the tailnet (only another muxpad server dials this listener).
 */

export interface FederationConfig {
  host: string;
  port: number;
}

/** MUXPAD_FEDERATION_HOST / _PORT, or null when federation is not served. */
export function federationConfig(env: NodeJS.ProcessEnv = process.env): FederationConfig | null {
  const host = env.MUXPAD_FEDERATION_HOST?.trim();
  if (!host) return null;
  return { host, port: Number(env.MUXPAD_FEDERATION_PORT ?? 7830) };
}

/** Why this federation configuration must not boot, or null. */
export function federationStartupError(env: NodeJS.ProcessEnv = process.env): string | null {
  const fed = federationConfig(env);
  if (!fed) return null;
  const mode = teamAuthConfig(env).mode;
  if (mode !== 'tailscale')
    return `MUXPAD_FEDERATION_HOST is set but MUXPAD_AUTH_MODE is "${mode}": the federation listener names callers by tailnet login, which only tailscale mode's accounts are.`;
  if (!isTailscaleAddress(fed.host))
    return `MUXPAD_FEDERATION_HOST must be this machine's literal tailnet IPv4 address (100.64.0.0/10, \`tailscale ip -4\`), got "${fed.host}". Loopback names nobody to whois, and anything wider admits the LAN.`;
  if (!Number.isInteger(fed.port) || fed.port < 1 || fed.port > 65535)
    return `MUXPAD_FEDERATION_PORT must be a port number, got "${env.MUXPAD_FEDERATION_PORT}".`;
  const mainPort = Number(env.MUXPAD_PORT ?? 7777);
  if (fed.port === mainPort)
    return `MUXPAD_FEDERATION_PORT (${fed.port}) must differ from MUXPAD_PORT: they are separate listeners with separate identity rules.`;
  const publicPort = Number(env.MUXPAD_PUBLIC_PORT ?? 7778);
  if (fed.port === publicPort)
    return `MUXPAD_FEDERATION_PORT (${fed.port}) must differ from MUXPAD_PUBLIC_PORT: they are separate listeners with separate identity rules.`;
  return null;
}

export interface RemoteAddr {
  address: string;
  port: number;
}

/** The TCP peer of a request served by @hono/node-server. */
function nodeRemote(c: Context): RemoteAddr | null {
  const env = c.env as { incoming?: { socket?: { remoteAddress?: string; remotePort?: number } } };
  const s = env?.incoming?.socket;
  if (!s?.remoteAddress || !s.remotePort) return null;
  return { address: s.remoteAddress.replace(/^::ffff:/, ''), port: s.remotePort };
}

export interface FederationDeps {
  db: Database.Database;
  whois: Whois;
  /** Test seam: where the connection came from. Production reads the socket. */
  remoteOf?: (c: Context) => RemoteAddr | null;
  config?: TeamAuthConfig;
  /** Mounts the read routes (stage 2). The caller is already a person. */
  routes?: (app: Hono<FedEnv>) => void;
}

export type FedEnv = { Variables: { user: UserRow } };

function refuse(c: Context, status: 401 | 403, code: string, message: string) {
  return c.json({ error: { code, message } }, status);
}

export function createFederationApp(deps: FederationDeps): Hono<FedEnv> {
  const app = new Hono<FedEnv>();
  const remoteOf = deps.remoteOf ?? nodeRemote;

  // Server-to-server only: this listener authenticates solely by TCP source IP
  // (tailscaled whois), so any browser-originated request (which carries
  // Origin, Referer, or Fetch Metadata headers) must be refused to prevent
  // cross-site POST CSRF from arbitrary web pages on a teammate's machine.
  app.use('*', async (c, next) => {
    if (
      c.req.header('origin') ||
      c.req.header('referer') ||
      c.req.header('sec-fetch-site') ||
      c.req.header('sec-fetch-mode')
    )
      return refuse(c, 403, 'browser_refused', 'federation is server-to-server only');
    await next();
  });

  app.use('*', async (c, next) => {
    const cfg = deps.config ?? teamAuthConfig();
    const remote = remoteOf(c);
    if (!remote || !isTailscaleAddress(remote.address))
      return refuse(
        c,
        403,
        'not_tailnet',
        'federation only accepts direct connections from tailnet addresses',
      );
    let who: Awaited<ReturnType<Whois>>;
    try {
      who = await deps.whois(`${remote.address}:${remote.port}`);
    } catch (e) {
      who = { ok: false, why: `whois failed: ${String(e)}` };
    }
    if (!who.ok) return refuse(c, 401, 'unidentified', who.why);
    const parsed = tailscaleLogin(who.login);
    if (!parsed?.ok)
      return refuse(c, 401, 'unidentified', `tailnet login refused: ${parsed?.why ?? 'empty'}`);
    if (!emailAllowed(parsed.login, cfg))
      return refuse(c, 403, 'not_admitted', `${parsed.login} is not admitted to this muxpad`);
    // The same account a browser sign-in creates (identity.ts tailscale branch):
    // the login is the person, MUXPAD_ADMINS promotes, no display name kept.
    const users = new UserStore(deps.db);
    let user = users.upsertSeen(parsed.login, { admin: cfg.admins.includes(parsed.login) });
    if (user.name !== null) user = users.forgetName(user.id) ?? user;
    if (isDisabled(user))
      return refuse(c, 403, 'disabled', `${parsed.login} is disabled on this muxpad`);
    c.set('user', user);
    await next();
  });

  // Read-only, with ONE exception (writes.ts): create a chat in a workspace,
  // judged by the team app's own rules. Every other non-GET is refused before
  // a route is looked up.
  app.use('*', async (c, next) => {
    const allowed = fedWriteAllowed(c.req.method, c.req.path);
    if (c.req.method !== 'GET' && c.req.method !== 'HEAD' && !allowed)
      return c.json({ error: { code: 'read_only', message: 'federation is read-only' } }, 405);
    await next();
  });

  app.get('/federation/v1/whoami', (c) => {
    const u = c.get('user');
    return c.json({ login: u.email, role: u.role });
  });

  deps.routes?.(app);
  app.notFound((c) => c.json({ error: { code: 'not_found', message: 'no such route' } }, 404));
  return app;
}

/**
 * Bind the listener. An accessory, like the public artifact server: a bind
 * failure (the tailnet IP not up yet, the port taken) is logged and the main
 * server carries on, rather than taking the team UI down with it.
 */
export function startFederationListener(fed: FederationConfig, app: Hono<FedEnv>): Server {
  const server = serve({ fetch: app.fetch, port: fed.port, hostname: fed.host }, (info) => {
    console.log(`muxpad federation listening on http://${info.address}:${info.port} (whois)`);
  }) as unknown as Server;
  server.on('error', (err) => {
    console.error(`[federation] listener failed (${String(err)}) — federation disabled`);
  });
  return server;
}
