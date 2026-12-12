import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { peersRoutes } from '../routes/peers.js';
import { AgentSessionStore } from '../store/AgentSessionStore.js';
import { PaneStore } from '../store/PaneStore.js';
import { TabStore } from '../store/TabStore.js';
import { WorkspaceStore } from '../store/WorkspaceStore.js';
import { openDb } from '../store/db.js';
import { UserStore } from '../team/UserStore.js';
import { runAs } from '../team/actor.js';
import { createFederationApp } from './listener.js';
import { mountFederationReads } from './scope.js';

afterEach(() => vi.unstubAllEnvs());

/**
 * A team instance with three people and every visibility case:
 *   ana (member), bo (member), boss (admin by MUXPAD_ADMINS).
 */
function team() {
  const dataDir = mkdtempSync(join(tmpdir(), 'muxpad-fed-'));
  vi.stubEnv('MUXPAD_AUTH_MODE', 'tailscale');
  vi.stubEnv('MUXPAD_HOST', '127.0.0.1');
  vi.stubEnv('MUXPAD_ADMINS', 'boss@example.com');
  vi.stubEnv('MUXPAD_DATA_DIR', dataDir);
  const db = openDb(':memory:');
  const users = new UserStore(db);
  const ana = users.upsertSeen('ana@example.com');
  const bo = users.upsertSeen('bo@example.com');
  const boss = users.upsertSeen('boss@example.com', { admin: true });
  const tabs = new TabStore(db);
  const panes = new PaneStore(db);
  const sessions = new AgentSessionStore(db);

  const make = (
    who: typeof ana | null,
    name: string,
    opts: { ws: string; priv?: boolean; agent?: boolean; sid?: string },
  ) => {
    const create = () => {
      const t = tabs.create({ name, layout: 'x' as never, workspace_id: opts.ws });
      const p = panes.create({ tab_id: t.id, face: opts.agent === false ? 'terminal' : 'chat' });
      if (opts.agent !== false)
        sessions.register({ pane_id: p.id, assistant: 'codex', session_id: opts.sid ?? null });
      return t;
    };
    const t = who ? runAs({ kind: 'user', user: who }, create) : create();
    if (opts.priv) db.prepare("UPDATE tabs SET visibility = 'private' WHERE id = ?").run(t.id);
    return t.id;
  };

  const shared = runAs({ kind: 'user', user: ana }, () =>
    new WorkspaceStore(db).create({ name: 'Shared' }),
  ).id;
  const boPrivWs = runAs({ kind: 'user', user: bo }, () =>
    new WorkspaceStore(db).create({ name: 'Bo private' }),
  ).id;
  db.prepare("UPDATE workspaces SET visibility = 'private' WHERE id = ?").run(boPrivWs);

  const ids = {
    anaTeam: make(ana, 'ana-team', { ws: shared, sid: 'sid-ana-team' }),
    anaPriv: make(ana, 'ana-private', { ws: shared, priv: true }),
    boTeam: make(bo, 'bo-team', { ws: shared, sid: 'sid-bo-team' }),
    boPriv: make(bo, 'bo-private', { ws: shared, priv: true, sid: 'sid-bo-priv' }),
    boInPrivWs: make(bo, 'bo-in-private-ws', { ws: boPrivWs }),
    bossPriv: make(boss, 'boss-private', { ws: shared, priv: true }),
    unowned: make(null, 'install-chat', { ws: shared }),
    boTerminal: make(bo, 'bo-terminal', { ws: shared, agent: false }),
    anaRetired: make(ana, 'ana-retired', { ws: shared }),
  };
  db.prepare('UPDATE tabs SET retired_at = 1 WHERE id = ?').run(ids.anaRetired);

  // Transcripts (codex: muxpad's own normalized log under the data dir).
  const tdir = join(dataDir, 'agent-transcripts');
  mkdirSync(tdir, { recursive: true });
  const line = (text: string) => `${JSON.stringify({ kind: 'user', id: text, ts: 1, text })}\n`;
  writeFileSync(join(tdir, 'sid-bo-team.jsonl'), line('hello from bo'));
  writeFileSync(join(tdir, 'sid-bo-priv.jsonl'), line('bo secret'));
  writeFileSync(join(tdir, 'sid-ana-team.jsonl'), line('hello from ana'));

  let caller = 'ana@example.com';
  const app = createFederationApp({
    db,
    whois: async () => ({ ok: true, login: caller }),
    remoteOf: () => ({ address: '100.64.0.7', port: 40000 }),
    routes: mountFederationReads(db),
  });
  const as = (login: string) => {
    caller = login;
  };
  const list = async (login: string, scope?: string) => {
    as(login);
    const res = await app.request(`/federation/v1/chats${scope ? `?scope=${scope}` : ''}`);
    const body = (await res.json()) as { chats: { name: string }[] };
    return { status: res.status, names: body.chats?.map((c) => c.name).sort(), raw: body };
  };
  return { db, app, ids, list, as, users, boss };
}

const NEVER_FOR_ANA = ['bo-private', 'bo-in-private-ws', 'boss-private'];

describe('the default view: my chats, filtered on the team instance', () => {
  it('a member gets their own chats, private ones included, and nothing else', async () => {
    const { list } = team();
    expect((await list('ana@example.com')).names).toEqual(['ana-private', 'ana-team']);
  });

  it("an admin gets the SAME default as a member — not everyone's chats", async () => {
    const { list, users, boss } = team();
    const asAdmin = await list('boss@example.com');
    expect(asAdmin.names).toEqual(['boss-private']);
    // Demote and ask again: identical. The role is not a lens here.
    users.setRole(boss.id, 'member');
    vi.stubEnv('MUXPAD_ADMINS', '');
    expect((await list('boss@example.com')).names).toEqual(asAdmin.names);
  });
});

describe('the widen switch', () => {
  it('widens to what a member may watch — and changes the answer', async () => {
    const { list } = team();
    const mine = await list('ana@example.com', 'mine');
    const wide = await list('ana@example.com', 'team');
    expect(wide.names).toEqual(['ana-private', 'ana-team', 'bo-team', 'install-chat']);
    expect(wide.names).not.toEqual(mine.names);
  });

  it('a private chat of another user never crosses, in any scope, even to an admin', async () => {
    const { list, ids } = team();
    for (const login of ['ana@example.com', 'boss@example.com'])
      for (const scope of ['mine', 'team']) {
        const r = await list(login, scope);
        const text = JSON.stringify(r.raw);
        for (const n of login === 'ana@example.com'
          ? NEVER_FOR_ANA
          : ['ana-private', 'bo-private', 'bo-in-private-ws'])
          expect(text).not.toContain(n);
        for (const id of [ids.boPriv, ids.boInPrivWs]) expect(text).not.toContain(id);
      }
  });

  it('the owner of a private workspace still sees their own chats in it', async () => {
    const { list } = team();
    expect((await list('bo@example.com')).names).toEqual([
      'bo-in-private-ws',
      'bo-private',
      'bo-team',
    ]);
  });

  it('terminals and retired chats are not listed; a junk scope is refused', async () => {
    const { list } = team();
    const all = (await list('ana@example.com', 'team')).names ?? [];
    expect(all).not.toContain('bo-terminal');
    expect(all).not.toContain('ana-retired');
    expect((await list('ana@example.com', 'everyone')).status).toBe(400);
  });
});

describe('opening a chat', () => {
  it('returns a watchable chat with its history', async () => {
    const { app, ids, as } = team();
    as('ana@example.com');
    const res = await app.request(`/federation/v1/chats/${ids.boTeam}/events`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      chat: { name: string; mine: boolean; owner: string };
      events: { text: string }[];
    };
    expect(body.chat).toMatchObject({ name: 'bo-team', mine: false, owner: 'bo@example.com' });
    // Where it opens in the team app, so the reader can link to THIS chat.
    expect((body.chat as unknown as { path: string }).path).toMatch(/^\/w\/[^/]+\/t\/[^/]+$/);
    expect(body.events.map((e) => e.text)).toEqual(['hello from bo']);
  });

  it("another person's private chat: a member gets 404, an admin what the team app shows an admin", async () => {
    const { app, ids, as } = team();
    as('ana@example.com');
    const res = await app.request(`/federation/v1/chats/${ids.boPriv}/events`);
    expect(res.status).toBe(404);
    expect(await res.text()).not.toContain('bo secret');
    // The team app's own rule for an admin (canSeeTab): they see it there, so here.
    as('boss@example.com');
    expect((await app.request(`/federation/v1/chats/${ids.boPriv}/events`)).status).toBe(200);
  });

  it('a retired chat and a junk id are 404; a tab with no agent opens empty', async () => {
    const { app, ids, as } = team();
    as('bo@example.com');
    for (const id of [ids.anaRetired, 'no-such', '..%2f..'])
      expect((await app.request(`/federation/v1/chats/${id}/events`)).status).toBe(404);
    const term = await app.request(`/federation/v1/chats/${ids.boTerminal}/events`);
    expect(term.status).toBe(200);
    expect(((await term.json()) as { events: unknown[] }).events).toEqual([]);
  });
});

describe('the personal side relays, it does not trim', () => {
  it('/api/peers/:id/chats is exactly what the peer decided', async () => {
    const { app } = team();
    const dataDir = mkdtempSync(join(tmpdir(), 'muxpad-mac-'));
    writeFileSync(
      join(dataDir, 'peers.json'),
      JSON.stringify({ peers: [{ id: 'team', label: 'Team', url: 'http://100.64.0.10:7830' }] }),
    );
    const urls: string[] = [];
    const f = (async (u: string) => {
      urls.push(u);
      return app.request(new URL(u).pathname + new URL(u).search);
    }) as unknown as typeof fetch;
    const mac = new Hono().route('/api/peers', peersRoutes({ dataDir, fetch: f }));
    const viaMac = await (await mac.request('/api/peers/team/chats?scope=team')).json();
    const direct = await (await app.request('/federation/v1/chats?scope=team')).json();
    expect(viaMac).toEqual(direct);
    expect(urls).toEqual(['http://100.64.0.10:7830/federation/v1/chats?scope=team']);
    expect((await mac.request('/api/peers/team/chats?scope=all')).status).toBe(400);
  });
});
