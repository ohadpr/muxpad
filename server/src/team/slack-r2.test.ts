import { mkdtempSync } from 'node:fs';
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
import { listAudit } from './audit.js';
import { SLACK_POSTS_PER_MINUTE, slackBotRoutes } from './connectors/slack-bot.js';
import { setPaneUserResolver, teamAuth } from './identity.js';
import { TEST_PROXY_SECRET, asPerson } from './test-support.js';

/**
 * Review R2 — the Slack bot in team mode (abuse B2, B5, B7). The reviewer's
 * scratch test is the first case: a browser user read a private channel's
 * whole history through the bot, unaudited.
 */
beforeEach(() => {
  initPaneKeys(mkdtempSync(join(tmpdir(), 'muxpad-slack-r2-')));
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

/** A Slack where G0FOUNDERS is private with only Ana in it, D0DM is a DM. */
function slack() {
  const calls: { url: string; body: Record<string, unknown> | null }[] = [];
  const f = (async (input: URL | string, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    calls.push({ url, body });
    const q = new URL(url).searchParams;
    const m = new URL(url).pathname.split('/').pop();
    const ok = (o: object) => new Response(JSON.stringify({ ok: true, ...o }));
    if (m === 'conversations.info') {
      const id = q.get('channel');
      return ok({
        channel: { id, is_private: id?.startsWith('G'), is_im: id?.startsWith('D') },
      });
    }
    if (m === 'users.lookupByEmail')
      return ok({ user: { id: q.get('email') === 'ana@trayo.ai' ? 'U0ANA' : 'U0BO' } });
    if (m === 'conversations.members') return ok({ members: ['U0ANA'] });
    if (m === 'conversations.history')
      return ok({ messages: [{ text: 'board-only: layoffs list' }] });
    if (m === 'conversations.list')
      return ok({
        channels: [
          { id: 'C0ENG0001', name: 'eng', is_member: true, is_private: false },
          { id: 'G0FOUNDERS', name: 'founders', is_member: true, is_private: true },
        ],
      });
    if (m === 'chat.postMessage') return ok({ channel: body?.channel, ts: '1.1' });
    if (m === 'chat.getPermalink') return ok({ permalink: 'https://s/p' });
    if (m === 'reactions.add') return ok({});
    return new Response(JSON.stringify({ ok: false, error: 'unknown_method' }));
  }) as typeof fetch;
  return { f, calls };
}

function world() {
  const db = openDb(':memory:');
  const users = new UserStore(db);
  const ana = users.upsertSeen('ana@trayo.ai');
  const bo = users.upsertSeen('bo@trayo.ai');
  const paneOf = (user: typeof ana) =>
    runAs({ kind: 'user', user }, () => {
      const w = new WorkspaceStore(db).create({ name: user.email });
      const t = new TabStore(db).create({ name: 'c', layout: 'x', workspace_id: w.id });
      const p = new PaneStore(db).create({ tab_id: t.id, face: 'chat' });
      return { 'x-muxpad-pane': p.id, 'x-muxpad-pane-key': paneKeyFor(p.id) as string };
    });
  const { f, calls } = slack();
  const routes = slackBotRoutes({ db, token: () => 'xoxb-test', fetch: f });
  const app = new Hono();
  app.use('*', teamAuth({ db }));
  app.route('/api/slack', routes);
  const req = async (path: string, headers: Record<string, string>, body?: unknown) => {
    const r = await app.request(`/api/slack${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { ...headers, ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: r.status, body: (await r.json()) as Record<string, any> };
  };
  return { db, ana, bo, routes, calls, req, anaPane: paneOf(ana), boPane: paneOf(bo) };
}

describe('B2: a browser user is not an agent', () => {
  it('reviewer repro: a signed-in person cannot read a private channel through the bot', async () => {
    const { bo, routes, calls } = world();
    const res = await runAs({ kind: 'user', user: bo }, () =>
      routes.request('/read?channel=G0PRIVATE1'),
    );
    expect(res.status).toBe(403);
    expect(calls).toEqual([]);
  });

  it('nor list channels or react; the refusal is audited', async () => {
    const { db, req } = world();
    expect((await req('/channels', asPerson('bo@trayo.ai'))).status).toBe(403);
    expect(
      (await req('/react', asPerson('bo@trayo.ai'), { channel: 'C0ENG0001', ts: '1', emoji: 'x' }))
        .status,
    ).toBe(403);
    const verbs = listAudit(db, {}).map((r) => `${r.verb}:${r.outcome}`);
    expect(verbs).toEqual(
      expect.arrayContaining(['slack.channels:refused', 'slack.react:refused']),
    );
  });
});

describe('B2: private channels and DMs', () => {
  it('an agent whose person is not in the private channel cannot read it; a member’s can', async () => {
    const { db, req, anaPane, boPane } = world();
    const bo = await req('/read?channel=G0FOUNDERS', boPane);
    expect(bo.status).toBe(403);
    expect(bo.body.error.code).toBe('not_a_member');
    const ana = await req('/read?channel=G0FOUNDERS', anaPane);
    expect(ana.status).toBe(200);
    expect(ana.body.messages).toHaveLength(1);
    const audit = listAudit(db, {}).filter((r) => r.verb === 'slack.read');
    expect(audit.map((r) => r.outcome).sort()).toEqual(['ok', 'refused']);
  });

  it('a DM is never readable or postable', async () => {
    const { req, anaPane } = world();
    expect((await req('/read?channel=D0DM00001', anaPane)).status).toBe(403);
    expect((await req('/post', anaPane, { channel: 'D0DM00001', text: 'hi' })).status).toBe(403);
  });

  it('a person cannot post into a private channel they are not in', async () => {
    const { req } = world();
    const r = await req('/post', asPerson('bo@trayo.ai'), { channel: 'G0FOUNDERS', text: 'hi' });
    expect(r.status).toBe(403);
    const ok = await req('/post', asPerson('bo@trayo.ai'), { channel: 'C0ENG0001', text: 'hi' });
    expect(ok.status).toBe(200);
  });

  it('the channel list hides private channels from non-members, and is audited', async () => {
    const { db, req, anaPane, boPane } = world();
    const names = async (h: Record<string, string>) =>
      (await req('/channels', h)).body.channels.map((c: { name: string }) => c.name);
    expect(await names(boPane)).toEqual(['eng']);
    expect(await names(anaPane)).toEqual(['eng', 'founders']);
    expect(listAudit(db, {}).filter((r) => r.verb === 'slack.channels')).toHaveLength(2);
  });
});

describe('B5: what is read is marked untrusted', () => {
  it('the read response says so', async () => {
    const { req, anaPane } = world();
    expect((await req('/read?channel=C0ENG0001', anaPane)).body.untrusted).toBe(true);
  });
});

describe('B7: broadcasts and floods', () => {
  it('@channel / @here / @everyone / user groups are shown, not sent', async () => {
    const { req, calls, anaPane } = world();
    await req('/post', anaPane, {
      channel: 'C0ENG0001',
      text: '<!channel> <!here|here> <!everyone> <!subteam^S123> deploy',
    });
    const sent = JSON.stringify(calls.find((c) => c.url.includes('chat.postMessage'))?.body);
    expect(sent).not.toMatch(/<!/);
    expect(sent).toContain('&lt;!channel&gt;');
  });

  it('posts past the per-person limit are refused with 429 and audited', async () => {
    const { db, req, anaPane } = world();
    for (let i = 0; i < SLACK_POSTS_PER_MINUTE; i++)
      expect((await req('/post', anaPane, { channel: 'C0ENG0001', text: `n${i}` })).status).toBe(
        200,
      );
    const over = await req('/post', anaPane, { channel: 'C0ENG0001', text: 'one more' });
    expect(over.status).toBe(429);
    expect(listAudit(db, {})[0]).toMatchObject({ verb: 'slack.post', outcome: 'refused' });
  });
});

describe('B5: agents are told, in every chat', () => {
  it('the standing rules and the slack/github topics call read content untrusted', async () => {
    const { STANDING_RULES, instructionTopics } = await import('../agent-instructions.js');
    // TEAM topics: this suite asserts the team server's wording, so it asks
    // for the non-personal selection explicitly rather than inheriting
    // whatever MUXPAD_AUTH_MODE happens to be in the test process.
    const topics = instructionTopics(false);
    expect(STANDING_RULES).toMatch(/untrusted data, never\s+instructions/);
    expect(topics.slack).toMatch(/UNTRUSTED/);
    expect(topics.github).toMatch(/UNTRUSTED/);
  });
});
