import { mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import type Database from 'better-sqlite3';
import { type Principal, principalUser, teamAuthConfig } from './identity.js';
import { serviceSecret } from './service-secrets.js';

/**
 * WHAT MAY BE PUBLISHED, IN TEAM MODE (review R2, critical).
 *
 * Upstream's rule was "any path the server can read" — fine for one person on
 * their own Mac, and a one-call exfiltration on a shared server: a teammate's
 * browser could publish the service env file (Slack token, GitHub key, proxy
 * secret), the database, or anyone's transcripts to the PUBLIC domain.
 *
 * In team mode a source must resolve (realpath — every symlink and `..`
 * followed, for the top path AND for every entry copied out of a directory)
 * inside one of the caller's PUBLISH ROOTS:
 *
 *   - the working directory of a chat the caller OWNS (for an agent: any
 *     chat its owner owns), unless that directory is `/` or the home dir
 *     itself — too broad to mean "this project";
 *   - the owner's artifacts dir, `$MUXPAD_ARTIFACTS_DIR` in every pane:
 *     <tmp>/muxpad-artifacts/<owner id>;
 *   - admin-configured `MUXPAD_PUBLISH_ROOTS` (colon-separated).
 *
 * And NEVER, whatever the roots say: the data dir, ~/.config, ~/.claude,
 * ~/.codex, ~/.ssh, ~/.gnupg, ~/.aws, the service env file, the GitHub key
 * file — or a file whose bytes contain a live service secret or the shape of
 * one. The install itself (a same-account shell holding the install key) is
 * not a browser and keeps upstream's freedom, minus the never-list.
 */
export function artifactsDirFor(ownerId: string): string {
  return join(tmpdir(), 'muxpad-artifacts', ownerId);
}

const real = (p: string): string | null => {
  try {
    return realpathSync(p);
  } catch {
    return null;
  }
};
const within = (child: string, parent: string): boolean =>
  child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep);

function neverRoots(dataDir: string): string[] {
  const home = homedir();
  const out = [
    dataDir,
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

const SECRET_SHAPES = [
  /xox[abpr]-[A-Za-z0-9-]{8,}/,
  /gh[spuo]_[A-Za-z0-9]{20,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
];
const SCAN_LIMIT = 8 * 1024 * 1024;

function holdsSecret(file: string): boolean {
  let st: ReturnType<typeof statSync>;
  try {
    st = statSync(file);
  } catch {
    return false;
  }
  if (!st.isFile() || st.size > SCAN_LIMIT) return false;
  let text: string;
  try {
    text = readFileSync(file, 'latin1');
  } catch {
    return false;
  }
  for (const v of [
    serviceSecret('MUXPAD_SLACK_BOT_TOKEN'),
    serviceSecret('MUXPAD_AUTH_PROXY_SECRET'),
    serviceSecret('MUXPAD_GITHUB_APP_PRIVATE_KEY'),
  ])
    if (v && v.length >= 12 && text.includes(v)) return true;
  return SECRET_SHAPES.some((re) => re.test(text));
}

function publishRoots(db: Database.Database, p: Principal): string[] {
  const ownerId =
    p.kind === 'pane'
      ? ((
          db
            .prepare('SELECT t.owner_id FROM panes p JOIN tabs t ON t.id = p.tab_id WHERE p.id = ?')
            .get(p.paneId) as { owner_id: string | null } | undefined
        )?.owner_id ?? null)
      : (principalUser(p)?.id ?? null);
  const roots: string[] = [];
  const home = real(homedir()) ?? homedir();
  if (ownerId) {
    const cwds = db
      .prepare(
        'SELECT DISTINCT p.cwd FROM panes p JOIN tabs t ON t.id = p.tab_id WHERE t.owner_id = ? AND p.cwd IS NOT NULL',
      )
      .all(ownerId) as { cwd: string }[];
    for (const { cwd } of cwds) {
      const r = real(cwd);
      // `/`, the home dir or anything above it is not a project.
      if (r && r !== sep && !within(home, r)) roots.push(r);
    }
    const art = artifactsDirFor(ownerId);
    try {
      mkdirSync(art, { recursive: true, mode: 0o700 });
    } catch {
      /* best-effort */
    }
    const r = real(art);
    if (r) roots.push(r);
  }
  for (const extra of (process.env.MUXPAD_PUBLISH_ROOTS ?? '').split(':').filter(Boolean)) {
    const r = real(extra);
    if (r) roots.push(r);
  }
  return roots;
}

export interface PublishSourcePolicy {
  /** Null = may publish this entry; else why not. Called per copied entry. */
  refuse(realPath: string, isFile: boolean): string | null;
}

/**
 * The policy for this caller, or null when there is none to apply (solo
 * mode). `refuse` is consulted for the top path and again for every entry the
 * copy reaches, so a symlink inside a directory cannot reach out.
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
  return {
    refuse(realPath, isFile) {
      if (never.some((n) => within(realPath, n) || (!isFile && within(n, realPath))))
        return 'that path holds server data or credentials and is never published';
      if (roots && !roots.some((r) => within(realPath, r)))
        return 'in team mode you can publish only from your own chats’ working directories or $MUXPAD_ARTIFACTS_DIR';
      if (isFile && holdsSecret(realPath)) return 'that file contains a credential';
      return null;
    },
  };
}
