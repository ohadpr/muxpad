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
  {
    version: 2,
    // M4 — who owns a row, and whether the team can see it. NULL owner means
    // "nobody in particular" (rows from before the fork, system-created rows):
    // team-shared. Panes, sessions, tasks, cron runs and chat actions take
    // their owner from the tab / cron they belong to, so they get no column.
    apply: (db) => {
      for (const t of ['workspaces', 'tabs', 'crons', 'apps']) {
        if (!hasColumn(db, t, 'owner_id')) {
          db.exec(
            `ALTER TABLE ${t} ADD COLUMN owner_id TEXT REFERENCES users(id) ON DELETE SET NULL`,
          );
        }
      }
      for (const t of ['workspaces', 'tabs', 'crons']) {
        if (!hasColumn(db, t, 'visibility')) {
          db.exec(
            `ALTER TABLE ${t} ADD COLUMN visibility TEXT NOT NULL DEFAULT 'team' CHECK (visibility IN ('team', 'private'))`,
          );
        }
      }
      db.exec('CREATE INDEX IF NOT EXISTS tabs_owner ON tabs(owner_id)');
    },
  },
  {
    version: 3,
    // M5/M6 — the append-only audit log, and owner approvals for risky acts.
    apply: (db) => {
      db.exec(`CREATE TABLE IF NOT EXISTS audit_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        at INTEGER NOT NULL,
        actor_kind TEXT NOT NULL,
        user_id TEXT,
        user_email TEXT,
        pane_id TEXT,
        tab_id TEXT,
        verb TEXT NOT NULL,
        target TEXT,
        outcome TEXT NOT NULL DEFAULT 'ok',
        detail TEXT
      )`);
      db.exec('CREATE INDEX IF NOT EXISTS audit_at ON audit_log(at)');
      db.exec('CREATE INDEX IF NOT EXISTS audit_user ON audit_log(user_id, at)');
      // Append-only: the database itself refuses edits and deletes.
      db.exec(`CREATE TRIGGER IF NOT EXISTS audit_no_update BEFORE UPDATE ON audit_log
        BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END`);
      db.exec(`CREATE TRIGGER IF NOT EXISTS audit_no_delete BEFORE DELETE ON audit_log
        BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END`);
      db.exec(`CREATE TABLE IF NOT EXISTS approvals (
        id TEXT PRIMARY KEY,
        pane_id TEXT,
        tab_id TEXT,
        owner_id TEXT,
        requested_by TEXT,
        summary TEXT NOT NULL,
        detail TEXT,
        state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'approved', 'denied', 'expired')),
        created_at INTEGER NOT NULL,
        decided_at INTEGER,
        decided_by TEXT,
        note TEXT
      )`);
      db.exec('CREATE INDEX IF NOT EXISTS approvals_pending ON approvals(state, owner_id)');
    },
  },
  {
    // M6: who published each artifact. Keyed by the full slug; the latest
    // publisher of a republished slug wins, the first one is kept too.
    version: 4,
    apply: (db) => {
      db.exec(`CREATE TABLE IF NOT EXISTS publishes (
        slug TEXT PRIMARY KEY,
        first_by TEXT,
        first_email TEXT,
        last_by TEXT,
        last_email TEXT,
        pane_id TEXT,
        tab_id TEXT,
        url TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`);
    },
  },
  {
    // M7: model spend, per turn, attributed to the chat and its owner at the
    // moment it was spent; plus each SDK session's running total so a delta
    // can be taken (the SDK reports a cumulative number). Per-person cap
    // overrides live on the user.
    version: 5,
    apply: (db) => {
      db.exec(`CREATE TABLE IF NOT EXISTS usage_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        at INTEGER NOT NULL,
        pane_id TEXT,
        tab_id TEXT,
        owner_id TEXT,
        session_id TEXT,
        cost_usd REAL NOT NULL
      )`);
      db.exec('CREATE INDEX IF NOT EXISTS usage_owner_at ON usage_events(owner_id, at)');
      db.exec('CREATE INDEX IF NOT EXISTS usage_tab_at ON usage_events(tab_id, at)');
      db.exec(`CREATE TABLE IF NOT EXISTS usage_sessions (
        session_id TEXT PRIMARY KEY,
        last_total REAL NOT NULL,
        updated_at INTEGER NOT NULL
      )`);
      if (!hasColumn(db, 'users', 'daily_cap_usd'))
        db.exec('ALTER TABLE users ADD COLUMN daily_cap_usd REAL');
    },
  },
  {
    // Upstream merge 1: whose device each push subscription is, so a
    // notification about a chat reaches its owner and not the whole team.
    // A side table rather than a column on upstream's push_subscriptions.
    version: 6,
    apply: (db) => {
      db.exec(`CREATE TABLE IF NOT EXISTS push_owners (
        endpoint TEXT PRIMARY KEY,
        user_id TEXT
      )`);
    },
  },
  {
    version: 7,
    // Review R1. (V4) What access a chat had when it was deleted, so archived
    // transcripts and search hits that outlive it keep its privacy; written by
    // triggers, so every deletion path is covered. (A12) The audit log rejects
    // an insert that reuses an id — `INSERT OR REPLACE` would otherwise
    // rewrite a row without firing the delete trigger.
    apply: (db) => {
      db.exec(`CREATE TABLE IF NOT EXISTS pane_access_tombstones (
        pane_id TEXT PRIMARY KEY,
        tab_id TEXT,
        owner_id TEXT,
        private INTEGER NOT NULL,
        deleted_at INTEGER NOT NULL
      )`);
      db.exec(`CREATE TRIGGER IF NOT EXISTS tombstone_pane BEFORE DELETE ON panes
        BEGIN
          INSERT OR IGNORE INTO pane_access_tombstones (pane_id, tab_id, owner_id, private, deleted_at)
          SELECT OLD.id, t.id, t.owner_id,
                 CASE WHEN t.visibility = 'private' OR w.visibility = 'private' THEN 1 ELSE 0 END,
                 CAST(strftime('%s', 'now') AS INTEGER) * 1000
            FROM tabs t LEFT JOIN workspaces w ON w.id = t.workspace_id
           WHERE t.id = OLD.tab_id;
        END`);
      db.exec(`CREATE TRIGGER IF NOT EXISTS tombstone_tab BEFORE DELETE ON tabs
        BEGIN
          INSERT OR IGNORE INTO pane_access_tombstones (pane_id, tab_id, owner_id, private, deleted_at)
          SELECT p.id, OLD.id, OLD.owner_id,
                 CASE WHEN OLD.visibility = 'private'
                        OR (SELECT visibility FROM workspaces WHERE id = OLD.workspace_id) = 'private'
                      THEN 1 ELSE 0 END,
                 CAST(strftime('%s', 'now') AS INTEGER) * 1000
            FROM panes p WHERE p.tab_id = OLD.id;
        END`);
      db.exec(`CREATE TRIGGER IF NOT EXISTS tombstone_workspace BEFORE DELETE ON workspaces
        BEGIN
          INSERT OR IGNORE INTO pane_access_tombstones (pane_id, tab_id, owner_id, private, deleted_at)
          SELECT p.id, t.id, t.owner_id,
                 CASE WHEN t.visibility = 'private' OR OLD.visibility = 'private' THEN 1 ELSE 0 END,
                 CAST(strftime('%s', 'now') AS INTEGER) * 1000
            FROM tabs t JOIN panes p ON p.tab_id = t.id WHERE t.workspace_id = OLD.id;
        END`);
      db.exec(`CREATE TRIGGER IF NOT EXISTS audit_no_replace BEFORE INSERT ON audit_log
        WHEN EXISTS (SELECT 1 FROM audit_log WHERE id = NEW.id)
        BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END`);
    },
  },
  {
    version: 8,
    // Review R2 (D3). Taking someone's access away is a STATE, not a delete:
    // the row keeps their ownership and audit history, and nothing they own
    // falls to "unowned" (which ON DELETE SET NULL would do to every row of
    // theirs). A person row cannot be deleted at all.
    apply: (db) => {
      if (!hasColumn(db, 'users', 'disabled_at'))
        db.exec('ALTER TABLE users ADD COLUMN disabled_at INTEGER');
      db.exec(`CREATE TRIGGER IF NOT EXISTS users_no_delete BEFORE DELETE ON users
        BEGIN SELECT RAISE(ABORT, 'people are disabled, never deleted (PATCH /api/users/:id {disabled:true})'); END`);
    },
  },
  {
    version: 9,
    // Review R2 (D8): the cap checks and the dashboard read the last 24h;
    // give them a seek by time (and by pane, for a chat's moved panes)
    // instead of a walk of the whole ledger.
    apply: (db) => {
      db.exec('CREATE INDEX IF NOT EXISTS usage_at ON usage_events(at)');
      db.exec('CREATE INDEX IF NOT EXISTS usage_pane_at ON usage_events(pane_id, at)');
    },
  },
  {
    version: 10,
    // Review R3 (F5): a DURABLE budget identity. Every chat records the root
    // of its spawn tree when it is created (a trigger, so every creation path
    // gets it), and every spend records the root it was charged to. The tree's
    // spend is then "rows with this root", which deleting a parent cannot
    // shorten — R2 walked `spawned_by` live, and a deleted parent cut the walk.
    apply: (db) => {
      if (!hasColumn(db, 'tabs', 'budget_root'))
        db.exec('ALTER TABLE tabs ADD COLUMN budget_root TEXT');
      if (!hasColumn(db, 'usage_events', 'budget_root'))
        db.exec('ALTER TABLE usage_events ADD COLUMN budget_root TEXT');
      db.exec('CREATE INDEX IF NOT EXISTS usage_root_at ON usage_events(budget_root, at)');
      db.exec(`CREATE TRIGGER IF NOT EXISTS tabs_budget_root AFTER INSERT ON tabs
        BEGIN
          UPDATE tabs SET budget_root = COALESCE(
            (SELECT COALESCE(p.budget_root, p.id) FROM tabs p WHERE p.id = NEW.spawned_by),
            NEW.id)
          WHERE id = NEW.id;
        END`);
      // Existing chats: the root of the tree as it stands now.
      db.exec(`WITH RECURSIVE r(id, root) AS (
          SELECT id, id FROM tabs
           WHERE spawned_by IS NULL OR spawned_by NOT IN (SELECT id FROM tabs)
          UNION SELECT t.id, r.root FROM tabs t JOIN r ON t.spawned_by = r.id
        )
        UPDATE tabs SET budget_root = COALESCE((SELECT root FROM r WHERE r.id = tabs.id), id)
         WHERE budget_root IS NULL`);
      db.exec(`UPDATE usage_events SET budget_root =
          (SELECT budget_root FROM tabs WHERE tabs.id = usage_events.tab_id)
         WHERE budget_root IS NULL AND tab_id IS NOT NULL`);
    },
  },
  {
    version: 11,
    // Identity batch (item 2): who typed each human message, from the
    // verified identity at send time. No text — a key, a time, a person.
    // See team/authorship.ts.
    apply: (db) => {
      db.exec(`CREATE TABLE IF NOT EXISTS message_authors (
        id TEXT PRIMARY KEY,
        tab_id TEXT NOT NULL REFERENCES tabs(id) ON DELETE CASCADE,
        at INTEGER NOT NULL,
        text_key TEXT NOT NULL,
        user_id TEXT NOT NULL
      )`);
      db.exec('CREATE INDEX IF NOT EXISTS message_authors_tab ON message_authors(tab_id, at)');
    },
  },
  {
    version: 12,
    // Onboarding (team/claude-onboarding.ts): when this person finished or
    // skipped the welcome, and which "connect your Claude subscription"
    // prompt they dismissed. The dismissal names its KIND, so dismissing
    // "you never connected one" does not also silence "your login died".
    apply: (db) => {
      if (!hasColumn(db, 'users', 'onboarded_at'))
        db.exec('ALTER TABLE users ADD COLUMN onboarded_at INTEGER');
      if (!hasColumn(db, 'users', 'claude_prompt_dismissed'))
        db.exec('ALTER TABLE users ADD COLUMN claude_prompt_dismissed TEXT');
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
