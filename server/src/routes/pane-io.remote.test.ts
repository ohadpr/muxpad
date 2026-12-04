import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decodeClientMessage, encodeOutput } from '@muxpad/shared';
import type Database from 'better-sqlite3';
import type { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import { writeNodeToken } from '../node-link/node-tokens.js';
import { remotePtyTarget } from '../node-link/pty-target.js';
import type { PtydCache } from '../ptyd-cache.js';
import type { PtydClient } from '../ptyd-client/PtydClient.js';
import { NodeStore } from '../store/NodeStore.js';
import { PaneStore } from '../store/PaneStore.js';
import { TabStore } from '../store/TabStore.js';
import { WorkspaceStore } from '../store/WorkspaceStore.js';
import { openDb } from '../store/db.js';
import { paneIoRoutes } from './pane-io.js';

/**
 * `pane read` / `pane send` ON ANOTHER MACHINE.
 *
 * These routes used to open only THIS machine's ptyd unix socket, so every
 * remote terminal failed with 400 "nothing is running". They now resolve the
 * target through `remotePtyTarget` — the same shared helper `ws.ts` uses — and
 * dial the node's authenticated `/pty/:id` (server→host, never the reverse),
 * refusing explicitly when no link/token exists rather than falling back to
 * the local socket.
 */

let dir: string;
let db: Database.Database;
let app: Hono;
let node: WebSocketServer;
let seen: Array<{ path: string; token: string | undefined }>;
let typed: string[];
let localAsked: string[];

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'muxpad-pane-io-remote-'));
  db = openDb(join(dir, 'db.sqlite'));
  seen = [];
  typed = [];
  localAsked = [];
  // Fake node agent: answers /pty/:id with a replay burst and records input.
  node = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  node.on('connection', (ws, req) => {
    seen.push({
      path: req.url ?? '',
      token: req.headers['x-muxpad-node-token'] as string | undefined,
    });
    if (!(req.url ?? '').includes('replay=0'))
      ws.send(encodeOutput('Opening browser to sign in…\r\nPaste code here if prompted > '));
    ws.on('message', (data) => {
      const m = decodeClientMessage(new Uint8Array(data as Buffer));
      if (m.kind === 'input') typed.push(m.data);
    });
  });
  await new Promise((r) => node.once('listening', r));
  const port = (node.address() as AddressInfo).port;
  new NodeStore(db).add({ id: 'trayo', name: 'trayo', endpoint: `ws://127.0.0.1:${port}` });
  writeNodeToken('trayo', dir);
  app = paneIoRoutes({
    db,
    dataDir: dir,
    ptyd: {
      socketPath: join(dir, 'no-ptyd.sock'),
      hasPane: async (id: string) => {
        localAsked.push(id);
        return false;
      },
    } as unknown as PtydClient,
    cache: { noteInput: () => undefined } as unknown as PtydCache,
    paneOps: { hasPane: async () => true },
  });
});

afterEach(async () => {
  await new Promise((r) => node.close(r));
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const remotePane = (nodeId = 'trayo') => {
  const ws = new WorkspaceStore(db).create({ name: 'W' }).id;
  const tab = new TabStore(db).create({ name: 'login', layout: '', workspace_id: ws }).id;
  const id = new PaneStore(db).create({
    tab_id: tab,
    shell: '/bin/bash',
    cwd: '/workspace/work',
  }).id;
  db.prepare('UPDATE panes SET node_id = ? WHERE id = ?').run(nodeId, id);
  return id;
};

describe('remotePtyTarget', () => {
  it('returns null for local, target for remote, and explicit unavailable when missing link/token', () => {
    expect(remotePtyTarget(db, { id: 'p1', node_id: null }, dir)).toBeNull();
    expect(remotePtyTarget(db, { id: 'p1', node_id: 'local' }, dir)).toBeNull();

    const ok = remotePtyTarget(db, { id: 'p1', node_id: 'trayo' }, dir);
    expect(ok).not.toBeNull();
    expect(ok).not.toBe('unavailable');
    if (ok && ok !== 'unavailable') {
      expect(ok.url).toMatch(/\/pty\/p1$/);
      expect(ok.headers['x-muxpad-node-token']).toMatch(/^[0-9a-f]{64}$/);
    }

    expect(remotePtyTarget(db, { id: 'p1', node_id: 'missing-node' }, dir)).toBe('unavailable');
    new NodeStore(db).add({ id: 'no-token', name: 'no-token', endpoint: 'ws://127.0.0.1:9' });
    expect(remotePtyTarget(db, { id: 'p1', node_id: 'no-token' }, dir)).toBe('unavailable');
  });
});

describe('a terminal on another machine', () => {
  it('reads its scrollback over the node link, with the node token', async () => {
    const id = remotePane();
    const res = await app.request(`/${id}/scrollback`);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('Paste code here if prompted');
    expect(seen).toHaveLength(1);
    expect(seen[0]?.path).toBe(`/pty/${id}`);
    expect(seen[0]?.token).toMatch(/^[0-9a-f]{64}$/);
    // This machine's ptyd was never asked about a pane that is not here.
    expect(localAsked).toEqual([]);
  });

  it('types into it over the node link', async () => {
    const id = remotePane();
    const res = await app.request(`/${id}/input`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'abc123', enter: true }),
    });
    expect(res.status).toBe(204);
    await new Promise((r) => setTimeout(r, 50));
    expect(typed).toEqual(['abc123\r']);
    expect(seen[0]?.path).toBe(`/pty/${id}?replay=0`);
  });

  it('refuses, naming the machine, when there is no link to it (never falls back locally)', async () => {
    const id = remotePane('gone');
    const res = await app.request(`/${id}/scrollback`);
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: { message: string } }).error.message).toMatch(/on gone/);
    expect(seen).toEqual([]);
    expect(localAsked).toEqual([]);
  });
});
