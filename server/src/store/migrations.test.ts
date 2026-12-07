import { CHAT_STAGGER_MS, staggeredClockStart } from '@muxpad/shared';
import Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import { LATEST_SCHEMA_VERSION, runMigrations } from './migrations.js';

/**
 * Everything that defines this database: the schema TEXT of every object, plus
 * every row of every table. The unit of comparison for "a second migration
 * pass is a no-op" — asserting that it didn't throw proves nothing about
 * whether it kept the data.
 *
 * Rows are ordered by their first column so the comparison can't be fooled (or
 * flaked) by SQLite's unordered scan.
 */
function fingerprint(db: Database.Database): unknown {
  const master = db
    .prepare('SELECT type, name, sql FROM sqlite_master ORDER BY type, name')
    .all() as Array<{ type: string; name: string; sql: string | null }>;
  const rows: Record<string, unknown[]> = {};
  for (const t of master.filter((m) => m.type === 'table')) {
    rows[t.name] = db.prepare(`SELECT * FROM "${t.name}" ORDER BY 1`).all();
  }
  return { master, rows };
}

describe('migrations', () => {
  it('creates the v1 baseline tables on a fresh db', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
      .all() as { name: string }[];
    const names = tables.map((t) => t.name);
    expect(names).toEqual(
      expect.arrayContaining(['workspaces', 'tabs', 'panes', 'attachments', 'schema_version']),
    );
  });

  it('is idempotent', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    expect(() => runMigrations(db)).not.toThrow();
  });

  // "Did not throw" is the weakest possible reading of idempotent, and it is
  // the one the test above makes: a migration that dropped and recreated a
  // table on its second pass — losing every row — would sail through it. Two
  // of the migrations here DO rebuild tables (v6) and three rewrite existing
  // rows in place (v8, v14, v26), which is exactly the population where a
  // re-run can be silently destructive.
  //
  // So this one takes a full fingerprint — schema TEXT plus every row of every
  // table — of a genuinely OLD database that has been upgraded to head, then
  // migrates again and demands the fingerprint be unchanged.
  it('a second pass over an upgraded old database changes nothing at all', () => {
    const db = new Database(':memory:');
    // A v6-era database: before icons (v8), before the chat-face reset (v14),
    // before modes (v21) — so the upgrade walks every rewriting migration.
    runMigrations(db, { upTo: 6 });
    db.prepare(
      'INSERT INTO workspaces (id, slug, name, position, created_at, updated_at) VALUES (?,?,?,?,?,?)',
    ).run('w1', 'ws1', 'Work', 0, 1, 1);
    const tab = db.prepare(
      'INSERT INTO tabs (id, slug, name, layout, workspace_id, position, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)',
    );
    // A leading-emoji name (v8 lifts it into `icon`), a plain one (v8 invents
    // a RANDOM icon — non-deterministic on the FIRST pass, which is precisely
    // why the fingerprint is taken after it and not before).
    tab.run('t1', 'sl1', '🌐 Home', '"p1"', 'w1', 0, 1, 1);
    tab.run('t2', 'sl2', 'Notes', '"p2"', 'w1', 1, 1, 1);
    const pane = db.prepare(
      'INSERT INTO panes (id, tab_id, kind, shell, startup_cmd, cwd, created_at) VALUES (?,?,?,?,?,?,?)',
    );
    pane.run('p1', 't1', 'shell', '/bin/zsh', 'muxpad agent --mode do --resume abc', '/tmp', 1);
    pane.run('p2', 't2', 'shell', '/bin/zsh', 'muxpad agent --mode deep', '/tmp', 1);
    pane.run('p3', 't2', 'shell', '/bin/zsh', null, '/tmp', 1);

    runMigrations(db);
    expect(
      (
        db.prepare('SELECT version FROM schema_version ORDER BY version DESC LIMIT 1').get() as {
          version: number;
        }
      ).version,
    ).toBe(LATEST_SCHEMA_VERSION);
    // The rebuild in v6 rewrites FK targets; a dangling one would survive
    // silently and only surface as a cascade that never fires.
    expect(db.pragma('foreign_key_check')).toEqual([]);
    expect(db.pragma('integrity_check')).toEqual([{ integrity_check: 'ok' }]);
    // The upgrade did its job before we pin it.
    //
    // Note which side wins, because it is not obvious and it is right: v21
    // gives every pre-existing row `mode = 'deep'`, v26 renames that to
    // 'agent', and v26 then rewrites startup_cmd to MATCH THE ROW — so the
    // `--mode do` this command was carrying is stripped rather than adopted.
    // For a database this old that is the only sound reading: modes did not
    // exist when these rows were written, so a flag in the command is noise
    // from a later hand-edit and the row is the authority.
    expect(db.prepare('SELECT mode, startup_cmd FROM panes WHERE id = ?').get('p1')).toEqual({
      mode: 'agent',
      startup_cmd: 'muxpad agent --resume abc',
    });
    expect(db.prepare('SELECT startup_cmd FROM panes WHERE id = ?').get('p3')).toEqual({
      startup_cmd: null, // a non-agent pane is never rewritten
    });
    expect(db.prepare('SELECT name, icon FROM tabs WHERE id = ?').get('t1')).toEqual({
      name: 'Home', // v8 lifted the leading emoji out of the name…
      icon: '🌐', // …and into the icon slot
    });

    const before = fingerprint(db);

    // Prove the DETECTOR detects, or the assertion below is theatre: a
    // fingerprint that quietly returned a constant would make every possible
    // migration "idempotent". One row moved must show up, and moving it back
    // must restore the fingerprint exactly.
    db.prepare('UPDATE panes SET cwd = ? WHERE id = ?').run('/elsewhere', 'p3');
    expect(fingerprint(db)).not.toEqual(before);
    db.prepare('UPDATE panes SET cwd = ? WHERE id = ?').run('/tmp', 'p3');
    expect(fingerprint(db)).toEqual(before);

    runMigrations(db);
    expect(fingerprint(db)).toEqual(before);
    // …and a third, because "stable after two" and "stable forever" are not
    // the same claim and this is free.
    runMigrations(db);
    expect(fingerprint(db)).toEqual(before);
  });

  it('records the current schema version', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    const v = db.prepare('SELECT version FROM schema_version').get() as { version: number };
    expect(v.version).toBeGreaterThan(0);
  });

  it('cascades pane deletion when tab is deleted', () => {
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runMigrations(db);
    db.prepare(
      'INSERT INTO workspaces (id, slug, name, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run('w1', 'wslug1aa', 'W', 0, 0, 0);
    db.prepare(
      'INSERT INTO tabs (id, slug, name, layout, workspace_id, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run('t1', 'tslug1aa', 'T', '"p1"', 'w1', 0, 0, 0);
    db.prepare('INSERT INTO panes (id, tab_id, shell, cwd, created_at) VALUES (?, ?, ?, ?, ?)').run(
      'p1',
      't1',
      '/bin/sh',
      '/tmp',
      0,
    );
    db.prepare("DELETE FROM tabs WHERE id = 't1'").run();
    const remaining = db.prepare('SELECT count(*) as c FROM panes').get() as { c: number };
    expect(remaining.c).toBe(0);
  });

  it('cascades tab deletion when workspace is deleted', () => {
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runMigrations(db);
    db.prepare(
      'INSERT INTO workspaces (id, slug, name, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run('w1', 'wslug1aa', 'W', 0, 0, 0);
    db.prepare(
      'INSERT INTO tabs (id, slug, name, layout, workspace_id, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run('t1', 'tslug1aa', 'T', '""', 'w1', 0, 0, 0);
    db.prepare("DELETE FROM workspaces WHERE id = 'w1'").run();
    const remaining = db.prepare('SELECT count(*) as c FROM tabs').get() as { c: number };
    expect(remaining.c).toBe(0);
  });
});

describe('migrations v19 — globals KV + hidden workspaces', () => {
  it('creates the globals table with key/value semantics', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    db.prepare("INSERT INTO globals (key, value) VALUES ('ceo_pane_id', 'p1')").run();
    const row = db.prepare("SELECT value FROM globals WHERE key = 'ceo_pane_id'").get() as {
      value: string;
    };
    expect(row.value).toBe('p1');
    // key is the primary key — a second insert of the same key must fail.
    expect(() =>
      db.prepare("INSERT INTO globals (key, value) VALUES ('ceo_pane_id', 'p2')").run(),
    ).toThrow();
  });

  it('adds workspaces.hidden defaulting to 0', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    db.prepare(
      `INSERT INTO workspaces (id, slug, name, position, created_at, updated_at)
       VALUES ('w1', 'w', 'w', 0, 0, 0)`,
    ).run();
    const row = db.prepare('SELECT hidden FROM workspaces WHERE id = ?').get('w1') as {
      hidden: number;
    };
    expect(row.hidden).toBe(0);
  });
});

describe('migrations v6 — url panes', () => {
  it('adds kind defaulting to shell and a nullable url column', () => {
    const db = new Database(':memory:');
    // better-sqlite3 enables FKs by default; disable so we can test the
    // pane row in isolation without inserting prereq workspace/tab rows.
    db.pragma('foreign_keys = OFF');
    runMigrations(db);
    // Insert a row using the legacy shape (no kind/url). The default
    // should fill kind=shell.
    db.prepare(
      `INSERT INTO panes (id, tab_id, shell, startup_cmd, cwd, env, created_at)
       VALUES ('p1', 't1', '/bin/zsh', null, '/tmp', null, 0)`,
    ).run();
    const row = db.prepare('SELECT kind, url FROM panes WHERE id = ?').get('p1') as {
      kind: string;
      url: string | null;
    };
    expect(row.kind).toBe('shell');
    expect(row.url).toBeNull();
  });

  it('allows kind=url with a url and null shell/cwd', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    // Required: tabs row first because of FK; same for workspace.
    db.prepare(
      `INSERT INTO workspaces (id, slug, name, position, created_at, updated_at)
       VALUES ('w1', 'w', 'w', 0, 0, 0)`,
    ).run();
    db.prepare(
      `INSERT INTO tabs (id, slug, name, layout, workspace_id, position, created_at, updated_at)
       VALUES ('t1', 't', 't', '', 'w1', 0, 0, 0)`,
    ).run();
    db.prepare(
      `INSERT INTO panes (id, tab_id, kind, url, shell, cwd, created_at)
       VALUES ('p2', 't1', 'url', 'https://example.com', null, null, 0)`,
    ).run();
    const row = db.prepare('SELECT kind, url, shell, cwd FROM panes WHERE id = ?').get('p2') as {
      kind: string;
      url: string;
      shell: string | null;
      cwd: string | null;
    };
    expect(row).toEqual({
      kind: 'url',
      url: 'https://example.com',
      shell: null,
      cwd: null,
    });
  });

  it('v20: session_history exists, keyed by sid, with no pane FK', () => {
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runMigrations(db);
    // Insert with a pane_id that references no pane — must NOT be rejected:
    // history has to survive pane deletion, so there is deliberately no FK.
    db.prepare(
      `INSERT INTO session_history (sid, pane_id, assistant, cwd, first_seen, last_seen)
       VALUES ('sid-1', 'ghost-pane', 'claude', '/tmp', 1, 2)`,
    ).run();
    const row = db.prepare('SELECT * FROM session_history WHERE sid = ?').get('sid-1') as {
      sid: string;
      pane_id: string;
    };
    expect(row.pane_id).toBe('ghost-pane');
    // sid is the primary key: a second insert of the same sid conflicts.
    expect(() => db.prepare('INSERT INTO session_history (sid) VALUES (?)').run('sid-1')).toThrow();
  });
});

describe('migrations v21 — agent modes + the living sidebar', () => {
  it('adds panes.mode defaulting to deep (= exactly the pre-migration behavior)', () => {
    const db = new Database(':memory:');
    db.pragma('foreign_keys = OFF');
    // Stopped AT v21: this is about the column v21 created, in v21's
    // vocabulary. v26 renamed those values (see its own block below), and
    // running past it here would be testing two steps at once.
    runMigrations(db, { upTo: 21 });
    // Insert with the PRE-v21 column set — a row written by old code must
    // still land on 'deep' rather than NULL or 'do'.
    db.prepare(
      `INSERT INTO panes (id, tab_id, shell, startup_cmd, cwd, env, created_at)
       VALUES ('p1', 't1', '/bin/zsh', 'muxpad agent', '/tmp', null, 0)`,
    ).run();
    const row = db.prepare('SELECT mode FROM panes WHERE id = ?').get('p1') as { mode: string };
    expect(row.mode).toBe('deep');
  });

  it('adds tabs.pinned defaulting to 0 and tabs.last_activity_at nullable (no backfill)', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    db.prepare(
      `INSERT INTO workspaces (id, slug, name, position, created_at, updated_at)
       VALUES ('w1', 'w', 'w', 0, 0, 0)`,
    ).run();
    // Pre-v21 insert shape: no pinned, no last_activity_at.
    db.prepare(
      `INSERT INTO tabs (id, slug, name, layout, workspace_id, position, created_at, updated_at)
       VALUES ('t1', 't', 't', '""', 'w1', 0, 111, 111)`,
    ).run();
    const row = db.prepare('SELECT pinned, last_activity_at FROM tabs WHERE id = ?').get('t1') as {
      pinned: number;
      last_activity_at: number | null;
    };
    expect(row.pinned).toBe(0);
    // Deliberately NOT backfilled from created_at: "never observed" is a
    // real state and must stay distinguishable (it sorts last).
    expect(row.last_activity_at).toBeNull();
  });

  it('upgrades a REAL populated v20 database to v21 without data loss', () => {
    // A genuine v20 → v21 upgrade. This test used to run every migration
    // first and then insert rows, so it exercised a v21 database pretending
    // to be old — it could not have caught a broken v21 step at all. `upTo`
    // stops the walk at 20, so the rows below really are written against the
    // pre-v21 schema, and the second runMigrations is the upgrade under test.
    const db = new Database(':memory:');
    runMigrations(db, { upTo: 20 });
    expect(
      (
        db.prepare('SELECT version FROM schema_version ORDER BY version DESC LIMIT 1').get() as {
          version: number;
        }
      ).version,
    ).toBe(20);
    // The v21 columns must genuinely not exist yet, or the "upgrade" is fake.
    const colsBefore = (db.prepare('PRAGMA table_info(tabs)').all() as { name: string }[]).map(
      (c) => c.name,
    );
    expect(colsBefore).not.toContain('pinned');
    expect(colsBefore).not.toContain('last_activity_at');
    expect(
      (db.prepare('PRAGMA table_info(panes)').all() as { name: string }[]).map((c) => c.name),
    ).not.toContain('mode');

    db.prepare(
      `INSERT INTO workspaces (id, slug, name, position, created_at, updated_at)
       VALUES ('w1', 'w', 'w', 0, 0, 0)`,
    ).run();
    db.prepare(
      `INSERT INTO tabs (id, slug, name, layout, workspace_id, position, created_at, updated_at)
       VALUES ('t1', 'tslug', 'My Tab', '"p1"', 'w1', 3, 5, 6)`,
    ).run();
    db.prepare(
      `INSERT INTO panes (id, tab_id, shell, startup_cmd, cwd, created_at)
       VALUES ('p1', 't1', '/bin/zsh', 'muxpad agent', '/tmp', 7)`,
    ).run();

    runMigrations(db); // the upgrade

    const tab = db.prepare('SELECT * FROM tabs WHERE id = ?').get('t1') as Record<string, unknown>;
    expect(tab.name).toBe('My Tab');
    expect(tab.slug).toBe('tslug');
    // NOT 3 any more: v59 rewrites every workspace's positions once, dense
    // from 0, so the sidebar stops reading oldest-first. The row is the only
    // one in `w1`, so it lands at 0. That is a later step doing its job, not
    // data lost in this one — everything else here is still verbatim.
    expect(tab.position).toBe(0);
    // Defaults land on the pre-existing row: pinned 0 (auto-sorted block),
    // last_activity_at NULL (never observed — deliberately not backfilled).
    expect(tab.pinned).toBe(0);
    expect(tab.last_activity_at).toBeNull();
    const pane = db.prepare('SELECT * FROM panes WHERE id = ?').get('p1') as Record<
      string,
      unknown
    >;
    expect(pane.startup_cmd).toBe('muxpad agent');
    // v21 gave it 'deep'; v26 renamed that to 'agent' and left the bare
    // command alone — Agent mode is still the absence of the flag, so this
    // pane's behaviour is unchanged across BOTH steps.
    expect(pane.mode).toBe('agent');
    expect(pane.startup_cmd).toBe('muxpad agent');

    // Idempotent: re-running on the now-current DB changes nothing.
    runMigrations(db);
    expect(db.prepare('SELECT * FROM tabs WHERE id = ?').get('t1')).toEqual(tab);
  });

  it('upgrades a REAL populated v21 database to v22, adding the cron tables', () => {
    // A genuine v21 → v22 upgrade: rows are written against the pre-cron
    // schema, and the second runMigrations is the step under test.
    const db = new Database(':memory:');
    runMigrations(db, { upTo: 21 });
    const tables = () =>
      (
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as {
          name: string;
        }[]
      ).map((t) => t.name);
    expect(tables()).not.toContain('crons');

    db.prepare(
      `INSERT INTO workspaces (id, slug, name, position, created_at, updated_at)
       VALUES ('w1', 'w', 'W', 0, 1, 1)`,
    ).run();
    db.prepare(
      `INSERT INTO tabs (id, slug, name, layout, workspace_id, position, created_at, updated_at)
       VALUES ('t1', 't', 'T', '""', 'w1', 0, 1, 1)`,
    ).run();
    db.prepare(
      `INSERT INTO panes (id, tab_id, kind, shell, startup_cmd, cwd, created_at)
       VALUES ('p1', 't1', 'shell', '/bin/zsh', 'muxpad agent', '/tmp', 1)`,
    ).run();

    runMigrations(db);
    expect(tables()).toContain('crons');
    expect(tables()).toContain('cron_runs');
    // Existing rows survive untouched.
    expect(db.prepare('SELECT name FROM tabs WHERE id = ?').get('t1')).toEqual({ name: 'T' });

    // A cron can be written and read with the documented defaults.
    db.prepare(
      `INSERT INTO crons (id, name, schedule, tz, prompt, target_kind, target_pane, next_due_at, created_at)
       VALUES ('c1', 'job', '0 9 * * *', 'UTC', 'go', 'pane', 'p1', 999, 1)`,
    ).run();
    const cron = db.prepare('SELECT * FROM crons WHERE id = ?').get('c1') as Record<
      string,
      unknown
    >;
    expect(cron.enabled).toBe(1);
    expect(cron.catchup).toBe('once');
    expect(cron.overlap).toBe('skip');
    expect(cron.on_context).toBe('fire');
    expect(cron.fail_streak).toBe(0);
    expect(cron.jitter_ms).toBe(0);

    // Deliberately NO foreign key on target_pane: deleting the pane must not
    // silently delete the schedule the user wrote (the scheduler disables it,
    // with a push), and the run history has to outlive the pane it ran in.
    db.prepare('DELETE FROM panes WHERE id = ?').run('p1');
    expect(db.prepare('SELECT id FROM crons WHERE id = ?').get('c1')).toEqual({ id: 'c1' });

    // Idempotent.
    runMigrations(db);
    expect(db.prepare('SELECT id FROM crons WHERE id = ?').get('c1')).toEqual({ id: 'c1' });
  });

  it('upgrades a REAL populated v22 database to v23, adding the apps registry', () => {
    const db = new Database(':memory:');
    runMigrations(db, { upTo: 22 });
    const tables = () =>
      (
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as {
          name: string;
        }[]
      ).map((t) => t.name);
    expect(tables()).not.toContain('apps');

    db.prepare(
      `INSERT INTO workspaces (id, slug, name, position, created_at, updated_at)
       VALUES ('w1', 'w', 'W', 0, 1, 1)`,
    ).run();
    db.prepare(
      `INSERT INTO tabs (id, slug, name, layout, workspace_id, position, created_at, updated_at)
       VALUES ('t1', 't', 'T', '""', 'w1', 0, 1, 1)`,
    ).run();
    db.prepare(
      `INSERT INTO panes (id, tab_id, kind, shell, startup_cmd, cwd, created_at)
       VALUES ('p1', 't1', 'shell', '/bin/zsh', 'muxpad serve --url http://127.0.0.1:1 -- ./start', '/tmp', 1)`,
    ).run();

    runMigrations(db);
    expect(tables()).toContain('apps');
    // Existing rows survive untouched.
    expect(db.prepare('SELECT name FROM tabs WHERE id = ?').get('t1')).toEqual({ name: 'T' });

    db.prepare(
      `INSERT INTO apps (id, slug, name, cwd, command, url, pane_id, created_at, updated_at)
       VALUES ('a1', 'notes', 'Notes', '/tmp', './start', 'http://127.0.0.1:1', 'p1', 1, 1)`,
    ).run();
    const app = db.prepare('SELECT * FROM apps WHERE id = ?').get('a1') as Record<string, unknown>;
    expect(app.enabled).toBe(1);
    expect(app.autostart).toBe(1);

    // The slug is unique…
    expect(() =>
      db
        .prepare(
          `INSERT INTO apps (id, slug, name, cwd, command, url, created_at, updated_at)
           VALUES ('a2', 'notes', 'Dup', '/tmp', './start', 'http://127.0.0.1:2', 1, 1)`,
        )
        .run(),
    ).toThrow();
    // …and so is a NON-NULL pane_id (two apps must never claim one pty)…
    expect(() =>
      db
        .prepare(
          `INSERT INTO apps (id, slug, name, cwd, command, url, pane_id, created_at, updated_at)
           VALUES ('a3', 'other', 'Other', '/tmp', './start', 'http://127.0.0.1:3', 'p1', 1, 1)`,
        )
        .run(),
    ).toThrow();
    // …while any number of apps may sit unmaterialised.
    for (const [id, slug] of [
      ['a4', 'four'],
      ['a5', 'five'],
    ]) {
      db.prepare(
        `INSERT INTO apps (id, slug, name, cwd, command, url, created_at, updated_at)
         VALUES (?, ?, 'X', '/tmp', './start', 'http://127.0.0.1:9', 1, 1)`,
      ).run(id, slug);
    }
    expect(db.prepare('SELECT COUNT(*) AS n FROM apps').get()).toEqual({ n: 3 });

    // Deliberately NO foreign key on pane_id: losing the pty must not silently
    // delete the app DEFINITION — the reconciler rebuilds the pane instead.
    db.prepare('DELETE FROM panes WHERE id = ?').run('p1');
    expect(db.prepare('SELECT id FROM apps WHERE id = ?').get('a1')).toEqual({ id: 'a1' });

    // Idempotent.
    runMigrations(db);
    expect(db.prepare('SELECT id FROM apps WHERE id = ?').get('a1')).toEqual({ id: 'a1' });
  });

  it('creates the chat_actions table, cascading from its pane', () => {
    // A card has no meaning without the conversation it belongs to, and the
    // FK is what makes a `deleteForPane` call at every pane-delete site
    // unnecessary — the one that gets missed leaves rows nothing reads.
    const db = new Database(':memory:');
    runMigrations(db);
    const sql = (
      db
        .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='chat_actions'")
        .get() as { sql: string } | undefined
    )?.sql;
    expect(sql).toMatch(/REFERENCES panes\(id\) ON DELETE CASCADE/);
    db.close();
  });

  /**
   * 57 — which chat registered an app.
   *
   * Only apps. An artifact's origin is already recorded as the `publish:<slug>`
   * chat action written when it was published, so a column for it would have
   * been a second copy — and it could not have lived in the slug directory,
   * which is served to the open internet.
   */
  describe('57 — app provenance', () => {
    it('adds origin_tab to apps, nullable, with existing rows left alone', () => {
      const db = new Database(':memory:');
      runMigrations(db, { upTo: 56 });
      db.prepare(
        `INSERT INTO apps (id, slug, name, cwd, command, url, autostart, enabled, pane_id,
           created_at, updated_at)
         VALUES ('a1','notes','Notes','/n','./s','http://x',0,1,NULL,1,1)`,
      ).run();
      runMigrations(db);
      const row = db.prepare('SELECT * FROM apps WHERE id = ?').get('a1') as {
        origin_tab: string | null;
      };
      // NOT backfilled. An origin guessed from a timestamp is a wrong chat
      // stated confidently.
      expect(row.origin_tab).toBeNull();
    });

    it('is idempotent — re-running finds the column already there', () => {
      const db = new Database(':memory:');
      runMigrations(db);
      expect(() => runMigrations(db)).not.toThrow();
    });
  });

  it('65 — sweeps the cards for reads, and spares every other integration', () => {
    const db = new Database(':memory:');
    runMigrations(db, { upTo: 64 });
    db.prepare(
      'INSERT INTO workspaces (id, slug, name, position, created_at, updated_at) VALUES (?,?,?,?,?,?)',
    ).run('w1', 'wslug65a', 'W', 0, 0, 0);
    db.prepare(
      'INSERT INTO tabs (id, slug, name, layout, workspace_id, position, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)',
    ).run('t1', 'tslug65a', 'T', '"p1"', 'w1', 0, 0, 0);
    db.prepare('INSERT INTO panes (id, tab_id, shell, cwd, created_at) VALUES (?,?,?,?,?)').run(
      'p1',
      't1',
      '/bin/sh',
      '/tmp',
      0,
    );
    const row = (id: string, kind: string, at: number) =>
      `('${id}', 'p1', ${at}, '${kind}', 'x', 'sent')`;
    db.exec(
      `INSERT INTO chat_actions (id, pane_id, at, kind, title, state) VALUES ${[
        row('a', 'slack.post', 1),
        row('b', 'slack.thread', 2),
        row('c', 'msgvault.search', 3),
        row('d', 'msgvault.draft-compose', 4),
        // The most common card there is, and NOT a slack/msgvault kind: a
        // blanket "not in the kept list" delete would have taken it.
        row('e', 'publish.artifact', 5),
        // Nor does it touch an integration added after this was written.
        row('f', 'whatsapp.send', 6),
      ].join(',')}`,
    );
    runMigrations(db);
    const left = (
      db.prepare('SELECT kind FROM chat_actions ORDER BY at').all() as { kind: string }[]
    ).map((r) => r.kind);
    expect(left).toEqual([
      'slack.post',
      'msgvault.draft-compose',
      'publish.artifact',
      'whatsapp.send',
    ]);
  });

  it('records the latest schema version', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    const v = db
      .prepare('SELECT version FROM schema_version ORDER BY version DESC LIMIT 1')
      .get() as { version: number };
    expect(v.version).toBe(LATEST_SCHEMA_VERSION);
    // Bumped with the migration that adds it, deliberately: a number that
    // tracks the list automatically would make this assertion say nothing.
    expect(LATEST_SCHEMA_VERSION).toBe(65);
  });

  /**
   * 43 — per-workspace instructions, and Slack as a capability.
   *
   * `slack` MUST default to 0 for rows that already exist. Every workspace on
   * every machine predates this column, and a capability column that backfilled
   * to "on" would hand the company Slack to the personal workspace of every
   * install at once. The default is the whole security property.
   */
  it('adds workspace instructions and a Slack capability that defaults OFF', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    db.prepare(
      "INSERT INTO workspaces (id, name, slug, position, created_at, updated_at) VALUES ('w1','W','w',0,0,0)",
    ).run();
    const row = db.prepare('SELECT instructions, slack FROM workspaces WHERE id = ?').get('w1') as {
      instructions: string | null;
      slack: number;
    };
    expect(row.instructions).toBeNull();
    expect(row.slack).toBe(0);

    // Idempotent — ALTER TABLE on an existing column throws, so re-running has
    // to be guarded, and this is the assertion that it is.
    runMigrations(db);
    expect(
      (db.prepare('SELECT slack FROM workspaces WHERE id = ?').get('w1') as { slack: number })
        .slack,
    ).toBe(0);
  });
});

describe("migrations v24 — the nav row's second line", () => {
  const seedTab = (db: Database.Database) => {
    db.prepare(
      `INSERT INTO workspaces (id, slug, name, position, created_at, updated_at)
       VALUES ('w1', 'w-one', 'W', 0, 1, 1)`,
    ).run();
    db.prepare(
      `INSERT INTO tabs (id, slug, name, layout, workspace_id, position, created_at, updated_at)
       VALUES ('t1', 't-one', 'agent', 'p1', 'w1', 0, 1, 1)`,
    ).run();
  };

  it('adds the three columns with the right nullability', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    seedTab(db);
    const row = db.prepare('SELECT headline, headline_at, name_sticky FROM tabs').get() as {
      headline: string | null;
      headline_at: number | null;
      name_sticky: number;
    };
    // headline and its clock are NULLABLE with no backfill: "never summarised"
    // is a real, permanent state for any tab without an agent session, and an
    // empty string would be the different (and false) claim that we tried.
    expect(row.headline).toBeNull();
    expect(row.headline_at).toBeNull();
    // name_sticky backfills to 0 — the safe direction. A tab wrongly marked
    // not-sticky is re-stickied by renaming it once; a tab wrongly marked
    // sticky could never be auto-named again.
    expect(row.name_sticky).toBe(0);
  });

  it('backfills EXISTING tabs rather than failing on the NOT NULL default', () => {
    // Migrate to v23, write a tab the old way, then take the last step —
    // the case a real upgrade actually hits.
    const db = new Database(':memory:');
    runMigrations(db, { upTo: 23 });
    seedTab(db);
    runMigrations(db);
    expect(db.prepare('SELECT name_sticky FROM tabs WHERE id = ?').get('t1')).toEqual({
      name_sticky: 0,
    });
  });

  it('is idempotent', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    seedTab(db);
    db.prepare('UPDATE tabs SET headline = ?, name_sticky = 1 WHERE id = ?').run('a line', 't1');
    runMigrations(db);
    expect(db.prepare('SELECT headline, name_sticky FROM tabs WHERE id = ?').get('t1')).toEqual({
      headline: 'a line',
      name_sticky: 1,
    });
  });
});

describe('migrations v25 — content-derived tab icons', () => {
  const seedTab = (db: Database.Database, icon: string | null = null) => {
    db.prepare(
      `INSERT INTO workspaces (id, slug, name, position, created_at, updated_at)
       VALUES ('w1', 'w-one', 'W', 0, 1, 1)`,
    ).run();
    db.prepare(
      `INSERT INTO tabs (id, slug, name, icon, layout, workspace_id, position, created_at, updated_at)
       VALUES ('t1', 't-one', 'agent', ?, 'p1', 'w1', 0, 1, 1)`,
    ).run(icon);
  };

  it('adds the two columns with the right nullability', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    seedTab(db, '🚀');
    const row = db.prepare('SELECT icon, icon_sticky, icon_at FROM tabs').get() as {
      icon: string | null;
      icon_sticky: number;
      icon_at: number | null;
    };
    // icon_sticky backfills to 0, the SAFE direction and the same argument
    // migration 24 made for name_sticky: a row wrongly left not-sticky is
    // repaired by picking an icon once, a row wrongly marked sticky can never
    // be given a meaningful one again.
    expect(row.icon_sticky).toBe(0);
    // icon_at is nullable with no backfill, because "this glyph did not come
    // from the generator" is a real state — and for every pre-existing row it
    // is the true one.
    expect(row.icon_at).toBeNull();
    // The migration itself does not touch the icon. Clearing the unclaimed
    // ones is the one-time backfill's job (chat/headline.ts), behind its own
    // globals marker, so it happens once per install rather than once per
    // schema step.
    expect(row.icon).toBe('🚀');
  });

  it('backfills EXISTING tabs rather than failing on the NOT NULL default', () => {
    const db = new Database(':memory:');
    runMigrations(db, { upTo: 24 });
    seedTab(db, '🚀');
    runMigrations(db);
    expect(db.prepare('SELECT icon_sticky, icon_at FROM tabs WHERE id = ?').get('t1')).toEqual({
      icon_sticky: 0,
      icon_at: null,
    });
  });

  it('is idempotent', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    seedTab(db, '🚀');
    db.prepare('UPDATE tabs SET icon_sticky = 1, icon_at = 99 WHERE id = ?').run('t1');
    runMigrations(db);
    expect(db.prepare('SELECT icon_sticky, icon_at FROM tabs WHERE id = ?').get('t1')).toEqual({
      icon_sticky: 1,
      icon_at: 99,
    });
  });
});

describe('migrations v26 — ⚡ do / 🧠 deep become Chat / Agent', () => {
  /** A v25 database (pre-rename) with one workspace and one tab to hang panes
   *  off. `upTo: 25` is what makes this a real upgrade test rather than a
   *  current-schema DB pretending to be old. */
  function v25(): Database.Database {
    const db = new Database(':memory:');
    runMigrations(db, { upTo: 25 });
    db.prepare(
      `INSERT INTO workspaces (id, slug, name, position, created_at, updated_at)
       VALUES ('w1', 'w', 'w', 0, 0, 0)`,
    ).run();
    db.prepare(
      `INSERT INTO tabs (id, slug, name, layout, workspace_id, position, created_at, updated_at)
       VALUES ('t1', 't', 't', '""', 'w1', 0, 0, 0)`,
    ).run();
    return db;
  }

  function addPane(db: Database.Database, id: string, mode: string, cmd: string | null): void {
    db.prepare(
      `INSERT INTO panes (id, tab_id, shell, startup_cmd, cwd, mode, created_at)
       VALUES (?, 't1', '/bin/zsh', ?, '/tmp', ?, 0)`,
    ).run(id, cmd, mode);
  }

  const paneRow = (db: Database.Database, id: string) =>
    db.prepare('SELECT mode, startup_cmd FROM panes WHERE id = ?').get(id) as {
      mode: string;
      startup_cmd: string | null;
    };

  it('migrates a real `do` row AND its `--mode do` command together', () => {
    // The headline case: the row and the startup command are two halves of
    // one fact, and a migration that moved only one of them would produce a
    // pane that REPORTS Chat and RESPAWNS as Agent.
    const db = v25();
    addPane(db, 'p1', 'do', 'muxpad agent --mode do --resume sid-1');
    runMigrations(db);
    expect(paneRow(db, 'p1')).toEqual({
      mode: 'chat',
      startup_cmd: 'muxpad agent --mode chat --resume sid-1',
    });
  });

  it('migrates a `deep` row and STRIPS its `--mode deep` command', () => {
    // Agent mode is the absence of the flag, so the explicit form converges
    // on the canonical one rather than becoming `--mode agent`.
    const db = v25();
    addPane(db, 'p1', 'deep', 'muxpad agent --mode deep --resume sid-2');
    runMigrations(db);
    expect(paneRow(db, 'p1')).toEqual({
      mode: 'agent',
      startup_cmd: 'muxpad agent --resume sid-2',
    });
  });

  it('leaves a bare `muxpad agent` command byte-identical', () => {
    // Every pane created before modes existed carries this. Its meaning is
    // unchanged by the rename, so the row must not churn.
    const db = v25();
    addPane(db, 'p1', 'deep', 'muxpad agent');
    runMigrations(db);
    expect(paneRow(db, 'p1')).toEqual({ mode: 'agent', startup_cmd: 'muxpad agent' });
  });

  it('keeps the canonical flag order when --backend and --model are present', () => {
    // ws.ts's self-heal rewrite composes `muxpad agent --backend X --mode Y
    // --model Z` and compares it to the stored command to tell a reconnect
    // from a new runner. A migration that reordered the flags would make
    // every hello look like a new runner and re-flip the pane's face.
    const db = v25();
    addPane(db, 'p1', 'do', "muxpad agent --backend codex --mode do --model 'gpt-5.5'");
    runMigrations(db);
    expect(paneRow(db, 'p1').startup_cmd).toBe(
      "muxpad agent --backend codex --mode chat --model 'gpt-5.5'",
    );
  });

  it('leaves a PENDING `muxpad agent --pick` command alone (row still migrates)', () => {
    // Four call sites compare that literal verbatim; inserting a flag wedges
    // the harness picker. The mode lives on the row until one is chosen.
    const db = v25();
    addPane(db, 'p1', 'do', 'muxpad agent --pick');
    runMigrations(db);
    expect(paneRow(db, 'p1')).toEqual({ mode: 'chat', startup_cmd: 'muxpad agent --pick' });
  });

  it('lands every unrecognised value on the baseline — never on one the schema rejects', () => {
    // NOT NULL since v21 (which backfilled), so a literal NULL is
    // unreachable here — the migration still guards it, because the cost of
    // the guard is a clause and the cost of being wrong is a pane that reads
    // as a value the schema rejects.
    const db = v25();
    addPane(db, 'p-junk', 'turbo', null);
    addPane(db, 'p-empty', '', null);
    runMigrations(db);
    for (const id of ['p-junk', 'p-empty']) {
      // 'agent' = nothing injected. The only honest reading of "no mode
      // recorded" — claiming Chat would assert a contract nobody applied.
      expect(paneRow(db, id).mode).toBe('agent');
    }
    const modes = (db.prepare('SELECT DISTINCT mode FROM panes').all() as { mode: string }[]).map(
      (r) => r.mode,
    );
    expect(modes.every((m) => m === 'chat' || m === 'agent')).toBe(true);
  });

  it('leaves a NON-agent pane’s startup command untouched', () => {
    const db = v25();
    addPane(db, 'p1', 'deep', 'npm run dev -- --mode deep');
    runMigrations(db);
    expect(paneRow(db, 'p1').startup_cmd).toBe('npm run dev -- --mode deep');
  });

  it('is idempotent', () => {
    const db = v25();
    addPane(db, 'p1', 'do', 'muxpad agent --mode do');
    runMigrations(db);
    const once = paneRow(db, 'p1');
    runMigrations(db);
    expect(paneRow(db, 'p1')).toEqual(once);
  });

  it('does NOT rewrite crons.mode — those rows are read through a coercion', () => {
    // A user's schedule is theirs; the column is free text read at fire time
    // and a stored 'do' still means Chat. Rewriting it would buy nothing and
    // touch rows the rename has no business touching.
    const db = v25();
    db.prepare(
      `INSERT INTO crons (id, name, schedule, tz, prompt, target_kind, mode, next_due_at,
                          jitter_ms, created_at)
       VALUES ('c1', 'c', '0 9 * * *', 'UTC', 'p', 'new-tab', 'do', 0, 0, 0)`,
    ).run();
    runMigrations(db);
    expect(
      (db.prepare("SELECT mode FROM crons WHERE id = 'c1'").get() as { mode: string }).mode,
    ).toBe('do');
  });
});

describe('migrations v27 — the chat clock and the spawn link', () => {
  /** A v26-era database (before clocks) with one workspace and one tab. */
  function v26(): Database.Database {
    const db = new Database(':memory:');
    runMigrations(db, { upTo: 26 });
    db.prepare(
      'INSERT INTO workspaces (id, slug, name, position, created_at, updated_at) VALUES (?,?,?,?,?,?)',
    ).run('w1', 'wslug1aa', 'W', 0, 1, 1);
    return db;
  }

  function addTab(db: Database.Database, id: string, lastActivityAt: number | null): void {
    db.prepare(
      `INSERT INTO tabs (id, slug, name, layout, workspace_id, position, created_at, updated_at,
                         last_activity_at)
       VALUES (?, ?, ?, '""', 'w1', 0, 1, 1, ?)`,
    ).run(id, `s-${id}`, id, lastActivityAt);
  }

  function clockOf(db: Database.Database, id: string): number | null {
    return (
      db.prepare('SELECT clock_started_at FROM tabs WHERE id = ?').get(id) as {
        clock_started_at: number | null;
      }
    ).clock_started_at;
  }

  /**
   * `n` ULID-shaped ids sharing ONE timestamp prefix — worse than a real
   * install, where tabs were created over months and the prefixes differ. Ids
   * minted in one burst differ only in the trailing 16 random characters, and
   * those are the ids a spread that only looked at the front would bucket
   * together.
   */
  function realisticTabIds(n: number): string[] {
    const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
    return Array.from({ length: n }, (_, i) => {
      let s = Math.imul(i + 1, 2654435761) >>> 0;
      let suffix = '';
      for (let c = 0; c < 16; c++) {
        s = (Math.imul(s, 1103515245) + 12345) >>> 0;
        suffix += alphabet[s >>> 27]; // the TOP bits — an LCG's low bits cycle
      }
      return `01JQK7XY0A${suffix}`;
    });
  }

  it('starts EVERY existing tab fresh at boot, not from its last activity', () => {
    // The decision this test exists to pin down. Backfilling from
    // `last_activity_at` was explicitly rejected: `stale` below has not been
    // touched in a month, so that reading would have shipped it already
    // expired — and roughly half a real sidebar with it, collapsed into a
    // `done` group on the very first render.
    const db = v26();
    const monthAgo = Date.now() - 30 * 86_400_000;
    addTab(db, 'stale', monthAgo);
    addTab(db, 'fresh', Date.now());
    addTab(db, 'never', null); // never observed at all — no timestamp to inherit
    const before = Date.now();
    runMigrations(db);

    for (const id of ['stale', 'fresh', 'never']) {
      const clock = clockOf(db, id);
      expect(clock, `${id} got a clock`).not.toBeNull();
      // At or after boot — never before it. The stagger moves clocks LATER, so
      // this bound is the day-one guarantee itself and not an approximation of
      // it: no tab can reach four days sooner than a tab stamped at boot.
      expect(clock).toBeGreaterThanOrEqual(before);
      expect(clock).toBeLessThan(before + CHAT_STAGGER_MS);
    }
    expect(clockOf(db, 'stale')).not.toBe(monthAgo);
    // `stale` and `fresh` are a month apart in activity and must land in the
    // same window regardless — the spread reads the id, nothing else.
    expect(clockOf(db, 'stale')).not.toBe(clockOf(db, 'fresh'));
  });

  it('spreads the backfilled clocks over days instead of expiring them together', () => {
    // F1, the day-four cliff. One `Date.now()` for every row means every row
    // expires in the same minute: the sidebar does not thin on the fourth
    // morning, it empties, and the sweeper emits one `tab.updated` per row in
    // a single tick — each costing every connected client a full workspace
    // walk. Revert `apply` to one shared stamp and this fails on both counts.
    const db = v26();
    const ids = realisticTabIds(90);
    for (const id of ids) addTab(db, id, null);
    const before = Date.now();
    runMigrations(db);

    const starts = ids.map((id) => clockOf(db, id) as number);
    const perDay = [0, 1, 2].map(
      (d) =>
        starts.filter((s) => s - before >= d * 86_400_000 && s - before < (d + 1) * 86_400_000)
          .length,
    );
    for (const n of perDay) expect(n, `day ${perDay.indexOf(n)} share`).toBeGreaterThan(90 / 6);

    const perTick = new Map<number, number>();
    for (const s of starts) {
      const tick = Math.floor((s - before) / 60_000); // the sweeper's interval
      perTick.set(tick, (perTick.get(tick) ?? 0) + 1);
    }
    expect(Math.max(...perTick.values())).toBeLessThanOrEqual(2);
  });

  it('gives a tab the same OFFSET whenever the backfill runs, so a restore does not re-deal', () => {
    // The offset is derived from the id, not randomised. Restore a pre-v27
    // backup a week later and the migration runs again: it has to hand every
    // surviving chat back the same position in the queue, not a fresh draw
    // that moves a death date the user has been watching count down.
    const id = '01JQK7XY0AVVVVVVVVVVVVVVVV';
    const offsetAt = (boot: number): number => {
      const db = v26();
      addTab(db, id, null);
      vi.spyOn(Date, 'now').mockReturnValue(boot);
      try {
        runMigrations(db);
        return (clockOf(db, id) as number) - boot;
      } finally {
        vi.restoreAllMocks();
      }
    };
    expect(offsetAt(1_800_000_000_000)).toBe(offsetAt(1_800_000_000_000 + 7 * 86_400_000));
  });

  it('adds spawned_by as a nullable column with no parent by default', () => {
    const db = v26();
    addTab(db, 't1', null);
    runMigrations(db);
    expect(
      (
        db.prepare('SELECT spawned_by FROM tabs WHERE id = ?').get('t1') as {
          spawned_by: string | null;
        }
      ).spawned_by,
    ).toBeNull();
  });

  it('does NOT cascade-delete a child when its parent tab is deleted', () => {
    // No foreign key, deliberately: nothing in this model is deleted by a
    // clock, so a child has to outlive its parent's manual deletion rather
    // than vanish with it. The child becomes a root with its own clock.
    const db = v26();
    addTab(db, 'parent', null);
    addTab(db, 'child', null);
    runMigrations(db);
    db.pragma('foreign_keys = ON');
    db.prepare('UPDATE tabs SET spawned_by = ? WHERE id = ?').run('parent', 'child');
    db.prepare('DELETE FROM tabs WHERE id = ?').run('parent');
    const child = db.prepare('SELECT id, spawned_by FROM tabs WHERE id = ?').get('child');
    expect(child).toEqual({ id: 'child', spawned_by: 'parent' });
    expect(db.pragma('foreign_key_check')).toEqual([]);
  });

  it('never re-stamps a clock the user has since reset', () => {
    // The version guard already stops a second pass; this pins the backfill
    // itself as safe to re-run, which is one restore-from-backup away from
    // mattering.
    const db = v26();
    addTab(db, 't1', null);
    runMigrations(db);
    const reset = Date.now() + 5_000;
    db.prepare('UPDATE tabs SET clock_started_at = ? WHERE id = ?').run(reset, 't1');
    runMigrations(db);
    expect(clockOf(db, 't1')).toBe(reset);
  });
});

describe('migrations v28 — retirement', () => {
  function v27(): Database.Database {
    const db = new Database(':memory:');
    runMigrations(db, { upTo: 27 });
    db.prepare(
      'INSERT INTO workspaces (id, slug, name, position, created_at, updated_at) VALUES (?,?,?,?,?,?)',
    ).run('w1', 'wslug1aa', 'W', 0, 1, 1);
    db.prepare(
      `INSERT INTO tabs (id, slug, name, layout, workspace_id, position, created_at, updated_at)
       VALUES ('t1', 's1', 'T', '""', 'w1', 0, 1, 1)`,
    ).run();
    return db;
  }

  it('leaves every existing tab LIVE — nothing retires retroactively', () => {
    // Including the 41 agents that motivated the column. They decay on the
    // v27 clock like everything else; any sub-chat among them retires the
    // next time it finishes a turn.
    const db = v27();
    runMigrations(db);
    expect(
      db.prepare('SELECT retired_at, retired_reason FROM tabs WHERE id = ?').get('t1'),
    ).toEqual({ retired_at: null, retired_reason: null });
  });

  it('stores the reason alongside the stamp', () => {
    const db = v27();
    runMigrations(db);
    db.prepare('UPDATE tabs SET retired_at = ?, retired_reason = ? WHERE id = ?').run(
      5_000,
      'delivered',
      't1',
    );
    expect(
      db.prepare('SELECT retired_at, retired_reason FROM tabs WHERE id = ?').get('t1'),
    ).toEqual({ retired_at: 5_000, retired_reason: 'delivered' });
  });
});

describe('migrations v29 — the spawn report', () => {
  /** A v28 database — retirement exists, the report does not. */
  function v28(): Database.Database {
    const db = new Database(':memory:');
    runMigrations(db, { upTo: 28 });
    db.prepare(
      'INSERT INTO workspaces (id, slug, name, position, created_at, updated_at) VALUES (?,?,?,?,?,?)',
    ).run('w1', 'wslug1aa', 'W', 0, 1, 1);
    db.prepare(
      `INSERT INTO tabs (id, slug, name, layout, workspace_id, position, created_at, updated_at)
       VALUES ('t1', 's1', 'T', '""', 'w1', 0, 1, 1)`,
    ).run();
    return db;
  }

  it('adds the three columns with nothing in them', () => {
    // No backfill, and there cannot be one: a report is READ OFF a transcript
    // at the moment a child finishes, and no existing child is finishing now.
    // An absent report is the correct state for every row that predates it.
    const db = v28();
    runMigrations(db);
    expect(
      db
        .prepare('SELECT spawn_report, spawn_report_at, spawn_report_state FROM tabs WHERE id = ?')
        .get('t1'),
    ).toEqual({ spawn_report: null, spawn_report_at: null, spawn_report_state: null });
  });

  it('keeps the attempt clock and the text in separate columns', () => {
    // `spawn_report_at` is a rate limiter AND the report entry's place in the
    // parent's log, so it is stamped on a FAILED attempt too — with no text
    // and no state. The pair (at, state=NULL) is "we tried and got nothing
    // usable", which must be representable.
    const db = v28();
    runMigrations(db);
    db.prepare('UPDATE tabs SET spawn_report_at = ? WHERE id = ?').run(7_000, 't1');
    expect(
      db
        .prepare('SELECT spawn_report, spawn_report_at, spawn_report_state FROM tabs WHERE id = ?')
        .get('t1'),
    ).toEqual({ spawn_report: null, spawn_report_at: 7_000, spawn_report_state: null });
  });
});

describe('migrations v30 — what the worker was asked', () => {
  function v29(): Database.Database {
    const db = new Database(':memory:');
    runMigrations(db, { upTo: 29 });
    db.prepare(
      'INSERT INTO workspaces (id, slug, name, position, created_at, updated_at) VALUES (?,?,?,?,?,?)',
    ).run('w1', 'wslug1aa', 'W', 0, 1, 1);
    db.prepare(
      `INSERT INTO tabs (id, slug, name, layout, workspace_id, position, created_at, updated_at)
       VALUES ('t1', 's1', 'status-line', '""', 'w1', 0, 1, 1)`,
    ).run();
    return db;
  }

  it('adds the column empty — a label is read off a first message, and no existing child is sending one', () => {
    const db = v29();
    runMigrations(db);
    expect(db.prepare('SELECT spawn_task FROM tabs WHERE id = ?').get('t1')).toEqual({
      spawn_task: null,
    });
  });

  it('is independent of the report — asked and concluded are two facts', () => {
    const db = v29();
    runMigrations(db);
    db.prepare('UPDATE tabs SET spawn_task = ? WHERE id = ?').run('Move the status line', 't1');
    expect(db.prepare('SELECT spawn_task, spawn_report FROM tabs WHERE id = ?').get('t1')).toEqual({
      spawn_task: 'Move the status line',
      spawn_report: null,
    });
  });
});

describe('migrations v32 — a worker is a sequence of ROUNDS', () => {
  function v31(): Database.Database {
    const db = new Database(':memory:');
    runMigrations(db, { upTo: 31 });
    db.prepare(
      'INSERT INTO workspaces (id, slug, name, position, created_at, updated_at) VALUES (?,?,?,?,?,?)',
    ).run('w1', 'wslug1aa', 'W', 0, 1, 1);
    db.prepare(
      `INSERT INTO tabs (id, slug, name, layout, workspace_id, position, created_at, updated_at)
       VALUES ('t1', 's1', 'card-summary', '""', 'w1', 0, 1, 1)`,
    ).run();
    return db;
  }

  it('holds MANY rounds for one child, which the tab columns structurally cannot', () => {
    // The hole, in one assertion. `created_at` and `retired_at` are one pair per
    // tab: a worker handed five successive jobs has five rounds and the tab can
    // express one. Measured on the real database — `card-summary` had 5 user
    // messages against a single pair of timestamps.
    const db = v31();
    runMigrations(db);
    const ins = db.prepare(
      'INSERT INTO spawn_rounds (id, tab_id, started_at, ended_at) VALUES (?,?,?,?)',
    );
    ins.run('r1', 't1', 100, 200);
    ins.run('r2', 't1', 300, 400);
    ins.run('r3', 't1', 500, null);
    expect(
      db
        .prepare(
          'SELECT started_at, ended_at FROM spawn_rounds WHERE tab_id = ? ORDER BY started_at',
        )
        .all('t1'),
    ).toEqual([
      { started_at: 100, ended_at: 200 },
      { started_at: 300, ended_at: 400 },
      { started_at: 500, ended_at: null },
    ]);
  });

  it('goes with the child when it is deleted — a round of nothing is nothing', () => {
    const db = v31();
    runMigrations(db);
    db.pragma('foreign_keys = ON');
    db.prepare('INSERT INTO spawn_rounds (id, tab_id, started_at) VALUES (?,?,?)').run(
      'r1',
      't1',
      100,
    );
    db.prepare('DELETE FROM tabs WHERE id = ?').run('t1');
    expect(db.prepare('SELECT count(*) AS n FROM spawn_rounds').get()).toEqual({ n: 0 });
  });

  it('adds no rounds to existing children — they are backfilled or they are not', () => {
    const db = v31();
    runMigrations(db);
    expect(db.prepare('SELECT count(*) AS n FROM spawn_rounds').get()).toEqual({ n: 0 });
  });
});

describe('migrations v33 — the user-touch recency key', () => {
  /**
   * A v32-era database — head, minus this migration — with one workspace, so
   * every test below walks the real upgrade path rather than asserting things
   * about a database that was born current.
   */
  function v32(): Database.Database {
    const db = new Database(':memory:');
    runMigrations(db, { upTo: 32 });
    db.prepare(
      'INSERT INTO workspaces (id, slug, name, position, created_at, updated_at) VALUES (?,?,?,?,?,?)',
    ).run('w1', 'wslug1aa', 'W', 0, 1, 1);
    return db;
  }

  function addTab(
    db: Database.Database,
    id: string,
    o: { createdAt: number; clock: number | null; lastActivityAt?: number },
  ): void {
    db.prepare(
      `INSERT INTO tabs (id, slug, name, layout, workspace_id, position, created_at, updated_at,
                         last_activity_at, clock_started_at)
       VALUES (?, ?, ?, '""', 'w1', 0, ?, ?, ?, ?)`,
    ).run(id, `s-${id}`, id, o.createdAt, o.createdAt, o.lastActivityAt ?? null, o.clock);
  }

  function userAt(db: Database.Database, id: string): number | null {
    return (
      db.prepare('SELECT last_user_at FROM tabs WHERE id = ?').get(id) as {
        last_user_at: number | null;
      }
    ).last_user_at;
  }

  /** v27's backfill, replayed: one boot instant, one id-derived offset each. */
  function backfilled(ids: string[], boot: number): Map<string, number> {
    return new Map(ids.map((id) => [id, staggeredClockStart(id, boot)]));
  }

  const DAY = 86_400_000;

  it('discards v27’s SYNTHETIC clocks and keeps the ones a user really set', () => {
    // The whole migration in one case. Six chats carry v27's backfilled clock —
    // `boot + hash(id)`, which says nothing about the user — and two carry a
    // clock a real message reset since. Only the two real ones may survive as a
    // user-touch time; the six must fall back to their own creation.
    const db = v32();
    const boot = Date.now() - 3 * DAY;
    const untouched = ['a', 'b', 'c', 'd', 'e', 'f'];
    const clocks = backfilled(untouched, boot);
    for (const id of untouched) {
      addTab(db, id, { createdAt: boot - 20 * DAY, clock: clocks.get(id) as number });
    }
    const sentAt = Date.now() - 2 * 3_600_000;
    addTab(db, 'messaged', { createdAt: boot - 40 * DAY, clock: sentAt });
    const revivedAt = Date.now() - 20 * 60_000;
    addTab(db, 'revived', { createdAt: boot - 40 * DAY, clock: revivedAt });

    runMigrations(db);

    expect(userAt(db, 'messaged')).toBe(sentAt);
    expect(userAt(db, 'revived')).toBe(revivedAt);
    for (const id of untouched) {
      expect({ id, at: userAt(db, id) }).toEqual({ id, at: boot - 20 * DAY });
    }
  });

  it('never leaves a key in the FUTURE — the defect that made v27 unusable here', () => {
    // 4 of 36 live clocks on the real database were stamped up to ~17h ahead,
    // because the stagger only ever moves a clock LATER. Sorting on a future
    // timestamp puts an untouched chat above everything you actually did, which
    // is strictly worse than the noisy key this column replaces.
    const db = v32();
    const boot = Date.now(); // every offset lands ahead of now
    const ids = ['f1', 'f2', 'f3', 'f4', 'f5'];
    const clocks = backfilled(ids, boot);
    for (const id of ids)
      addTab(db, id, { createdAt: boot - 10 * DAY, clock: clocks.get(id) as number });
    // At least one of them really is in the future, or the test proves nothing.
    expect([...clocks.values()].some((c) => c > boot)).toBe(true);

    runMigrations(db);

    const after = Date.now();
    for (const id of ids) {
      expect({ id, future: (userAt(db, id) as number) > after }).toEqual({ id, future: false });
    }
  });

  it('orders the untouched population by CREATION, never by the id hash', () => {
    // v27's fallback ordering is `hash(id)`, which is arbitrary but stable —
    // so a test that only checked "not in the future" would pass on it. This
    // pins the replacement: an untouched chat ranks by the last thing about it
    // anybody can vouch for, which is when it was made.
    const db = v32();
    const boot = Date.now() - 2 * DAY;
    const ids = ['z1', 'z2', 'z3', 'z4', 'z5', 'z6'];
    const clocks = backfilled(ids, boot);
    // Creation order deliberately OPPOSITE to the hash order, so the two
    // rankings cannot be confused for each other.
    const byHash = [...ids].sort((x, y) => (clocks.get(x) as number) - (clocks.get(y) as number));
    const createdAt = new Map(byHash.map((id, i) => [id, boot - (i + 1) * DAY]));
    for (const id of ids) {
      addTab(db, id, { createdAt: createdAt.get(id) as number, clock: clocks.get(id) as number });
    }

    runMigrations(db);

    const ranked = ids
      .slice()
      .sort((x, y) => (userAt(db, y) as number) - (userAt(db, x) as number));
    expect(ranked).toEqual(byHash);
  });

  it('is not moved by pty output — a chat tailing a log stays where it was', () => {
    // The sentence v27 wrote about the clock, restated for the sort key: this
    // column must be blind to `last_activity_at`, which is bumped by sampled
    // terminal OUTPUT. `tailing` has been noisy for a month and touched never.
    const db = v32();
    const boot = Date.now() - 2 * DAY;
    const clocks = backfilled(['tailing', 'quiet'], boot);
    addTab(db, 'tailing', {
      createdAt: boot - 30 * DAY,
      clock: clocks.get('tailing') as number,
      lastActivityAt: Date.now(),
    });
    addTab(db, 'quiet', {
      createdAt: boot - 10 * DAY,
      clock: clocks.get('quiet') as number,
      lastActivityAt: boot - 10 * DAY,
    });

    runMigrations(db);

    // The quiet chat is the newer one and must rank above the noisy one.
    expect(userAt(db, 'quiet') as number).toBeGreaterThan(userAt(db, 'tailing') as number);
  });

  it('never ranks a chat BEFORE it existed', () => {
    // `created_at` is the floor in both arms. A clock somehow older than the
    // row (a hand-edited database, a restore) must not produce a key that
    // claims the user touched a chat that did not exist yet.
    const db = v32();
    const born = Date.now() - 5 * DAY;
    addTab(db, 'odd', { createdAt: born, clock: born - 30 * DAY });
    addTab(db, 'odd2', { createdAt: born, clock: born - 31 * DAY });
    runMigrations(db);
    expect(userAt(db, 'odd')).toBe(born);
  });

  it('reads every clock as REAL when no backfilled population is left', () => {
    // The degradation that matters on a small or heavily-used install: v27 may
    // have left nothing untouched, in which case there is no mode to find and
    // nothing may be discarded. One row agreeing with itself is not a
    // population — the guard is ≥ 2.
    const db = v32();
    const t1 = Date.now() - 3_600_000;
    const t2 = Date.now() - 7_200_000;
    addTab(db, 'one', { createdAt: Date.now() - 20 * DAY, clock: t1 });
    addTab(db, 'two', { createdAt: Date.now() - 20 * DAY, clock: t2 });
    runMigrations(db);
    expect(userAt(db, 'one')).toBe(t1);
    expect(userAt(db, 'two')).toBe(t2);
  });

  it('survives a row with no clock at all', () => {
    const db = v32();
    const born = Date.now() - 9 * DAY;
    addTab(db, 'clockless', { createdAt: born, clock: null });
    expect(() => runMigrations(db)).not.toThrow();
    expect(userAt(db, 'clockless')).toBe(born);
  });

  it('is idempotent in the real sense — a re-run cannot re-stamp a live key', () => {
    // Same hazard v27 guarded, and the same guard: `IS NULL`. A second pass
    // after the user has sent a message must not drag the key back to the
    // migration's own reading.
    const db = v32();
    const boot = Date.now() - 2 * DAY;
    const clocks = backfilled(['t1', 't2'], boot);
    addTab(db, 't1', { createdAt: boot - 20 * DAY, clock: clocks.get('t1') as number });
    addTab(db, 't2', { createdAt: boot - 20 * DAY, clock: clocks.get('t2') as number });
    runMigrations(db);
    const sent = Date.now() + 5_000;
    db.prepare('UPDATE tabs SET last_user_at = ?, clock_started_at = ? WHERE id = ?').run(
      sent,
      sent,
      't1',
    );
    runMigrations(db);
    expect(userAt(db, 't1')).toBe(sent);
  });
});

describe('migrations v34 — the workers that finished before rounds existed', () => {
  /** A v33 database with a parent and some children, mid-flight and finished. */
  function v33(): Database.Database {
    const db = new Database(':memory:');
    runMigrations(db, { upTo: 33 });
    db.prepare(
      'INSERT INTO workspaces (id, slug, name, position, created_at, updated_at) VALUES (?,?,?,?,?,?)',
    ).run('w1', 'wslug1aa', 'W', 0, 1, 1);
    const tab = db.prepare(
      `INSERT INTO tabs (id, slug, name, layout, workspace_id, position, created_at, updated_at,
                         spawned_by, retired_at, spawn_report, spawn_report_state)
       VALUES (?,?,?,'""','w1',0,?,?,?,?,?,?)`,
    );
    tab.run('parent', 'sp', 'muxpad', 1, 1, null, null, null, null);
    tab.run('done1', 's1', 'slack-land', 100, 100, 'parent', 200, 'Found the rail.', 'ok');
    tab.run('done2', 's2', 'xws-build-2', 300, 300, 'parent', 400, null, null);
    tab.run('live1', 's3', 'still-going', 500, 500, 'parent', null, null, null);
    tab.run('root1', 's4', 'not-a-worker', 600, 600, null, 700, null, null);
    return db;
  }

  const rounds = (db: Database.Database) =>
    db
      .prepare(
        'SELECT tab_id, started_at, ended_at, report, report_state FROM spawn_rounds ORDER BY tab_id',
      )
      .all();

  it('gives every existing child ONE round from what the row already says', () => {
    // Five workers finished before the table landed and left no trace in the
    // conversation at all. `created_at` is when the work was handed over,
    // `retired_at` is when it came back, and `spawn_report` is what it said.
    const db = v33();
    runMigrations(db);
    expect(rounds(db)).toEqual([
      {
        tab_id: 'done1',
        started_at: 100,
        ended_at: 200,
        report: 'Found the rail.',
        report_state: 'ok',
      },
      { tab_id: 'done2', started_at: 300, ended_at: 400, report: null, report_state: null },
      { tab_id: 'live1', started_at: 500, ended_at: null, report: null, report_state: null },
    ]);
  });

  it('A RETIRED CHILD WITH NO REPORT STILL GETS ITS ROUND', () => {
    // "an honest empty card beats no card." `xws-build-2` did real work and the
    // generator produced nothing for it; the round is still the record that it
    // ran and finished.
    const db = v33();
    runMigrations(db);
    const r = rounds(db).find((x) => (x as { tab_id: string }).tab_id === 'done2');
    expect(r).toMatchObject({ ended_at: 400, report: null });
  });

  it('leaves a RUNNING child its round open, not closed at some invented time', () => {
    const db = v33();
    runMigrations(db);
    const r = rounds(db).find((x) => (x as { tab_id: string }).tab_id === 'live1');
    expect(r).toMatchObject({ started_at: 500, ended_at: null });
  });

  it('backfills only CHILDREN — a root chat has no rounds', () => {
    const db = v33();
    runMigrations(db);
    expect(rounds(db).map((r) => (r as { tab_id: string }).tab_id)).not.toContain('root1');
    expect(rounds(db).map((r) => (r as { tab_id: string }).tab_id)).not.toContain('parent');
  });

  it('IS IDEMPOTENT — it cannot manufacture a second round', () => {
    // The guard that matters: re-running must not double every card in every
    // conversation. Written as a real second pass rather than trusting the
    // version gate, because a restore from backup is one step from running it.
    const db = v33();
    runMigrations(db);
    const first = rounds(db);
    db.prepare('DELETE FROM schema_version WHERE version >= 34').run();
    runMigrations(db);
    expect(rounds(db)).toEqual(first);
  });

  it('does not touch a child that already has a round of its own', () => {
    const db = v33();
    db.prepare('INSERT INTO spawn_rounds (id, tab_id, started_at, ended_at) VALUES (?,?,?,?)').run(
      'r-live',
      'done1',
      111,
      222,
    );
    runMigrations(db);
    const mine = rounds(db).filter((r) => (r as { tab_id: string }).tab_id === 'done1');
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ started_at: 111, ended_at: 222 });
  });
});

describe('v38 — the join: spawn_rounds.delivered_at', () => {
  /** A database at v37: rounds exist, nothing knows about delivery. */
  function v37(): Database.Database {
    const db = new Database(':memory:');
    runMigrations(db, { upTo: 37 });
    db.prepare(
      'INSERT INTO workspaces (id, slug, name, created_at, updated_at) VALUES (?,?,?,?,?)',
    ).run('w1', 'w1', 'W', 1, 1);
    const tab = (id: string, parent: string | null) =>
      db
        .prepare(
          `INSERT INTO tabs (id, slug, name, layout, workspace_id, created_at, updated_at, spawned_by)
           VALUES (?,?,?,?,?,?,?,?)`,
        )
        .run(id, id, id, JSON.stringify(`p-${id}`), 'w1', 1, 1, parent);
    tab('parent', null);
    tab('kid', 'parent');
    tab('kid2', 'parent');
    // Two finished rounds — the history — and one still running.
    db.prepare(
      `INSERT INTO spawn_rounds (id, tab_id, started_at, ended_at, report, report_state)
       VALUES ('r1','kid',100,200,'old news','ok')`,
    ).run();
    db.prepare(
      `INSERT INTO spawn_rounds (id, tab_id, started_at, ended_at, report, report_state)
       VALUES ('r2','kid2',300,400,'also old','ok')`,
    ).run();
    db.prepare("INSERT INTO spawn_rounds (id, tab_id, started_at) VALUES ('r3','kid',500)").run();
    return db;
  }

  const stamp = (db: Database.Database, id: string) =>
    (
      db.prepare('SELECT delivered_at FROM spawn_rounds WHERE id = ?').get(id) as {
        delivered_at: number | null;
      }
    ).delivered_at;

  it('BACKFILLS EVERY FINISHED ROUND AS DELIVERED', () => {
    // The one line of this migration that cannot be left out. `delivered_at IS
    // NULL` is the queue the sweeper drains, so without the backfill the first
    // boot after the upgrade reads all 181 finished historical rounds on the
    // real install as a pending backlog — and hands each of the three big
    // orchestrators a message reporting on dozens of workers that finished days
    // ago.
    const db = v37();
    runMigrations(db);
    expect(stamp(db, 'r1')).toBe(200); // its own ended_at, not "now"
    expect(stamp(db, 'r2')).toBe(400);
  });

  it('leaves an UNFINISHED round null — it has produced nothing to deliver', () => {
    const db = v37();
    runMigrations(db);
    expect(stamp(db, 'r3')).toBeNull();
  });

  it('A RE-RUN DOES NOT STEAL A PENDING DELIVERY', () => {
    // The backfill sits inside the ADD COLUMN branch, and this is why. A second
    // pass — the idempotency check below, or a restore from backup that lost
    // schema_version — happens when the column is already LIVE, so a round
    // waiting to be delivered would be stamped "already delivered" and its
    // report lost with no trace. The column existing is proof the backfill has
    // already run, so the re-run must leave the queue alone.
    const db = v37();
    runMigrations(db);
    // r1 is now a round whose result is genuinely pending delivery.
    db.prepare('UPDATE spawn_rounds SET delivered_at = NULL WHERE id = ?').run('r1');
    db.prepare('DELETE FROM schema_version WHERE version >= 38').run();
    expect(() => runMigrations(db)).not.toThrow();
    expect(stamp(db, 'r1')).toBeNull(); // still owed — NOT swallowed
    expect(stamp(db, 'r2')).toBe(400); // untouched
  });

  it('adds the column once, not twice', () => {
    const db = v37();
    runMigrations(db);
    db.prepare('DELETE FROM schema_version WHERE version >= 38').run();
    expect(() => runMigrations(db)).not.toThrow();
    const cols = (
      db.prepare('PRAGMA table_info(spawn_rounds)').all() as Array<{ name: string }>
    ).filter((c) => c.name === 'delivered_at');
    expect(cols).toHaveLength(1);
  });
});

describe('v45 — spawn_rounds.reopened_at, and the rounds the old gate stranded', () => {
  const HOUR = 60 * 60_000;

  function v44(): Database.Database {
    const db = new Database(':memory:');
    runMigrations(db, { upTo: 44 });
    db.prepare(
      'INSERT INTO workspaces (id, slug, name, created_at, updated_at) VALUES (?,?,?,?,?)',
    ).run('w1', 'w1', 'W', 1, 1);
    for (const [id, parent] of [
      ['parent', null],
      ['kid', 'parent'],
    ] as const)
      db.prepare(
        `INSERT INTO tabs (id, slug, name, layout, workspace_id, created_at, updated_at, spawned_by)
         VALUES (?,?,?,?,?,?,?,?)`,
      ).run(id, id, id, JSON.stringify(`p-${id}`), 'w1', 1, 1, parent);
    const round = db.prepare(
      `INSERT INTO spawn_rounds (id, tab_id, started_at, ended_at, report, report_state, delivered_at)
       VALUES (?, 'kid', ?, ?, ?, ?, ?)`,
    );
    const now = Date.now();
    // Stranded: closed long ago with nothing on it, never delivered.
    round.run('stranded', 100, 200, null, null, null);
    // Closed minutes ago with nothing on it: its summary may yet land.
    round.run('recent', now - 5 * 60_000, now - 2 * 60_000, null, null, null);
    // A real result, still owed to the parent.
    round.run('owed', now - 2 * HOUR, now - HOUR - 1, 'a report', 'ok', null);
    return db;
  }

  const stamp = (db: Database.Database, id: string) =>
    (
      db.prepare('SELECT delivered_at FROM spawn_rounds WHERE id = ?').get(id) as {
        delivered_at: number | null;
      }
    ).delivered_at;

  it('adds reopened_at, null for every existing round', () => {
    const db = v44();
    runMigrations(db);
    const rows = db.prepare('SELECT reopened_at FROM spawn_rounds').all() as Array<{
      reopened_at: number | null;
    }>;
    expect(rows.map((r) => r.reopened_at)).toEqual([null, null, null]);
  });

  it('SETTLES the stranded empty rounds, so the upgrade does not flood their parents', () => {
    // The delivery queue now takes a round that sat closed with no result; the
    // ones the old gate stranded days ago are not news to anybody.
    const db = v44();
    runMigrations(db);
    expect(stamp(db, 'stranded')).toBe(200);
  });

  it('leaves a recent empty round and a real pending result in the queue', () => {
    const db = v44();
    runMigrations(db);
    expect(stamp(db, 'recent')).toBeNull();
    expect(stamp(db, 'owed')).toBeNull();
  });

  it('a re-run settles nothing', () => {
    const db = v44();
    runMigrations(db);
    db.prepare("UPDATE spawn_rounds SET delivered_at = NULL WHERE id = 'stranded'").run();
    db.prepare('DELETE FROM schema_version WHERE version >= 45').run();
    expect(() => runMigrations(db)).not.toThrow();
    expect(stamp(db, 'stranded')).toBeNull();
  });
});

describe('migration 42 — a cron declares where its OUTPUT goes', () => {
  it('adds crons.card, nullable, defaulting to none', () => {
    // NULL rather than '': a cron that writes no card is the common case and
    // must stay distinguishable from one whose card name was cleared.
    const db = new Database(':memory:');
    runMigrations(db);
    const col = (
      db.prepare('PRAGMA table_info(crons)').all() as Array<{
        name: string;
        type: string;
        notnull: number;
        dflt_value: unknown;
      }>
    ).find((c) => c.name === 'card');
    expect(col).toBeTruthy();
    expect(col?.type).toBe('TEXT');
    expect(col?.notnull).toBe(0);
    expect(col?.dflt_value).toBeNull();
  });

  it('leaves every existing cron with no card', () => {
    // The chat stays the default destination. This changes nothing for a job
    // that never said otherwise — including the ones already on disk.
    const db = new Database(':memory:');
    runMigrations(db, { upTo: 41 });
    db.prepare(
      `INSERT INTO crons (id, name, schedule, tz, prompt, target_kind, enabled, catchup,
         overlap, on_context, quiet_mins, jitter_ms, max_open, close_when_done, open_tabs,
         next_due_at, fail_streak, created_at, once, fold)
       VALUES ('c1','old','0 9 * * *','UTC','go','pane',1,'once','skip','fire',0,0,1,0,'[]',0,0,0,0,0)`,
    ).run();
    runMigrations(db);
    const row = db.prepare('SELECT card FROM crons WHERE id = ?').get('c1') as { card: unknown };
    expect(row.card).toBeNull();
  });
});

describe('v59 — the backlog that was left oldest-first', () => {
  /** A pre-v59 database with rows in APPEND order, the way creation wrote them
   *  before `MIN(position) - 1`: position ascending, oldest first. */
  const seeded = () => {
    const db = new Database(':memory:');
    runMigrations(db, { upTo: 58 });
    const ws = db.prepare(
      'INSERT INTO workspaces (id, slug, name, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    );
    ws.run('wsA', 'a', 'A', 0, 0, 0);
    ws.run('wsB', 'b', 'B', 1, 0, 0);
    const tab = db.prepare(
      'INSERT INTO tabs (id, slug, name, layout, workspace_id, position, created_at, updated_at, pinned) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );
    // workspace A: two pinned rows the user arranged BY HAND (second one
    // older, so "newest first" would reverse them if it touched them), then
    // three unpinned in append order.
    // Positions are SPARSE and partly negative, like the live install: 1,146
    // appended rows at 0…1126 with the post-fix ones counting down below zero.
    // A rewrite that merely re-sorts without re-numbering would leave them.
    tab.run('pin-b', 's1', 'Pinned B', '"p"', 'wsA', 40, 5_000, 0, 1);
    tab.run('pin-a', 's2', 'Pinned A', '"p"', 'wsA', 41, 1_000, 0, 1);
    tab.run('old', 's3', 'oldest', '"p"', 'wsA', 42, 1_000, 0, 0);
    tab.run('mid', 's4', 'middle', '"p"', 'wsA', 99, 2_000, 0, 0);
    tab.run('new', 's5', 'newest', '"p"', 'wsA', -3, 3_000, 0, 0);
    // workspace B exists to prove the rewrite is per-workspace: its own dense
    // range, not a continuation of A's.
    tab.run('b-old', 's6', 'B oldest', '"p"', 'wsB', 7, 1_000, 0, 0);
    tab.run('b-new', 's7', 'B newest', '"p"', 'wsB', 8, 9_000, 0, 0);
    return db;
  };
  const order = (db: Database.Database, ws: string) =>
    (
      db
        .prepare('SELECT id FROM tabs WHERE workspace_id = ? ORDER BY position ASC, id ASC')
        .all(ws) as Array<{ id: string }>
    ).map((r) => r.id);

  it('puts the newest chat at the top and leaves the pinned block alone', () => {
    const db = seeded();
    runMigrations(db);
    // Pinned keep their MANUAL order (B before A, as positioned), and stay in
    // front — `sortSidebarTabs` draws its divider at the count of them.
    expect(order(db, 'wsA')).toEqual(['pin-b', 'pin-a', 'new', 'mid', 'old']);
  });

  it('is dense from zero, so the NEXT created chat still lands on top', () => {
    // The creation rule is `MIN(position) - 1`. That only keeps working if the
    // rewrite leaves 0 as the smallest position in the workspace.
    const db = seeded();
    runMigrations(db);
    const min = db
      .prepare('SELECT MIN(position) AS m FROM tabs WHERE workspace_id = ?')
      .get('wsA') as { m: number };
    expect(min.m).toBe(0);
    const positions = (
      db
        .prepare('SELECT position FROM tabs WHERE workspace_id = ? ORDER BY position')
        .all('wsA') as Array<{ position: number }>
    ).map((r) => r.position);
    expect(positions).toEqual([0, 1, 2, 3, 4]);
  });

  it('numbers each workspace on its own, not as one global list', () => {
    const db = seeded();
    runMigrations(db);
    expect(order(db, 'wsB')).toEqual(['b-new', 'b-old']);
    const b = db
      .prepare('SELECT MIN(position) AS lo, MAX(position) AS hi FROM tabs WHERE workspace_id = ?')
      .get('wsB') as { lo: number; hi: number };
    expect([b.lo, b.hi]).toEqual([0, 1]);
  });

  it('runs once — a second pass over the migrated rows changes nothing', () => {
    const db = seeded();
    runMigrations(db);
    const first = order(db, 'wsA');
    runMigrations(db);
    expect(order(db, 'wsA')).toEqual(first);
  });
});

describe('migration 63 — storage and indexing cleanup', () => {
  it('deletes browser tombstones, drops redundant tabs_workspace_id, and indexes attachments(pane_id)', () => {
    const db = new Database(':memory:');
    try {
      runMigrations(db, { upTo: 62 });
      db.prepare('INSERT INTO globals (key, value) VALUES (?, ?)').run(
        'browser_events_s-dead',
        '[]',
      );
      db.prepare('INSERT INTO globals (key, value) VALUES (?, ?)').run(
        'browser_events_live',
        '[{"kind":"opened","at":1}]',
      );
      db.prepare('INSERT INTO globals (key, value) VALUES (?, ?)').run(
        'browser_needs_you_s-dead',
        '',
      );
      db.prepare('INSERT INTO globals (key, value) VALUES (?, ?)').run(
        'browser_needs_you_live',
        '{"reason":"login","at":1}',
      );

      const indexesBefore = (
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as Array<{
          name: string;
        }>
      ).map((r) => r.name);
      expect(indexesBefore).toContain('tabs_workspace_id');
      expect(indexesBefore).not.toContain('attachments_pane_id');

      runMigrations(db);

      const keys = (
        db.prepare('SELECT key FROM globals ORDER BY key').all() as Array<{ key: string }>
      ).map((r) => r.key);
      expect(keys).toEqual(['browser_events_live', 'browser_needs_you_live']);

      const indexesAfter = (
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as Array<{
          name: string;
        }>
      ).map((r) => r.name);
      expect(indexesAfter).not.toContain('tabs_workspace_id');
      expect(indexesAfter).toContain('attachments_pane_id');

      const attPlan = (
        db
          .prepare('EXPLAIN QUERY PLAN SELECT id FROM attachments WHERE pane_id = ?')
          .all('p1') as Array<{ detail: string }>
      )
        .map((r) => r.detail)
        .join(' ');
      expect(attPlan).toContain('attachments_pane_id');

      const tabPlan = (
        db
          .prepare('EXPLAIN QUERY PLAN SELECT id FROM tabs WHERE workspace_id = ?')
          .all('w1') as Array<{ detail: string }>
      )
        .map((r) => r.detail)
        .join(' ');
      expect(tabPlan).toContain('tabs_workspace_position');
    } finally {
      db.close();
    }
  });
});
