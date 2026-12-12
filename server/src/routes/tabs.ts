import type { PaneSpec, Tab } from '@muxpad/shared';
import {
  AgentModeInputSchema,
  BOOTSTRAP_TAB_NAME,
  LayoutNodeSchema,
  ONE_THING_PER_TAB,
  appendLeafToLayout,
  collectLayoutLeaves,
  isSplitLayout,
  rollupStatus,
  tabIsOccupied,
} from '@muxpad/shared';
import type Database from 'better-sqlite3';
import { Hono } from 'hono';
import { z } from 'zod';
import { bootstrapTab, deleteTabCascade } from '../agent-tab.js';
import { lastMessagesForTabs } from '../chat/last-message.js';
import type { EventBus } from '../events.js';
import { fanoutRefusal } from '../fanout-cap.js';
import type { PaneOps } from '../node-link/PaneRouter.js';
import { hasProjectContext } from '../project-root.js';
import { type PtydCache, cronsByTab, decoratePane, decorateTab } from '../ptyd-cache.js';
import type { PtydClient } from '../ptyd-client/PtydClient.js';
import { randomWorkspaceName } from '../random-name.js';
import { safeCwd } from '../safe-cwd.js';
import { InboundMessageStore } from '../store/InboundMessageStore.js';
import { NodeStore } from '../store/NodeStore.js';
import { PaneStore } from '../store/PaneStore.js';
import { SpawnRoundStore } from '../store/SpawnRoundStore.js';
import { TabStore } from '../store/TabStore.js';
import { WorkspaceStore } from '../store/WorkspaceStore.js';
import { pruneDeadPanes } from '../store/migrations.js';
import type { TabActivity } from '../tab-activity.js';
import {
  type ClockSnapshot,
  clockSnapshot,
  reviveChat,
  tabLifecycle,
  tabLiveChildTabs,
} from '../tab-clock.js';
import { decorateSelectedTabs, liveCorpusTabs, orderedTabsForWorkspace } from '../tab-list.js';
import { retireChat } from '../tab-retire.js';
import { UserStore } from '../team/UserStore.js';
import { canActOnTab, viewerTabFilter, viewerWorkspaceFilter } from '../team/access.js';
import { currentPrincipal, runAs } from '../team/actor.js';
import { listAuthors } from '../team/authorship.js';
import { principalOf } from '../team/identity.js';
import { principalUser } from '../team/identity.js';
import { NO_TERMINAL, memberWithoutTerminal } from '../team/terminal-access.js';

/** Names compare case- and whitespace-insensitively: `Audit  Billing ` is `audit billing`. */
const normName = (s: string): string => s.trim().replace(/\s+/g, ' ').toLowerCase();

/**
 * The parent's LIVE child chat called `name`, with its pane — or null.
 * Live = not done by the clock (retired, delivered, died) AND its pane's
 * runner is not dead; a dead or finished worker is no place to send a brief.
 */
export function findLiveNamedChild(
  db: Database.Database,
  cache: PtydCache,
  parentTabId: string,
  name: string,
): { tab: Tab; pane: PaneSpec } | null {
  const want = normName(name);
  const tabs = new TabStore(db);
  const panes = new PaneStore(db);
  for (const id of tabLiveChildTabs(db, parentTabId)) {
    const tab = tabs.getById(id);
    if (!tab || normName(tab.name) !== want) continue;
    const pane = panes.listByTab(id)[0];
    if (!pane || cache.getStatus(pane.id, false) === 'dead') continue;
    return { tab, pane };
  }
  return null;
}

/**
 * CRUD for tabs (the things in the tab bar). Each tab belongs to a
 * parent workspace. List queries are scoped via `?workspaceId=…`.
 */
/** How many previews one request may ask for — a screenful, with room. */
const MAX_PREVIEW_IDS = 60;

export function tabsRoutes(deps: {
  db: Database.Database;
  ptyd: PaneOps;
  cache: PtydCache;
  events: EventBus;
  /** Only used to drop a deleted tab's throttle memo — see TabActivity.forget. */
  tabActivity?: TabActivity;
}): Hono {
  const app = new Hono();
  const tabs = new TabStore(deps.db);
  const panes = new PaneStore(deps.db);
  // Refusing hidden system containers as a move/merge destination, and
  // enumerating the VISIBLE ones for the cross-workspace `/all` read.
  const workspaces = new WorkspaceStore(deps.db);

  app.post('/', async (c) => {
    const body = z
      .object({
        // OPTIONAL, because a spawn does not need one: a chat with a parent
        // takes its parent's workspace (see below), and requiring the caller to
        // name one anyway is what made every scripted spawn carry an ambient
        // guess. Still required — enforced below, not by the schema — for a
        // ROOT tab, which has nothing to inherit from.
        workspace_id: z.string().optional(),
        name: z.string().optional(),
        layout: LayoutNodeSchema.optional(),
        // Atomic tab-with-pane creation — the tabs-first default. 'shell'
        // gives a full-size terminal; 'agent' a chat-native Claude session
        // (`muxpad agent` startup command, chat face). One request replaces
        // the old createTab → createPane → patchTab client dance, so a tab
        // can never be observed half-bootstrapped.
        bootstrap: z.enum(['shell', 'agent']).optional(),
        // Optional cwd for the bootstrapped pane.
        cwd: z.string().optional(),
        // Optional model for an agent bootstrap. Lands in the pane's
        // startup_cmd (which runs through a shell), so the charset is
        // strictly gated: model ids like 'claude-opus-4-8[1m]' pass, shell
        // metacharacters cannot.
        model: z
          .string()
          .regex(/^[A-Za-z0-9._[\]-]{1,64}$/)
          .optional(),
        // Which agent backend an 'agent' bootstrap runs (default claude).
        // Allowlisted enum → safe to bake into the startup_cmd shell string.
        // 'pick' = created pending, harness chosen later in the chat page.
        backend: z.enum(['claude', 'codex', 'cursor', 'antigravity', 'pick']).optional(),
        // WHEN THIS WORKER'S RESULT COMES BACK to the chat that spawned it.
        // `instant` is the default. `batch` holds this worker until its
        // siblings from the same dispatch are done, so a fan-out arrives as
        // one message instead of N turns. Only the caller knows which shape
        // the job is, so only the caller can say — and waiting is the thing
        // it asks for rather than the thing it gets by not thinking.
        // `none` is a STANDING worker: it reports nothing to its parent ever.
        // See TabStore.setSpawnDeliver for the case that asked for it.
        deliver: z.enum(['batch', 'instant', 'none']).optional(),
        // Agent mode for an 'agent' bootstrap (Chat / Agent). Omitted →
        // DEFAULT_AGENT_MODE (Chat), applied in bootstrapTab so every door
        // into "make me an agent tab" agrees. Rides the pane row AND the
        // startup_cmd, so it survives respawns. Allowlisted enum → safe to
        // bake into the shell string; accepts the pre-rename 'do'/'deep' so a
        // version-skewed `muxpad agent new --mode=do` still lands.
        mode: AgentModeInputSchema.optional(),
        // HIERARCHY. The chat this one is being spawned FROM — it shares that
        // chat's decay clock, and the sidebar nests it underneath.
        //
        // Two spellings because callers know two different things. The web app
        // knows the tab it is in; anything running INSIDE a pane (the CLI,
        // wearing $MUXPAD_PANE_ID) knows only its pane, and making every such
        // caller do its own pane→tab lookup is how one of them ends up not
        // doing it.
        // NULLABLE, so a caller inside a pane can say "no parent" explicitly.
        // See the resolution below: absent inherits the calling pane, null does
        // not.
        spawned_by: z.string().nullable().optional(),
        spawned_by_pane: z.string().optional(),
        /**
         * WHICH MACHINE the bootstrapped pane runs on. Omitted = worked out:
         * the parent chat's machine, else the workspace's default, else this
         * one (see nodeForBootstrap). Passed explicitly by a caller that knows
         * better — the host API does, for a sub-chat that must land on the
         * machine that asked for it.
         */
        node_id: z.string().optional(),
        /**
         * REUSE A LIVE SAME-NAMED CHILD instead of starting a duplicate — what
         * `muxpad agent new --name=X` sends unless `--new`. After a compaction
         * or a respawn a parent tends to start "audit billing" again next to
         * the one still running, which doubles the cost and yields two reports
         * that disagree. See {@link findLiveNamedChild}.
         */
        reuse_named: z.boolean().optional(),
        /** `--force`: start this sub-agent even over the fan-out cap (fanout-cap.ts). */
        force: z.boolean().optional(),
      })
      .parse(await c.req.json().catch(() => ({})));
    // Review R3 (L1): in team mode a member's new tab is a chat, never a
    // terminal.
    if (body.bootstrap === 'shell' && memberWithoutTerminal(principalOf(c)))
      return c.json({ error: { code: 'forbidden', message: NO_TERMINAL } }, 403);
    // A tab holds one thing, so it cannot be BORN split either — the same
    // refusal the PATCH below gives.
    if (body.layout !== undefined && isSplitLayout(body.layout))
      return c.json({ error: { code: 'conflict', message: ONE_THING_PER_TAB } }, 409);
    // Resolve the parent, and DROP it if it doesn't exist rather than
    // rejecting: a worker being spawned must not fail to exist because the
    // chat that asked for it has since been deleted. An unresolvable parent
    // leaves the new chat a root with a clock of its own, which is exactly
    // what it now is.
    const spawnedByPaneTab = body.spawned_by_pane
      ? panes.getById(body.spawned_by_pane)?.tab_id
      : undefined;
    // EXPLICIT null MEANS "NO PARENT", and it is distinguished from absent on
    // purpose. `??` collapsed the two, so a caller inside a pane had no way to
    // say "this is a top-level chat" — `muxpad agent new` always stamped the
    // calling pane, PATCH does not accept the field, and the only way out was
    // an UPDATE against the live SQLite. Reported after someone had to do
    // exactly that to detach a chat they had just launched.
    const parentId = body.spawned_by !== undefined ? body.spawned_by : spawnedByPaneTab;
    const spawned_by = parentId && tabs.getById(parentId) ? parentId : null;
    /**
     * WHERE A SPAWN LANDS IS ITS PARENT'S BUSINESS, and nobody else's.
     *
     * A child used to land wherever the CALLER said — which, for the CLI, meant
     * `MUXPAD_WORKSPACE_ID` out of the spawning pane's environment. That is an
     * ambient guess stamped at the pane's birth, and it goes wrong in the two
     * ways the user actually hit:
     *
     *   · The env value is FROZEN. Move a chat to another workspace and its
     *     agents keep spawning into the old one — and those children inherit
     *     the same stale value, so a workspace nobody uses any more
     *     perpetuates itself with no flag involved.
     *   · A child in a DIFFERENT workspace from its parent does not nest. The
     *     sidebar groups by workspace first, so the parent→child relationship
     *     it was created with is not drawn anywhere the user was looking; the
     *     child surfaces as an unrelated root in a workspace they had stopped
     *     opening.
     *
     * Parentage is read LIVE from the row, so it cannot go stale, and a child
     * in a different workspace from its parent stops being expressible. An
     * explicit `workspace_id` is therefore IGNORED when a parent resolved —
     * deliberately not a 400: a spawn is delegation, and failing one over a
     * flag the caller had no reason to think was wrong helps nobody.
     */
    const parentWorkspace = spawned_by ? tabs.getWorkspaceId(spawned_by) : undefined;
    const workspace_id = parentWorkspace ?? body.workspace_id;
    if (!workspace_id) {
      // Only reachable for a ROOT tab (no parent, or a parent that has since
      // been deleted), which genuinely has nowhere to go.
      // The `{ error: { code, message } }` shape this file uses everywhere —
      // it is also the one the CLI unwraps to print (`http_request`), so the
      // sentence reaches whoever ran the command.
      return c.json(
        {
          error: {
            code: 'workspace_required',
            message: 'workspace_id required — there is no parent chat to inherit one from',
          },
        },
        400,
      );
    }
    // Agent tabs get a deliberate name + mark (auto-renamed to the session's
    // AI title once the conversation has one); everything else keeps the
    // random-name default. Rows, events and the eager ptyd spawn live in
    // bootstrapTab — shared verbatim with the cron scheduler's new-tab mode.
    const name =
      body.name?.trim() ||
      (body.bootstrap === 'agent' ? BOOTSTRAP_TAB_NAME : randomWorkspaceName());
    // An unknown machine is a typo, and honouring it would create a pane
    // nothing can ever spawn — `PaneRouter` raises UnknownNodeError and the
    // chat sits provisionless with no explanation.
    if (body.node_id && !new NodeStore(deps.db).get(body.node_id))
      return c.json({ error: { code: 'invalid_request', message: 'no such host' } }, 400);
    const isAgentChild = body.bootstrap === 'agent' && spawned_by !== null;
    if (isAgentChild) {
      // Routing another brief to an existing live child uses no additional slot,
      // so named reuse is checked BEFORE the fan-out cap.
      if (body.reuse_named && body.name?.trim()) {
        const hit = findLiveNamedChild(deps.db, deps.cache, spawned_by, body.name);
        // ── REUSE RETURNS A WORKER; IT DOES NOT RECONFIGURE ONE ──────────
        //
        // The early return hands back the pane that already exists, so every
        // provisioning field in THIS request is discarded in silence. Asking
        // for `backend: codex, model: opus, cwd: repoB` under a name already
        // held by a claude/sonnet worker in repoA returned that worker, 200,
        // with nothing in the response saying the three things you asked for
        // did not happen — and `reused: true` reads as success.
        //
        // Reuse is still the right default for the case it exists for:
        // routing another brief to a live worker, where the caller is naming
        // a conversation rather than a configuration. So a request that only
        // NAMES one is reused as before, and one that also asks for different
        // equipment is refused loudly instead of answered wrongly.
        //
        // AN ABSENT FLAG IS A DEFAULT, NOT A DIFFERENCE. `agent-tab.ts` omits
        // `--backend` when the backend is claude, so reading the flag alone
        // made every ordinary claude worker look like a mismatch — which the
        // fan-out test caught immediately, and which would have turned the
        // common case into a 409.
        const cmd = hit?.pane.startup_cmd ?? '';
        const mismatch = hit
          ? (
              [
                ['backend', body.backend, cmd.match(/--backend\s+(\S+)/)?.[1] ?? 'claude'],
                ['cwd', body.cwd, hit.pane.cwd],
                // No `--model` means the harness's own default, which is NOT
                // the same as the model this caller is naming.
                ['model', body.model, cmd.match(/--model\s+(\S+)/)?.[1] ?? null],
              ] as const
            ).find(([, want, have]) => want !== undefined && want !== have)
          : undefined;
        if (hit && mismatch)
          return c.json(
            {
              error: {
                code: 'reuse_mismatch',
                message: `a live child named "${body.name.trim()}" already exists with ${mismatch[0]} ${JSON.stringify(mismatch[2] ?? null)}, and reuse cannot change it to ${JSON.stringify(mismatch[1])}. Send the brief to the one that exists, or use a different name for a differently configured worker.`,
              },
            },
            409,
          );
        if (hit)
          return c.json(
            {
              ...hit.tab,
              workspace_id,
              panes: [decoratePane(deps.cache, hit.pane, deps.db)],
              reused: true,
            },
            200,
          );
      }
      const refusal = !body.force && fanoutRefusal(deps.db, spawned_by, Date.now(), deps.cache);
      if (refusal) return c.json({ error: { code: 'fanout_cap', message: refusal } }, 429);
    }
    // …AND THE WORKER BELONGS TO ITS PARENT'S OWNER (team, review R1/V8):
    // an admin spawning into a member's chat makes that MEMBER's worker, not
    // the admin's. Null and inert on a personal install, where no row has an
    // owner. Ordered after the cap on purpose: a refusal should cost nothing,
    // and looking up an owner for a spawn that is about to be refused is
    // work for a row that will not exist.
    // team-muxpad (review R1, V8): a worker belongs to its PARENT's owner —
    // an admin spawning into a member's chat makes that member's worker.
    const parentOwner = spawned_by
      ? ((
          deps.db.prepare('SELECT owner_id FROM tabs WHERE id = ?').get(spawned_by) as
            | { owner_id: string | null }
            | undefined
        )?.owner_id ?? null)
      : null;
    const ownerRow = parentOwner ? new UserStore(deps.db).get(parentOwner) : null;
    const spawn = () =>
      bootstrapTab(deps, {
        workspace_id,
        name,
        ...(body.layout !== undefined ? { layout: body.layout as string } : {}),
        ...(body.bootstrap ? { bootstrap: body.bootstrap } : {}),
        ...(body.node_id ? { node_id: body.node_id } : {}),
        ...(body.cwd !== undefined ? { cwd: body.cwd } : {}),
        ...(body.model !== undefined ? { model: body.model } : {}),
        ...(body.backend !== undefined ? { backend: body.backend } : {}),
        ...(body.mode !== undefined ? { mode: body.mode } : {}),
        ...(spawned_by ? { spawned_by } : {}),
        // Deliberately NO icon. Agent tabs used to be created wearing `✳`, which
        // was the worst of both worlds: every one of them drew the same glyph,
        // so the rail was already the uniform column a per-tab icon exists to
        // avoid — and because a STORED glyph is one the generator must ask
        // permission to replace (chat/headline.ts), a tab whose first generation
        // answered "ICON: KEEP" wore `✳` until its subject changed. Left bare,
        // the rail draws a stable per-tab stand-in — derived from the tab id, so
        // distinct per row and stored nowhere — and the first generation that
        // produces a real LABEL brings the glyph with it. (There is no "free
        // first write" any more: `chooseIcon` requires a new headline on every
        // row, bare or not. A bare row's advantage is that it has no headline
        // either, so its first accepted label is by definition a change.)
      });
    const created = await (ownerRow && principalUser(currentPrincipal())?.id !== ownerRow.id
      ? runAs({ kind: 'user', user: ownerRow }, spawn)
      : spawn());
    // `workspace_id` rides the CREATE response (and only this one) because the
    // Written AFTER the bootstrap rather than threaded through it: this is a
    // fact about how the worker's RESULT is joined, which nothing in
    // provisioning a pane needs to know. `setSpawnDeliver` ignores anything
    // but the three values, so a request cannot invent a fourth delivery mode
    // that the barrier would then fall through on.
    if (body.deliver) tabs.setSpawnDeliver(created.tab.id, body.deliver);
    // caller no longer decides it: a spawn is told where it landed. The CLI
    // needs it to print a URL, and a launcher that wants to look at its worker
    // should not have to guess the answer it just delegated.
    // AND ITS PANE, decorated exactly as the detail GET would. The web app
    // opens the new chat straight from this answer instead of a second round
    // trip that, measured, cost 200–330ms in front of the composer — it lands
    // in the refresh storm `tab.added` sets off on every client.
    const createdPanes = created.pane ? [decoratePane(deps.cache, created.pane, deps.db)] : [];
    return c.json({ ...created.tab, workspace_id, panes: createdPanes }, 201);
  });

  /**
   * The living sidebar's order for ONE workspace's decorated rows.
   *
   * PINNED tabs first, in the user's manual drag order (`raw` arrives
   * position-sorted, so a stable partition preserves it). Then the rest,
   * auto-sorted: needs-attention → most recently active, with position and id
   * as the final tiebreaks so the order is TOTAL and can't jitter between two
   * renders of identical data.
   *
   * Sorting here rather than in the client means every consumer (web, sheet,
   * CLI, a future surface) sees one authoritative order, and the
   * recency/attention inputs never have to be re-derived. Shared by the
   * per-workspace list and the cross-workspace `?all=1` read so the search
   * results and the tree can never disagree about which tab comes first.
   */
  /** This workspace's tabs, decorated and ordered. The body moved to
   *  ../tab-list.ts so `GET /api/boot` can serve the IDENTICAL list — a
   *  prefetch that disagreed with the endpoint it stands in for would make the
   *  sidebar render one order and then rearrange itself. */
  const orderedForWorkspace = (
    workspaceId: string,
    shared?: ClockSnapshot,
    opts?: { omitReportText?: boolean },
  ): Tab[] => orderedTabsForWorkspace(deps.db, deps.cache, workspaceId, shared, opts);

  /**
   * Every visible workspace's LIVE WORK in one request — the instant tier of the
   * sidebar's search box (web/src/components/NavSearch.tsx).
   *
   * The search has to match across workspaces the user has never expanded, and
   * `useTabs` only ever fetches a workspace once something mounts for it. The
   * alternative was a fan-out of one `GET /api/tabs?workspaceId=…` per
   * workspace on mount, which is precisely the mobile cold-load cost the
   * per-workspace caches and the mount coalescer exist to avoid. One request,
   * fetched lazily on first focus of the box, keeps first paint untouched.
   *
   * Grouped rather than flattened because the client needs the workspace's
   * NAME (it is a matchable field) and its SLUG (half the route a result
   * navigates to), and `Tab` carries neither.
   */
  app.get('/all', (c) => c.json(grouped(liveCorpusTabs(deps.db, deps.cache))));

  // Finished unread chats belong to the inbox, not the live-work corpus.
  app.get('/unread', (c) =>
    c.json(
      grouped(decorateSelectedTabs(deps.db, deps.cache, tabs.unreadTabs()).filter((t) => t.unread)),
    ),
  );

  // Search is on demand and bounded. Archive hits resolve only their named
  // panes; a client never needs the whole history to navigate one result.
  app.get('/lookup', (c) => {
    const q = (c.req.query('q') ?? '').trim();
    if (q.length > 256)
      return c.json({ error: { code: 'bad_request', message: 'query too long' } }, 400);
    const paneIds = [...new Set((c.req.query('paneIds') ?? '').split(',').filter(Boolean))].slice(
      0,
      60,
    );
    const tabIds = [...new Set((c.req.query('tabIds') ?? '').split(',').filter(Boolean))].slice(
      0,
      60,
    );
    return c.json(
      grouped(decorateSelectedTabs(deps.db, deps.cache, tabs.lookup(q, paneIds, 60, tabIds))),
    );
  });

  function grouped(rows: Tab[]) {
    // Preserve both workspace order and the stored order inside each group.
    const byWorkspace = new Map<string, Tab[]>();
    const ids = rows.map((t) => t.id);
    const owners = ids.length
      ? (deps.db
          .prepare(`SELECT id, workspace_id FROM tabs WHERE id IN
      (${ids.map(() => '?').join(',')})`)
          .all(...ids) as { id: string; workspace_id: string }[])
      : [];
    const ownerById = new Map(owners.map((r) => [r.id, r.workspace_id]));
    for (const row of rows) {
      const ws = ownerById.get(row.id);
      if (!ws) continue;
      const list = byWorkspace.get(ws) ?? [];
      list.push(row);
      byWorkspace.set(ws, list);
    }
    // Only metadata is needed. WorkspaceStore.list decorates tab_count by
    // counting every historical tab, which would undo candidate selection.
    // team-muxpad (review R1, V5): these envelopes carry no `tab_count`, so
    // the list filter cannot recognise them — a private workspace's name and
    // slug are dropped here, for whoever is asking.
    const wsSees = viewerWorkspaceFilter(deps.db);
    const visible = (
      deps.db
        .prepare(`SELECT id, slug, name FROM workspaces
      WHERE hidden = 0 ORDER BY position, created_at, id`)
        .all() as { id: string; slug: string; name: string }[]
    ).filter((w) => wsSees(w.id));
    return {
      workspaces: visible.map((w) => ({
        id: w.id,
        slug: w.slug,
        name: w.name,
        tabs: byWorkspace.get(w.id) ?? [],
      })),
    };
  }

  /**
   * Every ROUND of every child of this chat, keyed by child tab id.
   *
   * ONE request for a whole conversation. A worker is handed successive jobs and
   * each is a round with its own pair of cards, so the log needs the rounds of
   * every child it draws — and a parent with thirty children is the case this is
   * shaped for. Thirty round trips to draw one log is the problem the corpus
   * already solved once.
   *
   * NOT on the tab row, deliberately: that rides every five-second sidebar poll,
   * and a report is up to 800 characters × every round × every child. The same
   * reasoning that kept the full transcript off the row.
   */
  /**
   * The LAST MESSAGE of each chat asked for — the phone's Activity list's
   * second line. NOT on the tab row, for the reason `/:id/spawn-rounds` below
   * is not: the row rides every five-second sidebar poll, and this is read by
   * one surface for the twenty-odd rows it shows. See chat/last-message.
   * Capped, so a malformed caller cannot turn one request into a disk sweep.
   */
  app.get('/previews', async (c) => {
    const ids = (c.req.query('ids') ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, MAX_PREVIEW_IDS);
    // team-muxpad (review R1, V5): keyed by tab id in an OBJECT, which the
    // list filter cannot see into — so no private chat'''s last message is even
    // READ for someone who cannot see it. The filter is a no-op with no users.
    // Awaited, because previews became async when they learned to read a
    // transcript on another machine.
    const sees = viewerTabFilter(deps.db);
    return c.json({ previews: await lastMessagesForTabs(deps.db, ids.filter(sees)) });
  });

  /**
   * …AND THE CHILDREN THEMSELVES, as the corpus would have shown them.
   *
   * The spawn cards used to take WHO from the corpus and only WHEN from here.
   * The corpus now carries live work only, so a delivered worker's row — its
   * name, task, link, report — is nowhere else the log can read it. Every
   * DIRECT child is listed, read from `tabs` rather than the rounds join, so a
   * child that never opened a round (it predates the table, or was never
   * messaged) still has its card. Grouped exactly like `/all`, and decorated
   * by the same function, so a card cannot describe a worker differently
   * depending on which list it came from.
   *
   * The report TEXT is whole here, not stripped — but ONLY for a child whose
   * rounds do not already carry it. The cards render the round's report when
   * there is one and fall back to the tab-level copy when there is not, so
   * sending both put the same prose in the response twice: measured on a
   * snapshot, a 519-child coordinator's response was 1.41 MB, of which 413 KB
   * was tab-level report text duplicating what the rounds beside it already
   * said. Found by review. A child with no round that reported still gets its
   * card's only text, which is what this was for.
   */
  app.get('/:id/spawn-rounds', (c) => {
    const id = c.req.param('id');
    // team-muxpad (review R1, V5): a private child of a team parent keeps its
    // dispatch and report to itself — the rounds map is keyed by child id.
    const sees = viewerTabFilter(deps.db);
    const byChild = new Map(
      [...new SpawnRoundStore(deps.db).listByParent(id)].filter(([child]) => sees(child)),
    );
    const raw = tabs.listChildren(id).filter((r) => r.id !== id && sees(r.id));
    const text = new Map(
      raw
        .filter((t) => !(byChild.get(t.id) ?? []).some((r) => r.report))
        .map((t) => [t.id, t.spawn_report]),
    );
    const decorated = decorateSelectedTabs(deps.db, deps.cache, raw).map((t) =>
      text.get(t.id) ? ({ ...t, spawn_report: text.get(t.id) } as Tab) : t,
    );
    const children = grouped(decorated).workspaces.filter((g) => g.tabs.length > 0);
    return c.json({ rounds: Object.fromEntries(byChild), children });
  });

  /**
   * WHO SENT the messages delivered INTO this chat.
   *
   * The mirror of `spawn-rounds`: that one is work going OUT of a conversation,
   * this is work coming IN. A coordinator's brief arrives as an ordinary user
   * bubble because muxpad does not write the agent's transcript — it tails the
   * harness's file — so the attribution cannot be a transcript row and is joined
   * back in by the client instead, keyed on the message text.
   *
   * ONE request per conversation, and OFF THE TAB ROW for the same reason the
   * rounds are: the row rides every five-second sidebar poll, and this is a list
   * that grows with every job a standing worker is handed.
   */
  // Identity batch: who typed each human message (team mode; empty otherwise).
  // The tab-id guard already limits this to people who can see the chat.
  app.get('/:id/authors', (c) => c.json({ authors: listAuthors(deps.db, c.req.param('id')) }));

  app.get('/:id/inbound-senders', (c) => {
    // team-muxpad (review R1): a sender the caller cannot see is anonymous.
    const sees = viewerTabFilter(deps.db);
    const senders = new InboundMessageStore(deps.db)
      .listByTab(c.req.param('id'))
      .map((r) => (r.from_tab_id && !sees(r.from_tab_id) ? { ...r, from_tab_id: null } : r));
    return c.json({ senders });
  });

  app.get('/', (c) => {
    const workspaceId = c.req.query('workspaceId');
    if (!workspaceId) {
      return c.json(
        { error: { code: 'bad_request', message: 'workspaceId query param required' } },
        400,
      );
    }
    // Reports are fetched per parent through spawn-rounds, not on tab lists.
    return c.json(orderedForWorkspace(workspaceId, undefined, { omitReportText: true }));
  });

  // Mark every pane in a tab as "seen". Called by the web client when
  // the user navigates to a tab — counts as an interaction so the tab
  // attention dot doesn't reappear if they leave without typing.
  app.post('/:id/seen', async (c) => {
    const id = c.req.param('id');
    // ─── READING A CHAT IS ACTIVITY ─────────────────────────────────────────
    // It was not, and that is the whole of "when I touch a chat it doesn't go
    // to the top". `last_activity_at` — the column the sidebar sorts on — was
    // moved by typing, by pty output and by a turn finishing, and by nothing
    // else. OPENING a chat and reading it wrote nothing at all, so the row you
    // were sitting in went on getting older underneath you. Measured against a
    // two-hour-cold chat: opened it, waited past the poll, and its stamp had
    // not moved a millisecond (6679s → 6689s of age, index 8 → index 8).
    //
    // The list was never stale. It was accurate about something the user had
    // not done, which looks identical from outside and is harder to doubt.
    //
    // THIS is the right door. It is the one the client already knocks on when
    // you arrive somewhere, it is gated on the tab actually being on screen
    // (TabView's `isActive`), and it is the server's existing definition of
    // "the user looked at this".
    //
    // Forced, and the fan-out is already bounded: this route also fires
    // whenever the read-state signature moves (a turn finishing in the tab you
    // are watching), but a tab you are LOOKING at is by definition the most
    // recent one, and `canReorder` suppresses the emit for a row that is
    // already maximal. So the repeats cost one UPDATE and wake nobody.
    deps.tabActivity?.touchTab(id, { force: true });
    // ── LOOKING AT A CHAT IS NOT USING IT ────────────────────────────
    //
    // `noteUserTouch` wrote the column the sidebar SORTS on, so opening a
    // chat promoted it above everything you had actually worked in — and
    // the row you left promoted itself the moment you clicked away.
    // Clicking through three chats reshuffled the rail three times:
    // "sidebar reorders too aggressively when just clicking a chat".
    //
    // The order's own docstring already said what belongs here — acts that
    // restart the decay clock, "a message you sent, an unarchive", and
    // nothing the machine does on its own. A glance is neither. It still
    // marks the tab SEEN (below); it just no longer claims you used it.
    // Viewing the tab clears the read-state flags — seeing it is the read
    // action: the manual tab "unread" mark AND every pane's "done, unreviewed"
    // bold. Synchronous DB writes, independent of ptyd.
    // Read the tab's OWN mark before clearing it — it is the one piece of
    // read-state the per-pane events below cannot describe (see the emit after
    // the loop).
    const hadManualMark = tabs.isUnread(id);
    tabs.setUnread(id, false);
    const tabPanes = panes.listByTab(id);
    for (const p of tabPanes) {
      if (!p.unread) continue;
      panes.setUnread(p.id, false);
      // Emit so OTHER connected clients drop the bold immediately instead of
      // waiting for their next nav poll (parity with the pane /seen route).
      const fresh = panes.getById(p.id);
      if (fresh)
        deps.events.emit({
          type: 'pane.updated',
          tab_id: fresh.tab_id,
          pane: decoratePane(deps.cache, fresh, deps.db),
        });
    }
    // A tab marked unread by hand with no unread PANES emitted nothing at all
    // above, while four rendered fields moved: the tab's bold name, its status
    // rail (rollupStatus counts a manual mark as `ready`), and the workspace
    // row's bold + rollup dot. Other clients only healed on their next 5s poll,
    // which is stopped for a hidden document and a collapsed workspace.
    if (hadManualMark) {
      const fresh = tabs.getById(id);
      if (fresh)
        deps.events.emit({ type: 'tab.updated', tab: decorateTab(deps.cache, deps.db, fresh) });
    }
    // Issue markSeen (BEL/red-dot clear) against ptyd in parallel; swallow
    // per-pane failures (idempotent — markSeen on a missing id is a no-op on
    // ptyd's side). No response payload, so the round-trip latency only blocks
    // the 204 response — clients don't wait on it before navigating.
    await Promise.all(
      tabPanes.map((p) =>
        deps.ptyd.markSeen(p.id).catch(() => {
          // ignore — markSeen is best-effort
        }),
      ),
    );
    return c.body(null, 204);
  });

  // Manually flag a tab "unread" — restores the attention dot until the
  // tab is next viewed. Complements the BEL-driven runtime attention;
  // persisted in the DB so it survives ptyd/server restarts and needs no
  // ptyd round-trip. The initiating client refreshes its tab list; every OTHER
  // client learns from the emitted tab.updated (it used to wait for its next
  // poll, which is stopped for a hidden document / a collapsed workspace — so
  // a mark set on the phone could sit invisible on the desktop indefinitely).
  app.post('/:id/unread', (c) => {
    const id = c.req.param('id');
    if (!tabs.getById(id))
      return c.json({ error: { code: 'not_found', message: 'tab not found' } }, 404);
    tabs.setUnread(id, true);
    const fresh = tabs.getById(id);
    if (fresh)
      deps.events.emit({ type: 'tab.updated', tab: decorateTab(deps.cache, deps.db, fresh) });
    return c.body(null, 204);
  });

  /**
   * ARCHIVE — the manual path into `done`, and the row's × from now on.
   *
   * It lands in exactly the same place decay does, which is the point: one
   * destination, reached by a clock or by a decision. Nothing is removed, the
   * transcript and the spawn tree are untouched, and the next message revives
   * it — so this is an action a person can take without thinking about it,
   * which `DELETE` never was. (That is why the × was never used: it meant
   * destroy, so using it required being sure.)
   *
   * It also clears the chat's `ready` marks. Archiving something is telling
   * the system you are done with it; leaving it lit green in the done group
   * would be the same "READY forever" noise this whole change exists to end.
   *
   * Idempotent: archiving an archived chat keeps the original stamp (204
   * either way). Destructive delete is still DELETE /api/tabs/:id, where it
   * belongs — behind a menu, not a one-click ×.
   *
   * Explicit archive also removes the pin. Pins still protect against automatic
   * decay; they do not prevent a person from deliberately archiving the chat.
   */
  app.post('/:id/archive', (c) => {
    const id = c.req.param('id');
    const tab = tabs.getById(id);
    if (!tab) return c.json({ error: { code: 'not_found', message: 'tab not found' } }, 404);
    retireChat({ db: deps.db, cache: deps.cache, events: deps.events }, id, 'archived');
    return c.body(null, 204);
  });

  /**
   * Bring an archived chat back to the live list WITHOUT sending it anything —
   * the undo for a mis-click, and the only way back that does not put words in
   * an agent's mouth.
   *
   * It restarts the clock as well as clearing the retirement, because the two
   * cannot be separated: a chat un-archived onto the expired clock it left
   * with would be `done` again on the very next read, and the undo would look
   * like it had silently failed.
   *
   * A sub-chat un-retired this way is live until it delivers again (it has no
   * clock to restart — the reset is a harmless no-op on a column nothing
   * reads while it has a parent).
   */
  app.post('/:id/unarchive', (c) => {
    const id = c.req.param('id');
    if (!reviveChat(deps.db, id))
      return c.json({ error: { code: 'not_found', message: 'tab not found' } }, 404);
    const fresh = tabs.getById(id);
    if (fresh) {
      deps.events.emit({ type: 'tab.updated', tab: decorateTab(deps.cache, deps.db, fresh) });
      if (fresh.spawned_by) {
        const parent = tabs.getById(fresh.spawned_by);
        if (parent) {
          deps.events.emit({ type: 'tab.updated', tab: decorateTab(deps.cache, deps.db, parent) });
          for (const p of panes.listByTab(parent.id)) {
            deps.events.emit({
              type: 'pane.updated',
              tab_id: parent.id,
              pane: decoratePane(deps.cache, p, deps.db),
            });
          }
        }
      }
    }
    return c.body(null, 204);
  });

  app.post('/reorder', async (c) => {
    const body = z.object({ ids: z.array(z.string()) }).parse(await c.req.json());
    tabs.reorder(body.ids);
    // ANNOUNCE IT. This was silent, and the old note excusing that ("the poll
    // covers this") was wrong twice over: the poll is stopped for a hidden
    // document and a collapsed workspace — every second device — and the drag
    // is not merely a tiebreak, because the pinned block is ordered purely by
    // `position`, so re-ordering inside it has a fully visible result that no
    // other client ever saw.
    //
    // Coarse by necessity, not by laziness: see TabsReorderedEventSchema for
    // why a per-row `tab.updated` provably cannot carry a position change.
    //
    // Read the workspace from the FIRST id rather than trusting the caller to
    // send one: the ids are the request's only subject, and a reorder that
    // spans two workspaces is not a thing this route can express. An empty
    // list (or an id whose row vanished between the write and here) means
    // there is no workspace to tell, and a reorder of nothing changed nothing.
    const workspaceId = body.ids[0] ? tabs.getWorkspaceId(body.ids[0]) : undefined;
    if (workspaceId) deps.events.emit({ type: 'tabs.reordered', workspace_id: workspaceId });
    return c.body(null, 204);
  });

  app.get('/:id', (c) => {
    const t = tabs.getById(c.req.param('id'));
    if (!t) return c.json({ error: { code: 'not_found', message: 'tab not found' } }, 404);
    const livePanes = panes.listByTab(t.id);
    const valid = new Set(livePanes.map((p) => p.id));
    const cleaned = pruneDeadPanes(t.layout, valid);
    if (JSON.stringify(cleaned) !== JSON.stringify(t.layout)) {
      const repaired = tabs.update(t.id, { layout: cleaned });
      t.layout = cleaned;
      // A GET that WRITES. Whoever triggered the prune reads the repaired
      // layout back in this same response, but nobody else ever heard about it
      // — and the tab LIST endpoint does no prune of its own, so every other
      // client kept serving and rendering the ghost leaf. Announce the repair
      // like any other layout change; it is idempotent, so a second GET finds
      // the layouts equal and emits nothing.
      deps.events.emit({ type: 'tab.updated', tab: decorateTab(deps.cache, deps.db, repaired) });
    }
    const decorated = livePanes.map((p) => decoratePane(deps.cache, p, deps.db));
    // LIFECYCLE rides even the detail read. This endpoint deliberately does
    // NOT run the full decorateTab (its job is the tab plus its panes, and the
    // runtime rollups are the list's business) — but `done`/`clock` are not
    // rollups, they are what this row IS, and a client that merges this
    // response over a decorated one would otherwise blank them. Same
    // resolution, same instant, one answer.
    const lifecycle = tabLifecycle(deps.db, t.id, Date.now());
    return c.json({
      ...t,
      // WHICH WORKSPACE THIS TAB IS IN, said out loud. The column exists on the
      // row and was being dropped on the way out, so a caller holding a pane id
      // could reach its tab and then had nowhere to go. `muxpad slack` needs
      // exactly this hop — a pane's workspace is a fact the SERVER knows, and
      // asking the pane to assert its own is how a guard gets talked out of.
      workspace_id: tabs.getWorkspaceId(t.id),
      done: lifecycle.done,
      ...(lifecycle.done_reason ? { done_reason: lifecycle.done_reason } : {}),
      clock: lifecycle.clock,
      panes: decorated,
    });
  });

  app.patch('/:id', async (c) => {
    const parsed = z
      .object({
        name: z.string().optional(),
        slug: z.string().optional(),
        icon: z.string().optional(),
        layout: LayoutNodeSchema.optional(),
        // Desktop split ⇄ tabbed rendering mode. Persisted so the choice
        // follows the user across devices (the emitted tab.updated syncs
        // other connected clients live).
        view_mode: z.enum(['split', 'tabbed']).optional(),
        // Setting `name` also marks the tab name-sticky (permanently) — see
        // the transaction below and TabStore.setNameSticky.
        // Living sidebar: pin this tab to the top of its workspace block, in
        // the manual drag order. Handled outside TabStore.update because it
        // is a flag, not one of the row's structural fields (and must not
        // bump updated_at semantics for the others).
        pinned: z.boolean().optional(),
        // The chat's own theme. `null` clears it, which is how a chat goes
        // back to following the device's default — see TabStore.update for
        // why that distinction cannot be a nullish coalesce.
        //
        // A bare string, not an enum of the themes this build knows: a client
        // may be newer than the server, and a server that refuses a name it
        // has not heard of would make a new theme unselectable until both
        // sides ship. The client resolves an unknown value to its default.
        theme: z.string().max(64).nullable().optional(),
        // ── RE-PARENT, KEEPING THE PANE IDS ───────────────────────────────
        //
        // The rail and the work drawer are derived from `spawned_by` alone, so
        // this one column is what moves a top-level chat into another chat's
        // drawer — and the panes, with their ids, come along untouched. That
        // matters to anything addressing the pane from outside: the case this
        // was built for routes watcher alerts to a pane id written in a file,
        // and re-creating the chat to get it into a drawer would have broken
        // that. `null` promotes it back to a top-level row.
        spawned_by: z.string().nullable().optional(),
        // How this chat's turns report to its parent, for a chat that already
        // exists — `deliver` on the create route is the same setting at spawn
        // time. A standing worker wants `none`.
        spawn_deliver: z.enum(['batch', 'instant', 'none']).optional(),
      })
      // safeParse, not parse: a malformed body is the caller's fault (400),
      // not a 500 from an uncaught ZodError escaping the handler.
      .safeParse(await c.req.json().catch(() => null));
    if (!parsed.success)
      return c.json(
        {
          error: {
            code: 'bad_request',
            message: parsed.error.issues[0]?.message ?? 'invalid body',
          },
        },
        400,
      );
    const body = parsed.data;
    const id = c.req.param('id');

    // ── NO SPLIT LAYOUT, FROM ANYONE ────────────────────────────────────────
    // This is the half of the hole the create route could not see. The web
    // made a second pane with a plain create (no placement asked for), then
    // wrote the split here as an ordinary layout PATCH — so refusing placement
    // at create time alone left every terminal tab splittable from its `+`.
    // A layout names one thing or nothing; a tree is refused before anything
    // in this request is applied.
    if (body.layout !== undefined && isSplitLayout(body.layout))
      return c.json({ error: { code: 'conflict', message: ONE_THING_PER_TAB } }, 409);

    // ── VALIDATE, THEN MUTATE, IN ONE TRANSACTION ───────────────────────────
    // This used to pin (and reposition) the tab, then call tabs.update(), then
    // report 404 from a bare catch if that threw. So `{pinned:true, slug:'…'}`
    // with a bad slug persisted the pin AND the position change, emitted
    // nothing, and told the caller the tab didn't exist. Existence is checked
    // once up front, and both writes now commit or roll back together.
    if (!tabs.getById(id))
      return c.json({ error: { code: 'not_found', message: 'tab not found' } }, 404);
    const { pinned, spawned_by: newParent, spawn_deliver: deliver, ...rowPatch } = body;
    // ── REFUSED BEFORE ANYTHING IS WRITTEN ──────────────────────────────────
    // A chat that is its own ancestor has no top-level row to draw it under,
    // and the retirement sweep walks the same pointer. Checked out here rather
    // than inside the transaction so the answer is a 409 with a reason, like
    // the duplicate-slug case below.
    if (newParent !== undefined && newParent !== null) {
      if (newParent === id)
        return c.json({ error: { code: 'conflict', message: 'a chat cannot adopt itself' } }, 409);
      const p = principalOf(c);
      if (p && !canActOnTab(deps.db, p, newParent))
        return c.json(
          { error: { code: 'forbidden', message: 'the destination chat is not yours' } },
          403,
        );
      if (!tabs.getById(newParent))
        return c.json({ error: { code: 'not_found', message: 'parent chat not found' } }, 404);
      if (tabs.wouldCycle(id, newParent))
        return c.json(
          { error: { code: 'conflict', message: 'that would make the chat its own ancestor' } },
          409,
        );
    }
    let updated: Tab;
    try {
      updated = deps.db.transaction((): Tab => {
        // A NAME the user typed is the auto-namer's hard stop, forever.
        // Inside the transaction with the rename itself: a rename that
        // committed without its flag would be silently re-namable by the next
        // AI title, which is precisely the bug this replaces.
        if (rowPatch.name !== undefined) tabs.setNameSticky(id);
        // And an ICON the user picked is the icon generator's hard stop,
        // forever — same contract, same transaction, same failure mode if it
        // were not in one. This route is the ONLY way an icon reaches the row
        // from a human (the rail's glyph click and the context menu's "Change
        // icon…" both land here), so it is the only place the flag has to be
        // set. Note it fires on the value being SUPPLIED, not on it differing:
        // re-picking the emoji a tab already wears is still you choosing it.
        //
        // The EMPTY string is the deliberate exception, and it is the only way
        // back: `{icon: ''}` releases the row entirely — glyph, clock and the
        // sticky flag — so the generator may fill it again. Stickiness is
        // one-way against the MACHINE, not against the person who set it, and
        // clearing your own icon is about as explicit as changing your mind
        // gets. Without the release, an empty PATCH on an already-sticky row
        // (which is every row anyone would want to clear) left it frozen on
        // nothing, permanently, from every surface.
        //
        // `tabs.update` runs after this and would write the empty string back,
        // so the release happens below it, outside this block.
        if (rowPatch.icon) tabs.setIconSticky(id);
        // Inside the transaction with the pin, because the two are one act for
        // the caller that uses them: adopting a STANDING worker into a drawer
        // without pinning it leaves it to the retirement sweep, and pinning it
        // without turning delivery off floods the parent it just moved under.
        if (newParent !== undefined) tabs.setSpawnedBy(id, newParent);
        if (deliver !== undefined) tabs.setSpawnDeliver(id, deliver);
        if (pinned !== undefined) {
          tabs.setPinned(id, pinned);
          // Newly pinned tabs land at the END of the pinned block: appending is
          // the only placement that can't silently displace an order the user
          // already arranged. They can drag from there.
          if (pinned) {
            const maxPos = deps.db
              .prepare(
                'SELECT COALESCE(MAX(position), -1) AS m FROM tabs WHERE workspace_id = (SELECT workspace_id FROM tabs WHERE id = ?) AND pinned = 1 AND id != ?',
              )
              .get(id, id) as { m: number } | undefined;
            deps.db
              .prepare('UPDATE tabs SET position = ? WHERE id = ?')
              .run((maxPos?.m ?? -1) + 1, id);
          }
        }
        // With an all-undefined patch `update` rewrites every column to its
        // current value and DOES bump `updated_at` — so a pin/unpin counts as a
        // structural edit. That's deliberate (pinning is an explicit user act,
        // unlike the pty-driven `touchActivity`, which avoids updated_at
        // precisely because it fires on its own). We call it either way to get
        // a freshly-read Tab to emit and return.
        const next = tabs.update(id, rowPatch);
        // After `update`, which would otherwise leave the empty string sitting
        // in the column, and inside the same transaction so a row can never
        // commit half-released.
        if (rowPatch.icon === '') {
          tabs.releaseIcon(id);
          return { ...next, icon: undefined };
        }
        return next;
      })();
    } catch (err) {
      // The tab exists (checked above), so a throw here is the patch itself
      // being rejected — a duplicate slug, most likely. Say that, instead of
      // the old misleading 404.
      return c.json({ error: { code: 'conflict', message: (err as Error).message } }, 409);
    }
    deps.events.emit({ type: 'tab.updated', tab: decorateTab(deps.cache, deps.db, updated) });
    return c.json(updated);
  });

  app.delete('/:id', async (c) => {
    const id = c.req.param('id');
    // Kills, the DB cascade, cache/activity memo cleanup and the tab.removed
    // event all live in deleteTabCascade — shared with the cron scheduler's
    // close-when-done, so a scheduled tab is torn down exactly like a manual one.
    const ok = await deleteTabCascade(
      { ...deps, ...(deps.tabActivity ? { tabActivity: deps.tabActivity } : {}) },
      id,
    );
    if (!ok) return c.json({ error: { code: 'not_found', message: 'tab not found' } }, 404);
    return c.body(null, 204);
  });

  // Move a whole tab (and all its panes) to a different workspace. Pure FK
  // reparent — the panes reference the tab, not the workspace, so they come
  // along with no layout surgery and no PTY churn. Surfaced to clients as a
  // tab.removed (old workspace) + tab.added (new workspace) pair, which the
  // global event router turns into the right per-workspace tab-list refreshes.
  app.post('/:id/move', async (c) => {
    const id = c.req.param('id');
    const body = z.object({ workspace_id: z.string() }).parse(await c.req.json().catch(() => ({})));
    const fromWorkspace = tabs.getWorkspaceId(id);
    if (!fromWorkspace)
      return c.json({ error: { code: 'not_found', message: 'tab not found' } }, 404);
    if (fromWorkspace === body.workspace_id) {
      // No-op — already there. Return the current tab unchanged.
      const t = tabs.getById(id);
      return c.json(t);
    }
    // A HIDDEN workspace is a system container (the apps container), not a
    // destination. A tab moved there vanishes from every navigator with no way
    // back, and the app registry's teardown will happily delete whatever tab
    // its pane is alone in. The pane-move route already refuses this for
    // `new_tab` destinations (routes/panes.ts); this is the same refusal for
    // whole tabs, and for the same reason.
    //
    // ONLY the hidden case is checked here. A workspace that does not exist at
    // all keeps falling through to the FK failure below, which answers 400 —
    // pre-existing contract, and not this change's business to alter.
    if (workspaces.getById(body.workspace_id)?.hidden)
      return c.json({ error: { code: 'not_found', message: 'target workspace not found' } }, 404);
    let updated: ReturnType<typeof tabs.setWorkspace>;
    // team-muxpad (review R1, V6): a chat that was private only because its
    // workspace was keeps that privacy when it leaves.
    const wasPrivate = !!deps.db
      .prepare(
        `SELECT 1 FROM tabs t LEFT JOIN workspaces w ON w.id = t.workspace_id
          WHERE t.id = ? AND (t.visibility = 'private' OR w.visibility = 'private')`,
      )
      .get(id);
    try {
      updated = tabs.setWorkspace(id, body.workspace_id);
      if (wasPrivate && updated.visibility !== 'private') {
        deps.db.prepare("UPDATE tabs SET visibility = 'private' WHERE id = ?").run(id);
        updated = { ...updated, visibility: 'private' };
      }
    } catch {
      // setWorkspace throws on a missing tab or (via the workspace_id FK) a
      // non-existent target workspace.
      return c.json(
        { error: { code: 'bad_request', message: 'tab or target workspace not found' } },
        400,
      );
    }
    deps.events.emit({ type: 'tab.removed', workspace_id: fromWorkspace, tab_id: id });
    deps.events.emit({
      type: 'tab.added',
      workspace_id: body.workspace_id,
      tab: decorateTab(deps.cache, deps.db, updated),
    });
    return c.json(updated);
  });

  // Merge this tab's panes into another tab, then delete the (now empty)
  // source. Since a tab holds one thing, this only still succeeds for one
  // thing moving into an empty tab; anything that would leave two is refused
  // below. No surface offers it any more. Pure metadata: ptys and
  // agent runners key by pane id, so nothing running notices the move.
  // Cross-workspace merges are allowed (the sidebar drop targets span
  // workspaces).
  app.post('/:id/merge', async (c) => {
    const id = c.req.param('id');
    const body = z.object({ into_tab_id: z.string() }).parse(await c.req.json().catch(() => ({})));
    const source = tabs.getById(id);
    if (!source) return c.json({ error: { code: 'not_found', message: 'tab not found' } }, 404);
    if (body.into_tab_id === id)
      return c.json(
        { error: { code: 'bad_request', message: 'cannot merge a tab into itself' } },
        400,
      );
    const dest = tabs.getById(body.into_tab_id);
    if (!dest)
      return c.json({ error: { code: 'not_found', message: 'destination tab not found' } }, 404);
    const sourceWs = tabs.getWorkspaceId(id);
    const destWs = tabs.getWorkspaceId(dest.id);
    if (!sourceWs || !destWs)
      return c.json({ error: { code: 'not_found', message: 'workspace not found' } }, 404);
    // Merging INTO a hidden container is the same one-way trip as moving there
    // (see POST /:id/move) — the merged panes would land in a workspace no
    // navigator lists. Merging OUT of one is fine and deliberate: it is a way
    // back for anything stranded there.
    if (workspaces.getById(destWs)?.hidden)
      return c.json({ error: { code: 'not_found', message: 'destination tab not found' } }, 404);

    // Enumerate the source's pane ROWS, not its layout leaves: pane rows and
    // the stored layout JSON can drift (row committed, layout write pending/
    // failed), and any row missed here would be destroyed by the panes'
    // ON DELETE CASCADE when the source tab is deleted below — silent pane
    // loss. Layout order first (keeps strip order), stragglers appended.
    const rows = panes.listByTab(id).map((p) => p.id);
    // A merge puts the source's things into the destination, so it ends with
    // two in one tab unless the destination is empty and the source holds
    // exactly one. That is the split by another route; refuse it the same way.
    if (
      rows.length > 1 ||
      tabIsOccupied(
        dest.layout,
        panes.listByTab(dest.id).map((p) => p.id),
      )
    )
      return c.json({ error: { code: 'conflict', message: ONE_THING_PER_TAB } }, 409);
    const rowSet = new Set(rows);
    const inLayout = collectLayoutLeaves(source.layout).filter((pid) => rowSet.has(pid));
    const inLayoutSet = new Set(inLayout);
    const paneIds = [...inLayout, ...rows.filter((pid) => !inLayoutSet.has(pid))];

    // Reparent every pane BEFORE deleting the source tab — rows already
    // pointing at dest are out of the cascade's blast radius.
    const { finalDest } = deps.db.transaction(() => {
      let layout = dest.layout;
      for (const pid of paneIds) {
        panes.setTab(pid, dest.id);
        layout = appendLeafToLayout(layout, pid);
      }
      const fd = tabs.update(dest.id, { layout });
      tabs.delete(id);
      return { finalDest: fd };
    })();
    deps.tabActivity?.forget(id); // source tab is gone — drop its memo

    // Destination events first (same convention as the pane-move route): a
    // client viewing dest must have the panes before the layout referencing
    // them lands.
    for (const pid of paneIds) {
      const p = panes.getById(pid);
      if (p)
        deps.events.emit({
          type: 'pane.added',
          tab_id: dest.id,
          pane: decoratePane(deps.cache, p, deps.db),
        });
    }
    deps.events.emit({ type: 'tab.updated', tab: decorateTab(deps.cache, deps.db, finalDest) });
    for (const pid of paneIds) {
      deps.events.emit({ type: 'pane.removed', tab_id: id, pane_id: pid });
    }
    deps.events.emit({ type: 'tab.removed', workspace_id: sourceWs, tab_id: id });

    return c.json({ to_tab: finalDest, from_tab_id: id, moved_pane_ids: paneIds });
  });

  return app;
}
