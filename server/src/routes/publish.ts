import { randomBytes } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, isAbsolute, join, resolve, sep } from 'node:path';
import type Database from 'better-sqlite3';
import { Hono } from 'hono';
import type { Funnel } from '../funnel.js';
import {
  type PublicBase,
  type PublicBaseAudience,
  type PublicBaseResolver,
  createPublicBaseResolver,
  durabilityNote,
  normalizeBaseUrl,
} from '../public-base.js';
import { recordPublishAction } from '../publish-actions.js';
import {
  DEFAULT_LIFESPAN_DAYS,
  clearLifespan,
  expireNow,
  expiryOf,
  extendLifespan,
  setLifespan,
} from '../publish-expiry.js';
import { indexForFiles } from '../publish-index.js';
import { publishOriginTabs } from '../publish-origins.js';
import { principalOf } from '../team/identity.js';
import {
  type PublishSourcePolicy,
  copyPinned,
  inspectTree,
  publishSourcePolicy,
} from '../team/publish-sources.js';
import {
  type TunnelEnsureResult,
  noteTunnelDown,
  noteTunnelUp,
  readTunnelRecord,
  readTunnelStatus,
  tunnelBaseUrl,
  tunnelWarning,
  waitForTunnelUrl,
} from '../tunnel/TunnelApp.js';
import { probeUrlHealth } from '../url-health.js';

/**
 * Publish API (docs/plans/2026-08-28-muxpad-publish.md §2) — mounted on the
 * MAIN (tailnet) port; the published bytes are served by the separate public
 * static app (public-server.ts).
 *
 *   POST   /api/publish { path, name?, public_base_url? }
 *          → { slug, url, files, bytes, warning? }
 *   GET    /api/publish → { publishes: [{ slug, files, bytes, created }] }
 *   DELETE /api/publish/:slug
 *
 * No DB rows for the publishes themselves: a publish is fully described by
 * its slug directory on disk (created = dir birthtime), so the filesystem IS
 * the record — nothing to migrate, nothing to drift when a dir is removed by
 * hand.
 *
 * URL resolution does NOT live here. These routes call the ONE resolver in
 * public-base.ts (`createPublicBaseResolver`), which puts configuration first
 * and then ranks what it discovered by how long the address LIVES:
 *
 *   env > pinned > [ tunnel / hint / tailnet / funnel / persisted,
 *                    ordered by durability for the audience ] > local
 *
 * The default audience is `tailnet` — the durable answer, because these
 * artifacts are read on their author's own devices and every one of those is a
 * tailnet node. `audience: 'public'` (POST body, or `?audience=public` on the
 * GETs) asks for the sendable form instead, and is told when it has a shelf
 * life. See PublicBaseAudience.
 *
 *   env       MUXPAD_PUBLIC_BASE_URL — a permanent domain, set once.
 *   pinned    `public_base_url_pinned`, set by `muxpad publish --set-base`,
 *             for a tunnel whose name changes on every restart.
 *   hint      the `public_base_url` in this POST's body — the CLI discovers it
 *             in the pane shell, because under launchd the macOS Tailscale app
 *             CLI refuses to run ("The Tailscale GUI failed to start",
 *             CLIError 3). Below `pinned` on purpose: it is the funnel url,
 *             and it is exactly what used to clobber a working base.
 *   funnel    server-side `funnel.ensure()` discovery (dev / non-launchd).
 *   persisted the `public_base_url` global, seeded by hint or funnel, so
 *             headless/cron publishes keep working.
 *   local     the loopback url + a warning. Never shareable, and says so.
 *
 * Dead candidates are probed out (a quick tunnel whose process exited stops
 * resolving); see public-base.ts for the honest limit of that check.
 *
 * Source paths must be absolute; any path the server can read is fair game
 * (personal tool). The one refusal is publishing the public dir into itself —
 * as the source, as an ancestor of the source, or (via a nested symlink) as a
 * descendant reached from inside it — all of which recurse into our own
 * output. See copyDereferenced.
 *
 * A named republish STAGES into a sibling temp dir and promotes by rename, so
 * a failed publish never destroys the version that was already live.
 *
 * VERSIONS
 * --------
 * The promote step used to `rm` the tree it moved aside. It now ROTATES it:
 * `<slug>` becomes `<slug>@2`, `@2` becomes `@3`, and the oldest falls off at
 * PUBLISH_VERSIONS_KEEP. Every version is a real directory under the public
 * root, so `/slug@2/` is served by the same static app with no new routing and
 * no new trust surface.
 *
 * Sibling directories rather than `<slug>/@2/` nested inside the current tree:
 * nesting would put history inside the thing being replaced (so every publish
 * would have to lift it out and put it back, losing atomicity), would fold
 * every old version into the current one's byte count, and would collide with a
 * source that happens to contain an `@2` entry. `@` cannot appear in SLUG_RE,
 * so `<slug>@<n>` can never collide with a real slug and the listing filter
 * already excludes them.
 *
 * The numbering is RELATIVE AGE (`@2` = previous), not a monotonic revision —
 * see ArtifactVersionSchema in @muxpad/shared for why.
 */

const SLUG_RE = /^[a-z0-9-]{1,64}$/;

/**
 * THE RANDOM TAIL EVERY SLUG CARRIES, AND WHY A NAME IS ONLY A PREFIX.
 *
 * This domain is the open internet and has no index, no listing and no auth —
 * so the ONLY thing standing between a published artifact and anybody who
 * thinks to try `/orbit-pitch/` is whether the slug can be guessed. Named
 * slugs were plain words: `roof-office`, `lior-susan-background`,
 * `muxpad-slack-setup`. A scraper with a wordlist walks that domain in an
 * afternoon, and what it finds is personal — pitches, apartment hunts, named
 * people.
 *
 * So `--name=foo` now means "a link whose name BEGINS foo": the stored slug is
 * `foo-<id>`, and the id is 40 bits of crypto randomness (8 chars of base32,
 * ~1.1e12 possibilities). The readable half survives because the user still
 * has to recognise their own links in a list.
 *
 * REPUBLISHING STILL LANDS IN PLACE. `--name=foo` finds the existing `foo-<id>`
 * and overwrites that (rotating it to `@2`), rather than minting a second id —
 * which would recreate, under a new mechanism, exactly the acme-creative2…6
 * pile `--update` was introduced to stop.
 */
const SLUG_ID_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789'; // no look-alikes
const SLUG_ID_LEN = 8;

export function mintSlugId(): string {
  // Rejection-free: 31 symbols from a byte is biased, so take 5 bits a time
  // and re-roll the 1-in-32 that falls off the end of the alphabet.
  let out = '';
  while (out.length < SLUG_ID_LEN) {
    for (const b of randomBytes(SLUG_ID_LEN)) {
      const i = b & 31;
      if (i < SLUG_ID_ALPHABET.length) out += SLUG_ID_ALPHABET[i];
      if (out.length === SLUG_ID_LEN) break;
    }
  }
  return out;
}

const SLUG_ID_RE = new RegExp(`-[${SLUG_ID_ALPHABET}]{${SLUG_ID_LEN}}$`);

/** The readable half of a slug — what the user typed as `--name`. */
export function slugBaseName(slug: string): string {
  return slug.replace(SLUG_ID_RE, '');
}

/**
 * Resolve a user-supplied name to the slug it ALREADY has on disk, if any.
 *
 * Accepts either half: the full `foo-7k3mqp2x` (what the CLI prints and what
 * `--update` is given), or the bare `foo` the user remembers. A legacy slug
 * with no id at all — everything published before this — matches exactly, so
 * republishing one keeps its old URL working rather than orphaning it.
 */
export function findExistingSlug(publicDir: string, name: string): string | null {
  if (existsSync(join(publicDir, name))) return name;
  let best: { slug: string; mtime: number } | null = null;
  let entries: import('node:fs').Dirent[];
  try {
    entries = readdirSync(publicDir, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const e of entries) {
    if (!e.isDirectory() || !SLUG_RE.test(e.name)) continue;
    if (slugBaseName(e.name) !== name || e.name === name) continue;
    const mtime = statSync(join(publicDir, e.name)).mtimeMs;
    // Several ids under one name should not happen, but if an older build left
    // two, the NEWEST is the live one — the others are already orphaned links.
    if (!best || mtime > best.mtime) best = { slug: e.name, mtime };
  }
  return best?.slug ?? null;
}

/**
 * How many PREVIOUS versions of a named slug survive a republish. Three is a
 * rollback aid, not an archive: the artifacts are copies of trees that still
 * exist wherever they were built, and an unbounded chain would quietly turn the
 * public dir into a disk-eating mirror of every build ever made.
 */
export const PUBLISH_VERSIONS_KEEP = 3;

/** Directory name for version `n` (n ≥ 2) of `slug`. */
export function versionDirName(slug: string, n: number): string {
  return `${slug}@${n}`;
}

// The base-url vocabulary moved to public-base.ts, which is now the SINGLE
// resolver both this route's write path and its read path go through. Re-export
// so existing importers keep working.
export { PUBLIC_BASE_URL_KEY, normalizeBaseUrl } from '../public-base.js';

export function publicDirOf(dataDir: string): string {
  return join(dataDir, 'public');
}

/**
 * The base block every surface reports, built in ONE place so the CLI, the
 * Hosted view and the publish response cannot describe the same base
 * differently.
 *
 * `durability` and `note` are the fix for the defect this route was shipping
 * silently: the response said `reachable: true` about a Cloudflare quick tunnel
 * that would lose its hostname at the next restart, and nothing anywhere said
 * the link had a shelf life. `note` is the human sentence; `durability` is the
 * machine-readable half, so a caller can decide without string-matching.
 *
 * `localAsNull` because a loopback fallback is not a shareable link — the
 * listing reports it as no link at all rather than something that looks
 * copyable and isn't — while `PUT /base` echoes back exactly what it stored.
 */
function baseInfo(
  resolved: PublicBase,
  opts?: { localAsNull?: boolean; audience?: PublicBaseAudience },
) {
  // The note depends on WHO ASKED, not only on what was found: a tailnet address
  // is the right default answer and a wrong `--public` one, and the sentence has
  // to say which of those just happened.
  const note = durabilityNote(resolved.durability, opts?.audience ?? 'tailnet');
  return {
    url: opts?.localAsNull !== false && resolved.source === 'local' ? null : resolved.baseUrl,
    source: resolved.source,
    reachable: resolved.health ? resolved.health.alive : null,
    durability: resolved.durability,
    ...(note ? { note } : {}),
    ...(resolved.warning ? { warning: resolved.warning } : {}),
  };
}

/**
 * Recursive copy that fully dereferences symlinks so the public tree holds
 * ONLY regular files — the static server's symlink-containment check then
 * never trips on legitimate content. (node's cpSync `dereference` does not
 * dereference NESTED symlinks, hence hand-rolled.) Broken links and
 * non-regular files (sockets, fifos) are skipped; a symlink loop eventually
 * errors out of statSync and is skipped the same way.
 */
const MAX_COPY_DEPTH = 32;

/** Age past which a leftover `.staging-*` / `.retired-*` dir is crash debris. */
const STALE_STAGING_MS = 60 * 60 * 1000;

/** Thrown out of a copy when the team source policy refuses an entry. */
class PublishRefused extends Error {}

function copyDereferenced(
  src: string,
  dest: string,
  forbidden: string,
  depth = 0,
  policy: PublishSourcePolicy | null = null,
): void {
  if (depth > MAX_COPY_DEPTH) return; // symlink-cycle / pathological nesting cap
  let st: ReturnType<typeof statSync>;
  let real: string;
  try {
    st = statSync(src); // follows symlinks
    real = policy ? realpathSync.native(src) : realpathSync(src);
  } catch {
    return; // broken symlink / vanished mid-copy — skip
  }
  // A NESTED symlink can point at the public dir itself, an ANCESTOR of it
  // (like $HOME or /), or — just as bad — a DESCENDANT of it (another
  // publish, or the very destination we are writing into). Any of those makes
  // the copy re-enter our own output for an unbounded blow-up and mirrors
  // sensitive trees to the internet. The top-level guard in the route can't
  // see nested links — enforce all three directions here.
  //
  // The descendant case was the live hole: publishing a source containing
  // `loop -> <dataDir>/public/site` to slug `site` created the destination and
  // then copied it into itself, `site/loop/loop/…` down to MAX_COPY_DEPTH.
  // The cap bounded it but still allowed huge amplification, ENAMETOOLONG,
  // disk exhaustion and a long synchronous event-loop stall.
  const realPrefix = real.endsWith(sep) ? real : real + sep;
  const forbiddenPrefix = forbidden.endsWith(sep) ? forbidden : forbidden + sep;
  if (real === forbidden || forbidden.startsWith(realPrefix) || real.startsWith(forbiddenPrefix))
    return;
  // team-muxpad (review R2): EVERY entry is checked where it really lives, so
  // a link inside a directory cannot reach out of the caller's roots. One
  // refusal aborts the whole publish rather than shipping a partial tree.
  const why = policy?.refuse(real, st);
  if (why) throw new PublishRefused(why);
  if (st.isDirectory()) {
    mkdirSync(dest, { recursive: true });
    for (const name of readdirSync(src))
      copyDereferenced(join(src, name), join(dest, name), forbidden, depth + 1, policy);
  } else if (st.isFile()) {
    // Copy what was CHECKED: the resolved path, not a name that may have been
    // swapped for a link since. In team mode, through one pinned handle that
    // must still be the authorized file (review R3, F3).
    if (policy) {
      const moved = copyPinned(real, dest, st);
      if (moved) throw new PublishRefused(moved);
    } else copyFileSync(real, dest);
  }
}

function dirStats(dir: string): { files: number; bytes: number } {
  let files = 0;
  let bytes = 0;
  for (const e of readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (!e.isFile()) continue;
    files += 1;
    bytes += statSync(join(e.parentPath, e.name)).size;
  }
  return { files, bytes };
}

/**
 * Rotate `<slug>` into `<slug>@2`, shifting the existing chain up and dropping
 * whatever falls past the retention cap.
 *
 * Returns the path the CURRENT tree was moved to, so the caller can put it back
 * if the promote that follows fails. Pure renames on one filesystem: each is
 * atomic, and a crash mid-chain can at worst leave a gap in the history — never
 * damage the live version, which is not touched until the last step.
 */
export function rotateVersions(publicDir: string, slug: string): string | null {
  const dest = join(publicDir, slug);
  if (!existsSync(dest)) return null;
  // Drop the one about to fall off the end FIRST, so the shift below always
  // renames into a free name.
  rmSync(join(publicDir, versionDirName(slug, PUBLISH_VERSIONS_KEEP + 1)), {
    recursive: true,
    force: true,
  });
  for (let n = PUBLISH_VERSIONS_KEEP; n >= 2; n--) {
    const from = join(publicDir, versionDirName(slug, n));
    if (existsSync(from)) renameSync(from, join(publicDir, versionDirName(slug, n + 1)));
  }
  const retired = join(publicDir, versionDirName(slug, 2));
  renameSync(dest, retired);
  return retired;
}

/** Every existing version dir for `slug`, oldest-numbered first. */
function listVersionDirs(publicDir: string, slug: string): number[] {
  const out: number[] = [];
  for (let n = 2; n <= PUBLISH_VERSIONS_KEEP + 1; n++) {
    if (existsSync(join(publicDir, versionDirName(slug, n)))) out.push(n);
  }
  return out;
}

export function publishRoutes(deps: {
  db: Database.Database;
  dataDir: string;
  funnel: Funnel;
  publicPort?: number;
  /** MUXPAD_PUBLIC_BASE_URL. Highest-precedence base — see public-base.ts. */
  publicBaseUrl?: string | undefined;
  /** Injectable so tests can drive reachability without real network calls. */
  baseResolver?: PublicBaseResolver;
  baseProbe?: ((url: string) => Promise<import('@muxpad/shared').UrlHealth>) | undefined;
  baseProbeTtlMs?: number | undefined;
  /**
   * The no-exec tailnet-name lookup (tailnet-hostname.ts). Absent = off, which
   * is what every test gets; index.ts wires the real one. See PublicBaseDeps.
   */
  tailnetHostname?: (() => Promise<string | null>) | undefined;
  /**
   * muxpad's own Cloudflare tunnel. Absent = this instance cannot run one
   * (no app registry wired — HTTP-only tests), which must degrade to exactly
   * the behaviour that existed before the tunnel did.
   */
  tunnel?:
    | {
        ensure(opts?: { start?: boolean }): Promise<TunnelEnsureResult>;
        /** Bound on how long a publish waits for a cold tunnel. */
        firstUrlWaitMs?: number;
      }
    | undefined;
}): Hono {
  const app = new Hono();
  // ONE resolver for every path in this file. The read path (GET /) and the
  // write path (POST /) used to answer independently, which is how the Hosted
  // UI and `muxpad publish` could print different urls for the same artifact.
  const base =
    deps.baseResolver ??
    createPublicBaseResolver({
      db: deps.db,
      funnel: deps.funnel,
      publicPort: deps.publicPort ?? 7778,
      ...(deps.publicBaseUrl ? { configuredBaseUrl: deps.publicBaseUrl } : {}),
      // Wired unconditionally, even without `deps.tunnel`: the RECORD lives in
      // the database and outlives this process (ptyd owns the tunnel), so a
      // main server that has just restarted must be able to read back a tunnel
      // it did not itself start.
      tunnelBaseUrl: () => tunnelBaseUrl(deps.db),
      tunnelWarning: () => tunnelWarning(deps.db),
      ...(deps.baseProbe ? { probe: deps.baseProbe } : {}),
      ...(deps.baseProbeTtlMs !== undefined ? { probeTtlMs: deps.baseProbeTtlMs } : {}),
      ...(deps.tailnetHostname ? { tailnetHostname: deps.tailnetHostname } : {}),
    });

  /**
   * The write path: discovery is allowed (a user-shell CLI can exec tailscale
   * where the daemon cannot) and reachability is checked, so `muxpad publish`
   * warns at the moment of publishing if the link it just printed is dead.
   */
  const resolveForPublish = (hint: unknown, audience: PublicBaseAudience) =>
    base.resolve({ hint, allowDiscovery: true, probe: true, audience });

  /**
   * `audience` off the wire, defaulting to the durable answer.
   *
   * Anything other than the literal `public` means the DEFAULT, deliberately —
   * a typo, an older CLI, a field nobody sent. The failure mode of guessing
   * wrong here is asymmetric: default-when-public-was-meant prints a link that
   * works and is private, public-when-default-was-meant prints a link that dies.
   */
  const audienceOf = (raw: unknown): PublicBaseAudience =>
    raw === 'public' ? 'public' : 'tailnet';

  app.post('/', async (c) => {
    const body = (await c.req.json().catch(() => null)) as {
      path?: unknown;
      name?: unknown;
      update?: unknown;
      public_base_url?: unknown;
      audience?: unknown;
      days?: unknown;
      /**
       * THE CHAT THAT PUBLISHED THIS, when there is one.
       *
       * Nothing anywhere recorded that before: the public dir is keyed by slug
       * and the expiry store by slug, and neither has ever known who made it.
       * Optional, because `muxpad publish` runs from ordinary shells too.
       */
      pane?: unknown;
    } | null;
    const src = typeof body?.path === 'string' ? body.path : '';
    if (!src || !isAbsolute(src))
      return c.json({ error: { code: 'bad_request', message: 'path must be absolute' } }, 400);
    const name = body?.name;
    if (name !== undefined && (typeof name !== 'string' || !SLUG_RE.test(name)))
      return c.json(
        { error: { code: 'bad_request', message: 'name must match [a-z0-9-]{1,64}' } },
        400,
      );
    // `update: true` means "replace THIS existing artifact". The distinction
    // from a plain `name` is a safety one, and it is the point of the flag:
    // `--name` creates-or-replaces, so a typo silently mints a new artifact —
    // which is exactly how the live public dir accumulated acme-creative,
    // acme-creative2 … acme-creative6 instead of six versions of one thing.
    // `--update` refuses to create, so a typo is a 404 you can read.
    const update = body?.update === true;
    if (update && typeof name !== 'string')
      return c.json({ error: { code: 'bad_request', message: 'update requires a name' } }, 400);
    const hint = body?.public_base_url;
    if (hint !== undefined && normalizeBaseUrl(hint) === null)
      return c.json(
        {
          error: {
            code: 'bad_request',
            message: 'public_base_url must be a well-formed https origin',
          },
        },
        400,
      );

    const srcPath = resolve(src);
    // team-muxpad (reviews R2, R3): in team mode a source must lie in a folder
    // the server assigned the caller (or an admin listed) and never in server
    // data or credentials. Authorized BEFORE anything looks at the path, and
    // a missing path gets the same answer as a forbidden one — otherwise the
    // route tells a member which files exist anywhere on the host (live #7).
    const sourcePolicy = publishSourcePolicy(deps.db, principalOf(c), deps.dataDir);
    if (sourcePolicy) {
      const admitted = sourcePolicy.admit(srcPath);
      if ('refused' in admitted)
        return c.json({ error: { code: 'forbidden', message: admitted.refused } }, 403);
    }
    let st: ReturnType<typeof statSync>;
    try {
      st = statSync(srcPath);
    } catch {
      return c.json({ error: { code: 'not_found', message: `no such path: ${srcPath}` } }, 404);
    }
    if (!st.isFile() && !st.isDirectory())
      return c.json(
        { error: { code: 'bad_request', message: 'path is not a file or directory' } },
        400,
      );

    const publicDir = publicDirOf(deps.dataDir);
    mkdirSync(publicDir, { recursive: true });
    // Publishing the public dir (or an ancestor like the data dir) would
    // copy the destination into itself, recursively.
    const realOf = sourcePolicy ? realpathSync.native : realpathSync;
    const realSrc = realOf(srcPath);
    const realPub = realpathSync(publicDir);
    // NB: realSrc may be '/' (or another sep-terminated root); naive
    // `realSrc + sep` would be '//' and never match, letting `publish /`
    // copy the whole filesystem into the publicly served dir.
    const srcPrefix = realSrc.endsWith(sep) ? realSrc : realSrc + sep;
    if (realSrc === realPub || realSrc.startsWith(realPub + sep) || realPub.startsWith(srcPrefix))
      return c.json(
        {
          error: { code: 'bad_request', message: 'refusing to publish the public dir into itself' },
        },
        400,
      );
    const refusedSource = sourcePolicy?.refuse(realSrc, st);
    if (refusedSource) return c.json({ error: { code: 'forbidden', message: refusedSource } }, 403);

    // Named slug: republish-in-place semantics (the previous tree rotates to
    // @2). Random slug: 8 hex chars of crypto randomness, retried on the
    // ~impossible collision.
    // EVERY slug carries a random id (see mintSlugId) — a name is a prefix,
    // not the whole address. A republish of a name that already exists lands on
    // the SAME slug so the link the user already sent keeps working.
    let slug = '';
    if (typeof name === 'string') {
      const existing = findExistingSlug(publicDir, name);
      if (update && !existing)
        return c.json(
          {
            error: {
              code: 'not_found',
              message: `no published artifact named ${name} — publish it first, or drop --update to create it`,
            },
          },
          404,
        );
      slug = existing ?? `${slugBaseName(name)}-${mintSlugId()}`;
    }
    if (!slug) {
      do {
        slug = mintSlugId();
      } while (existsSync(join(publicDir, slug)));
    }
    // STAGE THEN SWAP. A republish used to `rmSync(dest)` and copy straight
    // into the live path: any failure part-way (disk full, permissions,
    // ENAMETOOLONG, the source changing under us) left a half-published
    // artifact AND had already destroyed the last known-good one, with no way
    // back. Now the new tree is built in a sibling temp dir on the same
    // filesystem, and only a successful build gets promoted by rename — so a
    // failure leaves the previous publish exactly as it was, and a reader
    // never sees a partial tree.
    //
    // The staging name starts with '.', which SLUG_RE cannot produce, so it can
    // never collide with a real slug and GET / filters it out. (The old
    // `.retired-*` scratch name is gone — the previous tree now rotates to
    // `<slug>@2` and is KEPT.) A crash between the rotate and the promote
    // leaves the live slug missing while its content sits at `@2`; that is
    // recoverable by hand and, unlike the pre-staging behaviour, loses nothing.
    const dest = join(publicDir, slug);
    const staging = join(publicDir, `.staging-${randomBytes(6).toString('hex')}`);
    for (const e of readdirSync(publicDir)) {
      if (!e.startsWith('.staging-') && !e.startsWith('.retired-')) continue;
      const stale = join(publicDir, e);
      try {
        // Age-gated so a concurrent publish's live staging dir is never the
        // one we sweep; anything this old is debris from a crash.
        //
        // btime is not universally available — libuv reports 0 where the
        // filesystem has none, which would make EVERY scratch dir look ancient
        // and let this delete a concurrent publish's live staging tree. Take
        // the NEWEST of the timestamps we have, so an unknown btime falls back
        // to mtime rather than to the epoch.
        const st = statSync(stale);
        const age = Date.now() - Math.max(st.birthtimeMs || 0, st.mtimeMs, st.ctimeMs);
        if (age < STALE_STAGING_MS) continue;
      } catch {
        continue;
      }
      rmSync(stale, { recursive: true, force: true });
    }
    mkdirSync(staging);
    try {
      if (st.isDirectory()) {
        copyDereferenced(srcPath, staging, realPub, 0, sourcePolicy);
        // Same reasoning as the single-file branch below: a directory with no
        // index.html is a 404 at the url we are about to print. The server must
        // not list directories (one opaque origin, no discovery), so the
        // publisher writes the listing instead — this is where the kippah-*
        // and data-biz-* slugs lost their links.
        if (!existsSync(join(staging, 'index.html'))) {
          const top = readdirSync(staging, { withFileTypes: true })
            .filter((e) => e.isFile())
            .map((e) => e.name)
            .sort();
          if (top.length)
            writeFileSync(join(staging, 'index.html'), indexForFiles(top, slugBaseName(slug)));
        }
      } else {
        // A lone HTML file becomes the slug's index so the URL is just /<slug>/.
        const html = /\.html?$/i.test(srcPath);
        const fname = html ? 'index.html' : basename(srcPath);
        // The path that was authorized, re-resolved: a swap since is refused.
        const nowReal = realOf(srcPath);
        if (nowReal !== realSrc) throw new PublishRefused('the source changed while publishing');
        if (sourcePolicy) {
          const moved = copyPinned(nowReal, join(staging, fname), st);
          if (moved) throw new PublishRefused(moved);
        } else copyFileSync(nowReal, join(staging, fname));
        // ── AND ANYTHING ELSE GETS AN INDEX WRITTEN FOR IT ────────────────
        //
        // Without this, publishing one `.md` (or `.mp3`, or `.stl`) produced a
        // directory with no index.html — and the URL handed back is the
        // DIRECTORY, which this server 404s by design. The file was served
        // perfectly one path segment away, so the artifact looked lost when it
        // was fine. Measured on the live tree before the fix: 21 of 208 slugs,
        // 15 markdown and 6 STL, every one of them a link that had been handed
        // over and did not open. Reported twice ("…/feed-opener-sample/ not
        // found") and worked around by republishing by hand, never diagnosed.
        if (!html) writeFileSync(join(staging, 'index.html'), indexForFiles([fname]));
      }
      // Team mode: what gets promoted is exactly what was inspected — the
      // private staged copy, scanned whole, failing closed (review R3, F2).
      if (sourcePolicy) {
        const bad = inspectTree(staging);
        if (bad) throw new PublishRefused(bad);
      }
    } catch (err) {
      rmSync(staging, { recursive: true, force: true });
      if (err instanceof PublishRefused)
        return c.json({ error: { code: 'forbidden', message: err.message } }, 403);
      return c.json(
        {
          error: {
            code: 'internal',
            message: `publish failed, previous version left intact: ${(err as Error).message}`,
          },
        },
        500,
      );
    }

    const { files, bytes } = dirStats(staging);
    // Promote. The old tree moves aside by RENAME (instant, and reversible
    // right up to the swap) — but it is now rotated into `<slug>@2` and KEPT
    // rather than deleted, so the previous version stays addressable.
    let retired: string | null = null;
    try {
      retired = rotateVersions(publicDir, slug);
      renameSync(staging, dest);
    } catch (err) {
      // Put the old tree back if we managed to move it aside but not to swap
      // the new one in — better a stale publish than a missing one. (The older
      // versions may have shifted up a slot; that is history renumbering, not
      // data loss, and the LIVE artifact is what has to be right.)
      if (retired && !existsSync(dest)) {
        try {
          renameSync(retired, dest);
        } catch {
          // nothing more we can do; the retired copy stays on disk for a human
        }
      }
      rmSync(staging, { recursive: true, force: true });
      return c.json(
        {
          error: {
            code: 'internal',
            message: `publish failed, previous version left intact: ${(err as Error).message}`,
          },
        },
        500,
      );
    }
    // THE LAZY HALF OF "WHEN DOES THE TUNNEL RUN". There is now something to
    // serve, so open the door — and on a cold instance, wait for it, because a
    // publish that answers 300ms sooner with a loopback link has answered the
    // wrong question. Every later publish finds the url already there and this
    // costs one database read.
    //
    // Best-effort in every direction: a tunnel that will not start must never
    // fail a publish. The bytes are already on disk and the fallback chain
    // still resolves; the worst case is the link this prints is the one it
    // would have printed before.
    if (deps.tunnel) {
      try {
        const ensured = await deps.tunnel.ensure();
        if (ensured.state !== 'disabled' && !tunnelBaseUrl(deps.db)) {
          await waitForTunnelUrl(deps.db, {
            ...(deps.tunnel.firstUrlWaitMs !== undefined
              ? { timeoutMs: deps.tunnel.firstUrlWaitMs }
              : {}),
            // Announced is not the same as reachable — see waitForTunnelUrl.
            ready: async (url) => (await probeUrlHealth(`${url}/`, { timeoutMs: 2500 })).alive,
          });
        }
      } catch (err) {
        console.error('[tunnel] ensure failed during publish (link may be local-only)', err);
      }
    }
    // ── THE LINK'S SHELF LIFE ─────────────────────────────────────────────
    //
    // Set on every publish, including a republish — the horizon runs from the
    // last time somebody actually wanted this artifact, not from whenever the
    // first version happened to go up. `days: 0` means "no expiry", for the
    // rare link that is meant to outlive the week.
    const rawDays = body?.days;
    const days =
      typeof rawDays === 'number' && Number.isFinite(rawDays) && rawDays >= 0
        ? Math.min(rawDays, 3650)
        : DEFAULT_LIFESPAN_DAYS;
    let expires: number | null = null;
    if (days === 0) clearLifespan(deps.dataDir, slug);
    else expires = setLifespan(deps.dataDir, slug, days);

    const audience = audienceOf(body?.audience);
    const resolved = await resolveForPublish(hint, audience);
    const url = `${resolved.baseUrl}/${slug}/`;
    // ── AND A CARD IN THE CHAT THAT MADE IT ──────────────────────────────
    // The link is the thing anybody wants later, and until now the only
    // record of which conversation produced it was the conversation itself.
    recordPublishAction(deps.db, {
      pane: typeof body?.pane === 'string' ? body.pane : null,
      name: slugBaseName(slug),
      slug,
      url,
      files,
    });
    return c.json(
      {
        slug,
        /** The readable half the caller asked for — the slug is name + id. */
        name: slugBaseName(slug),
        url,
        ...(expires !== null ? { expires, lifespan_days: days } : { expires: null }),
        files,
        bytes,
        versions: listVersionDirs(publicDir, slug).map((n) => ({
          n,
          url: `${resolved.baseUrl}/${versionDirName(slug, n)}/`,
        })),
        // The publish response is where the shelf life MUST be stated: it is the
        // one moment a human is handed the link and is about to paste it
        // somewhere permanent. Everything else is a place they go to look it up
        // again, which already implies they suspect something.
        base: baseInfo(resolved, { localAsNull: false, audience }),
        ...(resolved.warning ? { warning: resolved.warning } : {}),
      },
      201,
    );
  });

  app.get('/', async (c) => {
    const publicDir = publicDirOf(deps.dataDir);
    let entries: import('node:fs').Dirent[];
    try {
      entries = readdirSync(publicDir, { withFileTypes: true });
    } catch {
      // Nothing published yet. The BASE still ships — a fresh instance whose
      // tunnel is misconfigured should say so before the first publish, not
      // after.
      entries = [];
    }
    // The SAME resolver the publish path uses, so a slug's url here and the url
    // `muxpad publish` printed can never disagree. Two differences, both about
    // this being a polled READ:
    //   · no discovery — shelling out to `tailscale` per poll would be absurd,
    //     and under launchd it fails anyway;
    //   · reachability IS checked, because that result is cached for 30s and a
    //     dead tunnel is precisely what the user needs to see here.
    // `?audience=public` so `muxpad publish --list --public` can show the
    // sendable form of every url. The DEFAULT listing is the durable one,
    // because after a hostname rotation this table is the recovery surface —
    // and a recovery surface full of links that expire is not one.
    const audience = audienceOf(c.req.query('audience'));
    const resolved = await base.resolve({ probe: true, audience });
    // A loopback fallback is not a shareable link, so it is reported as no link
    // at all rather than something that looks copyable and isn't.
    const baseUrl = resolved.source === 'local' ? null : resolved.baseUrl;
    // WHICH CHAT PUBLISHED EACH SLUG — one query for the page, not one per
    // row: this route is polled, and a per-row lookup would be its hottest
    // statement. The record already exists (see publishOriginTabs); nothing is
    // written here.
    const origins = publishOriginTabs(deps.db);
    const publishes = entries
      // `.staging-*` / `.retired-*` are a republish's in-flight scratch dirs
      // (see POST); SLUG_RE can't produce a leading dot, so filtering by it
      // keeps them — and any other stray dotfile — out of the listing.
      // `<slug>@<n>` version dirs are excluded by the same test (SLUG_RE has no
      // '@'); they are reported as the owning artifact's `versions` instead of
      // masquerading as artifacts of their own.
      .filter((e) => e.isDirectory() && SLUG_RE.test(e.name))
      .map((e) => {
        const dir = join(publicDir, e.name);
        const { files, bytes } = dirStats(dir);
        const expires = expiryOf(deps.dataDir, e.name);
        return {
          slug: e.name,
          /** The readable half, so a listing is scannable by name. */
          name: slugBaseName(e.name),
          files,
          bytes,
          created: Math.round(statSync(dir).birthtimeMs),
          // null = never expires (everything published before links had a
          // shelf life). An expiry in the PAST is reported as-is rather than
          // hidden: the bytes are still here and `--extend` brings it back.
          expires,
          expired: expires !== null && expires <= Date.now(),
          origin_tab: origins.get(e.name) ?? null,
          url: baseUrl ? `${baseUrl}/${e.name}/` : null,
          versions: listVersionDirs(publicDir, e.name).map((n) => {
            const vdir = join(publicDir, versionDirName(e.name, n));
            const stats = dirStats(vdir);
            return {
              n,
              files: stats.files,
              bytes: stats.bytes,
              created: Math.round(statSync(vdir).birthtimeMs),
              url: baseUrl ? `${baseUrl}/${versionDirName(e.name, n)}/` : null,
            };
          }),
        };
      })
      .sort((a, b) => b.created - a.created);
    // The base itself rides along so the Hosted view can name it and flag a
    // tunnel that has stopped answering — the failure that makes every link on
    // the page silently useless.
    return c.json({
      publishes,
      base: baseInfo(resolved, { audience }),
    });
  });

  /**
   * The base url every published link is built from.
   *
   * GET  shows the whole ordered candidate list and which one won, so
   *      "why is my link wrong" is answerable without reading code.
   * PUT  pins one. This is the verb for an EPHEMERAL tunnel — a Cloudflare
   *      quick tunnel mints a new name every restart, and re-pointing every
   *      surface must be one command, not a deploy. A permanent domain belongs
   *      in MUXPAD_PUBLIC_BASE_URL instead, which outranks this.
   * DELETE clears the pin and falls back down the chain.
   */
  app.get('/base', async (c) => {
    // `?probe=0` skips the reachability walk. For `muxpad publish`, which reads
    // only `discovery_needed` — a pure DB question — inside a 2s curl budget it
    // cannot afford to spend on probing candidates at 2.5s each. A dead tunnel
    // blowing that budget would make the CLI fall back to execing tailscale,
    // which is the macOS prompt this whole change removes. Default stays ON:
    // `muxpad publish --base` and the Hosted view both want the check.
    const probe = c.req.query('probe') !== '0';
    const audience = audienceOf(c.req.query('audience'));
    const resolved = await base.resolve({ probe, audience });
    return c.json({
      ...baseInfo(resolved, { audience }),
      audience,
      // Ordered for the SAME audience, so the table and the answer above it
      // cannot disagree about which base won.
      candidates: base.candidates({ audience }),
      // For `muxpad publish`, which must decide whether to exec `tailscale` in
      // its own shell BEFORE it posts. False means "I already know a base" —
      // and a hint that only re-confirms a known base is not worth the macOS
      // "access data from other apps" prompt that reading the Tailscale app
      // bundle costs. A pure read: polling this cannot consume the attempt.
      discovery_needed: base.discoveryNeeded(),
    });
  });

  app.put('/base', async (c) => {
    const body = (await c.req.json().catch(() => null)) as { url?: unknown } | null;
    const url = normalizeBaseUrl(body?.url);
    if (!url)
      return c.json(
        {
          error: {
            code: 'bad_request',
            message: 'url must be a well-formed https origin (no path, query or hash)',
          },
        },
        400,
      );
    base.setPinned(url);
    const resolved = await base.resolve({ probe: true });
    return c.json(baseInfo(resolved, { localAsNull: false }));
  });

  app.delete('/base', async (c) => {
    base.setPinned(null);
    const resolved = await base.resolve({ probe: true });
    return c.json({
      url: resolved.source === 'local' ? null : resolved.baseUrl,
      source: resolved.source,
    });
  });

  /**
   * The tunnel muxpad owns (tunnel/TunnelApp.ts). These three are the ONLY new
   * surface the feature adds, and all of the policy behind them lives on the
   * server: the in-pane process reports a fact (a hostname appeared, a process
   * exited) and is told nothing about precedence.
   *
   *   POST   /tunnel { url, pane_id? }        a tunnel is up at this hostname
   *   DELETE /tunnel { error?, attempts? }    it is not any more
   *   GET    /tunnel                          what muxpad thinks, for humans
   *
   * No new authorization question: the main port is unauthenticated by design
   * and `PUT /base` already lets any caller on it pin any origin. What is
   * checked is SHAPE — https, an origin with no path — because this value
   * becomes the prefix of every published link.
   */
  app.post('/tunnel', async (c) => {
    const body = (await c.req.json().catch(() => null)) as {
      url?: unknown;
      pane_id?: unknown;
    } | null;
    const url = typeof body?.url === 'string' ? body.url : '';
    const paneId = typeof body?.pane_id === 'string' ? body.pane_id : null;
    const stored = noteTunnelUp(deps.db, { url, paneId });
    if (!stored)
      return c.json(
        { error: { code: 'bad_request', message: 'url must be a well-formed https origin' } },
        400,
      );
    // Tell the reporter whether its url is actually being used. A tunnel
    // running next to a configured MUXPAD_PUBLIC_BASE_URL is a door held open
    // for nothing, and its own log should say so.
    const resolved = await base.resolve();
    return c.json({
      url: stored,
      active: resolved.source === 'tunnel',
      base: resolved.baseUrl,
      source: resolved.source,
    });
  });

  app.delete('/tunnel', async (c) => {
    const body = (await c.req.json().catch(() => null)) as {
      error?: unknown;
      attempts?: unknown;
    } | null;
    noteTunnelDown(deps.db, {
      ...(typeof body?.error === 'string' ? { error: body.error } : {}),
      ...(typeof body?.attempts === 'number' ? { attempts: body.attempts } : {}),
    });
    return c.body(null, 204);
  });

  app.get('/tunnel', (c) => {
    const record = readTunnelRecord(deps.db);
    return c.json({
      // The live answer, with the ownership rules applied…
      url: tunnelBaseUrl(deps.db),
      // …and the raw row, so a url that is being IGNORED (its pane is gone, the
      // app is stopped) is visible as such instead of just missing.
      record,
      status: readTunnelStatus(deps.db),
      warning: tunnelWarning(deps.db),
    });
  });

  app.delete('/:slug', (c) => {
    const asked = c.req.param('slug');
    if (!SLUG_RE.test(asked))
      return c.json({ error: { code: 'bad_request', message: 'bad slug' } }, 400);
    const publicDir = publicDirOf(deps.dataDir);
    // Either half of the name, like `--name` and `--extend`: the full
    // `report-7k3mqp2x` the CLI printed, or the `report` the user remembers.
    const slug = existsSync(join(publicDir, asked))
      ? asked
      : (findExistingSlug(publicDir, asked) ?? asked);
    const dir = join(publicDir, slug);
    let isDir = false;
    try {
      isDir = statSync(dir).isDirectory();
    } catch {
      /* fall through to 404 */
    }
    if (!isDir)
      return c.json({ error: { code: 'not_found', message: `no such publish: ${asked}` } }, 404);
    // NOTE: deleting the last publish does NOT tear down the funnel — see
    // the plan doc. `tailscale funnel --https=8443 off` turns it off by hand.
    rmSync(dir, { recursive: true, force: true });
    // Versions go with it. Leaving them would make `/slug@2/` outlive a delete
    // the user believed removed the artifact from the internet — the one kind
    // of surprise a public surface must never spring.
    //
    // A PREFIX SCAN, not listVersionDirs(): that helper only walks the current
    // retention window, so a dir left by a larger historical
    // PUBLISH_VERSIONS_KEEP would survive the delete and keep serving on the
    // open internet. Deletion must be exhaustive even where rotation is not.
    for (const e of readdirSync(publicDir, { withFileTypes: true })) {
      if (!e.isDirectory() || !e.name.startsWith(`${slug}@`)) continue;
      // Only `<slug>@<digits>` — never a different slug that merely shares a
      // prefix (SLUG_RE has no '@', so this cannot match a real slug either).
      if (!/^\d+$/.test(e.name.slice(slug.length + 1))) continue;
      rmSync(join(publicDir, e.name), { recursive: true, force: true });
    }
    // The horizon goes with the bytes, or the store accretes a record per
    // artifact ever published and a later slug reusing the name inherits a
    // stranger's expiry.
    clearLifespan(deps.dataDir, slug);
    return c.body(null, 204);
  });

  /**
   * THE LINK'S SHELF LIFE, AFTER THE FACT.
   *
   * `publish` puts a 7-day horizon on every link. This is how it moves:
   *
   *   days > 0   extend — from NOW, not from the old expiry, so a link that
   *              lapsed a fortnight ago comes back for the full term. That is
   *              the whole reason this verb exists: "get me that page back".
   *   days = 0   never expires.
   *   expire     dead now, bytes kept.
   *
   * The bytes are NEVER touched here. Deleting is `DELETE /:slug`, deliberately
   * a different verb with a different name — expiry is about who can read the
   * link, deletion is about whether the artifact exists at all.
   */
  app.post('/:slug/lifespan', async (c) => {
    const slug = c.req.param('slug');
    if (!SLUG_RE.test(slug))
      return c.json({ error: { code: 'bad_request', message: 'bad slug' } }, 400);
    const publicDir = publicDirOf(deps.dataDir);
    // Accept either half of the name, exactly like `publish --name` — the user
    // extending a link is working from memory, not from a copied slug.
    const resolved = existsSync(join(publicDir, slug)) ? slug : findExistingSlug(publicDir, slug);
    if (!resolved)
      return c.json({ error: { code: 'not_found', message: `no such publish: ${slug}` } }, 404);
    const body = (await c.req.json().catch(() => null)) as {
      days?: unknown;
      expire?: unknown;
    } | null;
    if (body?.expire === true) {
      expireNow(deps.dataDir, resolved);
      return c.json({ slug: resolved, expires: Date.now(), expired: true });
    }
    const raw = body?.days;
    const days =
      typeof raw === 'number' && Number.isFinite(raw) && raw >= 0
        ? Math.min(raw, 3650)
        : DEFAULT_LIFESPAN_DAYS;
    if (days === 0) {
      clearLifespan(deps.dataDir, resolved);
      return c.json({ slug: resolved, expires: null, expired: false });
    }
    const expires = extendLifespan(deps.dataDir, resolved, days);
    return c.json({ slug: resolved, expires, expired: false, lifespan_days: days });
  });

  return app;
}
