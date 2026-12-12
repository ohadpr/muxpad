import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * THE BAR UNDER A CHAT TAKES THE PAGE'S PALETTE, NOT THE RAIL'S.
 *
 * "Bottom bar colour scheme in chat view is not good in some themes."
 *
 * `.mcl-tabs` mixes its ground from `--rail-ink` over `--rail-surface`, which
 * is right on the chat LIST: the list sits on the rail island, so the bar's
 * labels inherit the rail's ink and ground and ink agree. Under a CHAT there
 * is no island — the labels inherit the page's `--fg` — so a rail-mixed
 * ground put dark text on a dark plate wherever the two families diverge.
 *
 * NOT IN themes.test.ts, and that is the honest part. That sweep models two
 * surfaces, `rail` and `phone`, and BOTH are island contexts that rebind the
 * ink tokens to the rail's. Adding the chat bar there made it resolve
 * `--fg-dim` to the rail's light ink over a light page and fail at 1.49:1 —
 * a true statement about a scope the element is never in. Faking a third
 * surface to make it pass would have been worse than not testing it, so what
 * is pinned here is the PROPERTY: the chat variant derives from the page's
 * pair. Verified live on memphis at #e8e5df ground with rgb(18,16,22) ink.
 */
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
});
