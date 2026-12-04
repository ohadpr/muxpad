import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { serveStatic } from '@hono/node-server/serve-static';
import { buildIdFromHtml } from '@muxpad/shared';
import type { Context, Hono } from 'hono';
import { COOKIE_NAME, apiCredential } from './api-auth.js';
import { markBrowserIssued } from './api-auth.js';
import { teamBrandOn, teamManifest, teamShell } from './team/brand.js';
import { teamAuthConfig } from './team/identity.js';

/**
 * Serving the built web bundle.
 *
 * Three concerns, in the order a request meets them:
 *
 *  1. CACHING. The HTML shell is `no-cache` (always revalidated) and every
 *     content-hashed asset is `immutable` for a year. That split is the whole
 *     invalidation story: the shell is the only mutable document, and it names
 *     the hashed assets it needs, so a deploy can never leave a client pairing
 *     a fresh shell with a stale chunk. Anything cached `immutable` MUST have a
 *     content-derived name — that is why the webfonts moved out of `public/`
 *     (verbatim copy, stable name) into `src/` (Vite hashes them).
 *
 *  2. VALIDATORS. Everything gets a weak ETag + Last-Modified, so the paths we
 *     deliberately keep revalidating (the shell, `sw.js`, the manifest) cost a
 *     304 rather than a full re-download on every load.
 *
 *  3. COMPRESSION. `precompressed: true` makes serveStatic prefer the `.br`
 *     (then `.gz`) sibling emitted at build time — see the precompress plugin
 *     in web/vite.config.ts. The main bundle goes 1,111,714 → 269,619 bytes.
 */

/** Where Vite writes its content-hashed output. */
const HASHED_PREFIX = '/assets/';

/**
 * A Vite content hash as the final dash-delimited segment of the name:
 * `index-Cgp7p3nE.js`, `MesloLGS-NF-Bold-LSOmEg34.woff2`.
 *
 * The /assets/ PREFIX alone is not enough to justify `immutable`, even though
 * everything Vite emits there today is hashed. `web/public/**` is copied into
 * the same dist root verbatim, so the day someone adds
 * `web/public/assets/logo.svg`, that stable name — one a deploy CAN change in
 * place — would inherit a year-long pin. That is precisely the trap rule (1)
 * above exists to avoid, and it is unrecoverable without the user clearing
 * site data. Requiring the hash to be visible in the NAME makes the rule
 * self-enforcing.
 *
 * Exactly 8 base64url chars (Vite's default) plus at least one digit or
 * capital, which is what separates a hash from a word like `logo-unhashed`.
 * Every way this can be wrong is the SAFE way: an unrecognised name falls
 * back to SHORT_MAX_AGE — a revalidation per hour, not a permanent pin. (So
 * if someone reconfigures the hash length, assets get slower, never stale.)
 */
const CONTENT_HASHED = /-(?=[A-Za-z0-9_]*[A-Z0-9])[A-Za-z0-9_]{8}\.[A-Za-z0-9]+$/;

/**
 * Paths that must never be pinned. The shell obviously; `sw.js` because a
 * stale service worker is unrecoverable-ish (browsers bypass the HTTP cache
 * for the SW script on update checks, but only some of them, and only
 * sometimes); the manifest because it names the icons and the start URL.
 */
const ALWAYS_REVALIDATE = new Set(['/', '/index.html', '/sw.js', '/manifest.webmanifest']);

/**
 * Unhashed odds and ends in `public/` (favicons, the touch icon). An hour of
 * freshness then a cheap 304 — they change about once a year, and pinning an
 * unhashed name is exactly the trap rule (1) exists to avoid.
 */
const SHORT_MAX_AGE = 'public, max-age=3600';
const IMMUTABLE = 'public, max-age=31536000, immutable';

export function cachePolicy(path: string): string {
  if (ALWAYS_REVALIDATE.has(path)) return 'no-cache';
  if (path.startsWith(HASHED_PREFIX) && CONTENT_HASHED.test(path)) return IMMUTABLE;
  return SHORT_MAX_AGE;
}

/**
 * Weak validator over (size, mtime). Weak is the correct strength here: the
 * same URL is served as identity or brotli depending on Accept-Encoding, and a
 * strong ETag asserts byte-for-byte equality of the *encoded* representation,
 * which those two are not. Weak only asserts semantic equivalence — exactly
 * what a revalidation needs.
 */
function validators(fsPath: string): { etag: string; lastModified: string } | null {
  try {
    const s = statSync(fsPath);
    if (!s.isFile()) return null;
    return {
      etag: `W/"${s.size.toString(16)}-${Math.floor(s.mtimeMs).toString(16)}"`,
      lastModified: new Date(s.mtime).toUTCString(),
    };
  } catch {
    return null;
  }
}

/** Reject anything that could escape the web root before it reaches the fs. */
function safeRelPath(path: string): string | null {
  if (!path.startsWith('/')) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    return null;
  }
  if (decoded.includes('\0')) return null;
  if (/(?:^|[/\\])\.{1,2}(?:$|[/\\])|[/\\]{2,}/.test(decoded)) return null;
  return decoded.slice(1);
}

/** Does the client's If-None-Match cover `etag`? (Weak comparison.) */
export function ifNoneMatchSatisfied(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  if (header.trim() === '*') return true;
  const bare = etag.replace(/^W\//, '');
  return header
    .split(',')
    .map((t) => t.trim().replace(/^W\//, ''))
    .some((t) => t === bare);
}

/**
 * Mount the built web bundle (`webRoot`) onto `app`: cache headers +
 * conditional requests, precompressed static files, and the SPA fallback.
 */
export function mountStaticWeb(app: Hono, webRoot: string): void {
  // WHICH BUILD IS ON DISK. Mounted here rather than next to /api/health in
  // server.ts for one reason: this is the only place that knows `webRoot`, and
  // the answer is a property of the bundle being served, not of the process
  // being alive. (Keeping it off /api/health also keeps the liveness probe —
  // curl'd in a loop by scripts/muxpad — free of filesystem work.)
  //
  // Read fresh per request, like the shell below and for the same reason: a
  // memoized answer after a rebuild is precisely the staleness this route
  // exists to detect. It costs one ~1KB read, and the client asks only when it
  // reconnects or comes back to the foreground — never on a timer.
  app.get('/api/build', (c) => {
    // no-store, and deliberately no ETag: a 304 from an intermediate cache
    // would be the same "your client can never learn about a deploy" bug in a
    // different costume.
    c.header('Cache-Control', 'no-store');
    let html: string;
    try {
      html = readFileSync(join(webRoot, 'index.html'), 'utf-8');
    } catch {
      // No built shell (a source checkout that never ran `pnpm build`). Null
      // means "I cannot name a build", which leaves the client quiet.
      return c.json({ build: null });
    }
    return c.json({ build: buildIdFromHtml(html) });
  });

  // The HTML shell. Read fresh on every request: caching it in memory means a
  // rebuild that produces a new hashed bundle name still serves the old HTML,
  // which then 404s on its asset references. The file is ~1KB.
  const serveIndexHtml = (c: Context) => {
    const file = join(webRoot, 'index.html');
    const v = validators(file);
    // ── `no-store`, NOT `no-cache` ──────────────────────────────────────
    //
    // `no-cache` means "revalidate before use", which is correct and which the
    // INSTALLED iOS app does not honour: after the Liquid Glass fix shipped,
    // a home-screen app — deleted and re-added from a refreshed Safari tab —
    // went on serving the previous shell for an hour, while the same URL in a
    // Safari tab served the new one. The shell is ~2.6KB and names only hashed
    // assets, so there is nothing to save by caching it and a whole class of
    // "why am I still seeing the old build" to lose.
    //
    // It also matters more than usual here: the shell carries the iOS
    // status-bar meta, which iOS reads when the app is ADDED to the home
    // screen. A stale shell at that moment bakes a stale window chrome into
    // the install until it is added again.
    c.header('Cache-Control', 'no-store');
    // ── THE BROWSER'S CREDENTIAL RIDES THE SHELL ────────────────────────
    //
    // This is the only way the web UI can ever hold one. The alternative —
    // interpolating the secret into the HTML or an endpoint that hands it out
    // — puts it where page JavaScript can read it, and the whole point is
    // that a page is not automatically trusted. A cookie is sent by the
    // browser and readable by nobody: `HttpOnly` keeps it out of JS, and it
    // rides the WebSocket handshake too, which is what covers `/ws/*`.
    //
    // SET BEFORE THE 304. A shell served from cache still needs the cookie,
    // and the early return below means a client that has the HTML already
    // would otherwise never receive one — an app that works on a cold load
    // and 401s on a warm one, which is the worst shape a bug like this can
    // take. (It also means an already-open tab gets its credential on the
    // next reload rather than needing anything cleared.)
    setBrowserCredential(c);
    // team-muxpad (identity batch): the team shell is a different document.
    if (v && teamBrandOn()) v.etag = v.etag.replace(/"$/, '-team"');
    if (v) {
      c.header('ETag', v.etag);
      c.header('Last-Modified', v.lastModified);
      if (ifNoneMatchSatisfied(c.req.header('if-none-match'), v.etag)) return c.body(null, 304);
    }
    try {
      return c.html(teamShell(readFileSync(file, 'utf-8')));
    } catch {
      return c.text('not found', 404);
    }
  };
  /**
   * THE MANIFEST, WITH A START URL THAT HAS NEVER BEEN FETCHED.
   *
   * An installed iOS app launches at `start_url` and has no address bar, so if
   * the response for that URL is in the webview's store, the install is frozen
   * on it — through deleting the icon and adding it again, because deleting an
   * icon does not clear the origin's data. Measured the hard way: a phone kept
   * launching a shell from before the iOS status-bar meta was removed, so every
   * re-add read the OLD meta and kept the Liquid Glass blur, while the same URL
   * in a Safari tab served the new shell.
   *
   * Stamping the build into `start_url` makes each deploy's launch URL a cache
   * key nothing has ever stored, so a new install cannot inherit an old one.
   * The query is ignored by the router — `/` is `/` — and it costs one
   * generated file at add-to-home-screen time.
   *
   * `no-store` for the same reason as the shell: a cached manifest would hand
   * out a cached start URL, which is the whole problem one level up.
   */
  app.get('/manifest.webmanifest', (c) => {
    c.header('Cache-Control', 'no-store');
    c.header('Content-Type', 'application/manifest+json');
    try {
      const raw = JSON.parse(readFileSync(join(webRoot, 'manifest.webmanifest'), 'utf-8'));
      // STAMPED WITH THE SHELL'S OWN VALIDATOR, not the server's build id.
      // `currentBuildId()` measures server/dist and shared/dist, so a WEB-only
      // deploy — which is most of them, and every one of the fixes that could
      // not reach his phone — left the start URL unchanged and a new install
      // could inherit the cached response again. The shell's ETag changes
      // whenever the shell does, which is exactly the question being asked.
      const stamp = validators(join(webRoot, 'index.html'))?.etag.replace(/\W/g, '') ?? 'x';
      // NO `theme_color` IN THE MANIFEST, and that is the point of stripping
      // it here rather than editing the file. For an INSTALLED app iOS prefers
      // the manifest's colour over the page's `<meta name="theme-color">`, and
      // the manifest's is necessarily a constant chosen at install time —
      // `#1e1e2e`, from when muxpad had one dark palette. Measured on his
      // phone: the page meta read `#e0e0e0` (the chrome grey of the theme in
      // force) and the status bar was drawn near-black anyway.
      //
      // Dropping it makes the META authoritative, and the meta is kept in step
      // with the theme at runtime (web/src/lib/status-bar-tint.ts). There are
      // eleven themes and the user switches between them; a colour frozen at
      // install time cannot be right for more than one of them.
      //
      // `background_color` stays: it paints the SPLASH, which is shown before
      // any page exists to have a theme, so a constant is the only thing it
      // could be.
      const { theme_color: _dropped, ...rest } = raw as Record<string, unknown>;
      // AN EXPLICIT, CONSTANT `id`, because `start_url` is not one. With no
      // `id` the manifest identity algorithm falls back to `start_url`
      // (w3.org/TR/appmanifest/#id-member) — and this one carries the build
      // stamp, so every deploy minted a new application identity and an
      // installed muxpad could be treated as a different app from the one
      // already on the home screen. Found by review; not install-tested, but
      // the spec is unambiguous and a stable id costs nothing.
      return c.body(JSON.stringify(teamManifest({ ...rest, id: '/', start_url: `/?b=${stamp}` })));
    } catch {
      return c.text('not found', 404);
    }
  });
  app.get('/', serveIndexHtml);
  // Direct /index.html requests must not slip through to serveStatic either —
  // that would hand the shell back without the no-cache header, the exact trap
  // this route exists to close.
  app.get('/index.html', serveIndexHtml);

  // Cache headers + conditional requests for everything serveStatic will hand
  // out. This runs BEFORE serveStatic so a 304 short-circuits without opening
  // the file, and — importantly — it only attaches headers when the file
  // actually exists. Setting them unconditionally would leak `immutable` onto
  // the 404 that a missing chunk produces, poisoning a client that raced a
  // deploy: it would then cache "this chunk does not exist" for a year.
  app.use('/*', async (c, next) => {
    if (c.req.method !== 'GET' && c.req.method !== 'HEAD') return next();
    const rel = safeRelPath(c.req.path);
    if (rel === null) return next();
    const v = validators(join(webRoot, rel));
    if (!v) return next();
    c.header('Cache-Control', cachePolicy(c.req.path));
    c.header('ETag', v.etag);
    c.header('Last-Modified', v.lastModified);
    if (ifNoneMatchSatisfied(c.req.header('if-none-match'), v.etag)) {
      // Only on the 304: serveStatic appends its own `Vary: Accept-Encoding`
      // whenever it actually negotiates an encoding, and this path skips it.
      c.header('Vary', 'Accept-Encoding');
      return c.body(null, 304);
    }
    return next();
  });

  app.use('/*', serveStatic({ root: webRoot, precompressed: true }));

  // Anything that fell through both API routes and static files lands here.
  // API/WS paths return JSON 404 so the client can parse them; everything else
  // is treated as a client-side SPA route and gets index.html.
  //
  // Asset paths (/assets/*) and any path with a file extension must NEVER fall
  // back to index.html — serving HTML with a JS or CSS Content-Type triggers
  // the browser's MIME-type sniffing and breaks module loading. Those return
  // a real 404 instead.
  app.notFound((c) => {
    const path = c.req.path;
    // ── A PERSON TYPING A PATH IS NOT A SCRIPT TAG ASKING FOR A CHUNK ────
    //
    // The extension test below is right about assets and wrong about
    // NAVIGATIONS, and the difference reached the owner twice as "it takes me
    // to a nonexistent virtual page like src…". An agent writes a file path in
    // chat (`web/src/components/ChatPane.tsx`), markdown makes it a link, a tap
    // navigates the tab to /web/src/components/ChatPane.tsx — which has an
    // extension, so this answered `not found` as PLAIN TEXT. In a browser that
    // is a blank page whose only identity is the URL in the title bar, which is
    // precisely what was reported, and why the client's own notFound component
    // never got a chance: the app was never served, so it never booted.
    //
    // `Sec-Fetch-Dest: document` is the browser saying "this is a top-level
    // navigation", sent by every engine that matters and never sent for a
    // script, style or image. Accept is the fallback for anything older. A
    // hashed chunk is still a hard 404 whatever asks for it — that answer is
    // load-bearing for a client racing a deploy — and so is any asset request,
    // because serving HTML with a JS content-type is what MIME sniffing breaks
    // on.
    const isNavigation = (ctx: typeof c) =>
      ctx.req.header('sec-fetch-dest') === 'document' ||
      (ctx.req.header('sec-fetch-dest') === undefined &&
        (ctx.req.header('accept') ?? '').includes('text/html'));
    if (path.startsWith('/api/') || path.startsWith('/ws/')) {
      return c.json({ error: { code: 'not_found', message: 'route not found' } }, 404);
    }
    if (path.startsWith(HASHED_PREFIX) || (/\.[a-zA-Z0-9]+$/.test(path) && !isNavigation(c))) {
      // A missing hashed chunk is the signature of a client that raced a
      // deploy. Make absolutely sure this answer is never cached.
      c.header('Cache-Control', 'no-store');
      return c.text('not found', 404);
    }
    // SPA client route (e.g. /w/:ws/t/:tab) → the no-cache HTML shell.
    return serveIndexHtml(c);
  });
}

/**
 * Hand the browser the install credential as an HttpOnly cookie.
 *
 * `Secure` only over https, because a `Secure` cookie on a plain-http tailnet
 * origin is silently DROPPED by the browser — which would look exactly like
 * auth being broken, with nothing in any log to say why.
 *
 * `SameSite=Strict`: the app only ever talks to its own origin, so nothing
 * legitimate needs the cookie on a cross-site request, and withholding it
 * there is a second lock on the CSRF hole same-origin.ts exists for. A
 * cross-site LINK into muxpad still works — that first navigation is the
 * shell, which is exempt, and it arrives here and gets the cookie set.
 *
 * No-ops when there is no secret loaded (a source checkout that has never
 * booted) rather than sending `muxpad_key=`, which would present an empty
 * credential and get itself refused.
 */
function setBrowserCredential(c: Context): void {
  // Team sign-in: a browser is a PERSON (the proxy names them). Handing it the
  // install secret would let every browser act as the install itself.
  if (teamAuthConfig().mode === 'proxy') return;
  const key = apiCredential();
  if (!key) return;
  // Remember that a browser holds it: switching this install to team sign-in
  // later rotates the key (api-auth.ts rotateIfBrowserIssued).
  markBrowserIssued();
  const secure = new URL(c.req.url).protocol === 'https:' ? '; Secure' : '';
  c.header(
    'Set-Cookie',
    `${COOKIE_NAME}=${key}; Path=/; HttpOnly; SameSite=Strict; Max-Age=31536000${secure}`,
    { append: true },
  );
}
