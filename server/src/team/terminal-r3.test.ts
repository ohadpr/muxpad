import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { EventBus } from '../events.js';
import { __resetPaneKeys, initPaneKeys } from '../pane-key.js';
import { PtydCache } from '../ptyd-cache.js';
import type { PtydClient } from '../ptyd-client/PtydClient.js';
import { createApp } from '../server.js';
import { PaneStore } from '../store/PaneStore.js';
import { TabStore } from '../store/TabStore.js';
import { WorkspaceStore } from '../store/WorkspaceStore.js';
import { openDb } from '../store/db.js';
import { attachWsServer } from '../ws.js';
import { UserStore } from './UserStore.js';
import { installPaneOwnerResolver } from './access.js';
import { runAs } from './actor.js';
import { setPaneUserResolver } from './identity.js';
import { safeAgentCommand } from './terminal-access.js';
import { TEST_PROXY_SECRET, asPerson } from './test-support.js';

/**
 * Review R3 (L1, mitigation): in team mode a member gets no terminal — no
 * shell tab or pane, no raw pty input (an agent chat's pane is a shell
 * underneath), no attach to a terminal, no command of their own. Admins keep
 * terminals. Agent chats are unaffected.
 */
beforeEach(() => {
  initPaneKeys(mkdtempSync(join(tmpdir(), 'muxpad-term-r3-')));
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

const ptyd = {
  ensurePane: async () => undefined,
  killPane: async () => undefined,
  hasPane: async () => true,
  listPanes: async () => [],
  getCurrentCwd: async () => null,
  getForegroundCommand: async () => null,
  socketPath: '/nonexistent/ptyd.sock',
  on: () => {},
} as unknown as PtydClient;

function world() {
  const db = openDb(':memory:');
  const users = new UserStore(db);
  const bo = users.upsertSeen('bo@trayo.ai');
  const boss = users.upsertSeen('boss@trayo.ai', { admin: true });
  const own = (user: typeof bo, startup_cmd: string | null, face: 'chat' | 'terminal') =>
    runAs({ kind: 'user', user }, () => {
      const w = new WorkspaceStore(db).create({ name: user.email });
      const t = new TabStore(db).create({ name: 't', layout: 'x', workspace_id: w.id });
      const p = new PaneStore(db).create({
        tab_id: t.id,
        face,
        ...(startup_cmd ? { startup_cmd } : {}),
      });
      return { ws: w, tab: t, pane: p };
    });
  const app = createApp({
    db,
    ptyd,
    cache: new PtydCache(),
    dataDir: mkdtempSync(join(tmpdir(), 'muxpad-term-r3-d-')),
    events: new EventBus(),
  } as never);
  const req = (who: string, method: string, path: string, body?: unknown) =>
    app.request(path, {
      method,
      headers: { ...asPerson(who), 'content-type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  return { db, bo, boss, own, req };
}

describe('L1: a member gets no terminal', () => {
  it('cannot open a shell tab, a shell pane, or a pane with a command of their own', async () => {
    const { bo, own, req } = world();
    const { ws } = own(bo, 'muxpad agent', 'chat');
    expect(
      (await req('bo@trayo.ai', 'POST', '/api/tabs', { workspace_id: ws.id, bootstrap: 'shell' }))
        .status,
    ).toBe(403);
    const empty = await req('bo@trayo.ai', 'POST', '/api/tabs', { workspace_id: ws.id });
    const tabId = ((await empty.json()) as { id: string }).id;
    for (const body of [
      {},
      { startup_cmd: 'bash' },
      { startup_cmd: 'muxpad agent; cat ~/.config/muxpad/env' },
      { startup_cmd: 'muxpad agent', env: { BASH_ENV: '/tmp/x' } },
      { startup_cmd: 'muxpad agent', shell: '/tmp/evil' },
    ])
      expect((await req('bo@trayo.ai', 'POST', `/api/tabs/${tabId}/panes`, body)).status).toBe(403);
  });

  it('cannot type into any pane — not even their own agent chat’s pty', async () => {
    const { bo, own, req } = world();
    const chat = own(bo, 'muxpad agent', 'chat');
    const term = own(bo, null, 'terminal');
    for (const p of [chat.pane, term.pane])
      expect(
        (await req('bo@trayo.ai', 'POST', `/api/panes/${p.id}/input`, { text: 'id', enter: true }))
          .status,
      ).toBe(403);
  });

  it('cannot turn a chat into a terminal, or define an app’s command', async () => {
    const { bo, own, req } = world();
    const chat = own(bo, 'muxpad agent', 'chat');
    expect(
      (await req('bo@trayo.ai', 'POST', `/api/panes/${chat.pane.id}/as-terminal`)).status,
    ).toBe(403);
    expect(
      (
        await req('bo@trayo.ai', 'POST', '/api/apps', {
          name: 'x',
          cwd: '/tmp',
          command: 'cat ~/.config/muxpad/env',
          url: 'http://127.0.0.1:9/',
        })
      ).status,
    ).toBe(403);
  });

  it('an agent command is only `muxpad agent` and plain flags', () => {
    expect(
      safeAgentCommand('muxpad agent --backend codex --mode chat --model claude-opus-5-5'),
    ).toBe(true);
    for (const bad of [
      'muxpad agent; id',
      'muxpad agent $(id)',
      'muxpad agent `id`',
      "muxpad agent 'x'",
      'muxpad agent\nid',
      'bash',
    ])
      expect(safeAgentCommand(bad)).toBe(false);
  });
});

describe('L1: an admin keeps terminals', () => {
  it('opens a shell tab and types into it', async () => {
    const { boss, own, req } = world();
    const { ws } = own(boss, 'muxpad agent', 'chat');
    const r = await req('boss@trayo.ai', 'POST', '/api/tabs', {
      workspace_id: ws.id,
      bootstrap: 'shell',
    });
    expect(r.status).toBe(201);
    const term = own(boss, null, 'terminal');
    const typed = await req('boss@trayo.ai', 'POST', `/api/panes/${term.pane.id}/input`, {
      text: 'id',
      enter: true,
    });
    expect(typed.status).not.toBe(403);
  });
});

describe('L1: the pty socket', () => {
  it('a member is refused a terminal; an admin and a member’s agent chat (watch) are let in', async () => {
    const { db, bo, boss, own } = world();
    const boTerm = own(bo, null, 'terminal');
    const boChat = own(bo, 'muxpad agent', 'chat');
    const bossTerm = own(boss, null, 'terminal');
    const http = createServer();
    const wss = attachWsServer({
      http,
      db,
      events: new EventBus(),
      cache: new PtydCache(),
      ptyd,
    } as never);
    await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
    const port = (http.address() as AddressInfo).port;
    const opens = (who: string, paneId: string) =>
      new Promise<boolean>((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/pane/${paneId}`, {
          headers: asPerson(who),
        });
        ws.once('open', () => {
          ws.terminate();
          resolve(true);
        });
        ws.once('unexpected-response', () => resolve(false));
        ws.once('error', () => resolve(false));
      });
    try {
      expect(await opens('bo@trayo.ai', boTerm.pane.id)).toBe(false);
      expect(await opens('bo@trayo.ai', boChat.pane.id)).toBe(true);
      expect(await opens('boss@trayo.ai', bossTerm.pane.id)).toBe(true);
    } finally {
      await wss.close();
      await new Promise<void>((r) => http.close(() => r()));
    }
  });
});
