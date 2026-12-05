import {
  type Stats,
  closeSync,
  constants as fsc,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  realpathSync,
  writeSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, join, resolve, sep } from 'node:path';
import type Database from 'better-sqlite3';
import { type Principal, principalUser, teamAuthConfig } from './identity.js';
import { serviceSecret } from './service-secrets.js';

/**
 * WHAT THE SERVER MAY READ ON SOMEONE'S BEHALF, IN TEAM MODE — publish and
 * attachments by path (reviews R2 and R3).
 *
 * Upstream's rule was "any path the server can read" — fine for one person on
 * their own Mac, and a one-call exfiltration on a shared server.
 *
 * R3 narrowed the ROOTS. R2 let a caller publish from the working directory
 * of any chat they owned — and a member chooses a chat's working directory,
 * so "open a shell chat in a teammate's worktree, publish from it" read that
 * teammate's files (live #3, fix-bypass F1). A source must now resolve
 * (`realpath.native`, so case-insensitive spellings collapse; every symlink
 * and `..` followed, for the top path AND every entry copied out of a
 * directory) inside a folder the SERVER assigned or an admin listed:
 *
 *   - the owner's artifacts dir, `$MUXPAD_ARTIFACTS_DIR` in every pane:
 *     <tmp>/muxpad-artifacts/<owner id>, a real directory this process owns;
 *   - admin-configured `MUXPAD_PUBLISH_ROOTS` (colon-separated).
 *
 * And NEVER, whatever the roots say: the data dir, every dot-directory in the
 * home dir, the service env file, the GitHub key file. Only regular files with
 * ONE name (a hard link is a second name for a file that may live anywhere —
 * F3). Not files whose names say "credential" (.env, *.pem, id_rsa …).
 *
 * The bytes promoted are the bytes inspected (F2, F3): the copy opens each
 * source with O_NOFOLLOW, checks the open file is the one authorized (same
 * device and inode, one link), copies through that handle into private
 * staging, and the STAGED copy is scanned before promotion. The scan fails
 * closed: a file it cannot read, one above the limit, and a compressed
 * archive (whose contents it cannot see) are refused. It reads bytes as
 * latin1 AND as UTF-16LE.
 *
 * The scan is a seatbelt, not the wall: an agent can encode whatever its
 * account can read. The wall is the roots, and — for what agents can read at
 * all — the server/agent account split (docs/team/UID-SPLIT-PLAN.md).
 *
 * The install itself (a same-account shell holding the install key) is not a
 * browser and keeps upstream's reach, minus the never-list.
 */
export function artifactsDirFor(ownerId: string): string {
  return join(tmpdir(), 'muxpad-artifacts', ownerId);
}

const real = (p: string): string | null => {
  try {
    return realpathSync.native(p);
  } catch {
    return null;
  }
};
const within = (child: string, parent: string): boolean =>
  child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep);

function neverRoots(dataDir: string): string[] {
  const home = homedir();
  const dot: string[] = [];
  try {
    for (const e of readdirSync(home)) if (e.startsWith('.')) dot.push(join(home, e));
  } catch {
    /* no home: nothing to list */
  }
  const out = [
    dataDir,
    ...dot,
    join(home, '.config'),
    join(home, '.claude'),
    join(home, '.codex'),
    join(home, '.ssh'),
    join(home, '.gnupg'),
    join(home, '.aws'),
    join(home, '.muxpad'),
    process.env.MUXPAD_SERVICE_ENV ?? '',
    serviceSecret('MUXPAD_GITHUB_APP_PRIVATE_KEY_FILE') ?? '',
  ].filter(Boolean);
  return out.map((p) => real(p) ?? resolve(p));
}

/** File names that are credentials by convention, whatever they hold. */
const SECRET_NAMES = [
  /^\.env(\..*)?$/i,
  /\.(pem|key|p12|pfx|jks|keystore|kdbx|asc|gpg)$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)/i,
  /^credentials.*\.json$/i,
  /^service[-_]?account.*\.json$/i,
  /^\.(npmrc|netrc|pgpass|pypirc|git-credentials|htpasswd)$/i,
];

const SECRET_SHAPES = [
  /xox[abprs]-[A-Za-z0-9-]{8,}/,
  /gh[spuor]_[A-Za-z0-9]{20,}/,
  /github_pat_[A-Za-z0-9_]{20,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(AKIA|ASIA)[A-Z0-9]{16}\b/,
  /aws_secret_access_key/i,
  /sk-ant-[A-Za-z0-9_-]{16,}/,
  /\bsk-(proj-)?[A-Za-z0-9_-]{32,}/,
  /AIza[0-9A-Za-z_-]{35}/,
  /\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s:/@'"]{1,64}:[^\s@/'"]{3,}@[^\s'"]+/i,
  /"auth"\s*:\s*"[A-Za-z0-9+/=]{12,}"/,
];

/** Above this a file cannot be fully inspected, so it is refused (F2). */
export const SCAN_LIMIT = 8 * 1024 * 1024;

/** Containers whose contents the scan cannot see: refused by magic bytes. */
function isArchive(head: Buffer): boolean {
  const starts = (...b: number[]) => b.every((x, i) => head[i] === x);
  return (
    starts(0x50, 0x4b, 0x03, 0x04) || // zip, jar, docx/xlsx/pptx, apk
    starts(0x50, 0x4b, 0x05, 0x06) || // empty zip
    starts(0x1f, 0x8b) || // gzip, .tgz
    starts(0x42, 0x5a, 0x68) || // bzip2
    starts(0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00) || // xz
    starts(0x28, 0xb5, 0x2f, 0xfd) || // zstd
    starts(0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c) || // 7z
    starts(0x52, 0x61, 0x72, 0x21) || // rar
    head.subarray(257, 262).toString('latin1') === 'ustar' // tar
  );
}

function scanText(text: string): boolean {
  for (const v of [
    serviceSecret('MUXPAD_SLACK_BOT_TOKEN'),
    serviceSecret('MUXPAD_AUTH_PROXY_SECRET'),
    serviceSecret('MUXPAD_GITHUB_APP_PRIVATE_KEY'),
  ])
    if (v && v.length >= 12 && text.includes(v)) return true;
  return SECRET_SHAPES.some((re) => re.test(text));
}

/**
 * Inspect one STAGED file (a private copy nobody else writes). Null = clean;
 * otherwise why it is refused. Anything not fully inspected is refused.
 */
export function inspectFile(path: string, opts: { media?: boolean } = {}): string | null {
  let fd: number;
  try {
    fd = openSync(path, fsc.O_RDONLY | fsc.O_NOFOLLOW);
  } catch {
    return 'the file could not be inspected';
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return 'only regular files can be shared';
    if (st.size > SCAN_LIMIT) {
      // A photo or a video is too big to scan and is not a credential
      // format; only an attachment's media types get this pass.
      return opts.media ? null : 'the file is too large to inspect for credentials';
    }
    const buf = Buffer.alloc(st.size);
    let off = 0;
    while (off < st.size) {
      const n = readSync(fd, buf, off, st.size - off, off);
      if (n <= 0) break;
      off += n;
    }
    if (off !== st.size) return 'the file could not be inspected';
    if (isArchive(buf))
      return 'compressed archives cannot be inspected; publish the unpacked files';
    const latin = buf.toString('latin1');
    // UTF-16 (both byte orders): drop the NULs, read the rest as text.
    const wide = buf.toString('utf16le');
    const swapped = Buffer.from(buf).subarray(0, st.size & ~1);
    swapped.swap16();
    if (scanText(latin) || scanText(wide) || scanText(swapped.toString('utf16le')))
      return 'that file contains a credential';
    return null;
  } catch {
    return 'the file could not be inspected';
  } finally {
    closeSync(fd);
  }
}

/** Inspect every file in a staged tree. */
export function inspectTree(dir: string): string | null {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    const why = e.isDirectory() ? inspectTree(p) : inspectFile(p);
    if (why) return why;
  }
  return null;
}

/**
 * Copy `src` (an authorized path) to `dest` through ONE handle: opened
 * without following a final symlink, checked to be the same file that was
 * authorized and to have a single name, then read from that handle. A swap
 * between the check and the copy is refused, not copied.
 */
export function copyPinned(src: string, dest: string, checked: Stats): string | null {
  let fd: number;
  try {
    fd = openSync(src, fsc.O_RDONLY | fsc.O_NOFOLLOW);
  } catch {
    return 'the source changed while it was being shared';
  }
  let out = -1;
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.dev !== checked.dev || st.ino !== checked.ino)
      return 'the source changed while it was being shared';
    if (st.nlink > 1) return 'a file with more than one name (a hard link) cannot be shared';
    out = openSync(dest, fsc.O_WRONLY | fsc.O_CREAT | fsc.O_EXCL, 0o600);
    const buf = Buffer.alloc(1024 * 1024);
    let pos = 0;
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, pos);
      if (n <= 0) break;
      let w = 0;
      while (w < n) w += writeSync(out, buf, w, n - w);
      pos += n;
    }
    return null;
  } finally {
    closeSync(fd);
    if (out >= 0) closeSync(out);
  }
}

/** A root counts only as a real directory this process owns — not a link. */
function ownedDir(p: string): string | null {
  try {
    const st = lstatSync(p);
    if (!st.isDirectory() || st.isSymbolicLink()) return null;
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return null;
  } catch {
    return null;
  }
  return real(p);
}

function ownerOf(db: Database.Database, p: Principal): string | null {
  return p.kind === 'pane'
    ? ((
        db
          .prepare('SELECT t.owner_id FROM panes p JOIN tabs t ON t.id = p.tab_id WHERE p.id = ?')
          .get(p.paneId) as { owner_id: string | null } | undefined
      )?.owner_id ?? null)
    : (principalUser(p)?.id ?? null);
}

function publishRoots(db: Database.Database, p: Principal): string[] {
  const ownerId = ownerOf(db, p);
  const roots: string[] = [];
  if (ownerId) {
    const art = artifactsDirFor(ownerId);
    try {
      mkdirSync(join(tmpdir(), 'muxpad-artifacts'), { recursive: true, mode: 0o700 });
      mkdirSync(art, { recursive: true, mode: 0o700 });
    } catch {
      /* best-effort; ownedDir decides */
    }
    const r = ownedDir(art);
    if (r) roots.push(r);
  }
  // Admin-configured: deliberately NOT ownership-checked (a shared mount).
  for (const extra of (process.env.MUXPAD_PUBLISH_ROOTS ?? '').split(':').filter(Boolean)) {
    const r = real(extra);
    if (r) roots.push(r);
  }
  return roots;
}

/**
 * One answer for "outside your roots" and "does not exist", so the route is
 * not a probe for which paths exist (live #7).
 */
export const OUTSIDE_ROOTS =
  'in team mode you can share only files in $MUXPAD_ARTIFACTS_DIR (or an admin-configured publish root); copy it there first';

export interface PublishSourcePolicy {
  /**
   * Resolve and authorize the TOP path before anything else looks at it.
   * Returns the real path and its stat, or the refusal — the same refusal for
   * a path that does not exist as for one outside the roots.
   */
  admit(path: string): { real: string; st: Stats } | { refused: string };
  /** Null = may copy this entry; else why not. Called per copied entry. */
  refuse(realPath: string, st: Stats): string | null;
}

/**
 * The policy for this caller, or null when there is none to apply (solo
 * mode). `refuse` is consulted for the top path and again for every entry the
 * copy reaches, so a symlink inside a directory cannot reach out. Content is
 * inspected separately, on the staged copy (`inspectFile`/`inspectTree`).
 */
export function publishSourcePolicy(
  db: Database.Database,
  p: Principal | null,
  dataDir: string,
): PublishSourcePolicy | null {
  if (teamAuthConfig().mode === 'off') return null;
  const never = neverRoots(dataDir);
  // The install (a same-account shell) keeps upstream's reach, minus the
  // never-list. An admin is still a BROWSER and gets the roots rule.
  const roots = p?.kind === 'system' ? null : p ? publishRoots(db, p) : [];
  const inRoots = (r: string) => !roots || roots.some((root) => within(r, root));
  const refuse = (realPath: string, st: Stats): string | null => {
    // Roots first: outside them, nothing else is said about the path.
    if (!inRoots(realPath)) return OUTSIDE_ROOTS;
    const isDir = st.isDirectory();
    if (never.some((n) => within(realPath, n) || (isDir && within(n, realPath))))
      return 'that path holds server data or credentials and is never shared';
    if (!isDir && !st.isFile()) return 'only regular files and directories can be shared';
    if (st.isFile() && st.nlink > 1)
      return 'a file with more than one name (a hard link) cannot be shared';
    if (st.isFile() && SECRET_NAMES.some((re) => re.test(basename(realPath))))
      return 'that file is a credential by its name';
    return null;
  };
  return {
    admit(path) {
      const r = real(resolve(path));
      if (!r || !inRoots(r)) return { refused: OUTSIDE_ROOTS };
      let st: Stats;
      try {
        st = lstatSync(r);
      } catch {
        return { refused: OUTSIDE_ROOTS };
      }
      // The name asked for counts too: `notes.txt -> .env` is still a .env.
      if (st.isFile() && SECRET_NAMES.some((re) => re.test(basename(path))))
        return { refused: 'that file is a credential by its name' };
      const why = refuse(r, st);
      return why ? { refused: why } : { real: r, st };
    },
    refuse,
  };
}
