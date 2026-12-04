import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (name: string) => readFileSync(join(import.meta.dirname, name), 'utf8');
const MOBILE = read('MobileNav.css');
const NAVTREE = read('NavTree.css');
const SWIPEROW = read('SwipeRow.css');

/**
 * ── THE RAIL'S INK ON THE PANE'S GROUND ─────────────────────────────────
 *
 * "Status activity and unread views are fucked in terms of colors" — white
 * names and lavender previews on cream, unreadable.
 *
 * SwipeRow paints its face `var(--swipe-surface, var(--bg))` on purpose, and
 * its comment says why: "a component that hardcodes its parent's background
 * is wrong the first time it's mounted somewhere else." It was right, and the
 * somewhere else was Unread and Activity — whose rows are NOT inside a
 * `.navtree`, which is the only thing that declared the token. The fallback
 * `--bg` is the PANE's ground, and `.mobile-chat-list` rebinds the whole rail
 * palette but not that one.
 *
 * What this pins is the CONTRACT rather than the colour: every surface that
 * mounts a SwipeRow has to name the ground it slides over.
 */
describe('a swiped row slides over the surface it is actually on', () => {
  it('SwipeRow still asks its host, rather than naming a token', () => {
    // If this ever hardcodes a colour the tests below stop meaning anything.
    expect(SWIPEROW).toMatch(/background:\s*var\(--swipe-surface,\s*var\(--bg\)\)/);
  });

  it('every host that mounts one declares it — the navtree AND the phone list', () => {
    // The navtree sheet has always had it; the phone's Unread and Activity
    // lists are the ones that went without, and they are the report.
    expect(NAVTREE).toMatch(/--swipe-surface:\s*var\(--rail-surface\)/);
    expect(MOBILE).toMatch(/--swipe-surface:\s*var\(--rail-surface\)/);
  });

  it('the phone’s declaration is scoped to the phone, not to the scroller', () => {
    // `.mcl-scroll` is also the desktop Activity page's scroller, where there
    // is no swiping at all. A rail-coloured token there would be a wrong
    // answer sitting ready for whoever turns swiping on next.
    // The DECLARATION, not the first mention — the comment above it quotes
    // the token too, and matching that found a comment instead of a rule.
    const i = MOBILE.search(/--swipe-surface:\s*var\(--rail-surface\)/);
    expect(i).toBeGreaterThan(-1);
    const rule = MOBILE.slice(0, i);
    const selector = rule.slice(rule.lastIndexOf('*/') + 2, rule.lastIndexOf('{'));
    expect(selector).toContain('.mobile-chat-list');
    expect(selector).toContain('.mcl-scroll');
  });

  it('the fallback is the PANE ground, which the phone list does not rebind', () => {
    // This is the whole mechanism of the bug, and the reason the fix is a
    // declaration rather than a change to SwipeRow: `.mobile-chat-list`
    // rebinds a dozen rail tokens and `--bg` is deliberately not among them,
    // so an unset `--swipe-surface` resolves to the wrong ground in silence.
    const island = MOBILE.slice(
      MOBILE.indexOf('.mobile-chat-list {'),
      MOBILE.indexOf('.mobile-chat-list[hidden]'),
    );
    expect(island).toMatch(/--fg:\s*var\(--rail-ink\)/);
    expect(island).not.toMatch(/^\s*--bg:/m);
  });
});
