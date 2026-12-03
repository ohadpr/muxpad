import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (name: string) => readFileSync(join(import.meta.dirname, name), 'utf8');
const TSX = read('NavTree.tsx');
const CSS = read('NavTree.css');

/**
 * ── THE UNREAD MARK MUST NOT BE A TICK ──────────────────────────────────
 *
 * "Read/unread status not visually clear/differentiated enough", with a
 * screenshot of the rail. The weight step is half of it; the other half was
 * working against itself. `ready` — whose own title is "Unread reply in this
 * chat" — drew `✓`, in green, on exactly the rows that have something waiting
 * for you. A green tick is the universal mark for HANDLED, so the loudest,
 * most saturated thing on an unread row was telling the eye there was nothing
 * to do there, and the bold name had to argue with it.
 *
 * Source-text assertions, because this is a drawing: there is no behaviour to
 * exercise, and the thing that must not come back is a character.
 */
describe('the rail’s unread mark', () => {
  it('draws no tick in RowMark — the glyph that means the opposite', () => {
    // Scoped to the component, not the file: the comment above it quotes the
    // old glyph on purpose, and a test that forbade the character outright
    // would forbid explaining why it went.
    const body = TSX.slice(TSX.indexOf('function RowMark('), TSX.indexOf('const MARK_TITLES'));
    expect(body).not.toContain('✓');
  });

  it('paints a filled disc for ready, the shape every other surface uses', () => {
    // StatusMark draws `ready` as a filled disc, the swipe tray's Unread
    // action is ●, and so is the chat header's mark-unread button.
    const start = CSS.indexOf('.navtree-mark[data-state="ready"] {');
    const rule = CSS.slice(start, CSS.indexOf('}', start));
    // `color` as well as the fill: the per-theme contrast sweep reads the hue
    // off `color`, so a mark painted by `background` alone silently leaves
    // the only check that measures it against ten rail backgrounds.
    expect(rule).toContain('color: var(--status-ready)');
    expect(rule).toContain('background: currentColor');
  });

  it('keeps ready OUT of the glyph rule, or the disc would be squared off', () => {
    // That rule sets `border-radius: 0` so a character sits flat. A disc
    // inside it is a 10px green SQUARE, which is how this breaks silently.
    const start = CSS.indexOf('.navtree-mark[data-state="blocked"],');
    const selectors = CSS.slice(start, CSS.indexOf('{', start));
    expect(selectors).not.toContain('ready');
    expect(CSS.slice(start, CSS.indexOf('}', start))).toContain('border-radius: 0');
  });

  it('leaves blocked and dead as glyphs, so the three states differ in SHAPE', () => {
    // Not only in hue: `ready` green and `blocked` red are the classic
    // colour-blindness pair, which is why StatusMark states the rule.
    expect(TSX).toContain("s === 'blocked' ? '!' : s === 'dead' ? '×'");
  });

  it('still announces what the mark means, for anyone not seeing it', () => {
    expect(TSX).toContain("ready: 'Unread reply in this chat'");
  });
});
