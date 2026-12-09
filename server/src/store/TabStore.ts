import { randomBytes } from 'node:crypto';
import type { LayoutNode, Tab } from '@muxpad/shared';
import type Database from 'better-sqlite3';
import { monotonicFactory } from 'ulid';
import { ownerFields, readOwnerFields, stampNewRow } from '../team/ownership.js';

const ulid = monotonicFactory();

// Short, opaque, stable URL key. 8 chars from a no-confusables alphabet
// (omits 0/O/1/l/I). 55^8 ≈ 8e13 combos, plenty for a personal install and
// large enough that random retries on collision are vanishingly rare.
const SHORT_ID_ALPHABET = '23456789abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ';

export function generateShortId(): string {
  const bytes = randomBytes(8);
  let id = '';
  for (let i = 0; i < 8; i++) {
    id += SHORT_ID_ALPHABET[bytes[i]! % SHORT_ID_ALPHABET.length];
  }
  return id;
}

interface TabRow {
  owner_id?: string | null;
  visibility?: string | null;
  id: string;
  slug: string;
  name: string;
  icon: string | null;
  layout: string;
  view_mode: string;
  theme: string | null;
  workspace_id: string;
  pinned: number;
  last_activity_at: number | null;
  last_user_at: number | null;
  headline: string | null;
  headline_at: number | null;
  name_sticky: number;
  icon_sticky: number;
  icon_at: number | null;
  spawned_by: string | null;
  clock_started_at: number | null;
  retired_at: number | null;
  retired_reason: string | null;
  spawn_task: string | null;
  spawn_deliver: string | null;
  spawn_artifacts: string | null;
  spawn_report: string | null;
  spawn_report_at: number | null;
  spawn_report_state: string | null;
  created_at: number;
  updated_at: number;
}

/**
 * Why a chat left the live list by an ACT rather than by the clock.
 * `decayed` is never stored — it is what the clock says.
 *
 * `died` — ITS RUNNER WAS GIVEN UP ON, and the work is INCOMPLETE. A third
 * reason rather than a flavour of `delivered`, for the reason 3af1ba2 split
 * `awaiting` off: a worker that finished its job and one that was killed
 * mid-sentence both stop existing, and they mean opposite things to the person
 * who spawned them. Filing the second as `delivered` is how three jobs vanish
 * quietly — which is exactly what happened (new-chat-fix, xws-build,
 * artifact-urls, all hand-archived hours later).
 *
 * Only the dead-runner sweep's GIVE-UP writes it (see tab-retire.ts
 * `onRunnerDead`), never a pane that merely looks dead for a moment.
 */
export type RetireReason = 'delivered' | 'archived' | 'died';

/**
 * What KIND of spawn report a child's row carries.
 *
 * Outcomes that must not read as one shrug (see the v29 migration):
 * `ok` we wrote one, `none` the child produced nothing and says so, `crashed`
 * its last turn was fatal, `awaiting` it stopped to ask.
 *
 * `failed` — WE TRIED AND LOST IT. This used to be the ABSENCE of the column,
 * "deliberately: nothing renders for it", and that was wrong in the one case it
 * mattered. Absence also means NOT ATTEMPTED YET, so the two were one value and
 * the card drew the same line for both: a worker whose summary a length rule
 * threw away looked exactly like one the generator had not reached. The only
 * record of the difference was a `[spawn-report] rejected` line in server.log,
 * which is not a place a user looks.
 *
 * Now absence means only "not attempted", `failed` is attempted-and-lost, and
 * the boot sweep in SpawnReportWriter retries the second one.
 */
export type SpawnReportState = 'ok' | 'none' | 'crashed' | 'awaiting' | 'failed';

/** A generated report, as it is written. `report` is null for a state that
 *  stands on its own (`none`, and a `crashed` child that got nothing done). */
export interface SpawnReportWrite {
  report: string | null;
  state: SpawnReportState;
  /** Urls and files this worker produced, scraped from its transcript. Written
   *  with the report because it is read on the same pass — but it is NOT the
   *  model's output, and it survives a generation the model got wrong. */
  artifacts?: string[] | undefined;
}

/**
 * ONE projection, used by both the list read and the single-row read, so the
 * two paths cannot come to different conclusions about the same tab.
 *
 * `has_agent` is the question "is there anything in here you could send a
 * message TO" — see {@link TabClockRow.has_agent}. `startup_cmd LIKE 'muxpad
 * agent%'` is the same durable ownership marker {@link
 * TabStore.prototype.listAgentPanes}'s sibling in PaneStore uses; it survives
 * a ptyd restart, a reboot, and a dead runner, which a live-registry answer
 * would not.
 */
const CLOCK_COLUMNS = `tabs.id, tabs.spawned_by, tabs.pinned, tabs.clock_started_at,
    tabs.retired_at, tabs.retired_reason, tabs.spawn_report_state,
    EXISTS (SELECT 1 FROM panes p
             WHERE p.tab_id = tabs.id AND p.startup_cmd LIKE 'muxpad agent%') AS has_agent,
    EXISTS (SELECT 1 FROM spawn_rounds r
             WHERE r.tab_id = tabs.id) AS has_rounds,
    EXISTS (SELECT 1 FROM spawn_rounds r
             WHERE r.tab_id = tabs.id AND r.delivered_at IS NULL) AS owes_report`;

interface RawClockRow {
  id: string;
  spawned_by: string | null;
  pinned: number;
  clock_started_at: number | null;
  retired_at: number | null;
  retired_reason: string | null;
  spawn_report_state: string | null;
  has_agent: number;
  has_rounds: number;
  owes_report: number;
}

function toClockRow(r: RawClockRow): TabClockRow {
  return {
    id: r.id,
    spawned_by: r.spawned_by,
    pinned: !!r.pinned,
    clock_started_at: r.clock_started_at,
    retired_at: r.retired_at,
    spawn_report_state: r.spawn_report_state,
    has_rounds: r.has_rounds === 1,
    owes_report: r.owes_report === 1,
    // Anything unrecognised reads as a hand archive: it is the conservative
    // one (it claims only that a person did this), and the alternative would
    // be a row that is retired for no stated reason at all.
    //
    // EVERY REASON MUST BE LISTED HERE. The fallback is not a pass-through —
    // it REWRITES — so a reason the database holds and this switch has not
    // learnt is published as `archived`, i.e. "a person did this", about a
    // machine event nobody performed. `died` in particular would be laundered
    // into the very state it exists to be distinguishable from.
    retired_reason:
      r.retired_at === null
        ? null
        : r.retired_reason === 'delivered'
          ? 'delivered'
          : r.retired_reason === 'died'
            ? 'died'
            : 'archived',
    has_agent: !!r.has_agent,
  };
}

/** Everything a chat's lifecycle is resolved from, for every tab at once.
 *  See {@link TabStore.clockRows} and server/src/tab-clock.ts. */
export interface TabClockRow {
  id: string;
  spawned_by: string | null;
  pinned: boolean;
  clock_started_at: number | null;
  retired_at: number | null;
  retired_reason: RetireReason | null;
  /**
   * `awaiting` when this worker stopped to ask something.
   *
   * Carried on the CLOCK row, which is the one whole-table read the sidebar
   * already does, so a parent can say that a child needs a human without a
   * query per child. A sub-chat is not a row on the rail, so if this does not
   * climb to its parent, "it asked you a question" reaches nothing but the
   * drawer — which you have to open to see.
   */
  spawn_report_state: string | null;
  /**
   * THIS CHAT HAS A ROUND NOBODY HAS BEEN TOLD ABOUT.
   *
   * `spawn_rounds.delivered_at IS NULL` — the delivery queue's own condition
   * (chat/report-delivery.ts), which reads "this round's result is not yet
   * settled with respect to its parent".
   *
   * It rides this row because `spawn_report_state = 'awaiting'` is a claim on
   * a PERSON'S attention, and a claim like that has to be able to expire. See
   * its one reader in ptyd-cache: a worker that handed a decision back and has
   * since had its report delivered to its parent is not waiting on anybody.
   */
  /** Whether this chat has EVER opened a spawn round. Together with
   *  `owes_report`, distinguishes a freshly spawned worker awaiting its first
   *  message (0 rounds → still unreturned) from one whose rounds have all
   *  delivered/abandoned and was later unarchived or held open (≥1 rounds,
   *  `!owes_report` → already returned). */
  has_rounds: boolean;
  owes_report: boolean;
  /**
   * Is there an AGENT in this tab — something a message could be sent to?
   *
   * The decay clock's only exit is "send it a message", and a terminal or a
   * web view has no inbox: `noteUserMessage` has exactly one production caller
   * (ws.ts `submitSend`), which runs for runner-owned agent panes and nothing
   * else. A tab without one that decays is not resting, it is gone — see
   * tab-clock.ts.
   */
  has_agent: boolean;
}

/** The stored JSON array, or [] for anything unparseable. */
function parseArtifacts(raw: string): string[] {
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

const slimTabColumnsByDb = new WeakMap<Database.Database, string>();

function slimTabColumns(db: Database.Database): string {
  let cols = slimTabColumnsByDb.get(db);
  if (cols) return cols;
  cols = (db.pragma('table_info(tabs)') as { name: string }[])
    .filter((c) => c.name !== 'spawn_report')
    .map((c) => `"${c.name}"`)
    .join(', ');
  slimTabColumnsByDb.set(db, cols);
  return cols;
}

export class TabStore {
  constructor(private readonly db: Database.Database) {}

  create(input: {
    name: string;
    layout: LayoutNode;
    workspace_id: string;
    icon?: string;
    /** The tab this chat was spawned FROM, when something running in another
     *  chat asked for it. Not validated here — the caller resolves it (see
     *  routes/tabs.ts), and a dangling id is a tolerated state by design. */
    spawned_by?: string | null;
  }): Tab {
    const id = ulid();
    const slug = this.uniqueSlug();
    const now = Date.now();
    // A new tab has NO icon, and the rail renders `fallbackTabIcon(tab.id)`
    // until it gets one — derived from the id, so it is stable per row and
    // mostly distinct across rows, and stored nowhere. (NOT `DEFAULT_TAB_ICON`,
    // which is one constant glyph and would turn the icon column into an
    // undifferentiated stripe.)
    //
    // This used to be `randomTabIcon()`, which was worse than
    // meaningless: an icon nobody chose is what the generator reads as "this
    // tab already has one, hands off", so a random default did not merely fail
    // to describe the tab — it permanently prevented anything from describing
    // it. The icon now arrives from the chat's own subject (chat/headline.ts)
    // or from the picker, and both of those are better than a dice roll.
    const icon = input.icon ?? null;
    /**
     * A NEW CHAT GOES TO THE TOP OF THE UNPINNED BLOCK, not the end.
     *
     * This was `MAX(position) + 1` — append — and that was right while the
     * sidebar re-sorted unpinned rows by recency, because a chat created a
     * second ago was the most recent thing and went straight to the top
     * anyway. The order is the stored one now (shared/tab-order), so append
     * means the chat you just made is the LAST row, below everything.
     *
     * Measured on the live cockpit right after that change shipped: the
     * Personal workspace read oldest-first, `muxpad` from 13 May at the top
     * and `Backups` from last night at the bottom — fifteen rows away from
     * the "+" that made it. `MAX(position)` is also computed over every tab
     * in the workspace, retired ones included, so the number it appends after
     * is about a thousand rows the sidebar does not show.
     *
     * MIN - 1, which can go negative, and that is fine: the column is a sort
     * key with no other meaning, `reorder` rewrites it wholesale as indices,
     * and the pinned/unpinned split is made before the order is read, so a
     * new chat lands directly under the pinned block rather than above it.
     */
    const minPos =
      (
        this.db
          .prepare('SELECT COALESCE(MIN(position), 0) AS m FROM tabs WHERE workspace_id = ?')
          .get(input.workspace_id) as { m: number } | undefined
      )?.m ?? 0;
    const newPos = minPos - 1;
    // NEW tabs default to the tabbed presentation: a tab is primarily "one
    // full-size pane" (more panes appear as sub-tabs in the header strip),
    // with the bsplit mosaic available via the per-tab split toggle.
    // Existing rows keep whatever they have (their stored value / the
    // column's 'split' default) — this changes the default going forward
    // only.
    const view_mode = 'tabbed' as const;
    const spawned_by = input.spawned_by ?? null;
    this.db
      .prepare(
        'INSERT INTO tabs (id, slug, name, icon, layout, workspace_id, view_mode, created_at, updated_at, position, last_activity_at, spawned_by, clock_started_at, last_user_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        id,
        slug,
        input.name,
        icon,
        JSON.stringify(input.layout),
        input.workspace_id,
        view_mode,
        now,
        now,
        newPos,
        now,
        spawned_by,
        // Every chat is born with a full clock, INCLUDING a sub-chat — whose
        // column is then ignored for as long as its parent exists, because a
        // sub-chat does not decay at all (it retires when it delivers).
        // Stamping it anyway costs nothing and means a sub-chat ORPHANED by
        // its parent's deletion — which does become an ordinary decaying chat
        // — falls back to a real timestamp instead of a null nobody can
        // interpret.
        now,
        // `last_user_at`: making a chat IS a user touch, and it is the one the
        // global recency list ranks a brand-new chat by until the first message
        // lands. A chat spawned by an agent is stamped too — it appeared
        // because of something you set in motion, it appears ONCE (unlike an
        // output bump), and it nests under its parent anyway, so its own key
        // decides nothing on screen.
        now,
      );
    // team-muxpad: owned by whoever created it; private if its parent is.
    stampNewRow(this.db, 'tabs', id, { parentTabId: spawned_by });
    const own = readOwnerFields(this.db, 'tabs', id);
    return {
      ...own,
      id,
      slug,
      name: input.name,
      // Same rule as `row()`: absent, not null. A tab with no icon adds
      // nothing to the payload and nothing to the client's change-dedup
      // signature.
      ...(icon ? { icon } : {}),
      layout: input.layout,
      view_mode,
      // UNCONDITIONAL null, matching `row()`: a new chat follows the device's
      // theme, and the key has to be PRESENT for a client that coalesces
      // `tab.updated` onto this row to be able to see it change.
      theme: null,
      pinned: false,
      // A brand-new tab has had nothing happen in it yet — but it IS the most
      // recent thing the user did, and sorting it last (null = never) would
      // bury a just-created tab at the bottom of its workspace. Stamp it.
      last_activity_at: now,
      last_user_at: now,
      // Same rule as `icon`/`headline`: absent, not null, when there is no
      // parent — so the overwhelmingly common case adds nothing to the payload
      // or to the client's change-dedup signature.
      ...(spawned_by ? { spawned_by } : {}),
      created_at: now,
      updated_at: now,
    };
  }

  /**
   * Replace tab ordering across the listed ids within a workspace. Only the
   * PINNED block is manually ordered in the sidebar (unpinned tabs are
   * auto-sorted at read time), so in practice `ids` is the pinned set — but
   * `position` is still written for every id passed, and remains the final
   * deterministic tiebreak for unpinned tabs.
   */
  reorder(ids: string[]): void {
    const update = this.db.prepare('UPDATE tabs SET position = ? WHERE id = ?');
    this.db.transaction(() => {
      ids.forEach((id, idx) => update.run(idx, id));
    })();
  }

  private uniqueSlug(): string {
    const exists = this.db.prepare('SELECT 1 FROM tabs WHERE slug = ?');
    for (let i = 0; i < 100; i++) {
      const candidate = generateShortId();
      if (!exists.get(candidate)) return candidate;
    }
    throw new Error('unable to allocate unique slug');
  }

  getById(id: string): Tab | null {
    return this.row(this.db.prepare('SELECT * FROM tabs WHERE id = ?').get(id));
  }

  /**
   * Return the parent workspace_id for a tab. The shared `Tab` shape
   * doesn't surface workspace_id (it's a server-internal foreign key),
   * but route handlers + the WS upgrade path need it to inject
   * MUXPAD_WORKSPACE_ID into spawned shells and to scope tab-removed
   * events. Returns undefined for an unknown id.
   */
  getWorkspaceId(id: string): string | undefined {
    const row = this.db.prepare('SELECT workspace_id FROM tabs WHERE id = ?').get(id) as
      | { workspace_id: string }
      | undefined;
    return row?.workspace_id;
  }

  getBySlug(slug: string): Tab | null {
    return this.row(this.db.prepare('SELECT * FROM tabs WHERE slug = ?').get(slug));
  }

  list(): Tab[] {
    const rows = this.db
      .prepare('SELECT * FROM tabs ORDER BY position ASC, created_at ASC, id ASC')
      .all() as TabRow[];
    return rows.map((r) => this.row(r) as Tab);
  }

  /** Tabs belonging to a specific workspace, in display order.
   *  `omitReportText` excludes `spawn_report` in SQL so historical report TEXT
   *  never crosses the SQLite/JS boundary on list/boot reads. */
  listByWorkspace(workspaceId: string, opts?: { omitReportText?: boolean }): Tab[] {
    const columns = opts?.omitReportText ? slimTabColumns(this.db) : '*';
    const rows = this.db
      .prepare(
        `SELECT ${columns} FROM tabs WHERE workspace_id = ? ORDER BY position ASC, created_at ASC, id ASC`,
      )
      .all(workspaceId) as TabRow[];
    return rows.map((r) => this.row(r) as Tab);
  }

  /** One parent's detail metadata, including legacy report fallback. */
  listChildren(parentId: string): Tab[] {
    return this.db
      .prepare(`SELECT * FROM tabs WHERE spawned_by = ?
      ORDER BY position, created_at, id`)
      .all(parentId)
      .map((r) => this.row(r) as Tab);
  }

  /**
   * Indexed candidates only; no report TEXT crosses the SQLite/JS boundary.
   *
   * THIS MUST BE A SUPERSET OF WHAT DECORATION CALLS `corpus_live`
   * (ptyd-cache.ts decorateTab). The two are computed by different code in
   * different languages, and when they disagree the client is told by the
   * workspace poll that a row belongs in the corpus and by `/api/tabs/all`
   * that it does not — so the row blinks in and out of instant search and the
   * mention picker depending on which response landed last. The unread branch
   * below is exactly that bug, found by review: `heldLive` holds an unread
   * chat's lifecycle open however old its clock, and nothing here matched it.
   * `tabs-all.test.ts` asserts the superset property directly.
   */
  corpusCandidates(cutoff: number): Tab[] {
    const unparked = 'SELECT tab_id FROM panes WHERE parked_at IS NULL';
    return this.selected(
      `id IN (
      SELECT id FROM tabs WHERE pinned = 1
      UNION SELECT id FROM tabs INDEXED BY tabs_corpus_unread
        WHERE unread = 1 AND retired_at IS NULL
      UNION SELECT p.tab_id FROM panes p INDEXED BY panes_corpus_unread
        JOIN tabs t ON t.id = p.tab_id
        WHERE p.unread = 1 AND t.retired_at IS NULL
      UNION SELECT id FROM tabs WHERE retired_at IS NULL AND clock_started_at >= ?
      UNION SELECT id FROM tabs WHERE retired_at IS NULL AND clock_started_at IS NULL
      UNION SELECT id FROM tabs INDEXED BY tabs_corpus_nonagent WHERE retired_at IS NULL AND corpus_has_agent = 0
      UNION SELECT id FROM tabs WHERE retired_at IS NULL AND spawned_by IS NOT NULL
        AND EXISTS (SELECT 1 FROM tabs parent WHERE parent.id = tabs.spawned_by)
      UNION SELECT spawned_by FROM tabs INDEXED BY tabs_corpus_children
        WHERE retired_at IS NULL AND spawned_by IS NOT NULL
      UNION SELECT spawned_by FROM tabs INDEXED BY tabs_corpus_pinned
        WHERE pinned = 1 AND spawned_by IS NOT NULL
      UNION ${unparked}
    ) AND (retired_at IS NULL OR pinned = 1 OR id IN (${unparked}))`,
      [cutoff],
    );
  }

  unreadTabs(): Tab[] {
    return this.selected(`id IN (SELECT id FROM tabs WHERE unread = 1
      UNION SELECT tab_id FROM panes WHERE unread = 1)`);
  }

  /** Bounded historical metadata for name matches or archive-hit pane ids. */
  lookup(query: string, paneIds: string[], limit = 60, tabIds: string[] = []): Tab[] {
    if (tabIds.length)
      return this.selected(`id IN (${tabIds.map(() => '?').join(',')})`, tabIds, limit);
    if (paneIds.length) {
      return this.selected(
        `id IN (SELECT tab_id FROM panes WHERE id IN
        (${paneIds.map(() => '?').join(',')}))`,
        paneIds,
        limit,
      );
    }
    if (!query) return [];
    // Rank BEFORE the cap: a workspace-name match can cover thousands of
    // rows and must not crowd an exact historical chat-name match out of 60.
    return this.selected(
      `id IN (
      SELECT t.id FROM tabs t JOIN workspaces w ON w.id = t.workspace_id
      WHERE w.hidden = 0 AND (instr(lower(t.name), lower(?)) > 0
        OR instr(lower(coalesce(t.headline, '')), lower(?)) > 0
        OR instr(lower(w.name), lower(?)) > 0)
      ORDER BY CASE
        WHEN lower(t.name) = lower(?) THEN 0
        WHEN instr(lower(t.name), lower(?)) = 1 THEN 1
        WHEN instr(lower(t.name), lower(?)) > 0 THEN 2
        WHEN instr(lower(coalesce(t.headline, '')), lower(?)) > 0 THEN 3
        ELSE 4 END, t.last_user_at DESC, t.id
      LIMIT ?
    )`,
      [query, query, query, query, query, query, query, limit],
    );
  }

  private selected(where: string, params: unknown[] = [], limit?: number): Tab[] {
    // Enumerate columns from schema metadata rather than duplicating TabRow.
    // Exclude the large TEXT column in SQL, not after allocating it in JS.
    const columns = slimTabColumns(this.db);
    const rows = this.db
      .prepare(`SELECT ${columns} FROM tabs WHERE (${where})
      AND workspace_id IN (SELECT id FROM workspaces WHERE hidden = 0)
      ORDER BY position, created_at, id ${limit === undefined ? '' : 'LIMIT ?'}`)
      .all(...params, ...(limit === undefined ? [] : [limit]));
    return rows.map((r) => this.row(r) as Tab);
  }

  clockRowsFor(ids: string[]): TabClockRow[] {
    if (!ids.length) return [];
    return (
      this.db
        .prepare(`SELECT ${CLOCK_COLUMNS} FROM tabs WHERE id IN
      (${ids.map(() => '?').join(',')})`)
        .all(...ids) as RawClockRow[]
    ).map(toClockRow);
  }

  update(
    id: string,
    patch: {
      name?: string | undefined;
      slug?: string | undefined;
      icon?: string | undefined;
      layout?: LayoutNode | undefined;
      view_mode?: 'split' | 'tabbed' | undefined;
      /** The chat's own theme; `null` clears it back to the device default.
       *  `undefined` leaves it alone, like every other field here. */
      theme?: string | null | undefined;
    },
  ): Tab {
    const existing = this.getById(id);
    if (!existing) throw new Error(`tab ${id} not found`);
    const next = {
      name: patch.name ?? existing.name,
      slug: patch.slug ?? existing.slug,
      icon: patch.icon ?? existing.icon,
      layout: patch.layout ?? existing.layout,
      view_mode: patch.view_mode ?? existing.view_mode ?? 'split',
      // `?? existing` is wrong for this one: NULL is a value here — "follow
      // the device" — and the nullish coalesce would read it as "unchanged"
      // and leave the old theme on the row, so the chat could never be given
      // its default back.
      theme: patch.theme === undefined ? (existing.theme ?? null) : patch.theme,
    };
    const now = Date.now();
    this.db
      .prepare(
        'UPDATE tabs SET name = ?, slug = ?, icon = ?, layout = ?, view_mode = ?, theme = ?, updated_at = ? WHERE id = ?',
      )
      .run(
        next.name,
        next.slug,
        next.icon ?? null,
        JSON.stringify(next.layout),
        next.view_mode,
        next.theme,
        now,
        id,
      );
    return { ...existing, ...next, updated_at: now };
  }

  /**
   * Delete a tab — and START THE CLOCK on every child it orphans.
   *
   * There is no foreign key, deliberately (see migrations v27), so a child
   * survives its parent's deletion. What it survives AS changes, though: while
   * the parent existed it was a sub-chat, which has no clock and cannot decay;
   * the moment the parent is gone it is a root, and the clock it inherits is
   * `clock_started_at` — stamped at its BIRTH, and never once read since,
   * because a sub-chat's clock is not consulted.
   *
   * So a worker born ten days ago is `done: 'decayed'` the instant its parent
   * is deleted, still mid-job, with a full tile. That is not a rare shape.
   * `cron --new-tab` with `close_when_done` cascades the tab away on every
   * clean fire, and every pane carries MUXPAD_PANE_ID, so any agent that runs
   * `muxpad agent new` inside a cron-created tab leaves an orphan behind
   * minutes later. Even a young orphan inherits a PARTIAL clock it never had a
   * chance to reset.
   *
   * Promotion is an event, so it gets a clock the way every other promotion
   * into the live list does: fresh, from now. The chat has never had a clock
   * before this moment; starting it anywhere but now is claiming to know
   * something about a timer that was not running.
   *
   * Here rather than in `deleteTabCascade` because this is not the only door:
   * the workspace delete loops over tabs, and AppRegistry drops a tab whose
   * last pane went away. Three hand-written copies of the same rule is how two
   * of them end up disagreeing.
   */
  delete(id: string, at: number = Date.now()): void {
    this.db.transaction(() => {
      // ── AND THEIR OPEN ROUNDS END WITH THE PARENT ────────────────────────
      //
      // A spawn round is a question — "what did this worker produce for the
      // chat that asked?" — and deleting the asker unasks it. The row kept
      // `ended_at IS NULL` for ever instead: nothing closes a round but the
      // sub-chat lifecycle, and a promoted orphan is not a sub-chat any more,
      // so no turn of its will ever reach that code again. One round on this
      // machine had been open for 945 hours.
      //
      // Nothing is lost by closing it. The report, if one was ever written,
      // stays on the row; what ends is the claim that somebody is waiting for
      // it. Marked delivered for the same reason — there is nobody left to
      // deliver to, and an undelivered round is what the delivery sweep looks
      // for every minute.
      this.db
        .prepare(
          `UPDATE spawn_rounds SET ended_at = ?, delivered_at = COALESCE(delivered_at, ?)
            WHERE ended_at IS NULL
              AND tab_id IN (SELECT id FROM tabs WHERE spawned_by = ?)`,
        )
        .run(at, at, id);
      this.db.prepare('UPDATE tabs SET clock_started_at = ? WHERE spawned_by = ?').run(at, id);
      this.db.prepare('DELETE FROM tabs WHERE id = ?').run(id);
    })();
  }

  /**
   * Move a tab to a different workspace, dropping it at the end of the
   * target workspace's tab order. The tab's panes follow automatically
   * (they reference the tab, not the workspace). Throws if the tab or the
   * target workspace doesn't exist (the workspace_id FK enforces the latter).
   */
  setWorkspace(id: string, workspaceId: string): Tab {
    const existing = this.getById(id);
    if (!existing) throw new Error(`tab ${id} not found`);
    const maxPos =
      (
        this.db
          .prepare('SELECT COALESCE(MAX(position), -1) AS m FROM tabs WHERE workspace_id = ?')
          .get(workspaceId) as { m: number } | undefined
      )?.m ?? -1;
    const now = Date.now();
    this.db
      .prepare('UPDATE tabs SET workspace_id = ?, position = ?, updated_at = ? WHERE id = ?')
      .run(workspaceId, maxPos + 1, now, id);
    return { ...existing, updated_at: now };
  }

  /**
   * Manual "unread" flag — folded into the tab's attention dot alongside
   * the BEL-driven runtime attention. Set from the tab context menu,
   * cleared when the tab is next viewed (the /seen route). Best-effort:
   * a missing id is a silent no-op.
   */
  setUnread(id: string, unread: boolean): void {
    this.db.prepare('UPDATE tabs SET unread = ? WHERE id = ?').run(unread ? 1 : 0, id);
  }

  /**
   * Is this ONE tab manually flagged unread? A dedicated read because `row()`
   * deliberately doesn't hydrate the flag onto `Tab` (the list routes compute
   * the rolled-up `unread` themselves, and a half-populated field on getById
   * would be a trap — it silently reads `undefined`, which is exactly how the
   * per-pane /seen route's tab-clearing check failed the first time).
   */
  isUnread(id: string): boolean {
    const row = this.db.prepare('SELECT unread FROM tabs WHERE id = ?').get(id) as
      | { unread: number }
      | undefined;
    return !!row?.unread;
  }

  /**
   * Ids of the tabs in a workspace currently flagged unread, as one query
   * so the list/rollup routes can fold the flag without an N+1 of reads.
   */
  unreadIdsByWorkspace(workspaceId: string): Set<string> {
    const rows = this.db
      .prepare('SELECT id FROM tabs WHERE workspace_id = ? AND unread = 1')
      .all(workspaceId) as { id: string }[];
    return new Set(rows.map((r) => r.id));
  }

  /**
   * Pin (or unpin) a tab. Pinned tabs hold the top of their workspace's
   * sidebar block in the user's manual drag order; unpinned tabs below the
   * divider are auto-sorted by blocked/attention → recency (busy was dropped
   * from the sort: a working tab is not more urgent than a recent one, and
   * churning the order under a spinner made the list unreadable). Pinning is
   * therefore the way to opt a tab OUT of the shuffling. Best-effort: a
   * missing id is a silent no-op (same contract as setUnread).
   */
  setPinned(id: string, pinned: boolean): void {
    this.db.prepare('UPDATE tabs SET pinned = ? WHERE id = ?').run(pinned ? 1 : 0, id);
  }

  /**
   * Stamp the tab's last-activity time. Deliberately NOT touching
   * `updated_at`: that tracks structural edits (name/layout/icon) and clients
   * key cache invalidation off it — an every-minute pty bump would churn it.
   * Callers throttle (see tab-activity.ts); this is the raw write.
   */
  touchActivity(id: string, at: number = Date.now()): void {
    this.db.prepare('UPDATE tabs SET last_activity_at = ? WHERE id = ?').run(at, id);
  }

  /**
   * "The user looked at this" — `last_user_at` ALONE.
   *
   * Deliberately not `resetClock`, which writes `clock_started_at` in the same
   * statement. Opening a chat must not restart its decay: clicking down a
   * sidebar would otherwise un-archive everything you glanced at, and the
   * archive clock is supposed to measure neglect, not attention.
   *
   * It exists because the sidebar's order moved onto `userTouchAt` (see
   * shared/tab-order), and the two routes that mean "I am looking at this" —
   * POST /tabs/:id/seen on desktop, POST /panes/:id/seen on mobile — were
   * stamping `last_activity_at`, which the sort had just stopped reading.
   * Without this, opening a cold chat promoted it for exactly as long as it
   * took the next poll to disagree.
   *
   * MONOTONIC. A chat whose last real user message is newer than this glance
   * keeps the newer stamp — looking at something is weaker evidence than
   * sending to it, and the column is one number.
   */
  noteUserTouch(tabId: string, at: number = Date.now()): void {
    this.db
      .prepare(
        'UPDATE tabs SET last_user_at = ? WHERE id = ? AND (last_user_at IS NULL OR last_user_at < ?)',
      )
      .run(at, tabId, at);
  }

  /**
   * Restart this tab's decay clock. The raw write; the revival it is half of
   * lives in tab-clock.ts (`reviveChat`, which also clears any retirement —
   * a chat handed back onto an expired clock would be done again on the next
   * read).
   *
   * Harmless on a sub-chat, which has no clock: the column is written and
   * simply not read while the parent exists. It becomes meaningful again if
   * that parent is ever deleted.
   *
   * Deliberately not touching `updated_at`, for the same reason
   * `touchActivity` doesn't: that column tracks structural edits and clients
   * key cache invalidation off it.
   */
  resetClock(id: string, at: number = Date.now()): void {
    // `last_user_at` rides along in the SAME statement, and that is the whole
    // design of the column rather than a convenience. Its promise is "the last
    // act by the USER", and the acts that restart the decay clock are exactly
    // that set — v27 chose them for the same reason ("it measures your
    // attention rather than the machine's"). Writing it here makes the two
    // agree by construction: there is no second call site to forget, and no way
    // for the recency order and the clock to end up disagreeing about when you
    // were last here.
    //
    // Note what this does NOT catch, deliberately: `delete()` starts an
    // orphan's clock with its own UPDATE, because promoting a sub-chat to a
    // root is something the parent's deletion did, not something the user did
    // to the child.
    this.db
      .prepare('UPDATE tabs SET clock_started_at = ?, last_user_at = ? WHERE id = ?')
      .run(at, at, id);
  }

  /**
   * Every tab's lifecycle inputs, in ONE query.
   *
   * Resolving a single row needs another row — whether its `spawned_by`
   * parent still EXISTS is what decides between "a sub-chat, which retires on
   * delivery" and "a root, which decays" — and `decorateTab` runs per row on a
   * 5s sidebar poll, so a per-row lookup would be the hottest thing in the
   * app. The table is tens of rows on a real install, which makes reading all
   * of it once cheaper than the index lookups a smarter query would do.
   *
   * GLOBAL rather than per-workspace on purpose: a chat can be spawned from a
   * chat in ANOTHER workspace (a worker dropped into a project workspace, say),
   * and a workspace-scoped read would not find that parent — silently
   * promoting a live sub-chat to a decaying root.
   */
  clockRows(): TabClockRow[] {
    // Three flat scans instead of 2×N correlated EXISTS subqueries across
    // every historical tab row. Identical semantics to CLOCK_COLUMNS.
    const agentTabs = new Set(
      (
        this.db
          .prepare("SELECT DISTINCT tab_id FROM panes WHERE startup_cmd LIKE 'muxpad agent%'")
          .all() as { tab_id: string }[]
      ).map((r) => r.tab_id),
    );
    const roundRows = this.db
      .prepare(
        `SELECT tab_id, MAX(CASE WHEN delivered_at IS NULL THEN 1 ELSE 0 END) AS owes
           FROM spawn_rounds
          GROUP BY tab_id`,
      )
      .all() as { tab_id: string; owes: number }[];
    const roundTabs = new Set<string>();
    const owingTabs = new Set<string>();
    for (const r of roundRows) {
      roundTabs.add(r.tab_id);
      if (r.owes === 1) owingTabs.add(r.tab_id);
    }
    const rows = this.db
      .prepare(
        `SELECT id, spawned_by, pinned, clock_started_at, retired_at, retired_reason, spawn_report_state
           FROM tabs`,
      )
      .all() as Omit<RawClockRow, 'has_agent' | 'has_rounds' | 'owes_report'>[];
    return rows.map((r) =>
      toClockRow({
        ...r,
        has_agent: agentTabs.has(r.id) ? 1 : 0,
        has_rounds: roundTabs.has(r.id) ? 1 : 0,
        owes_report: owingTabs.has(r.id) ? 1 : 0,
      }),
    );
  }

  /**
   * ONE tab's lifecycle inputs.
   *
   * The counterpart to {@link clockRows}, and the reason both exist: a LIST
   * resolves every row and wants the whole table once, but a single
   * `tab.updated` — which fires on every rename, every turn, every activity
   * bump — wants one row, not thirty.
   *
   * Reading the whole table for a single decoration measurably cost: it more
   * than doubled `decorateTab` (296µs → 706µs on a 30-tab database) and pushed
   * the slower integration tests past their timeout. The list path is
   * unaffected because it pre-reads the index once and passes it down; this is
   * for everything else.
   */
  clockRow(id: string): TabClockRow | null {
    const r = this.db.prepare(`SELECT ${CLOCK_COLUMNS} FROM tabs WHERE tabs.id = ?`).get(id) as
      | RawClockRow
      | undefined;
    return r ? toClockRow(r) : null;
  }

  /**
   * The lifecycle inputs of every chat spawned DIRECTLY under `id`.
   *
   * The third member of the {@link clockRows} / {@link clockRow} family, for the
   * one question a single row cannot answer about itself: how much work it
   * started that is still running (see tab-clock.ts `tabLiveChildCount`). Goes
   * through the `tabs_spawned_by` index, so it stays a lookup rather than a
   * scan on the hot single-row decoration path.
   */
  childClockRows(id: string): TabClockRow[] {
    const rows = this.db
      .prepare(`SELECT ${CLOCK_COLUMNS} FROM tabs WHERE tabs.spawned_by = ?`)
      .all(id) as RawClockRow[];
    return rows.map(toClockRow);
  }

  /**
   * Retire a chat: it leaves the live list and joins the `done` group.
   *
   * NOT a delete, and the distinction is the whole model — the row, its panes,
   * its transcript and its place in the spawn tree all stay exactly where they
   * were, and the next message revives it ({@link unretire}). This is where
   * BOTH manual archive and a sub-chat's delivery land, because they are the
   * same state arrived at two ways.
   *
   * Idempotent on purpose: retiring a retired chat keeps the ORIGINAL stamp
   * and reason. A second turn-done on an already-delivered sub-chat must not
   * silently re-date it (the timestamp is what a `done` group sorts and labels
   * by), and an archive must not be overwritten by a later delivery.
   */
  retire(id: string, reason: RetireReason, at: number = Date.now()): boolean {
    const r = this.db
      .prepare(
        'UPDATE tabs SET retired_at = ?, retired_reason = ? WHERE id = ? AND retired_at IS NULL',
      )
      .run(at, reason, id);
    return r.changes > 0;
  }

  /** Bring a retired chat back. Its clock is restarted by the caller — see
   *  tab-clock.ts `reviveChat`, which does both in one act, because a chat
   *  un-retired onto an expired clock would be done again on the next read. */
  unretire(id: string): boolean {
    const r = this.db
      .prepare(
        'UPDATE tabs SET retired_at = NULL, retired_reason = NULL WHERE id = ? AND retired_at IS NOT NULL',
      )
      .run(id);
    return r.changes > 0;
  }

  /**
   * Write the nav row's second line, stamping the rate limiter's clock in the
   * same statement so the two can never disagree.
   *
   * Its own method rather than a field on `update()` for the reason
   * `touchActivity` is: `update()` bumps `updated_at`, which clients key cache
   * invalidation off, and a headline is not a structural edit to the tab.
   */
  setHeadline(id: string, headline: string, at: number = Date.now()): void {
    this.db
      .prepare('UPDATE tabs SET headline = ?, headline_at = ? WHERE id = ?')
      .run(headline, at, id);
  }

  /**
   * Advance the headline rate limiter WITHOUT writing a line.
   *
   * The clock must move on every ATTEMPT, not every success — otherwise a
   * chat that keeps coming back "unchanged", and more importantly one whose
   * model call keeps FAILING, is retried on every finished turn forever. The
   * expensive thing is the call, so the call is what the limiter counts.
   */
  touchHeadlineAt(id: string, at: number = Date.now()): void {
    this.db.prepare('UPDATE tabs SET headline_at = ? WHERE id = ?').run(at, id);
  }

  /**
   * Write a sub-chat's spawn report, stamping the attempt clock in the same
   * statement so the two can never disagree — `setHeadline`'s arrangement, for
   * `setHeadline`'s reason, including staying off `update()` and therefore off
   * `updated_at` (a report is not a structural edit to the tab).
   *
   * The TEXT and the STATE are written together and either may be null-ish:
   * `{report: null, state: 'none'}` is the child that produced nothing, and it
   * is a real answer rather than a failure. The failure is
   * {@link touchSpawnReportAt}, which writes neither.
   */
  setSpawnReport(id: string, write: SpawnReportWrite, at: number = Date.now()): void {
    this.db
      .prepare(
        `UPDATE tabs SET spawn_report = ?, spawn_report_state = ?, spawn_report_at = ?,
           spawn_artifacts = COALESCE(?, spawn_artifacts) WHERE id = ?`,
      )
      .run(
        write.report,
        write.state,
        at,
        // COALESCE, so a later round that finds none does not ERASE the link a
        // previous one published. An artifact does not stop existing.
        write.artifacts?.length ? JSON.stringify(write.artifacts) : null,
        id,
      );
  }

  /**
   * Write ONLY the artifacts — the urls and files a worker produced.
   *
   * Separate from {@link setSpawnReport} because the two have different failure
   * modes and that is the entire point: the report is a model's sentences and
   * can be refused, the artifacts are a regex over the same text and cannot.
   * `cross-ws` published a page, had its summary rejected for length, and showed
   * an empty card — the link has to land on the path where the sentences did
   * not.
   */
  setSpawnArtifacts(id: string, artifacts: readonly string[]): void {
    if (artifacts.length === 0) return;
    this.db
      .prepare('UPDATE tabs SET spawn_artifacts = ? WHERE id = ?')
      .run(JSON.stringify(artifacts), id);
  }

  /**
   * FORGET THE LAST ROUND'S VERDICT, because a new one is under way.
   *
   * `spawn_report` and `spawn_report_state` describe ONE round, and they were
   * outliving it. Measured live on `sidebar-fresh`: retired `delivered` with the
   * row still reading `spawn_report_state = 'awaiting'` from an earlier round,
   * so the card — which reads this column for the worker's state — insisted it
   * was waiting on the user about a job it had already delivered. `awaiting` and
   * `crashed` are the dangerous two, because both are facts we OBSERVED about a
   * moment that has passed, and both outrank an ordinary delivery on the card.
   *
   * Cleared when work RESUMES rather than corrected when it ends, because at the
   * moment a new round begins we know the old verdict is out of date and we do
   * not yet know the new one. Absence is honest for that gap; the card already
   * has a sentence for it.
   *
   * `spawn_report_at` is deliberately LEFT ALONE. It is the rate limiter's
   * clock, not a verdict, and handing a broken install a fresh call budget every
   * time a worker resumes is the failure `touchSpawnReportAt` exists to prevent.
   * The round-aware gate (see chat/spawn-report.ts) is what lets a genuine new
   * round through without clearing it.
   *
   * Artifacts stay too: they are urls and files that exist.
   */
  clearSpawnReport(id: string): void {
    this.db
      .prepare('UPDATE tabs SET spawn_report = NULL, spawn_report_state = NULL WHERE id = ?')
      .run(id);
  }

  /**
   * Advance the spawn-report rate limiter WITHOUT writing a report.
   *
   * `touchHeadlineAt`'s twin, and the same hard-won rule: the clock counts
   * ATTEMPTS, because the expensive thing is the call. A child whose model call
   * keeps failing — no login, an SDK import error, a reply that is not a report
   * — would otherwise spawn a fresh subprocess every time it finished a turn,
   * and a crashed child finishes turns in a loop.
   */
  touchSpawnReportAt(id: string, at: number = Date.now()): void {
    this.db.prepare('UPDATE tabs SET spawn_report_at = ? WHERE id = ?').run(at, id);
  }

  /**
   * Write the one-line label for what this worker was ASKED.
   *
   * Write-once in practice — the generator only ever runs for a child whose
   * column is empty — and off `update()` for the same reason `setHeadline` is:
   * `updated_at` is what clients key cache invalidation off, and a label landing
   * is not a structural edit to the tab.
   */
  setSpawnTask(id: string, task: string): void {
    this.db.prepare('UPDATE tabs SET spawn_task = ? WHERE id = ?').run(task, id);
  }

  /**
   * How this worker's result should come back: `instant`, `batch` or `none`.
   *
   * Only those three are stored — an unknown string is dropped rather than
   * written, so a typo at the CLI cannot invent a fourth delivery mode that
   * the barrier then falls through on.
   *
   * ── WHY `none` EXISTS ────────────────────────────────────────────────────
   * A sub-chat reports its result to its parent at the end of EVERY turn,
   * which is right for a worker sent out to do one job and wrong for a
   * standing one. The case that asked for it: a Watchlist alert-triage agent
   * taking ~100 watcher alerts a day and forwarding the few that matter. As a
   * sub-chat it delivered "ignored X" into the parent a hundred times a day,
   * which both flooded the parent's context and defeated the triage — so it
   * had been moved out to a detached top-level tab to stop it, giving up its
   * place in the drawer.
   *
   * `none` settles each round where it lands: the report is written, the
   * transcript keeps it, the round is stamped delivered-and-abandoned, and
   * nothing wakes the parent. It is OPT-IN and changes no default — an
   * ordinary sub-chat still reports the moment it finishes.
   */
  setSpawnDeliver(id: string, mode: string): void {
    if (mode !== 'instant' && mode !== 'batch' && mode !== 'none') return;
    this.db.prepare('UPDATE tabs SET spawn_deliver = ? WHERE id = ?').run(mode, id);
  }

  /**
   * RE-PARENT a chat, keeping its id and its panes.
   *
   * The rail and the work drawer are both derived from `spawned_by` alone
   * (web NavTree walks it to find a chat's top-level ancestor), so moving a
   * top-level chat into another chat's drawer is this column and nothing
   * else. That is the point: the pane id does not change, so anything routing
   * to the pane from outside — a watcher writing the id to a file — keeps
   * working across the move.
   *
   * `null` promotes it back to a top-level row. Cycle refusal belongs to the
   * caller: see `wouldCycle`.
   */
  setSpawnedBy(id: string, parentId: string | null): void {
    this.db.prepare('UPDATE tabs SET spawned_by = ? WHERE id = ?').run(parentId, id);
  }

  /**
   * Would making `parentId` the parent of `id` create a loop?
   *
   * A chat that is its own ancestor has no top-level row, so the rail cannot
   * place it. NavTree survives one (it gives up walking and promotes), but a
   * cycle also makes `childClockRows` recursion and the retirement sweep
   * nonsense — so it is refused at the door rather than tolerated.
   */
  wouldCycle(id: string, parentId: string): boolean {
    let cur: string | null = parentId;
    const seen = new Set<string>();
    while (cur) {
      if (cur === id) return true;
      if (seen.has(cur)) return true; // a pre-existing loop upstream
      seen.add(cur);
      const row = this.db.prepare('SELECT spawned_by AS p FROM tabs WHERE id = ?').get(cur) as
        | { p: string | null }
        | undefined;
      cur = row?.p ?? null;
    }
    return false;
  }

  /**
   * `batch` only when it was explicitly asked for. NULL is `instant`.
   *
   * THE DEFAULT IS ZERO LATENCY, which is a deliberate reversal. It shipped
   * the other way round for one bad reason — it preserved existing behaviour
   * — and the owner named the problem: "batch is default but that's weird
   * no?" It is. Holding a finished worker is the SPECIAL case: it is worth
   * doing for a survey, where twenty independent answers are wanted
   * together, and it costs the common case a parent sitting idle while work
   * it could act on is already done.
   *
   * So waiting is now something a caller asks for, and not waiting is what
   * happens if nobody thought about it — which is the right way round for a
   * default, because the failure of forgetting is then a few extra turns
   * rather than a result nobody sees for nine minutes.
   */
  spawnDeliver(id: string): 'instant' | 'batch' | 'none' {
    const row = this.db.prepare('SELECT spawn_deliver AS d FROM tabs WHERE id = ?').get(id) as
      | { d: string | null }
      | undefined;
    if (row?.d === 'batch') return 'batch';
    if (row?.d === 'none') return 'none';
    return 'instant';
  }

  /** When a spawn report was last ATTEMPTED for this chat; null if never. */
  spawnReportAt(id: string): number | null {
    const r = this.db.prepare('SELECT spawn_report_at FROM tabs WHERE id = ?').get(id) as
      | { spawn_report_at: number | null }
      | undefined;
    return r?.spawn_report_at ?? null;
  }

  /** When this tab's headline was last written; null if never. */
  headlineAt(id: string): number | null {
    const r = this.db.prepare('SELECT headline_at FROM tabs WHERE id = ?').get(id) as
      | { headline_at: number | null }
      | undefined;
    return r?.headline_at ?? null;
  }

  /**
   * "The user named this one." One-way by design: there is no unset. A tab
   * you have deliberately named should never be renamed out from under you,
   * and no plausible flow wants to hand that authority back to the machine.
   */
  setNameSticky(id: string): void {
    this.db.prepare('UPDATE tabs SET name_sticky = 1 WHERE id = ?').run(id);
  }

  isNameSticky(id: string): boolean {
    const r = this.db.prepare('SELECT name_sticky FROM tabs WHERE id = ?').get(id) as
      | { name_sticky: number }
      | undefined;
    return !!r?.name_sticky;
  }

  /**
   * "The user chose this glyph." One-way, like `setNameSticky`, and for a
   * sharper version of the same reason: the icon is how a row is found by
   * shape, so an icon you deliberately picked changing under you is worse than
   * a name doing it. There is no unset.
   *
   * Its own flag rather than a second meaning for `name_sticky`: renaming a
   * tab and choosing its glyph are separate acts, and doing one should not
   * silently freeze the other.
   */
  setIconSticky(id: string): void {
    this.db.prepare('UPDATE tabs SET icon_sticky = 1 WHERE id = ?').run(id);
  }

  isIconSticky(id: string): boolean {
    const r = this.db.prepare('SELECT icon_sticky FROM tabs WHERE id = ?').get(id) as
      | { icon_sticky: number }
      | undefined;
    return !!r?.icon_sticky;
  }

  /**
   * Write a GENERATED icon, stamping the anti-drift clock in the same
   * statement so the two can never disagree. Returns whether it wrote.
   *
   * Deliberately not `update()`: that bumps `updated_at`, which clients key
   * cache invalidation off. Same split, and the same reasoning, as
   * `setHeadline`.
   *
   * THE STICKY CHECK IS IN THE SQL, not left to the caller, because the caller
   * physically cannot do it safely. A generation reads the flag, then awaits a
   * model call — a CLI subprocess, up to 30 seconds — and only then writes. A
   * user picking an icon from the rail during that window would have their
   * choice silently destroyed, and since the PATCH sets `icon_sticky = 1` on
   * its way through, the row would afterwards be frozen on the GENERATOR's
   * glyph forever: the sticky flag protecting the very value it was set to
   * prevent. The predicate has to be evaluated at write time, in the same
   * statement, and SQLite is the only place that is true.
   */
  setIcon(id: string, icon: string, at: number = Date.now()): boolean {
    const r = this.db
      .prepare('UPDATE tabs SET icon = ?, icon_at = ? WHERE id = ? AND icon_sticky = 0')
      .run(icon, at, id);
    return r.changes > 0;
  }

  /**
   * Hand the icon back to the machine: no glyph, no clock, no sticky flag.
   *
   * The counterpart to `PATCH {icon: ''}` and the ONLY thing that lowers
   * `icon_sticky`. Stickiness is otherwise one-way by design, but "one-way"
   * has to mean "the generator can never take it back", not "the user can
   * never change their mind" — and clearing your own icon is about as explicit
   * as changing your mind gets.
   *
   * Without this the carve-out was a trap that did the opposite of its
   * docstring. `{icon: ''}` on a row that was ALREADY sticky — which is every
   * row anyone would want to clear, since picking an icon is what makes a row
   * sticky — left `icon = NULL, icon_sticky = 1`: frozen forever, `setIcon`
   * refusing every write, the row pinned to the fallback glyph with no way
   * back from any surface. Exactly the stranding the carve-out was added to
   * prevent.
   *
   * All three columns move together because any two of them without the third
   * is a state with no meaning: a clock for a glyph that is gone, or a sticky
   * flag guarding nothing.
   */
  releaseIcon(id: string): void {
    this.db
      .prepare('UPDATE tabs SET icon = NULL, icon_at = NULL, icon_sticky = 0 WHERE id = ?')
      .run(id);
  }

  /**
   * When this tab's icon was last written by the generator; null if it never
   * was — which means whatever glyph the row wears is a placeholder nobody
   * chose (see the ESTABLISHED note in chat/headline.ts).
   */
  iconAt(id: string): number | null {
    const r = this.db.prepare('SELECT icon_at FROM tabs WHERE id = ?').get(id) as
      | { icon_at: number | null }
      | undefined;
    return r?.icon_at ?? null;
  }

  private row(r: unknown): Tab | null {
    if (!r) return null;
    const x = r as TabRow;
    return {
      ...ownerFields(x),
      id: x.id,
      slug: x.slug,
      name: x.name,
      ...(x.icon ? { icon: x.icon } : {}),
      layout: JSON.parse(x.layout),
      view_mode: x.view_mode === 'tabbed' ? 'tabbed' : 'split',
      // UNCONDITIONAL, for the reason the two timestamps below give: clients
      // coalesce `tab.updated` onto a cached row, so a key omitted when it is
      // null would leave the previous theme sitting there — and "no theme" is
      // exactly the state you reach by clearing one.
      theme: x.theme ?? null,
      pinned: !!x.pinned,
      // Null (never observed) is a real state and stays null — see the
      // migration note; the ordering sinks nulls rather than faking a time.
      last_activity_at: x.last_activity_at ?? null,
      // UNCONDITIONAL, like `last_activity_at` and for the sharper version of
      // the same reason: clients coalesce `tab.updated` onto a cached row, so a
      // field omitted when it happens to be null would leave the previous value
      // sitting there. It is also the ONLY key the global list can be ordered
      // by, so a row that arrives without it does not sort low — it sorts by
      // the noisy column this exists to replace (see userTouchAt). v33
      // backfills every row, so the `?? null` is reachable only for a row
      // inserted by something that bypassed `create` above.
      last_user_at: x.last_user_at ?? null,
      // Same rule: null means "never summarised", which is permanent for any
      // tab without an agent session. Only present when non-null, so a chat
      // that has no headline adds nothing to the payload — and nothing to the
      // client's change-dedup signature.
      ...(x.headline ? { headline: x.headline } : {}),
      // Only when true, so every ordinary chat adds nothing to the payload —
      // and nothing to the client's change-dedup signature.
      ...(x.spawn_deliver === 'none' ? { standing: true } : {}),
      ...(x.name_sticky ? { name_sticky: true } : {}),
      // Absent, not null, when this chat has no parent — the common case, and
      // one that should not widen every payload. `clock_started_at` is
      // deliberately NOT surfaced next to it: what a client renders is the
      // EFFECTIVE clock (a child's is its parent's), which decorateTab
      // publishes as `clock`. Shipping the raw column too would put two
      // timestamps on one row that disagree for every child chat.
      ...(x.spawned_by ? { spawned_by: x.spawned_by } : {}),
      // THE SPAWN REPORT, present only when there is one — which for every chat
      // nobody spawned is never. Three null fields on every row of every
      // sidebar poll would be payload, and three more inputs to the client's
      // change-dedup signature, for a permanent non-state. `_at` rides on the
      // STATE rather than on its own: an attempt with nothing to show for it
      // (state NULL) is a rate-limiter fact the client has no use for, and
      // publishing the timestamp alone would put a report entry in the log with
      // nothing in it.
      // The ASK, published on its own: it exists from the child's first turn,
      // long before there is anything to report, and that is exactly when the
      // card needs it.
      ...(x.spawn_task ? { spawn_task: x.spawn_task } : {}),
      // Parsed here so no client ever has to. A malformed value reads as none —
      // it is a link list, and the honest degradation is showing no links.
      ...(x.spawn_artifacts ? { spawn_artifacts: parseArtifacts(x.spawn_artifacts) } : {}),
      ...(x.spawn_report_state
        ? {
            ...(x.spawn_report !== undefined ? { spawn_report: x.spawn_report } : {}),
            spawn_report_at: x.spawn_report_at,
            spawn_report_state: x.spawn_report_state as SpawnReportState,
          }
        : {}),
      // `icon_sticky` is deliberately NOT surfaced. Nothing on the client
      // branches on it — the picker sets it as a side effect of PATCHing an
      // icon, and the rail renders whatever glyph it is handed — so adding it
      // would only widen the payload and the change-dedup signature for a
      // field no renderer reads.
      created_at: x.created_at,
      updated_at: x.updated_at,
    };
  }
}
