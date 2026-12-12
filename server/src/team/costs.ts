import type Database from 'better-sqlite3';
import { ChatActionStore } from '../store/ChatActionStore.js';
import { recordAudit } from './audit.js';
import { teamAuthConfig } from './identity.js';

/**
 * PER-AGENT AND PER-PERSON COST CAPS (milestone 7).
 *
 * One shared Trayo model account pays for every agent (DECISIONS), so the
 * brake is here. The Claude runner reports the SDK's `total_cost_usd` after
 * every turn — a RUNNING total per SDK session, not a per-turn figure — and
 * this file turns it into per-turn spend, attributed to the chat and to the
 * chat's owner at that moment.
 *
 * Caps are over a ROLLING 24 HOURS (no timezone to agree on, no midnight
 * stampede):
 *
 *   MUXPAD_COST_CAP_USER_USD   per person, summed over all their chats.
 *                              A person's own `daily_cap_usd` (set by an
 *                              admin) overrides it.
 *   MUXPAD_COST_CAP_AGENT_USD  per chat (tab: a chat and its own panes).
 *
 * Unset or 0 = no cap. Over a cap, new sends to the chat are refused with a
 * message that says which cap and how much, the owner's crons that would spend
 * against it are switched off, and the chat gets a card. A turn that is
 * already running is not interrupted — the cap is checked at the door.
 *
 * The numbers are the SDK's ESTIMATE, not a bill. Codex/Cursor backends do not
 * report cost and are not counted.
 */
export const WINDOW_MS = 24 * 60 * 60_000;

export interface CapConfig {
  userUsd: number | null;
  agentUsd: number | null;
}

const num = (v: string | undefined): number | null => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
};

export function capConfig(env: NodeJS.ProcessEnv = process.env): CapConfig {
  return {
    userUsd: num(env.MUXPAD_COST_CAP_USER_USD),
    agentUsd: num(env.MUXPAD_COST_CAP_AGENT_USD),
  };
}

const hasUsage = (db: Database.Database) =>
  !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'usage_events'").get();

/**
 * Record one turn's spend from the session's running total. Returns the delta
 * actually added (0 for a repeat, a zeroed crash result, or an unknown pane).
 */
export function recordUsage(
  db: Database.Database,
  input: { paneId: string; session: string; totalUsd: number; now?: number },
): number {
  if (!hasUsage(db) || !Number.isFinite(input.totalUsd) || input.totalUsd <= 0) return 0;
  // The baseline and the ledger row commit TOGETHER (review R1, A8): a failure
  // between them used to save the new total with no event, so a retry of the
  // same report computed a zero delta and the spend was gone.
  const delta = db.transaction(() => recordUsageTx(db, input))();
  maybePruneUsage(db);
  return delta;
}

function recordUsageTx(
  db: Database.Database,
  input: { paneId: string; session: string; totalUsd: number; now?: number },
): number {
  const now = input.now ?? Date.now();
  const prev = db
    .prepare('SELECT last_total FROM usage_sessions WHERE session_id = ?')
    .get(input.session) as { last_total: number } | undefined;
  // A running total that went DOWN was reset (a /clear): everything in it is new.
  const delta = !prev
    ? input.totalUsd
    : input.totalUsd >= prev.last_total
      ? input.totalUsd - prev.last_total
      : input.totalUsd;
  db.prepare(
    `INSERT INTO usage_sessions (session_id, last_total, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(session_id) DO UPDATE SET last_total = excluded.last_total, updated_at = excluded.updated_at`,
  ).run(input.session, input.totalUsd, now);
  if (delta <= 0) return 0;
  const row = db
    .prepare(
      'SELECT t.id AS tab_id, t.owner_id, COALESCE(t.budget_root, t.id) AS root FROM panes p JOIN tabs t ON t.id = p.tab_id WHERE p.id = ?',
    )
    .get(input.paneId) as { tab_id: string; owner_id: string | null; root: string } | undefined;
  db.prepare(
    'INSERT INTO usage_events (at, pane_id, tab_id, owner_id, session_id, cost_usd, budget_root) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(
    now,
    input.paneId,
    row?.tab_id ?? null,
    row?.owner_id ?? null,
    input.session,
    delta,
    row?.root ?? null,
  );
  return delta;
}

export function spentByUser(db: Database.Database, userId: string, now = Date.now()): number {
  if (!hasUsage(db)) return 0;
  return (
    (
      db
        .prepare('SELECT SUM(cost_usd) AS s FROM usage_events WHERE owner_id = ? AND at > ?')
        .get(userId, now - WINDOW_MS) as { s: number | null }
    ).s ?? 0
  );
}

export function spentByTab(db: Database.Database, tabId: string, now = Date.now()): number {
  if (!hasUsage(db)) return 0;
  return (
    (
      db
        // A chat's spend includes what its CURRENT panes spent elsewhere: a
        // pane moved into a fresh tab carries its history (review R1, A4).
        .prepare(
          `SELECT SUM(cost_usd) AS s FROM usage_events
            WHERE (tab_id = ? OR pane_id IN (SELECT id FROM panes WHERE tab_id = ?)) AND at > ?`,
        )
        .get(tabId, tabId, now - WINDOW_MS) as { s: number | null }
    ).s ?? 0
  );
}

/**
 * Review R2 (B4): the chats in a tab's SPAWN TREE — up `spawned_by` to the
 * root, then every descendant. A sub-agent shares its spawner's agent budget,
 * so `muxpad agent new` cannot reset the per-agent cap. UNION (not UNION ALL)
 * stops on a cycle.
 */
const TREE_CTE = `WITH RECURSIVE
  up(id, parent) AS (
    SELECT id, spawned_by FROM tabs WHERE id = ?
    UNION SELECT t.id, t.spawned_by FROM tabs t JOIN up ON t.id = up.parent
  ),
  root(id) AS (SELECT id FROM up WHERE parent IS NULL OR parent NOT IN (SELECT id FROM tabs)
               UNION SELECT ?),
  tree(id) AS (
    SELECT id FROM root
    UNION SELECT t.id FROM tabs t JOIN tree ON t.spawned_by = tree.id
  )`;

export function spentByTree(db: Database.Database, tabId: string, now = Date.now()): number {
  if (!hasUsage(db)) return 0;
  return (
    (
      db
        .prepare(
          // Review R3 (F5): by the tree's DURABLE root, recorded with each
          // spend — so a deleted parent's spend stays in its tree. Plus, as
          // before, the live tree's tabs and panes (rows from before the
          // root was recorded, and panes moved in).
          `${TREE_CTE}
           SELECT SUM(cost_usd) AS s FROM usage_events
            WHERE at > ?
              AND (budget_root = (SELECT COALESCE(budget_root, id) FROM tabs WHERE id = ?)
                   OR tab_id IN (SELECT id FROM tree)
                   OR pane_id IN (SELECT id FROM panes WHERE tab_id IN (SELECT id FROM tree)))`,
        )
        .get(tabId, tabId, now - WINDOW_MS, tabId) as { s: number | null }
    ).s ?? 0
  );
}

export interface CapBreach {
  scope: 'user' | 'agent' | 'unmetered';
  spent: number;
  cap: number;
  message: string;
}

const usd = (n: number) => `$${n.toFixed(2)}`;

function userCap(db: Database.Database, userId: string, cfg: CapConfig): number | null {
  const own = (
    db.prepare('SELECT daily_cap_usd FROM users WHERE id = ?').get(userId) as
      | { daily_cap_usd: number | null }
      | undefined
  )?.daily_cap_usd;
  return typeof own === 'number' && own > 0 ? own : cfg.userUsd;
}

/** Is spending blocked for this owner / chat right now? Null = go ahead. */
export function capBreach(
  db: Database.Database,
  who: { ownerId?: string | null; tabId?: string | null },
  opts: { cfg?: CapConfig; now?: number } = {},
): CapBreach | null {
  if (!hasUsage(db)) return null;
  const cfg = opts.cfg ?? capConfig();
  const now = opts.now ?? Date.now();
  if (who.tabId && cfg.agentUsd) {
    const spent = spentByTree(db, who.tabId, now);
    if (spent >= cfg.agentUsd)
      return {
        scope: 'agent',
        spent,
        cap: cfg.agentUsd,
        message: `this chat (with the sub-agents in its tree) has spent ${usd(spent)} in the last 24h, over its ${usd(cfg.agentUsd)} cap (MUXPAD_COST_CAP_AGENT_USD). It accepts work again as the window rolls; an admin can raise the cap.`,
      };
  }
  if (who.ownerId) {
    const cap = userCap(db, who.ownerId, cfg);
    if (cap) {
      const spent = spentByUser(db, who.ownerId, now);
      if (spent >= cap)
        return {
          scope: 'user',
          spent,
          cap,
          message: `the owner's agents have spent ${usd(spent)} in the last 24h, over their ${usd(cap)} cap. It accepts work again as the window rolls; an admin can raise the cap (Settings → Team).`,
        };
    }
  }
  return null;
}

/** The breach, if any, for a send to this pane. */
export function capBreachForPane(db: Database.Database, paneId: string): CapBreach | null {
  if (!hasUsage(db)) return null;
  const row = db
    .prepare(
      'SELECT t.id AS tab_id, t.owner_id FROM panes p JOIN tabs t ON t.id = p.tab_id WHERE p.id = ?',
    )
    .get(paneId) as { tab_id: string; owner_id: string | null } | undefined;
  if (!row) return null;
  return (
    capBreach(db, { ownerId: row.owner_id, tabId: row.tab_id }) ??
    unmeteredBreach(db, paneId, row.owner_id)
  );
}

/**
 * Backends that report no spend cannot run under a cap (review R1, A7): every
 * turn would read as free, so the cap would never stop them. Refused at
 * admission — "usage unavailable" is not zero spend.
 */
const UNMETERED = /--backend(?:\s+|=)(codex(?:-app)?|cursor|antigravity)\b/;
function unmeteredBreach(
  db: Database.Database,
  paneId: string,
  ownerId: string | null,
  cfg: CapConfig = capConfig(),
): CapBreach | null {
  const cmd = (
    db.prepare('SELECT startup_cmd FROM panes WHERE id = ?').get(paneId) as
      | { startup_cmd: string | null }
      | undefined
  )?.startup_cmd;
  const backend = cmd?.match(UNMETERED)?.[1];
  if (!backend) return null;
  const cap = cfg.agentUsd ?? (ownerId ? userCap(db, ownerId, cfg) : cfg.userUsd);
  if (!cap) return null;
  return {
    scope: 'unmetered',
    spent: 0,
    cap,
    message: `the ${backend} backend reports no usage, so it cannot run while a spending cap is set — use a Claude chat, or ask an admin to lift the cap.`,
  };
}

/**
 * After a turn's spend is recorded: if it pushed the chat or its owner over a
 * cap for the first time in this window, say so ONCE — a card in the chat and
 * an audit line — and switch off the crons that would keep spending against
 * it. Returns the ids of crons it disabled.
 */
export function onSpend(
  db: Database.Database,
  paneId: string,
  deps: { disableCron?: (id: string, why: string) => void } = {},
): string[] {
  const breach = capBreachForPane(db, paneId);
  if (!breach) return [];
  const row = db
    .prepare(
      'SELECT t.id AS tab_id, t.owner_id FROM panes p JOIN tabs t ON t.id = p.tab_id WHERE p.id = ?',
    )
    .get(paneId) as { tab_id: string; owner_id: string | null };
  // Once per window per scope: has a card for this breach been written since
  // the spend that caused it started counting?
  const since = Date.now() - WINDOW_MS;
  const key =
    breach.scope === 'agent' ? `cost.cap:agent:${row.tab_id}` : `cost.cap:user:${row.owner_id}`;
  const already = db
    .prepare("SELECT 1 FROM audit_log WHERE verb = 'cost.cap' AND target = ? AND at > ?")
    .get(key, since);
  if (already) return [];
  recordAudit(db, {
    verb: 'cost.cap',
    target: key,
    detail: { spent: breach.spent, cap: breach.cap, pane: paneId },
  });
  try {
    new ChatActionStore(db).record({
      pane_id: paneId,
      kind: 'cost.cap',
      title:
        breach.scope === 'agent' ? 'This chat hit its cost cap' : "The owner's cost cap was hit",
      body: breach.message,
      state: 'failed',
    });
  } catch {
    /* the cap holds whether or not the card could be written */
  }
  // The crons that would keep spending against the breached cap.
  const crons = (
    breach.scope === 'agent'
      ? db
          .prepare(
            'SELECT c.id FROM crons c JOIN panes p ON p.id = c.target_pane WHERE p.tab_id = ? AND c.enabled = 1',
          )
          .all(row.tab_id)
      : db.prepare('SELECT id FROM crons WHERE owner_id = ? AND enabled = 1').all(row.owner_id)
  ) as { id: string }[];
  for (const c of crons) deps.disableCron?.(c.id, breach.message);
  return crons.map((c) => c.id);
}

/** For Settings → Team and `muxpad usage`. */
export function usageSummary(
  db: Database.Database,
  now = Date.now(),
  /** Which chats the caller can see (absent: all — the install, admins). */
  viewer?: (tabId: string) => boolean,
) {
  const cfg = capConfig();
  if (!hasUsage(db)) return { window_hours: 24, caps: cfg, users: [], agents: [] };
  const since = now - WINDOW_MS;
  const users = db
    .prepare(
      `SELECT u.id, u.email, u.daily_cap_usd, COALESCE(SUM(e.cost_usd), 0) AS spent
       FROM users u LEFT JOIN usage_events e ON e.owner_id = u.id AND e.at > ?
       GROUP BY u.id ORDER BY spent DESC`,
    )
    .all(since) as { id: string; email: string; daily_cap_usd: number | null; spent: number }[];
  const allAgents = db
    .prepare(
      `SELECT e.tab_id, t.name, u.email AS owner, SUM(e.cost_usd) AS spent
       FROM usage_events e INDEXED BY usage_at
       LEFT JOIN tabs t ON t.id = e.tab_id LEFT JOIN users u ON u.id = e.owner_id
       WHERE e.at > ? GROUP BY e.tab_id ORDER BY spent DESC`,
    )
    .all(since) as { tab_id: string; name: string | null; owner: string | null; spent: number }[];
  // Review R1 (A6): per-CHAT rows only for chats the caller can see — before
  // the top-50 cut, so a private chat neither shows nor takes a slot. The
  // per-person totals above stay team-wide (that is the cap's ledger).
  const tabExists = db.prepare('SELECT 1 FROM tabs WHERE id = ?');
  const agents = allAgents
    .filter((a) => !viewer || (!!tabExists.get(a.tab_id) && viewer(a.tab_id)))
    .slice(0, 50);
  return {
    window_hours: 24,
    caps: cfg,
    users: users.map((u) => ({ ...u, cap: u.daily_cap_usd ?? cfg.userUsd })),
    agents: agents.map((a) => ({ ...a, cap: cfg.agentUsd })),
  };
}

/**
 * Review R2 (B4): spend is known only when a turn ENDS, so the caps cannot
 * see turns that are running. What bounds the overshoot is how many may run
 * at once for one person: MUXPAD_MAX_ACTIVE_TURNS_PER_USER (default 8 in team
 * mode; 0 = no limit; off in solo mode). `running` is the panes with a turn
 * in flight; returns why a new turn on `paneId` must wait, or null.
 */
export function turnLimitBreach(
  db: Database.Database,
  paneId: string,
  running: Iterable<string>,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  if (teamAuthConfig(env).mode === 'off') return null;
  const raw = env.MUXPAD_MAX_ACTIVE_TURNS_PER_USER;
  const limit = raw === undefined || raw.trim() === '' ? 8 : Number(raw);
  if (!Number.isFinite(limit) || limit <= 0) return null;
  const ownerOf = db.prepare(
    'SELECT t.owner_id FROM panes p JOIN tabs t ON t.id = p.tab_id WHERE p.id = ?',
  );
  const owner = (ownerOf.get(paneId) as { owner_id: string | null } | undefined)?.owner_id;
  if (!owner) return null;
  let n = 0;
  for (const id of running) {
    if (id === paneId) continue;
    if ((ownerOf.get(id) as { owner_id: string | null } | undefined)?.owner_id === owner) n++;
  }
  return n >= limit
    ? `this person already has ${n} turns running at once (MUXPAD_MAX_ACTIVE_TURNS_PER_USER=${limit}); it starts when one finishes`
    : null;
}

/**
 * Review R2 (D8): usage older than the retention window is deleted (default
 * 90 days, MUXPAD_USAGE_RETENTION_DAYS). Caps and the dashboard read 24h; the
 * audit log, not this ledger, is the permanent record. Session baselines
 * (usage_sessions) are kept, so a resumed session is not charged twice.
 * Returns how many rows went.
 */
export function pruneUsage(
  db: Database.Database,
  opts: { keepDays?: number; now?: number } = {},
): number {
  if (!hasUsage(db)) return 0;
  const env = Number(process.env.MUXPAD_USAGE_RETENTION_DAYS);
  const days = opts.keepDays ?? (Number.isFinite(env) && env > 0 ? env : 90);
  const cutoff = (opts.now ?? Date.now()) - Math.max(days, 2) * 86_400_000;
  return db.prepare('DELETE FROM usage_events WHERE at < ?').run(cutoff).changes;
}

let lastPrune = 0;
/** At most once an hour, from the spend path. */
export function maybePruneUsage(db: Database.Database, now = Date.now()): void {
  if (now - lastPrune < 3_600_000) return;
  lastPrune = now;
  try {
    pruneUsage(db, { now });
  } catch {
    /* housekeeping never blocks a spend record */
  }
}
