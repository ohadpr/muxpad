import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * HOW TALL AN ask_user CARD IS ALLOWED TO BE.
 *
 * Reported with a screenshot of a three-question card: "option selector is too
 * big u gotta style it so it takes less vertical space".
 *
 * Measured in a browser against that exact card — 3 questions, 12 options, the
 * real stylesheet — it was **825px**. It is now **577px**, and nothing was
 * hidden to get there: no clamp, no truncation, no text that only exists in a
 * tooltip. These are the choices a reader is deciding between, and this is the
 * one surface in the product where saving space by hiding words costs the user
 * the decision instead of costing them a scroll.
 *
 * Three declarations do the work, which is why this is a CSS-contract test and
 * not a screenshot: a picture shows the card is shorter, only the rules say
 * whether the next person puts the height back by habit.
 */
const css = readFileSync(join(import.meta.dirname, 'ChatPane.css'), 'utf8');
/**
 * The rule for EXACTLY this selector.
 *
 * Anchored at the start of a line, which it was not: a bare
 * `.chat-question-option` also matches inside
 * `.chat-question-options.-flowing .chat-question-option`, so adding any
 * descendant rule silently re-pointed these assertions at the wrong block and
 * failed them while the declarations they check were still there.
 */
const rule = (selector: string) =>
  new RegExp(
    `(?:^|\\n)\\s*${selector.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`,
  ).exec(css)?.[1] ?? '';

describe('the ask_user card’s density', () => {
  it('runs the description INLINE after its label', () => {
    // The big one. A description on its own line costs a line per option even
    // when it is four words long; sharing the line costs nothing for a short
    // one and fewer wraps for a long one.
    expect(rule('.chat-question-option')).toContain('display: block');
    const inline = /\.chat-question-option-label,\s*\.chat-question-option-desc\s*\{([^}]*)\}/.exec(
      css,
    )?.[1];
    expect(inline).toContain('display: inline');
  });

  it('puts the separator in CSS, so an option with no description gets no stray dash', () => {
    expect(rule('.chat-question-option-desc::before')).toContain('content:');
    // Every "Other…" is exactly that option, and it is in every card.
    expect(rule('.chat-question-option-desc::before')).toMatch(/—/);
  });

  it('is wide enough to stop wrapping, and still inside the chat column', () => {
    const card = rule('.chat-question');
    const width = Number(/max-width:\s*(\d+)px/.exec(card)?.[1]);
    expect(width).toBeGreaterThanOrEqual(600);
    // The transcript column is 768px (.chat-list max-width) minus its padding.
    expect(width).toBeLessThanOrEqual(728);
  });

  it('NEVER hides option text — no clamp, no ellipsis, no hidden overflow', () => {
    // Measured: at this width a 2-line clamp bought exactly 0px on the card
    // that prompted the change. It can only ever cost information.
    const opt = rule('.chat-question-option');
    expect(opt).not.toContain('line-clamp');
    expect(opt).not.toContain('text-overflow');
    expect(opt).not.toContain('overflow: hidden');
  });

  it('keeps the paddings and gaps that were measured, not the ones that felt right', () => {
    expect(rule('.chat-question')).toContain('gap: 10px');
    expect(rule('.chat-question-options')).toContain('gap: 4px');
    // 5px 10px until the polish pass: that row was ~30px tall, under the 40px
    // minimum hit area. The 40px is now the floor and the padding follows it.
    expect(rule('.chat-question-option')).toContain('padding: 9px 12px');
  });
});

/**
 * …AND THE SECOND PASS: "redesign it to take up less space and be more
 * readable."
 *
 * The first pass made each option one line. This one stops spending a whole
 * ROW on an option that is four characters long — "Yes / No" cost two rows the
 * width of the card — without touching the rule that pass established: an
 * option with a description keeps its own row, and nothing is ever hidden.
 */
describe('the second density pass', () => {
  it('flows short, undescribed choices along a wrapping row', () => {
    const flow = rule('.chat-question-options.-flowing');
    expect(flow).toContain('flex-direction: row');
    expect(flow).toContain('flex-wrap: wrap');
  });

  it('leaves the DEFAULT a column, so a described option still gets its row', () => {
    // The narrow condition is the whole safety argument: see `flowing` in
    // ChatTranscript.tsx. If this ever becomes row-by-default, a long label
    // and its description start competing for width.
    expect(rule('.chat-question-options')).toContain('flex-direction: column');
  });

  it('still hides nothing to earn the space', () => {
    const flowOpt = rule('.chat-question-options.-flowing .chat-question-option');
    for (const banned of ['line-clamp', 'text-overflow', 'overflow: hidden']) {
      expect(flowOpt).not.toContain(banned);
    }
  });

  it('demotes the category label instead of filling it', () => {
    // A filled pill beside the question was the loudest thing in the card.
    const tag = rule('.chat-question-tag');
    expect(tag).toContain('background: none');
    expect(tag).not.toContain('border-radius: 999px');
  });

  it('sets the question larger than the option labels, because it leads', () => {
    const size = (r: string) => Number(/font-size:\s*([\d.]+)rem/.exec(r)?.[1]);
    expect(size(rule('.chat-question-text'))).toBeGreaterThan(
      size(rule('.chat-question-option-label')),
    );
    // …and larger than the label above it.
    expect(size(rule('.chat-question-text'))).toBeGreaterThan(size(rule('.chat-question-tag')));
  });

  it('keeps the label INLINE, because stacking it cost a line per question', () => {
    // Measured both ways on a described two-option card: inline 157px,
    // stacked 177px. The fill was the readability problem, not the position.
    expect(rule('.chat-question-head')).toContain('align-items: baseline');
    expect(rule('.chat-question-head')).not.toContain('flex-direction: column');
  });
});

/**
 * THE POLISH PASS, from a screenshot of a two-question card: the questions
 * read as one run-on block, card and rows shared a corner radius, "Send
 * answers" looked switched off, every label was bold, and the free-text input
 * looked like a different control from the rows above it.
 */
describe('the polish pass', () => {
  const px = (r: string, prop: string) =>
    Number(new RegExp(`(?:^|;|\\n)\\s*${prop}:\\s*(\\d+)px`).exec(r)?.[1]);

  it('nests the corners: card radius = row radius + card padding', () => {
    const card = rule('.chat-question');
    const row = rule('.chat-question-option');
    expect(px(card, 'border-radius')).toBe(px(row, 'border-radius') + px(card, 'padding'));
  });

  it('separates stacked questions', () => {
    const seam = rule('.chat-question-block ~ .chat-question-block');
    expect(seam).toContain('padding-top');
    expect(seam).toContain('box-shadow');
  });

  it('gives every control a 40px hit area', () => {
    for (const sel of [
      '.chat-question-option',
      '.chat-question-other-input',
      '.chat-question-submit',
      '.chat-question-dismiss',
      '.chat-question-from-name',
    ]) {
      expect(px(rule(sel), 'min-height'), sel).toBeGreaterThanOrEqual(40);
    }
  });

  it('draws the free-text input at the same weight as the rows', () => {
    const row = rule('.chat-question-option');
    const input = rule('.chat-question-other-input');
    expect(px(input, 'border-radius')).toBe(px(row, 'border-radius'));
    expect(input).toContain('border: 1px solid var(--chat-border)');
  });

  it('does not bold every label — weight marks the selected one', () => {
    expect(rule('.chat-question-option-label')).toContain('font-weight: 500');
    expect(rule('.chat-question-option.selected .chat-question-option-label')).toContain(
      'font-weight: 600',
    );
  });

  it('makes disabled look disabled by colour, not by fading the primary', () => {
    const off = rule('.chat-question-submit:disabled');
    expect(off).not.toContain('opacity');
    expect(off).toContain('background:');
  });
});
