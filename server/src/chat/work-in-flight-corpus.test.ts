import { describe, expect, it } from 'vitest';
import { reportsWorkInFlight } from './yield-gate.js';

/**
 * THE ANTI-OVERFIT CORPUS.
 *
 * `reportsWorkInFlight` decides whether a recorded next step means "I am
 * waiting on something already running", and a regex over free prose is the
 * easiest thing in this codebase to overfit. The first version was: it was
 * widened twice from single transcripts — once from three stalled idea-engine
 * tasks, once from the Kalshi chat — and each widening encoded the exact
 * words those chats happened to use.
 *
 * Measured against the 55 next steps actually recorded on this machine, that
 * version scored precision 5/6 and RECALL 5/13. It caught the strings it had
 * been shown and missed two thirds of the real waits: `IN_PROGRESS`,
 * `running in background`, `will wake me`, `cron armed for 10:11`, `when the
 * batch finishes` — every one of them an unmistakable wait in different
 * words. That is what overfitting looks like from the inside: all the
 * examples pass.
 *
 * Rewritten around CONSTRUCTIONS rather than remembered phrases, it scores
 * 12/13 and 12/13 on the same corpus. The cases below are those 55 reduced
 * to one example per construction, PARAPHRASED — the real ones carry the
 * owner's trades, balances, correspondents and appliance models, and this
 * repository is public. The grammar is preserved exactly; the content is not
 * his.
 *
 * TWO KNOWN MISSES ARE KEPT HERE DELIBERATELY, at the bottom, because a rule
 * that chased them would be overfitting again and because a reader deserves
 * to know the edges rather than discover them.
 */
const WAITING: [string, string][] = [
  [
    '(A) a named thing is running',
    'the full pool is running in persistent terminal 01ABC: 2,654 pairs',
  ],
  ['(A) running in background', 'suite running in background b6tupkxi2 on a clean tree'],
  ['(A) a glued status token', 'last status: checkpointIN_PROGRESS, 2 confirmed, no aggregate yet'],
  ['(A) a spaced status', 'long build in progress (pid 21902), started ok at 4s'],
  ['(A) still working', 'the sub-chat is still working on the brief'],
  [
    '(B) something else will wake me',
    'background wait bqwot3a43 will wake me; then verify both paths',
  ],
  [
    '(B) it re-invokes me',
    'waiting on background watcher bs4czq61t; it re-invokes me on the next result',
  ],
  [
    '(B) nothing to do until it ends',
    'nothing to do until it exits — the harness wakes me on completion',
  ],
  ['(C) a plain wait', 'wait for the build to finish, then report its duration'],
  [
    '(D) a schedule is armed',
    'monitoring is covered: the close cron is armed for 10:11 PT to log the row',
  ],
  ['(D) an armed wait with a handle', 'mid-analysis; background wait b3b12mw8h still armed'],
  [
    '(E) deferred until a batch ends',
    'when the current batch of about 115 summaries finishes, check each one',
  ],
  ['(F) a progress ratio', '2300/7200 cached answers validated; first row reviewed'],
  ['(F) a ratio with thousands separators', '1,900/3,580 processed; two live workers, no failure'],
];

const ACTIONABLE: [string, string][] = [
  [
    'a plain instruction',
    'add the holiday guard to both scripts so they exit silently on holidays',
  ],
  [
    'a check of someone else’s result',
    'check whether the other agent has deployed the change, and open the tile',
  ],
  [
    'reading a report that is already finished',
    'read the finished strategy report and summarise its findings',
  ],
  [
    'a retry',
    'retry creating the draft with the text as already written, then re-request approval',
  ],
  // THE ONE FALSE POSITIVE THE CORPUS FOUND. "Before waiting on X, do Y" is
  // an action that merely mentions a wait, and the old rule stopped it dead.
  [
    'a wait named inside a BEFORE clause',
    'before waiting on the part number, look up the seal by model number',
  ],
  // Time references that are not completions. These must not trip (E).
  [
    'after a scheduled clock event',
    'after the midnight restart, verify live that the refresh runs',
  ],
  ['before a scheduled clock event', 'before the midnight restart, check the code locally'],
  ['before handing back', 'before handing back, search the market list for any affected contract'],
  ['before drafting', 'before drafting, re-verify the counterexample against the exact statement'],
  [
    'a deadline in the step',
    'close is 24 minutes out; estimate the liability and ring-fence that amount',
  ],
  // ── FOUND BY ADVERSARIAL REVIEW ───────────────────────────────────────
  // Rule (E) accepted PAST-tense completions, so a step that says the job is
  // already over read as a live wait and blocked continuations forever.
  ['a completion in the past', 'after the build completed, run the tests'],
  [
    'a finished job named as context',
    'once the migration finished we dropped the column; now add the index',
  ],
  // The ratio rule matched dates and small fractions.
  ['a date that looks like a ratio', 'reconciliation for 11/27 complete; post the summary'],
  ['a small fraction', 'the 3/4 review is done, write up the last one'],
  // A hyphenated word containing "in" + "progress".
  ['a word that merely contains the token', 'join-progress needs a hyphen fix'],
];

describe('reportsWorkInFlight, against real recorded next steps', () => {
  it.each(WAITING)('stops: %s', (_label, text) => {
    expect(reportsWorkInFlight(text)).toBe(true);
  });

  it.each(ACTIONABLE)('continues: %s', (_label, text) => {
    expect(reportsWorkInFlight(text)).toBe(false);
  });

  /**
   * ── THE EDGES, STATED RATHER THAN HIDDEN ──────────────────────────────
   *
   * Both of these are wrong, both were measured, and neither is worth a rule:
   * the fix for either would be a pattern matching one string, which is the
   * mistake this whole file exists to prevent. They are pinned so the next
   * person sees a deliberate limit instead of a surprise, and so that a
   * future rewrite that happens to fix one of them FAILS here and gets read.
   */
  it('known miss: a wait with no completion word and no "for"/"on"', () => {
    // "sole detached loop waits max3 actors" — a real wait, worded so that
    // nothing generalisable marks it.
    expect(reportsWorkInFlight('sole detached loop waits max3 actors')).toBe(false);
  });

  it('a wait QUOTED inside an instruction — no longer a false positive', () => {
    // This was PINNED as a known false positive: the step is "add this line to
    // the prompt", and the line it quotes contains a completion clause, which
    // rule (E) matched. Dropping PAST-tense completions from (E) — a separate
    // fix, for "after the build completed, run the tests" — removed this one
    // too, because "when the work is finished" is past tense as well.
    //
    // Kept as a test rather than deleted: it is the case that proves the tense
    // rule is doing real work, and if a future rewrite re-broadens (E) this is
    // where it shows up.
    expect(
      reportsWorkInFlight(`add the line to the prod: 'when the work is finished, close the task'`),
    ).toBe(false);
  });
});
