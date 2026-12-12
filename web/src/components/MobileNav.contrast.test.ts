import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const css = readFileSync(join(__dirname, 'MobileNav.css'), 'utf8');
const base = /\.mcl-tabs\s*\{([\s\S]*?)\n\}/.exec(css)?.[1] ?? '';

/**
 * THE BAR IS ONE OBJECT, IN THE RAIL'S COLOURS, WHEREVER IT SITS.
 *
 * It used to have a chat-only variant (`.mcl-tabs.-onchat`) that recomputed
 * its ground from the PAGE, because in a chat its ink came from the page
 * while its ground came from the rail and the two families clashed. That
 * cured the clash by giving up the rail's identity on half the screens.
 *
 * "Keep the bottom bar always styled with the sidebar colouring." So the bar
 * now carries the rail's INK as well as its ground and there is no second
 * variant to drift from the first.
 */
describe('the phone tab bar', () => {
  it('takes its ink from the rail, not from whatever it is sitting in', () => {
    for (const token of ['--fg', '--fg-dim', '--border', '--accent'])
      expect(base, `${token} should be rebound to the rail`).toMatch(
        new RegExp(`${token}:\\s*var\\(--rail-`),
      );
  });

  it('mixes its ground from the rail pair', () => {
    expect(base).toMatch(
      /--bg-elev:\s*color-mix\([^)]*var\(--rail-ink\)[^)]*var\(--rail-surface\)/,
    );
    expect(base).toMatch(/background:\s*var\(--bg-elev\)/);
  });

  it('has NO chat-only variant — that is what used to drift', () => {
    expect(css).not.toMatch(/\.mcl-tabs\.-onchat\s*\{/);
  });

  it('chat header Unread button follows --fg so wokintosh does not render white on light grey', () => {
    const unread = /\.mobile-chat-unread\s*\{([\s\S]*?)\n\}/.exec(css)?.[1] ?? '';
    expect(unread).toMatch(/color:\s*var\(--fg\);/);
  });
});
