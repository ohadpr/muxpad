import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { Hono } from 'hono';
import type { Context } from 'hono';
import { readRemoteConfig } from '../browser/RemoteBrowser.js';
import { authView, dataView, environmentRows } from '../install/environment.js';
import {
  type IntegrationsDeps,
  proposeIntegrations,
  readIntegrations,
} from '../install/integrations.js';
import { type PublishCheckDeps, checkPublicBase } from '../install/publish-check.js';
import {
  checkRemoteProvider,
  normalizeProvider,
  readRemoteBrowserState,
  removeRemoteBrowser,
  writeRemoteBrowser,
} from '../install/remote-browser.js';
import { PUBLIC_BASE_PINNED_KEY, normalizeBaseUrl } from '../public-base.js';
import { GlobalsStore } from '../store/GlobalsStore.js';
import { recordAudit } from '../team/audit.js';
import { isAdmin, isSignedInAdmin, principalOf } from '../team/identity.js';

/**
 * `/api/install/*` — Settings → Installation. The configuration that used to
 * be hand-edited files, each with a check that asks the real thing.
 *
 * ── WHO MAY USE IT: ADMINS, ENFORCED HERE ────────────────────────────────
 * In team mode this is installation configuration, so it is ADMIN-ONLY, and
 * that is decided on the server twice over:
 *
 *   · the team guard's API_POLICY lists `install: 'admin'`, so a member's
 *     request is refused before it reaches a handler;
 *   · every handler checks again, so a future change to the guard (or a mount
 *     that bypasses it) does not open it. A hidden button is not a permission.
 *
 * READING needs `isAdmin` — an admin, or an admin's own agent. CHANGING needs
 * `isSignedInAdmin` — the admin themselves, signed in, exactly as roles and
 * spending caps do (team/routes.ts): an agent acting for an admin does not
 * reconfigure the install. Solo mode is one person, so both are true for the
 * owner and their panes, as everywhere else.
 *
 * ── NOTHING SECRET LEAVES ────────────────────────────────────────────────
 * The environment table says "set" for a secret and nothing more; the remote
 * browser url has any credentials masked; integrations.json holds paths and
 * names only (its token is a PATH muxpad never opens).
 */
export interface InstallRoutesDeps {
  db: Database.Database;
  dataDir: string;
  publicPort: number;
  /** Test seams. */
  integrations?: IntegrationsDeps;
  publishCheck?: PublishCheckDeps;
  fetchImpl?: typeof fetch;
  env?: NodeJS.ProcessEnv;
}

const forbidden = (c: Context, message: string) =>
  c.json({ error: { code: 'forbidden', message } }, 403);
const bad = (c: Context, message: string) =>
  c.json({ error: { code: 'invalid_request', message } }, 400);

export function installRoutes(deps: InstallRoutesDeps): Hono {
  const app = new Hono();
  const globals = new GlobalsStore(deps.db);
  const env = () => deps.env ?? process.env;

  app.use('*', async (c, next) => {
    const p = principalOf(c);
    if (!isAdmin(p)) return forbidden(c, 'installation settings are for admins');
    const write = c.req.method !== 'GET' && c.req.method !== 'HEAD';
    // `/check` and `/propose` change nothing — they are reads with a body.
    const path = new URL(c.req.url).pathname;
    const readOnlyPost = c.req.method === 'POST' && /\/(check|propose)$/.test(path);
    if (write && !readOnlyPost && !isSignedInAdmin(p))
      return forbidden(c, 'a signed-in admin must make this change');
    return next();
  });

  app.get('/', (c) => {
    const e = env();
    const envBase = e.MUXPAD_PUBLIC_BASE_URL ? normalizeBaseUrl(e.MUXPAD_PUBLIC_BASE_URL) : null;
    return c.json({
      auth: authView(principalOf(c), e),
      environment: environmentRows(e),
      data: dataView(deps.dataDir, e),
      publish: {
        env: envBase,
        pinned: globals.get(PUBLIC_BASE_PINNED_KEY),
        publicPort: deps.publicPort,
      },
      browser: readRemoteBrowserState(deps.dataDir),
      integrations: readIntegrations(deps.integrations),
    });
  });

  // ── Artifact domain ─────────────────────────────────────────────────────
  // Saving it is the existing PUT /api/publish/base (one resolver, one pin);
  // this is the half that was missing — checking a value, saved or not.
  app.post('/publish/check', async (c) => {
    const body = (await c.req.json().catch(() => null)) as { url?: unknown } | null;
    if (typeof body?.url !== 'string' || !body.url.trim()) return bad(c, 'give the url to check');
    const result = await checkPublicBase(body.url, {
      publicDir: join(deps.dataDir, 'public'),
      localOrigin: `http://127.0.0.1:${deps.publicPort}`,
      ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
      ...deps.publishCheck,
    });
    return c.json(result);
  });

  // ── Remote browser ──────────────────────────────────────────────────────
  app.post('/browser/check', async (c) => {
    const body = (await c.req.json().catch(() => null)) as { provider?: unknown } | null;
    let provider: string;
    if (body?.provider !== undefined) {
      const n = normalizeProvider(body.provider);
      if (!n.ok) return bad(c, n.why);
      provider = n.url;
    } else {
      // The SAVED one, read the way the browser reads it — raw, unmasked,
      // because the check has to reach it. Only the masked form is returned.
      const raw = readRemoteConfig(deps.dataDir);
      if (!raw) return bad(c, 'nothing usable is saved; give a provider url to check');
      provider = raw.provider;
    }
    return c.json(
      await checkRemoteProvider(provider, deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
    );
  });

  app.put('/browser', async (c) => {
    const body = (await c.req.json().catch(() => null)) as { provider?: unknown } | null;
    const n = normalizeProvider(body?.provider);
    if (!n.ok) return bad(c, n.why);
    writeRemoteBrowser(deps.dataDir, n.url);
    recordAudit(deps.db, { verb: 'install.browser.set', target: 'browser-remote.json' });
    return c.json({ browser: readRemoteBrowserState(deps.dataDir) });
  });

  app.delete('/browser', (c) => {
    removeRemoteBrowser(deps.dataDir);
    recordAudit(deps.db, { verb: 'install.browser.clear', target: 'browser-remote.json' });
    return c.json({ browser: readRemoteBrowserState(deps.dataDir) });
  });

  // ── Integrations (root-owned: read, check, propose — never written) ──────
  app.get('/integrations', (c) => c.json(readIntegrations(deps.integrations)));

  app.post('/integrations/propose', async (c) => {
    const body = (await c.req.json().catch(() => null)) as { edits?: unknown } | null;
    if (!body?.edits || typeof body.edits !== 'object') return bad(c, 'send { edits: {...} }');
    const current = readIntegrations(deps.integrations);
    if (current.file === 'untrusted')
      return bad(c, `the current file cannot be trusted (${current.problem}); fix that first`);
    const out = proposeIntegrations(
      current.text,
      body.edits as Record<string, unknown>,
      current.path,
    );
    if (!out.ok) return bad(c, out.why);
    return c.json(out);
  });

  return app;
}
