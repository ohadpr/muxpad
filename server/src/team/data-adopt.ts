import {
  existsSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { AGENT_NOTES_FILE, agentNotesPath } from '../agent-files.js';
import { HELP_DIR, instructionTopics } from '../agent-instructions.js';
import { SOLO_SINCE_MARKER, TEAM_ADOPTED_MARKER } from '../install-mode.js';

/**
 * A DATA DIRECTORY THAT CAME FROM A PERSONAL INSTALL (review R1, L5).
 *
 * Fresh team data is the documented default (SETUP.md). When an existing one
 * is reused anyway, two things from its past life must not reach team agents:
 *
 *   notes   agent-notes.md is injected into every agent. The first boot of
 *           the fork moves a pre-team copy aside (agent-notes.imported-*.md,
 *           outside the prompt path) for someone to review, so the team seed
 *           takes its place. Once — a marker records it — because after that
 *           the notes are the TEAM's and muxpad never touches them again.
 *   help    pages for topics this build does not ship (msgvault, the
 *           as-yourself Slack broker) are removed, every boot: the generated
 *           pages are rewritten from source, so anything else is stale.
 */
// The names live in install-mode.ts, which every reader of the mode shares.
export { TEAM_ADOPTED_MARKER } from '../install-mode.js';
/** The team notes seed carries this; a file without it predates the fork. */
const TEAM_NOTES_MARK = 'TEAM NOTES';

/** Review R2 (D7): written by a SOLO boot of an adopted directory. */
export { SOLO_SINCE_MARKER } from '../install-mode.js';

/**
 * Review R2 (D7): adoption happens on a TEAM-mode boot only, and its record
 * says so (`team <iso>`). A solo boot of the fork leaves the notes where they
 * are (they are still that person's), and if the directory had been adopted
 * it leaves a `.solo-since-team` mark: whatever the notes gained while solo
 * goes for review again on the next team boot. A marker written by an older
 * build — which adopted on ANY boot, solo included — proves nothing, so the
 * notes are treated as pre-team.
 */
export function adoptTeamDataDir(
  dataDir: string,
  opts: { team: boolean; now?: number },
): { quarantined?: string } {
  pruneRetiredHelp(dataDir, !opts.team);
  const now = opts.now ?? Date.now();
  const marker = join(dataDir, TEAM_ADOPTED_MARKER);
  const soloMark = join(dataDir, SOLO_SINCE_MARKER);
  let recorded = '';
  try {
    recorded = readFileSync(marker, 'utf8');
  } catch {
    /* never adopted */
  }
  const adopted = recorded.startsWith('team ');
  const legacyMark = !!recorded && !adopted;
  const soloSince = existsSync(soloMark);
  if (!opts.team) {
    try {
      if (adopted && !soloSince) writeFileSync(soloMark, `${new Date(now).toISOString()}\n`);
    } catch {
      /* best-effort: worst case the next team boot keeps the notes */
    }
    return {};
  }
  if (adopted && !soloSince) return {};
  let quarantined: string | undefined;
  const notes = agentNotesPath(dataDir);
  try {
    if (
      existsSync(notes) &&
      (soloSince || legacyMark || !readFileSync(notes, 'utf8').includes(TEAM_NOTES_MARK))
    ) {
      quarantined = join(dataDir, AGENT_NOTES_FILE.replace(/\.md$/, `.imported-${now}.md`));
      renameSync(notes, quarantined);
    }
    writeFileSync(marker, `team ${new Date(now).toISOString()}\n`);
    if (soloSince) unlinkSync(soloMark);
  } catch {
    // Unreadable or unwritable: retried next boot, before anything is marked.
  }
  return quarantined ? { quarantined } : {};
}

/**
 * ── "RETIRED" IS A PROPERTY OF THE INSTALL, NOT OF THE BUILD ────────────
 *
 * In the fork this took no argument: the build simply did not have `msgvault`
 * or the as-yourself Slack, so a page for either was stale by definition. One
 * codebase ships both, and the same page is now CORRECT on a personal install
 * and a lie on a team server. Reading the mode from the environment would be
 * wrong too — the caller already knows which install it is booting, and on a
 * remote node that answer comes from the node's own env, not the server's.
 */
export function pruneRetiredHelp(dataDir: string, personal: boolean): void {
  const dir = join(dataDir, HELP_DIR);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.endsWith('.md')) continue;
    if (name.slice(0, -3) in instructionTopics(personal)) continue;
    try {
      unlinkSync(join(dir, name));
    } catch {
      /* best-effort */
    }
  }
}
