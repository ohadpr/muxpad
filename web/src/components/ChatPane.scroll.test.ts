import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The chat log's geometry where it touches the SCROLL POSITION.
 *
 * ─── Why a stylesheet test ───────────────────────────────────────────────
 * Everything in `lib/chat-scroll.ts` computes where `scrollTop` must land, and
 * every one of those answers assumes the same thing: that between measuring
 * the document and applying the answer, nothing else changed the height of the
 * content ABOVE the reader. A CSS rule can break that assumption without a
 * single line of that logic being wrong — and did.
 *
 * The older-history spinner was an ordinary in-flow child at the top of
 * `.chat-list`. Showing it grew the document by its own height above the
 * reader; the prepend compensation then measured `scrollHeight` WITH it and
 * applied the delta after `older-done` had already taken it away, so the
 * difference was silently deducted from the restore. Measured on the real
 * stack (Chromium, 300-turn transcript): a probe row sat 1044 px down the
 * viewport before a page of older history and 1090 px after it — the reader
 * pushed 46 px further back into history on every page, compounding all the
 * way up. `.chat-search-missed` carries the same note for the same reason; it
 * was made absolute after the same lesson.
 *
 * jsdom has no layout engine, so this is not a measurement — it is the
 * ARITHMETIC of the box, computed from the declarations, in the style of
 * NavTree.spacing.test.ts. A rule that starts taking flow space again changes
 * that arithmetic and fails here.
 */
// Comments stripped first: the notes in this stylesheet are prose, and prose
// is full of colons and semicolons the declaration parser below would read.
const css = readFileSync(join(__dirname, 'ChatPane.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const tsx = readFileSync(join(__dirname, 'ChatPane.tsx'), 'utf8');
/** …and the same file with its prose removed, for assertions that a given
 *  SHAPE is absent: the notes in ChatPane.tsx name the shapes they replaced
 *  (`scrollTop += ΔscrollHeight`, `CSS.supports('overflow-anchor')`), so a
 *  naive search finds the comment explaining why the code is not there. */
const code = tsx.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

/** The declarations of one rule, by exact selector. */
function rule(selector: string): Record<string, string> {
  const at = css.indexOf(`\n${selector} {`);
  expect(at, `no rule for ${selector}`).toBeGreaterThan(-1);
  const body = css.slice(at + selector.length + 3, css.indexOf('}', at));
  const out: Record<string, string> = {};
  for (const decl of body.split(';')) {
    const i = decl.indexOf(':');
    if (i < 0) continue;
    out[decl.slice(0, i).trim()] = decl.slice(i + 1).trim();
  }
  return out;
}

const px = (v: string | undefined): number => (v ? Number.parseFloat(v) : 0);

/**
 * How many pixels of FLOW this child of `.chat-list` costs — the number that
 * has to be zero for a box whose appearance and disappearance must not move
 * the reader. Out-of-flow boxes cost nothing; an in-flow one costs its own
 * height plus the flex gap it earns as one more child.
 */
function flowHeight(selector: string, contentHeight: number): number {
  const r = rule(selector);
  if (r.position === 'absolute' || r.position === 'fixed') return 0;
  const pad = r.padding?.split(/\s+/) ?? [];
  const padTop = px(pad[0]);
  const padBottom = px(pad[2] ?? pad[0]);
  return contentHeight + padTop + padBottom + px(rule('.chat-list').gap);
}

describe('the older-history spinner never moves the reader', () => {
  it('costs the document no height at all', () => {
    // 18px is the spinner glyph (.chat-load-earlier-spinner .chat-empty-spinner).
    // In flow this came to 46px: 4 + 18 + 2, plus .chat-list's 22px gap.
    expect(flowHeight('.chat-load-earlier-spinner', 18)).toBe(0);
  });

  it('resolves against .chat-list, so it rides with the log', () => {
    // Out of flow is only half of it: the box still has to land at the top of
    // the CONTENT (where the older history is arriving), not wherever the
    // nearest positioned ancestor happens to be — and `.chat-pane` is
    // positioned, so without this the spinner would pin to the viewport.
    expect(rule('.chat-list').position).toBe('relative');
    // And it has to still be a child of the list for that to mean anything —
    // moved up a level it would resolve against `.chat-pane` instead and stop
    // tracking the log.
    expect(tsx).toContain('className="chat-load-earlier-spinner"');
  });
});

/*
 * `the settling restore retires a goal it could not reach` lived here: two tests
 * that asserted `ChatPane.tsx` CONTAINS the strings `retiredAnchorMemory({` and
 * `holdRememberedAnchor.current && !userScrolled.current`.
 *
 * Deleted with the code they named, and they are worth a note because they are
 * the clearest example in this tree of a test that cannot fail for the right
 * reason. Both passed throughout the week the retirement logic was shipping the
 * landing-point walk, because a substring is not a behaviour: the first would
 * have kept passing if the call had been made with the wrong arguments, at the
 * wrong time, or in a branch that never ran, and the second pinned the exact
 * boolean expression whose two-correct-rules composition WAS the bug.
 *
 * Nothing replaces them one-for-one. What replaces them in kind is
 * chat-scroll-intent.test.ts, which drives the state machine through the same
 * situations and asserts the outcome instead of the source text — and the
 * simulated-layout tests, which can express "the document changed under the
 * reader mid-seek", the case no string search and no jsdom assertion can reach.
 */

describe("the composer's reserve does not switch scroll anchoring off", () => {
  it('leaves .chat-list with a bottom padding nothing rewrites', () => {
    const pad = rule('.chat-list').padding?.split(/\s+/) ?? [];
    expect(px(pad[2])).toBe(0);
    // …and the component must not put one back inline.
    expect(code).not.toContain('paddingBottom: `${composerH');
  });

  it('keeps the scroller clear of a dynamic padding too', () => {
    expect(rule('.chat-scroll').padding).toBeUndefined();
    expect(rule('.chat-scroll')['padding-bottom']).toBeUndefined();
  });

  it('reserves the composer on a sibling row instead', () => {
    expect(tsx).toContain('className="chat-composer-reserve"');
    expect(tsx).toContain('`calc(${composerH + 14}px + var(--chat-keyboard-inset, 0px))`');
    const r = rule('.chat-composer-reserve');
    // Cancels .chat-list's row gap, so the resting clearance is exactly the
    // height set inline — the same number the padding used to produce
    // (measured: 100px either way).
    expect(px(r['margin-top'])).toBe(-px(rule('.chat-list').gap));
    // It must stay out of the anchor scan: `anchorRows` takes direct children
    // of .chat-list that carry data-eid, so the reserve must carry none.
    expect(tsx).not.toMatch(/chat-composer-reserve"[\s\S]{0,200}data-eid/);
  });
});

/**
 * WebKit has no scroll anchoring before Safari 27, so on every iPhone running
 * iOS 26 or earlier — Safari and the installed PWA alike, both WKWebView —
 * `overflow-anchor` is inert and a parked reader has NO owner for content
 * growing above them.
 *
 * Three tests here used to assert that ChatPane.tsx CONTAINED
 * `const keep = liveAnchor.current;`, a specific two-flag stand-down expression,
 * and `liveAnchor.current = here;`. All three named code that no longer exists,
 * and none of them could have failed for the right reason: a substring is not a
 * behaviour, so they would have kept passing with the call made at the wrong
 * time, with the wrong arguments, or in a branch that never ran.
 *
 * What replaces them is chat-scroll-controller.test.ts, where the whole ANCHORED
 * block runs twice under `describe.each` — once with the engine paying and once
 * with it paying nothing — plus a third case where it pays a FRACTION, which is
 * what was actually measured (1440 of 1920px in one frame) and which neither a
 * feature test nor a substring could have caught.
 *
 * What survives here is the part that genuinely is a property of this file: the
 * shapes that must never come back.
 */
describe('the compensation cannot take a form that double-pays', () => {
  it('never adds a height delta to scrollTop', () => {
    // `scrollTop += ΔscrollHeight` adds the growth a second time on an engine
    // that already paid — measured, the reader thrown forward by the same 450px
    // — and yanks a parked reader for growth BELOW them, which should move them
    // not at all.
    expect(code).not.toMatch(/scrollTop \+= /);
    const intent = readFileSync(join(__dirname, '../lib/chat-scroll-intent.ts'), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
    expect(intent).not.toMatch(/scrollTop \+= /);
  });

  it('never feature-tests for scroll anchoring', () => {
    // `CSS.supports('overflow-anchor', 'auto')` answers TRUE on an iOS 26
    // WKWebView that will not pay, and true on Playwright's WebKit that will, so
    // it cannot distinguish the two cases it would be asked to distinguish. The
    // double-pay defence is the arithmetic being absolute.
    expect(code).not.toContain("CSS.supports('overflow-anchor'");
  });

  /**
   * A ROW ID IS NEVER REBUILT AT THE CALL SITE.
   *
   * The regression this guards was not in any scroll file. ChatPane drew a spawn
   * card's `data-eid` as `` `spawn-${kid.tabId}` `` — unique while a worker had
   * one launch and one completion, and duplicated once `spawn_rounds` made a
   * worker a SEQUENCE of rounds drawing a pair of entries EACH. `rowBox` answers
   * with the FIRST row carrying an id, so the reader was measured against the
   * card under their eyes and re-placed against a different one: measured in the
   * sim, a 3,200px throw backwards off their own scroll event. See
   * `lib/spawn-card-scroll.test.ts`, which drives the real ids through the
   * mechanism.
   *
   * Identity belongs to `spawnCards`, which is the only thing that knows whether
   * an entry came from a round or from the tab-level fallback. A template
   * rebuilding one here is the shape of the bug, so it is the shape asserted
   * against.
   */
  it('takes a card anchor from the card, never from the child tab', () => {
    expect(code).not.toMatch(/`spawn-\$\{/);
    expect(code).not.toMatch(/`done-\$\{/);
    expect(code).toContain('x.card.anchorId');
  });
});

describe('the composer clears the software keyboard', () => {
  it('reads an inset that is 0 everywhere it is not set', () => {
    // Desktop, and every failure mode of the mobile effect, must resolve to the
    // layout that shipped.
    expect(rule('.chat-composer-wrap').bottom).toBe('var(--chat-keyboard-inset, 0px)');
  });

  it('reserves it in the log too, not just under the pill', () => {
    // The scroller's clientHeight does not change when iOS raises a keyboard,
    // so without this the last turns sit behind it.
    expect(tsx).toContain('var(--chat-keyboard-inset, 0px)');
    expect(tsx).toContain('isMobileLayout()');
  });
});

describe('a send follows the reader to the end', () => {
  // Both paths that put a `send` on the socket — the idle optimistic one and the
  // queued one — must say `sent`. Measured with two pinned cards: a reader 60px
  // above the end sent a message and their own working line sat 163px behind
  // the composer, because neither path told the scroll mechanism anything. The
  // follow itself is proven in chat-scroll-controller.test.ts; this pins the
  // wiring, which jsdom cannot lay out.
  it('every send to the socket is followed by a `sent` dispatch', () => {
    const sends = code.match(/ws\.send\(JSON\.stringify\(\{ t: 'send'/g) ?? [];
    const followed =
      code.match(
        /ws\.send\(JSON\.stringify\(\{ t: 'send', text: outgoing \}\)\);\s*scroll\.current\?\.dispatch\(\{ t: 'sent' \}\);/g,
      ) ?? [];
    expect(sends.length).toBe(2);
    expect(followed.length).toBe(sends.length);
  });
});

describe('the mention picker’s ceiling is MEASURED, not derived', () => {
  it('publishes where the composer actually is, not just how tall it is', () => {
    // `100dvh - composerH - keyboardInset - safeArea` was the old bound, and
    // iOS breaks it: with the software keyboard up, `dvh` stays at the FULL
    // screen height, so the sum believed there was most of a phone above a
    // composer that had been lifted into the middle of one. The picker ran
    // past the top of the screen, its header sat under the clock and the
    // carrier, and the overflow was ABOVE the scroll box so there was no way
    // to bring it back.
    expect(tsx).toContain("'--chat-composer-top'");
    expect(tsx).toContain('getBoundingClientRect().top');
  });

  it('re-measures on the events a ResizeObserver cannot see', () => {
    // The keyboard moves the composer without changing its box, so the one
    // event that matters most for the top is the one the observer misses.
    expect(tsx).toMatch(/vv\?\.addEventListener\('resize', measure\)/);
    expect(tsx).toMatch(/vv\?\.addEventListener\('scroll', measure\)/);
    expect(tsx).toMatch(/vv\?\.removeEventListener\('resize', measure\)/);
  });

  it('never publishes a COLLAPSED box as a measurement', () => {
    // Every mounted pane listens to visualViewport, so raising the keyboard
    // in one chat runs `measure` in all of them — the hidden ones included,
    // where the rect is all zeroes. Publishing that made the picker's
    // `calc(0 - notch - 10px)` clamp to nothing: nine pixels of empty panel,
    // no rows. Reported as "the @ menu is 10 pixels high so no items are
    // visible".
    //
    // The height has been guarded against this since the display:none bug;
    // the top sat unguarded on the next line. One gate now covers both.
    const body = tsx.slice(tsx.indexOf('const measure = () => {'));
    const fn = body.slice(0, body.indexOf('\n    };'));
    const bail = fn.indexOf('if (h <= 0) return;');
    expect(bail).toBeGreaterThan(-1);
    expect(bail).toBeLessThan(fn.indexOf('setComposerH('));
    expect(bail).toBeLessThan(fn.indexOf('setComposerTop('));
    // …and nothing may slip past it by testing the height on its own again.
    expect(fn).not.toMatch(/if \(h > 0\) setComposer/);
  });

  it('re-measures as the picker opens, which no event announces', () => {
    // Opening is not a resize and not a viewport move, so without this the
    // list is sized by whatever the last event left behind — on a phone,
    // the value from before the keyboard came up.
    expect(tsx).toMatch(/if \(mentionOpen\) measureRef\.current\(\);/);
    expect(tsx).toMatch(/measureRef\.current = measure;/);
  });

  it('and the picker is bounded by it', () => {
    // Comments stripped: the note explaining why the old derivation was wrong
    // NAMES it, and prose about a declaration is not one.
    const css = readFileSync(join(__dirname, 'ChatMentionPicker.css'), 'utf8').replace(
      /\/\*[\s\S]*?\*\//g,
      '',
    );
    const box = /\.chat-mention \{([\s\S]*?)\n\}/.exec(css)?.[1] ?? '';
    expect(box).toContain('var(--chat-composer-top');
    expect(box).toContain('env(safe-area-inset-top');
    // The derivation that was wrong must not survive alongside its replacement.
    expect(box).not.toContain('--chat-keyboard-inset');
  });
});

describe('mobile & load-time scroll wiring invariants', () => {
  it('runs re-entry (mounted/shown) BEFORE general commit placement', () => {
    const reentryAt = code.search(/c\.dispatch\(\{\s*t:\s*'shown'/);
    const placeAt = code.indexOf('if (c?.strandedRestore(hasMoreOlderRef.current))');
    expect(reentryAt).toBeGreaterThan(-1);
    expect(placeAt).toBeGreaterThan(reentryAt);
  });

  it('resolves stranded restores inside useLayoutEffect (before paint and shouldPageOlder)', () => {
    const layoutStranded = code.indexOf('if (c?.strandedRestore(hasMoreOlderRef.current))');
    const pagerEffect = code.indexOf('const why = shouldPageOlder({');
    expect(layoutStranded).toBeGreaterThan(-1);
    expect(pagerEffect).toBeGreaterThan(layoutStranded);
    // Must not keep a second post-paint strandedRestore in useEffect.
    expect(code.match(/strandedRestore\(/g)?.length).toBe(1);
  });

  it('routes onScroll paging through shouldPageOlder so unplaced resumes never page', () => {
    const onScrollStart = code.indexOf('const onScroll = () => {');
    const onScrollEnd = code.indexOf('const deferredOlder = useRef', onScrollStart);
    const onScrollBody = code.slice(onScrollStart, onScrollEnd);
    expect(onScrollBody).toContain('shouldPageOlder({');
    expect(onScrollBody).toContain('placed: c.hasPlaced()');
  });

  it('keeps loadingOlder out of the transcript body useMemo deps', () => {
    const bodyStart = code.indexOf('const body = useMemo(() => {');
    const bodyClose = code.indexOf(']);', bodyStart);
    expect(bodyStart).toBeGreaterThan(-1);
    expect(bodyClose).toBeGreaterThan(bodyStart);
    const bodyBlock = code.slice(bodyStart, bodyClose + 3);
    const deps = bodyBlock.slice(bodyBlock.lastIndexOf('}, ['));
    expect(deps).not.toMatch(/\bloadingOlder\b/);
  });

  it('clears deferredOlder across pane switches, sid rotations, and history resets', () => {
    // 1x pane reset + 1x sid rotation + 1x merged.reset + 1x flush drain = 4 assignments to []
    const clears = code.match(/deferredOlder\.current = \[\];/g) ?? [];
    expect(clears.length).toBeGreaterThanOrEqual(4);
  });
});
