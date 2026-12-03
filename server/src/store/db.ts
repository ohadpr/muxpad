import Database from 'better-sqlite3';
import { runTeamMigrations } from '../team/migrations.js';
import { runMigrations } from './migrations.js';

export function openDb(path: string): Database.Database {
  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  runTeamMigrations(db);
  return db;
}
