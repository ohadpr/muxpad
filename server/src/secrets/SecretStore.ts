import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * ── WHERE A KEY LIVES, AND WHAT THIS IS NOT ─────────────────────────────
 *
 * It is NOT a vault. The file is plaintext JSON at 0600 in the data dir, and
 * encrypting it would be theatre: the key to decrypt it would have to sit on
 * the same disk, readable by the same user, for muxpad to start unattended.
 * Anyone who can read this file could read that key too.
 *
 * What it IS for, in the owner's words: "these things will sit on disk, it's
 * not like there's perfect security — we're just trying to get them out of
 * chat logs as a way to save them, and make it convenient."
 *
 * So the threat it actually addresses is the one that happens every week: an
 * agent says "paste your API key here", the key goes into a chat message, and
 * now it is in a transcript, an archive, a search index and a backup, forever,
 * on a machine whose whole job is keeping transcripts. The capture surface
 * (routes/secrets.ts) is the feature; this file is just where the value lands.
 *
 * ── WHY A FILE AND NOT THE DATABASE ─────────────────────────────────────
 *
 * The database is copied around: `muxpad` tooling moves it, tests open it,
 * the archive reads beside it, and a reviewer was handed one in /tmp earlier
 * this very session. A secret that rides along in every copy of the db is a
 * secret with many more homes than anyone intends. One file, one mode, one
 * path, easy to point at and easy to delete.
 */
export interface SecretRow {
  name: string;
  value: string;
  /** What it is for, in the owner's words — shown in Settings, never secret. */
  note?: string | undefined;
  created_at: number;
  updated_at: number;
}

/** What a LIST may say. Never the value — see `list()`. */
export interface SecretSummary {
  name: string;
  note?: string | undefined;
  created_at: number;
  updated_at: number;
  /** Characters, so Settings can show "sk-…24 chars" without showing any. */
  length: number;
}

const FILE = 'secrets.json';

/**
 * A NAME IS A SHELL-SAFE IDENTIFIER, because these end up as environment
 * variable names and in `muxpad secret get NAME` on a command line. Anything
 * else is refused at the door rather than escaped at ten call sites.
 */
export const SECRET_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

export function validName(name: string): boolean {
  return SECRET_NAME.test(name);
}

export class SecretStore {
  private readonly path: string;

  constructor(dataDir: string) {
    this.path = join(dataDir, FILE);
  }

  private read(): Record<string, SecretRow> {
    try {
      const parsed = JSON.parse(readFileSync(this.path, 'utf8')) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
      const out: Record<string, SecretRow> = {};
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        const r = v as Partial<SecretRow>;
        if (!validName(k) || typeof r?.value !== 'string') continue;
        out[k] = {
          name: k,
          value: r.value,
          note: typeof r.note === 'string' ? r.note : undefined,
          created_at: typeof r.created_at === 'number' ? r.created_at : 0,
          updated_at: typeof r.updated_at === 'number' ? r.updated_at : 0,
        };
      }
      return out;
    } catch {
      // Absent is the ordinary case on a fresh install. Unreadable or
      // corrupt is NOT silently healed into an empty store — that would
      // delete everything on the next write — so both answer "nothing here"
      // and `write` below refuses to clobber a file it could not parse.
      return {};
    }
  }

  private readable(): boolean {
    try {
      readFileSync(this.path, 'utf8') && JSON.parse(readFileSync(this.path, 'utf8'));
      return true;
    } catch (e) {
      return (e as NodeJS.ErrnoException)?.code === 'ENOENT';
    }
  }

  private write(all: Record<string, SecretRow>): void {
    if (!this.readable())
      throw new Error(`refusing to overwrite an unreadable ${FILE} — move it aside first`);
    mkdirSync(dirname(this.path), { recursive: true });
    // Written beside and renamed: a crash mid-write must not leave a
    // half-file where every secret used to be. The temp file is 0600 from
    // birth, not chmod'd afterwards, so there is no instant where it is not.
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(all, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, this.path);
    try {
      chmodSync(this.path, 0o600);
    } catch {
      /* best effort: the rename already carried the mode */
    }
  }

  /** Names and shapes. NEVER values — the one method the UI is allowed. */
  list(): SecretSummary[] {
    return Object.values(this.read())
      .map((r) => ({
        name: r.name,
        note: r.note,
        created_at: r.created_at,
        updated_at: r.updated_at,
        length: r.value.length,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  get(name: string): string | null {
    return this.read()[name]?.value ?? null;
  }

  has(name: string): boolean {
    return this.get(name) !== null;
  }

  set(name: string, value: string, opts: { note?: string | undefined; now?: number } = {}): void {
    if (!validName(name)) throw new Error(`not a usable secret name: ${name}`);
    if (!value) throw new Error('a secret with no value is a deletion; use remove()');
    const now = opts.now ?? Date.now();
    const all = this.read();
    const prev = all[name];
    all[name] = {
      name,
      value,
      note: opts.note ?? prev?.note,
      created_at: prev?.created_at ?? now,
      updated_at: now,
    };
    this.write(all);
  }

  remove(name: string): boolean {
    const all = this.read();
    if (!(name in all)) return false;
    delete all[name];
    this.write(all);
    return true;
  }

  /**
   * Every value, longest first — for the transcript redactor.
   *
   * LONGEST FIRST MATTERS. Redacting "abc" before "abc123" leaves "•••123" on
   * screen, which is worse than useless: it shows the reader exactly how much
   * of the real value survived.
   */
  values(): Array<{ name: string; value: string }> {
    return Object.values(this.read())
      .map((r) => ({ name: r.name, value: r.value }))
      .filter((r) => r.value.length >= MIN_REDACT)
      .sort((a, b) => b.value.length - a.value.length);
  }
}

/**
 * Below this length a "secret" is not redactable: a four-character value
 * occurs in ordinary prose, and blanking every occurrence of it would turn a
 * transcript into holes. Said out loud because somebody will one day save a
 * PIN and wonder why it still shows.
 */
export const MIN_REDACT = 8;
