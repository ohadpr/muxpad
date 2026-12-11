import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { initApiAuth, resetApiAuthForTest } from '../api-auth.js';
import type { ClaudeConnector } from '../claude-accounts/connect.js';
import { ensurePoolRoot } from '../claude-accounts/enroll.js';
import { AccountPool, readAccountConfig } from '../claude-accounts/pool.js';
import { __resetPaneKeys, initPaneKeys, paneKeyFor } from '../pane-key.js';
import { openDb } from '../store/db.js';
import { teamClaudeRoutes } from './claude-onboarding.js';
import { teamAuth } from './identity.js';
import { teamUserRoutes } from './routes.js';
import { seedPane } from './test-support.js';

/**
 * Team onboarding over HTTP: who is asked to connect, who is told when a
 * login dies, and what the admin can see. The sign-in itself is
 * connect.test.ts; here the connector is a stub.
 */
const keys = mkdtempSync(join(tmpdir(), 'muxpad-onb-keys-'));
beforeAll(() => {
  initApiAuth(keys);
  initPaneKeys(keys);
});
afterAll(() => {
  resetApiAuthForTest();
  __resetPaneKeys();
});

let dir: string;
beforeEach(() => {
  vi.stubEnv('MUXPAD_AUTH_MODE', 'tailscale');
  vi.stubEnv('MUXPAD_ADMINS', 'boss@example.com');
  dir = mkdtempSync(join(tmpdir(), 'muxpad-onb-'));
  mkdirSync(join(dir, 'primary', 'projects'), { recursive: true });
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

const as = (login: string, name = '') => ({
  'tailscale-user-login': login,
  'tailscale-user-name': name,
});
const ALICE = as('alice@example.com', 'Alice');
const BOB = as('bob@example.com', 'Bob');
const BOSS = as('boss@example.com', 'Boss');

const stub = {
  start: vi.fn(async () => ({
    id: 'sess1',
    url: 'https://claude.ai/oauth/authorize?x',
    accountId: 'a',
  })),
  submit: vi.fn(),
  cancel: vi.fn(() => true),
  pending: vi.fn(() => null),
} as unknown as ClaudeConnector;

function app() {
  const db = openDb(':memory:');
  const a = new Hono();
  a.use('*', teamAuth({ db }));
  a.route('/api', teamUserRoutes({ db }));
  a.route('/api', teamClaudeRoutes({ db, dir, connector: stub }));
  return { a, db };
}
const call = async (
  a: Hono,
  method: string,
  path: string,
  headers: Record<string, string>,
  body?: unknown,
) => {
  const r = await a.request(path, {
    method,
    headers: { ...headers, ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: r.status, body: (await r.json()) as Record<string, any> };
};
const mine = (a: Hono, who: Record<string, string>) => call(a, 'GET', '/api/me/claude', who);
const idOf = async (a: Hono, who: Record<string, string>) =>
  (await call(a, 'GET', '/api/me', who)).body.user.id as string;

/** A pool with the install's own account and one person's. */
function pool(ownerId: string) {
  // A POOL file: every account links to the muxpad-owned pool root. `spare`
  // was added with the CLI and belongs to nobody.
  const root = ensurePoolRoot(dir);
  const link = (id: string) => {
    const acct = join(dir, 'claude-accounts', id);
    mkdirSync(acct, { recursive: true });
    symlinkSync(join(root, 'projects'), join(acct, 'projects'));
    return acct;
  };
  writeFileSync(
    join(dir, 'claude-accounts.json'),
    JSON.stringify({
      version: 1,
      shared: 'pool',
      preferred: 'spare',
      accounts: [
        { id: 'spare', label: 'Spare', configDir: link('spare'), priority: 0 },
        { id: 'alice', label: 'Alice', configDir: link('alice'), priority: 1, owner: ownerId },
      ],
    }),
  );
  return AccountPool.open(dir) as AccountPool;
}

/** What `muxpad claude-account add backup` writes on a solo install. */
function legacyPool() {
  const backup = join(dir, 'claude-accounts', 'backup');
  mkdirSync(backup, { recursive: true });
  symlinkSync(join(dir, 'primary', 'projects'), join(backup, 'projects'));
  writeFileSync(
    join(dir, 'claude-accounts.json'),
    JSON.stringify({
      version: 1,
      preferred: 'primary',
      accounts: [
        { id: 'primary', label: 'Primary', configDir: join(dir, 'primary'), priority: 0 },
        { id: 'backup', label: 'Backup', configDir: backup, priority: 1 },
      ],
    }),
  );
}

describe('first run', () => {
  it('a new person has not been welcomed — and is NOT asked for anything', async () => {
    const { a } = app();
    const { body } = await mine(a, ALICE);
    expect(body).toMatchObject({
      enabled: true,
      onboarded: false,
      accounts: [],
      needs: null,
      prompt: null,
    });
  });

  it('skipping is remembered, and a person who skipped is never prompted', async () => {
    const { a } = app();
    await call(a, 'POST', '/api/me/claude/welcome', ALICE);
    const { body } = await mine(a, ALICE);
    expect(body).toMatchObject({ onboarded: true, accounts: [], needs: null, prompt: null });
  });

  it('single-user mode has no onboarding at all', async () => {
    vi.stubEnv('MUXPAD_AUTH_MODE', 'off');
    const { a } = app();
    expect((await mine(a, {})).body).toEqual({ enabled: false });
  });
});

describe('falling out, and being told', () => {
  it('a full account is NOT a prompt — the pool routes around it', async () => {
    const { a } = app();
    const p = pool(await idOf(a, ALICE));
    p.block('alice', {
      scope: 'all',
      until: Date.now() + 3_600_000,
      reason: 'five_hour usage limit',
    });
    const { body } = await mine(a, ALICE);
    expect(body.accounts[0].health.state).toBe('full');
    expect(body.needs).toBeNull();
    expect(body.prompt).toBeNull();
    p.close();
  });

  it('a dead login asks its owner, and nobody else', async () => {
    const { a } = app();
    const p = pool(await idOf(a, ALICE));
    p.markCredential('alice', 'dead', 'OAuth session expired');
    expect((await mine(a, ALICE)).body).toMatchObject({
      needs: 'signed_out',
      prompt: 'signed_out',
      accounts: [{ id: 'alice', health: { state: 'signed_out', retrying: false } }],
    });
    // Bob has no account and nothing broken: he is told nothing, and certainly
    // nothing about Alice's.
    const bob = (await mine(a, BOB)).body;
    expect(bob).toMatchObject({ accounts: [], needs: null, prompt: null });
    expect(JSON.stringify(bob)).not.toContain('alice');
    p.close();
  });

  it('a dead mark whose retry window passed still asks — the login last failed', async () => {
    const { a } = app();
    const p = pool(await idOf(a, ALICE));
    p.markCredential('alice', 'dead', 'expired');
    p.db.prepare('UPDATE credentials SET updated_at = 0').run();
    expect((await mine(a, ALICE)).body).toMatchObject({
      prompt: 'signed_out',
      accounts: [{ health: { state: 'signed_out', retrying: true } }],
    });
    p.close();
  });

  it('a dismissal lasts while the login is dead, and a recovery resets it', async () => {
    const { a } = app();
    const p = pool(await idOf(a, ALICE));
    p.markCredential('alice', 'dead', 'expired');
    expect((await mine(a, ALICE)).body.prompt).toBe('signed_out');
    await call(a, 'POST', '/api/me/claude/dismiss', ALICE);
    expect((await mine(a, ALICE)).body.prompt).toBeNull();
    // It recovers (a turn succeeded) — and later dies again: asked again.
    p.markCredential('alice', 'ok');
    expect((await mine(a, ALICE)).body.prompt).toBeNull();
    p.markCredential('alice', 'dead', 'revoked');
    expect((await mine(a, ALICE)).body.prompt).toBe('signed_out');
    p.close();
  });
});

describe('who may connect', () => {
  it('a person starts a sign-in for themselves', async () => {
    const { a } = app();
    const r = await call(a, 'POST', '/api/me/claude/connect', ALICE);
    expect(r).toEqual({
      status: 200,
      body: { id: 'sess1', url: 'https://claude.ai/oauth/authorize?x' },
    });
    expect(stub.start).toHaveBeenLastCalledWith(
      // Tailscale names are not taken any more (4d47fdc3, TAILSCALE-AUTH.md):
      // a person is their login, so the account is labelled from it.
      expect.objectContaining({ email: 'alice@example.com', name: null }),
      undefined,
    );
    await call(a, 'POST', '/api/me/claude/connect', ALICE, { accountId: 'alice-2' });
    expect(stub.start).toHaveBeenLastCalledWith(expect.anything(), 'alice-2');
  });

  it('an agent acting for a person cannot — the link and the code stay out of agent context', async () => {
    const { a, db } = app();
    await idOf(a, ALICE);
    const pane = await seedPane(db);
    const asPane = { 'x-muxpad-pane': pane, 'x-muxpad-pane-key': paneKeyFor(pane) as string };
    const r = await call(a, 'POST', '/api/me/claude/connect', asPane);
    expect(r.status).toBe(403);
    expect((await mine(a, asPane)).body).toEqual({ enabled: false });
  });

  it('a successful code clears the dismissal and marks the person welcomed', async () => {
    const { a, db } = app();
    (stub.submit as any).mockResolvedValueOnce({
      ok: true,
      account: { id: 'alice', label: 'Alice', configDir: '/x', priority: 1, enabled: true },
    });
    await call(a, 'POST', '/api/me/claude/dismiss', ALICE);
    const r = await call(a, 'POST', '/api/me/claude/connect/sess1/code', ALICE, {
      code: 'abc#def',
    });
    expect(r.body).toEqual({ ok: true, account: { id: 'alice', label: 'Alice' } });
    const row = db.prepare('SELECT onboarded_at, claude_prompt_dismissed FROM users').get() as any;
    expect(row.onboarded_at).toBeGreaterThan(0);
    expect(row.claude_prompt_dismissed).toBeNull();
  });
});

describe('the admin view', () => {
  it('members are refused', async () => {
    const { a } = app();
    expect((await call(a, 'GET', '/api/team/claude-pool', ALICE)).status).toBe(403);
  });

  it('shows who contributed, health and usage — and no paths or secrets', async () => {
    const { a } = app();
    await idOf(a, BOSS);
    const p = pool(await idOf(a, ALICE));
    await idOf(a, BOB);
    p.record('alice', {
      status: 'allowed',
      unifiedWindows: { five_hour: { utilization: 0.41, resetsAt: Date.now() / 1000 + 3600 } },
    });
    p.markCredential('spare', 'dead', 'expired');
    const { status, body } = await call(a, 'GET', '/api/team/claude-pool', BOSS);
    expect(status).toBe(200);
    const alice = body.accounts.find((x: any) => x.id === 'alice');
    expect(alice).toMatchObject({
      label: 'Alice',
      owner: { email: 'alice@example.com', name: null },
      health: { state: 'ok' },
      usage: [{ scope: 'five_hour', utilization: 41 }],
    });
    expect(body.accounts.find((x: any) => x.id === 'spare')).toMatchObject({
      owner: null,
      preferred: true,
      health: { state: 'signed_out' },
    });
    const people = Object.fromEntries(body.people.map((u: any) => [u.email, u.accounts]));
    expect(people).toEqual({
      'alice@example.com': ['alice'],
      'bob@example.com': [],
      'boss@example.com': [],
    });
    expect(JSON.stringify(body)).not.toContain(dir);
    expect(JSON.stringify(body)).not.toMatch(/configDir|token/i);
    p.close();
  });
});

describe('a pool that still shares one person’s profile', () => {
  it('nobody is nagged and nobody can connect until an admin moves it', async () => {
    const { a } = app();
    legacyPool();
    const { body } = await mine(a, ALICE);
    expect(body.prompt).toBeNull();
    const r = await call(a, 'POST', '/api/me/claude/connect', ALICE);
    expect(r.status).toBe(200); // the stub connector; the real one refuses (connect.test.ts)
    expect(body.blocked).toMatch(/admin has to move it/);
  });

  it('the admin sees the plan; members cannot see or run it', async () => {
    const { a } = app();
    await idOf(a, BOSS);
    legacyPool();
    const view = (await call(a, 'GET', '/api/team/claude-pool', BOSS)).body;
    expect(view.conversion).toMatchObject({ needed: true, blocked: null });
    expect(view.conversion.steps.map((s: any) => [s.id, s.action])).toEqual([
      ['primary', 'disable'],
      ['backup', 'relink'],
    ]);
    const r = await call(a, 'POST', '/api/team/claude-pool/convert', ALICE, { confirm: true });
    expect(r.status).toBe(403);
  });

  it('converting needs an explicit confirm, then copies muxpad’s own chats', async () => {
    const { a, db } = app();
    await idOf(a, BOSS);
    legacyPool();
    mkdirSync(join(dir, 'primary', 'projects', '-repo'), { recursive: true });
    writeFileSync(join(dir, 'primary', 'projects', '-repo', 'sid-1.jsonl'), 'chat');
    writeFileSync(join(dir, 'primary', 'projects', '-repo', 'not-ours.jsonl'), 'private');
    const pane = await seedPane(db);
    db.prepare(
      `INSERT INTO agent_sessions (id, pane_id, assistant, current_sid, lineage, created_at, updated_at)
       VALUES ('as1', ?, 'claude', 'sid-1', '["sid-0"]', 0, 0)`,
    ).run(pane);

    const unconfirmed = await call(a, 'POST', '/api/team/claude-pool/convert', BOSS, {});
    expect(unconfirmed.status).toBe(400);
    expect(readAccountConfig(dir)?.shared).toBeUndefined();

    const r = await call(a, 'POST', '/api/team/claude-pool/convert', BOSS, { confirm: true });
    expect(r.body).toEqual({
      ok: true,
      relinked: ['backup'],
      disabled: ['primary'],
      transcripts: 1,
    });
    expect(readAccountConfig(dir)?.shared).toBe('pool');
    expect((await mine(a, ALICE)).body).toMatchObject({ blocked: null, prompt: null });
  });
});
