import type Database from 'better-sqlite3';

/**
 * team-muxpad's OWN schema track.
 *
 * Upstream muxpad numbers its migrations 1..N in `store/migrations.ts` and
 * skips anything `<= current`. If the fork appended to that list, the next
 * upstream migration merged in would carry a number the fork had already used
 * and be silently skipped. So team tables and columns live here, recorded in
 * `team_schema_version`, and run after the upstream track on every open.
 */
interface TeamMigration {
  version: number;
  apply: (db: Database.Database) => void;
}

function hasColumn(db: Database.Database, table: string, col: string): boolean {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).some(
    (c) => c.name === col,
  );
}

export const TEAM_MIGRATIONS: TeamMigration[] = [
  {
    version: 1,
    // M3 — one row per person, created on their first Google sign-in.
    apply: (db) => {
      db.exec(`CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL UNIQUE COLLATE NOCASE,
        name TEXT,
        role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('member', 'admin')),
        created_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL
      )`);
    },
  },
];

export function runTeamMigrations(db: Database.Database): void {
  db.exec('CREATE TABLE IF NOT EXISTS team_schema_version (version INTEGER NOT NULL)');
  const row = db
    .prepare('SELECT version FROM team_schema_version ORDER BY version DESC LIMIT 1')
    .get() as { version: number } | undefined;
  const current = row?.version ?? 0;
  for (const m of TEAM_MIGRATIONS) {
    if (m.version <= current) continue;
    db.transaction(() => {
      m.apply(db);
      db.prepare('INSERT INTO team_schema_version (version) VALUES (?)').run(m.version);
    })();
  }
}

export { hasColumn };
