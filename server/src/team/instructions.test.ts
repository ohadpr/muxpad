import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AGENT_NOTES_SEED } from '../agent-files.js';
import {
  AGENT_INSTRUCTIONS_SEED_TEAM,
  STANDING_RULES_TEAM,
  chatOwnerSection,
  readAgentInstructions,
  seedAgentInstructions,
} from '../agent-instructions.js';
import { __resetPaneKeys, initPaneKeys, setPaneOwnerEnv, withPaneKey } from '../pane-key.js';
import { PaneStore } from '../store/PaneStore.js';
import { TabStore } from '../store/TabStore.js';
import { WorkspaceStore } from '../store/WorkspaceStore.js';
import { openDb } from '../store/db.js';
import { UserStore } from './UserStore.js';
import { installPaneOwnerEnv } from './access.js';
import { runAs } from './actor.js';

afterEach(() => {
  vi.unstubAllEnvs();
  setPaneOwnerEnv(null);
  __resetPaneKeys();
});

/** M8: the instructions speak to a team, and each chat knows whose it is. */
describe('team standing rules', () => {
  it('name the owner, the bot identities, approvals, caps — and nothing personal', () => {
    for (const must of [
      "this chat's OWNER",
      "the TEAM's bot and App",
      'muxpad approval request',
      'muxpad usage',
      "team's shared server",
    ])
      expect(STANDING_RULES_TEAM).toContain(must);
    const all = `${AGENT_INSTRUCTIONS_SEED_TEAM}\n${AGENT_NOTES_SEED}`;
    for (const gone of [
      'live workstation',
      'osascript',
      'Investing',
      'lior',
      'the data on disk is personal',
    ])
      expect(all).not.toContain(gone);
  });

  it('seeds TEAM notes, with no secrets and nothing personal', () => {
    expect(AGENT_NOTES_SEED).toContain('TEAM NOTES');
    expect(AGENT_NOTES_SEED).toContain('no secrets');
  });
});

describe('whose chat this is', () => {
  it('is absent without an owner (auth off), present with one', () => {
    expect(chatOwnerSection({})).toBeNull();
    const s = chatOwnerSection({ MUXPAD_OWNER_EMAIL: 'ana@trayo.ai', MUXPAD_OWNER_NAME: 'Ana R' });
    expect(s).toContain('This chat belongs to **Ana R** (ana@trayo.ai)');
  });

  it('rides along in what the runner injects, between the instructions and the notes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'muxpad-instr-'));
    seedAgentInstructions(dir);
    vi.stubEnv('MUXPAD_OWNER_EMAIL', 'ana@trayo.ai');
    vi.stubEnv('MUXPAD_OWNER_NAME', 'Ana R');
    const text = readAgentInstructions(dir) ?? '';
    expect(text).toContain('## Whose chat this is');
    expect(text.indexOf('## Whose chat this is')).toBeGreaterThan(text.indexOf('standing rules'));
  });

  it("a pane is spawned with its chat owner's name in its env", () => {
    initPaneKeys(mkdtempSync(join(tmpdir(), 'muxpad-instr-')));
    const db = openDb(':memory:');
    const ana = new UserStore(db).upsertSeen('ana@trayo.ai', { name: 'Ana R' });
    const pane = runAs({ kind: 'user', user: ana }, () => {
      const w = new WorkspaceStore(db).create({ name: 'Ana' });
      const t = new TabStore(db).create({ name: 'c', layout: 'x', workspace_id: w.id });
      return new PaneStore(db).create({ tab_id: t.id, face: 'chat' });
    });
    installPaneOwnerEnv(db);
    expect(withPaneKey({ A: '1' }, pane.id)).toMatchObject({
      A: '1',
      MUXPAD_OWNER_EMAIL: 'ana@trayo.ai',
      MUXPAD_OWNER_NAME: 'Ana R',
      MUXPAD_PANE_KEY: expect.any(String),
    });
    // An unowned pane (made before M4) gets no owner, and no error.
    expect(withPaneKey({}, 'nope')).not.toHaveProperty('MUXPAD_OWNER_EMAIL');
  });
});
