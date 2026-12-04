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
import { HELP_DIR, INSTRUCTION_TOPICS } from '../agent-instructions.js';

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
export const TEAM_ADOPTED_MARKER = '.team-adopted';
/** The team notes seed carries this; a file without it predates the fork. */
const TEAM_NOTES_MARK = 'TEAM NOTES';

export function adoptTeamDataDir(dataDir: string, now = Date.now()): { quarantined?: string } {
  pruneRetiredHelp(dataDir);
  const marker = join(dataDir, TEAM_ADOPTED_MARKER);
  if (existsSync(marker)) return {};
  let quarantined: string | undefined;
  const notes = agentNotesPath(dataDir);
  try {
    if (existsSync(notes) && !readFileSync(notes, 'utf8').includes(TEAM_NOTES_MARK)) {
      quarantined = join(dataDir, AGENT_NOTES_FILE.replace(/\.md$/, `.imported-${now}.md`));
      renameSync(notes, quarantined);
    }
    writeFileSync(marker, `${new Date(now).toISOString()}\n`);
  } catch {
    // Unreadable or unwritable: retried next boot, before anything is marked.
  }
  return quarantined ? { quarantined } : {};
}

export function pruneRetiredHelp(dataDir: string): void {
  const dir = join(dataDir, HELP_DIR);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.endsWith('.md')) continue;
    if (name.slice(0, -3) in INSTRUCTION_TOPICS) continue;
    try {
      unlinkSync(join(dir, name));
    } catch {
      /* best-effort */
    }
  }
}
