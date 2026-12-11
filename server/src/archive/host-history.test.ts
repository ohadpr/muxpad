import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { isDefaultInstall } from '../config.js';
import { EventBus } from '../events.js';
import { openDb } from '../store/db.js';
import { ArchiveDb } from './ArchiveDb.js';
import { Archiver } from './Archiver.js';

/**
 * ── WHOSE HISTORY IS IT ─────────────────────────────────────────────────
 *
 * The sweep mirrors every transcript under `~/.claude/projects` so search
 * covers every session ever run on the machine. Right for the install the
 * person uses; catastrophic for the other kind.
 *
 * Measured 2026-12-05: three throwaway instances on temp data dirs each
 * ingested the machine's whole history and wrote 9.3 GB within the hour,
 * between them filling a 460 GB disk to 779 MB free. The same instance with
 * its Claude tree pointed at an empty directory came to 1.7 MB — so the 9 GB
 * was entirely history that was never that instance's to take.
 */
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'muxpad-host-history-'));
  const projects = join(dir, 'projects');
  mkdirSync(join(projects, '-work-thing'), { recursive: true });
  // Somebody else's session, already on disk before this instance existed.
  writeFileSync(
    join(projects, '-work-thing', 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.jsonl'),
    `${JSON.stringify({ type: 'user', message: { content: 'not yours' } })}\n`,
  );
  const db = openDb(':memory:');
  const archive = new ArchiveDb(join(dir, 'archive.sqlite'));
  const make = (ownsHostHistory: boolean) =>
    new Archiver({
      archive,
      archiveDir: join(dir, 'archive'),
      claudeProjectsDir: projects,
      muxpadTranscriptsDir: join(dir, 'agent-transcripts'),
      db,
      events: new EventBus(),
      ownsHostHistory,
    });
  return { dir, make, archive };
}

describe('a second instance does not take the machine with it', () => {
  it('backfills nothing it did not run', async () => {
    const { make, archive } = fixture();
    const a = make(false);
    await a.sweep();
    a.stop();
    expect(archive.listFileOffsets().size, 'a scratch instance mirrored a file').toBe(0);
  });

  it('…while the real install still mirrors everything, which is the point', async () => {
    const { make, archive } = fixture();
    const a = make(true);
    await a.sweep();
    a.stop();
    expect(archive.listFileOffsets().size).toBeGreaterThan(0);
  });

  it('defaults to owning it, so an omitted option cannot silently stop the real install', async () => {
    // The failure directions are not symmetric: a scratch instance that
    // mirrors too much costs disk, and a real install that mirrors nothing
    // loses the search everything else depends on.
    const { dir } = fixture();
    const archive = new ArchiveDb(join(dir, 'archive2.sqlite'));
    const a = new Archiver({
      archive,
      archiveDir: join(dir, 'archive2'),
      claudeProjectsDir: join(dir, 'projects'),
      muxpadTranscriptsDir: join(dir, 'agent-transcripts'),
      db: openDb(':memory:'),
      events: new EventBus(),
    });
    await a.sweep();
    a.stop();
    expect(archive.listFileOffsets().size).toBeGreaterThan(0);
  });
});

describe('isDefaultInstall', () => {
  it('is the ONE real data dir and nothing else', () => {
    expect(isDefaultInstall('/Users/x/.muxpad', '/Users/x')).toBe(true);
    expect(isDefaultInstall('/Users/x/.muxpad/', '/Users/x')).toBe(true);
    for (const other of ['/tmp/scratch', '/Users/x/.muxpad-test', '/Users/x/other/.muxpad'])
      expect(isDefaultInstall(other, '/Users/x'), other).toBe(false);
  });
});
