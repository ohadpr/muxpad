import { describe, expect, it } from 'vitest';
import { actionIsRead, finishedWord, titleForState } from './chat-actions.js';

describe('titleForState', () => {
  it('does not claim a failed act happened', () => {
    // The reported card, verbatim: "Downloaded an email attachment" in bold
    // with a small grey FAILED beside it. The loudest element was the lie.
    expect(titleForState('Downloaded an email attachment', 'failed')).toBe(
      'Tried to download an email attachment',
    );
  });

  it('says a declined act was never tried, not that it was tried and failed', () => {
    expect(titleForState('Posted to #eng', 'declined')).toBe('Did not post to #eng');
  });

  it('leaves a successful or waiting card exactly as the producer wrote it', () => {
    for (const state of ['sent', 'pending'] as const)
      expect(titleForState('Posted to #eng', state)).toBe('Posted to #eng');
  });

  it('leaves a verb it does not know alone rather than mangling the sentence', () => {
    expect(titleForState('Frobnicated the widget', 'failed')).toBe('Frobnicated the widget');
    expect(titleForState('', 'failed')).toBe('');
  });

  it('covers every verb the producers actually start a title with', async () => {
    // The guard against a new card type quietly landing in the fallback: the
    // same failure mode as publish wearing the "unknown integration" arrow.
    const { readFileSync } = await import('node:fs');
    // EVERY PRODUCER, not just the first one. This read slack-actions.ts
    // alone, so `Published` — which comes from publish-actions.ts and is the
    // most common card there is — was never checked.
    const src = ['publish-actions.ts']
      .map((f) => readFileSync(new URL(`../../server/src/${f}`, import.meta.url), 'utf8'))
      .join('\n');
    // BOTH QUOTE STYLES. This matched only a template literal, so
    // `() => 'Downloaded an email attachment'` and its single-quoted
    // neighbours — Counted, Ran, Checked, Added — were never checked, and the
    // guard passed with those verbs deleted from the table.
    const verbs = [...src.matchAll(/(?:=>|title:)\s*[`'"]([A-Z][a-z]+) /g)].map((m) => m[1]);
    expect(new Set(verbs).size).toBeGreaterThan(0);
    for (const needed of ['Published']) expect(verbs, needed).toContain(needed);
    for (const v of new Set(verbs))
      expect(titleForState(`${v} a thing`, 'failed'), v).toMatch(/^Tried to /);
  });
});

/**
 * ── THE HALF OF THE TABLE THE MERGE DELETED ─────────────────────────────
 *
 * `READ_ACTIONS` and `DONE_WORDS` lost every `msgvault.*` entry: the team
 * fork has no mail archive, so its copy of this file never had them and
 * nothing conflicted. Nothing failed either — both functions have a default,
 * and the default is "sent". So a finished archive SEARCH rendered as "sent",
 * a DRAFT rendered as "sent", and fifteen reads stopped folding into one row.
 *
 * The labels are computed on render, so this was retroactive: old cards in
 * old transcripts started lying too.
 */
describe('msgvault acts are classified, not defaulted', () => {
  it('a read is a read — it folds, and it did not send anything', () => {
    for (const kind of [
      'msgvault.search',
      'msgvault.show-message',
      'msgvault.show-thread',
      'msgvault.export-attachment',
      'msgvault.stats',
    ]) {
      expect(actionIsRead({ kind } as never), kind).toBe(true);
      expect(finishedWord(kind), kind).toBe('done');
    }
  });

  it('a draft was DRAFTED — it is in his own mailbox and has gone to nobody', () => {
    expect(finishedWord('msgvault.draft-reply')).toBe('drafted');
    expect(finishedWord('msgvault.draft-compose')).toBe('drafted');
    expect(finishedWord('msgvault.draft-delete')).toBe('deleted');
    expect(finishedWord('msgvault.calendar-create')).toBe('added');
  });

  it('and anything unlisted still reads as an outbound send', () => {
    expect(finishedWord('slack.post')).toBe('sent');
    expect(actionIsRead({ kind: 'slack.post' } as never)).toBe(false);
  });
});
