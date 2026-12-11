import type { ChatAction } from '@muxpad/shared';
import { describe, expect, it } from 'vitest';
import { actionRuns, runSummary } from './action-runs';

const act = (kind: string, over: Partial<ChatAction> = {}): ChatAction =>
  ({
    id: `${kind}-${Math.random()}`,
    kind,
    title: kind,
    state: 'sent',
    at: 1,
    ...over,
  }) as ChatAction;

describe('consecutive reads fold into one row', () => {
  it('folds a run of reads', () => {
    const runs = actionRuns([act('slack.search'), act('slack.search'), act('slack.read')]);
    expect(runs).toHaveLength(1);
    expect(runs[0]?.folded).toBe(true);
    expect(runSummary(runs[0]!)).toBe('3 reads · Slack');
  });

  it('folds a run of MAIL reads, and names it the way its owner would', () => {
    // Both halves were deleted by the merge, and both failed quietly: with
    // `msgvault.*` gone from READ_ACTIONS these ten stopped folding at all
    // and rendered as ten full cards, and with the label gone the row would
    // have said "msgvault" — the product's internal name for one man's
    // mailbox — instead of "your mail".
    const runs = actionRuns([
      act('msgvault.search'),
      act('msgvault.show-message'),
      act('msgvault.show-thread'),
    ]);
    expect(runs).toHaveLength(1);
    expect(runs[0]?.folded).toBe(true);
    expect(runSummary(runs[0]!)).toBe('3 reads · your mail');
  });

  it('a single read is not a run — a fold there costs a click and saves nothing', () => {
    const runs = actionRuns([act('slack.channels')]);
    expect(runs).toHaveLength(1);
    expect(runs[0]?.folded).toBe(false);
  });

  it('a WRITE never folds, and breaks the run around it', () => {
    // The card exists because an outbound effect needs a durable record.
    // Burying it would delete the only reason it was built.
    const runs = actionRuns([
      act('slack.search'),
      act('slack.search'),
      act('slack.post'),
      act('slack.search'),
      act('slack.search'),
    ]);
    expect(runs.map((r) => [r.actions.length, r.folded])).toEqual([
      [2, true],
      [1, false],
      [2, true],
    ]);
    expect(runs[1]?.actions[0]?.kind).toBe('slack.post');
  });

  it('anything still waiting on a person stays out of the fold', () => {
    // A pending approval is the one card here you might need to act on, and a
    // fold is where a reader stops looking.
    const runs = actionRuns([
      act('slack.search'),
      act('slack.search'),
      act('slack.search', { state: 'pending' }),
      act('slack.search'),
      act('slack.search'),
    ]);
    expect(runs.map((r) => [r.actions.length, r.folded])).toEqual([
      [2, true],
      [1, false],
      [2, true],
    ]);
    expect(runs[1]?.actions[0]?.state).toBe('pending');
    expect(runs.flatMap((r) => (r.folded ? r.actions : []))).toSatisfy((kept: unknown) =>
      (kept as ChatAction[]).every((a) => a.state !== 'pending'),
    );
  });

  it('a failed read still folds — it is a read that did not happen, not an effect', () => {
    const runs = actionRuns([act('slack.search', { state: 'failed' }), act('slack.search')]);
    expect(runs[0]?.folded).toBe(true);
  });
});
