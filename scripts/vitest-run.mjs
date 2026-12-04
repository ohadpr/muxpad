#!/usr/bin/env node
/**
 * `vitest run`, with the filters you typed actually reaching vitest.
 *
 * pnpm 10 forwards a literal `--` to the script, and vitest treats everything
 * after a `--` as not-a-filter. So `pnpm --filter web test -- --run X` ran all
 * 215 web files (~35s) instead of one (~1s), and `pnpm --filter server test
 * -- --run X` ran the whole unit project and then the whole serial project
 * (6+ minutes) — the filter only ever reached the second half, and was
 * dropped there too. Measured on 2026-11-11: eleven such runs, ~13 minutes.
 *
 * Usage (from a package.json script):
 *   node ../scripts/vitest-run.mjs --phase="--project unit" --phase="--project serial --no-file-parallelism"
 * Every phase runs in order with the same user filters; the first failure
 * stops the run. With a filter, a phase that matches nothing passes, so
 * `test rebase-run` does not fail just because no serial file matches — but
 * the RUN fails when no phase matched anything. Leniency per phase, not per
 * run: otherwise `test ChtPaneTypo` would exit 0 having run zero tests, which
 * is the same lie as the one this file exists to remove.
 */
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export function plan(argv) {
  const phases = [];
  const user = [];
  for (const a of argv) {
    if (a.startsWith('--phase=')) phases.push(a.slice(8).split(' ').filter(Boolean));
    // `--` is pnpm's separator and `run` is already ours: both are noise here.
    else if (a !== '--' && a !== '--run') user.push(a);
  }
  if (phases.length === 0) phases.push([]);
  const filtered = user.some((a) => !a.startsWith('-'));
  return phases.map((p) => {
    const lenient = filtered && !p.includes('--passWithNoTests') ? ['--passWithNoTests'] : [];
    return ['run', ...p, ...lenient, ...user];
  });
}

/**
 * ── ONE SERIAL PROJECT ON THIS MACHINE AT A TIME ────────────────────────
 *
 * The `serial` project boots REAL ptyd and server processes, one file at a
 * time, and takes 6-10 minutes. Two of them at once do not just run slowly —
 * they lose each other's results: measured here five times in one day, four
 * runs killed by inline timeouts that pass comfortably in isolation
 * (subagent-stall-reap, whose longest test takes 97 s alone, blew through
 * 180 s), and one pair where a tmpdir collision (`EEXIST … muxpad-nodes-ro-`)
 * failed two unrelated files.
 *
 * It kept happening because nothing enforced it. The rule lived in a person's
 * head and in hand-written `until pgrep …; do sleep` loops, and the fifth
 * time it was broken by the author of the fourth loop. So it lives here now:
 * a serial phase WAITS for whichever one is already running.
 *
 * Waiting, not failing — a sub-agent running its own suite has done nothing
 * wrong and should not be told to come back later. And it is capped, because
 * a wedged holder must not block the machine forever: past the cap it says so
 * and runs anyway, which is the old behaviour and no worse than it.
 */
const LOCK = join(tmpdir(), 'muxpad-vitest-serial.lock');
const WAIT_CAP_MS = 20 * 60_000;
const POLL_MS = 3_000;

/** Does this phase run the serial project? */
export function isSerialPhase(args) {
  const i = args.indexOf('--project');
  return (i >= 0 && args[i + 1] === 'serial') || args.includes('--project=serial');
}

/** Who holds the lock, or null when it is absent, corrupt, or STALE — a pid
 *  that is gone took its claim with it (a crashed run must not wedge the
 *  machine). */
export function lockHolder(read = () => readFileSync(LOCK, 'utf8'), alive = isAlive) {
  let pid;
  try {
    pid = Number.parseInt(read().trim(), 10);
  } catch {
    return null;
  }
  if (!Number.isInteger(pid) || pid <= 0) return null;
  return alive(pid) ? pid : null;
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function takeSerialLock() {
  const started = Date.now();
  let said = false;
  while (lockHolder() !== null) {
    if (Date.now() - started > WAIT_CAP_MS) {
      process.stderr.write(
        `vitest-run: waited ${Math.round(WAIT_CAP_MS / 60_000)}m for the serial lock and it is still held — running anyway\n`,
      );
      break;
    }
    if (!said) {
      process.stderr.write(
        'vitest-run: another serial suite is running on this machine; waiting for it (two at once lose each other’s results)\n',
      );
      said = true;
    }
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
  try {
    mkdirSync(tmpdir(), { recursive: true });
    writeFileSync(LOCK, String(process.pid));
  } catch {
    // An unwritable tmpdir is not a reason to refuse to run tests.
  }
  return () => {
    try {
      if (
        lockHolder(
          () => readFileSync(LOCK, 'utf8'),
          () => true,
        ) === process.pid
      )
        rmSync(LOCK, { force: true });
    } catch {
      // Already gone.
    }
  };
}

/** The filters the user typed: the positional args left after plan() strips the noise. */
export function filtersOf(argv) {
  return argv.filter((a) => !a.startsWith('-'));
}

/**
 * The run's exit code. `results` holds one `{ status, empty }` per phase that
 * ran; `empty` is vitest's own "No test files found". A failing phase wins; then
 * a filtered run in which EVERY phase was empty fails, naming the filter.
 */
export function verdict(filters, results) {
  const failed = results.find((r) => r.status !== 0);
  if (failed) return { code: failed.status ?? 1 };
  if (filters.length > 0 && results.length > 0 && results.every((r) => r.empty)) {
    return { code: 1, message: `no test file matched ${filters.map((f) => `"${f}"`).join(' ')}` };
  }
  return { code: 0 };
}

const NO_FILES = /No test files found/;

/** Run one phase, streaming its output through while watching it for NO_FILES. */
function runPhase(args) {
  return new Promise((resolve) => {
    const env = { ...process.env };
    // Piping costs vitest its colours; give them back when a person is watching.
    if (process.stdout.isTTY && env.FORCE_COLOR === undefined) env.FORCE_COLOR = '1';
    const child = spawn('vitest', args, { stdio: ['inherit', 'pipe', 'pipe'], env });
    let empty = false;
    // Keep a short tail so a match split across two chunks is still seen.
    const watch = (out) => {
      let tail = '';
      return (chunk) => {
        out.write(chunk);
        tail = (tail + chunk.toString()).slice(-200);
        if (NO_FILES.test(tail)) empty = true;
      };
    };
    child.stdout.on('data', watch(process.stdout));
    child.stderr.on('data', watch(process.stderr));
    child.on('error', (err) => {
      process.stderr.write(`vitest-run: ${err.message}\n`);
      resolve({ status: 127, empty });
    });
    child.on('close', (status, signal) => resolve({ status: signal ? 1 : status, empty }));
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const runs = plan(argv);
  const filters = filtersOf(
    argv.filter((a) => !a.startsWith('--phase=') && a !== '--' && a !== '--run'),
  );
  const results = [];
  let release = null;
  // Released on every exit, including a kill: a lock that outlives its holder
  // is the wedge this is meant to prevent.
  const drop = () => {
    release?.();
    release = null;
  };
  process.on('exit', drop);
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(sig, () => {
      drop();
      process.exit(1);
    });
  }
  try {
    for (const args of runs) {
      if (isSerialPhase(args) && !release) release = await takeSerialLock();
      const r = await runPhase(args);
      results.push(r);
      if (r.status !== 0) break;
    }
  } finally {
    drop();
  }
  const v = verdict(filters, results);
  if (v.message) process.stderr.write(`\nvitest-run: ${v.message} — nothing was tested\n`);
  process.exit(v.code);
}
