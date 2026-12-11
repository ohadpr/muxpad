import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * IS THIS DATA DIRECTORY A TEAM SERVER'S? — answered from the data directory.
 *
 * The question has two askers: the server, which knows (it is booting with
 * MUXPAD_AUTH_MODE), and every OTHER process that acts on the same data —
 * above all `muxpad claude-account`, run by an admin over SSH. That second
 * asker used to read MUXPAD_AUTH_MODE from ITS OWN environment. On the team
 * VM that variable lives in the systemd unit and an SSH shell does not have
 * it, so the CLI concluded "personal install" and linked a new account into
 * the service user's own ~/.claude. One decision, written in two places, with
 * nothing checking they agreed.
 *
 * So the server WRITES the answer where the data is, and everything else
 * READS it from there:
 *
 *   .team-adopted       written by every team-mode boot (`team <iso>`)
 *   .solo-since-team    written by a solo boot of a directory that was team
 *
 * Why the data directory, and not the alternatives:
 *  - The caller's environment: is what failed.
 *  - The installed unit / plist: platform-specific (systemd vs launchd), and a
 *    second copy of the same fact in a second vocabulary.
 *  - Asking the running server: absent exactly when an admin is most likely
 *    to be fixing things by hand (server stopped), and the CLI would need
 *    credentials to ask.
 *  - The data directory: it is where the accounts file the CLI is about to
 *    write already lives. Whoever can find one finds the other, and the
 *    record is written by the only process that actually knows the mode.
 *
 * The markers already existed (team/data-adopt.ts, review R1 L5 / R2 D7) for
 * the same reason; this module owns their names so both readers agree.
 *
 * A directory no team server has booted on yet reads as personal. That is
 * the one window left (CLI run before the first team boot); `--pool` covers
 * it, and the first team boot's warning (claude-accounts) catches the rest.
 */
export const TEAM_ADOPTED_MARKER = '.team-adopted';
export const SOLO_SINCE_MARKER = '.solo-since-team';

export type DataDirMode = 'team' | 'personal';

export function dataDirMode(dataDir: string): DataDirMode {
  let recorded = '';
  try {
    recorded = readFileSync(join(dataDir, TEAM_ADOPTED_MARKER), 'utf8');
  } catch {
    return 'personal';
  }
  // A marker from an older build (not `team …`) proves nothing, the same rule
  // data-adopt.ts applies; a later solo boot means it is personal again.
  if (!recorded.startsWith('team ')) return 'personal';
  return existsSync(join(dataDir, SOLO_SINCE_MARKER)) ? 'personal' : 'team';
}
