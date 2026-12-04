import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __resetPaneKeys, initPaneKeys, paneKeyFor } from '../pane-key.js';
import { ChatActionStore } from '../store/ChatActionStore.js';
import { PaneStore } from '../store/PaneStore.js';
import { TabStore } from '../store/TabStore.js';
import { WorkspaceStore } from '../store/WorkspaceStore.js';
import { openDb } from '../store/db.js';
import { UserStore } from './UserStore.js';
import { installPaneOwnerResolver } from './access.js';
import { runAs } from './actor.js';
import { approvalsRoutes } from './approvals.js';
import { listAudit } from './audit.js';
import { appJwt, githubRoutes } from './connectors/github-app.js';
import { slackBotRoutes } from './connectors/slack-bot.js';
import { setPaneUserResolver, teamAuth } from './identity.js';
import { TEST_PROXY_SECRET, asPerson } from './test-support.js';

/**
 * M5: the team's Slack bot and GitHub App go out with "Sent by <owner>'s
 * agent", leave a card in the chat and a line in the audit log, and need no
 * approval. Risky actions go through /api/approvals, which only a signed-in
 * owner (or an admin) can decide. Slack and GitHub are stubbed at fetch.
 */
beforeEach(() => {
  initPaneKeys(mkdtempSync(join(tmpdir(), 'muxpad-conn-')));
  installPaneOwnerResolver();
  vi.stubEnv('MUXPAD_AUTH_MODE', 'proxy');
  vi.stubEnv('MUXPAD_AUTH_PROXY_SECRET', TEST_PROXY_SECRET);
  vi.stubEnv('MUXPAD_AUTH_ALLOWED_DOMAIN', 'trayo.ai');
  vi.stubEnv('MUXPAD_ADMINS', 'boss@trayo.ai');
});
afterEach(() => {
  vi.unstubAllEnvs();
  __resetPaneKeys();
  setPaneUserResolver(null);
});

type Call = { url: string; method: string; body: Record<string, unknown> | null; auth: string };

function stubFetch(answer: (c: Call) => unknown) {
  const calls: Call[] = [];
  const f = (async (input: URL | string, init?: RequestInit) => {
    const call: Call = {
      url: String(input),
      method: init?.method ?? 'GET',
      body: init?.body ? JSON.parse(String(init.body)) : null,
      auth: String((init?.headers as Record<string, string>)?.authorization ?? ''),
    };
    calls.push(call);
    const out = answer(call) as { status?: number } & Record<string, unknown>;
    return new Response(JSON.stringify(out), { status: out.status ?? 200 });
  }) as typeof fetch;
  return { f, calls };
}

function world() {
  const db = openDb(':memory:');
  const users = new UserStore(db);
  const ana = users.upsertSeen('ana@trayo.ai', { name: 'Ana R' });
  const bo = users.upsertSeen('bo@trayo.ai');
  users.upsertSeen('boss@trayo.ai', { admin: true });
  const { tab, pane } = runAs({ kind: 'user', user: ana }, () => {
    const w = new WorkspaceStore(db).create({ name: 'Ana' });
    const t = new TabStore(db).create({ name: 'billing fix', layout: 'x', workspace_id: w.id });
    const p = new PaneStore(db).create({ tab_id: t.id, face: 'chat' });
    return { tab: t, pane: p };
  });
  const fromPane = {
    'x-muxpad-pane': pane.id,
    'x-muxpad-pane-key': paneKeyFor(pane.id) as string,
  };
  const as = (email: string) => asPerson(email);
  return { db, ana, bo, tab, pane, fromPane, as };
}

function mount(db: ReturnType<typeof openDb>, path: string, routes: Hono) {
  const app = new Hono();
  app.use('*', teamAuth({ db }));
  app.route(path, routes);
  return app;
}

const send = async (
  app: Hono,
  method: string,
  path: string,
  headers: Record<string, string>,
  body?: unknown,
) => {
  const res = await app.request(path, {
    method,
    headers: { ...headers, ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
};

describe('Slack bot', () => {
  it('says it is not configured, without a token', async () => {
    const { db, fromPane } = world();
    const app = mount(db, '/api/slack', slackBotRoutes({ db, token: () => null }));
    expect((await send(app, 'GET', '/api/slack/status', fromPane)).body.configured).toBe(false);
    const r = await send(app, 'POST', '/api/slack/post', fromPane, {
      channel: 'C1234567',
      text: 'x',
    });
    expect(r.status).toBe(503);
    expect(r.body.error.code).toBe('slack_not_configured');
  });

  it("posts as the bot, signed with the chat owner's name, and leaves a card and an audit line", async () => {
    const { db, pane, fromPane } = world();
    const { f, calls } = stubFetch((c) => {
      if (c.url.includes('conversations.list'))
        return { ok: true, channels: [{ id: 'C0ENG0001', name: 'eng' }] };
      if (c.url.includes('conversations.info'))
        return { ok: true, channel: { id: 'C0ENG0001', is_private: false } };
      if (c.url.includes('chat.postMessage')) return { ok: true, channel: 'C0ENG0001', ts: '17.1' };
      if (c.url.includes('chat.getPermalink')) return { ok: true, permalink: 'https://s/p1' };
      return { ok: false, error: 'unknown_method' };
    });
    const app = mount(db, '/api/slack', slackBotRoutes({ db, token: () => 'xoxb-test', fetch: f }));
    const r = await send(app, 'POST', '/api/slack/post', fromPane, {
      channel: '#eng',
      text: 'deploy done',
    });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ channel: 'C0ENG0001', ts: '17.1', permalink: 'https://s/p1' });
    const post = calls.find((c) => c.url.includes('chat.postMessage')) as Call;
    expect(post.auth).toBe('Bearer xoxb-test');
    expect(JSON.stringify(post.body)).toContain("Sent by Ana R's agent (chat: billing fix)");
    expect(post.body?.text).toBe('deploy done');
    const cards = new ChatActionStore(db).listForPane(pane.id);
    expect(cards[0]).toMatchObject({ kind: 'slack.post', state: 'sent', url: 'https://s/p1' });
    const audit = listAudit(db, {});
    expect(audit[0]).toMatchObject({ verb: 'slack.post', target: 'C0ENG0001', outcome: 'ok' });
  });

  it('explains a not_in_channel refusal and records the failure', async () => {
    const { db, pane, fromPane } = world();
    const { f } = stubFetch(() => ({ ok: false, error: 'not_in_channel' }));
    const app = mount(db, '/api/slack', slackBotRoutes({ db, token: () => 'xoxb-test', fetch: f }));
    const r = await send(app, 'POST', '/api/slack/post', fromPane, {
      channel: 'C0ENG0001',
      text: 'hi',
    });
    expect(r.status).toBe(502);
    expect(r.body.error.message).toMatch(/invite/);
    expect(new ChatActionStore(db).listForPane(pane.id)[0]?.state).toBe('failed');
    expect(listAudit(db, {})[0]).toMatchObject({ verb: 'slack.post', outcome: 'failed' });
  });
});

describe('GitHub App', () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
  const cfg = () => ({ appId: '123', installationId: '456', privateKey: pem });

  it('signs an RS256 app JWT with the app id as issuer', () => {
    const jwt = appJwt({ appId: '123', privateKey: pem }, 1_700_000_000_000);
    const [h, p] = jwt
      .split('.')
      .slice(0, 2)
      .map((s) => JSON.parse(Buffer.from(s, 'base64url').toString()));
    expect(h).toMatchObject({ alg: 'RS256', typ: 'JWT' });
    expect(p.iss).toBe('123');
    expect(p.exp - p.iat).toBeLessThanOrEqual(660);
  });

  it('opens a PR with the attribution in its body and never merges', async () => {
    const { db, pane, fromPane } = world();
    const { f, calls } = stubFetch((c) => {
      if (c.url.endsWith('/access_tokens'))
        return { token: 'ghs_x', expires_at: new Date(Date.now() + 3_600_000).toISOString() };
      if (c.url.endsWith('/repos/trayoai/api')) return { default_branch: 'main' };
      if (c.url.endsWith('/pulls'))
        return { number: 7, html_url: 'https://github.com/trayoai/api/pull/7' };
      return { status: 404, message: 'nope' };
    });
    const app = mount(db, '/api/github', githubRoutes({ db, config: cfg, fetch: f }));
    const r = await send(app, 'POST', '/api/github/pr', fromPane, {
      repo: 'trayoai/api',
      head: 'fix/billing',
      title: 'Fix billing',
      body: 'Why.',
    });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ number: 7 });
    const pr = calls.find((c) => c.url.endsWith('/pulls')) as Call;
    expect(pr.auth).toBe('Bearer ghs_x');
    expect(pr.body).toMatchObject({ base: 'main', head: 'fix/billing', draft: false });
    expect(String(pr.body?.body)).toContain("Sent by Ana R's agent (chat: billing fix)");
    expect(calls.some((c) => c.url.includes('/merge'))).toBe(false);
    expect(new ChatActionStore(db).listForPane(pane.id)[0]?.kind).toBe('github.pr');
    expect(listAudit(db, {})[0]).toMatchObject({ verb: 'github.pr', target: 'trayoai/api#7' });
  });

  it('serves a git credential to a pane, never to a person in a browser', async () => {
    const { db, fromPane, as } = world();
    const { f } = stubFetch(() => ({
      token: 'ghs_y',
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      // the installation's answer for GET /repos/trayoai/api (review R3, F4)
      id: 7,
      full_name: 'trayoai/api',
    }));
    const app = mount(db, '/api/github', githubRoutes({ db, config: cfg, fetch: f }));
    const ok = await send(app, 'GET', '/api/github/credential?repo=trayoai/api', fromPane);
    expect(ok.body).toMatchObject({ username: 'x-access-token', password: 'ghs_y' });
    const no = await send(
      app,
      'GET',
      '/api/github/credential?repo=trayoai/api',
      as('ana@trayo.ai'),
    );
    expect(no.status).toBe(403);
  });

  it('refuses a malformed repo before calling GitHub', async () => {
    const { db, fromPane } = world();
    const { f, calls } = stubFetch(() => ({}));
    const app = mount(db, '/api/github', githubRoutes({ db, config: cfg, fetch: f }));
    const r = await send(app, 'POST', '/api/github/pr', fromPane, {
      repo: '../etc',
      head: 'x',
      title: 't',
    });
    expect(r.status).toBe(400);
    expect(calls).toHaveLength(0);
  });
});

describe('approvals for risky actions', () => {
  it('only the owner (or an admin), signed in as a person, can decide', async () => {
    const { db, ana, fromPane, as } = world();
    const app = mount(db, '/api/approvals', approvalsRoutes({ db }));
    const req = await send(app, 'POST', '/api/approvals', fromPane, {
      summary: 'deploy api to prod',
    });
    expect(req.status).toBe(201);
    expect(req.body).toMatchObject({ state: 'pending', owner_id: ana.id });
    const id = req.body.id as string;

    // The agent cannot approve its own request.
    expect(
      (await send(app, 'POST', `/api/approvals/${id}/decide`, fromPane, { approve: true })).status,
    ).toBe(403);
    // A teammate who can see the chat still cannot decide.
    expect(
      (await send(app, 'POST', `/api/approvals/${id}/decide`, as('bo@trayo.ai'), { approve: true }))
        .status,
    ).toBe(403);
    // The owner can.
    const ok = await send(app, 'POST', `/api/approvals/${id}/decide`, as('ana@trayo.ai'), {
      approve: true,
    });
    expect(ok.body).toMatchObject({ state: 'approved', decided_by: ana.id });
    // And only once.
    expect(
      (
        await send(app, 'POST', `/api/approvals/${id}/decide`, as('boss@trayo.ai'), {
          approve: false,
        })
      ).status,
    ).toBe(409);
    expect((await send(app, 'GET', `/api/approvals/${id}`, fromPane)).body.state).toBe('approved');
    expect(listAudit(db, {}).map((r) => r.verb)).toEqual(
      expect.arrayContaining(['approval.request', 'approval.approved']),
    );
  });

  it('an admin can deny', async () => {
    const { db, fromPane, as } = world();
    const app = mount(db, '/api/approvals', approvalsRoutes({ db }));
    const id = (await send(app, 'POST', '/api/approvals', fromPane, { summary: 'drop table' })).body
      .id as string;
    const r = await send(app, 'POST', `/api/approvals/${id}/decide`, as('boss@trayo.ai'), {
      approve: false,
      note: 'no',
    });
    expect(r.body).toMatchObject({ state: 'denied', note: 'no' });
  });
});

describe('audit log', () => {
  it('is append-only', () => {
    const { db } = world();
    db.prepare(
      "INSERT INTO audit_log (at, actor_kind, verb, target, outcome) VALUES (1, 'system', 'x', 'y', 'ok')",
    ).run();
    expect(() => db.prepare("UPDATE audit_log SET verb = 'z'").run()).toThrow();
    expect(() => db.prepare('DELETE FROM audit_log').run()).toThrow();
  });
});
