import type Database from 'better-sqlite3';
import { monotonicFactory } from 'ulid';

const ulid = monotonicFactory();

export type UserRole = 'member' | 'admin';

export interface UserRow {
  id: string;
  email: string;
  name: string | null;
  role: UserRole;
  created_at: number;
  last_seen_at: number;
  /** M7: this person's own 24h spend cap; null = the team default. */
  daily_cap_usd?: number | null;
  /** Review R2 (D3): when an admin took this person's access away; null = active. */
  disabled_at?: number | null;
}

/** Is this person's access switched off? */
export const isDisabled = (u: { disabled_at?: number | null } | null | undefined): boolean =>
  !!u?.disabled_at;

/** Don't write `last_seen_at` on every request — once a minute is plenty. */
const SEEN_GRANULARITY_MS = 60_000;

export class UserStore {
  constructor(private readonly db: Database.Database) {}

  get(id: string): UserRow | null {
    return (this.db.prepare('SELECT * FROM users WHERE id = ?').get(id) as UserRow) ?? null;
  }

  byEmail(email: string): UserRow | null {
    return (this.db.prepare('SELECT * FROM users WHERE email = ?').get(email) as UserRow) ?? null;
  }

  list(): UserRow[] {
    return this.db.prepare('SELECT * FROM users ORDER BY email').all() as UserRow[];
  }

  /**
   * The account for this email, created on first sight (the "accounts are
   * created on first Google login" decision). `admin` promotes — it never
   * demotes, so removing someone from MUXPAD_ADMINS is a deliberate
   * `PATCH /api/users/:id`, not a side effect of a config edit.
   */
  upsertSeen(
    email: string,
    opts: { name?: string | null; admin?: boolean; now?: number } = {},
  ): UserRow {
    const now = opts.now ?? Date.now();
    const existing = this.byEmail(email);
    if (!existing) {
      const row: UserRow = {
        id: ulid(),
        email: email.toLowerCase(),
        name: opts.name ?? null,
        role: opts.admin ? 'admin' : 'member',
        created_at: now,
        last_seen_at: now,
      };
      this.db
        .prepare(
          `INSERT INTO users (id, email, name, role, created_at, last_seen_at)
           VALUES (@id, @email, @name, @role, @created_at, @last_seen_at)`,
        )
        .run(row);
      return row;
    }
    const patch: Partial<UserRow> = {};
    if (now - existing.last_seen_at >= SEEN_GRANULARITY_MS) patch.last_seen_at = now;
    if (opts.name && opts.name !== existing.name) patch.name = opts.name;
    if (opts.admin && existing.role !== 'admin') patch.role = 'admin';
    if (Object.keys(patch).length === 0) return existing;
    const next = { ...existing, ...patch };
    this.db
      .prepare(
        'UPDATE users SET name = @name, role = @role, last_seen_at = @last_seen_at WHERE id = @id',
      )
      .run(next);
    return next;
  }

  /** M7: a person's own 24h spend cap; null returns them to the team default. */
  setDailyCap(id: string, usd: number | null): UserRow | null {
    this.db.prepare('UPDATE users SET daily_cap_usd = ? WHERE id = ?').run(usd, id);
    return this.get(id);
  }

  /** Review R3 (live #5): names are not taken from headers any more. */
  forgetName(id: string): UserRow | null {
    this.db.prepare('UPDATE users SET name = NULL WHERE id = ?').run(id);
    return this.get(id);
  }

  setDisabled(id: string, at: number | null): UserRow | null {
    this.db.prepare('UPDATE users SET disabled_at = ? WHERE id = ?').run(at, id);
    return this.get(id);
  }

  setRole(id: string, role: UserRole): UserRow | null {
    this.db.prepare('UPDATE users SET role = ? WHERE id = ?').run(role, id);
    return this.get(id);
  }
}
