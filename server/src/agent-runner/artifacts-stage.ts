import { randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { basename, join, sep } from 'node:path';

/**
 * team-muxpad (review R3, live #2): in team mode the server reads a file by
 * path only from the owner's `$MUXPAD_ARTIFACTS_DIR`. The AGENT copies the file
 * there first — with the agent's own rights, which is what it could already
 * read — so `show_files` keeps working on any path the agent can see without
 * the server reading anywhere on the agent's say-so.
 *
 * Returns the path to hand the server and a cleanup for after it has copied.
 * Outside team mode (no `$MUXPAD_ARTIFACTS_DIR`) the path goes as is.
 */
export function stageForSharing(
  path: string,
  artifactsDir: string | undefined = process.env.MUXPAD_ARTIFACTS_DIR,
): { path: string; done: () => void } {
  const none = { path, done: () => {} };
  if (!artifactsDir) return none;
  try {
    const root = realpathSync(artifactsDir);
    const r = realpathSync(path);
    if (r === root || r.startsWith(root + sep)) return none;
    const dir = join(artifactsDir, `.share-${randomUUID()}`);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const dest = join(dir, basename(path));
    copyFileSync(path, dest);
    return { path: dest, done: () => rmSync(dir, { recursive: true, force: true }) };
  } catch {
    return none; // the server gives the real refusal
  }
}
