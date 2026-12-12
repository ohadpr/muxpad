/**
 * CONNECTING A PERSON'S CLAUDE SUBSCRIPTION, FROM A BROWSER, WITH NO TERMINAL.
 *
 * Team members get no terminal (review R3, L1), and `muxpad claude-account
 * add` ends by printing a shell line for a human to run. So the login has to
 * be driven by the server, against that person's profile directory, with the
 * person doing the only part that needs them: authorising with their own
 * Anthropic account and handing back the code.
 *
 * ── WHY THIS WORKS (checked against the installed CLI, 2.1.337) ──────────
 *
 * `claude auth login` already supports exactly this. Its OAuth flow builds TWO
 * authorise URLs for every sign-in: an automatic one whose redirect is a
 * listener on `localhost:<port>` (useless across a network), and a MANUAL one
 * whose redirect is `https://platform.claude.com/oauth/code/callback` — a page
 * that shows the person a `code#state` string to copy. The CLI prints the
 * manual URL ("If the browser didn't open, visit: …"), then reads lines from
 * stdin; a line that parses as `code#state` is exchanged for tokens with the
 * PKCE verifier the CLI holds, and the credential is saved into the profile
 * named by CLAUDE_CONFIG_DIR / CLAUDE_SECURESTORAGE_CONFIG_DIR.
 *
 * Measured with a scratch profile: stdin a PIPE (no tty) is accepted — the
 * readline is created with `terminal: isTTY`, so a piped line is read — and a
 * malformed paste is answered "That doesn't look like the full code. Copy all
 * of it, including the # in the middle." while the process keeps waiting.
 *
 * The browser the CLI tries to open is chosen from $BROWSER, falling back to
 * macOS `open`. On a server that is a window on whoever's screen is attached
 * (or nothing, headless). `BROWSER=/usr/bin/true` makes it a no-op, so the
 * only way the sign-in proceeds is the URL this module hands to the person.
 *
 * ── WHAT NEVER LEAVES THIS MODULE ────────────────────────────────────────
 *
 * The pasted code goes from the person's browser to the CLI's stdin and
 * nowhere else: it is not logged, not stored, not echoed in an error. The
 * tokens the CLI receives go straight into the profile's credential store;
 * this module never reads them, and nothing here can.
 */
import { type ChildProcessWithoutNullStreams, spawn as nodeSpawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { constants, accessSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import {
  enrollOwnedAccount,
  planOwnedAccount,
  prepareOwnedProfile,
  withConfigLock,
} from './enroll.js';
import { type Account, AccountPool, accountDataDir } from './pool.js';

export type SpawnLogin = (
  bin: string,
  args: string[],
  opts: { env: NodeJS.ProcessEnv; cwd: string },
) => ChildProcessWithoutNullStreams;

export type ConnectOwner = { id: string; email: string; name: string | null };

type Session = {
  id: string;
  owner: ConnectOwner;
  accountId: string;
  existing: boolean;
  configDir: string;
  label: string;
  child: ChildProcessWithoutNullStreams;
  stdout: string;
  stderr: string;
  exited: { code: number | null } | null;
  submitting: boolean;
  timer: NodeJS.Timeout;
  waiters: Set<() => void>;
};

export type ConnectResult =
  | { ok: true; account: Account }
  | { ok: false; error: string; retry: boolean };

/** Every host the authorise link may point at. A URL from anywhere else is
 *  not shown: this is the one link a person is told to trust with their
 *  Anthropic sign-in. */
const AUTH_HOSTS = new Set(['claude.ai', 'claude.com', 'platform.claude.com']);

/** `code#state`, both base64url-ish. Checked here so that a paste that is
 *  obviously not a code never reaches the CLI, and so that nothing but a
 *  single such token is ever written to its stdin (no newline smuggling). */
const CODE_RE = /^[A-Za-z0-9._~-]{8,1024}#[A-Za-z0-9._~-]{8,1024}$/;

const ANSI = new RegExp(
  [
    '\\u001B\\][^\\u0007\\u001B]*(?:\\u0007|\\u001B\\\\)', // OSC (incl. OSC 8 hyperlinks)
    '\\u001B\\[[0-?]*[ -/]*[@-~]', // CSI
    '\\u001B[@-Z\\\\-_]', // two-byte escapes
  ].join('|'),
  'g',
);
export const stripAnsi = (s: string) => s.replace(ANSI, '');

/** The sign-in link the CLI printed, if it has printed one we will show. */
export function authUrlFrom(stdout: string): string | null {
  const text = stripAnsi(stdout);
  for (const m of text.matchAll(/https:\/\/[^\s<>"']+/g)) {
    try {
      const u = new URL(m[0]);
      if (u.protocol === 'https:' && AUTH_HOSTS.has(u.hostname) && u.pathname.includes('/oauth/'))
        return u.toString();
    } catch {
      /* not a URL */
    }
  }
  return null;
}

/** The last thing the CLI said on stderr, as a sentence a person can read. */
function lastComplaint(stderr: string): string {
  const lines = stripAnsi(stderr)
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  return (lines.at(-1) ?? '').slice(0, 300);
}

/** The installed `claude`. The server may run under launchd with a short
 *  PATH, so the usual install location is tried after PATH. */
export function findClaudeBin(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.MUXPAD_CLAUDE_BIN) return env.MUXPAD_CLAUDE_BIN;
  const dirs = [...(env.PATH ?? '').split(delimiter), join(homedir(), '.local', 'bin')];
  for (const d of dirs) {
    if (!d) continue;
    const p = join(d, 'claude');
    try {
      accessSync(p, constants.X_OK);
      return p;
    } catch {
      /* next */
    }
  }
  return null;
}

/** The environment a login runs in: the person's profile, no browser, and
 *  none of the variables that would make the CLI use some OTHER credential. */
export function loginEnv(configDir: string, parent: NodeJS.ProcessEnv = process.env) {
  const env: NodeJS.ProcessEnv = {
    ...parent,
    CLAUDE_CONFIG_DIR: configDir,
    // Both, as accountEnv does: the credential namespace is a hash of
    // whichever is set, and the runner sets both (see pool.ts accountEnv).
    CLAUDE_SECURESTORAGE_CONFIG_DIR: configDir,
    BROWSER: existsSync('/usr/bin/true') ? '/usr/bin/true' : 'true',
  };
  for (const name of [
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_AUTH_TOKEN',
    'CLAUDE_CODE_OAUTH_TOKEN',
    'CLAUDE_CODE_USE_BEDROCK',
    'CLAUDE_CODE_USE_VERTEX',
    'CLAUDE_CODE_USE_FOUNDRY',
    'ANTHROPIC_PROFILE',
  ])
    delete env[name];
  return env;
}

/** A sign-in that is never finished is killed: the CLI holds a PKCE verifier
 *  and a localhost listener for as long as it runs. */
const SESSION_TTL_MS = 10 * 60_000;
const URL_WAIT_MS = 30_000;
const EXCHANGE_WAIT_MS = 90_000;

const exitOf = (s: Session) => s.exited;

/** SIGN-INS DO NOT OUTLIVE THE SERVER. With stdin a pipe, the CLI does not
 *  give up when its stdin closes (it only does that on a tty), so a server
 *  that exits mid-sign-in would leave it waiting, listener open, for ever.
 *  A synchronous 'exit' hook covers every exit Node gets to run; a SIGKILL
 *  of the server is not covered. */
const live = new Set<ChildProcessWithoutNullStreams>();
let hooked = false;
function reapOnExit(child: ChildProcessWithoutNullStreams): void {
  live.add(child);
  child.once('close', () => live.delete(child));
  if (hooked) return;
  hooked = true;
  process.once('exit', () => {
    for (const c of live) c.kill('SIGTERM');
  });
}

export class ClaudeConnector {
  private readonly sessions = new Map<string, Session>();
  private readonly closing = new Set<Session>();
  constructor(
    private readonly opts: {
      dir?: string;
      spawn?: SpawnLogin;
      bin?: string | null;
      ttlMs?: number;
      urlWaitMs?: number;
      exchangeWaitMs?: number;
    } = {},
  ) {}

  private get dir() {
    return this.opts.dir ?? accountDataDir();
  }

  /** The session this person has open, if any. One per person. */
  private forOwner(ownerId: string): Session | undefined {
    for (const s of this.sessions.values()) if (s.owner.id === ownerId) return s;
    return undefined;
  }

  private end(s: Session): void {
    if (!this.sessions.delete(s.id)) return;
    clearTimeout(s.timer);
    if (!s.exited) {
      this.closing.add(s);
      s.child.kill('SIGTERM');
    }
    for (const waiter of s.waiters) waiter();
  }

  cancel(ownerId: string): boolean {
    const s = this.forOwner(ownerId);
    if (!s) return false;
    this.end(s);
    return true;
  }

  /** Start a sign-in into this person's profile and return the link to show. */
  /** `accountId`: reconnect that (owned) account. Absent: add another. */
  async start(
    owner: ConnectOwner,
    accountId?: string,
  ): Promise<{ id: string; url: string; accountId: string }> {
    const previous = this.forOwner(owner.id);
    if (previous) this.end(previous);
    const bin = this.opts.bin === undefined ? findClaudeBin() : this.opts.bin;
    if (!bin) throw new Error('Claude Code is not installed on this server (no `claude` found)');
    const plan = withConfigLock(this.dir, () => {
      const active = [...this.sessions.values(), ...this.closing];
      const activeIds = active.map((x) => x.accountId);
      const p = planOwnedAccount(this.dir, owner, accountId, activeIds);
      if (active.some((x) => x.configDir === p.configDir))
        throw new Error(`A sign-in for "${p.id}" is already in progress`);
      prepareOwnedProfile(this.dir, p.configDir, owner.id);
      return p;
    });
    const spawn = this.opts.spawn ?? (nodeSpawn as unknown as SpawnLogin);
    const child = spawn(bin, ['auth', 'login', '--claudeai'], {
      env: loginEnv(plan.configDir),
      cwd: plan.configDir,
    });
    // Prevent an unhandled EPIPE on stdin from crashing the server if the CLI
    // exits right as submit() writes the code.
    child.stdin.on('error', () => {});
    const id = randomBytes(12).toString('base64url');
    const s: Session = {
      id,
      owner,
      accountId: plan.id,
      existing: plan.existing,
      configDir: plan.configDir,
      label: plan.label,
      child,
      stdout: '',
      stderr: '',
      exited: null,
      submitting: false,
      timer: setTimeout(() => this.end(s), this.opts.ttlMs ?? SESSION_TTL_MS),
      waiters: new Set(),
    };
    s.timer.unref?.();
    const poke = () => {
      for (const w of [...s.waiters]) w();
    };
    child.stdout.on('data', (b: Buffer) => {
      s.stdout += b.toString('utf8');
      poke();
    });
    child.stderr.on('data', (b: Buffer) => {
      s.stderr += b.toString('utf8');
      poke();
    });
    child.on('error', (e) => {
      s.stderr += `\n${e.message}`;
      s.exited ??= { code: null };
      poke();
    });
    // 'close' waits for stdout to finish, including the success message.
    child.on('close', (code) => {
      s.exited = { code };
      this.closing.delete(s);
      poke();
    });
    this.sessions.set(id, s);
    reapOnExit(child);
    const url = await this.until(
      s,
      () => authUrlFrom(s.stdout) ?? (s.exited ? false : null),
      this.opts.urlWaitMs ?? URL_WAIT_MS,
    );
    if (!this.sessions.has(s.id)) throw new Error('This sign-in has ended. Start again.');
    if (!url) {
      const why = lastComplaint(s.stderr) || 'Claude Code did not offer a sign-in link';
      this.end(s);
      throw new Error(why);
    }
    return { id, url, accountId: plan.id };
  }

  /**
   * Hand the person's pasted code to the waiting CLI, wait for it to finish,
   * and put the account into rotation if it signed in.
   */
  async submit(id: string, ownerId: string, rawCode: string): Promise<ConnectResult> {
    const s = this.sessions.get(id);
    if (!s || s.owner.id !== ownerId)
      return { ok: false, error: 'This sign-in has expired. Start again.', retry: false };
    const code = rawCode.trim();
    if (!CODE_RE.test(code))
      return {
        ok: false,
        error:
          "That doesn't look like the whole code. Copy all of it, including the # in the middle.",
        retry: true,
      };
    if (s.submitting)
      return { ok: false, error: 'Already checking that code — wait a moment.', retry: true };
    if (s.exited) {
      this.end(s);
      return { ok: false, error: 'This sign-in has ended. Start again.', retry: false };
    }
    const errBefore = s.stderr.length;
    s.submitting = true;
    s.child.stdin.write(`${code}\n`);
    // Either the process ends (exchanged, or refused), or it complains and
    // keeps waiting for another paste — that complaint is on stderr.
    const settled = await this.until(
      s,
      () =>
        s.exited
          ? true
          : s.stderr.length > errBefore && /\n/.test(s.stderr.slice(errBefore))
            ? 'complaint'
            : null,
      this.opts.exchangeWaitMs ?? EXCHANGE_WAIT_MS,
    );
    if (!this.sessions.has(s.id))
      return { ok: false, error: 'This sign-in has ended. Start again.', retry: false };
    if (settled === 'complaint' && !s.exited) {
      // Give an exit that is already on its way a moment to land first.
      await this.until(s, () => (s.exited ? true : null), 1_500);
      if (!this.sessions.has(s.id))
        return { ok: false, error: 'This sign-in has ended. Start again.', retry: false };
    }
    // Re-read through a function: TypeScript narrowed `s.exited` to null at
    // the check above and cannot know the exit handler has since run.
    const exited = exitOf(s);
    if (!exited) {
      const said = lastComplaint(s.stderr.slice(errBefore));
      if (said) {
        s.submitting = false;
        return { ok: false, error: said, retry: true };
      }
      this.end(s);
      return { ok: false, error: 'The sign-in did not finish in time. Start again.', retry: false };
    }
    this.end(s);
    const ok = exited.code === 0 && /Login successful/i.test(stripAnsi(s.stdout));
    if (!ok)
      return {
        ok: false,
        error: lastComplaint(s.stderr) || 'Claude Code could not complete the sign-in.',
        retry: false,
      };
    let account: Account;
    try {
      account = enrollOwnedAccount(this.dir, {
        id: s.accountId,
        configDir: s.configDir,
        owner: s.owner.id,
        label: s.label,
      });
    } catch (error) {
      // SIGNED IN, BUT NOT ENROLLED — say exactly that. The usual cause is a
      // pool that is already broken (another account's profile missing its
      // shared history), which only an admin can fix; a retry by the person
      // would sign in again and fail the same way.
      const why = error instanceof Error ? error.message : String(error);
      console.error(`[claude-accounts] ${s.owner.email} signed in but was not enrolled: ${why}`);
      return {
        ok: false,
        error: `You signed in, but muxpad could not add the account to the pool (${why}). Ask an admin.`,
        retry: false,
      };
    }
    // A FRESH LOGIN IS A HEALTHY ACCOUNT. Clear any signed-out mark now,
    // rather than waiting for the next turn on this account to prove it —
    // the person was just told it worked, and their prompt should go away.
    const pool = AccountPool.open(this.dir);
    try {
      pool?.markCredential(account.id, 'ok', 'signed in through team onboarding');
    } finally {
      pool?.close();
    }
    return { ok: true, account };
  }

  /** Resolve when `test` returns non-null (false counts as an answer), or
   *  null after `ms`. Re-tested on every output/exit event. */
  private until<T>(s: Session, test: () => T | null, ms: number): Promise<T | null> {
    return new Promise((resolve) => {
      const check = () => {
        if (!this.sessions.has(s.id)) {
          done(null);
          return true;
        }
        const v = test();
        if (v === null) return false;
        done(v);
        return true;
      };
      const timer = setTimeout(() => done(null), ms);
      const waiter = () => void check();
      const done = (v: T | null) => {
        clearTimeout(timer);
        s.waiters.delete(waiter);
        resolve(v);
      };
      if (check()) return;
      s.waiters.add(waiter);
    });
  }

  /** Is a sign-in open for this person? For the UI to resume a half-done one. */
  pending(
    ownerId: string,
  ): { id: string; url: string; accountId: string; existing: boolean } | null {
    const s = this.forOwner(ownerId);
    if (!s || s.exited) return null;
    const url = authUrlFrom(s.stdout);
    return url ? { id: s.id, url, accountId: s.accountId, existing: s.existing } : null;
  }

  /** Test/shutdown seam. */
  closeAll(): void {
    for (const s of [...this.sessions.values()]) this.end(s);
  }
}
