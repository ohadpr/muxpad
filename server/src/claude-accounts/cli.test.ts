import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it } from 'vitest';

/**
 * THE FIRST RUN IS THE ONE THAT HAS TO WORK.
 *
 * Every assertion here is about somebody who has never configured anything.
 * The CLI used to answer them with `No Claude account pool configured` and
 * exit 1 — an error message for the state that 100% of installs start in,
 * which reads as a broken muxpad and offers no way forward. These tests pin
 * the two halves of the fix: a single account is a REPORTABLE state, and
 * `add` is one command that leaves a working pool behind.
 *
 * Run against the TypeScript source through tsx so a stale `dist` cannot make
 * them pass. The real CLI is this file with `node dist/...`.
 */
const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = join(HERE, 'cli.ts');
const TSX = resolve(HERE, '..', '..', 'node_modules', '.bin', 'tsx');

let home: string;
let data: string;

/** A clean machine: an ordinary Claude Code profile, no muxpad account file. */
beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), 'mux-accounts-'));
  home = join(root, 'home');
  data = join(root, 'data');
  mkdirSync(join(home, '.claude', 'projects'), { recursive: true });
  mkdirSync(join(home, '.claude', 'skills'), { recursive: true });
  writeFileSync(join(home, '.claude', '.claude.json'), '{}');
  writeFileSync(join(home, '.claude', 'settings.json'), '{}');
  mkdirSync(data, { recursive: true });
});

function run(...args: string[]) {
  return runWith({}, ...args);
}
function runWith(extra: Record<string, string>, ...args: string[]) {
  const r = spawnSync(TSX, [CLI, ...args], {
    encoding: 'utf8',
    // In the temp home, not the repo: a relative --dir is resolved against the
    // caller's cwd, and a test that leaves a profile directory in `server/`
    // fails the NEXT run when the stale one no longer matches.
    cwd: home,
    env: {
      ...process.env,
      HOME: home,
      MUXPAD_DATA_DIR: data,
      // The runner reads this too; an inherited one would silently point every
      // test at the developer's own profile.
      CLAUDE_CONFIG_DIR: undefined as unknown as string,
      // Solo unless a test says otherwise (see the pool-mode block below).
      MUXPAD_AUTH_MODE: undefined as unknown as string,
      ...extra,
    },
  });
  return { out: r.stdout ?? '', err: r.stderr ?? '', code: r.status ?? 0 };
}

const config = () => JSON.parse(readFileSync(join(data, 'claude-accounts.json'), 'utf8'));

describe('one account, nothing configured', () => {
  it('reports the single login instead of failing', () => {
    const { out, code } = run('status');
    expect(code).toBe(0);
    // The account nobody wrote down: reconstructed from the same place the
    // runner would look, so the path printed is the profile actually in use.
    expect(out).toContain(join(home, '.claude'));
    expect(out).not.toMatch(/No Claude account pool configured/);
  });

  it('names the command that adds a second one', () => {
    // Discoverability IS the feature here. A user who has never heard of
    // multi-account support should learn it exists from the only verb they
    // would ever type blind.
    expect(run('status').out).toContain('muxpad claude-account add');
  });

  it('writes no config file just for being asked', () => {
    run('status');
    expect(existsSync(join(data, 'claude-accounts.json'))).toBe(false);
  });

  it('says there is nothing to prefer, rather than crashing on `use`', () => {
    const { err, code } = run('use', 'backup');
    expect(code).toBe(1);
    expect(err).toContain('add backup');
  });
});

describe('add', () => {
  it('bootstraps the pool from the login that was already there', () => {
    const { out, code } = run('add', 'backup');
    expect(code).toBe(0);
    const c = config();
    expect(c.accounts.map((a: { id: string }) => a.id)).toEqual(['primary', 'backup']);
    // The EXISTING login stays preferred. Adding a spare is not a request to
    // start using it.
    expect(c.preferred).toBe('primary');
    // Both variables, always — see `loginLine`. CLAUDE_CONFIG_DIR moves the
    // profile; the TOKEN lives in the Keychain under an item named from
    // CLAUDE_SECURESTORAGE_CONFIG_DIR, and a login done with one can land on
    // a different item from a read done with the other.
    expect(out).toContain('claude /login');
    expect(out).toContain('CLAUDE_SECURESTORAGE_CONFIG_DIR=');
  });

  it('shares the transcript root, because a failover mid-session must resume', () => {
    // A transcript written under the FIRST account has to be readable through
    // the second one's profile, or a switch mid-conversation resumes nothing.
    writeFileSync(join(home, '.claude', 'projects', 'session.jsonl'), 'first');
    run('add', 'backup');
    const link = join(data, 'claude-accounts', 'backup', 'projects');
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(link, 'session.jsonl'), 'utf8')).toBe('first');
  });

  it('shares skills and settings but never the identity file', () => {
    run('add', 'backup');
    const dir = join(data, 'claude-accounts', 'backup');
    expect(lstatSync(join(dir, 'skills')).isSymbolicLink()).toBe(true);
    expect(lstatSync(join(dir, 'settings.json')).isSymbolicLink()).toBe(true);
    // `.claude.json` carries WHO the profile is logged in as. Linking it would
    // quietly collapse the two subscriptions back into one.
    expect(existsSync(join(dir, '.claude.json'))).toBe(false);
  });

  it('refuses a duplicate id and a duplicate directory', () => {
    run('add', 'backup');
    expect(run('add', 'backup').code).toBe(1);
    expect(run('add', 'third', `--dir=${join(data, 'claude-accounts', 'backup')}`).code).toBe(1);
  });

  it('refuses an id the config schema would reject', () => {
    // Better here than as a zod error on the next read, which would fail some
    // unrelated command later.
    expect(run('add', 'Backup').code).toBe(1);
    expect(existsSync(join(data, 'claude-accounts.json'))).toBe(false);
  });
});

describe('the pool, once there is one', () => {
  it('marks the account that has no login file', () => {
    run('add', 'backup');
    expect(run('status').out).toContain('NO LOGIN FOUND');
  });

  it('keeps --json machine-readable, because the quota card parses it', () => {
    run('add', 'backup');
    const parsed = JSON.parse(run('status', '--json').out);
    expect(parsed.accounts).toHaveLength(2);
    expect(parsed.utilization.map((u: { account: string }) => u.account)).toEqual([
      'primary',
      'backup',
    ]);
  });

  it('hands preference back to a survivor when the preferred one is removed', () => {
    run('add', 'backup');
    run('use', 'backup');
    expect(config().preferred).toBe('backup');
    run('remove', 'backup');
    expect(config().preferred).toBe('primary');
  });

  it('will not remove the last account', () => {
    run('add', 'backup');
    run('remove', 'backup');
    expect(run('remove', 'primary').code).toBe(1);
  });
});

/**
 * EVERY ONE OF THESE IS A DEFECT THAT SHIPPED IN bccbb19 AND WAS FOUND BY
 * REVIEW. They are written as the reproduction, not as the fix, so a later
 * rewrite of `add` has to keep clearing the same bar.
 */
describe('the ways add used to go wrong', () => {
  it('will not enrol a second account onto the first one by a symlink', () => {
    // THE WORST ONE. configDir uniqueness compared strings, so a --dir that is
    // a link to the primary profile passed: shared history "validated"
    // (it IS the same history), and the new account sat on the primary's
    // credentials. Following the printed login line would then replace the
    // login it was meant to sit beside.
    const alias = join(home, 'alias');
    symlinkSync(join(home, '.claude'), alias);
    const { code, err } = run('add', 'backup', `--dir=${alias}`);
    expect(code).toBe(1);
    expect(err).toMatch(/already uses that directory/);
    expect(existsSync(join(data, 'claude-accounts.json'))).toBe(false);
  });

  it('refuses a destination holding its own transcript history, and links nothing', () => {
    // Sharing ran before validation, so this failed the command AFTER linking
    // the primary's settings into a profile it never joined.
    const dest = join(home, 'other-profile');
    mkdirSync(join(dest, 'projects'), { recursive: true });
    const { code } = run('add', 'backup', `--dir=${dest}`);
    expect(code).toBe(1);
    expect(existsSync(join(dest, 'settings.json'))).toBe(false);
    expect(existsSync(join(dest, 'skills'))).toBe(false);
  });

  it('writes no config a later read would reject', () => {
    // `--label=` wrote an empty label, which the schema refuses — so every
    // subsequent command, and the runner's own startup, failed on a file this
    // command had just written.
    expect(run('add', 'backup', '--label=').code).toBe(1);
    expect(existsSync(join(data, 'claude-accounts.json'))).toBe(false);
  });

  it('prints a login line that survives a space in the path', () => {
    const dest = join(home, 'Claude Backup');
    const { out } = run('add', 'backup', `--dir=${dest}`);
    expect(out).toContain(
      `CLAUDE_CONFIG_DIR='${dest}' CLAUDE_SECURESTORAGE_CONFIG_DIR='${dest}' claude /login`,
    );
  });

  it('loses no account when adds race', async () => {
    // Read-modify-write of a whole file: both read the same accounts, both
    // appended their own, and the second rename won — two successes, one
    // account, one orphaned profile directory. spawnSync cannot show this;
    // the processes have to actually overlap.
    const codes = await Promise.all(
      ['a', 'b', 'c', 'd', 'e', 'f'].map(
        (n) =>
          new Promise<number>((done) => {
            const kid = spawn(TSX, [CLI, 'add', `acct${n}`], {
              env: {
                ...process.env,
                HOME: home,
                MUXPAD_DATA_DIR: data,
                CLAUDE_CONFIG_DIR: undefined as unknown as string,
              },
              stdio: 'ignore',
            });
            kid.on('close', (code) => done(code ?? 1));
          }),
      ),
    );
    const won = codes.filter((c) => c === 0).length;
    expect(won).toBeGreaterThan(1);
    // Whatever succeeded is in the file. The old failure was successes that
    // vanished, so this compares the two counts rather than pinning either.
    expect(config().accounts).toHaveLength(won + 1);
  }, 30_000);

  it('reports an ordinary install as signed in, from the file Claude actually writes', () => {
    // The default profile keeps its identity at ~/.claude.json — BESIDE
    // ~/.claude, not inside it. Checking one path called every normal
    // single-account install "not signed in".
    //
    // THE FIXTURE USED TO MASK THIS. beforeEach writes ~/.claude/.claude.json
    // too, so the sibling fallback could be deleted and the first file would
    // still satisfy the assertion — the test passed either way. Remove the
    // inside-the-profile copy so only the sibling can answer, and assert the
    // account line itself rather than the mere absence of a string (empty
    // output contains no "NO LOGIN FOUND" either).
    rmSync(join(home, '.claude', '.claude.json'));
    writeFileSync(join(home, '.claude.json'), '{}');
    const { out, code } = run('status');
    expect(code).toBe(0);
    expect(out).toContain('primary');
    expect(out).not.toContain('NO LOGIN FOUND');
  });

  it('says so when NEITHER identity file exists', () => {
    // The inverse case, absent before: without it the assertion above could be
    // satisfied by a hasLogin() that simply always returned true.
    rmSync(join(home, '.claude', '.claude.json'));
    expect(run('status').out).toContain('NO LOGIN FOUND');
  });

  it('resolves a relative --dir rather than storing it', () => {
    const { code } = run('add', 'backup', '--dir=./rel-profile');
    expect(code).toBe(0);
    const added = config().accounts[1];
    expect(added.configDir).toBe(realpathSync(added.configDir));
  });
});

/**
 * ── A FIXED LOGIN HAS TO BE SAYABLE ──────────────────────────────────────
 *
 * "signed out" is a STICKY row, written the first time a runner saw an
 * account fail to authenticate, and nothing re-probes it. So an account whose
 * login was later fixed stayed skipped for ever: `reset` cleared cooldowns
 * only, and there was no other command. Its own help has always promised
 * "after you have fixed the account", which is precisely this case.
 */
describe('reset revives a signed-out account', () => {
  it('clears the credential row as well as the cooldown', () => {
    const src = readFileSync(join(import.meta.dirname, 'cli.ts'), 'utf8');
    const i = src.indexOf("verb === 'reset'");
    const body = src.slice(i, i + 1600);
    expect(body).toContain('DELETE FROM cooldowns WHERE account = ?');
    expect(body).toContain('DELETE FROM credentials WHERE account = ?');
  });

  it('says which of the two it actually cleared', () => {
    // "Cleared cooldown" about an account that had no cooldown and a dead
    // credential is a sentence that describes nothing the user did.
    const src = readFileSync(join(import.meta.dirname, 'cli.ts'), 'utf8');
    expect(src).toContain('signed-out mark for');
  });
});

describe('solo stays exactly as it was; team servers share a muxpad-owned profile', () => {
  const personal = () => realpathSync(join(home, '.claude'));

  it('SOLO: add shares the user’s own profile, and the file says nothing new', () => {
    expect(run('add', 'backup').code).toBe(0);
    const c = config();
    expect(c).not.toHaveProperty('shared');
    expect(c.accounts.map((a: { id: string }) => a.id)).toEqual(['primary', 'backup']);
    const dir = join(data, 'claude-accounts', 'backup');
    expect(realpathSync(join(dir, 'projects'))).toBe(join(personal(), 'projects'));
    expect(existsSync(join(data, 'claude-pool'))).toBe(false);
  });

  /** What a team-mode server boot leaves in its data directory
   *  (team/data-adopt.ts, install-mode.ts). */
  const markTeam = () =>
    writeFileSync(join(data, '.team-adopted'), 'team 2026-12-10T00:00:00.000Z\n');

  it('a TEAM data dir chooses the pool with NO MUXPAD_AUTH_MODE in the caller’s env', () => {
    // The VM incident: an admin over SSH has no systemd env. The answer has
    // to come from the data directory.
    markTeam();
    expect(run('add', 'alice').code).toBe(0);
    const c = config();
    expect(c.shared).toBe('pool');
    expect(c.accounts.map((a: { id: string }) => a.id)).toEqual(['alice']);
    expect(c.preferred).toBe('alice');
    const dir = join(data, 'claude-accounts', 'alice');
    const pool = realpathSync(join(data, 'claude-pool'));
    for (const name of ['projects', 'skills', 'plugins', 'commands', 'settings.json']) {
      const real = realpathSync(join(dir, name));
      expect(real).toBe(join(pool, name));
      expect(real.startsWith(`${personal()}/`)).toBe(false);
    }
  });

  it('the caller’s env no longer decides: MUXPAD_AUTH_MODE alone on a personal data dir stays personal', () => {
    expect(runWith({ MUXPAD_AUTH_MODE: 'tailscale' }, 'add', 'backup').code).toBe(0);
    expect(config()).not.toHaveProperty('shared');
    expect(realpathSync(join(data, 'claude-accounts', 'backup', 'projects'))).toBe(
      join(personal(), 'projects'),
    );
  });

  it('a data dir booted solo since it was team is personal again', () => {
    markTeam();
    writeFileSync(join(data, '.solo-since-team'), 'x');
    run('add', 'backup');
    expect(config()).not.toHaveProperty('shared');
  });

  it('--pool does the same on a solo install, and a second add joins the same root', () => {
    run('add', 'one', '--pool');
    run('add', 'two');
    const c = config();
    expect(c.shared).toBe('pool');
    expect(
      new Set(
        c.accounts.map((a: { configDir: string }) => realpathSync(join(a.configDir, 'projects'))),
      ).size,
    ).toBe(1);
  });

  it('an existing personal-sharing file on a TEAM box is reported, never quietly converted', () => {
    // The VM as found: written as non-pool, links already in the personal profile.
    run('add', 'backup');
    markTeam();
    const before = readFileSync(join(data, 'claude-accounts.json'), 'utf8');
    const link = join(data, 'claude-accounts', 'backup', 'projects');
    const target = realpathSync(link);

    // status says what is wrong and how to see the repair…
    const status = run('status');
    expect(status.code).toBe(0);
    expect(status.out).toContain('WARNING: this is a team server');
    expect(status.out).toContain('muxpad claude-account pool-convert');
    expect(JSON.parse(run('status', '--json').out)).toMatchObject({
      installMode: 'team',
      shared: 'first-account',
      personalProfileShared: true,
    });
    // …add refuses to make it worse…
    const add = run('add', 'third');
    expect(add.code).toBe(1);
    expect(add.err).toContain('WARNING: this is a team server');
    expect(existsSync(join(data, 'claude-accounts', 'third'))).toBe(false);
    // …and the repair only describes itself until told --yes.
    const dry = run('pool-convert');
    expect(dry.code).toBe(1);
    expect(dry.out).toMatch(/primary\s+disable/);
    expect(dry.out).toMatch(/backup\s+relink/);
    expect(dry.out).toContain('Nothing was changed');
    expect(readFileSync(join(data, 'claude-accounts.json'), 'utf8')).toBe(before);
    expect(realpathSync(link)).toBe(target);
  });

  it('pool-convert --yes repairs it: the personal profile leaves, backup joins the pool root', () => {
    run('add', 'backup');
    markTeam();
    const r = run('pool-convert', '--yes');
    expect(r.code).toBe(0);
    const c = config();
    expect(c.shared).toBe('pool');
    expect(c.accounts.find((a: { id: string }) => a.id === 'primary').enabled).toBe(false);
    expect(realpathSync(join(data, 'claude-accounts', 'backup', 'projects'))).toBe(
      join(realpathSync(join(data, 'claude-pool')), 'projects'),
    );
    // The personal profile itself is untouched.
    expect(lstatSync(join(home, '.claude', 'projects')).isSymbolicLink()).toBe(false);
    expect(run('status').out).not.toContain('WARNING');
  });

  it('use and remove keep the pool marking', () => {
    run('add', 'one', '--pool');
    run('add', 'two');
    run('use', 'two');
    expect(config()).toMatchObject({ shared: 'pool', preferred: 'two' });
    run('remove', 'one');
    expect(config()).toMatchObject({ shared: 'pool', preferred: 'two' });
  });
});
