import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { agentNotesPath, ensureAgentNotes } from '../agent-files.js';
import {
  HELP_DIR,
  instructionTopics,
  readAgentInstructions,
  seedAgentInstructions,
} from '../agent-instructions.js';
import { adoptTeamDataDir } from './data-adopt.js';

/** Review R1, L5: a reused personal data dir does not brief team agents. */
function personalDir() {
  const dir = mkdtempSync(join(tmpdir(), 'muxpad-adopt-'));
  writeFileSync(agentNotesPath(dir), 'PERSONAL-MARKER: my brokerage is at …\n');
  mkdirSync(join(dir, HELP_DIR), { recursive: true });
  writeFileSync(join(dir, HELP_DIR, 'msgvault.md'), 'read my mail\n');
  return dir;
}

/** Boot order, as index.ts and node-agent do it. */
function boot(dir: string) {
  seedAgentInstructions(dir);
  const r = adoptTeamDataDir(dir, { team: true });
  ensureAgentNotes(dir);
  return r;
}

describe('adopting a reused data directory', () => {
  it('moves pre-team notes out of the prompt and drops retired help', () => {
    const dir = personalDir();
    const r = boot(dir);
    expect(r.quarantined).toBeTruthy();
    expect(readFileSync(r.quarantined as string, 'utf8')).toContain('PERSONAL-MARKER');
    const prompt = readAgentInstructions(dir) ?? '';
    expect(prompt).not.toContain('PERSONAL-MARKER');
    expect(prompt).toContain('TEAM NOTES');
    expect(existsSync(join(dir, HELP_DIR, 'msgvault.md'))).toBe(false);
    const kept = readdirSync(join(dir, HELP_DIR)).map((n) => n.replace(/\.md$/, ''));
    // NOT equality against the whole team set. `boot` seeds with the process
    // env (personal, here) and then adopts as a team, which is exactly the
    // mix a reused directory presents: the team-only pages (`github`,
    // `approvals`) were never written, so demanding them back would be
    // demanding that pruning CREATE files. What adoption owes is the other
    // direction — nothing survives that the team install does not ship.
    const team = Object.keys(instructionTopics(false));
    expect(kept.filter((n) => !team.includes(n))).toEqual([]);
    expect(kept).toContain('slack'); // the verb stays; its PAGE is rewritten
    expect(kept).not.toContain('msgvault');
  });

  it('once adopted, the team’s own notes are never touched again', () => {
    const dir = personalDir();
    boot(dir);
    writeFileSync(agentNotesPath(dir), 'the team rewrote this without the seed header\n');
    expect(boot(dir).quarantined).toBeUndefined();
    expect(readFileSync(agentNotesPath(dir), 'utf8')).toContain('the team rewrote this');
  });

  it('a fresh directory is adopted with nothing to move', () => {
    const dir = mkdtempSync(join(tmpdir(), 'muxpad-adopt-'));
    expect(boot(dir).quarantined).toBeUndefined();
    expect(readFileSync(agentNotesPath(dir), 'utf8')).toContain('TEAM NOTES');
  });
});
