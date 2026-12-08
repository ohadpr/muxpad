import { describe, expect, it } from 'vitest';
import { liveStatusLabel } from './live-status';

describe('liveStatusLabel', () => {
  it('hides when nothing is running at all', () => {
    expect(liveStatusLabel({ turnActive: false })).toBeNull();
  });

  // The reported bug. The bar showed something running ONLY when subagents
  // happened to exist, so an ordinary turn — the common case — left it looking
  // idle while the sidebar row for the same pane said `working`.
  it('says Working for a turn with nothing rostered', () => {
    expect(liveStatusLabel({ turnActive: true })).toBe('Working…');
  });

  it('prefers a count when there is one — it is more informative', () => {
    expect(liveStatusLabel({ subagents: 2, turnActive: true })).toBe('2 subagents');
  });

  it('singularizes one subagent', () => {
    expect(liveStatusLabel({ subagents: 1, turnActive: true })).toBe('1 subagent');
  });

  // A subagent can outlive the turn that launched it, which is why the roster
  // is checked first and independently of `turnActive`.
  it('still reports work running after the turn that launched it ended', () => {
    expect(liveStatusLabel({ subagents: 3, turnActive: false })).toBe('3 subagents');
  });

  it('treats a missing turnActive as not running, so old callers are unchanged', () => {
    expect(liveStatusLabel({})).toBeNull();
    expect(liveStatusLabel({ subagents: 2 })).toBe('2 subagents');
  });
});

/**
 * ONE POPULATION, BECAUSE THE OTHER HAS ITS OWN CORNER OF THE SCREEN.
 *
 * This cell once counted child chats and harness subagents TOGETHER and called
 * the sum "agents" — it read `5 agents` beside 2 sidebar rows. Splitting them
 * fixed the number. It did not fix the duplication: the work-drawer button
 * spins for every running child chat and opens onto its row, so the cell was
 * saying a second time what the corner already said. "Why do I see this? I
 * already have the top right sub-chat indicator."
 *
 * A harness subagent has no row ANYWHERE — not in the drawer, not in the
 * sidebar, nothing to navigate to. So the cell keeps exactly the population
 * nothing else can show, and gives up the one that is covered.
 */
describe('the cell reports only what has no row elsewhere', () => {
  it('says nothing for child chats, however many are running', () => {
    // The caller simply does not pass them — see ChatPane's `liveLabel`. With
    // no subagents and no turn of its own, the cell is silent and the spinning
    // drawer badge is the whole signal.
    expect(liveStatusLabel({ subagents: 0 })).toBeNull();
  });

  it('names subagents as themselves, never as "agents"', () => {
    // "agents" was the word that meant whichever mix happened to be running.
    // It is gone from this cell entirely, so it cannot mean the wrong one.
    for (const n of [1, 2, 5]) expect(liveStatusLabel({ subagents: n })).not.toMatch(/\bagents?\b/);
    expect(liveStatusLabel({ subagents: 5 })).toBe('5 subagents');
  });

  it('singularizes, and prefers the count to the word', () => {
    expect(liveStatusLabel({ subagents: 1 })).toBe('1 subagent');
    expect(liveStatusLabel({ subagents: 1, turnActive: true })).toBe('1 subagent');
  });

  it('says Working for a turn with no subagents, not an empty string', () => {
    expect(liveStatusLabel({ subagents: 0, turnActive: true })).toBe('Working…');
  });
});
