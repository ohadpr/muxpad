import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { test } from 'node:test';
import { argvIsRead, parseHelpFlags, parseHelpShorts, reviewArgv } from './msgvault-argv.mjs';

/**
 * THE REVIEW IS THE WHOLE SECURITY SURFACE of the argv path, so it is tested
 * against msgvault's REAL help where that is available, and against fixtures
 * everywhere else so the rules hold on a machine with no msgvault at all.
 */
const HELP = {
  search: '--limit int\n--json\n--since string',
  'draft-reply': '--body string\n--all\n--json',
  'calendar create':
    '--summary string\n--from string\n--to string\n--tz string\n--attendees strings\n--account string\n--json',
  'calendar freebusy': '--from string\n--to string\n--tz string\n--account string\n--json',
  'calendar delete': '--scope string\n--account string\n--json',
  'add-account': '--json',
  stats: '--json',
};
const helpFor = (c) => HELP[c] ?? null;

test('a flag the subcommand does not have is refused', () => {
  // The gate that needs no maintenance, and the one the old verb table never
  // had: nothing checked that muxpad's hand-written flags existed.
  assert.deepEqual(reviewArgv(['search', '--limit', '5'], helpFor), {
    ok: true,
    command: 'search',
  });
  assert.match(reviewArgv(['search', '--deep'], helpFor).why, /search has no --deep/);
});

test('administering the archive is refused, however valid the flags are', () => {
  assert.match(reviewArgv(['add-account', '--json'], helpFor).why, /owner's own work/);
  for (const c of ['agent-token', 'credentials', 'export-token', 'serve', 'tui', 'import-mbox'])
    assert.equal(reviewArgv([c], helpFor).ok, false, c);
});

test('flags that change WHO THIS IS are refused even when help lists them', () => {
  // `--home` and `--config` re-point the whole archive; `--agent-*` overrides
  // the grant itself. A help text that lists them is not permission.
  for (const flag of ['--home', '--config', '--agent-url', '--local'])
    assert.match(
      reviewArgv(['search', flag, 'x'], helpFor).why,
      /not something an agent sets/,
      flag,
    );
});

test('flags that reach another person are refused', () => {
  assert.match(
    reviewArgv(['calendar', 'create', 'primary', '--attendees', 'a@b.com'], helpFor).why,
    /not something an agent sets/,
  );
});

test('…but a calendar still gets its --account and its --from TIME', () => {
  // The same flag name means identity on a draft and a time on a calendar.
  // Refusing it everywhere would have made the calendar unusable.
  assert.equal(
    reviewArgv(
      ['calendar', 'freebusy', 'primary', '--account', 'o@e.com', '--from', '2026-11-29T13:00'],
      helpFor,
    ).ok,
    true,
  );
});

test('a recurring series is never deleted wholesale', () => {
  assert.equal(
    reviewArgv(['calendar', 'delete', 'primary', '--scope', 'single'], helpFor).ok,
    true,
  );
  assert.match(
    reviewArgv(['calendar', 'delete', 'primary', '--scope', 'all'], helpFor).why,
    /too broad/,
  );
  assert.match(
    reviewArgv(['calendar', 'delete', 'primary', '--scope=future'], helpFor).why,
    /too broad/,
  );
});

test('only a read may ride a duration; anything unrecognised counts as a write', () => {
  assert.equal(argvIsRead(['search', '--limit', '5']), true);
  assert.equal(argvIsRead(['calendar', 'freebusy', 'primary']), true);
  assert.equal(argvIsRead(['draft-reply', '--body', 'hi']), false);
  assert.equal(argvIsRead(['calendar', 'create', 'primary']), false);
  // A verb nobody has heard of is a write, which is the direction a mistake
  // should fall.
  assert.equal(argvIsRead(['frobnicate']), false);
});

test('the shape of the input is checked before anything else', () => {
  assert.match(reviewArgv([], helpFor).why, /Give the msgvault arguments/);
  assert.match(reviewArgv(['--json'], helpFor).why, /must be a command/);
  assert.match(reviewArgv(['search', 5], helpFor).why, /must be strings/);
  assert.match(reviewArgv(['nosuchcommand'], helpFor).why, /no command nosuchcommand/);
});

test('parseHelpFlags reads the real binary’s help, not a shape we imagined', (t) => {
  const bin = '/usr/local/libexec/msgvault/msgvault';
  if (!existsSync(bin)) return t.skip('msgvault is not installed on this machine');
  const help = execFileSync(bin, ['search', '--help'], { encoding: 'utf8' });
  const flags = parseHelpFlags(help);
  assert.ok(flags.has('--json'), [...flags].join(' '));
  assert.ok(flags.has('--limit'), [...flags].join(' '));
  assert.ok(!flags.has('--deep'));
});

/**
 * ── A REFUSAL IS ONLY USEFUL IF IT SURVIVES THE WALL ─────────────────────
 *
 * The broker answers every exception with a fixed `Request refused or
 * invalid`, and that is right for a fault: a stack or a path must not cross
 * it. But the review's own sentences — "search has no --deep" — are the
 * whole value of the review, and without them every refusal reads as
 * "msgvault is broken". So they are TAGGED, and only tagged errors repeat.
 */
test('the review refuses through fail(), which marks the error safe to repeat', async (t) => {
  const { validateMsgvault } = await import('./msgvault.mjs');
  // WHICH OF THESE NEEDS THE INSTALLED BINARY, and why that matters here.
  //
  // reviewArgv refuses an unknown COMMAND before it looks at flags, so on a
  // machine with no msgvault every flag case answers "msgvault has no command
  // search" instead of its own sentence. CI has no msgvault, so asserting
  // those two there made this a permanently red check — which is worse than
  // useless: a red CI nobody can fix is a red CI nobody reads. The tagging
  // this test exists for is proved by the admin case, which is decided before
  // any help lookup and therefore holds everywhere.
  const installed = existsSync('/usr/local/libexec/msgvault/msgvault');
  const cases = [[['add-account'], /administers the archive/]];
  if (installed) {
    cases.push(
      [['search', '--deep'], /search has no --deep/],
      [['search', '--home', '/tmp'], /not something an agent sets/],
    );
  } else {
    t.diagnostic('msgvault not installed: the help-derived refusals are covered by helpFor stubs');
  }
  for (const [args, expected] of cases) {
    try {
      validateMsgvault('msgvault.run', { args });
      assert.fail(`expected a refusal for ${args.join(' ')}`);
    } catch (e) {
      assert.match(e.message, expected);
      assert.equal(e.refusal, true, `${args.join(' ')} must be repeatable`);
    }
  }
});

test('a positional is not mistaken for a subcommand in the refusal', () => {
  // `search x --deep` refused with "search x has no --deep", naming the
  // user's own search term as if it were a verb. A subcommand is told apart
  // from a positional by ASKING: only a subcommand has its own help.
  assert.equal(reviewArgv(['search', 'dinner', '--deep'], helpFor).why, 'search has no --deep');
  // …and a real subcommand is still named in full.
  assert.equal(
    reviewArgv(['calendar', 'create', 'primary', '--nope'], helpFor).why,
    'calendar create has no --nope',
  );
});

/**
 * THE SHAPE A FLAG VALUE MUST ARRIVE IN.
 *
 * `--body hello` and `--body=hello` are the same thing to msgvault and NOT
 * the same thing to this gate: it derives the subcommand from the non-flag
 * tokens, so a split value becomes part of the command name. `--body hello`
 * was reviewed as the command `draft-edit hello`, and the help it fetched was
 * for a verb that does not exist.
 *
 * muxpad's CLI therefore forwards `--k=v` untouched (msgvault_run_argv), and
 * this is the test that says why.
 */
test('a JOINED flag value leaves the command alone', () => {
  const help = (cmd) => (cmd === 'draft-edit' ? '--body string\n--revision int\n--json' : '');
  const joined = reviewArgv(
    ['draft-edit', '--json', '--body=hello', '--revision=2', '--', 'draft-abc'],
    help,
  );
  assert.equal(joined.ok, true);
  // The command is the VERB, with no flag value dragged into it.
  assert.ok(!joined.command.includes('hello'), joined.command);
});

test('a SPLIT flag value is swallowed into the command, which is the bug', () => {
  // Documented rather than fixed here: the gate is the broker's and changing
  // how it parses is a root install. The CLI avoids the shape instead.
  const seen = [];
  const help = (cmd) => {
    seen.push(cmd);
    return '--body string\n--json';
  };
  reviewArgv(['draft-edit', '--json', '--body', 'hello', '--', 'draft-abc'], help);
  assert.ok(
    seen.some((c) => c.includes('hello')),
    'the value ended up in the command name',
  );
});

/** The two flags the drafts bug needed, and the three the gate refuses. */
test('draft-delete and draft-edit may carry --revision', () => {
  const help = () => '--revision int\n--body string\n--json';
  for (const a of [
    ['draft-delete', '--json', '--revision=1', '--', 'd1'],
    ['draft-edit', '--json', '--body=x', '--revision=2', '--', 'd1'],
  ])
    assert.equal(reviewArgv(a, help).ok, true, a[0]);
});

test('but an agent still may not choose the mailbox', () => {
  // `--account`, `--source-id` and `--from` change WHICH IDENTITY sends, and
  // the gate refuses all three whatever help says. That is deliberate, and it
  // is also why a misdirected draft cannot be steered from here — see the
  // report on a named draft.
  const help = () => '--account string\n--source-id int\n--from string\n--json';
  for (const f of ['--account=me@x.com', '--source-id=3', '--from=me@x.com']) {
    const r = reviewArgv(['draft-reply', '--json', f, '--', '1'], help);
    assert.equal(r.ok, false, f);
    assert.match(r.why, /not something an agent sets/);
  }
});

/**
 * ── A SHORT FLAG WAS NEVER REVIEWED ─────────────────────────────────────
 *
 * The loop skipped anything not starting with `--`, so `-x` passed every
 * gate: not checked against help, not checked against the refused list.
 * Nothing in msgvault 0.22 gives a refused flag a short alias, which is the
 * only reason it was not a hole yet. Now a short flag is reviewed as the
 * long flag its help says it stands for.
 */
test('a short flag is reviewed as the long flag it stands for', () => {
  const help = (c) =>
    c === 'search'
      ? '  -n, --limit int   Maximum\n  -a, --account string   Limit\n      --json\n  -h, --help'
      : null;
  assert.equal(reviewArgv(['search', '-n', '5', '--json', '--', 'x'], help).ok, true);
  assert.equal(reviewArgv(['search', '-n5', '--', 'x'], help).ok, true);
  // A short alias of a refused flag is refused like the flag.
  assert.match(reviewArgv(['search', '-a', 'me@x.com', '--', 'x'], help).why, /--account is not/);
  assert.match(reviewArgv(['search', '-ame@x.com', '--', 'x'], help).why, /--account is not/);
  // A short flag help does not list is refused by name.
  assert.match(reviewArgv(['search', '-z', '--', 'x'], help).why, /search has no -z/);
  // After `--` it is a positional, as msgvault will read it.
  assert.equal(reviewArgv(['search', '--json', '--', '-z'], help).ok, true);
});

test('parseHelpShorts reads the real binary’s short flags', (t) => {
  const BIN = '/usr/local/libexec/msgvault/msgvault';
  if (!existsSync(BIN)) return t.skip('msgvault is not installed on this machine');
  const help = execFileSync(BIN, ['search', '--help'], { encoding: 'utf8' });
  // The map now carries BOTH facts about a short: the long flag it stands
  // for, and whether it takes a value — which is the only thing that
  // separates an inline value (`-n5`) from a bundle (`-ja`).
  assert.equal(parseHelpShorts(help).get('n')?.long, '--limit');
});

/**
 * ── A FLAG THAT WRITES A FILE, AT A PATH THE AGENT CHOSE ──────────────────
 *
 * The broker runs as its own account and can reach places the agent cannot,
 * so a path it is handed is a path the agent has borrowed privilege to write.
 * Three ways in, all found by an adversarial review and all reproduced before
 * being closed:
 *
 *  · `--log-file` and `--remote` are printed in the GLOBAL FLAGS block that
 *    every `msgvault <cmd> --help` ends with, which `parseHelpFlags` folds
 *    into the allowed set — so they were allowed on every subcommand without
 *    anyone having listed them. `--log-file=` also overrides the
 *    `--no-log-file` the broker inserts, because the payload's argv is
 *    appended after it.
 *  · `-o`/`--output` is the same primitive on the export verbs.
 *  · `-ja` was rewritten to `--json=a`, because anything after the letter was
 *    read as an inline value. In cobra, booleans BUNDLE: that is `-j` then
 *    `-a`, and `-a` alone was correctly refused the whole time.
 */
const WRITEY_HELP = `Search.

Usage:
  msgvault search [query] [flags]

Flags:
  -j, --json            output json
  -a, --account string  which account
  -o, --output string   write results to a file
  -n, --limit int       maximum
  -h, --help            help

Global Flags:
      --log-file string   write logs to this file
      --remote string     remote endpoint
`;
const review = (argv) => reviewArgv(argv, () => WRITEY_HELP);

test('refuses the flags that write a file as the broker', () => {
  assert.match(review(['search', '--log-file=/tmp/x.log', '--', 'q']).why, /--log-file is not/);
  assert.match(review(['search', '--log-file', '/tmp/x.log', '--', 'q']).why, /--log-file is not/);
  assert.match(review(['search', '-o', '/tmp/x.bin', '--', 'q']).why, /--output is not/);
  assert.match(review(['search', '--output=/tmp/x.bin', '--', 'q']).why, /--output is not/);
  assert.match(review(['search', '--remote=http://x', '--', 'q']).why, /--remote is not/);
});

test('refuses a BUNDLE of short flags, which was never reviewed', () => {
  // `-a` is forbidden; bundling it behind the allowed `-j` must not launder it.
  assert.match(review(['search', '-ja', 'me@x.com', '--', 'q']).why, /separately/);
  assert.match(review(['search', '-jo', '/tmp/x', '--', 'q']).why, /separately/);
});

test('…while an INLINE VALUE on a short that takes one still works', () => {
  // The distinction is cobra's own: `-n, --limit int` takes a value, so `-n5`
  // is a value; `-j, --json` does not, so `-ja` is two flags. Refusing both
  // would break ordinary calls, and allowing both is the hole.
  assert.equal(review(['search', '-n5', '--', 'q']).ok, true);
  assert.equal(review(['search', '-n', '5', '--', 'q']).ok, true);
  assert.equal(review(['search', '-j', '--', 'q']).ok, true);
  // A short that takes a value is still reviewed as its long flag.
  assert.match(review(['search', '-ame@x.com', '--', 'q']).why, /--account is not/);
});

test('a description word is not mistaken for a type', () => {
  // `-j, --json   output json` — "output" is the description. Reading it as a
  // type says `-j` takes a value, and `-ja` becomes `--json=a` again.
  assert.equal(parseHelpShorts(WRITEY_HELP).get('j')?.takesValue, false);
  assert.equal(parseHelpShorts(WRITEY_HELP).get('n')?.takesValue, true);
  assert.equal(parseHelpShorts(WRITEY_HELP).get('a')?.takesValue, true);
});
