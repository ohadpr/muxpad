import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * THE BOTTOM BAR'S LAYOUT, pinned rather than eyeballed.
 *
 * Reported on a wide screen: "too much space between items / not centered
 * vertically / maybe squeeze them all into the middle a bit / unread marker
 * move to the right on the activity icon not almost centered like now."
 *
 * Each of those was one declaration, and each is easy to undo by accident —
 * `flex: 1` is the obvious thing to write for a tab, and `left` is the
 * obvious thing to write for a badge. The comments in the CSS say why; this
 * says it in a way that fails.
 *
 * COMMENTS STRIPPED first, so an assertion cannot be satisfied by the prose
 * that explains it.
 */
const css = readFileSync(join(import.meta.dirname, 'MobileNav.css'), 'utf8').replace(
  /\/\*[\s\S]*?\*\//g,
  '',
);

const rule = (selector: string): string => {
  const at = css.indexOf(`${selector} {`);
  expect(at, `${selector} not found`).toBeGreaterThan(-1);
  return css.slice(at, css.indexOf('}', at));
};

describe('the phone bottom bar', () => {
  it('centres its tabs instead of spreading them to the edges', () => {
    expect(rule('.mcl-tabs')).toMatch(/justify-content:\s*center/);
  });

  it('gives a tab a bounded width — never flex: 1, which is what spread them', () => {
    const tab = rule('.mcl-tab');
    expect(tab).not.toMatch(/flex:\s*1\s*;/);
    expect(tab).toMatch(/flex:\s*0\s+1\s+\d+px/);
    expect(tab).toMatch(/max-width:\s*\d+px/);
  });

  it('centres the icon and label vertically within the bar', () => {
    expect(rule('.mcl-tab')).toMatch(/justify-content:\s*center/);
  });

  it('puts the unread badge on the icon’s top-RIGHT, not across its middle', () => {
    const badge = rule('.mcl-tab-badge');
    expect(badge).toMatch(/right:\s*-?\d+px/);
    // `left` is what put it near the centre of the 38px pill.
    expect(badge).not.toMatch(/\bleft:\s*\d+px/);
    expect(badge).toMatch(/top:\s*-?\d+px/);
  });

  it('keeps the tap target: the tab is still the full height of the bar', () => {
    // The layout change must not have shrunk what a thumb lands on.
    expect(rule('.mcl-tab')).toMatch(/padding:\s*\d+px\s+0/);
  });
});
