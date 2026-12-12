import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { findTranscript, findTranscriptForResume, projectsDir } from '../chat/TranscriptReader.js';
import { SHARED, convertToPoolRoot, planPoolConversion, withConfigLock } from './enroll.js';
import { assertSharedHistory, poolProfileRoot, readAccountConfig } from './pool.js';

/**
 * MOVING AN EXISTING POOL OFF A PERSONAL PROFILE, and transcripts following
 * the pool root.
 *
 * The legacy shape is what `muxpad claude-account add` writes on a solo
 * install: `primary` is the user's own ~/.claude (real directories), `backup`
 * links its projects/skills/settings into it.
 */
let root: string;
let personal: string;
let backup: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'muxpad-enroll-'));
  personal = join(root, 'home', '.claude');
  backup = join(root, 'claude-accounts', 'backup');
  mkdirSync(join(personal, 'projects', '-work-repo'), { recursive: true });
  mkdirSync(join(personal, 'skills'), { recursive: true });
  writeFileSync(join(personal, 'settings.json'), '{"hooks":"personal"}');
  writeFileSync(join(personal, 'projects', '-work-repo', 'muxpad-chat.jsonl'), 'ours');
  mkdirSync(join(personal, 'projects', '-work-repo', 'muxpad-chat'));
  writeFileSync(join(personal, 'projects', '-work-repo', 'muxpad-chat', 'sub.jsonl'), 'sub');
  writeFileSync(join(personal, 'projects', '-work-repo', 'my-private-session.jsonl'), 'mine');
  mkdirSync(backup, { recursive: true });
  for (const name of ['projects', 'skills', 'settings.json'])
    symlinkSync(join(personal, name), join(backup, name));
  writeFileSync(
    join(root, 'claude-accounts.json'),
    JSON.stringify({
      version: 1,
      preferred: 'primary',
      accounts: [
        { id: 'primary', label: 'Primary', configDir: personal, priority: 0 },
        { id: 'backup', label: 'Backup', configDir: backup, priority: 1 },
      ],
    }),
  );
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe('detecting a pool that shares a personal profile', () => {
  it('does not enter another writer’s lock just because it is old', () => {
    const lock = join(root, 'claude-accounts.json.lock');
    mkdirSync(lock);
    const now = Date.now();
    const clock = vi
      .spyOn(Date, 'now')
      .mockReturnValueOnce(now)
      .mockReturnValue(now + 60_000);
    try {
      const write = vi.fn();
      expect(() => withConfigLock(root, write)).toThrow(/holds/);
      expect(write).not.toHaveBeenCalled();
      expect(existsSync(lock)).toBe(true);
    } finally {
      clock.mockRestore();
    }
  });

  it('says what would change and what it costs, and changes nothing', () => {
    const before = readFileSync(join(root, 'claude-accounts.json'), 'utf8');
    const plan = planPoolConversion(root);
    expect(plan.needed).toBe(true);
    if (!plan.needed) return;
    expect(plan.source).toBe(personal);
    expect(plan.steps.map((s) => [s.id, s.action])).toEqual([
      ['primary', 'disable'],
      ['backup', 'relink'],
    ]);
    expect(plan.blocked).toBeNull();
    expect(plan.consequences.join(' ')).toMatch(/skills, plugins, commands and settings\.json/);
    expect(plan.consequences.join(' ')).toMatch(/not moved, changed or deleted/);
    expect(readFileSync(join(root, 'claude-accounts.json'), 'utf8')).toBe(before);
    expect(readlinkSync(join(backup, 'projects'))).toBe(join(personal, 'projects'));
  });

  it('a pool file needs nothing; no file needs nothing', () => {
    convertToPoolRoot(root);
    expect(planPoolConversion(root)).toEqual({ needed: false });
    rmSync(join(root, 'claude-accounts.json'));
    expect(planPoolConversion(root)).toEqual({ needed: false });
  });

  it('refuses to plan or report a successful conversion of malformed configuration', () => {
    const path = join(root, 'claude-accounts.json');
    writeFileSync(path, '{');
    expect(() => planPoolConversion(root)).toThrow(SyntaxError);
    expect(() => convertToPoolRoot(root)).toThrow(SyntaxError);
    expect(readFileSync(path, 'utf8')).toBe('{');
  });

  it('cannot leave an empty pool', () => {
    writeFileSync(
      join(root, 'claude-accounts.json'),
      JSON.stringify({
        version: 1,
        preferred: 'primary',
        accounts: [{ id: 'primary', label: 'Primary', configDir: personal, priority: 0 }],
      }),
    );
    const plan = planPoolConversion(root);
    expect(plan.needed && plan.blocked).toMatch(/No account would remain/);
    expect(() => convertToPoolRoot(root)).toThrow(/No account would remain/);
  });
});

describe('converting, when an admin asks', () => {
  it('relinks every shared entry to the pool root; the personal profile leaves the pool untouched', () => {
    const r = convertToPoolRoot(root, { sids: ['muxpad-chat'] });
    expect(r).toEqual({ relinked: ['backup'], disabled: ['primary'], transcripts: 1 });
    const config = readAccountConfig(root);
    expect(config?.shared).toBe('pool');
    expect(config?.preferred).toBe('backup');
    expect(config?.accounts.find((a) => a.id === 'primary')?.enabled).toBe(false);
    const pool = realpathSync(poolProfileRoot(root));
    const mine = realpathSync(personal);
    for (const name of SHARED) {
      const real = realpathSync(join(backup, name));
      expect(real).toBe(join(pool, name));
      expect(real.startsWith(`${mine}/`)).toBe(false);
    }
    // The personal profile itself: nothing moved, nothing deleted, nothing added.
    expect(readFileSync(join(personal, 'settings.json'), 'utf8')).toBe('{"hooks":"personal"}');
    expect(readdirSync(join(personal, 'projects', '-work-repo')).sort()).toEqual([
      'muxpad-chat',
      'muxpad-chat.jsonl',
      'my-private-session.jsonl',
    ]);
    expect(lstatSync(join(personal, 'projects')).isSymbolicLink()).toBe(false);
    expect(() => assertSharedHistory(config?.accounts ?? [])).not.toThrow();
  });

  it("copies muxpad's own chats so they resume — and nothing else of the personal history", () => {
    convertToPoolRoot(root, { sids: ['muxpad-chat'] });
    const dest = join(poolProfileRoot(root), 'projects', '-work-repo');
    expect(readFileSync(join(dest, 'muxpad-chat.jsonl'), 'utf8')).toBe('ours');
    expect(readFileSync(join(dest, 'muxpad-chat', 'sub.jsonl'), 'utf8')).toBe('sub');
    expect(existsSync(join(dest, 'my-private-session.jsonl'))).toBe(false);
  });

  it('refuses ids that are not session ids rather than copying a path', () => {
    const r = convertToPoolRoot(root, { sids: ['../../etc', '*'] });
    expect(r.transcripts).toBe(0);
  });
});

describe('transcripts follow the pool root', () => {
  it('solo: the server’s own login, exactly as before', () => {
    vi.stubEnv('MUXPAD_DATA_DIR', root);
    vi.stubEnv('CLAUDE_CONFIG_DIR', personal);
    expect(projectsDir()).toBe(join(personal, 'projects'));
  });

  it('pool: new files are looked for in the pool, old ones still found', () => {
    vi.stubEnv('MUXPAD_DATA_DIR', root);
    vi.stubEnv('CLAUDE_CONFIG_DIR', personal);
    convertToPoolRoot(root);
    expect(projectsDir()).toBe(join(poolProfileRoot(root), 'projects'));
    // A pre-pool chat is still FOUND (so its history shows)…
    expect(findTranscript('muxpad-chat')).toBe(
      join(personal, 'projects', '-work-repo', 'muxpad-chat.jsonl'),
    );
    // …and resuming it copies it into the pool first, where a pooled account
    // can actually resume from.
    const resumed = findTranscriptForResume('muxpad-chat');
    expect(resumed).toBe(
      join(poolProfileRoot(root), 'projects', '-work-repo', 'muxpad-chat.jsonl'),
    );
    expect(readFileSync(resumed as string, 'utf8')).toBe('ours');
    expect(findTranscript('muxpad-chat')).toBe(resumed);
  });

  it('solo resume never copies anything', () => {
    vi.stubEnv('MUXPAD_DATA_DIR', root);
    vi.stubEnv('CLAUDE_CONFIG_DIR', personal);
    expect(findTranscriptForResume('muxpad-chat')).toBe(
      join(personal, 'projects', '-work-repo', 'muxpad-chat.jsonl'),
    );
    expect(existsSync(poolProfileRoot(root))).toBe(false);
  });
});
