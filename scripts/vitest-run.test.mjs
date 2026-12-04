import assert from 'node:assert/strict';
import { test } from 'node:test';
import { filtersOf, isSerialPhase, lockHolder, plan, verdict } from './vitest-run.mjs';

test('the pnpm separator and a stray --run do not swallow the filter', () => {
  assert.deepEqual(plan(['--phase=--passWithNoTests', '--', '--run', 'ChatPane.working']), [
    ['run', '--passWithNoTests', 'ChatPane.working'],
  ]);
});

test('every phase gets the filter, and tolerates matching nothing', () => {
  assert.deepEqual(
    plan([
      '--phase=--project unit',
      '--phase=--project serial --no-file-parallelism',
      '--',
      'rebase-run',
    ]),
    [
      ['run', '--project', 'unit', '--passWithNoTests', 'rebase-run'],
      ['run', '--project', 'serial', '--no-file-parallelism', '--passWithNoTests', 'rebase-run'],
    ],
  );
});

test('no filter: the full run is unchanged', () => {
  assert.deepEqual(plan(['--phase=--project unit']), [['run', '--project', 'unit']]);
});

test('a filter that matched in one phase and not the other passes', () => {
  const r = verdict(
    ['rebase-run'],
    [
      { status: 0, empty: false },
      { status: 0, empty: true },
    ],
  );
  assert.equal(r.code, 0);
});

test('a filter that matched in NO phase fails, naming the filter', () => {
  const r = verdict(
    ['ChtPaneTypo'],
    [
      { status: 0, empty: true },
      { status: 0, empty: true },
    ],
  );
  assert.equal(r.code, 1);
  assert.match(r.message, /no test file matched "ChtPaneTypo"/);
});

test('a failing phase keeps its own exit code', () => {
  assert.equal(verdict(['x'], [{ status: 2, empty: false }]).code, 2);
});

test('an unfiltered run is never judged empty here: vitest decides', () => {
  assert.equal(verdict([], [{ status: 0, empty: true }]).code, 0);
});

test('filtersOf keeps positionals only', () => {
  assert.deepEqual(filtersOf(['rebase-run', '--reporter=dot', 'ChatPane']), [
    'rebase-run',
    'ChatPane',
  ]);
});

/**
 * ── ONE SERIAL PROJECT AT A TIME ────────────────────────────────────────
 *
 * The rule existed all day and lived in a person's head and in hand-written
 * `until pgrep …; do sleep` loops. It was broken five times: four runs lost to
 * inline timeouts that pass comfortably alone, and one pair where two suites
 * collided on a tmpdir name. The fifth time, it was broken by whoever wrote
 * the fourth loop — which is the argument for it living in the runner.
 */
test('a serial phase is recognised however it is spelled, and unit is not', () => {
  assert.equal(isSerialPhase(['run', '--project', 'serial', '--no-file-parallelism']), true);
  assert.equal(isSerialPhase(['run', '--project=serial']), true);
  assert.equal(isSerialPhase(['run', '--project', 'unit']), false);
  assert.equal(isSerialPhase(['run']), false);
  // Not fooled by a FILTER that happens to be the word: `test serial` is
  // someone running the files whose name contains it, not the project.
  assert.equal(isSerialPhase(['run', '--project', 'unit', 'serial']), false);
});

test('a lock whose holder is gone is not a lock', () => {
  // A crashed run must not wedge the machine — the whole reason this waits on
  // a pid rather than on the file existing.
  assert.equal(
    lockHolder(
      () => '4242',
      () => false,
    ),
    null,
  );
  assert.equal(
    lockHolder(
      () => '4242',
      () => true,
    ),
    4242,
  );
});

test('an absent or corrupt lock file reads as free, never as held', () => {
  const boom = () => {
    throw new Error('ENOENT');
  };
  assert.equal(lockHolder(boom), null);
  assert.equal(
    lockHolder(
      () => 'not a pid',
      () => true,
    ),
    null,
  );
  assert.equal(
    lockHolder(
      () => '-1',
      () => true,
    ),
    null,
  );
});
