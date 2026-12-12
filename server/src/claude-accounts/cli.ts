/**
 * `muxpad claude-account` — the whole surface of multi-subscription Claude.
 *
 * THE DEFAULT IS ONE ACCOUNT AND NO CONFIG FILE, and that is not an error
 * state. It used to be: with no `claude-accounts.json` every verb printed
 * "No Claude account pool configured" and exited 1, which tells somebody who
 * has never heard of the feature that something is broken, and tells somebody
 * who HAS no way to start. A single account is the ordinary case — your normal
 * Claude Code login, exactly as it works without muxpad — so `status` reports
 * it, says failover is off, and names the one command that turns it on.
 *
 * `add` is that command. The setup is four fiddly steps (a config dir, a
 * shared `projects` so a session survives a switch, shared skills/settings, a
 * JSON file with absolute paths) and every one of them is a way to get a
 * half-working pool. Doing them by hand is how this repo's own second account
 * was set up; this exists so nobody has to do it twice.
 */
import { existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { dataDirMode } from '../install-mode.js';
import {
  type AccountConfig,
  assertProjectsJoinable,
  convertToPoolRoot,
  defaultAccount,
  ensurePoolRoot,
  planPoolConversion,
  realpathOr,
  shareProfile,
  unlinkShared,
  withConfigLock,
  writeConfig,
} from './enroll.js';
import {
  type Account,
  AccountPool,
  accountDataDir,
  assertSharedHistory,
  poolProfileRoot,
  readAccountConfig,
} from './pool.js';

const argv = process.argv.slice(2);
const flags = new Set(argv.filter((a) => a.startsWith('--')));
const opt = (name: string): string | undefined =>
  argv.find((a) => a.startsWith(`${name}=`))?.slice(name.length + 1);
const positional = argv.filter((a) => !a.startsWith('--'));
const [verb = 'status', id] = positional;
const json = flags.has('--json');
const dir = accountDataDir();

const USAGE = `muxpad claude-account — run Claude Code chats across more than one subscription

  status [--json]          what accounts exist, how full each one is, what is cooling off
  add <id> [--label=…] [--dir=…] [--pool]
                           create a second profile, share history with the first, enable failover
                           (--pool, or on a team server's data dir: share a muxpad-owned profile)
  remove <id>              drop an account from the pool (its profile directory is left alone)
  pool-convert [--yes]     move the accounts off a personal profile onto a muxpad-owned one
                           (prints the plan; changes nothing without --yes)
  use <id|auto>            prefer one account for new sessions; auto restores priority order
  reset <id>               clear a cooldown or a signed-out mark after you fix an account

With no accounts file muxpad uses your ordinary Claude Code login and nothing
else — one account, no failover, nothing to configure. 'add' is the step up.`;

/** Shared with the server's team onboarding — see enroll.ts. */
const write = (config: AccountConfig) => writeConfig(dir, config);
const withLock = <T>(run: () => T): T => withConfigLock(dir, run);

/** A path the user can paste back into a shell. A profile directory with a
 *  space in it printed `CLAUDE_CONFIG_DIR=/tmp/Claude Backup claude auth
 *  login`, which runs `Backup` with CLAUDE_CONFIG_DIR set — the one line whose
 *  whole job is to be copied. */
const shellQuote = (path: string) =>
  /^[A-Za-z0-9_@%+=:,./-]+$/.test(path) ? path : `'${path.replace(/'/g, `'\\''`)}'`;

function add(): void {
  if (!id || !/^[a-z][a-z0-9_-]*$/.test(id))
    throw new Error('Usage: muxpad claude-account add <id>   (lowercase letters, digits, - and _)');
  const label = opt('--label') ?? id.charAt(0).toUpperCase() + id.slice(1);
  if (!label) throw new Error('--label cannot be empty');
  const configDir = resolve(opt('--dir') ?? join(dir, 'claude-accounts', id));

  withLock(() => {
    const existing = readAccountConfig(dir);
    // ── WHICH PROFILE THE NEW ACCOUNT SHARES ──────────────────────────────
    // SOLO (the default, and every existing file without `shared`): exactly
    // as before — the implicit default login is account one, and the new
    // profile links to ITS projects/skills/settings. One person, several
    // logins, one setup.
    //
    // POOL (a file that says `shared: "pool"`, or a NEW file on a team
    // server / with --pool): the new profile links to the muxpad-owned
    // <dataDir>/claude-pool, and the default login is NOT added — on a team
    // server it is one person's personal profile.
    //
    // WHETHER THIS IS A TEAM SERVER COMES FROM THE DATA DIRECTORY, not from
    // the caller's environment (see install-mode.ts for the incident: an SSH
    // shell without the unit's MUXPAD_AUTH_MODE linked into a personal
    // profile on the team VM).
    const team = dataDirMode(dir) === 'team';
    if (existing && existing.shared !== 'pool' && team)
      throw new Error(personalOnTeam(existing.accounts[0]?.configDir ?? '(unknown)'));
    const pool = existing ? existing.shared === 'pool' : flags.has('--pool') || team;
    const accounts = existing ? [...existing.accounts] : pool ? [] : [defaultAccount()];
    if (accounts.some((a) => a.id === id)) throw new Error(`Account "${id}" already exists`);
    const first = accounts[0];
    if (!pool && !first) throw new Error('No first account to share history with');
    const real = realpathOr(configDir);
    const clash = accounts.find((a) => realpathOr(a.configDir) === real);
    if (clash)
      throw new Error(`Account "${clash.id}" already uses that directory (${clash.configDir})`);
    const root = pool ? ensurePoolRoot(dir) : (first as Account).configDir;
    if (pool && real === realpathOr(root))
      throw new Error('Refusing to use the pool root itself as an account directory');
    const rootName = pool ? 'the muxpad pool' : (first as Account).id;

    // EVERY REASON TO REFUSE, BEFORE ANYTHING IS LINKED. Sharing used to run
    // first and `assertSharedHistory` second, so a destination with its own
    // `projects` failed the command AFTER linking the first account's settings
    // into it — a profile left half-merged with one it was never joined to.
    assertProjectsJoinable(configDir, root, rootName);
    mkdirSync(configDir, { recursive: true, mode: 0o700 });
    const linked = shareProfile(root, configDir);
    const account: Account = {
      id,
      label,
      configDir,
      priority: accounts.length ? Math.max(...accounts.map((a) => a.priority)) + 1 : 0,
      enabled: true,
    };
    accounts.push(account);
    const preferred = existing?.preferred ?? (accounts[0] as Account).id;
    try {
      assertSharedHistory(accounts);
      write({ version: 1, ...(pool ? { shared: 'pool' as const } : {}), preferred, accounts });
    } catch (error) {
      // Nothing was enrolled, so leave nothing behind either.
      unlinkShared(configDir, linked);
      throw error;
    }

    console.log(`Added "${id}" (${configDir}).`);
    if (linked.length) console.log(`Shares with ${rootName}: ${linked.join(', ')}.`);
    console.log('');
    console.log('IT HAS NO LOGIN YET. Sign it in — a DIFFERENT Anthropic account:');
    console.log('');
    console.log(`  ${loginLine(configDir)}`);
    console.log('');
    console.log(`Then: muxpad claude-account status. New Claude chats prefer "${preferred}"`);
    console.log('and fall back to this one when a usage window is refused.');
  });
}

function remove(pool: AccountPool | null): void {
  withLock(() => removeLocked(pool));
}

function removeLocked(pool: AccountPool | null): void {
  const config = readAccountConfig(dir);
  if (!config) throw new Error('No accounts file — nothing to remove');
  const left = config.accounts.filter((a) => a.id !== id);
  if (left.length === config.accounts.length) throw new Error(`No such account: ${id}`);
  if (!left.length) throw new Error('At least one account must remain; delete the file instead');
  const fallback = [...left].filter((a) => a.enabled).sort((a, b) => a.priority - b.priority)[0];
  if (!fallback)
    throw new Error('At least one enabled account must remain; delete the file instead');
  const keepPreferred = left.some((a) => a.id === config.preferred && a.enabled);
  write({
    version: 1,
    shared: config.shared,
    preferred: keepPreferred ? config.preferred : fallback.id,
    accounts: left,
  });
  pool?.db.prepare('DELETE FROM cooldowns WHERE account = ?').run(id);
  pool?.db.prepare('DELETE FROM utilization WHERE account = ?').run(id);
  pool?.db.prepare('DELETE FROM credentials WHERE account = ?').run(id);
  pool?.db.prepare('DELETE FROM reservations WHERE account = ?').run(id);
  pool?.db.prepare('DELETE FROM assignments WHERE account = ?').run(id);
  console.log(`Removed "${id}" from the pool. Its profile directory was left in place.`);
}

/** WHERE CLAUDE CODE KEEPS "who is logged in".
 *
 * Inside a profile it is `<CLAUDE_CONFIG_DIR>/.claude.json`, which is what the
 * added accounts use. The DEFAULT profile is the exception: with no
 * CLAUDE_CONFIG_DIR set the file is `~/.claude.json`, beside `~/.claude` and
 * not inside it, so checking one path reported an ordinary signed-in install
 * as having no login. Both are accepted.
 *
 * It is an existence check, not an authentication: a stale or expired login
 * leaves the file in place. It answers "has this profile ever been signed in",
 * which is the question a half-finished `add` leaves open. */
/**
 * THE LOGIN LINE, AND WHY IT SETS TWO VARIABLES.
 *
 * `CLAUDE_CONFIG_DIR` moves the PROFILE — history, settings, the identity in
 * `.claude.json`. It does not move the TOKEN: on macOS that lives in the
 * Keychain, under an item the CLI names from
 * `CLAUDE_SECURESTORAGE_CONFIG_DIR`, falling back to a hash of
 * `CLAUDE_CONFIG_DIR` only when the first is undefined.
 *
 * So the namespace depends on which variable happens to be set, and a login
 * done with one can land on a different item from a read done with the other.
 * Measured here: an account logged in with `CLAUDE_CONFIG_DIR` alone wrote the
 * right email and the right account uuid into its profile and still answered
 * `Failed to authenticate: OAuth session expired and could not be refreshed`
 * on its first real call. Signed in everywhere a human would look, and not
 * signed in at all.
 *
 * Both, every time, so the hash is of one string whoever computes it — and the
 * same pair the runner uses (see accountEnv).
 */
function loginLine(configDir: string): string {
  const d = shellQuote(configDir);
  return `CLAUDE_CONFIG_DIR=${d} CLAUDE_SECURESTORAGE_CONFIG_DIR=${d} claude /login`;
}

function hasLogin(a: Account): boolean {
  if (existsSync(join(a.configDir, '.claude.json'))) return true;
  return a.configDir === join(homedir(), '.claude') && existsSync(join(homedir(), '.claude.json'));
}

/** THE NUMBER, IN WORDS. `--json` is what the quota card reads; this is what a
 *  person reads, and it is the default because a person is who types it. */
function report(pool: AccountPool | null): void {
  const config = readAccountConfig(dir);
  const accounts = config?.accounts ?? [defaultAccount()];
  const preferred = config?.preferred ?? accounts[0]?.id;
  const cooldowns = pool
    ? (pool.db
        .prepare('SELECT account, scope, until_ms, reason FROM cooldowns WHERE until_ms > ?')
        .all(Date.now()) as { account: string; scope: string; until_ms: number; reason: string }[])
    : [];
  if (json) {
    console.log(
      JSON.stringify(
        {
          configured: Boolean(config),
          // Read from the data directory (install-mode.ts), never the env.
          installMode: dataDirMode(dir),
          shared: config?.shared === 'pool' ? 'pool' : 'first-account',
          personalProfileShared:
            !!config && config.shared !== 'pool' && dataDirMode(dir) === 'team',
          preferred,
          accounts,
          cooldowns,
          // The card reads this: a signed-out account is not a number and must
          // not be drawn as one (it showed an em dash, which reads "we do not
          // know" rather than "this needs you").
          credentials: accounts.map((a) => ({
            account: a.id,
            ...(pool?.credential(a.id) ?? { state: 'ok', detail: '', updatedAt: 0, expiresAt: 0 }),
          })),
          assignments: pool?.db.prepare('SELECT * FROM assignments').all() ?? [],
          utilization: accounts.map((a) => ({ account: a.id, windows: pool?.usage(a.id) ?? [] })),
          pending:
            pool?.db.prepare('SELECT pane, session, reason, updated_at FROM pending').all() ?? [],
        },
        null,
        2,
      ),
    );
    return;
  }
  for (const a of accounts) {
    const mark = a.id === preferred ? '*' : ' ';
    const use = pool?.usage(a.id)?.[0];
    const cool = cooldowns.find((c) => c.account === a.id);
    // SIGNED OUT OUTRANKS EVERYTHING ELSE on this line, including a quota
    // block: an account that cannot authenticate is not waiting for a reset,
    // and the sentence has to name the one action that fixes it.
    const cred = pool?.credential(a.id);
    const dead = cred?.state === 'dead';
    // A mark that has EXPIRED is not the same sentence. The account is back in
    // the rotation and muxpad will try it on the next send; saying "signed
    // out" about one it is about to use would be a lie, and saying nothing at
    // all would hide a login that may still be broken.
    const retrying = cred?.state === 'ok' && cred.expiresAt > 0;
    const state = dead
      ? `signed out — run: ${loginLine(a.configDir)}`
      : cool
        ? `blocked until ${new Date(cool.until_ms).toLocaleString()} (${cool.reason})`
        : use
          ? `${Math.ceil(use.utilization)}% of ${use.scope}`
          : 'no reading yet';
    const signedIn = hasLogin(a)
      ? retrying
        ? '  — last attempt failed to authenticate; muxpad will try again on the next send'
        : ''
      : '  — NO LOGIN FOUND';
    console.log(`${mark} ${a.id.padEnd(10)} ${state}${signedIn}`);
    console.log(`  ${' '.repeat(10)} ${a.configDir}`);
  }
  console.log('');
  if (!config) {
    console.log('One account, no failover — this is the ordinary setup and needs no config file.');
    console.log('Add a second subscription:  muxpad claude-account add backup');
    return;
  }
  const n = accounts.length;
  console.log(`* preferred for new sessions. ${n} account${n === 1 ? '' : 's'} in the pool.`);
  console.log(
    config.shared === 'pool'
      ? `Shared profile: ${poolProfileRoot(dir)} (muxpad-owned).`
      : `Shared profile: ${accounts[0]?.configDir} (the first account's — right for one person's logins, not for a team).`,
  );
  console.log('A refused usage window moves new work to the next eligible account.');
  if (config.shared !== 'pool' && dataDirMode(dir) === 'team') {
    console.log('');
    console.log(personalOnTeam(accounts[0]?.configDir ?? '(unknown)'));
  }
  if (accounts.some((a) => pool?.credential(a.id).state === 'dead'))
    console.log('A signed-out account is skipped entirely; it returns on its own once you log in.');
}

/** What is wrong when a TEAM data directory's accounts share a personal
 *  profile, and the one command that repairs it. */
function personalOnTeam(source: string): string {
  return [
    `WARNING: this is a team server, but its Claude accounts share ${source} —`,
    "one person's profile. Every account's transcript history, skills, plugins,",
    'commands and settings.json are linked into it. Nothing has been changed.',
    'See what a repair would do:  muxpad claude-account pool-convert',
  ].join('\n');
}

/** The explicit repair. Prints the plan; only `--yes` changes anything. */
function poolConvert(): void {
  const plan = planPoolConversion(dir);
  if (!plan.needed) {
    console.log(
      'Nothing to do: the accounts already share the muxpad-owned pool profile (or there is no accounts file).',
    );
    return;
  }
  console.log(`The accounts share ${plan.source}.`);
  if (dataDirMode(dir) !== 'team')
    console.log(
      'This data directory is a PERSONAL install; sharing your own profile is normal here.',
    );
  console.log('');
  for (const step of plan.steps)
    console.log(`  ${step.id.padEnd(10)} ${step.action.padEnd(8)} ${step.why}`);
  console.log('');
  for (const c of plan.consequences) console.log(`  - ${c}`);
  console.log('');
  if (plan.blocked) throw new Error(plan.blocked);
  if (!flags.has('--yes')) {
    console.log('Nothing was changed. Run again with --yes to do this.');
    process.exitCode = 1;
    return;
  }
  const done = convertToPoolRoot(dir);
  console.log(
    `Done. Relinked: ${done.relinked.join(', ') || 'none'}. Left the pool: ${done.disabled.join(', ') || 'none'}.`,
  );
  console.log('Restart muxpad so the archive follows the new history root.');
}

try {
  if (verb === 'help' || flags.has('--help') || flags.has('-h')) {
    console.log(USAGE);
  } else if (verb === 'add') {
    add();
  } else if (verb === 'pool-convert') {
    poolConvert();
  } else {
    // The pool only opens when a config file exists; every verb below treats a
    // missing one as "one account", not as a failure.
    const pool = AccountPool.open(dir);
    try {
      if (verb === 'status' || verb === 'list') report(pool);
      else if (verb === 'remove') remove(pool);
      else if (verb === 'use') {
        withLock(() => {
          const config = readAccountConfig(dir);
          if (!config)
            throw new Error(
              'Only one account — nothing to prefer. Add a second: muxpad claude-account add backup',
            );
          const selected =
            id === 'auto'
              ? [...config.accounts]
                  .filter((a) => a.enabled)
                  .sort((a, b) => a.priority - b.priority)[0]
              : config.accounts.find((a) => a.id === id && a.enabled);
          if (!selected) throw new Error('Usage: muxpad claude-account use <account-id|auto>');
          assertSharedHistory(config.accounts);
          write({
            version: 1,
            shared: config.shared,
            preferred: selected.id,
            accounts: config.accounts,
          });
          console.log(
            `Preferred Claude account: ${selected.id}. Applies to new sessions; healthy running sessions keep their account.`,
          );
        });
      } else if (verb === 'reset') {
        if (!pool) throw new Error('Only one account — there is no cooldown to clear');
        if (!pool.accounts().some((a) => a.id === id))
          throw new Error('Usage: muxpad claude-account reset <account-id>');
        pool.db.prepare('DELETE FROM cooldowns WHERE account = ?').run(id);
        pool.db.prepare('DELETE FROM reservations WHERE account = ?').run(id);
        // ── AND THE SIGNED-OUT MARK ───────────────────────────────────────
        // It is a STICKY row, written the first time a runner saw this
        // account fail to authenticate, and nothing re-probes it. So an
        // account whose login has since been fixed stayed skipped for ever
        // with no command that could say otherwise — `reset` cleared
        // cooldowns only, and its own help already promises "after you have
        // fixed the account", which is exactly this case.
        const revived = pool.db.prepare('DELETE FROM credentials WHERE account = ?').run(id);
        console.log(
          revived.changes > 0
            ? `Cleared cooldown and the signed-out mark for ${id}. Blocked chats can use /retry.`
            : `Cleared cooldown for ${id}. Blocked chats can use /retry.`,
        );
      } else throw new Error(USAGE);
    } finally {
      pool?.close();
    }
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
