import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __resetPaneKeys, initPaneKeys, paneKeyFor } from '../pane-key.js';
import { PaneStore } from '../store/PaneStore.js';
import { TabStore } from '../store/TabStore.js';
import { WorkspaceStore } from '../store/WorkspaceStore.js';
import { openDb } from '../store/db.js';
import { UserStore } from './UserStore.js';
import { installPaneOwnerResolver } from './access.js';
import { runAs } from './actor.js';
import { githubRoutes } from './connectors/github-app.js';
import { setPaneUserResolver, teamAuth } from './identity.js';
import { TEST_PROXY_SECRET } from './test-support.js';

/**
 * Review R2 — the git credential a pane gets is scoped down (abuse B3, B6):
 * contents write on the ONE repository being pushed, nothing else; the
 * full-installation token never leaves the server.
 */
beforeEach(() => {
  initPaneKeys(mkdtempSync(join(tmpdir(), 'muxpad-gh-r2-')));
  installPaneOwnerResolver();
  vi.stubEnv('MUXPAD_AUTH_MODE', 'proxy');
  vi.stubEnv('MUXPAD_AUTH_PROXY_SECRET', TEST_PROXY_SECRET);
  vi.stubEnv('MUXPAD_AUTH_ALLOWED_DOMAIN', 'trayo.ai');
});
afterEach(() => {
  vi.unstubAllEnvs();
  __resetPaneKeys();
  setPaneUserResolver(null);
});

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
const config = () => ({ appId: '1', installationId: '2', privateKey: pem });

function world() {
  const db = openDb(':memory:');
  const ana = new UserStore(db).upsertSeen('ana@trayo.ai');
  const paneId = runAs({ kind: 'user', user: ana }, () => {
    const w = new WorkspaceStore(db).create({ name: 'w' });
    const t = new TabStore(db).create({ name: 't', layout: 'x', workspace_id: w.id });
    return new PaneStore(db).create({ tab_id: t.id, face: 'chat' }).id;
  });
  const mints: (Record<string, any> | null)[] = [];
  const calls: { url: string; method: string; auth: string; body: any }[] = [];
  let n = 0;
  const f = (async (url: string, init: RequestInit) => {
    const body = init.body ? JSON.parse(String(init.body)) : null;
    calls.push({
      url: String(url),
      method: init.method ?? 'GET',
      auth: String((init.headers as Record<string, string>).authorization),
      body,
    });
    if (String(url).includes('/access_tokens')) {
      mints.push(body);
      n++;
      return new Response(
        JSON.stringify({
          token: body?.permissions?.pull_requests || !body ? `ghs_full${n}` : `ghs_push${n}`,
          expires_at: new Date(Date.now() + 3.6e6).toISOString(),
        }),
        { status: 201 },
      );
    }
    if (String(url).endsWith('/repos/trayoai/api'))
      return new Response(
        JSON.stringify({ id: 77, full_name: 'trayoai/api', default_branch: 'main' }),
      );
    return new Response(JSON.stringify({ number: 1, html_url: 'https://gh/pr/1' }), {
      status: 201,
    });
  }) as never;
  const app = new Hono();
  app.use('*', teamAuth({ db }));
  app.route('/api/github', githubRoutes({ db, config, fetch: f }));
  const fromPane = { 'x-muxpad-pane': paneId, 'x-muxpad-pane-key': paneKeyFor(paneId) as string };
  return { db, app, paneId, fromPane, mints, calls };
}

describe('B3: the git credential is push-only, on one repository', () => {
  it('reviewer repro: the mint asks for contents write and nothing about PRs', async () => {
    const { app, fromPane, mints } = world();
    const res = await app.request('/api/github/credential?repo=trayoai/api', {
      headers: fromPane,
    });
    expect(res.status).toBe(200);
    // mints[0] may be the server's own token, used to resolve the repository.
    const push = mints.filter(Boolean);
    expect(push[0]).toMatchObject({
      repository_ids: [77],
      permissions: { contents: 'write', metadata: 'read' },
    });
    expect(push[0]?.permissions.pull_requests).toBeUndefined();
    expect(push[0]?.permissions.issues).toBeUndefined();
    expect(((await res.json()) as { password: string }).password).toMatch(/^ghs_push/);
  });

  it('is never the token the server opens PRs with', async () => {
    const { app, fromPane, calls } = world();
    await app.request('/api/github/pr', {
      method: 'POST',
      headers: { ...fromPane, 'content-type': 'application/json' },
      body: JSON.stringify({ repo: 'trayoai/api', head: 'fix/x', title: 't' }),
    });
    const cred = (await (
      await app.request('/api/github/credential?repo=trayoai/api', { headers: fromPane })
    ).json()) as { password: string };
    const prAuth = calls.find((c) => c.url.endsWith('/pulls'))?.auth;
    expect(prAuth).toBeDefined();
    expect(prAuth).not.toBe(`Bearer ${cred.password}`);
  });

  it('a request that names no repository, or a malformed one, is refused in team mode', async () => {
    const { app, fromPane, mints } = world();
    expect((await app.request('/api/github/credential', { headers: fromPane })).status).toBe(400);
    expect(
      (await app.request('/api/github/credential?repo=../x', { headers: fromPane })).status,
    ).toBe(400);
    expect(mints).toEqual([]);
  });
});

describe('B3: /pr never targets a branch at itself', () => {
  it('head may not be the base or the default branch', async () => {
    const { app, fromPane, calls } = world();
    const pr = (body: object) =>
      app.request('/api/github/pr', {
        method: 'POST',
        headers: { ...fromPane, 'content-type': 'application/json' },
        body: JSON.stringify({ repo: 'trayoai/api', title: 't', ...body }),
      });
    expect((await pr({ head: 'main' })).status).toBe(400);
    expect((await pr({ head: 'dev', base: 'dev' })).status).toBe(400);
    expect(calls.some((c) => c.url.endsWith('/pulls'))).toBe(false);
  });
});

describe('B6: no muxpad route reviews, approves or merges', () => {
  it('the connector never names /reviews or /merge', () => {
    const src = readFileSync(new URL('./connectors/github-app.ts', import.meta.url), 'utf8');
    expect(src).not.toMatch(/\/reviews|\/merge\b/);
  });
});
