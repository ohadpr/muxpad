#!/usr/bin/env node
// The team gate, after unification (originally review R1, L4).
//
// ── WHAT THIS USED TO CHECK, AND WHY IT NO LONGER CAN ───────────────────
//
// In the fork it asserted that the personal features stayed DELETED: broker/,
// msgvault, the passkey UI. That was the right rule for a fork and is the
// wrong one for one codebase, where those files are present and gated by a
// seam (server/src/personal-features.ts). Keeping it would fail forever and
// teach people to pass --no-verify.
//
// What survives is the half that unification does NOT make safe: a team
// server must not SPEAK as though one person owns it. Instruction surfaces —
// the text agents actually read — must carry no personal identity, no "as the
// user", no owner's machine. A flag cannot gate a sentence.
//
// And one new rule in its place: the personal routes may be mounted from
// exactly one file, so "is this reachable in team mode" has a single answer
// rather than being re-derived from every app.route call.
//
// Checks the WHOLE tree (staged state in the repo, a plain walk otherwise),
// not the diff, so a cleanly merged new file is seen too.
//
//   node scripts/team-policy-check.mjs            # the repo, as staged
//   node scripts/team-policy-check.mjs --root DIR # any directory (tests)
//
// Exit 0 = clean; 1 = violations, one per line.
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Paths whose MOUNTING is the question, not their existence. They are allowed
 * to be in the tree — see the header — so this list is now only used to find
 * the files that may legitimately reference them.
 */
export const PERSONAL_PATHS = [
  /(^|\/)broker\//,
  /msgvault/i,
  /slack-broker/i,
  /SlackPasskey/,
  /(^|\/)web\/src\/lib\/slack-(passkey|broker|approval)/i,
];

/**
 * The surfaces agents READ (instructions, help topics, notes seeds). A
 * personal-identity instruction here is a violation even in a file that
 * merged without conflict.
 */
/**
 * STATIC surfaces only. `agent-instructions.ts` is deliberately NOT here any
 * more: since unification it holds BOTH voices — the personal topics (which
 * legitimately say msgvault, passkey, "as the user") and the team ones — and
 * selects between them at read time. A text scan cannot tell which half it is
 * looking at, so the real check moved to where the selection happens:
 * `server/src/team/instructions.test.ts` composes the TEAM selection and
 * asserts none of the personal phrases survive into it.
 */
export const INSTRUCTION_SURFACES = [
  /^server\/src\/agent-files\.ts$/,
  /^server\/src\/help\//,
  /^server\/src\/chat-mode[^/]*\.ts$/,
  /^docs\/help\//,
];

export const RETIRED_PHRASES = [
  /msgvault/i,
  /passkey/i,
  /\bAS THE USER\b/,
  /under (your|their|the user'?s) own (Slack |GitHub )?account/i,
  /\bohadpr\b/,
  /@Investing/,
  /live workstation/i,
];

/**
 * ── ONE DOOR PER MODE, AND ONLY ONE ─────────────────────────────────────
 *
 * `/api/slack` is claimed by BOTH products — the owner's broker, which waits
 * for his passkey, and the team's workspace bot, which waits for nobody. They
 * must each be mounted from exactly one file, because the failure is silent:
 * mount both and Hono resolves it by declaration order, which is how a
 * personal install quietly stopped asking for approvals after the merge.
 *
 * So this is not "one mount site" (the rule's first draft, which failed the
 * moment the team door was committed) but one PER DOOR. A third site is a
 * finding wherever it is.
 */
export const SEAM = 'server/src/personal-features.ts';
export const TEAM_DOOR = 'server/src/team/team-connectors.ts';
const DOORS = new Set([SEAM, TEAM_DOOR]);
const MOUNTS = /app\.route\(\s*['"]\/api\/(slack|msgvault|github|approvals)['"]/;

const SKIP_DIRS = new Set(['node_modules', 'dist', '.git', 'coverage']);

function walk(root, dir = root, out = []) {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walk(root, p, out);
    else out.push(relative(root, p).split('\\').join('/'));
  }
  return out;
}

/**
 * Everything the commit will contain — the index AND files that are merely
 * present and not ignored.
 *
 * `--cached` alone was the first version, and it had the one hole that
 * matters here: a file nobody has `git add`ed yet is invisible to it. The
 * team door, `server/src/team/team-connectors.ts`, arrived in exactly that
 * state — the gate reported CLEAN while the file sat untracked beside it, and
 * only started reporting the (then-wrong) violation after the commit that
 * added it. A gate that cannot see a new file cannot see a merge, because new
 * files are most of what a merge brings.
 */
function listFiles(root) {
  try {
    const out = execFileSync(
      'git',
      ['ls-files', '--cached', '--others', '--exclude-standard'],
      { cwd: root, encoding: 'utf8' },
    )
      .split('\n')
      .filter(Boolean);
    return [...new Set(out)];
  } catch {
    return walk(root);
  }
}

/** This file and its test name the patterns on purpose. */
const SELF = /^(scripts\/team-policy-check\.mjs|server\/src\/team\/policy-check\.test\.ts|docs\/team\/)/;

export function check(root) {
  const problems = [];
  for (const f of listFiles(root)) {
    if (SELF.test(f)) continue;
    const readable = () => {
      try {
        return readFileSync(join(root, f), 'utf8');
      } catch {
        return '';
      }
    };
    if (INSTRUCTION_SURFACES.some((re) => re.test(f))) {
      const text = readable();
      for (const re of RETIRED_PHRASES) {
        const m = text.match(re);
        if (m) problems.push(`${f}: retired instruction text "${m[0]}" (${re})`);
      }
    }
    // THE SEAM IS THE ONLY DOOR. A second mount would be invisible on a
    // personal install and would serve one person's archive on a team one.
    if (!DOORS.has(f) && f.endsWith('.ts') && !f.endsWith('.test.ts')) {
      const m = readable().match(MOUNTS);
      if (m) problems.push(`${f}: mounts ${m[0]} outside ${SEAM} / ${TEAM_DOOR}`);
    }
  }
  return problems;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const i = process.argv.indexOf('--root');
  const root = resolve(i > 0 ? process.argv[i + 1] : join(fileURLToPath(import.meta.url), '..', '..'));
  const problems = check(root);
  if (problems.length) {
    console.error(
      'team policy check FAILED — a team server must not speak as one person, and the personal routes have one door:',
    );
    for (const p of problems) console.error(`  ${p}`);
    process.exit(1);
  }
  console.log('team policy check: clean');
}
