import { describe, expect, it, vi } from 'vitest';
import {
  type OpenExternalEnv,
  SCHEME_FALLBACK_MS,
  openExternal,
  safariSchemeUrl,
} from './open-external';

/**
 * ── THREE TAPS TO REACH SAFARI, AND ONLY THE FIRST WAS MUXPAD'S ─────────
 *
 * "When opening links they first open in an embedded browser, then clicking
 * the open button opens them in ANOTHER embedded browser, and only the next
 * click opens them in Safari."
 *
 * Step 1 is muxpad's LinkSheet, by design. Step 2 was `window.open`, which in
 * an installed web app iOS answers with its own in-app browser view rather
 * than handing the link to Safari — so the second embedded browser was never
 * muxpad's to render, and the only way out is the `x-safari-https:` scheme.
 */
const env = (over: Partial<OpenExternalEnv> = {}) => {
  const calls = { go: [] as string[], opened: [] as string[], deferred: [] as (() => void)[] };
  const base: OpenExternalEnv = {
    standalone: true,
    apple: true,
    go: (h) => calls.go.push(h),
    openWindow: (u) => {
      calls.opened.push(u);
      return true;
    },
    visible: () => false,
    defer: (fn) => calls.deferred.push(fn),
    ...over,
  };
  return { base, calls };
};

describe('safariSchemeUrl', () => {
  it('carries an https url', () => {
    expect(safariSchemeUrl('https://x.test/a?b=1#c')).toBe('x-safari-https://x.test/a?b=1#c');
  });

  it('refuses http — iOS rejects x-safari-http as an invalid address', () => {
    expect(safariSchemeUrl('http://x.test/')).toBeNull();
  });

  it('refuses a custom scheme, so a mail link does not become an error alert', () => {
    expect(safariSchemeUrl('mailto:a@b.test')).toBeNull();
    expect(safariSchemeUrl('tel:+1')).toBeNull();
    expect(safariSchemeUrl('not a url')).toBeNull();
  });
});

describe('openExternal', () => {
  it('in an installed Apple web app, dispatches the scheme instead of a window', () => {
    const { base, calls } = env();
    expect(openExternal('https://x.test/', base)).toBe('scheme');
    expect(calls.go).toEqual(['x-safari-https://x.test/']);
    expect(calls.opened).toEqual([]);
  });

  it('falls back to a window when the scheme was ignored — the document is still here', () => {
    const { base, calls } = env({ visible: () => true });
    openExternal('https://x.test/', base);
    expect(calls.opened).toEqual([]);
    for (const fn of calls.deferred) fn();
    expect(calls.opened).toEqual(['https://x.test/']);
  });

  it('does NOT double-open when the scheme worked — Safari has it, we are hidden', () => {
    const { base, calls } = env({ visible: () => false });
    openExternal('https://x.test/', base);
    for (const fn of calls.deferred) fn();
    expect(calls.opened).toEqual([]);
  });

  it('is a plain window in a browser TAB — the scheme is for escaping the app', () => {
    const { base, calls } = env({ standalone: false });
    expect(openExternal('https://x.test/', base)).toBe('window');
    expect(calls.go).toEqual([]);
    expect(calls.opened).toEqual(['https://x.test/']);
  });

  it('is a plain window off Apple engines, where no such scheme exists', () => {
    const { base, calls } = env({ apple: false });
    expect(openExternal('https://x.test/', base)).toBe('window');
    expect(calls.go).toEqual([]);
  });

  it('is a plain window for a url the scheme cannot carry, even installed', () => {
    const { base, calls } = env();
    expect(openExternal('mailto:a@b.test', base)).toBe('window');
    expect(calls.opened).toEqual(['mailto:a@b.test']);
  });

  it('reports a popup block, so the sheet can keep offering the link', () => {
    const { base } = env({ standalone: false, openWindow: () => false });
    expect(openExternal('https://x.test/', base)).toBe('blocked');
  });

  it('waits long enough to read as an app switch, not as a dead tap', () => {
    const defer = vi.fn();
    const { base } = env({ defer });
    openExternal('https://x.test/', base);
    expect(defer).toHaveBeenCalledWith(expect.any(Function), SCHEME_FALLBACK_MS);
  });
});
