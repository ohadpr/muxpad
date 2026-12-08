import { describe, expect, it } from 'vitest';
import { titleForState } from './chat-actions.js';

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
    // ── READ THE TABLE, NOT THE WHOLE FILE ────────────────────────────────
    //
    // This matched `=>` or `title:` followed immediately by a quote, anywhere
    // in the producer. Two ways that went wrong, both of them silent:
    //
    //  · A title written as a TERNARY stopped being seen. `slack.post` became
    //    `(p) => (isDM(p) ? 'Sent a DM' : `Posted to …`)` and the scan found
    //    neither `Sent` nor `Posted` — so the most common card in the log was
    //    not covered by the guard that exists to cover it. The `> 10` floor
    //    below is what caught that; without a floor this test would have gone
    //    on passing while checking almost nothing.
    //  · Widening the pattern to catch ternary branches dragged in any
    //    capitalised quoted string in the file (`Invalid …`), which is not a
    //    card title and cannot be expected to read "Tried to …".
    //
    // So it reads the TITLES table itself — the thing it is actually about —
    // and every quoted phrase that starts with a capitalised word inside it.
    const slack = readFileSync(
      new URL('../../server/src/slack-actions.ts', import.meta.url),
      'utf8',
    );
    const from = slack.indexOf('const TITLES');
    const table = slack.slice(from, slack.indexOf('\n};', from));
    // publish-actions.ts writes `Published` — the most common card there is,
    // and it lives in its own producer.
    const publish = readFileSync(
      new URL('../../server/src/publish-actions.ts', import.meta.url),
      'utf8',
    );
    const verbs = [...`${table}\n${publish}`.matchAll(/[`'"]([A-Z][a-z]+) /g)].map((m) => m[1]);
    // A FLOOR, so a scan that silently stops matching fails instead of
    // passing vacuously. It is the count of what is actually there, which
    // dropped from twenty-one to seven when cards stopped being written for
    // reads and lookups — see slack-actions.ts TITLES.
    expect(new Set(verbs).size).toBeGreaterThanOrEqual(7);
    for (const needed of [
      'Posted',
      'Sent',
      'Edited',
      'Deleted',
      'Uploaded',
      'Drafted',
      'Published',
    ])
      expect(verbs, needed).toContain(needed);
    for (const v of new Set(verbs))
      expect(titleForState(`${v} a thing`, 'failed'), v).toMatch(/^Tried to /);
  });
});
