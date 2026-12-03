/**
 * ── HANDING A LINK TO THE REAL BROWSER, FROM AN INSTALLED WEB APP ────────
 *
 * Reported as: "when opening links they first open in an embedded browser,
 * then clicking the open button opens them in ANOTHER embedded browser, and
 * only the next click opens them in Safari."
 *
 * Three taps, and only the first is muxpad's:
 *
 *   1 · a link in a chat opens muxpad's own LinkSheet — an <iframe> over the
 *       conversation, which is the intended behaviour and the reason that
 *       component exists;
 *   2 · "Open in browser ↗" was a plain `target="_blank"`, and muxpad is
 *       installed as a standalone web app (manifest `display: standalone`,
 *       `apple-mobile-web-app-capable`). iOS does NOT hand a new window from
 *       a standalone web app to Safari — it opens its own in-app browser view
 *       INSIDE the app. That is the second embedded browser, and it is not
 *       one muxpad renders;
 *   3 · that view's own button is what finally reaches Safari.
 *
 * So step 2 is the one to delete, and the only way out of a standalone web
 * app on iOS is the `x-safari-https:` scheme — undocumented by Apple, taken
 * from Safari's own scheme list, and reported working on iOS 17 and later.
 * HTTPS only: `x-safari-http:` is rejected as an invalid address.
 *
 * ── AN UNDOCUMENTED SCHEME NEEDS A NET, AND IT HAS A GOOD ONE ───────────
 *
 * If a future iOS stops answering it, the tap would simply do nothing — the
 * worst outcome for a link, because there is no error to react to. So the
 * attempt is checked rather than trusted: if Safari took the link, this
 * document is backgrounded. Still visible a moment later means nothing
 * happened, and the plain `window.open` runs after all. The fallback costs
 * one short delay on a platform where the scheme is dead, and nothing at all
 * where it works (the timer fires into a hidden document and stands down).
 */

export interface OpenExternalEnv {
  /** Installed as a web app rather than a browser tab. */
  standalone: boolean;
  /** An Apple browser engine — the only place the scheme exists. */
  apple: boolean;
  /** Navigate the current document; this is what dispatches the scheme. */
  go: (href: string) => void;
  /** The ordinary new-window path, and the fallback. */
  openWindow: (url: string) => boolean;
  /** Is this document still on screen? False once Safari has taken over. */
  visible: () => boolean;
  defer: (fn: () => void, ms: number) => void;
}

/** How long to wait before deciding the scheme did nothing. Long enough for
 *  the app switch to register, short enough not to read as a dead tap. */
export const SCHEME_FALLBACK_MS = 700;

/**
 * Is this a URL the Safari scheme can carry? HTTPS only, and never one
 * already in a custom scheme — handing `x-safari-https://mailto:…` to iOS is
 * how a mail link becomes an error alert.
 */
export function safariSchemeUrl(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:') return null;
  return `x-safari-${url}`;
}

/**
 * Open `url` outside the app. Returns what was attempted, for the caller's
 * own bookkeeping (the sheet closes either way).
 */
export function openExternal(url: string, env: OpenExternalEnv): 'scheme' | 'window' | 'blocked' {
  const scheme = env.standalone && env.apple ? safariSchemeUrl(url) : null;
  if (scheme) {
    env.go(scheme);
    env.defer(() => {
      // Hidden means Safari has it. Visible means the scheme was ignored.
      if (env.visible()) env.openWindow(url);
    }, SCHEME_FALLBACK_MS);
    return 'scheme';
  }
  return env.openWindow(url) ? 'window' : 'blocked';
}

/** The real environment. Kept out of {@link openExternal} so the decision is
 *  testable without a browser, a timer or a navigation. */
export function browserEnv(): OpenExternalEnv {
  return {
    standalone:
      window.matchMedia?.('(display-mode: standalone)').matches === true ||
      (navigator as Navigator & { standalone?: boolean }).standalone === true,
    // `navigator.vendor` is frozen at "Apple Computer, Inc." in every Safari
    // and WebKit view, and is empty or Google's in the engines that have no
    // such scheme. Deliberately not a platform or version sniff: the question
    // is which URL schemes exist, and that follows the engine.
    apple: /Apple/.test(navigator.vendor ?? ''),
    go: (href) => {
      window.location.href = href;
    },
    openWindow: (url) => {
      const w = window.open(url, '_blank');
      if (!w) return false;
      try {
        w.opener = null;
      } catch {
        /* cross-origin already */
      }
      return true;
    },
    visible: () => document.visibilityState === 'visible',
    defer: (fn, ms) => {
      window.setTimeout(fn, ms);
    },
  };
}
