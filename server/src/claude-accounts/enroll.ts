/**
 * WRITING THE ACCOUNTS FILE, for the CLI and for the server.
 *
 * These lived inside `cli.ts`, which is a script: importing it runs it, argv
 * and all. Team onboarding enrols accounts from inside the server (a person
 * connects their own subscription from a browser), and it must take the same
 * lock, write the same validated file and share the same profile pieces as
 * `muxpad claude-account add` — a second copy of the rules would be a second
 * way to get a half-working pool. So the rules moved here and both import them.
 */
import {
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  renameSync,
  rmdirSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { type Account, assertSharedHistory, configSchema, readAccountConfig } from './pool.js';

export type AccountConfig = { version: 1; preferred: string; accounts: Account[] };

export const configPathFor = (dir: string) => join(dir, 'claude-accounts.json');

/** The login every Claude Code user already has. It is implicit — there is no
 *  row for it anywhere until `add` writes one — so it is reconstructed here
 *  from the same environment variable the runner would use. */
export function defaultAccount(): Account {
  return {
    id: 'primary',
    label: 'Primary',
    configDir: process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'),
    priority: 0,
    enabled: true,
  };
}

/** VALIDATED BEFORE IT REPLACES THE FILE, not when something later reads it.
 *  `--label=` wrote an empty label happily, and every subsequent command —
 *  status, and the runner's own pool startup — then failed schema validation
 *  on a file this command had just written. The write path owes the read path
 *  a file it can parse. */
export function writeConfig(dir: string, config: AccountConfig): void {
  configSchema.parse(config);
  const path = configPathFor(dir);
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}

/** SHARE IT IF THE FIRST ACCOUNT HAS IT AND THE NEW ONE DOES NOT.
 *
 * `projects` is the load-bearing one: both profiles must resolve to a single
 * transcript root or a failover mid-conversation cannot resume the session,
 * and `assertSharedHistory` refuses to run at all. The rest are shared because
 * a second subscription serves the same work — it would be a surprise for
 * skills and settings to vanish when a quota flipped.
 *
 * `.claude.json` is deliberately NOT in this list. It carries the account
 * identity; linking it would make the two profiles one login again. */
export const SHARED = ['projects', 'skills', 'plugins', 'commands', 'settings.json'];

/** WHERE A PATH ACTUALLY IS. Two accounts whose configDirs differ as strings
 *  can be one directory — `--dir=/tmp/link` where /tmp/link points at
 *  ~/.claude passed the string comparison, shared history "correctly" because
 *  it IS the same history, and enrolled a second account on the first
 *  account's credentials. Compare resolved paths; an unresolvable path is new,
 *  so it cannot collide with anything. */
export function realpathOr(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

export function shareProfile(from: string, to: string): string[] {
  const linked: string[] = [];
  for (const name of SHARED) {
    const src = join(from, name);
    const dst = join(to, name);
    if (name === 'projects') mkdirSync(src, { recursive: true });
    if (!existsSync(src)) continue;
    // lstat, not exists: a dangling symlink is "there" for the purpose of not
    // clobbering it, and existsSync follows the link and says no.
    try {
      lstatSync(dst);
      continue;
    } catch {
      /* not present — link it */
    }
    symlinkSync(src, dst);
    linked.push(name);
  }
  return linked;
}

export function unlinkShared(configDir: string, linked: string[]): void {
  for (const name of linked) {
    try {
      unlinkSync(join(configDir, name));
    } catch {
      /* best effort */
    }
  }
}

/** ONE WRITER AT A TIME. The config is a read-modify-write of a whole file, so
 *  two concurrent adds each read the same accounts, each append their own, and
 *  the second rename wins — both report success and one account is gone, its
 *  profile directory orphaned on disk. mkdir is the atomic primitive POSIX
 *  gives for this, and the lock is held for the few milliseconds the
 *  read-modify-write takes. The CLI and the server take the same lock. */
export function withConfigLock<T>(dir: string, run: () => T): T {
  const lock = `${configPathFor(dir)}.lock`;
  const deadline = Date.now() + 5_000;
  for (;;) {
    try {
      mkdirSync(lock);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (Date.now() > deadline)
        throw new Error(`Another muxpad claude-account command holds ${lock}`);
      // Synchronous sleep: the critical section is a few milliseconds, and an
      // async rewrite would buy nothing but a chance to interleave.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
  try {
    return run();
  } finally {
    try {
      rmdirSync(lock);
    } catch {
      /* already gone */
    }
  }
}

/** Refuse a destination whose own `projects` is not the pool's — checked
 *  BEFORE anything is linked into it (see `add`'s history in cli.ts). */
export function assertProjectsJoinable(configDir: string, first: Account): void {
  const ours = join(configDir, 'projects');
  let present = true;
  try {
    lstatSync(ours);
  } catch {
    present = false;
  }
  if (present && realpathOr(ours) !== realpathOr(join(first.configDir, 'projects')))
    throw new Error(
      `${ours} already exists and is not ${first.id}'s transcript history. Move it aside, or point --dir somewhere empty.`,
    );
}

// ── ACCOUNTS THAT BELONG TO A PERSON ─────────────────────────────────────
//
// Team onboarding: each person contributes their own subscription. The row
// carries `owner` (a team user id) so the pool can say whose it is, and so a
// person can be told — and only that person — when their login dies.

/** A readable, valid, unused account id for a person: `alice`, `alice-2`. */
export function ownedAccountId(email: string, taken: ReadonlySet<string>): string {
  let base = (email.split('@')[0] ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  if (!/^[a-z]/.test(base)) base = `u-${base}`.replace(/-+$/, '');
  if (base === 'u' || base === 'primary') base = `${base}-acct`;
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) if (!taken.has(`${base}-${n}`)) return `${base}-${n}`;
}

/** Where a person's profile goes, and under which id — the existing row's if
 *  they already have one (a reconnect signs the same profile in again). */
export function planOwnedAccount(
  dir: string,
  owner: { id: string; email: string },
): { id: string; configDir: string; existing: boolean } {
  const config = readAccountConfig(dir);
  const mine = config?.accounts.find((a) => a.owner === owner.id);
  if (mine) return { id: mine.id, configDir: mine.configDir, existing: true };
  const taken = new Set((config?.accounts ?? [defaultAccount()]).map((a) => a.id));
  const id = ownedAccountId(owner.email, taken);
  return { id, configDir: join(dir, 'claude-accounts', id), existing: false };
}

/** Make the profile directory and join it to the pool's shared history, so
 *  the login has somewhere to land. Nothing is written to the accounts file
 *  here: an account enters the rotation only once it is signed in. */
export function prepareOwnedProfile(dir: string, configDir: string, ownerId: string): void {
  const config = readAccountConfig(dir);
  const accounts = config?.accounts ?? [defaultAccount()];
  const first = accounts[0];
  if (!first) throw new Error('No first account to share history with');
  // A login here REPLACES whatever login the directory holds. Only ever the
  // person's own profile — never the install's, never a colleague's.
  const real = realpathOr(configDir);
  const holder = accounts.find((a) => realpathOr(a.configDir) === real);
  if (holder && holder.owner !== ownerId)
    throw new Error(`Refusing to sign in over account "${holder.id}", which is not yours`);
  assertProjectsJoinable(configDir, first);
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  shareProfile(first.configDir, configDir);
}

/**
 * Put a signed-in person's profile into the rotation (or refresh its label).
 *
 * A NEW ROW GOES LAST. Priority order is the failover order, and the install's
 * existing accounts keep their places; `preferred` is untouched. A person
 * who reconnects keeps their row, their id and their place.
 */
export function enrollOwnedAccount(
  dir: string,
  a: { id: string; configDir: string; owner: string; label: string },
): Account {
  return withConfigLock(dir, () => {
    const existing = readAccountConfig(dir);
    const accounts = existing ? [...existing.accounts] : [defaultAccount()];
    const first = accounts[0];
    if (!first) throw new Error('No first account to share history with');
    const prior = accounts.findIndex((x) => x.owner === a.owner || x.id === a.id);
    let account: Account;
    if (prior >= 0) {
      const row = accounts[prior] as Account;
      if (row.owner !== undefined && row.owner !== a.owner)
        throw new Error(`Account "${row.id}" belongs to someone else`);
      if (realpathOr(row.configDir) !== realpathOr(a.configDir))
        throw new Error(`Account "${row.id}" uses a different directory`);
      account = { ...row, label: a.label, owner: a.owner, enabled: true };
      accounts[prior] = account;
    } else {
      const real = realpathOr(a.configDir);
      const clash = accounts.find((x) => realpathOr(x.configDir) === real);
      if (clash)
        throw new Error(`Account "${clash.id}" already uses that directory (${clash.configDir})`);
      account = {
        id: a.id,
        label: a.label,
        configDir: a.configDir,
        priority: Math.max(...accounts.map((x) => x.priority)) + 1,
        enabled: true,
        owner: a.owner,
      };
      accounts.push(account);
    }
    assertSharedHistory(accounts);
    writeConfig(dir, { version: 1, preferred: existing?.preferred ?? first.id, accounts });
    return account;
  });
}
