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
      mountFederationWrites(db, { bootstrap: { db, ptyd, cache, events: new EventBus() } })(a);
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
      const res = await app.request(`/federation/v1/workspaces/${wsId}/chats`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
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

  it('refuses non-JSON POST (form/no-cors CSRF defense)', async () => {
    const { app, ws, spawned } = team();
    const res = await app.request(`/federation/v1/workspaces/${ws}/chats`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: '{}',
    });
    expect(res.status).toBe(415);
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
