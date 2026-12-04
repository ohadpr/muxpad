import { createSign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type Database from 'better-sqlite3';
import { Hono } from 'hono';
import { ChatActionStore } from '../../store/ChatActionStore.js';
import { PaneStore } from '../../store/PaneStore.js';
import { currentPrincipal } from '../actor.js';
import { recordAudit } from '../audit.js';
import { freshPrincipal } from '../live-access.js';
import { serviceSecret } from '../service-secrets.js';
import { attributionFor, attributionLine } from './attribution.js';

/**
 * THE TRAYO GITHUB APP (milestone 5).
 *
 * One GitHub App installed on the trayoai org; no personal tokens. The server
 * holds the App's private key, mints short-lived installation tokens, and
 * opens PRs / comments on the agent's behalf with "Opened by <person>'s agent"
 * in the body. Opening a PR needs no approval (a safe action, by decision);
 * MERGING is not offered here at all — branch protection plus a human review
 * is the gate for what reaches main.
 *
 * Config (docs/team/SETUP.md):
 *   MUXPAD_GITHUB_APP_ID                 the App's numeric id
 *   MUXPAD_GITHUB_APP_PRIVATE_KEY_FILE   path to its .pem (mode 600)
 *   MUXPAD_GITHUB_APP_INSTALLATION_ID    the trayoai installation's id
 */

type Fetch = typeof fetch;

export interface GithubConfig {
  appId: string;
  privateKey: string;
  installationId: string;
}

export function githubConfig(env: NodeJS.ProcessEnv = process.env): GithubConfig | null {
  const appId = env.MUXPAD_GITHUB_APP_ID?.trim();
  const installationId = env.MUXPAD_GITHUB_APP_INSTALLATION_ID?.trim();
  const keyFile = serviceSecret('MUXPAD_GITHUB_APP_PRIVATE_KEY_FILE', env)?.trim();
  const inlineKey = serviceSecret('MUXPAD_GITHUB_APP_PRIVATE_KEY', env)?.trim();
  if (!appId || !installationId || (!keyFile && !inlineKey)) return null;
  let privateKey = inlineKey ?? '';
  if (keyFile) {
    try {
      privateKey = readFileSync(keyFile, 'utf8');
    } catch {
      return null;
    }
  }
  return { appId, installationId, privateKey: privateKey.replace(/\\n/g, '\n') };
}

const b64url = (b: Buffer | string) =>
  Buffer.from(b).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');

/** The App JWT GitHub wants for /app/* calls: RS256, ≤10 minutes. */
export function appJwt(cfg: Pick<GithubConfig, 'appId' | 'privateKey'>, now = Date.now()): string {
  const iat = Math.floor(now / 1000) - 60; // clock skew allowance, per GitHub docs
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = b64url(JSON.stringify({ iat, exp: iat + 540, iss: cfg.appId }));
  const signer = createSign('RSA-SHA256');
  signer.update(`${header}.${payload}`);
  return `${header}.${payload}.${b64url(signer.sign(cfg.privateKey))}`;
}

export class GithubError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export class GithubApp {
  private token: { value: string; expiresAt: number } | null = null;
  private readonly f: Fetch;
  constructor(
    private readonly cfg: GithubConfig,
    f?: Fetch,
  ) {
    this.f = f ?? fetch;
  }

  private readonly pushTokens = new Map<string, { value: string; expiresAt: number }>();

  /**
   * Review R2 (B3/B6): the token handed to `git` inside a pane. Contents write
   * (push/fetch) on ONE repository of the installation and nothing else — no
   * PRs, issues or reviews, no other repository. The server's own full token
   * (PRs and comments, below) never leaves the server.
   */
  async pushToken(repoId: number, now = Date.now()): Promise<{ value: string; expiresAt: number }> {
    // Review R3 (F4): by the repository's immutable ID, which the caller
    // resolved from owner AND name — never by a bare name the installation
    // may hold under a different owner.
    const key = String(repoId);
    const hit = this.pushTokens.get(key);
    if (hit && hit.expiresAt - 5 * 60_000 > now) return hit;
    const t = await this.mint(now, {
      repository_ids: [repoId],
      permissions: { contents: 'write', metadata: 'read' },
    });
    this.pushTokens.set(key, t);
    return t;
  }

  /** owner/name → the installation's repository, or null if it has none such. */
  async resolveRepo(fullName: string): Promise<{ id: number; fullName: string } | null> {
    try {
      const r = await this.api<{ id?: number; full_name?: string }>('GET', `/repos/${fullName}`);
      if (typeof r.id !== 'number' || typeof r.full_name !== 'string') return null;
      return { id: r.id, fullName: r.full_name.toLowerCase() };
    } catch (e) {
      if (e instanceof GithubError && (e.status === 404 || e.status === 403)) return null;
      throw e;
    }
  }

  /** An installation token, cached until five minutes before it expires. */
  async installationToken(now = Date.now()): Promise<{ value: string; expiresAt: number }> {
    if (this.token && this.token.expiresAt - 5 * 60_000 > now) return this.token;
    this.token = await this.mint(now);
    return this.token;
  }

  private async mint(
    now: number,
    scope?: { repository_ids: number[]; permissions: Record<string, string> },
  ): Promise<{ value: string; expiresAt: number }> {
    const res = await this.f(
      `https://api.github.com/app/installations/${this.cfg.installationId}/access_tokens`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${appJwt(this.cfg, now)}`,
          accept: 'application/vnd.github+json',
          'x-github-api-version': '2022-11-28',
          'user-agent': 'team-muxpad',
          ...(scope ? { 'content-type': 'application/json' } : {}),
        },
        ...(scope ? { body: JSON.stringify(scope) } : {}),
      },
    );
    const json = (await res.json().catch(() => ({}))) as {
      token?: string;
      expires_at?: string;
      message?: string;
    };
    if (!res.ok || !json.token)
      throw new GithubError(res.status, json.message ?? 'could not mint a token');
    return {
      value: json.token,
      expiresAt: Date.parse(json.expires_at ?? '') || now + 3_600_000,
    };
  }

  async api<T>(method: string, path: string, body?: unknown): Promise<T> {
    const { value } = await this.installationToken();
    const res = await this.f(`https://api.github.com${path}`, {
      method,
      headers: {
        authorization: `Bearer ${value}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        'user-agent': 'team-muxpad',
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const json = (await res.json().catch(() => ({}))) as T & { message?: string; errors?: unknown };
    if (!res.ok) {
      const extra = json.errors ? ` ${JSON.stringify(json.errors)}` : '';
      throw new GithubError(res.status, `${json.message ?? `HTTP ${res.status}`}${extra}`);
    }
    return json;
  }
}

// owner/name. A segment of only dots would walk the API path (`/repos/../x`).
const REPO = /^(?!\.+\/)[A-Za-z0-9_.-]+\/(?!\.+$)[A-Za-z0-9_.-]+$/;

let shared: { key: string; app: GithubApp } | null = null;
function appFor(cfg: GithubConfig, f?: Fetch): GithubApp {
  const key = `${cfg.appId}:${cfg.installationId}`;
  if (f) return new GithubApp(cfg, f);
  if (!shared || shared.key !== key) shared = { key, app: new GithubApp(cfg) };
  return shared.app;
}

/** Mounted at `/api/github`. */
export function githubRoutes(deps: {
  db: Database.Database;
  config?: () => GithubConfig | null;
  fetch?: Fetch;
}): Hono {
  const app = new Hono();
  const cfgOf = deps.config ?? (() => githubConfig());

  const card = (input: {
    kind: string;
    title: string;
    url?: string | null;
    body?: string | null;
    state: 'sent' | 'failed';
    detail?: string | null;
  }) => {
    const a = attributionFor(deps.db);
    if (!a.paneId || !new PaneStore(deps.db).getById(a.paneId)) return;
    try {
      new ChatActionStore(deps.db).record({ pane_id: a.paneId, ...input });
    } catch {
      /* a card records an act; it never blocks one */
    }
  };

  app.get('/status', (c) => c.json({ configured: !!cfgOf() }));

  app.use('*', async (c, next) => {
    if (new URL(c.req.url).pathname.endsWith('/status')) return next();
    if (!cfgOf()) {
      return c.json(
        {
          error: {
            code: 'github_not_configured',
            message:
              'the team GitHub App is not set up on this server (MUXPAD_GITHUB_APP_*; docs/team/SETUP.md)',
          },
        },
        503,
      );
    }
    return next();
  });

  app.post('/pr', async (c) => {
    const b = (await c.req.json().catch(() => null)) as {
      repo?: string;
      head?: string;
      base?: string;
      title?: string;
      body?: string;
      draft?: boolean;
    } | null;
    if (!b?.repo || !REPO.test(b.repo) || !b.head || !b.title) {
      return c.json(
        {
          error: {
            code: 'invalid_request',
            message: 'repo (owner/name), head and title are required',
          },
        },
        400,
      );
    }
    const gh = appFor(cfgOf() as GithubConfig, deps.fetch);
    const a = attributionFor(deps.db);
    const body = `${b.body?.trim() ? `${b.body.trim()}\n\n` : ''}---\n_${attributionLine(a)}_`;
    try {
      const defaultBranch = (await gh.api<{ default_branch: string }>('GET', `/repos/${b.repo}`))
        .default_branch;
      const base = b.base ?? defaultBranch;
      // Review R2 (B3): a PR is a branch asking to land somewhere else.
      if (b.head === base || b.head === defaultBranch) {
        recordAudit(deps.db, {
          verb: 'github.pr',
          target: b.repo,
          outcome: 'refused',
          detail: { head: b.head, base },
        });
        return c.json(
          {
            error: {
              code: 'invalid_request',
              message: 'head must be a branch of its own, not the base or the default branch',
            },
          },
          400,
        );
      }
      const pr = await gh.api<{ number: number; html_url: string }>(
        'POST',
        `/repos/${b.repo}/pulls`,
        {
          title: b.title,
          head: b.head,
          base,
          body,
          draft: !!b.draft,
        },
      );
      card({
        kind: 'github.pr',
        title: `Opened PR #${pr.number} in ${b.repo}`,
        url: pr.html_url,
        body: b.title,
        state: 'sent',
      });
      recordAudit(deps.db, {
        verb: 'github.pr',
        target: `${b.repo}#${pr.number}`,
        detail: { head: b.head, base, url: pr.html_url },
      });
      return c.json({ ok: true, number: pr.number, url: pr.html_url });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      card({
        kind: 'github.pr',
        title: `Opened a PR in ${b.repo}`,
        body: b.title,
        state: 'failed',
        detail: msg.slice(0, 200),
      });
      recordAudit(deps.db, {
        verb: 'github.pr',
        target: b.repo,
        outcome: 'failed',
        detail: { error: msg },
      });
      return c.json({ error: { code: 'github_error', message: msg } }, 502);
    }
  });

  app.post('/comment', async (c) => {
    const b = (await c.req.json().catch(() => null)) as {
      repo?: unknown;
      number?: unknown;
      body?: unknown;
    } | null;
    // Review R1 (C4): validated at RUNTIME — the issue number is interpolated
    // into the API path, so it must be a positive safe integer, nothing else.
    if (
      typeof b?.repo !== 'string' ||
      !REPO.test(b.repo) ||
      typeof b.number !== 'number' ||
      !Number.isSafeInteger(b.number) ||
      b.number <= 0 ||
      typeof b.body !== 'string' ||
      !b.body.trim()
    ) {
      return c.json(
        { error: { code: 'invalid_request', message: 'repo, number and body are required' } },
        400,
      );
    }
    const input = { repo: b.repo, number: b.number, body: b.body };
    const gh = appFor(cfgOf() as GithubConfig, deps.fetch);
    const a = attributionFor(deps.db);
    try {
      const out = await gh.api<{ html_url: string }>(
        'POST',
        `/repos/${input.repo}/issues/${input.number}/comments`,
        {
          body: `${input.body.trim()}\n\n_${attributionLine(a)}_`,
        },
      );
      card({
        kind: 'github.comment',
        title: `Commented on ${input.repo}#${input.number}`,
        url: out.html_url,
        body: input.body,
        state: 'sent',
      });
      recordAudit(deps.db, {
        verb: 'github.comment',
        target: `${input.repo}#${input.number}`,
        detail: { url: out.html_url },
      });
      return c.json({ ok: true, url: out.html_url });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      // Review R1 (C9): a failure leaves the same trace a PR failure does.
      card({
        kind: 'github.comment',
        title: `Comment on ${input.repo}#${input.number} failed`,
        body: msg.slice(0, 300),
        state: 'failed',
      });
      recordAudit(deps.db, {
        verb: 'github.comment',
        target: `${input.repo}#${input.number}`,
        outcome: 'failed',
        detail: { error: msg.slice(0, 300) },
      });
      return c.json({ error: { code: 'github_error', message: msg } }, 502);
    }
  });

  /**
   * A short-lived, push-only token for ONE repository, served to the git
   * credential helper (`muxpad github credential`). Only for callers inside a
   * pane or the install itself — never a browser.
   */
  app.get('/credential', async (c) => {
    const p = currentPrincipal();
    // A PANE, proven by its key, that still exists. Not a person, and not the
    // install key (in solo mode every browser is the install).
    if (p?.kind !== 'pane' || !new PaneStore(deps.db).getById(p.paneId)) {
      recordAudit(deps.db, { verb: 'github.credential', target: 'git', outcome: 'refused' });
      return c.json(
        { error: { code: 'forbidden', message: 'git credentials are for agents inside a pane' } },
        403,
      );
    }
    // Review R2 (B3): the repository being pushed, from git's own request
    // (`credential.useHttpPath`, set by `muxpad github setup-git`).
    const repo = (c.req.query('repo') ?? '').replace(/\.git$/, '');
    if (!REPO.test(repo)) {
      recordAudit(deps.db, {
        verb: 'github.credential',
        target: repo || 'git',
        outcome: 'refused',
      });
      return c.json(
        {
          error: {
            code: 'invalid_request',
            message:
              'name the repository (owner/name); re-run `muxpad github setup-git` in this checkout',
          },
        },
        400,
      );
    }
    c.header('cache-control', 'no-store');
    try {
      const gh = appFor(cfgOf() as GithubConfig, deps.fetch);
      // Review R3 (F4): owner AND name, resolved against the installation.
      const found = await gh.resolveRepo(repo);
      if (!found) {
        recordAudit(deps.db, { verb: 'github.credential', target: repo, outcome: 'refused' });
        return c.json(
          {
            error: {
              code: 'forbidden',
              message: `the GitHub App is not installed on ${repo}`,
            },
          },
          403,
        );
      }
      const t = await gh.pushToken(found.id);
      // The pane and its owner as of NOW: a mint takes a network round trip,
      // and an owner disabled meanwhile gets nothing (F4).
      if (!freshPrincipal(deps.db, p) || !new PaneStore(deps.db).getById(p.paneId)) {
        recordAudit(deps.db, {
          verb: 'github.credential',
          target: found.fullName,
          outcome: 'refused',
        });
        return c.json({ error: { code: 'forbidden', message: 'access was revoked' } }, 403);
      }
      recordAudit(deps.db, {
        verb: 'github.credential',
        target: found.fullName,
        detail: {
          expires_at: t.expiresAt,
          permissions: 'contents:write',
          repository_id: found.id,
          ...(found.fullName !== repo.toLowerCase() ? { requested: repo } : {}),
        },
      });
      return c.json({ username: 'x-access-token', password: t.value, expires_at: t.expiresAt });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return c.json({ error: { code: 'github_error', message: msg } }, 502);
    }
  });

  return app;
}
