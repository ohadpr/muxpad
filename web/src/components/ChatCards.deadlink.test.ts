import { describe, expect, it } from 'vitest';
import { SELF_MEASURE } from './ChatCards';

/**
 * ── THE BLANK PAGE CALLED `about:srcdoc` ─────────────────────────────────
 *
 * Reported twice in different words — "a blank page called about… something"
 * and "a nonexistent virtual page like src…" — which are one string.
 *
 * The card frame's `<base target="_blank">` has no `href`, on purpose: it is
 * what sends a card's links to a new tab instead of replacing a 90px frame
 * with a whole page. But that leaves the base URL as the document's own, and
 * a srcdoc document's URL is `about:srcdoc`. So an anchor with no href, an
 * empty one, a bare `#`, or a relative path resolved against it and opened a
 * new tab on a blank document. Agents write `href="#"` and bare file paths
 * constantly.
 *
 * The guard lives in the INJECTED script, so this runs that script for real
 * against a document rather than asserting on the srcdoc string: a regex
 * pinned as text would pass while doing nothing.
 */
function runInFrame(body: string) {
  const doc = document.implementation.createHTMLDocument('card');
  doc.body.innerHTML = body;
  const src = SELF_MEASURE.replace(/^\s*<script>/, '').replace(/<\/script>\s*$/, '');
  const listeners: ((e: Event) => void)[] = [];
  const scope = {
    document: doc,
    addEventListener: (type: string, fn: (e: Event) => void) => {
      if (type === 'click') listeners.push(fn);
    },
    parent: { postMessage: () => {} },
    window: { ResizeObserver: undefined },
    getComputedStyle: () => ({ paddingTop: '0' }),
    requestAnimationFrame: () => 0,
    setTimeout: () => 0,
  };
  // Running the card frame's own injected script is the point: a regex pinned
  // as text in the srcdoc would pass while doing nothing.
  new Function(...Object.keys(scope), src)(...Object.values(scope));
  /** Click the anchor and report whether the navigation was allowed. */
  return (selector: string) => {
    const a = doc.querySelector(selector);
    if (!a) throw Error(`no ${selector}`);
    const e = new MouseEvent('click', { bubbles: true, cancelable: true });
    // The handler is registered in capture phase on the frame's window; with
    // no real window here, invoke it with the event the anchor would produce.
    Object.defineProperty(e, 'target', { value: a });
    for (const fn of listeners) fn(e);
    return { navigated: !e.defaultPrevented };
  };
}

describe('a card link only opens a tab when there is something to open', () => {
  it('refuses an anchor with no href, and one with an empty href', () => {
    const click = runInFrame('<a id="bare">x</a><a id="empty" href="">y</a>');
    expect(click('#bare').navigated).toBe(false);
    expect(click('#empty').navigated).toBe(false);
  });

  it('refuses a relative path — the shape an agent writes as a file path', () => {
    // `web/src/components/ChatPane.tsx` against an about: base is not a URL,
    // and this is the half that produced the "src…" page.
    const click = runInFrame('<a id="f" href="web/src/components/ChatPane.tsx">file</a>');
    expect(click('#f').navigated).toBe(false);
  });

  it('refuses javascript: and about:, whatever the markup asks for', () => {
    const click = runInFrame(
      '<a id="j" href="javascript:alert(1)">j</a><a id="a" href="about:blank">a</a>',
    );
    expect(click('#j').navigated).toBe(false);
    expect(click('#a').navigated).toBe(false);
  });

  it('keeps a real link working — this must not become "cards have no links"', () => {
    const click = runInFrame(
      '<a id="h" href="https://x.test/r">r</a>' +
        '<a id="p" href="http://y.test/">p</a>' +
        '<a id="m" href="mailto:a@b.test">m</a>' +
        '<a id="t" href="tel:+100">t</a>',
    );
    for (const id of ['#h', '#p', '#m', '#t']) expect(click(id).navigated, id).toBe(true);
  });

  it('a fragment scrolls inside the card instead of opening a tab', () => {
    const click = runInFrame('<a id="g" href="#two">go</a><h2 id="two">Two</h2>');
    expect(click('#g').navigated).toBe(false);
  });
});
