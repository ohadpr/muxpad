import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { initApiAuth, resetApiAuthForTest } from '../api-auth.js';
import type { ClaudeConnector } from '../claude-accounts/connect.js';
import { AccountPool } from '../claude-accounts/pool.js';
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
  const acct = join(dir, 'claude-accounts', 'alice');
  mkdirSync(acct, { recursive: true });
  symlinkSync(join(dir, 'primary', 'projects'), join(acct, 'projects'));
  writeFileSync(
    join(dir, 'claude-accounts.json'),
    JSON.stringify({
      version: 1,
      preferred: 'primary',
      accounts: [
        { id: 'primary', label: 'Primary', configDir: join(dir, 'primary'), priority: 0 },
        { id: 'alice', label: 'Alice', configDir: acct, priority: 1, owner: ownerId },
      ],
    }),
  );
  return AccountPool.open(dir) as AccountPool;
}

describe('first run', () => {
  it('a new person has not been welcomed and is asked to connect', async () => {
    const { a } = app();
    const { body } = await mine(a, ALICE);
    expect(body).toMatchObject({
      enabled: true,
      onboarded: false,
      account: null,
      needs: 'never_connected',
      prompt: 'never_connected',
    });
  });

  it('finishing or skipping the welcome is remembered; the ask is still there until dismissed', async () => {
    const { a } = app();
    await call(a, 'POST', '/api/me/claude/welcome', ALICE);
    expect((await mine(a, ALICE)).body).toMatchObject({
      onboarded: true,
      prompt: 'never_connected',
    });
    await call(a, 'POST', '/api/me/claude/dismiss', ALICE);
    expect((await mine(a, ALICE)).body).toMatchObject({
      onboarded: true,
      needs: 'never_connected',
      prompt: null,
    });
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
    expect(body.account.health.state).toBe('full');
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
      account: { id: 'alice', health: { state: 'signed_out', retrying: false } },
    });
    // Bob is asked about HIS account (he has none), never about Alice's.
    const bob = (await mine(a, BOB)).body;
    expect(bob.needs).toBe('never_connected');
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
      account: { health: { state: 'signed_out', retrying: true } },
    });
    p.close();
  });

  it('dismissing "never connected" does not silence "your login died", and a recovery resets it', async () => {
    const { a } = app();
    await call(a, 'POST', '/api/me/claude/dismiss', ALICE);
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
      expect.objectContaining({ email: 'alice@example.com', name: 'Alice' }),
    );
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
    p.markCredential('primary', 'dead', 'expired');
    const { status, body } = await call(a, 'GET', '/api/team/claude-pool', BOSS);
    expect(status).toBe(200);
    const alice = body.accounts.find((x: any) => x.id === 'alice');
    expect(alice).toMatchObject({
      label: 'Alice',
      owner: { email: 'alice@example.com', name: 'Alice' },
      health: { state: 'ok' },
      usage: [{ scope: 'five_hour', utilization: 41 }],
    });
    expect(body.accounts.find((x: any) => x.id === 'primary')).toMatchObject({
      owner: null,
      preferred: true,
      health: { state: 'signed_out' },
    });
    const people = Object.fromEntries(body.people.map((u: any) => [u.email, u.account]));
    expect(people).toEqual({
      'alice@example.com': 'alice',
      'bob@example.com': null,
      'boss@example.com': null,
    });
    expect(JSON.stringify(body)).not.toContain(dir);
    expect(JSON.stringify(body)).not.toMatch(/configDir|token/i);
    p.close();
  });
});
