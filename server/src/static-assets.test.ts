import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brotliCompressSync, gzipSync } from 'node:zlib';
import { Hono } from 'hono';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { COOKIE_NAME, apiCredential, initApiAuth, resetApiAuthForTest } from './api-auth.js';
import { cachePolicy, ifNoneMatchSatisfied, mountStaticWeb } from './static-assets.js';

/**
 * The invalidation contract, pinned. The failure this guards against isn't
 * "slow" — it's a client that pairs a freshly-deployed index.html with a
 * year-cached chunk from the previous build, or caches a 404 for a chunk it
 * asked for mid-deploy. Both are unrecoverable without clearing site data.
 */

let root: string;
let app: Hono;
const JS_BODY = 'x'.repeat(4096);

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'muxpad-static-'));
  mkdirSync(join(root, 'assets'));
  writeFileSync(join(root, 'index.html'), '<!doctype html><title>muxpad</title>');
  writeFileSync(join(root, 'assets', 'index-Cgp7p3nE.js'), JS_BODY);
  writeFileSync(join(root, 'assets', 'index-Cgp7p3nE.js.br'), brotliCompressSync(JS_BODY));
  writeFileSync(join(root, 'assets', 'index-Cgp7p3nE.js.gz'), gzipSync(JS_BODY));
  // A hashed font: no precompressed sibling (woff2 is already brotli inside).
  writeFileSync(join(root, 'assets', 'mono-DWMP51lO.woff2'), 'wOF2fake');
  // What `web/public/assets/` would land as: same directory, but a stable
  // human-authored name that a deploy CAN change in place.
  writeFileSync(join(root, 'assets', 'logo-unhashed.svg'), '<svg/>');
  writeFileSync(join(root, 'sw.js'), 'self.addEventListener("push", () => {});');
  // Shaped like the real one: the route strips `theme_color` and keeps
  // `background_color`, so the fixture has to carry both for that to mean
  // anything.
  writeFileSync(
    join(root, 'manifest.webmanifest'),
    '{"name":"muxpad","theme_color":"#1e1e2e","background_color":"#1e1e2e"}',
  );
  writeFileSync(join(root, 'favicon.svg'), '<svg/>');
  app = new Hono();
  mountStaticWeb(app, root);
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const get = (path: string, headers: Record<string, string> = {}) => app.request(path, { headers });

describe('cache policy', () => {
  it('pins content-hashed assets for a year and marks them immutable', () => {
    expect(cachePolicy('/assets/index-Cgp7p3nE.js')).toBe('public, max-age=31536000, immutable');
    expect(cachePolicy('/assets/mono-DWMP51lO.woff2')).toBe('public, max-age=31536000, immutable');
  });

  it('never pins the documents that name the hashed assets', () => {
    // If any of these were cacheable, a deploy could leave a client on an old
    // shell forever — the whole reason the hashed assets can be immutable.
    expect(cachePolicy('/')).toBe('no-cache');
    expect(cachePolicy('/index.html')).toBe('no-cache');
    expect(cachePolicy('/sw.js')).toBe('no-cache');
    expect(cachePolicy('/manifest.webmanifest')).toBe('no-cache');
  });

  it('gives unhashed public/ files a short life, not an immutable one', () => {
    expect(cachePolicy('/favicon.svg')).toBe('public, max-age=3600');
  });

  it('will not pin an UNHASHED name even under /assets/', () => {
    // web/public/** is copied into the same dist root Vite writes to, so the
    // /assets/ prefix alone does not prove a name is content-derived. Pinning
    // a stable name for a year is unrecoverable without clearing site data,
    // so the hash must be visible in the NAME before immutable is allowed.
    expect(cachePolicy('/assets/logo-unhashed.svg')).toBe('public, max-age=3600');
    expect(cachePolicy('/assets/logo.svg')).toBe('public, max-age=3600');
    expect(cachePolicy('/assets/main-stylesheet.css')).toBe('public, max-age=3600');
  });

  it('still pins the real shapes Vite emits', () => {
    for (const p of [
      '/assets/index-Cgp7p3nE.js',
      '/assets/terminal-fonts-C5w8cBZP.css',
      '/assets/MesloLGS-NF-Bold-LSOmEg34.woff2',
      '/assets/fira-code-400-cyrillic-ext-CH2RtBOi.woff2',
      '/assets/EmojiMartPicker-BIbZDvZp.js',
    ]) {
      expect(cachePolicy(p)).toBe('public, max-age=31536000, immutable');
    }
  });
});

describe('if-none-match', () => {
  it('compares weakly and honours *', () => {
    expect(ifNoneMatchSatisfied('W/"a-b"', 'W/"a-b"')).toBe(true);
    expect(ifNoneMatchSatisfied('"a-b"', 'W/"a-b"')).toBe(true);
    expect(ifNoneMatchSatisfied('W/"x", W/"a-b"', 'W/"a-b"')).toBe(true);
    expect(ifNoneMatchSatisfied('*', 'W/"a-b"')).toBe(true);
    expect(ifNoneMatchSatisfied('W/"other"', 'W/"a-b"')).toBe(false);
    expect(ifNoneMatchSatisfied(undefined, 'W/"a-b"')).toBe(false);
  });
});

describe('serving', () => {
  it('serves the HTML shell NO-STORE, so an installed app cannot keep an old one', async () => {
    // Was `no-cache` — "revalidate before use", which is correct and which the
    // installed iOS app does not honour: after a shell change it went on
    // serving the previous one through a delete-and-re-add, while a Safari tab
    // on the same URL served the new one. The shell is ~2.6KB and names only
    // hashed assets, so caching it saves nothing and costs a class of bug.
    //
    // It matters most at INSTALL time: the shell carries the iOS status-bar
    // meta, which iOS reads when the app is added to the home screen, so a
    // stale shell bakes stale window chrome into the install.
    const res = await get('/');
    expect(res.headers.get('cache-control')).toBe('no-store');
    // The validator is still sent — it costs nothing and a client that asks
    // with it still gets a correct answer — but it must NEVER be the reason a
    // stale shell is reused.
    expect(res.headers.get('etag')).toBeTruthy();
  });

  it('serves the brotli artifact when the client accepts it', async () => {
    const res = await get('/assets/index-Cgp7p3nE.js', { 'accept-encoding': 'br, gzip' });
    expect(res.headers.get('content-encoding')).toBe('br');
    expect(res.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(Number(res.headers.get('content-length'))).toBeLessThan(JS_BODY.length);
  });

  it('falls back to gzip, then identity', async () => {
    const gz = await get('/assets/index-Cgp7p3nE.js', { 'accept-encoding': 'gzip' });
    expect(gz.headers.get('content-encoding')).toBe('gzip');
    const raw = await get('/assets/index-Cgp7p3nE.js');
    expect(raw.headers.get('content-encoding')).toBeNull();
    expect(await raw.text()).toBe(JS_BODY);
  });

  it('304s a hashed asset the client already holds', async () => {
    const first = await get('/assets/index-Cgp7p3nE.js', { 'accept-encoding': 'br' });
    const etag = first.headers.get('etag') as string;
    const res = await get('/assets/index-Cgp7p3nE.js', {
      'accept-encoding': 'br',
      'if-none-match': etag,
    });
    expect(res.status).toBe(304);
    expect(res.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(res.headers.get('vary')).toBe('Accept-Encoding');
    expect(await res.text()).toBe('');
  });

  it('emits exactly one Vary on a negotiated response', async () => {
    const res = await get('/assets/index-Cgp7p3nE.js', { 'accept-encoding': 'br' });
    expect(res.headers.get('vary')).toBe('Accept-Encoding');
  });

  it('refuses to cache a missing chunk — a client mid-deploy must retry', async () => {
    const res = await get('/assets/index-NOTBUILT.js');
    expect(res.status).toBe(404);
    expect(res.headers.get('cache-control')).toBe('no-store');
    // and it must NOT be the SPA shell, or the browser MIME-sniffs HTML as JS
    expect(res.headers.get('content-type')).toMatch(/text\/plain/);
  });

  it('stamps the build into the manifest start_url, and never caches it', async () => {
    // An installed iOS app launches at start_url with no address bar. If that
    // URL's response is in the webview's store the install is FROZEN on it —
    // through deleting the icon and re-adding, because deleting an icon does
    // not clear the origin's data. A phone spent an hour launching a shell
    // from before the status-bar meta was removed for exactly this reason.
    const res = await get('/manifest.webmanifest');
    expect(res.headers.get('cache-control')).toBe('no-store');
    const m = JSON.parse(await res.text()) as Record<string, unknown> & {
      start_url: string;
      name: string;
    };
    expect(m.start_url).toMatch(/^\/\?b=.+/);
    // Stamped from the SHELL's validator, so a web-only deploy moves it. The
    // server's build id does not: it measures server/dist and shared/dist, and
    // every fix that failed to reach his phone was web-only.
    // Everything else is still the file's.
    expect(m.name).toBe('muxpad');
    // …EXCEPT `theme_color`, which is stripped. For an installed app iOS
    // prefers the manifest's colour over the page's meta, and the manifest's
    // is frozen at install time — so with eleven switchable themes it can only
    // ever be right for one. Dropping it makes the runtime meta authoritative.
    // Measured: the meta read #e0e0e0 and the status bar was drawn near-black.
    expect(m).not.toHaveProperty('theme_color');
    // The splash colour stays: it paints before a page exists to have a theme.
    expect(m).toHaveProperty('background_color');
    // AND THE APP'S IDENTITY IS CONSTANT. With no `id` the manifest identity
    // algorithm falls back to `start_url` — which carries the build stamp
    // above, so every deploy would mint a new application identity and the
    // installed app could be treated as a different one. Found by review.
    expect(m.id).toBe('/');
  });

  it('keeps the same app identity across two builds that move start_url', async () => {
    const first = JSON.parse(await (await get('/manifest.webmanifest')).text()) as {
      id: string;
      start_url: string;
    };
    // A new shell: a different validator, so a different stamp. Put the
    // fixture back afterwards — the whole file shares one temp root.
    const shell = '<!doctype html><title>muxpad</title>';
    writeFileSync(join(root, 'index.html'), '<!doctype html><title>muxpad v2</title>');
    try {
      const second = JSON.parse(await (await get('/manifest.webmanifest')).text()) as {
        id: string;
        start_url: string;
      };
      expect(second.start_url).not.toBe(first.start_url);
      expect(second.id).toBe(first.id);
    } finally {
      writeFileSync(join(root, 'index.html'), shell);
    }
  });

  it('serves the no-store shell for SPA routes too', async () => {
    // Same shell, same reason: a deep link is how the installed app launches.
    const res = await get('/w/dev/t/muxpad');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/text\/html/);
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  /**
   * ── THE "NONEXISTENT VIRTUAL PAGE LIKE src…" ─────────────────────────
   *
   * Reported twice. An agent writes a file path in chat
   * (`web/src/components/ChatPane.tsx`), markdown turns it into a link, a tap
   * navigates the tab there — and because the path has an extension this
   * answered `not found` as PLAIN TEXT. In a browser that is a blank page
   * whose only identity is the URL in the title bar.
   *
   * The client has had a notFound component since c971c049 and it could never
   * have run: the app was never served, so it never booted. Measured against
   * the running server before this changed — 45s waiting for a root that
   * never appeared, status 404.
   */
  it('serves the app for a NAVIGATION to a path with an extension', async () => {
    const res = await get('/src/components/ChatPane.tsx', { 'sec-fetch-dest': 'document' });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/text\/html/);
  });

  it('falls back to Accept where Sec-Fetch-Dest is absent', async () => {
    const res = await get('/notes/2026.md', { accept: 'text/html,application/xhtml+xml' });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/text\/html/);
  });

  it('still hard-404s an ASSET request for the same path', async () => {
    // Serving HTML with a JS content-type is what MIME sniffing breaks on, so
    // the discriminator has to be what the browser says it is FETCHING, not
    // the shape of the path.
    const res = await get('/src/components/ChatPane.tsx', { 'sec-fetch-dest': 'script' });
    expect(res.status).toBe(404);
    expect(res.headers.get('content-type')).toMatch(/text\/plain/);
  });

  it('still hard-404s a missing hashed chunk even on a navigation', async () => {
    // A client racing a deploy depends on this answer, and a chunk is never
    // a page: the shell here would be cached HTML under a .js URL.
    const res = await get('/assets/index-NOTBUILT.js', { 'sec-fetch-dest': 'document' });
    expect(res.status).toBe(404);
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it('keeps /api and /ws 404s machine-readable', async () => {
    const res = await get('/api/nope');
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe('not_found');
  });

  it('never lets a static path escape the web root', async () => {
    for (const path of ['/../package.json', '/assets/../../package.json', '/assets//..//x']) {
      const res = await get(path);
      expect(res.status).toBe(404);
    }
  });
});

/**
 * `GET /api/build` — the one thing a resumed iOS PWA can ask to find out that it
 * is running last week's bundle. Its own web root, because the interesting case
 * is a DEPLOY: index.html is rewritten under a live server and the next answer
 * has to be the new build, not a memoized old one.
 */
describe('build identifier', () => {
  let buildRoot: string;
  let buildApp: Hono;
  const shell = (entry: string) =>
    `<!doctype html><html><body><div id="root"></div><script type="module" crossorigin src="${entry}"></script></body></html>`;
  const writeShell = (entry: string) => writeFileSync(join(buildRoot, 'index.html'), shell(entry));

  beforeAll(() => {
    buildRoot = mkdtempSync(join(tmpdir(), 'muxpad-build-'));
    writeShell('/assets/index-Cgp7p3nE.js');
    buildApp = new Hono();
    mountStaticWeb(buildApp, buildRoot);
  });
  afterAll(() => rmSync(buildRoot, { recursive: true, force: true }));

  const build = async () => {
    const res = await buildApp.request('/api/build');
    return { res, body: (await res.json()) as { build: string | null } };
  };

  it('names the entry chunk the shell on disk points at', async () => {
    const { res, body } = await build();
    expect(res.status).toBe(200);
    expect(body.build).toBe('index-Cgp7p3nE.js');
  });

  it('is never cached — a stale answer is a client that never updates', async () => {
    const { res } = await build();
    expect(res.headers.get('cache-control')).toBe('no-store');
    // And no validator either: a 304 here is the same failure wearing a
    // different status code.
    expect(res.headers.get('etag')).toBeNull();
  });

  it('reports the NEW build immediately after a deploy rewrites the shell', async () => {
    expect((await build()).body.build).toBe('index-Cgp7p3nE.js');
    writeShell('/assets/index-ZZZZ9999.js');
    expect((await build()).body.build).toBe('index-ZZZZ9999.js');
  });

  it('answers null rather than 404 when the shell names no bundle', async () => {
    // The dev shell, and any shell we cannot parse. A client that gets null
    // learns nothing and must stay quiet — which is the safe direction.
    writeShell('/src/main.tsx');
    const { res, body } = await build();
    expect(res.status).toBe(200);
    expect(body.build).toBeNull();
    writeShell('/assets/index-Cgp7p3nE.js');
  });

  it('answers null when there is no built shell at all', async () => {
    const empty = new Hono();
    mountStaticWeb(empty, join(tmpdir(), 'muxpad-no-such-dist'));
    const res = await empty.request('/api/build');
    expect(res.status).toBe(200);
    expect((await res.json()) as { build: string | null }).toEqual({ build: null });
  });
});

/**
 * ── THE BROWSER'S CREDENTIAL ─────────────────────────────────────────────
 *
 * The web UI can only ever hold one by being handed it with the shell. The
 * alternative — the secret interpolated into the HTML, or an endpoint that
 * hands it out — puts it where page JavaScript can read it, and the whole
 * point of authenticating callers is that a page is not automatically
 * trusted.
 */
describe('the credential handed out with the shell', () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'muxpad-shellkey-'));
    resetApiAuthForTest();
    initApiAuth(dir);
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
    resetApiAuthForTest();
  });

  const cookieOf = (res: Response) =>
    (res.headers.get('set-cookie') ?? '')
      .split(/,\s*(?=[A-Za-z_]+=)/)
      .find((c) => c.startsWith(`${COOKIE_NAME}=`)) ?? '';

  it('rides the shell, HttpOnly and SameSite=Strict', async () => {
    const c = cookieOf(await get('/'));
    expect(c).toContain(`${COOKIE_NAME}=${apiCredential()}`);
    // HttpOnly so page JS cannot read it; Strict because the app only ever
    // talks to its own origin, which makes it a second lock on the CSRF hole.
    expect(c).toContain('HttpOnly');
    expect(c).toContain('SameSite=Strict');
    expect(c).toContain('Path=/');
  });

  it('is set on a 304 TOO, which is the whole trap', async () => {
    // The shell short-circuits on a validator match, so a client that already
    // holds the HTML would otherwise never receive a credential: an app that
    // works on a cold load and 401s on a warm one.
    const first = await get('/');
    const etag = first.headers.get('etag') as string;
    const again = await get('/', { 'if-none-match': etag });
    expect(again.status).toBe(304);
    expect(cookieOf(again)).toContain(`${COOKIE_NAME}=${apiCredential()}`);
  });

  it('is served on /index.html as well as /', async () => {
    expect(cookieOf(await get('/index.html'))).toContain(COOKIE_NAME);
  });

  describe('never on a team server, whichever mode names the person', () => {
    afterEach(() => vi.unstubAllEnvs());
    // The check used to say `mode === 'proxy'`: tailscale mode would have
    // handed every browser the install key, i.e. made every person the install.
    for (const mode of ['proxy', 'tailscale'])
      it(mode, async () => {
        vi.stubEnv('MUXPAD_AUTH_MODE', mode);
        expect(cookieOf(await get('/'))).toBe('');
      });
  });

  it('is NOT Secure over plain http, or the browser would drop it', async () => {
    // A `Secure` cookie on a plain-http tailnet origin is silently discarded,
    // which looks exactly like auth being broken with nothing in any log.
    expect(cookieOf(await get('/'))).not.toContain('Secure');
  });

  it('sends NOTHING when no secret is loaded, rather than an empty key', async () => {
    // A source checkout that has never booted. `muxpad_key=` would present an
    // empty credential and get itself refused.
    resetApiAuthForTest();
    expect(cookieOf(await get('/'))).toBe('');
    initApiAuth(dir);
  });
});
