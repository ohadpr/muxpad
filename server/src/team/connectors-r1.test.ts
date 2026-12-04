import { createHash, generateKeyPairSync } from 'node:crypto';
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
import { auditMutations, auditRuleFor } from './audit-hooks.js';
import { listAudit } from './audit.js';
import { appJwt, githubRoutes } from './connectors/github-app.js';
import { slackBotRoutes } from './connectors/slack-bot.js';
import { setPaneUserResolver, teamAuth } from './identity.js';
import { TEST_PROXY_SECRET, asPerson } from './test-support.js';

/**
 * REVIEW R1 regressions for the connectors and approvals (C4–C11, A10, A13),
 * on the same fixture as connectors.test.ts.
 *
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

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
const ghCfg = () => ({ appId: '123', installationId: '456', privateKey: pem });
const token = () => ({
  token: 'ghs_x',
  expires_at: new Date(Date.now() + 3_600_000).toISOString(),
});

describe('C5: concurrent decisions have exactly one winner', () => {
  it('owner approves while an admin denies: one 200, one 409, one decision on record', async () => {
    const { db, fromPane, as } = world();
    const app = mount(db, '/api/approvals', approvalsRoutes({ db }));
    const id = (await send(app, 'POST', '/api/approvals', fromPane, { summary: 'deploy' })).body
      .id as string;
    const [a, b] = await Promise.all([
      send(app, 'POST', `/api/approvals/${id}/decide`, as('ana@trayo.ai'), { approve: true }),
      send(app, 'POST', `/api/approvals/${id}/decide`, as('boss@trayo.ai'), { approve: false }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const winner = a.status === 200 ? a : b;
    const stored = db.prepare('SELECT state FROM approvals WHERE id = ?').get(id) as {
      state: string;
    };
    expect(stored.state).toBe(winner.body.state);
    const decisions = listAudit(db, {}).filter((r) => /^approval\.(approved|denied)$/.test(r.verb));
    expect(decisions).toHaveLength(1);
  });

  it('a malformed decision is a 400, not a denial', async () => {
    const { db, fromPane, as } = world();
    const app = mount(db, '/api/approvals', approvalsRoutes({ db }));
    const id = (await send(app, 'POST', '/api/approvals', fromPane, { summary: 'x' })).body
      .id as string;
    const r = await send(app, 'POST', `/api/approvals/${id}/decide`, as('ana@trayo.ai'), {});
    expect(r.status).toBe(400);
    expect((db.prepare('SELECT state FROM approvals').get() as { state: string }).state).toBe(
      'pending',
    );
  });
});

describe('C7: the deadline holds for the decision itself', () => {
  it('at exactly 24h, a decision with no read in between is refused and the row expires', async () => {
    const { db, fromPane, as } = world();
    const app = mount(db, '/api/approvals', approvalsRoutes({ db }));
    const id = (await send(app, 'POST', '/api/approvals', fromPane, { summary: 'x' })).body
      .id as string;
    db.prepare('UPDATE approvals SET created_at = ? WHERE id = ?').run(
      Date.now() - 24 * 60 * 60_000,
      id,
    );
    const r = await send(app, 'POST', `/api/approvals/${id}/decide`, as('ana@trayo.ai'), {
      approve: true,
    });
    expect(r.status).toBe(409);
    expect((db.prepare('SELECT state FROM approvals').get() as { state: string }).state).toBe(
      'expired',
    );
  });
});

describe('C6: a deleted private chat’s approvals stay private', () => {
  it('a teammate sees it neither before nor after the chat is deleted', async () => {
    const { db, fromPane, as, tab } = world();
    const app = mount(db, '/api/approvals', approvalsRoutes({ db }));
    db.prepare("UPDATE tabs SET visibility = 'private' WHERE id = ?").run(tab.id);
    const id = (await send(app, 'POST', '/api/approvals', fromPane, { summary: 'MARKER-42' })).body
      .id as string;
    const look = async () => ({
      list: JSON.stringify((await send(app, 'GET', '/api/approvals', as('bo@trayo.ai'))).body),
      one: (await send(app, 'GET', `/api/approvals/${id}`, as('bo@trayo.ai'))).status,
    });
    expect(await look()).toEqual({ list: expect.not.stringContaining('MARKER-42'), one: 404 });
    db.prepare('DELETE FROM tabs WHERE id = ?').run(tab.id);
    expect(await look()).toEqual({ list: expect.not.stringContaining('MARKER-42'), one: 404 });
    // …and the person it was filed against still has it.
    expect((await send(app, 'GET', `/api/approvals/${id}`, as('ana@trayo.ai'))).status).toBe(200);
  });
});

describe('C8: nobody to ask, no request; a legacy unowned one is an admin’s', () => {
  it('a person or the install cannot file one in team mode', async () => {
    const { db, as } = world();
    const app = mount(db, '/api/approvals', approvalsRoutes({ db }));
    const r = await send(app, 'POST', '/api/approvals', as('ana@trayo.ai'), { summary: 'x' });
    expect(r.status).toBe(403);
    expect(db.prepare('SELECT COUNT(*) AS n FROM approvals').get()).toEqual({ n: 0 });
  });

  it('a member cannot decide a legacy request with no owner', async () => {
    const { db, as } = world();
    const app = mount(db, '/api/approvals', approvalsRoutes({ db }));
    db.prepare(
      "INSERT INTO approvals (id, summary, state, created_at) VALUES ('01LEGACY', 'old', 'pending', ?)",
    ).run(Date.now());
    const r = await send(app, 'POST', '/api/approvals/01LEGACY/decide', as('bo@trayo.ai'), {
      approve: true,
    });
    expect(r.status).not.toBe(200);
    const ok = await send(app, 'POST', '/api/approvals/01LEGACY/decide', as('boss@trayo.ai'), {
      approve: true,
    });
    expect(ok.status).toBe(200);
  });
});

describe('C9: refusals and upstream failures are on record', () => {
  it('a forbidden decision leaves a refused line', async () => {
    const { db, fromPane } = world();
    const app = mount(db, '/api/approvals', approvalsRoutes({ db }));
    const id = (await send(app, 'POST', '/api/approvals', fromPane, { summary: 'x' })).body
      .id as string;
    await send(app, 'POST', `/api/approvals/${id}/decide`, fromPane, { approve: true });
    expect(listAudit(db, {})[0]).toMatchObject({ verb: 'approval.decide', outcome: 'refused' });
  });

  it('a GitHub comment rejected upstream leaves a failed card and audit line', async () => {
    const { db, pane, fromPane } = world();
    const { f } = stubFetch((c) =>
      c.url.includes('access_tokens') ? token() : { status: 422, message: 'nope' },
    );
    const app = mount(db, '/api/github', githubRoutes({ db, config: ghCfg, fetch: f }));
    const r = await send(app, 'POST', '/api/github/comment', fromPane, {
      repo: 'trayoai/api',
      number: 7,
      body: 'hi',
    });
    expect(r.status).toBe(502);
    expect(new ChatActionStore(db).listForPane(pane.id)[0]?.state).toBe('failed');
    expect(listAudit(db, {})[0]).toMatchObject({ verb: 'github.comment', outcome: 'failed' });
  });

  it('a failed Slack reaction is on record', async () => {
    const { db, fromPane } = world();
    const { f } = stubFetch(() => ({ ok: false, error: 'invalid_name' }));
    const app = mount(db, '/api/slack', slackBotRoutes({ db, token: () => 'xoxb-t', fetch: f }));
    await send(app, 'POST', '/api/slack/react', fromPane, {
      channel: 'C0ENG0001',
      ts: '1.2',
      emoji: 'x',
    });
    expect(listAudit(db, {})[0]).toMatchObject({ verb: 'slack.react', outcome: 'failed' });
  });
});

describe('C4: the issue number cannot steer the API path', () => {
  it('rejects every non-integer before calling GitHub; builds the exact path for a real one', async () => {
    const { db, fromPane } = world();
    const { f, calls } = stubFetch((c) =>
      c.url.includes('access_tokens') ? token() : { html_url: 'https://gh/c/1' },
    );
    const app = mount(db, '/api/github', githubRoutes({ db, config: ghCfg, fetch: f }));
    for (const number of ['7/../../../orgs/x', '7?x=1', 1.5, -3, 0, '7', Number.MAX_VALUE]) {
      const r = await send(app, 'POST', '/api/github/comment', fromPane, {
        repo: 'trayoai/api',
        number,
        body: 'b',
      });
      expect(r.status, String(number)).toBe(400);
    }
    expect(calls).toHaveLength(0);
    await send(app, 'POST', '/api/github/comment', fromPane, {
      repo: 'trayoai/api',
      number: 7,
      body: 'b',
    });
    const u = new URL(calls.at(-1)?.url as string);
    expect(u.pathname).toBe('/repos/trayoai/api/issues/7/comments');
    expect(u.search + u.hash).toBe('');
  });
});

describe('C10: every page of Slack channels', () => {
  it('follows the cursor', async () => {
    const { db, fromPane } = world();
    const { f } = stubFetch((c) =>
      c.url.includes('cursor=p2')
        ? { ok: true, channels: [{ id: 'C0TWO0002', name: 'two', is_member: true }] }
        : {
            ok: true,
            channels: [{ id: 'C0ONE0001', name: 'one', is_member: true }],
            response_metadata: { next_cursor: 'p2' },
          },
    );
    const app = mount(db, '/api/slack', slackBotRoutes({ db, token: () => 'xoxb-t', fetch: f }));
    const r = await send(app, 'GET', '/api/slack/channels', fromPane);
    expect(r.body.channels.map((c: { id: string }) => c.id)).toEqual(['C0ONE0001', 'C0TWO0002']);
  });
});

describe('C11: a person is not their agent', () => {
  it('a direct post by a person is signed as that person', async () => {
    const { db, as } = world();
    const { f, calls } = stubFetch((c) =>
      c.url.includes('conversations.info')
        ? { ok: true, channel: { id: 'C0ENG0001', is_private: false } }
        : c.url.includes('chat.postMessage')
          ? { ok: true, channel: 'C0ENG0001', ts: '1' }
          : { ok: true, permalink: 'x' },
    );
    const app = mount(db, '/api/slack', slackBotRoutes({ db, token: () => 'xoxb-t', fetch: f }));
    await send(app, 'POST', '/api/slack/post', as('ana@trayo.ai'), {
      channel: 'C0ENG0001',
      text: 'hi',
    });
    const post = JSON.stringify(calls.find((c) => c.url.includes('chat.postMessage'))?.body);
    expect(post).toContain('Sent by Ana R via team-muxpad');
    expect(post).not.toContain("Ana R's agent");
  });
});

describe('A10/A13: the audit hooks name the real routes and count bytes', () => {
  it('covers the agent-session send/stop the CLI uses', () => {
    expect(auditRuleFor('POST', '/api/agent-sessions/p1/send')?.verb).toBe('pane.send');
    expect(auditRuleFor('POST', '/api/agent-sessions/p1/stop')?.verb).toBe('pane.stop');
  });

  it('a 200 carrying ok:false is a refusal; sizes are UTF-8 bytes of what was received', async () => {
    const { db, as } = world();
    const app = new Hono();
    app.use('*', teamAuth({ db }));
    app.use('/api/*', auditMutations({ db }));
    app.post('/api/crons/:ref/run', (c) => c.json({ ok: false, outcome: 'error' }));
    const raw = Buffer.from(JSON.stringify({ text: '🧪' }), 'utf8');
    await app.request('/api/crons/c1/run', {
      method: 'POST',
      headers: { ...as('ana@trayo.ai'), 'content-type': 'application/json' },
      body: raw,
    });
    const row = listAudit(db, {})[0];
    expect(row).toMatchObject({ verb: 'cron.run', outcome: 'refused' });
    const detail = JSON.parse(row?.detail ?? '{}');
    expect(detail.body.bytes).toBe(raw.length);
    expect(detail.body.sha256).toBe(createHash('sha256').update(raw).digest('hex'));
  });
});
