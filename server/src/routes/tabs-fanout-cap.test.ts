// The fan-out cap (fanout-cap.ts) and same-named live child reuse
// (findLiveNamedChild): POST /api/tabs refuses a sub-agent spawn once its
// parent — or the machine — has too many live sub-agents, with a sentence that
// teaches waves; `force` skips it; a retired worker frees a slot; a live
// same-named child is reused before the cap is checked.
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_AGENT_CAP, DEFAULT_SUBAGENT_CAP, readCap } from '../fanout-cap.js';
import { PaneStore } from '../store/PaneStore.js';
import { PrefStore } from '../store/PrefStore.js';
import { TabStore } from '../store/TabStore.js';
import { openDb } from '../store/db.js';
import { type TestApp, createTestApp } from '../test-helpers/createTestApp.js';

describe('readCap', () => {
  it('reads a positive integer or off; anything else is the default', () => {
    expect(readCap(null, 8)).toBe(8);
    expect(readCap('3', 8)).toBe(3);
    expect(readCap('off', 8)).toBe(Number.POSITIVE_INFINITY);
    for (const bad of ['0', '-1', 'x', '2.5', '', '99999']) expect(readCap(bad, 8)).toBe(8);
    expect([DEFAULT_SUBAGENT_CAP, DEFAULT_AGENT_CAP]).toEqual([8, 20]);
  });
});

describe('fan-out cap on POST /api/tabs', () => {
  let test: TestApp;
  let db: Database.Database;
  let wsId: string;
  let tmp: string;

  beforeEach(async () => {
    tmp = realpathSync(mkdtempSync(join(tmpdir(), 'muxpad-fanout-')));
    db = openDb(':memory:');
    test = await createTestApp({ db, dataDir: tmp });
    const res = await req('POST', '/api/workspaces', { name: 'W' });
    wsId = ((await res.json()) as { id: string }).id;
  });
  afterEach(async () => {
    await test.cleanup();
    rmSync(tmp, { recursive: true, force: true });
  });

  function req(method: string, path: string, body: unknown) {
    return test.app.request(path, {
      method,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  }
  async function spawn(extra: Record<string, unknown> = {}) {
    const res = await req('POST', '/api/tabs', {
      workspace_id: wsId,
      bootstrap: 'agent',
      backend: 'claude',
      cwd: tmp,
      ...extra,
    });
    return {
      status: res.status,
      body: (await res.json()) as {
        id: string;
        reused?: boolean;
        error?: { code: string; message: string };
      },
    };
  }
  const tabCount = () => (db.prepare('SELECT COUNT(*) AS n FROM tabs').get() as { n: number }).n;

  it('refuses the spawn over the per-chat cap, teaching waves, and makes nothing', async () => {
    new PrefStore(db).set('subagent_cap', '2');
    const parent = (await spawn()).body.id;
    expect((await spawn({ spawned_by: parent })).status).toBe(201);
    expect((await spawn({ spawned_by: parent })).status).toBe(201);
    const before = tabCount();
    const over = await spawn({ spawned_by: parent });
    expect(over.status).toBe(429);
    expect(over.body.error?.code).toBe('fanout_cap');
    expect(over.body.error?.message).toMatch(/already has 2 sub-agents running/);
    expect(over.body.error?.message).toMatch(/cap is 2 per chat/);
    expect(over.body.error?.message).toMatch(/waves/);
    expect(over.body.error?.message).toMatch(/--force/);
    expect(over.body.error?.message).toMatch(/muxpad agent send/);
    expect(tabCount()).toBe(before);
  });

  it('--force starts it anyway; a root chat and another parent are unaffected', async () => {
    new PrefStore(db).set('subagent_cap', '1');
    const parent = (await spawn()).body.id;
    expect((await spawn({ spawned_by: parent })).status).toBe(201);
    expect((await spawn({ spawned_by: parent })).status).toBe(429);
    expect((await spawn({ spawned_by: parent, force: true })).status).toBe(201);
    expect((await spawn()).status).toBe(201);
    const other = (await spawn()).body.id;
    expect((await spawn({ spawned_by: other })).status).toBe(201);
  });

  it('a worker that retired frees its slot', async () => {
    new PrefStore(db).set('subagent_cap', '1');
    const parent = (await spawn()).body.id;
    const child = (await spawn({ spawned_by: parent })).body.id;
    expect((await spawn({ spawned_by: parent })).status).toBe(429);
    new TabStore(db).retire(child, 'delivered');
    expect((await spawn({ spawned_by: parent })).status).toBe(201);
  });

  it('caps live sub-agents machine-wide too', async () => {
    new PrefStore(db).set('agent_cap', '2');
    const a = (await spawn()).body.id;
    const b = (await spawn()).body.id;
    expect((await spawn({ spawned_by: a })).status).toBe(201);
    expect((await spawn({ spawned_by: b })).status).toBe(201);
    const over = await spawn({ spawned_by: b });
    expect(over.status).toBe(429);
    expect(over.body.error?.message).toMatch(/2 sub-agents are already running on this machine/);
    expect((await spawn({ spawned_by: b, force: true })).status).toBe(201);
  });

  it('refuses a reuse that asks for DIFFERENT equipment, instead of answering with the old worker', async () => {
    // Reuse hands back the worker that exists, so every provisioning field in
    // the new request is discarded. Asking for a codex worker in another
    // directory under a name held by a claude worker returned that claude
    // worker, 200, `reused: true` — and nothing said the three things you
    // asked for had not happened.
    const parent = (await spawn()).body.id;
    const first = await spawn({ spawned_by: parent, name: 'audit', reuse_named: true });
    expect(first.status).toBe(201);
    for (const [field, extra] of [
      ['backend', { backend: 'codex' }],
      ['cwd', { cwd: '/tmp/somewhere-else' }],
      ['model', { model: 'opus' }],
    ] as const) {
      const again = await spawn({ spawned_by: parent, name: 'audit', reuse_named: true, ...extra });
      expect(again.status, field).toBe(409);
      expect(again.body.error?.code).toBe('reuse_mismatch');
      expect(again.body.error?.message, field).toContain(field);
    }
    // …and asking for the SAME equipment still reuses.
    const same = await spawn({ spawned_by: parent, name: 'audit', reuse_named: true });
    expect(same.status).toBe(200);
    expect(same.body).toMatchObject({ id: first.body.id, reused: true });
  });

  it('a same-named live child is reused BEFORE the cap is checked', async () => {
    new PrefStore(db).set('subagent_cap', '1');
    const parent = (await spawn()).body.id;
    const child = await spawn({ spawned_by: parent, name: 'audit billing', reuse_named: true });
    expect(child.status).toBe(201);
    const before = tabCount();
    // At the cap, the same name is routed to the running worker — no 429.
    const again = await spawn({ spawned_by: parent, name: 'Audit  Billing ', reuse_named: true });
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ id: child.body.id, reused: true });
    expect(tabCount()).toBe(before);
    // A different name still hits the cap; --force gets it through.
    const other = { spawned_by: parent, name: 'audit retries', reuse_named: true };
    expect((await spawn(other)).status).toBe(429);
    expect((await spawn({ ...other, force: true })).status).toBe(201);
    // `--new` (no reuse_named) on the same name is a fresh spawn, so it is capped…
    const twin = { spawned_by: parent, name: 'audit billing' };
    expect((await spawn(twin)).status).toBe(429);
    // …and `--new --force` makes the twin anyway.
    const forced = await spawn({ ...twin, force: true });
    expect(forced.status).toBe(201);
    expect(forced.body.id).not.toBe(child.body.id);
  });

  it('a retired or dead same-named child is NOT reused', async () => {
    const parent = (await spawn()).body.id;
    const child = await spawn({ spawned_by: parent, name: 'audit billing', reuse_named: true });
    expect(child.status).toBe(201);
    new TabStore(db).retire(child.body.id, 'delivered');
    const afterRetire = await spawn({
      spawned_by: parent,
      name: 'audit billing',
      reuse_named: true,
    });
    expect(afterRetire.status).toBe(201);
    expect(afterRetire.body.id).not.toBe(child.body.id);
    // Mark its pane dead in the cache — a dead worker is no place for a brief.
    const pane = new PaneStore(db).listByTab(afterRetire.body.id)[0];
    expect(pane).toBeDefined();
    test.cache.setDead(pane!.id, true);
    const afterDead = await spawn({
      spawned_by: parent,
      name: 'audit billing',
      reuse_named: true,
    });
    expect(afterDead.status).toBe(201);
    expect(afterDead.body.id).not.toBe(afterRetire.body.id);
  });

  it('a crashed-but-unretired or dead-runner child frees its fan-out slot', async () => {
    new PrefStore(db).set('subagent_cap', '1');
    const parent = (await spawn()).body.id;
    const crashed = (await spawn({ spawned_by: parent, name: 'audit billing' })).body.id;
    expect((await spawn({ spawned_by: parent })).status).toBe(429);

    // A fatal turn keeps `retired_at IS NULL` with no hold floor — it must not
    // lock the parent out of spawning forever.
    new TabStore(db).setSpawnReport(crashed, { report: 'fatal crash', state: 'crashed' }, 100);
    const replacement = await spawn({
      spawned_by: parent,
      name: 'audit retries',
      reuse_named: true,
    });
    expect(replacement.status).toBe(201);
    expect(replacement.body.id).not.toBe(crashed);

    // Same when a child's runner gave up (`cache.setDead`): findLiveNamedChild
    // refuses to reuse it, and the cap must not hold its slot against a replacement.
    expect((await spawn({ spawned_by: parent })).status).toBe(429);
    const pane = new PaneStore(db).listByTab(replacement.body.id)[0]!;
    test.cache.setDead(pane.id, true);
    const afterDead = await spawn({
      spawned_by: parent,
      name: 'audit retries',
      reuse_named: true,
    });
    expect(afterDead.status).toBe(201);
    expect(afterDead.body.id).not.toBe(replacement.body.id);
  });

  it('off means no limit', async () => {
    new PrefStore(db).set('subagent_cap', 'off');
    const parent = (await spawn()).body.id;
    for (let i = 0; i < DEFAULT_SUBAGENT_CAP + 1; i++)
      expect((await spawn({ spawned_by: parent })).status).toBe(201);
  });

  it('the pref route accepts a whole number or off, and refuses anything else', async () => {
    expect((await req('PUT', '/api/prefs/subagent_cap', { value: '12' })).status).toBe(200);
    expect((await req('PUT', '/api/prefs/agent_cap', { value: 'off' })).status).toBe(200);
    expect((await req('PUT', '/api/prefs/subagent_cap', { value: null })).status).toBe(200);
    for (const bad of ['0', 'lots', '-3'])
      expect((await req('PUT', '/api/prefs/subagent_cap', { value: bad })).status).toBe(400);
  });
});
