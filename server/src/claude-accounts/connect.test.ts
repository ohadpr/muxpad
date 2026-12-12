import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClaudeConnector, authUrlFrom, loginEnv } from './connect.js';
import { PersonalProfileShared, SHARED, ensurePoolRoot, ownedAccountId } from './enroll.js';
import { AccountPool, assertSharedHistory, poolProfileRoot, readAccountConfig } from './pool.js';

/**
 * A stand-in for `claude auth login`, behaving as the real 2.1.337 does when
 * stdin is a pipe (see connect.ts): print the manual sign-in link, read pasted
 * lines, complain about a malformed one and keep waiting, exit 0 with "Login
 * successful." for a good one and 1 with "Couldn't log in: …" for a refused
 * one. It also records the environment it was given, so the test can check
 * no other credential leaked in and no browser would open.
 */
const FAKE = `#!/usr/bin/env node
const fs = require('node:fs');
const dir = process.env.CLAUDE_CONFIG_DIR;
fs.writeFileSync(dir + '/fake-env.json', JSON.stringify({
  args: process.argv.slice(2),
  CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
  CLAUDE_SECURESTORAGE_CONFIG_DIR: process.env.CLAUDE_SECURESTORAGE_CONFIG_DIR,
  BROWSER: process.env.BROWSER,
  ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY ?? null,
  CLAUDE_CODE_OAUTH_TOKEN: process.env.CLAUDE_CODE_OAUTH_TOKEN ?? null,
}));
if (process.env.FAKE_NO_URL) { process.stderr.write('Something broke\\n'); process.exit(2); }
process.stdout.write('Opening browser to sign in\\u2026\\nIf the browser didn\\'t open, visit:\\n');
process.stdout.write('\\u001b]8;;https://claude.ai/oauth/authorize?abc123\\u0007https://claude.ai/oauth/authorize?abc123\\u001b]8;;\\u0007\\n');
process.stdout.write('Paste code here if prompted > ');
let buf = '';
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
    if (!line.includes('#')) { process.stderr.write("That doesn't look like the full code. Copy all of it, including the # in the middle.\\n"); continue; }
    if (line.startsWith('refused')) { process.stderr.write("Couldn't log in: Request failed with status code 400\\n"); process.exit(1); }
    fs.writeFileSync(dir + '/.claude.json', '{"oauthAccount":{}}');
    process.stdout.write('Login successful.\\n');
    process.exit(0);
  }
});
`;

let root: string;
let bin: string;
const connectors: ClaudeConnector[] = [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'muxpad-connect-'));
  bin = join(root, 'fake-claude');
  writeFileSync(bin, FAKE);
  chmodSync(bin, 0o755);
  mkdirSync(join(root, 'primary', 'projects'), { recursive: true });
  writeFileSync(join(root, 'primary', 'settings.json'), '{}');
  // The default account is reconstructed from CLAUDE_CONFIG_DIR when no file
  // exists — never let a test reach the real ~/.claude.
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(root, 'primary'));
  vi.stubEnv('ANTHROPIC_API_KEY', 'sk-should-not-leak');
  vi.stubEnv('CLAUDE_CODE_OAUTH_TOKEN', 'oauth-should-not-leak');
});
afterEach(() => {
  for (const c of connectors.splice(0)) c.closeAll();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const connector = (extra: Partial<ConstructorParameters<typeof ClaudeConnector>[0]> = {}) => {
  const c = new ClaudeConnector({
    dir: root,
    bin,
    urlWaitMs: 5_000,
    exchangeWaitMs: 5_000,
    ...extra,
  });
  connectors.push(c);
  return c;
};
const alice = { id: 'U_ALICE', email: 'alice@example.com', name: 'Alice Ng' };
const bob = { id: 'U_BOB', email: 'bob@example.com', name: null };
const GOOD = 'abcdefgh1234#statestate5678';

describe('connecting a subscription with no terminal', () => {
  it('shows the sign-in link the CLI printed, with the hyperlink escapes removed', async () => {
    const c = connector();
    const s = await c.start(alice);
    expect(s.url).toBe('https://claude.ai/oauth/authorize?abc123');
    expect(c.pending(alice.id)).toEqual({
      id: s.id,
      url: s.url,
      accountId: s.accountId,
      existing: false,
    });
  });

  it('runs the login in the person’s own profile, with no browser and no borrowed credential', async () => {
    const c = connector();
    const s = await c.start(alice);
    await c.submit(s.id, alice.id, GOOD);
    const dir = join(root, 'claude-accounts', 'alice');
    const env = JSON.parse(readFileSync(join(dir, 'fake-env.json'), 'utf8'));
    expect(env).toMatchObject({
      args: ['auth', 'login', '--claudeai'],
      CLAUDE_CONFIG_DIR: dir,
      CLAUDE_SECURESTORAGE_CONFIG_DIR: dir,
      ANTHROPIC_API_KEY: null,
      CLAUDE_CODE_OAUTH_TOKEN: null,
    });
    expect(env.BROWSER).toMatch(/(^|\/)true$/);
  });

  it('enrols the account only once it signed in, owned by the person and labelled with their name', async () => {
    const c = connector();
    const s = await c.start(alice);
    // Started but not finished: nothing is in the rotation yet.
    expect(readAccountConfig(root)).toBeNull();
    const r = await c.submit(s.id, alice.id, GOOD);
    expect(r).toMatchObject({
      ok: true,
      account: { id: 'alice', label: 'Alice Ng', owner: 'U_ALICE' },
    });
    const config = readAccountConfig(root);
    // A POOL FILE, and the install's own default login is NOT a member.
    expect(config?.shared).toBe('pool');
    expect(config?.preferred).toBe('alice');
    expect(config?.accounts.map((a) => [a.id, a.owner, a.priority])).toEqual([
      ['alice', 'U_ALICE', 0],
    ]);
    expect(c.pending(alice.id)).toBeNull();
  });

  it('a pooled account never resolves ANY shared entry inside a personal profile', async () => {
    const c = connector();
    const s = await c.start(alice);
    await c.submit(s.id, alice.id, GOOD);
    const dir = join(root, 'claude-accounts', 'alice');
    const personal = realpathSync(join(root, 'primary'));
    const pool = realpathSync(poolProfileRoot(root));
    for (const name of SHARED) {
      expect(lstatSync(join(dir, name)).isSymbolicLink()).toBe(true);
      const real = realpathSync(join(dir, name));
      expect(real.startsWith(`${personal}/`)).toBe(false);
      expect(real).toBe(join(pool, name));
    }
    // And the personal profile was not written to.
    expect(readdirSync(join(root, 'primary')).sort()).toEqual(['projects', 'settings.json']);
  });

  it('a malformed paste is refused before the CLI sees it, and the sign-in stays open', async () => {
    const c = connector();
    const s = await c.start(alice);
    const r = await c.submit(s.id, alice.id, 'no-hash-here');
    expect(r).toMatchObject({ ok: false, retry: true });
    expect(await c.submit(s.id, alice.id, GOOD)).toMatchObject({ ok: true });
  });

  it('a code the CLI refuses reports the CLI’s sentence and enrols nothing', async () => {
    const c = connector();
    const s = await c.start(alice);
    const r = await c.submit(s.id, alice.id, 'refusedcode1#statestate5678');
    expect(r).toEqual({
      ok: false,
      error: "Couldn't log in: Request failed with status code 400",
      retry: false,
    });
    expect(readAccountConfig(root)).toBeNull();
  });

  it('nobody else can finish my sign-in', async () => {
    const c = connector();
    const s = await c.start(alice);
    expect(await c.submit(s.id, bob.id, GOOD)).toMatchObject({ ok: false, retry: false });
    expect(await c.submit(s.id, alice.id, GOOD)).toMatchObject({ ok: true });
  });

  it('does not enroll a sign-in canceled while the CLI is exchanging the code', async () => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: vi.fn(),
    });
    const c = connector({ spawn: () => child as unknown as ChildProcessWithoutNullStreams });
    const started = c.start(alice);
    child.stdout.write('https://claude.ai/oauth/authorize?abc123\n');
    const session = await started;
    const submitted = c.submit(session.id, alice.id, GOOD);
    expect(c.cancel(alice.id)).toBe(true);
    child.stdout.write('Login successful.\n');
    child.emit('exit', 0);
    child.emit('close', 0);
    expect(await submitted).toMatchObject({ ok: false, retry: false });
    expect(readAccountConfig(root)).toBeNull();
  });

  it('a CLI that offers no link is an error naming what it said', async () => {
    vi.stubEnv('FAKE_NO_URL', '1');
    await expect(connector().start(alice)).rejects.toThrow('Something broke');
  });

  it('no claude on the server is said plainly', async () => {
    await expect(connector({ bin: null }).start(alice)).rejects.toThrow(/not installed/);
  });

  it('reconnecting names the account, keeps its row, and clears the signed-out mark', async () => {
    const c = connector();
    let s = await c.start(alice);
    await c.submit(s.id, alice.id, GOOD);
    const pool = AccountPool.open(root) as AccountPool;
    pool.markCredential('alice', 'dead', 'OAuth session expired');
    expect(pool.credential('alice').state).toBe('dead');
    s = await c.start(alice, 'alice');
    expect(await c.submit(s.id, alice.id, GOOD)).toMatchObject({
      ok: true,
      account: { id: 'alice', label: 'Alice Ng' },
    });
    expect(pool.credential('alice').state).toBe('ok');
    pool.close();
    expect(readAccountConfig(root)?.accounts.filter((a) => a.owner === 'U_ALICE')).toHaveLength(1);
  });

  it('ONE PERSON, SEVERAL SUBSCRIPTIONS: adding another never replaces the first', async () => {
    const c = connector();
    for (let i = 0; i < 3; i++) {
      const s = await c.start(alice);
      expect(await c.submit(s.id, alice.id, GOOD)).toMatchObject({ ok: true });
    }
    const mine = (readAccountConfig(root)?.accounts ?? []).filter((a) => a.owner === 'U_ALICE');
    expect(mine.map((a) => [a.id, a.label, a.priority])).toEqual([
      ['alice', 'Alice Ng', 0],
      ['alice-2', 'Alice Ng (2)', 1],
      ['alice-3', 'Alice Ng (3)', 2],
    ]);
    // Three profiles, one pool root — failover between one person's logins
    // resumes exactly as it does between two people's.
    const roots = new Set(mine.map((a) => realpathSync(join(a.configDir, 'projects'))));
    expect(roots.size).toBe(1);
    // Reconnecting the second touches only the second.
    const pool = AccountPool.open(root) as AccountPool;
    pool.markCredential('alice-2', 'dead', 'expired');
    const s = await c.start(alice, 'alice-2');
    await c.submit(s.id, alice.id, GOOD);
    expect(pool.credential('alice-2').state).toBe('ok');
    pool.close();
    expect(readAccountConfig(root)?.accounts).toHaveLength(3);
  });

  it('nobody can reconnect an account that is not theirs', async () => {
    const c = connector();
    const s = await c.start(alice);
    await c.submit(s.id, alice.id, GOOD);
    await expect(c.start(bob, 'alice')).rejects.toThrow(/No account "alice" of yours/);
    await expect(c.start(bob, 'nope')).rejects.toThrow(/No account "nope" of yours/);
  });

  it('two people get two profiles that resolve to ONE pool root; the history check holds unchanged', async () => {
    const c = connector();
    const a = await c.start(alice);
    await c.submit(a.id, alice.id, GOOD);
    const b = await c.start(bob);
    expect(await c.submit(b.id, bob.id, GOOD)).toMatchObject({
      ok: true,
      account: { id: 'bob', label: 'bob', owner: 'U_BOB' },
    });
    const config = readAccountConfig(root);
    expect(config?.accounts.map((x) => x.id)).toEqual(['alice', 'bob']);
    const roots = new Set(
      (config?.accounts ?? []).map((x) => realpathSync(join(x.configDir, 'projects'))),
    );
    expect([...roots]).toEqual([realpathSync(join(poolProfileRoot(root), 'projects'))]);
    expect(() => assertSharedHistory(config?.accounts ?? [])).not.toThrow();
  });

  it('a pool that still shares a personal profile is refused, never quietly repaired', async () => {
    const backup = join(root, 'backup');
    mkdirSync(backup);
    symlinkSync(join(root, 'primary', 'projects'), join(backup, 'projects'));
    const legacy = JSON.stringify({
      version: 1,
      preferred: 'primary',
      accounts: [
        { id: 'primary', label: 'Primary', configDir: join(root, 'primary'), priority: 0 },
        { id: 'backup', label: 'Backup', configDir: backup, priority: 1 },
      ],
    });
    writeFileSync(join(root, 'claude-accounts.json'), legacy);
    await expect(connector().start(alice)).rejects.toBeInstanceOf(PersonalProfileShared);
    expect(readFileSync(join(root, 'claude-accounts.json'), 'utf8')).toBe(legacy);
    expect(readlinkSync(join(backup, 'projects'))).toBe(join(root, 'primary', 'projects'));
    expect(existsSync(join(root, 'claude-accounts', 'alice'))).toBe(false);
  });

  it('never signs a person in over somebody else’s profile', async () => {
    // A pool file where "alice"'s id is already taken by an unowned account.
    const pool = ensurePoolRoot(root);
    const taken = join(root, 'claude-accounts', 'alice');
    mkdirSync(taken, { recursive: true });
    symlinkSync(join(pool, 'projects'), join(taken, 'projects'));
    writeFileSync(
      join(root, 'claude-accounts.json'),
      JSON.stringify({
        version: 1,
        shared: 'pool',
        preferred: 'alice',
        accounts: [{ id: 'alice', label: 'Alice (cli)', configDir: taken, priority: 0 }],
      }),
    );
    // Her id is taken, so she gets another — and the unowned row is untouched.
    const c = connector();
    const s = await c.start(alice);
    await c.submit(s.id, alice.id, GOOD);
    const rows = readAccountConfig(root)?.accounts ?? [];
    expect(rows.find((r) => r.id === 'alice')?.owner).toBeUndefined();
    expect(rows.find((r) => r.owner === 'U_ALICE')?.id).toBe('alice-2');
    expect(existsSync(join(taken, 'fake-env.json'))).toBe(false);
  });

  it('signed in but the pool refuses it: said plainly, nothing enrolled', async () => {
    // Another (unowned) account whose profile is off the pool's history: the
    // pool is already broken, and assertSharedHistory refuses any write to it.
    ensurePoolRoot(root);
    const stray = join(root, 'stray');
    mkdirSync(join(stray, 'projects'), { recursive: true });
    writeFileSync(
      join(root, 'claude-accounts.json'),
      JSON.stringify({
        version: 1,
        shared: 'pool',
        preferred: 'stray',
        accounts: [{ id: 'stray', label: 'Stray', configDir: stray, priority: 0 }],
      }),
    );
    const c = connector();
    const s = await c.start(alice);
    const r = await c.submit(s.id, alice.id, GOOD);
    expect(r).toMatchObject({ ok: false, retry: false });
    expect(r.ok === false && r.error).toMatch(/^You signed in, but muxpad could not add/);
    expect(readAccountConfig(root)?.accounts.map((a) => a.id)).toEqual(['stray']);
  });

  it('an accounts file written before owners existed still reads', () => {
    writeFileSync(
      join(root, 'claude-accounts.json'),
      JSON.stringify({
        version: 1,
        preferred: 'primary',
        accounts: [
          { id: 'primary', label: 'Primary', configDir: join(root, 'primary'), priority: 0 },
        ],
      }),
    );
    expect(readAccountConfig(root)?.accounts[0]?.owner).toBeUndefined();
  });
});

describe('the pieces', () => {
  it('only shows links on Anthropic’s sign-in hosts', () => {
    expect(authUrlFrom('visit:\nhttps://claude.ai/oauth/authorize?x')).toBe(
      'https://claude.ai/oauth/authorize?x',
    );
    expect(authUrlFrom('visit:\nhttps://evil.example/oauth/authorize?x')).toBeNull();
    expect(authUrlFrom('https://claude.ai/settings')).toBeNull();
  });

  it('account ids are readable and never collide', () => {
    expect(ownedAccountId('alice@x.com', new Set())).toBe('alice');
    expect(ownedAccountId('alice@x.com', new Set(['alice', 'alice-2']))).toBe('alice-3');
    expect(ownedAccountId('9lives@x.com', new Set())).toBe('u-9lives');
    expect(ownedAccountId('Mary.Ann+x@x.com', new Set())).toBe('mary-ann-x');
    expect(ownedAccountId('primary@x.com', new Set(['primary']))).toBe('primary-acct');
  });

  it('the login env strips every other credential', () => {
    const env = loginEnv('/p', {
      PATH: '/bin',
      ANTHROPIC_AUTH_TOKEN: 't',
      CLAUDE_CODE_USE_BEDROCK: '1',
    });
    expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    expect(env.CLAUDE_CODE_USE_BEDROCK).toBeUndefined();
    expect(env.PATH).toBe('/bin');
  });
});
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
