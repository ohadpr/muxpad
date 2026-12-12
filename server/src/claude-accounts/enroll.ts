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
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmdirSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  type Account,
  assertSharedHistory,
  configSchema,
  poolProfileRoot,
  readAccountConfig,
  readAccountConfigOrNull,
  sharedProfileRoot,
} from './pool.js';

export type AccountConfig = {
  version: 1;
  shared?: 'first-account' | 'pool' | undefined;
  preferred: string;
  accounts: Account[];
};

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
export function writeConfig(dir: string, input: AccountConfig): void {
  // An absent `shared` is the legacy meaning: leave the key out entirely, so a
  // solo file stays byte-for-byte the shape it always was.
  const { shared, ...rest } = input;
  const config: AccountConfig = shared === undefined ? rest : { ...rest, shared };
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
const STALE_LOCK_MS = 30_000;

export function withConfigLock<T>(dir: string, run: () => T): T {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lock = `${configPathFor(dir)}.lock`;
  const deadline = Date.now() + 5_000;
  for (;;) {
    try {
      mkdirSync(lock);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      // Reclaim a lock left behind by a SIGKILLed holder.
      try {
        if (Date.now() - statSync(lock).mtimeMs > STALE_LOCK_MS) {
          rmdirSync(lock);
          continue;
        }
      } catch {
        /* lock vanished concurrently — retry */
      }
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

/** Refuse a destination whose own `projects` is not the shared root's —
 *  checked BEFORE anything is linked into it (see `add`'s history in cli.ts).
 *  `root` is the directory being shared FROM: the first account's profile, or
 *  the muxpad-owned pool root. */
export function assertProjectsJoinable(configDir: string, root: string, rootName: string): void {
  const ours = join(configDir, 'projects');
  let present = true;
  try {
    lstatSync(ours);
  } catch {
    present = false;
  }
  if (present && realpathOr(ours) !== realpathOr(join(root, 'projects')))
    throw new Error(
      `${ours} already exists and is not ${rootName}'s transcript history. Move it aside, or point --dir somewhere empty.`,
    );
}

/**
 * THE MUXPAD-OWNED POOL PROFILE: `<dataDir>/claude-pool`.
 *
 * Several PEOPLE's subscriptions must share one transcript root — a session
 * that fails over mid-conversation is resumed from the same file, which is
 * what `assertSharedHistory` guarantees. Sharing it from `accounts[0]` made
 * that root one person's personal `~/.claude`: their history, and through
 * SHARED also their skills, plugins, commands and settings.json, linked into
 * every colleague's account. So the shared profile has a neutral owner:
 * muxpad. Every entry of SHARED exists here, so every link resolves here.
 */
export function ensurePoolRoot(dir: string): string {
  const root = poolProfileRoot(dir);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  for (const name of SHARED) {
    const path = join(root, name);
    if (existsSync(path)) continue;
    if (name.endsWith('.json')) writeFileSync(path, '{}\n', { mode: 0o600 });
    else mkdirSync(path, { recursive: true, mode: 0o700 });
  }
  return root;
}

/** Thrown where a pool still shares a PERSON's profile. Never fixed silently:
 *  `convertToPoolRoot` is the explicit repair. */
export class PersonalProfileShared extends Error {
  constructor(readonly source: string) {
    super(
      `This install's Claude accounts share ${source}, which is a personal Claude profile. Connecting another person here would link their account to it. An admin must first move the pool to a muxpad-owned profile (Settings → Team → Claude subscriptions).`,
    );
    this.name = 'PersonalProfileShared';
  }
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

/**
 * Where a sign-in lands, and under which id.
 *
 * ONE PERSON, SEVERAL SUBSCRIPTIONS is a normal state — it is what the pool
 * was built for (one human, several logins), and an owner may simply buy more
 * for the machine. So:
 *  - `accountId` given: RECONNECT that account. It must exist and be this
 *    person's; its row, id, label and place in the list are kept.
 *  - no `accountId`: ADD another. A fresh id and profile, labelled with the
 *    person's name, numbered from the second one ("Ana (2)").
 */
export function planOwnedAccount(
  dir: string,
  owner: { id: string; email: string; name?: string | null },
  accountId?: string,
  extraTaken?: Iterable<string>,
): { id: string; configDir: string; label: string; existing: boolean } {
  const config = readAccountConfig(dir);
  const accounts = config?.accounts ?? [];
  if (accountId !== undefined) {
    const row = accounts.find((a) => a.id === accountId);
    if (!row || row.owner !== owner.id)
      throw new Error(`No account "${accountId}" of yours to reconnect`);
    return { id: row.id, configDir: row.configDir, label: row.label, existing: true };
  }
  const taken = new Set([...accounts.map((a) => a.id), defaultAccount().id, ...(extraTaken ?? [])]);
  const id = ownedAccountId(owner.email, taken);
  const base = owner.name?.trim() || owner.email.split('@')[0] || owner.email;
  const n = accounts.filter((a) => a.owner === owner.id).length;
  return {
    id,
    configDir: join(dir, 'claude-accounts', id),
    label: n === 0 ? base : `${base} (${n + 1})`,
    existing: false,
  };
}

/**
 * Make the person's profile directory and join it to the POOL ROOT, so the
 * login has somewhere to land. Nothing is written to the accounts file here:
 * an account enters the rotation only once it is signed in.
 *
 * Only ever in pool mode. With no accounts file yet, the file this person's
 * enrolment creates will be a pool file, so linking to the pool root is
 * right. A file that shares a personal profile is refused, not repaired.
 */
export function prepareOwnedProfile(dir: string, configDir: string, ownerId: string): void {
  const config = readAccountConfig(dir);
  if (config && config.shared !== 'pool')
    throw new PersonalProfileShared(sharedProfileRoot(config, dir) ?? '(unknown)');
  // A login here REPLACES whatever login the directory holds. Only ever the
  // person's own profile — never the install's, never a colleague's.
  const real = realpathOr(configDir);
  const holder = config?.accounts.find((a) => realpathOr(a.configDir) === real);
  if (holder && holder.owner !== ownerId)
    throw new Error(`Refusing to sign in over account "${holder.id}", which is not yours`);
  const root = ensurePoolRoot(dir);
  if (real === realpathOr(root)) throw new Error('Refusing to sign in into the pool root itself');
  assertProjectsJoinable(configDir, root, 'the muxpad pool');
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  shareProfile(root, configDir);
}

/**
 * Put a signed-in person's profile into the rotation (or refresh its label).
 *
 * THE FIRST CONTRIBUTION CREATES A POOL FILE WITH NO DEFAULT ACCOUNT. The
 * install's implicit login (CLAUDE_CONFIG_DIR or ~/.claude) is somebody's
 * personal profile and is not a pool member; contributors supply credentials,
 * muxpad supplies everything else. A NEW ROW GOES LAST: priority order is the
 * failover order, and `preferred` is untouched. A person who reconnects keeps
 * their row, their id and their place.
 */
export function enrollOwnedAccount(
  dir: string,
  a: { id: string; configDir: string; owner: string; label: string },
): Account {
  return withConfigLock(dir, () => {
    const existing = readAccountConfig(dir);
    if (existing && existing.shared !== 'pool')
      throw new PersonalProfileShared(sharedProfileRoot(existing, dir) ?? '(unknown)');
    const accounts = existing ? [...existing.accounts] : [];
    // By ID, never by owner: a person may own several accounts, and adding
    // another must not overwrite the first.
    const prior = accounts.findIndex((x) => x.id === a.id);
    let account: Account;
    if (prior >= 0) {
      const row = accounts[prior] as Account;
      if (row.owner !== undefined && row.owner !== a.owner)
        throw new Error(`Account "${row.id}" belongs to someone else`);
      if (realpathOr(row.configDir) !== realpathOr(a.configDir))
        throw new Error(`Account "${row.id}" uses a different directory`);
      account = { ...row, owner: a.owner, enabled: true };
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
        priority: accounts.length ? Math.max(...accounts.map((x) => x.priority)) + 1 : 0,
        enabled: true,
        owner: a.owner,
      };
      accounts.push(account);
    }
    // Unchanged, and now satisfied by construction: every enabled account's
    // `projects` is the pool root's.
    assertSharedHistory(accounts);
    writeConfig(dir, {
      version: 1,
      shared: 'pool',
      preferred: existing?.preferred ?? account.id,
      accounts,
    });
    return account;
  });
}

// ── MOVING AN EXISTING POOL OFF A PERSONAL PROFILE ───────────────────────
//
// A file written by `muxpad claude-account add` (or by hand) shares the first
// account's directory — on most installs the operator's own ~/.claude. That
// is right for one person and wrong for a team, but the links are somebody's
// working setup, so nothing rewrites them on its own. `planPoolConversion`
// says what would change and what it costs; `convertToPoolRoot` does it, and
// only when an admin asks.

export type ConversionStep = {
  id: string;
  label: string;
  action: 'relink' | 'disable' | 'keep';
  why: string;
};
export type ConversionPlan =
  | { needed: false }
  | {
      needed: true;
      source: string;
      steps: ConversionStep[];
      /** Sentences an admin must read before confirming. */
      consequences: string[];
      /** Why it cannot be done, if it cannot. */
      blocked: string | null;
    };

/** Is any SHARED entry of this profile its OWN (not a link)? Then it is a
 *  real, personal profile — it cannot be relinked without moving somebody's
 *  files, so it leaves the pool instead. */
function ownsSharedEntries(configDir: string): boolean {
  return SHARED.some((name) => {
    try {
      return !lstatSync(join(configDir, name)).isSymbolicLink();
    } catch {
      return false;
    }
  });
}

export function planPoolConversion(dir: string): ConversionPlan {
  const config = readAccountConfigOrNull(dir);
  if (!config || config.shared === 'pool') return { needed: false };
  const source = sharedProfileRoot(config, dir) ?? '';
  const realSource = realpathOr(source);
  const steps: ConversionStep[] = config.accounts.map((a) => {
    if (!a.enabled)
      return { id: a.id, label: a.label, action: 'keep', why: 'already switched off' };
    if (!existsSync(a.configDir))
      return {
        id: a.id,
        label: a.label,
        action: 'disable',
        why: 'its profile directory is missing on disk; it leaves the pool',
      };
    if (realpathOr(a.configDir) === realSource || ownsSharedEntries(a.configDir))
      return {
        id: a.id,
        label: a.label,
        action: 'disable',
        why: 'this is a personal Claude profile, not a login muxpad created; it leaves the pool (its files are not touched)',
      };
    return {
      id: a.id,
      label: a.label,
      action: 'relink',
      why: `its links to ${source} are replaced with links to the muxpad pool profile`,
    };
  });
  const left = steps.filter((s) => s.action === 'relink');
  return {
    needed: true,
    source,
    steps,
    consequences: [
      `Accounts stop sharing ${source}. Its files are not moved, changed or deleted.`,
      `Agents on the pool lose that profile's skills, plugins, commands and settings.json (hooks, permissions, env). The pool profile starts empty; put team-wide ones in ${poolProfileRoot(dir)} deliberately.`,
      "Each muxpad Claude chat's transcript is COPIED into the pool profile so it can still resume (all at once by the admin repair in Settings; one by one, as each chat next resumes, after the CLI repair). Nothing else from the personal history is copied.",
      ...steps
        .filter((s) => s.action === 'disable')
        .map(
          (s) =>
            `"${s.label}" leaves the pool. If it is a person's subscription, they can contribute it again through Claude subscription in their menu.`,
        ),
      'New work starts on a different subscription from today’s, and the server must be restarted for the archive to follow the new history root.',
    ],
    blocked: left.length
      ? null
      : 'No account would remain in the pool. Every account is a personal profile; nothing can be relinked. Remove the accounts file (the install then runs on its default login) and let people contribute through onboarding.',
  };
}

/** Copy `<from>/<slug>/<sid>.jsonl` (and a `<sid>/` sidecar directory, where
 *  Claude keeps subagent transcripts) for exactly these sessions. Never
 *  overwrites; never deletes the original. */
export function copySessionTranscripts(
  fromProjects: string,
  toProjects: string,
  sids: Iterable<string>,
): number {
  const want = new Set([...sids].filter((x) => /^[A-Za-z0-9-]+$/.test(x)));
  if (!want.size) return 0;
  let copied = 0;
  let slugs: string[];
  try {
    slugs = readdirSync(fromProjects);
  } catch {
    return 0;
  }
  for (const slug of slugs) {
    const src = join(fromProjects, slug);
    for (const sid of want) {
      const file = join(src, `${sid}.jsonl`);
      if (!existsSync(file)) continue;
      const destDir = join(toProjects, slug);
      mkdirSync(destDir, { recursive: true, mode: 0o700 });
      const dest = join(destDir, `${sid}.jsonl`);
      if (!existsSync(dest)) {
        copyFileSync(file, dest);
        copied++;
      }
      const side = join(src, sid);
      try {
        if (statSync(side).isDirectory() && !existsSync(join(destDir, sid)))
          cpSync(side, join(destDir, sid), { recursive: true });
      } catch {
        /* no sidecar */
      }
    }
  }
  return copied;
}

/** Do the conversion `planPoolConversion` described. Admin-initiated only. */
export function convertToPoolRoot(
  dir: string,
  opts: { sids?: Iterable<string> } = {},
): { relinked: string[]; disabled: string[]; transcripts: number } {
  return withConfigLock(dir, () => {
    const plan = planPoolConversion(dir);
    if (!plan.needed) return { relinked: [], disabled: [], transcripts: 0 };
    if (plan.blocked) throw new Error(plan.blocked);
    const config = readAccountConfig(dir) as AccountConfig;
    const root = ensurePoolRoot(dir);
    const relinked: string[] = [];
    const disabled: string[] = [];
    const rollback: Array<{ link: string; prevTarget: string | null }> = [];
    try {
      const accounts = config.accounts.map((a) => {
        const step = plan.steps.find((x) => x.id === a.id);
        if (step?.action === 'disable') {
          disabled.push(a.id);
          return { ...a, enabled: false };
        }
        if (step?.action !== 'relink') return a;
        for (const name of SHARED) {
          const link = join(a.configDir, name);
          let prevTarget: string | null = null;
          try {
            if (lstatSync(link).isSymbolicLink()) {
              prevTarget = readlinkSync(link);
              unlinkSync(link);
            } else continue; // never replace a real file (ownsSharedEntries said there is none)
          } catch {
            /* absent — link it below */
          }
          symlinkSync(join(root, name), link);
          rollback.push({ link, prevTarget });
        }
        relinked.push(a.id);
        return a;
      });
      const transcripts = copySessionTranscripts(
        join(plan.source, 'projects'),
        join(root, 'projects'),
        opts.sids ?? [],
      );
      const enabled = accounts.filter((a) => a.enabled).sort((x, y) => x.priority - y.priority);
      const preferred = enabled.some((a) => a.id === config.preferred)
        ? config.preferred
        : (enabled[0] as Account).id;
      assertSharedHistory(accounts);
      writeConfig(dir, { version: 1, shared: 'pool', preferred, accounts });
      return { relinked, disabled, transcripts };
    } catch (err) {
      for (const { link, prevTarget } of rollback.reverse()) {
        try {
          unlinkSync(link);
          if (prevTarget !== null) symlinkSync(prevTarget, link);
        } catch {
          /* best effort rollback */
        }
      }
      throw err;
    }
  });
}
