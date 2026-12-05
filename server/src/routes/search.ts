import type Database from 'better-sqlite3';
import { Hono } from 'hono';
import {
  type ArchiveDb,
  type ArchiveSessionRow,
  MAX_SEARCH_QUERY_BYTES,
} from '../archive/ArchiveDb.js';
import { LOCAL_NODE_ID } from '../store/NodeStore.js';
import { authorForArchived } from '../team/authorship.js';
import { principalOf, teamAuthConfig } from '../team/identity.js';
import { hiddenPaneIds, sessionAccessFilter } from '../team/session-access.js';

/**
 * Archive search + browse (docs/plans/2026-08-28-session-archive.md §3).
 *
 *   GET /api/search?q=<fts5 query>&limit=&sid=&role=&hosts=1
 *     → { query, fallback, hits: [{ sid, ts, role, snippet, session, host? }] }
 *     `q` is a raw FTS5 MATCH expression; a syntax error falls back to a
 *     quoted-phrase match (flagged via `fallback`) rather than 500ing.
 *
 *     `hosts=1` also asks every connected machine to search its own archive
 *     and merges the answers. THIS IS THE ONE CROSS-HOST SURFACE, and it is
 *     deliberately a server capability: a chat on any machine still sees only
 *     that machine through the in-pane `muxpad search`, while the person
 *     looking at a search box sees everything. Each remote hit carries a
 *     `host` name, and `machines` reports which ones answered — a machine
 *     that was asleep must not be indistinguishable from one with nothing in
 *     it.
 *
 *   GET /api/archive/sessions?cwd=&limit=
 *     → { sessions: [...] } sorted by last_ts desc, enriched with the
 *     append-only session_history registry (pane/cwd provenance survives
 *     pane deletion there even when the transcript predates archiving).
 */

interface HistoryRow {
  sid: string;
  pane_id: string | null;
  assistant: string | null;
  cwd: string | null;
  first_seen: number | null;
  last_seen: number | null;
}

function historyForIds(db: Database.Database, sids: readonly string[]): Map<string, HistoryRow> {
  const out = new Map<string, HistoryRow>();
  const unique = [...new Set(sids)];
  if (unique.length === 0) return out;
  try {
    for (let i = 0; i < unique.length; i += 500) {
      const chunk = unique.slice(i, i + 500);
      const rows = db
        .prepare(`SELECT * FROM session_history WHERE sid IN (${chunk.map(() => '?').join(',')})`)
        .all(...chunk) as HistoryRow[];
      for (const r of rows) out.set(r.sid, r);
    }
  } catch {
    // session_history absent in minimal test fixtures
  }
  return out;
}

/** archive_sessions row merged with session_history provenance. */
function mergeSessionMeta(
  sid: string,
  arch: ArchiveSessionRow | undefined,
  hist: HistoryRow | undefined,
): Record<string, unknown> {
  return {
    sid,
    assistant: arch?.assistant ?? hist?.assistant ?? null,
    cwd: arch?.cwd ?? hist?.cwd ?? null,
    pane_id: arch?.pane_id ?? hist?.pane_id ?? null,
    project_dir: arch?.project_dir ?? null,
    first_ts: arch?.first_ts ?? null,
    last_ts: arch?.last_ts ?? null,
  };
}

export function searchRoutes(deps: {
  db: Database.Database;
  archive: ArchiveDb;
  /** Ask the other machines too, when `hosts=1`. Absent on a single-machine
   *  install, which makes the flag a no-op rather than an error. */
  searchHosts?: (
    q: string,
    opts: { limit: number; role?: string; scope?: { hidePanes: string[] } },
  ) => Promise<
    Array<{ nodeId: string; name: string; hits: unknown[]; fallback: boolean; error?: string }>
  >;
}): Hono {
  const archivedAuthor = (
    h: { sid: string; ts: number | null },
    paneId: unknown,
  ): string | null => {
    if (teamAuthConfig().mode === 'off' || typeof paneId !== 'string') return null;
    try {
      const tab = deps.db.prepare('SELECT tab_id FROM panes WHERE id = ?').get(paneId) as
        | { tab_id: string }
        | undefined;
      if (!tab) return null;
      const row = deps.archive.db
        .prepare("SELECT text FROM messages WHERE sid = ? AND ts IS ? AND role = 'user' LIMIT 1")
        .get(h.sid, h.ts) as { text: string } | undefined;
      return row ? authorForArchived(deps.db, tab.tab_id, row.text, h.ts) : null;
    } catch {
      return null;
    }
  };
  const app = new Hono();
  app.get('/', async (c) => {
    const q = c.req.query('q')?.trim();
    if (!q) {
      return c.json({ error: { code: 'bad_request', message: 'q is required' } }, 400);
    }
    // FTS5 MATCH evaluation is synchronous on the main thread and its cost
    // grows with expression size — an unbounded q is a one-request freeze.
    if (Buffer.byteLength(q, 'utf8') > MAX_SEARCH_QUERY_BYTES) {
      return c.json(
        {
          error: {
            code: 'bad_request',
            message: `q exceeds ${MAX_SEARCH_QUERY_BYTES} bytes`,
          },
        },
        400,
      );
    }
    const limitQ = Number(c.req.query('limit') ?? 20);
    const limit = Number.isInteger(limitQ) && limitQ > 0 ? Math.min(limitQ, 200) : 20;
    const sid = c.req.query('sid');
    const role = c.req.query('role');
    // BOTH SIDES OF THIS MATTER, and they are different costs.
    //
    // The team half (review R1/V4, R3/F7) scopes INSIDE the scan: a caller's
    // readable set is applied while scanning and hidden panes are dropped in
    // SQL, so rows the caller may not read never take a place in the page and
    // never spend the scan budget. On a personal install `scoped` is false
    // and none of it runs.
    //
    // The personal half is the N+1 removal: metadata used to cost two queries
    // PER HIT, and is now one batched lookup per distinct sid. That is a win
    // in both modes, so the batch wraps the per-sid accessor the scan needs
    // rather than being replaced by it.
    const mayRead = sessionAccessFilter(deps.db, principalOf(c));
    const scoped = teamAuthConfig().mode === 'proxy';
    const hidePanes = scoped ? hiddenPaneIds(deps.db, principalOf(c)) : [];
    const metas = new Map<string, Record<string, unknown>>();
    /** One metadata read per distinct sid, batched where the caller lets us. */
    const primeMetas = (sids: string[]) => {
      const missing = [...new Set(sids)].filter((s) => !metas.has(s));
      if (missing.length === 0) return;
      const archMap = deps.archive.getSessionsByIds(missing);
      const histMap = historyForIds(deps.db, missing);
      for (const sid2 of missing) {
        metas.set(sid2, mergeSessionMeta(sid2, archMap.get(sid2), histMap.get(sid2)));
      }
    };
    const meta = (sid2: string) => {
      if (!metas.has(sid2)) primeMetas([sid2]);
      return metas.get(sid2) as Record<string, unknown>;
    };
    const { hits: raw, fallback } = deps.archive.search(q, {
      sid,
      role,
      limit,
      ...(scoped
        ? {
            accept: (s: string) => mayRead(meta(s).pane_id as string | null | undefined),
            scope: { hidePanes },
          }
        : {}),
    });
    primeMetas(raw.map((h) => h.sid));
    const hits = scoped
      ? raw
          .filter((h) => mayRead(metas.get(h.sid)?.pane_id as string | null | undefined))
          .slice(0, limit)
      : raw;
    // Identity batch: a person's message names its author (team mode).
    const local = hits.map((h) => {
      const session = metas.get(h.sid);
      const author = h.role === 'user' ? archivedAuthor(h, session?.pane_id) : null;
      return { ...h, session, ...(author ? { author } : {}) };
    });
    // `sid` filters to ONE conversation, which belongs to one machine — so a
    // fan-out there is work no result can come of. (And `sid` is how the
    // transcript viewer pages a single chat.)
    const wantHosts = c.req.query('hosts') === '1' && !sid && !!deps.searchHosts;
    if (!wantHosts) return c.json({ query: q, fallback, hits: local });

    const remote = await (deps.searchHosts as NonNullable<typeof deps.searchHosts>)(q, {
      limit,
      ...(role ? { role } : {}),
      // A node filters by the caller's scope in its own SQL, so its page is
      // the caller's page (an older node ignores this; the filter below stays).
      ...(scoped ? { scope: { hidePanes } } : {}),
    });
    /**
     * MERGED BY TIMESTAMP, not by rank.
     *
     * FTS5 `rank` is only comparable within one index — each machine's is
     * computed against its own corpus statistics, so interleaving two sets by
     * rank would be sorting by two different scales and the result would read
     * as arbitrary. Recency is a fact about the message itself and means the
     * same thing on every machine.
     */
    /**
     * IS THIS HIT SHAPED LIKE A HIT?
     *
     * A host's answer was spread into the response with only "is it an array"
     * checked, and a review found both halves of what that allows:
     *
     *   · `snippet: null` reaches the client's `snippetParts(null)` and
     *     THROWS during render — one malformed row breaks the search UI.
     *   · `session: { pane_id: <a local pane> }` makes the client resolve the
     *     row to a LOCAL chat and draw the host's invented text under that
     *     chat's name. Overwriting `host` and `node_id` labels the row's
     *     origin; it does not stop the row pointing somewhere else.
     *
     * So a hit must look like one, and its session must name a pane on the
     * host that sent it — the same ownership rule the transcript channel
     * already enforces, applied to the other place a host hands us a paneId.
     */
    const hitIsSane = (h: Record<string, unknown>): boolean => {
      if (typeof h.sid !== 'string' || !h.sid) return false;
      if (typeof h.snippet !== 'string') return false;
      if (typeof h.role !== 'string') return false;
      if (typeof h.ts !== 'number' || !Number.isFinite(h.ts)) return false;
      const session = h.session;
      if (session === null || session === undefined) return true;
      if (typeof session !== 'object') return false;
      const pane = (session as { pane_id?: unknown }).pane_id;
      if (pane === null || pane === undefined) return true;
      if (typeof pane !== 'string') return false;
      // ── AN ABSENT PANE IS FINE; SOMEBODY ELSE'S IS NOT ─────────────────
      //
      // `nodeForPane` answers `local` for a pane it has never heard of, which
      // is right for its own purpose and wrong here: a chat whose pane was
      // deleted long ago is precisely what an archive holds, and rejecting
      // those would drop the legitimate history this feature exists to
      // search. (Caught by the existing tests, whose fixtures are exactly
      // that shape.)
      //
      // Forging needs an EXISTING pane to point at, so that is the case to
      // refuse: a row that is there and belongs to a different machine.
      const row = deps.db.prepare('SELECT node_id FROM panes WHERE id = ?').get(pane) as
        | { node_id: string | null }
        | undefined;
      if (!row) return true;
      return (row.node_id ?? LOCAL_NODE_ID) === (h.__node as string);
    };

    /** One row of the merged list. A remote hit's extra keys are what tell the
     *  UI which machine it came from; the rest of the shape is identical, so
     *  nothing downstream needs a branch. */
    type Row = Record<string, unknown> & { ts?: unknown };
    const rows: Row[] = [
      ...local,
      ...remote.flatMap((r) =>
        (r.hits as Array<Record<string, unknown>>)
          .map((h) => ({ ...h, __node: r.nodeId }))
          .filter(hitIsSane)
          .filter((h) =>
            mayRead(
              (
                (h as Record<string, unknown>).session as
                  | { pane_id?: string | null }
                  | null
                  | undefined
              )?.pane_id ?? null,
            ),
          )
          .map(({ __node, ...h }) => ({
            // `session` ARRIVES WITH THE HIT, from that host's own archive —
            // this machine's tables know nothing of a remote sid, and a hit with
            // no session is a hit the UI drops as unnavigable. The pane id in it
            // DOES resolve here, because a remote pane's row lives on this
            // server with `node_id` set, so a cross-host result is a row you can
            // click and land in the chat.
            ...h,
            host: r.name,
            node_id: r.nodeId,
          })),
      ),
    ];
    const merged = rows.sort((a, b) => Number(b.ts ?? 0) - Number(a.ts ?? 0));
    return c.json({
      query: q,
      fallback: fallback || remote.some((r) => r.fallback),
      hits: merged.slice(0, limit),
      // Which machines were asked and what each said. The errors are the
      // point: "no results" and "the VM was asleep" are different answers.
      machines: [
        { node_id: 'local', name: 'this machine', hits: local.length },
        ...remote.map((r) => ({
          node_id: r.nodeId,
          name: r.name,
          hits: rows.filter((h) => h.node_id === r.nodeId).length,
          ...(r.error ? { error: r.error } : {}),
        })),
      ],
    });
  });
  return app;
}

export function archiveRoutes(deps: { db: Database.Database; archive: ArchiveDb }): Hono {
  const app = new Hono();
  app.get('/sessions', (c) => {
    const limitQ = Number(c.req.query('limit') ?? 100);
    const limit = Number.isInteger(limitQ) && limitQ > 0 ? Math.min(limitQ, 1000) : 100;
    const cwd = c.req.query('cwd');
    // Same shape as above: scope inside the scan (team), batch the history
    // lookup (both). `historyForIds` replaced one query per session.
    const mayRead = sessionAccessFilter(deps.db, principalOf(c));
    const scoped = teamAuthConfig().mode === 'proxy';
    const paneOf = (s: ArchiveSessionRow) =>
      s.pane_id ?? historyForIds(deps.db, [s.sid]).get(s.sid)?.pane_id ?? null;
    const listed = deps.archive.listSessions({
      cwd,
      limit,
      ...(scoped
        ? {
            accept: (s: ArchiveSessionRow) => mayRead(paneOf(s)),
            hidePanes: hiddenPaneIds(deps.db, principalOf(c)),
          }
        : {}),
    });
    const histMap = historyForIds(
      deps.db,
      listed.map((s) => s.sid),
    );
    const sessions = listed.map((s: ArchiveSessionRow) => {
      const hist = histMap.get(s.sid);
      return {
        ...s,
        assistant: s.assistant ?? hist?.assistant ?? null,
        cwd: s.cwd ?? hist?.cwd ?? null,
        pane_id: s.pane_id ?? hist?.pane_id ?? null,
      };
    });
    // team-muxpad (review R1, V4): rows of chats the caller may not read —
    // including deleted private ones and rows with no provenance — are gone.
    return c.json({ sessions: sessions.filter((s) => mayRead(s.pane_id)).slice(0, limit) });
  });
  return app;
}
