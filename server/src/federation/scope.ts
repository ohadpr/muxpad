import type { ChatEvent, Tab, Workspace } from '@muxpad/shared';
import type Database from 'better-sqlite3';
import type { Hono } from 'hono';
import { parseTailEvents } from '../chat/last-message.js';
import { readTranscriptForPane } from '../chat/transcript-access.js';
import { PtydCache, decorateWorkspace } from '../ptyd-cache.js';
import { AgentSessionStore } from '../store/AgentSessionStore.js';
import { WorkspaceStore } from '../store/WorkspaceStore.js';
import { clockSnapshot } from '../tab-clock.js';
import { tabLifecycle } from '../tab-clock.js';
import { orderedTabsForWorkspace } from '../tab-list.js';
import { UserStore } from '../team/UserStore.js';
import type { UserRow } from '../team/UserStore.js';
import { canSeeTab } from '../team/access.js';
import { runAs } from '../team/actor.js';
import type { Principal } from '../team/identity.js';
import { makeRowFilter } from '../team/list-filter.js';
import type { FedEnv } from './listener.js';

/**
 * WHAT A PERSON'S FEDERATED VIEW HOLDS — decided HERE, on the team instance.
 *
 * The personal side receives only what survives these queries; it never gets
 * a wider list to trim. Same principle as the archive's node-side scope
 * filter (team/archive-r3.test.ts): the side that owns the rows filters them.
 *
 * ── ADMIN IS A CAPABILITY, NOT A LENS ─────────────────────────────────────
 * The caller is judged as a MEMBER, whatever their role. An admin browsing
 * the team app sees everyone's private chats because admin rules say so
 * (access.ts seeOwned); the federated view does not inherit that. Private
 * stays private: another person's private chat — or a chat in another
 * person's private workspace — never crosses, under any scope, to anyone.
 *
 * ── TWO SCOPES ────────────────────────────────────────────────────────────
 *   mine  (default)  chats the caller OWNS, private ones included.
 *   team             mine + every chat a member may watch: team-visible chats
 *                    in team-visible workspaces (or in the caller's own
 *                    private workspace). This is the team app's member view.
 *
 * Why "mine" is the default and not the member view: team mode is
 * team-visible BY DEFAULT, so the member view is every colleague's chat — the
 * "i dont want to pull alona's views" the owner ruled out. There is no
 * per-person "shared with me" in team mode yet; when there is, it belongs in
 * `mine`. See docs/team/FEDERATION.md, "Visibility".
 */

export type FedScope = 'mine' | 'team';

export function parseScope(raw: string | undefined): FedScope | null {
  if (raw === undefined || raw === '' || raw === 'mine') return 'mine';
  if (raw === 'team') return 'team';
  return null;
}

/** The caller as the access rules should see them: a member, always. */
export function memberLens(user: UserRow): Principal {
  return { kind: 'user', user: { ...user, role: 'member' } };
}

export interface FedChat {
  id: string;
  name: string;
  headline: string | null;
  icon: string | null;
  workspace: { id: string; name: string } | null;
  /** The owner's login, or null for an install-made chat. */
  owner: string | null;
  mine: boolean;
  visibility: 'team' | 'private';
  status: string | null;
  last_activity_at: number | null;
  created_at: number;
  /**
   * Where this chat opens in THIS instance's own UI (`/w/<ws>/t/<tab>`), so
   * the reading side can link straight to it rather than to the front page.
   * Null when the slugs are missing. Added after the first federation build:
   * an older peer omits it and the reader falls back to the instance's root.
   */
  path: string | null;
  /**
   * The chat's clock ran out — the SAME rule (tab-clock.ts) that files a local
   * chat under "older chats", decided here on the instance that owns the
   * clock. An older peer omits it; the reader treats absent as live.
   */
  done: boolean;
}

interface Row {
  id: string;
  name: string;
  headline: string | null;
  icon: string | null;
  workspace_id: string;
  ws_name: string | null;
  owner_id: string | null;
  owner_email: string | null;
  visibility: 'team' | 'private';
  status: string | null;
  last_activity_at: number | null;
  created_at: number;
  tab_slug: string | null;
  ws_slug: string | null;
}

function toChat(r: Row, user: UserRow, done = false): FedChat {
  return {
    id: r.id,
    name: r.name,
    headline: r.headline,
    icon: r.icon,
    workspace: r.ws_name ? { id: r.workspace_id, name: r.ws_name } : null,
    owner: r.owner_email,
    mine: r.owner_id === user.id,
    visibility: r.visibility,
    status: r.status,
    last_activity_at: r.last_activity_at,
    created_at: r.created_at,
    path:
      r.ws_slug && r.tab_slug
        ? `/w/${encodeURIComponent(r.ws_slug)}/t/${encodeURIComponent(r.tab_slug)}`
        : null,
    done,
  };
}

/** A chat is a live (not retired) tab holding an agent session. */
const IS_CHAT = `t.retired_at IS NULL AND EXISTS (
  SELECT 1 FROM panes p JOIN agent_sessions s ON s.pane_id = p.id WHERE p.tab_id = t.id)`;

export function listChatsFor(
  db: Database.Database,
  user: UserRow,
  scope: FedScope,
  limit = 500,
): FedChat[] {
  // The scope is in the SQL: a row outside it is never read into memory.
  const rows = db
    .prepare(
      `SELECT t.id, t.name, t.headline, t.icon, t.workspace_id, w.name AS ws_name,
              t.owner_id, u.email AS owner_email, t.visibility,
              (SELECT s.status FROM panes p JOIN agent_sessions s ON s.pane_id = p.id
                WHERE p.tab_id = t.id ORDER BY p.created_at LIMIT 1) AS status,
              t.last_activity_at, t.created_at, t.slug AS tab_slug, w.slug AS ws_slug
         FROM tabs t
         LEFT JOIN workspaces w ON w.id = t.workspace_id
         LEFT JOIN users u ON u.id = t.owner_id
        WHERE ${IS_CHAT}
          AND (
                t.owner_id = @me
             OR (@wide = 1
                 AND t.visibility = 'team'
                 AND (COALESCE(w.visibility, 'team') = 'team' OR w.owner_id = @me))
          )
        ORDER BY COALESCE(t.last_activity_at, t.created_at) DESC
        LIMIT @limit`,
    )
    .all({ me: user.id, wide: scope === 'team' ? 1 : 0, limit }) as Row[];
  // Belt and braces: every row must also pass the member-lens rule the team
  // app itself enforces. Should the SQL above ever drift wider, this holds.
  const lens = memberLens(user);
  const now = Date.now();
  return rows
    .filter((r) => canSeeTab(db, lens, r.id))
    .map((r) => toChat(r, user, tabLifecycle(db, r.id, now).done));
}

/** Most a single open ships: the recent tail, like the chat socket's first window. */
const EVENTS_TAIL_BYTES = 256 * 1024;
const MAX_EVENTS = 600;

/**
 * A chat's recent history, if this person may WATCH it as a member. Opening
 * is not limited to the list scope (a link to a team-visible chat opens), but
 * it is limited to the member lens: a chat another person made private is
 * `null` — indistinguishable from one that does not exist.
 */
export async function chatEventsFor(
  db: Database.Database,
  user: UserRow,
  tabId: string,
): Promise<{ chat: FedChat; events: ChatEvent[]; complete: boolean } | null> {
  // THE TEAM APP'S OWN RULE for this person — what a browser session of theirs
  // may open — and any live tab, not only one whose runner has registered: a
  // chat created a second ago is in their rail before its agent is up.
  const exists = db.prepare('SELECT 1 FROM tabs WHERE id = ? AND retired_at IS NULL').get(tabId);
  if (!exists || !canSeeTab(db, { kind: 'user', user }, tabId)) return null;
  const chat = chatRow(db, user, tabId);
  if (!chat) return null;
  const pane = db
    .prepare(
      `SELECT p.id FROM panes p JOIN agent_sessions s ON s.pane_id = p.id
        WHERE p.tab_id = ? ORDER BY p.created_at LIMIT 1`,
    )
    .get(tabId) as { id: string } | undefined;
  if (!pane) return { chat, events: [], complete: true };
  const sess = new AgentSessionStore(db).getByPane(pane.id);
  const res = await readTranscriptForPane(db, pane.id, sess?.current_sid ?? null, sess?.assistant, {
    mode: 'tail',
    maxBytes: EVENTS_TAIL_BYTES,
  });
  if (res.kind !== 'lines') return { chat, events: [], complete: true };
  const all = parseTailEvents(res.lines, res.assistant);
  const events = all.length > MAX_EVENTS ? all.slice(-MAX_EVENTS) : all;
  return { chat, events, complete: res.complete && events.length === all.length };
}

/** One chat's row in the same shape as the list, member lens applied. */
function chatRow(db: Database.Database, user: UserRow, tabId: string): FedChat | null {
  const r = db
    .prepare(
      `SELECT t.id, t.name, t.headline, t.icon, t.workspace_id, w.name AS ws_name,
              t.owner_id, u.email AS owner_email, t.visibility, NULL AS status,
              t.last_activity_at, t.created_at, t.slug AS tab_slug, w.slug AS ws_slug
         FROM tabs t
         LEFT JOIN workspaces w ON w.id = t.workspace_id
         LEFT JOIN users u ON u.id = t.owner_id
        WHERE t.id = ?`,
    )
    .get(tabId) as Row | undefined;
  return r ? toChat(r, user, tabLifecycle(db, tabId, Date.now()).done) : null;
}

const TAB_ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * THE RAIL, AS THE TEAM APP DRAWS IT FOR THIS PERSON — a mirror, not a summary.
 *
 * Exactly the two lists the team web app's own sidebar is built from:
 * `GET /api/workspaces` (decorated by decorateWorkspace) and, per workspace,
 * `GET /api/tabs?workspaceId=` (orderedTabsForWorkspace — the server-owned
 * order). Read as the caller (runAs, so per-viewer fields such as unread are
 * theirs) and passed through the SAME list filter the main listener applies
 * on the way out (team/list-filter.ts). No renaming, no regrouping, no row
 * the team app would not draw.
 *
 * `users` names the owners of the listed chats (id, email, name) so the
 * reading side can draw the same owner chip; `me` is the caller's id there.
 */
export function railFor(db: Database.Database, cache: PtydCache, user: UserRow) {
  const p: Principal = { kind: 'user', user };
  return runAs(p, () => {
    const snap = clockSnapshot(db);
    const workspaces = new WorkspaceStore(db)
      .list()
      .map((w) => decorateWorkspace(cache, db, w, snap));
    const tabs: Record<string, Tab[]> = {};
    for (const w of workspaces)
      tabs[w.id] = orderedTabsForWorkspace(db, cache, w.id, snap, { omitReportText: true });
    const { out } = makeRowFilter(db, p).filter({ workspaces, tabs });
    const shown = out as { workspaces: Workspace[]; tabs: Record<string, Tab[]> };
    const kept = new Set(shown.workspaces.map((w) => w.id));
    for (const id of Object.keys(shown.tabs)) if (!kept.has(id)) delete shown.tabs[id];
    const owners = new Set<string>();
    for (const list of Object.values(shown.tabs))
      for (const t of list) if (t.owner_id) owners.add(t.owner_id);
    const users = [...owners]
      .map((id) => new UserStore(db).get(id))
      .filter((u): u is UserRow => !!u)
      .map((u) => ({ id: u.id, email: u.email, name: u.name }));
    return { me: user.id, workspaces: shown.workspaces, tabs: shown.tabs, users };
  });
}

/** The read routes, mounted on the federation listener (caller already named). */
export function mountFederationReads(db: Database.Database, cache: PtydCache = new PtydCache()) {
  return (app: Hono<FedEnv>) => {
    app.get('/federation/v1/rail', (c) => c.json(railFor(db, cache, c.get('user'))));
    app.get('/federation/v1/chats', (c) => {
      const scope = parseScope(c.req.query('scope'));
      if (!scope)
        return c.json(
          { error: { code: 'bad_request', message: 'scope is "mine" or "team"' } },
          400,
        );
      // IN THE TEAM APP'S RAIL ORDER, not by recency: workspaces as its
      // sidebar lists them, then each workspace's chats in the server-owned
      // order (orderedTabsForWorkspace → sortSidebarTabs). Read off railFor so
      // the two can never disagree about which chat comes first.
      const rail = railFor(db, cache, c.get('user'));
      const rank = new Map<string, number>();
      for (const w of rail.workspaces)
        for (const t of rail.tabs[w.id] ?? []) rank.set(t.id, rank.size);
      const chats = listChatsFor(db, c.get('user'), scope).sort(
        (a, b) =>
          (rank.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (rank.get(b.id) ?? Number.MAX_SAFE_INTEGER),
      );
      return c.json({ scope, chats });
    });
    app.get('/federation/v1/chats/:tabId/events', async (c) => {
      const tabId = c.req.param('tabId');
      const out = TAB_ID.test(tabId) ? await chatEventsFor(db, c.get('user'), tabId) : null;
      if (!out) return c.json({ error: { code: 'not_found', message: 'no such chat' } }, 404);
      return c.json(out);
    });
  };
}
