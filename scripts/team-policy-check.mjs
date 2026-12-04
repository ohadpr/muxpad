#!/usr/bin/env node
// team-muxpad merge gate (review R1, L4).
//
// The personal features DECISIONS.md strips must stay stripped after every
// upstream merge — including additions git merges CLEANLY, which the
// conflict table in docs/team/UPSTREAM.md never shows a human. This checks
// the WHOLE tree (staged state when run in the repo, a plain walk otherwise),
// not the diff, so a new file in a new path is seen too.
//
//   node scripts/team-policy-check.mjs            # the repo, as staged
//   node scripts/team-policy-check.mjs --root DIR # any directory (tests)
//
// Exit 0 = clean; 1 = violations, one per line.
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Paths of the stripped features. Any tracked file matching is a violation. */
export const RETIRED_PATHS = [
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
export const INSTRUCTION_SURFACES = [
  /^server\/src\/agent-instructions\.ts$/,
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

/** CLI verbs that must not exist in scripts/muxpad. */
export const RETIRED_VERBS = [/^cmd_msgvault\s*\(\)/m, /^\s*msgvault\)\s/m];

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

function listFiles(root) {
  try {
    // The INDEX: what the merge commit will contain.
    return execFileSync('git', ['ls-files', '--cached'], { cwd: root, encoding: 'utf8' })
      .split('\n')
      .filter(Boolean);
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
    for (const re of RETIRED_PATHS)
      if (re.test(f)) problems.push(`${f}: retired path (${re})`);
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
    if (f === 'scripts/muxpad') {
      const text = readable();
      for (const re of RETIRED_VERBS)
        if (re.test(text)) problems.push(`${f}: retired CLI verb (${re})`);
    }
  }
  return problems;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const i = process.argv.indexOf('--root');
  const root = resolve(i > 0 ? process.argv[i + 1] : join(fileURLToPath(import.meta.url), '..', '..'));
  const problems = check(root);
  if (problems.length) {
    console.error('team policy check FAILED — personal features must stay stripped (DECISIONS.md):');
    for (const p of problems) console.error(`  ${p}`);
    process.exit(1);
  }
  console.log('team policy check: clean');
}
