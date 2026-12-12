import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentBridge } from '../agent-bridge.js';
import { peersRoutes } from '../routes/peers.js';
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
import { mountFederationSend } from './writes.js';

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
  let caller = 'ana@example.com';
  const app = createFederationApp({
    db,
    whois: async () => ({ ok: true, login: caller }),
    remoteOf: () => ({ address: '100.64.0.7', port: 40000 }),
    routes: (a) => {
      mountFederationReads(db)(a);
      mountFederationSend(db, bridge)(a);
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
    as: (l: string) => {
      caller = l;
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
    // Even an admin: federation never shows another user's private chat.
    expect((await send('boss@example.com', ids.boPriv)).status).toBe(404);
    expect(sent).toEqual([]);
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
