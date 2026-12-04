import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ArchiveDb } from '../archive/ArchiveDb.js';
import { runMigrations } from '../store/migrations.js';
import { archiveRoutes, searchRoutes } from './search.js';

describe('search & archive routes batched metadata lookups', () => {
  let root: string;
  let db: Database.Database;
  let archive: ArchiveDb;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'muxpad-search-batch-'));
    db = new Database(':memory:');
    runMigrations(db);
    archive = new ArchiveDb(join(root, 'archive.sqlite'));

    for (let i = 0; i < 8; i++) {
      const sid = `sid-${i}`;
      archive.upsertSession({
        sid,
        assistant: 'claude',
        cwd: null,
        pane_id: null,
        project_dir: '-p',
        first_ts: 1000 + i,
        last_ts: 2000 + i,
      });
      archive.insertMessages([
        { text: `unique-needle-token session ${i}`, sid, ts: 2000 + i, role: 'user' },
      ]);
      db.prepare(
        `INSERT INTO session_history (sid, pane_id, assistant, cwd, first_seen, last_seen)
         VALUES (?, ?, 'claude', ?, 1000, 2000)`,
      ).run(sid, `pane-${i}`, `/work/proj-${i}`);
    }
  });

  afterEach(() => {
    archive.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  it('GET /api/archive/sessions enriches session_history in one batched query instead of N+1', async () => {
    const app = archiveRoutes({ db, archive });
    const dbPrepSpy = vi.spyOn(db, 'prepare');
    try {
      const res = await app.request('/sessions?limit=50');
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        sessions: Array<{ sid: string; pane_id: string | null; cwd: string | null }>;
      };
      expect(body.sessions).toHaveLength(8);
      expect(body.sessions[0]).toMatchObject({
        sid: 'sid-7',
        pane_id: 'pane-7',
        cwd: '/work/proj-7',
      });
      expect(dbPrepSpy).toHaveBeenCalledTimes(1);
    } finally {
      dbPrepSpy.mockRestore();
    }
  });

  it('GET /api/search batches archive_sessions and session_history lookups across all hits', async () => {
    const app = searchRoutes({ db, archive });
    const dbPrepSpy = vi.spyOn(db, 'prepare');
    const getSessionSpy = vi.spyOn(archive, 'getSession');
    try {
      const res = await app.request('/?q=unique-needle-token&limit=20');
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        hits: Array<{ sid: string; session: { pane_id: string | null; cwd: string | null } }>;
      };
      expect(body.hits).toHaveLength(8);
      for (const h of body.hits) {
        expect(h.session.pane_id).toBe(`pane-${h.sid.slice(4)}`);
        expect(h.session.cwd).toBe(`/work/proj-${h.sid.slice(4)}`);
      }
      expect(dbPrepSpy).toHaveBeenCalledTimes(1);
      expect(getSessionSpy).not.toHaveBeenCalled();
    } finally {
      dbPrepSpy.mockRestore();
      getSessionSpy.mockRestore();
    }
  });
});
