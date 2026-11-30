import { describe, expect, it } from 'vitest';
import type { Task } from './TaskStore.js';
import { CONTINUATION_LIMIT, type ContinueContext, shouldContinue } from './task-continue.js';

/**
 * THE AUTONOMY DECISION, which is the part that must never surprise anybody.
 *
 * Every test here is a reason to STOP, because the expensive direction is
 * continuing: an agent handed its task back spends tokens and writes files
 * while nobody is watching. The one test that asserts `continue: true` is the
 * narrow case all the others carve out.
 */
const task = (over: Partial<Task> = {}): Task => ({
  id: 't1',
  tab_id: 'tab1',
  request: 'ship the sidebar fix',
  origin: 'agent',
  criteria: 'suite green and the row order verified',
  next_step: 'run the migration against a copy',
  state: 'open',
  evidence: null,
  created_at: 1_000,
  updated_at: 2_000,
  closed_at: null,
  continuations: 0,
  continued_from: null,
  ...over,
});

const ctx = (over: Partial<ContinueContext> = {}): ContinueContext => ({
  queued: 0,
  blocked: false,
  stopped: false,
  turnFailed: false,
  background: 0,
  ...over,
});

/**
 * THE SUB-CHAT WAIT LOOP — the failure that put this block here.
 *
 * That chat sent a brief to a sub-chat (@Investing), armed a background wait on
 * it, and said so. muxpad then handed its task back THREE TIMES while that
 * wait was still running. The transcript is three prods and three versions of
 * "still waiting", and what the owner saw in the chat was a wall of autopilot
 * messages with no result in it: "the anti yield is really fucking up".
 *
 * TWO HOLES, and they compound:
 *
 * 1. `background` was not in this context at all, so the one authoritative
 *    signal that the chat was waiting on live work could not be consulted —
 *    even though the call site had it in hand (`frame.background`) and the
 *    yield gate was already skipping on it.
 *
 * 2. THE ANTI-LOOP REWARDS SAYING "STILL WAITING". A continuation is earned by
 *    recording progress, and the hand-back message says so in capitals — so a
 *    well-behaved chat writes `task next "wait still armed"`, `updated_at`
 *    moves, `movedSince` passes, and it buys the next prod with the very act
 *    of reporting that nothing happened. Movement in the ROW is not movement
 *    in the WORLD, and the row alone cannot tell them apart.
 *
 * `reportsWorkInFlight` already existed for exactly this — its doc names three
 * other tasks that spent the whole budget of six this way. It was wired into
 * the yield gate and never into the path that actually hands tasks back.
 */
describe('a chat that is waiting on work it already started', () => {
  it('does not continue while harness-tracked background work is live', () => {
    expect(shouldContinue(task(), ctx({ background: 1 }))).toEqual({
      continue: false,
      why: 'background work is still running',
    });
  });

  it('continues once that background work has drained', () => {
    expect(shouldContinue(task(), ctx({ background: 0 })).continue).toBe(true);
  });

  it('outranks the recorded-progress check, so "still waiting" buys nothing', () => {
    // The exact shape: the budget untouched, the row freshly moved by a
    // next_step that reports no progress at all. Before this rule that read as
    // earned progress and bought continuation 2, then 3.
    const waiting = task({
      continuations: 1,
      continued_from: 2_000,
      updated_at: 3_000,
      next_step: 'Investing chat still working on the brief; background wait (b3b12mw8h) armed',
    });
    expect(shouldContinue(waiting, ctx({ background: 1 })).continue).toBe(false);
  });

  it('stops on a next step that reports work in flight even with no live count', () => {
    // The count is authoritative but not exhaustive: a wait armed on another
    // PANE is not this connection's background work, and that one's was exactly
    // that. The chat's own words are the fallback signal.
    const parked = task({
      next_step: 'Investing is still working; background wait b3b12mw8h still armed',
    });
    expect(shouldContinue(parked, ctx())).toEqual({
      continue: false,
      why: 'the recorded next step is waiting on work already running',
    });
  });

  it('stops on a progress ratio, which is the shape that spent three budgets', () => {
    const grinding = task({ next_step: '2300/7200 cached answers validated' });
    expect(shouldContinue(grinding, ctx()).continue).toBe(false);
  });

  it('still continues a next step that names an action the agent must take', () => {
    // The rule must not swallow ordinary work. "Run X" is a step; "X is
    // running" is a wait.
    expect(
      shouldContinue(task({ next_step: 'run the migration against a copy' }), ctx()).continue,
    ).toBe(true);
    expect(shouldContinue(task({ next_step: 'price the IBIT option chain' }), ctx()).continue).toBe(
      true,
    );
  });

  it('treats a null next step as no signal rather than as a wait', () => {
    expect(shouldContinue(task({ next_step: null }), ctx()).continue).toBe(true);
  });
});

describe('when muxpad hands a task back', () => {
  it('continues an open task that has recorded progress', () => {
    expect(shouldContinue(task(), ctx())).toEqual({
      continue: true,
      attempt: 1,
      limit: CONTINUATION_LIMIT,
    });
  });

  it('counts attempts up from what has already been spent', () => {
    const d = shouldContinue(task({ continuations: 3, continued_from: 1_500 }), ctx());
    expect(d).toEqual({ continue: true, attempt: 4, limit: CONTINUATION_LIMIT });
  });
});

describe('every reason not to', () => {
  it('does nothing for a chat with no task — which is every chat, until one is declared', () => {
    // The safety property of the whole feature: nothing anybody has ever run
    // changes behaviour until an agent writes a task down.
    expect(shouldContinue(null, ctx())).toEqual({ continue: false, why: 'no open task' });
  });

  it('leaves a done or blocked task alone', () => {
    expect(shouldContinue(task({ state: 'done' }), ctx()).continue).toBe(false);
    expect(shouldContinue(task({ state: 'blocked' }), ctx()).continue).toBe(false);
  });

  it('obeys Stop', () => {
    // Stop is not advice. A continuation after one would be muxpad restarting
    // work a person just cut off.
    expect(shouldContinue(task(), ctx({ stopped: true }))).toEqual({
      continue: false,
      why: 'the turn was stopped',
    });
  });

  it('does not talk over a question the chat already asked', () => {
    expect(shouldContinue(task(), ctx({ blocked: true })).continue).toBe(false);
  });

  it('yields to work already in the queue', () => {
    // The queue IS the next step, and a human's message is usually what is in
    // it — continuing here would jump their place in the line.
    expect(shouldContinue(task(), ctx({ queued: 1 }))).toEqual({
      continue: false,
      why: 'work is already queued',
    });
  });

  it('does not re-send into a turn that failed', () => {
    // A crashed turn is not evidence of progress, and the auth-heal and
    // respawn paths own recovery. Competing with them is a loop with a bill.
    expect(shouldContinue(task(), ctx({ turnFailed: true })).continue).toBe(false);
  });

  it('stops at the budget', () => {
    const d = shouldContinue(
      task({ continuations: CONTINUATION_LIMIT, continued_from: 1_500 }),
      ctx(),
    );
    expect(d).toEqual({
      continue: false,
      why: `continuation budget spent (${CONTINUATION_LIMIT})`,
    });
  });

  it('STOPS AFTER ONE when nothing was recorded — the anti-loop', () => {
    // The degenerate case that makes autonomy dangerous: an agent that cannot
    // make progress and does not know it, bouncing off the same wall at full
    // model price. A continuation is EARNED by recording progress, so an
    // untouched task gets exactly one retry and then silence.
    const stalled = task({ continuations: 1, continued_from: 2_000, updated_at: 2_000 });
    expect(shouldContinue(stalled, ctx())).toEqual({
      continue: false,
      why: 'nothing was recorded since the last continuation',
    });
    // …and one byte of recorded progress revives it.
    expect(shouldContinue({ ...stalled, updated_at: 2_001 }, ctx()).continue).toBe(true);
  });

  it('is the BUDGET that is the backstop and the progress check that is the rule', () => {
    // Stated as a test because it is the shape of the design: a task that keeps
    // moving can use all six, a task that stops moving cannot reach two.
    let t = task();
    let used = 0;
    for (let i = 0; i < 20; i++) {
      const d = shouldContinue(t, ctx());
      if (!d.continue) break;
      used++;
      t = { ...t, continuations: t.continuations + 1, continued_from: t.updated_at };
      t = { ...t, updated_at: t.updated_at + 10 }; // progress recorded
    }
    expect(used).toBe(CONTINUATION_LIMIT);
  });
});
