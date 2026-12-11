import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { OpenInsteadStrip } from './ChatStart';

/** Review R3 (L1): no "Terminal" offer when the caller passes none (a team member). */
describe('OpenInsteadStrip terminal offer', () => {
  const base = { busy: null, error: null, onBackend: () => {}, onWeb: () => {} };
  it('is shown with a handler and hidden without one', () => {
    expect(renderToStaticMarkup(<OpenInsteadStrip {...base} onTerminal={() => {}} />)).toContain(
      'Terminal</span>',
    );
    expect(renderToStaticMarkup(<OpenInsteadStrip {...base} />)).not.toContain('Terminal</span>');
  });
});

/**
 * ── AND EVERY CALLER HAS TO ASK ─────────────────────────────────────────
 *
 * The test above proves the component obeys its prop. It passed for months
 * while the only call site that users actually reach handed `onTerminal` over
 * UNCONDITIONALLY: `terminalOk` (lib/me.ts `mayUseTerminal`) gated the LEGACY
 * full-screen chooser that this strip replaced, and nobody moved it. A team
 * member saw a Terminal button and the server refused the tap.
 *
 * Found by driving a real team install on the VM, not by a test, because a
 * component test cannot see who calls it. So this reads the call sites: a
 * source check, deliberately, for an invariant that lives between files.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

it('no caller hands the terminal offer over without checking who is asking', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const sources = ['ChatPane.tsx'].map((f) => [f, readFileSync(join(here, f), 'utf8')] as const);
  let seen = 0;
  for (const [name, src] of sources) {
    for (const m of src.matchAll(/<OpenInsteadStrip[\s\S]*?\/>/g)) {
      seen++;
      // COMMENTS STRIPPED FIRST. The comment at the call site explains the
      // rule and therefore contains the word `terminalOk`, which made the
      // check pass against an UNGATED prop — caught by sabotage, twice.
      const code = m[0].replace(/\/\/[^\n]*/g, '');
      const offersTerminal = /onTerminal/.test(code);
      const asksWhoIsAsking = /terminalOk|mayUseTerminal/.test(code);
      // Either it does not offer a terminal at all, or it checks first.
      expect(!offersTerminal || asksWhoIsAsking, `${name}: ${code.slice(0, 200)}`).toBe(true);
    }
  }
  // WITHOUT THIS THE TEST PROVES NOTHING. The first draft looped over matches
  // and asserted inside the loop, so a regex that matched no call site passed
  // silently — and it passed the sabotage check, which is how that was found.
  expect(seen, 'no OpenInsteadStrip call site was found — the scan is broken').toBeGreaterThan(0);
});
