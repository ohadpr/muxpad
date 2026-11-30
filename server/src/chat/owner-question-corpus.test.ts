import { describe, expect, it } from 'vitest';
import { ownerAskedAQuestion } from './yield-gate.js';

/**
 * THE ANTI-OVERFIT CORPUS FOR "DID HE ASK SOMETHING?"
 *
 * This guard decides whether the owner's own message was an enquiry. Get it
 * wrong in the false-negative direction and the gate prods over a question he
 * asked — which is the complaint that started this work: "if I ask a question
 * it can come in after the answer with a stupid request and then when I come
 * in what I see is the agent's final clarification to the anti yield request."
 *
 * It was a hand-enumerated word list plus `text.endsWith('?')` behind a
 * 400-character cutoff. Measured against 959 interrogative messages of his,
 * drawn from the 28,023 in the archive, it caught 691 — a 28% MISS RATE. The
 * failures were structural, not vocabulary:
 *
 *   · the question is not the last thing in the message, because he pairs it
 *     with an instruction or an attachment path;
 *   · auxiliary inversion was read as an imperative, since `do` heads the
 *     action-verb list — so "do we keep this?" looked like an order;
 *   · he drops the question mark outright on short questions;
 *   · the length cutoff threw away long messages containing real questions.
 *
 * Rewritten around question GRAMMAR it catches 900 of 959 (94%) with ZERO
 * false positives on 2,828 real instruction messages.
 *
 * The cases are those real messages PARAPHRASED — the originals name his
 * correspondents, trades, devices and home, and this repository is public.
 * Sentence structure is preserved exactly; the subject matter is invented.
 */
const QUESTIONS: [string, string][] = [
  [
    'a question followed by an instruction',
    `who's using the server? check stats for the last 7 days.`,
  ],
  [
    'a question gating an instruction',
    'Are the markets open right now? If yes: run the card script.',
  ],
  [
    'a question followed by an attachment path',
    'Is this the drain hole? /Users/x/.muxpad/attachments/a1.jpg',
  ],
  [
    'auxiliary inversion with "do we"',
    'yeye ok man go do this. do we keep the per workspace settings then?',
  ],
  ['auxiliary inversion with "do i"', 'do i need to upgrade the client on my machines?'],
  [
    'auxiliary inversion with "do u"',
    'i see the conversation compacted. do u have full context on the agreement?',
  ],
  [
    'auxiliary inversion with "is there"',
    'Is there a way for you to compress this so it fits the share limit?',
  ],
  ['a choice, whose verb heads the action list', 'Would you do shelf or rack mounted ?'],
  ['a bare wh-question, no mark', `What's new on the channel`],
  ['a bare wh-question in caps', 'WHICH ONE TO PICK'],
  ['a bare why-question, no mark', 'Why is the upstairs access point off'],
  ['a bare how-question, no mark', `How's today`],
  ['a status opener', 'TLDR on the respawn thing. TLDR on the mobile redesign.'],
  [
    'a question mid-message',
    'for the list add sorting by role and account. can u do it with a migration?',
  ],
  // ── FOUND BY ADVERSARIAL REVIEW ───────────────────────────────────────
  // The confirmatory-tag rule was matched on the TAIL, which meant any real
  // question ending in one of those words was vetoed. Every one of these went
  // true -> false when the rule was added, i.e. the gate would prod over a
  // question he actually asked — the exact failure the rule sits next to.
  ['a real question ending in "correct?"', 'Is the migration script correct?'],
  ['a real question ending in "ok?"', 'did the deploy go ok?'],
  ['a real question ending in "clear?"', 'Is the new default clear?'],
  ['a real question ending in "right?"', 'is the second number the denominator right?'],
];
const NOT_QUESTIONS: [string, string][] = [
  ['a plain imperative', 'add the holiday guard to both scripts so they exit silently'],
  ['a polite imperative wearing a question mark', 'Can you fix the row ordering?'],
  ['a brief closing with a confirmatory tag', `${'context '.repeat(60)}does that make sense?`],
  ['a brief closing with a comma tag', `${'background '.repeat(40)}, right?`],
  ['a bare tag on its own', 'ok?'],
  ['a deictic tag after a brief', `${'detail '.repeat(30)}does that make sense?`],
  ['an imperative opening with a status word', 'update the broker and then run the installer'],
  // `when`/`where` open circumstantial clauses, so they are deliberately NOT
  // in the bare-wh set — this real message is a BUG REPORT, not a question.
  [
    'a bug report opening with "when"',
    `when hovering over the lights there's always an empty white box`,
  ],
  [
    'an instruction that merely mentions a decision',
    'go read about the new CLI and add it as an option if it is good',
  ],
  [
    'a long directive with no question',
    'Do whatever you need to do in order to finally solve all of this stuff',
  ],
];

describe('ownerAskedAQuestion, against real owner messages', () => {
  it.each(QUESTIONS)('he asked: %s', (_l, text) => {
    expect(ownerAskedAQuestion(text)).toBe(true);
  });

  it.each(NOT_QUESTIONS)('he instructed: %s', (_l, text) => {
    expect(ownerAskedAQuestion(text)).toBe(false);
  });
});
