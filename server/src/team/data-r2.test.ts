import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { ensureAgentNotes } from '../agent-files.js';
import { readAgentInstructions, seedAgentInstructions } from '../agent-instructions.js';
import { apiCredential, initApiAuth, rotateForTeamMode } from '../api-auth.js';
import { adoptTeamDataDir } from './data-adopt.js';

/**
 * Review R2 — upgrades and the data directory (data-upgrade D1 = fix-bypass F7).
 */
const home = mkdtempSync(join(tmpdir(), 'muxpad-data-r2-home-'));
afterAll(() => initApiAuth(home));

describe('D1/F7: a key from before the browser-issued marker existed dies on the first team boot', () => {
  it('an upstream-shaped data dir (key, no marker) is rotated once, then left alone', () => {
    const d = mkdtempSync(join(tmpdir(), 'muxpad-r2-rot-'));
    // Upstream handed this to a browser as a cookie and never wrote a marker.
    const legacy = 'a'.repeat(64);
    writeFileSync(join(d, 'api-secret'), `${legacy}\n`, { mode: 0o600 });
    initApiAuth(d);
    expect(apiCredential()).toBe(legacy);
    expect(rotateForTeamMode(d)).toBe(true);
    const fresh = apiCredential();
    expect(fresh).not.toBe(legacy);
    expect(readFileSync(join(d, 'api-secret'), 'utf8').trim()).toBe(fresh);
    // Second team boot: no needless rotation.
    initApiAuth(d);
    expect(rotateForTeamMode(d)).toBe(false);
    expect(apiCredential()).toBe(fresh);
  });

  it('a browser-issued marker after adoption (a stint back in solo mode) rotates again', () => {
    const d = mkdtempSync(join(tmpdir(), 'muxpad-r2-rot2-'));
    initApiAuth(d);
    expect(rotateForTeamMode(d)).toBe(true);
    const adopted = apiCredential();
    writeFileSync(join(d, 'api-secret.browser-issued'), '1\n');
    expect(rotateForTeamMode(d)).toBe(true);
    expect(apiCredential()).not.toBe(adopted);
    expect(existsSync(join(d, 'api-secret.browser-issued'))).toBe(false);
  });
});

describe('D7: a solo boot neither adopts the directory nor launders notes into team mode', () => {
  const notes = (d: string) => join(d, 'agent-notes.md');
  const prompt = (d: string) => readAgentInstructions(d) ?? '';
  const boot = (d: string, team: boolean) => {
    seedAgentInstructions(d);
    const r = adoptTeamDataDir(d, { team });
    ensureAgentNotes(d);
    return r;
  };

  it('solo boot keeps the personal notes where they are; the first team boot quarantines them', () => {
    const d = mkdtempSync(join(tmpdir(), 'muxpad-r2-adopt-'));
    writeFileSync(notes(d), 'PERSONAL-1: my brokerage\n');
    expect(boot(d, false).quarantined).toBeUndefined();
    expect(readFileSync(notes(d), 'utf8')).toContain('PERSONAL-1');
    // …edited further while still solo…
    writeFileSync(notes(d), 'PERSONAL-1: my brokerage\nPERSONAL-2: my doctor\n');
    const r = boot(d, true);
    expect(r.quarantined).toBeTruthy();
    expect(prompt(d)).not.toContain('PERSONAL');
  });

  it('team edits persist across team boots', () => {
    const d = mkdtempSync(join(tmpdir(), 'muxpad-r2-adopt2-'));
    boot(d, true);
    writeFileSync(notes(d), 'TEAM-EDIT: deploy notes\n');
    expect(boot(d, true).quarantined).toBeUndefined();
    expect(readFileSync(notes(d), 'utf8')).toContain('TEAM-EDIT');
  });

  it('a solo stint after adoption sends the notes for review again on the next team boot', () => {
    const d = mkdtempSync(join(tmpdir(), 'muxpad-r2-adopt3-'));
    boot(d, true);
    boot(d, false);
    writeFileSync(notes(d), 'PERSONAL-3: added while solo\n');
    expect(boot(d, true).quarantined).toBeTruthy();
    expect(prompt(d)).not.toContain('PERSONAL-3');
  });

  it('a directory an older build marked during a SOLO boot is not treated as adopted', () => {
    const d = mkdtempSync(join(tmpdir(), 'muxpad-r2-adopt4-'));
    writeFileSync(join(d, '.team-adopted'), '2026-08-01T00:00:00.000Z\n');
    writeFileSync(notes(d), 'PERSONAL-4\n');
    expect(boot(d, true).quarantined).toBeTruthy();
  });
});
