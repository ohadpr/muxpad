import type Database from 'better-sqlite3';
import type { PtydCache } from './ptyd-cache.js';
import { PaneStore } from './store/PaneStore.js';
import { PrefStore } from './store/PrefStore.js';
import {
  type ClockIndex,
  childAwaitingReturn,
  clockIndex,
  isSubChat,
  resolveTabClock,
} from './tab-clock.js';

/**
 * A CAP ON FAN-OUT: how many sub-agents may be live at once.
 *
 * On one machine every worker is a harness process in RAM drawing on one shared
 * quota, and nothing stopped a parent from starting eight (or thirty) in a turn.
 * Two limits, both counting RUNNING sub-chats (not `done`, still awaiting
 * return via `childAwaitingReturn`, not `crashed`, and not dead in `cache` —
 * a delivered, crashed, or dead worker has freed its slot):
 *
 *   · per parent chat — pref `subagent_cap`, default {@link DEFAULT_SUBAGENT_CAP};
 *   · machine-wide — pref `agent_cap`, default {@link DEFAULT_AGENT_CAP}, over
 *     every live sub-chat on the install.
 *
 * Only a SPAWN is capped (an agent bootstrap with a parent). A root chat is a
 * person's own conversation, and the cron scheduler's fresh tabs go through
 * `bootstrapTab` directly rather than this route. `force` skips both: the
 * refusal is advice, not a lock.
 *
 * The refusal is the point as much as the limit: it teaches the move that
 * works — fan out in waves, collect results, reuse a finished worker.
 */
export const DEFAULT_SUBAGENT_CAP = 8;
export const DEFAULT_AGENT_CAP = 20;

/** A stored cap: a positive integer, or `off` for no limit. Anything else
 *  (a hand-edited row, a value from a newer build) is the default. */
export function readCap(raw: string | null, fallback: number): number {
  if (raw === 'off') return Number.POSITIVE_INFINITY;
  if (raw !== null && /^\d{1,4}$/.test(raw)) {
    const n = Number(raw);
    if (n >= 1) return n;
  }
  return fallback;
}

export function isCapValue(v: string): boolean {
  return v === 'off' || (/^\d{1,4}$/.test(v) && Number(v) >= 1);
}

/**
 * Does this sub-chat actually hold a running fan-out slot?
 *
 * Counting raw `!resolveTabClock(...).done` let a CRASHED worker hold a slot
 * forever (`fatal` keeps `retired_at IS NULL` with no `HOLD_FLOOR_MS` and no
 * decay clock), and let a dead-runner worker lock out its own replacement even
 * while `findLiveNamedChild` refused to reuse it as dead. A child that already
 * crashed, already returned its report (`!childAwaitingReturn`), or whose
 * runner gave up (`cache.isDead`) is no longer consuming a live worker slot.
 */
function countsTowardCap(
  index: ClockIndex,
  tabId: string,
  now: number,
  deadTabIds: ReadonlySet<string>,
): boolean {
  if (!isSubChat(index, tabId)) return false;
  if (resolveTabClock(index, tabId, now).done) return false;
  const row = index.get(tabId);
  if (!row) return false;
  if (row.spawn_report_state === 'crashed') return false;
  if (!childAwaitingReturn(row)) return false;
  if (deadTabIds.has(tabId)) return false;
  return true;
}

/** Sub-chats whose panes have all given up (`cache.getStatus(..., false) === 'dead'`). */
function deadChildTabIds(
  db: Database.Database,
  index: ClockIndex,
  now: number,
  cache?: PtydCache,
): Set<string> {
  const dead = new Set<string>();
  if (!cache) return dead;
  const candidateIds: string[] = [];
  for (const id of index.keys()) {
    if (isSubChat(index, id) && !resolveTabClock(index, id, now).done) candidateIds.push(id);
  }
  if (candidateIds.length === 0) return dead;
  const panesByTab = new PaneStore(db).byTabs(candidateIds);
  for (const id of candidateIds) {
    const panes = panesByTab.get(id) ?? [];
    if (panes.length > 0 && panes.every((p) => cache.getStatus(p.id, false) === 'dead')) {
      dead.add(id);
    }
  }
  return dead;
}

/** The refusal sentence, or null when the spawn may go ahead. */
export function fanoutRefusal(
  db: Database.Database,
  parentTabId: string,
  now: number = Date.now(),
  cache?: PtydCache,
): string | null {
  const prefs = new PrefStore(db);
  const perChat = readCap(prefs.get('subagent_cap'), DEFAULT_SUBAGENT_CAP);
  const machine = readCap(prefs.get('agent_cap'), DEFAULT_AGENT_CAP);
  if (perChat === Number.POSITIVE_INFINITY && machine === Number.POSITIVE_INFINITY) return null;
  const index = clockIndex(db);
  const dead = deadChildTabIds(db, index, now, cache);
  let mine = 0;
  let all = 0;
  for (const [id, row] of index) {
    if (!countsTowardCap(index, id, now, dead)) continue;
    all++;
    if (row.spawned_by === parentTabId) mine++;
  }
  const advice =
    'Fan out in waves: end your turn and let the running ones report (each result frees a slot), ' +
    'batch fewer briefs per wave, or give the next brief to a worker that already reported with ' +
    '`muxpad agent send <paneId>`. If this one genuinely cannot wait, pass --force.';
  if (mine >= perChat)
    return `this chat already has ${mine} sub-agents running — the cap is ${perChat} per chat. ${advice}`;
  if (all >= machine)
    return `${all} sub-agents are already running on this machine — the machine-wide cap is ${machine}. ${advice}`;
  return null;
}
