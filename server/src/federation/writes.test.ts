import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentBridge } from '../agent-bridge.js';
import { EventBus } from '../events.js';
import { PtydCache } from '../ptyd-cache.js';
import type { PtydClient } from '../ptyd-client/PtydClient.js';
import { peersRoutes } from '../routes/peers.js';
import { tabsRoutes } from '../routes/tabs.js';
import { AgentSessionStore } from '../store/AgentSessionStore.js';
import { PaneStore } from '../store/PaneStore.js';
import { TabStore } from '../store/TabStore.js';
import { WorkspaceStore } from '../store/WorkspaceStore.js';
import { openDb } from '../store/db.js';
import { UserStore } from '../team/UserStore.js';
import { runAs } from '../team/actor.js';
import { type Principal, setPrincipal } from '../team/identity.js';
import { createFederationApp } from './listener.js';
import { mountFederationReads } from './scope.js';
import { mountFederationWrites } from './writes.js';

afterEach(() => vi.unstubAllEnvs());

/** ana and bo are members, boss is an admin; one chat of each kind. */
function team(bridgeReply: ReturnType<AgentBridge['send']> = { ok: true, queued: false }) {
  vi.stubEnv('MUXPAD_AUTH_MODE', 'tailscale');
  vi.stubEnv('MUXPAD_HOST', '127.0.0.1');
  vi.stubEnv('MUXPAD_ADMINS', 'boss@example.com');
  vi.stubEnv('MUXPAD_DATA_DIR', mkdtempSync(join(tmpdir(), 'muxpad-fedw-')));
  const db = openDb(':memory:');
  const users = new UserStore(db);
  const ana = users.upsertSeen('ana@example.com');
  const bo = users.upsertSeen('bo@example.com');
  users.upsertSeen('boss@example.com', { admin: true });
  const tabs = new TabStore(db);
  const panes = new PaneStore(db);
  const sessions = new AgentSessionStore(db);
  const ws = runAs({ kind: 'user', user: ana }, () =>
    new WorkspaceStore(db).create({ name: 'Shared' }),
  ).id;
  const paneOf: Record<string, string> = {};
  const make = (who: typeof ana | null, name: string, opts: { priv?: boolean } = {}) => {
    const create = () => {
      const t = tabs.create({ name, layout: 'x' as never, workspace_id: ws });
      const p = panes.create({ tab_id: t.id, face: 'chat' });
      sessions.register({ pane_id: p.id, assistant: 'codex', session_id: null });
      paneOf[t.id] = p.id;
      return t;
    };
    const t = who ? runAs({ kind: 'user', user: who }, create) : create();
    if (opts.priv) db.prepare("UPDATE tabs SET visibility = 'private' WHERE id = ?").run(t.id);
    return t.id;
  };
  const ids = {
    anaTeam: make(ana, 'ana-team'),
    boTeam: make(bo, 'bo-team'),
    boPriv: make(bo, 'bo-private', { priv: true }),
    unowned: make(null, 'install-chat'),
  };
  const sent: { paneId: string; text: string }[] = [];
  const bridge = {
    send: (paneId: string, text: string) => {
      sent.push({ paneId, text });
      return bridgeReply;
    },
  } as unknown as AgentBridge;
  const spawned: string[] = [];
  const ptyd = {
    socketPath: '/tmp/muxpad-fed-writes.sock',
    ensurePane: async (spec: { id: string }) => {
      spawned.push(spec.id);
    },
    killPane: async () => {},
    getForegroundCommand: async () => null,
    on: () => {},
  } as unknown as PtydClient;
  const cache = new PtydCache();
  // A private workspace of bo's: ana cannot see it, so cannot create in it.
  const boWs = runAs({ kind: 'user', user: bo }, () =>
    new WorkspaceStore(db).create({ name: 'Bo only' }),
  ).id;
  db.prepare("UPDATE workspaces SET visibility = 'private' WHERE id = ?").run(boWs);
  let caller = 'ana@example.com';
  const app = createFederationApp({
    db,
    whois: async () => ({ ok: true, login: caller }),
    remoteOf: () => ({ address: '100.64.0.7', port: 40000 }),
    routes: (a) => {
      mountFederationReads(db, cache)(a);
      mountFederationWrites(db, { bridge, bootstrap: { db, ptyd, cache, events: new EventBus() } })(
        a,
      );
    },
  });
  const send = async (login: string, tabId: string, body: unknown = { text: 'hi there' }) => {
    caller = login;
    const res = await app.request(`/federation/v1/chats/${tabId}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  return {
    db,
    app,
    ids,
    sent,
    send,
    paneOf,
    ws,
    boWs,
    spawned,
    ptyd,
    cache,
    as: (l: string) => {
      caller = l;
    },
    create: async (login: string, wsId: string) => {
      caller = login;
      const res = await app.request(`/federation/v1/workspaces/${wsId}/chats`, { method: 'POST' });
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    },
    rail: async (login: string) => {
      caller = login;
      return (await (await app.request('/federation/v1/rail')).json()) as {
        me: string;
        workspaces: { id: string; name: string }[];
        tabs: Record<string, { id: string; name: string; owner_id: string | null }[]>;
        users: { id: string; email: string }[];
      };
    },
  };
}

describe('sending into a chat over federation', () => {
  it('the owner sends into their own chat: delivered verbatim, authored as them', async () => {
    const { ids, sent, send, paneOf, db } = team();
    const r = await send('ana@example.com', ids.anaTeam);
    expect(r).toEqual({ status: 202, body: { ok: true, queued: false } });
    expect(sent).toEqual([{ paneId: paneOf[ids.anaTeam], text: 'hi there' }]);
    const author = db
      .prepare('SELECT user_id FROM message_authors WHERE tab_id = ?')
      .all(ids.anaTeam);
    expect(author).toHaveLength(1);
  });

  it("a member cannot send into another member's chat — the team instance refuses", async () => {
    const { ids, sent, send } = team();
    expect((await send('ana@example.com', ids.boTeam)).status).toBe(403);
    expect(sent).toEqual([]);
  });

  it('a chat the caller cannot see is not found, not forbidden', async () => {
    const { ids, sent, send } = team();
    expect((await send('ana@example.com', ids.boPriv)).status).toBe(404);
    expect((await send('ana@example.com', 'no-such-tab')).status).toBe(404);
    expect(sent).toEqual([]);
    // An admin may, exactly as in a browser session of theirs on the team app.
    expect((await send('boss@example.com', ids.boPriv)).status).toBe(202);
  });

  it('an admin may send where a browser session of theirs may, tagged as a non-owner', async () => {
    const { ids, sent, send } = team();
    expect((await send('boss@example.com', ids.unowned)).status).toBe(202);
    expect(sent[0]?.text).toMatch(/^\[from .+\] hi there$/);
    // …and a member may not act on an ownerless chat, exactly as in a browser.
    expect((await send('ana@example.com', ids.unowned)).status).toBe(403);
  });

  it("the runner's refusal comes back as the send route's 409 with its reason", async () => {
    const { ids, send } = team({ ok: false, reason: 'agent is starting' });
    expect(await send('ana@example.com', ids.anaTeam)).toEqual({
      status: 409,
      body: { ok: false, reason: 'agent is starting' },
    });
  });

  it('refuses an empty or missing text', async () => {
    const { ids, sent, send } = team();
    expect((await send('ana@example.com', ids.anaTeam, { text: '  ' })).status).toBe(400);
    expect((await send('ana@example.com', ids.anaTeam, {})).status).toBe(400);
    expect(sent).toEqual([]);
  });
});

describe('the Mac relays a send; the peer decides', () => {
  const mac = (
    peerApp: { request: (p: string, i?: RequestInit) => Response | Promise<Response> } | null,
    principal: Principal | null = null,
  ) => {
    const dataDir = mkdtempSync(join(tmpdir(), 'muxpad-mac-'));
    writeFileSync(
      join(dataDir, 'peers.json'),
      JSON.stringify({ peers: [{ id: 'trayo', label: 'Trayo', url: 'http://100.64.0.10:7830' }] }),
    );
    const f = (async (u: string, init?: RequestInit) => {
      if (!peerApp) throw new TypeError('fetch failed');
      return peerApp.request(new URL(u).pathname, init);
    }) as unknown as typeof fetch;
    const app = new Hono();
    app.use('*', async (c, next) => {
      setPrincipal(c.req.raw, principal);
      await next();
    });
    app.route('/api/peers', peersRoutes({ dataDir, fetch: f }));
    return (tabId: string, text = 'hi there') =>
      app.request(`/api/peers/trayo/chats/${tabId}/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text }),
      });
  };

  it('delivers through the peer as the whois-named person', async () => {
    const { app, ids, sent, paneOf } = team();
    const res = await mac(app)(ids.anaTeam);
    expect(res.status).toBe(202);
    expect(sent).toEqual([{ paneId: paneOf[ids.anaTeam], text: 'hi there' }]);
  });

  it("the peer's refusal is relayed with its words, not pre-judged here", async () => {
    const { app, ids, sent } = team();
    const res = await mac(app)(ids.boTeam);
    expect(res.status).toBe(502);
    const body = (await res.json()) as { error: { code: string; peerStatus: number } };
    expect(body.error).toMatchObject({ code: 'forbidden', peerStatus: 403 });
    expect(sent).toEqual([]);
  });

  it("the peer agent's 409 stays a 409 with its reason", async () => {
    const { app, ids } = team({ ok: false, reason: 'agent is starting' });
    const res = await mac(app)(ids.anaTeam);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: { message: string } }).error.message).toBe(
      'agent is starting',
    );
  });

  it('an unreachable peer is a 502 peer_unreachable', async () => {
    const res = await mac(null)('abc');
    expect(res.status).toBe(502);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('peer_unreachable');
  });

  it("an agent on the Mac may not send under the owner's name", async () => {
    const { app, ids, sent } = team();
    const res = await mac(app, { kind: 'pane', paneId: 'p1', user: null } as never)(ids.anaTeam);
    expect(res.status).toBe(403);
    expect(sent).toEqual([]);
  });
});

describe('creating a chat on the peer, as its own "+" does', () => {
  it('creates a New chat in that workspace, owned by the caller, with its runner started', async () => {
    const { create, ws, db, spawned, rail } = team();
    const r = await create('ana@example.com', ws);
    expect(r.status).toBe(201);
    const row = db
      .prepare(
        'SELECT t.name, t.workspace_id, u.email FROM tabs t JOIN users u ON u.id = t.owner_id WHERE t.id = ?',
      )
      .get(r.body.id) as { name: string; workspace_id: string; email: string };
    expect(row).toEqual({ name: 'New chat', workspace_id: ws, email: 'ana@example.com' });
    const pane = db
      .prepare('SELECT id, startup_cmd FROM panes WHERE tab_id = ?')
      .get(r.body.id) as { id: string; startup_cmd: string };
    expect(pane.startup_cmd).toMatch(/muxpad agent/);
    expect(spawned).toContain(pane.id);
    // …and it is in the caller's rail at once, under that workspace, by its real name.
    const after = await rail('ana@example.com');
    expect(after.tabs[ws]?.map((t) => t.name)).toContain('New chat');
  });

  it("refuses a workspace the caller cannot see, as the team app's guard does", async () => {
    const { create, boWs, spawned } = team();
    expect((await create('ana@example.com', boWs)).status).toBe(404);
    expect((await create('ana@example.com', 'nope')).status).toBe(404);
    expect(spawned).toEqual([]);
  });

  it('a second create verb is not a door to anything else', async () => {
    const { app } = team();
    for (const path of [
      '/federation/v1/workspaces',
      '/federation/v1/workspaces/x',
      '/federation/v1/workspaces/x/chats/y',
    ])
      expect((await app.request(path, { method: 'POST' })).status).toBe(405);
  });
});

describe("the rail is the team app's own lists, for this person", () => {
  it('a member gets every workspace and the chats the team app shows them, in its order, by real name', async () => {
    const { rail, ws, boWs, ids } = team();
    const r = await rail('ana@example.com');
    expect(r.workspaces.map((w) => w.id)).toEqual([ws]); // bo's private workspace is not drawn
    expect(r.tabs[boWs]).toBeUndefined();
    const names = r.tabs[ws]?.map((t) => t.name).sort();
    // bo-private is hidden from ana; everything else is listed verbatim, unnamed or not.
    expect(names).toEqual(['ana-team', 'bo-team', 'install-chat'].sort());
    expect(r.tabs[ws]?.find((t) => t.id === ids.boPriv)).toBeUndefined();
    expect(r.users.map((u) => u.email).sort()).toEqual(['ana@example.com', 'bo@example.com']);
  });

  it('an admin gets what the team app shows an admin', async () => {
    const { rail, boWs } = team();
    const r = await rail('boss@example.com');
    expect(r.workspaces.map((w) => w.id)).toContain(boWs);
  });
});

describe('the Mac relays the rail and a create; the peer decides', () => {
  const macApp = (
    peerApp: { request: (p: string, i?: RequestInit) => Response | Promise<Response> },
    principal: Principal | null = null,
  ) => {
    const dataDir = mkdtempSync(join(tmpdir(), 'muxpad-mac-'));
    writeFileSync(
      join(dataDir, 'peers.json'),
      JSON.stringify({ peers: [{ id: 'trayo', label: 'Trayo', url: 'http://100.64.0.10:7830' }] }),
    );
    const f = (async (u: string, init?: RequestInit) =>
      peerApp.request(new URL(u).pathname, init)) as unknown as typeof fetch;
    const app = new Hono();
    app.use('*', async (c, next) => {
      setPrincipal(c.req.raw, principal);
      await next();
    });
    app.route('/api/peers', peersRoutes({ dataDir, fetch: f }));
    return app;
  };

  it('the rail through the Mac is byte-for-byte what the peer answered', async () => {
    const { app, as } = team();
    as('ana@example.com');
    const direct = await (await app.request('/federation/v1/rail')).json();
    const via = await (await macApp(app).request('/api/peers/trayo/rail')).json();
    expect(via).toEqual(direct);
  });

  it('creates through the Mac; refused by the peer is relayed; an agent is refused here', async () => {
    const { app, ws, boWs, as } = team();
    as('ana@example.com');
    const ok = await macApp(app).request(`/api/peers/trayo/workspaces/${ws}/chats`, {
      method: 'POST',
    });
    expect(ok.status).toBe(201);
    const no = await macApp(app).request(`/api/peers/trayo/workspaces/${boWs}/chats`, {
      method: 'POST',
    });
    expect(no.status).toBe(404);
    const agent = await macApp(app, { kind: 'pane', paneId: 'p', user: null } as never).request(
      `/api/peers/trayo/workspaces/${ws}/chats`,
      { method: 'POST' },
    );
    expect(agent.status).toBe(403);
  });
});

describe("ORDER: the rail and the chat list both come out in the team app's own sidebar order", () => {
  it('matches GET /api/tabs?workspaceId= row for row, even where recency would say otherwise', async () => {
    const { db, ws, ids, ptyd, cache, as, app } = team();
    // Recency now says: install-chat, ana-team, bo-team (newest first)…
    const now = Date.now();
    db.prepare('UPDATE tabs SET last_activity_at = ? WHERE id = ?').run(now, ids.unowned);
    db.prepare('UPDATE tabs SET last_activity_at = ? WHERE id = ?').run(now - 1000, ids.anaTeam);
    db.prepare('UPDATE tabs SET last_activity_at = ? WHERE id = ?').run(now - 2000, ids.boTeam);
    // …and the team app's own list, as an admin sees it (no list filter):
    const teamApp = new Hono().route(
      '/api/tabs',
      tabsRoutes({ db, ptyd, cache, events: new EventBus() }),
    );
    const own = (await (await teamApp.request(`/api/tabs?workspaceId=${ws}`)).json()) as {
      name: string;
    }[];
    as('boss@example.com');
    const rail = (await (await app.request('/federation/v1/rail')).json()) as {
      tabs: Record<string, { name: string }[]>;
    };
    const list = (await (await app.request('/federation/v1/chats?scope=team')).json()) as {
      chats: { name: string }[];
    };
    const ownNames = own.map((t) => t.name);
    expect(rail.tabs[ws]?.map((t) => t.name)).toEqual(ownNames);
    // The chat list holds only chats (agents) the scope allows — but in that same order.
    const listNames = list.chats.map((c) => c.name);
    expect(listNames).toEqual(ownNames.filter((n) => listNames.includes(n)));
    expect(listNames).not.toEqual(['install-chat', 'ana-team', 'bo-team']);
  });
});
