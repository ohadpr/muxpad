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
  /** Which version `value` is. 1 for a secret written before versions. */
  version: number;
  /** Who wrote this value: a pane id, or `owner` from the ask box. */
  author?: string | undefined;
}

/**
 * ── A WRITE ADDS, IT DOES NOT REPLACE ───────────────────────────────────
 *
 * Agents write secrets now — that is the point, because the agent is what
 * knows where a key already lives. Which means an agent can also destroy
 * one: overwrite a working key with junk, or quietly swap it for another,
 * and the old value is gone with no way back.
 *
 * So a write appends. `get` answers the newest; every earlier value stays,
 * attributed, until somebody purges it on purpose. That turns a bad write
 * from a loss into a visible, reversible event — which is the right trade
 * when the alternative is an approval dialog on every write, and an
 * approval dialog on every write is how a convenience stops being used.
 *
 * It is also the shape a hosted secret manager uses — a version is the unit
 * of rotation in GCP's — so replacing this file with one later is a change
 * of storage rather than of meaning.
 *
 * THE COST, STATED: old values linger in plaintext at 0600 alongside the
 * current one. That is the price of recovery and it widens an exposure that
 * already exists rather than creating one; `purge` is the way out when a key
 * is genuinely burned.
 */
export interface SecretVersion {
  version: number;
  value: string;
  at: number;
  author?: string | undefined;
  /** Set when this version was made by reverting to an earlier one. */
  revert_of?: number | undefined;
}

/** What a LIST may say. Never the value — see `list()`. */
export interface SecretSummary {
  name: string;
  note?: string | undefined;
  created_at: number;
  updated_at: number;
  /** Characters, so Settings can show "sk-…24 chars" without showing any. */
  length: number;
  version: number;
  author?: string | undefined;
  /** How many values are kept behind this one. */
  history: number;
}

const FILE = 'secrets.json';

/** How many values are kept behind the current one. Enough to undo a bad
 *  week, not enough to make the file a key graveyard. */
export const KEEP_VERSIONS = 10;

/** On disk. `versions` is oldest-first; the last one is current. */
interface StoredSecret {
  note?: string | undefined;
  created_at: number;
  versions: SecretVersion[];
}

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

  private read(): Record<string, StoredSecret> {
    try {
      const parsed = JSON.parse(readFileSync(this.path, 'utf8')) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
      const out: Record<string, StoredSecret> = {};
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (!validName(k)) continue;
        const r = v as Partial<StoredSecret> & Partial<SecretRow>;
        // ── BOTH SHAPES, BECAUSE THE OLD ONE IS ON DISK ────────────────
        // A secret written before versions is `{value, created_at, …}`. It
        // is read as version 1 rather than migrated on read: a reader that
        // rewrites the file is a reader that can lose it, and the next
        // ordinary write converts it anyway.
        if (Array.isArray(r.versions)) {
          const versions = r.versions
            .filter(
              (x): x is SecretVersion =>
                !!x &&
                typeof (x as SecretVersion).value === 'string' &&
                typeof (x as SecretVersion).version === 'number',
            )
            .sort((a, b) => a.version - b.version);
          if (versions.length)
            out[k] = {
              note: typeof r.note === 'string' ? r.note : undefined,
              created_at: typeof r.created_at === 'number' ? r.created_at : versions[0]!.at,
              versions,
            };
          continue;
        }
        if (typeof r.value !== 'string') continue;
        const at = typeof r.updated_at === 'number' ? r.updated_at : 0;
        out[k] = {
          note: typeof r.note === 'string' ? r.note : undefined,
          created_at: typeof r.created_at === 'number' ? r.created_at : at,
          versions: [{ version: 1, value: r.value, at }],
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

  /** The current row for a name, or undefined. */
  private row(name: string): SecretRow | undefined {
    const s = this.read()[name];
    const cur = s?.versions.at(-1);
    if (!s || !cur) return undefined;
    return {
      name,
      value: cur.value,
      note: s.note,
      created_at: s.created_at,
      updated_at: cur.at,
      version: cur.version,
      author: cur.author,
    };
  }

  private readable(): boolean {
    try {
      readFileSync(this.path, 'utf8') && JSON.parse(readFileSync(this.path, 'utf8'));
      return true;
    } catch (e) {
      return (e as NodeJS.ErrnoException)?.code === 'ENOENT';
    }
  }

  private write(all: Record<string, StoredSecret>): void {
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
    return Object.entries(this.read())
      .map(([name, s]) => {
        const cur = s.versions.at(-1);
        return {
          name,
          note: s.note,
          created_at: s.created_at,
          updated_at: cur?.at ?? 0,
          length: cur?.value.length ?? 0,
          version: cur?.version ?? 0,
          author: cur?.author,
          history: Math.max(0, s.versions.length - 1),
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  get(name: string): string | null {
    return this.row(name)?.value ?? null;
  }

  has(name: string): boolean {
    return this.get(name) !== null;
  }

  /** The current row — value included, so only callers that may see one. */
  current(name: string): SecretRow | undefined {
    return this.row(name);
  }

  /**
   * WHAT HAPPENED TO THIS NAME. Values are NOT included: history exists so a
   * bad write can be seen and undone, and neither needs the old bytes on
   * screen. `revert` moves a value back without anyone reading it.
   */
  history(name: string): Array<Omit<SecretVersion, 'value'> & { length: number }> {
    return (this.read()[name]?.versions ?? [])
      .map(({ value, ...v }) => ({ ...v, length: value.length }))
      .sort((a, b) => b.version - a.version);
  }

  set(
    name: string,
    value: string,
    opts: { note?: string | undefined; now?: number; author?: string | undefined } = {},
  ): SecretRow {
    if (!validName(name)) throw new Error(`not a usable secret name: ${name}`);
    if (!value) throw new Error('a secret with no value is a deletion; use remove()');
    const now = opts.now ?? Date.now();
    const all = this.read();
    const prev = all[name];
    const next: SecretVersion = {
      version: (prev?.versions.at(-1)?.version ?? 0) + 1,
      value,
      at: now,
      author: opts.author,
    };
    // UNCHANGED VALUE, NO NEW VERSION. Re-importing the same file twice is an
    // ordinary thing to do, and it should not push a real previous value off
    // the end of the history.
    if (prev?.versions.at(-1)?.value === value) {
      if (opts.note !== undefined) {
        all[name] = { ...prev, note: opts.note };
        this.write(all);
      }
      return this.row(name) as SecretRow;
    }
    all[name] = {
      note: opts.note ?? prev?.note,
      created_at: prev?.created_at ?? now,
      versions: [...(prev?.versions ?? []), next].slice(-KEEP_VERSIONS),
    };
    this.write(all);
    return this.row(name) as SecretRow;
  }

  /** Put an earlier value back, AS A NEW VERSION — history is append-only,
   *  so undoing a bad write is itself something you can see and undo. */
  revert(
    name: string,
    to: number,
    opts: { now?: number; author?: string | undefined } = {},
  ): SecretRow | null {
    const all = this.read();
    const s = all[name];
    const want = s?.versions.find((v) => v.version === to);
    if (!s || !want) return null;
    const now = opts.now ?? Date.now();
    all[name] = {
      ...s,
      versions: [
        ...s.versions,
        {
          version: (s.versions.at(-1)?.version ?? 0) + 1,
          value: want.value,
          at: now,
          author: opts.author,
          revert_of: to,
        },
      ].slice(-KEEP_VERSIONS),
    };
    this.write(all);
    return this.row(name) ?? null;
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
    // EVERY VERSION, not just the current one. A key you rotated away from
    // is still a key, and a transcript that quotes last month's value is as
    // leaked as one that quotes today's.
    return Object.entries(this.read())
      .flatMap(([name, s]) => s.versions.map((v) => ({ name, value: v.value })))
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
