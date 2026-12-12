import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import type { AgentMode, LayoutNode, PaneSpec } from '@muxpad/shared';
import {
  AgentModeInputSchema,
  DEFAULT_AGENT_MODE,
  ONE_THING_PER_TAB,
  ROW_NOT_FOUND,
  appendLeafToLayout,
  modeForBackend,
  removeLeafFromLayout,
  rowNoun,
  splitLeadingEmoji,
  tabIsOccupied,
} from '@muxpad/shared';
import type Database from 'better-sqlite3';
import { Hono } from 'hono';
import { z } from 'zod';
import type { AgentBridge } from '../agent-bridge.js';
import { applyModeToStartupCmd, modeFromStartupCmd } from '../agent-modes.js';
import { agentStartupCmd } from '../agent-tab.js';
import { agentPaneHasMessagesAsync } from '../chat/has-messages.js';
import { runRebase } from '../chat/rebase-run.js';
import type { EventBus } from '../events.js';
import type { PaneOps } from '../node-link/PaneRouter.js';
import { withPaneKey } from '../pane-key.js';
import { announceProvision, provisionPane, setProvisionError } from '../pane-provision.js';
import { queuePaneKill } from '../pane-reaper.js';
import { agentCwd, hasProjectContext } from '../project-root.js';
import { type PtydCache, decoratePane, decorateTab } from '../ptyd-cache.js';
import type { PtydClient } from '../ptyd-client/PtydClient.js';
import { whyNot } from '../ptyd-failure.js';
import { randomWorkspaceName } from '../random-name.js';
import { safeCwd } from '../safe-cwd.js';
import { AgentQueueStore } from '../store/AgentQueueStore.js';
import { AgentSessionStore } from '../store/AgentSessionStore.js';
import { LOCAL_NODE_ID, NodeStore } from '../store/NodeStore.js';
import { PaneStore } from '../store/PaneStore.js';
import { SpawnRoundStore } from '../store/SpawnRoundStore.js';
import { TabStore } from '../store/TabStore.js';
import { WorkspaceStore } from '../store/WorkspaceStore.js';
import type { TabActivity } from '../tab-activity.js';
import { retireOrphanedChild } from '../tab-retire.js';
import { principalOf } from '../team/identity.js';
import { NO_TERMINAL, memberWithoutTerminal, safeAgentCommand } from '../team/terminal-access.js';
import { classifyUrlHost, probeUrlHealth } from '../url-health.js';

const defaultShell = process.env.SHELL ?? '/bin/zsh';

/**
 * Same RESOURCE, allowing only for the cosmetic drift between how a URL was
 * recorded and how the client asks about it (a trailing slash, a default port
 * spelled out, host case).
 *
 * The query string IS part of the comparison. It used to be ignored "because it
 * doesn't change which server answers" — true for liveness, false for safety:
 * that let a declared `…/admin` authorize a probe of `…/admin?delete=true`,
 * turning the health endpoint into a one-request side-effect trigger. The
 * fragment is not compared because it is never sent on the wire.
 *
 * Falls back to exact string equality for anything unparseable.
 */
function sameUrl(a: string | null | undefined, b: string): boolean {
  if (!a) return false;
  if (a === b) return true;
  try {
    const x = new URL(a);
    const y = new URL(b);
    const path = (u: URL) => (u.pathname.endsWith('/') ? u.pathname.slice(0, -1) : u.pathname);
    return x.origin === y.origin && path(x) === path(y) && x.search === y.search;
  } catch {
    return false;
  }
}

/** Scheme + host + port, or null when unparseable. Case/default-port
 *  normalization comes free from `URL.origin`. */
function originOf(u: string | null | undefined): string | null {
  if (!u) return null;
  try {
    return new URL(u).origin;
  } catch {
    return null;
  }
}

/**
 * May this pane be converted into something else (a different harness, a
 * plain terminal, a web view)? Returns null when it may, or the human reason
 * it may not.
 *
 * THREE conditions, all enforced here rather than in the UI:
 *
 *  1. It must be an AGENT pane. The gate used to be the exact literal
 *     `muxpad agent --pick`, because conversion existed only for the old
 *     "What do you want to open?" chooser screen. That screen is gone — a new
 *     tab opens straight into the house chat — so requiring `--pick` made the
 *     "open instead: …" strip 409 on every click. Any `muxpad agent` pane
 *     qualifies now; a terminal someone is working in still does not.
 *
 *  2. It must have NO MESSAGES. Conversion kills the runner and respawns, so
 *     it is destructive to a real conversation. We do NOT delegate this to
 *     the client: the strip only renders on a chat that LOOKS empty, but
 *     history replays asynchronously, so an existing conversation reads as
 *     empty for a beat on every reconnect. A click in that window must not be
 *     able to destroy a session, and only the server can promise that.
 *
 *  3. NO TURN MAY BE IN FLIGHT. Condition 2 looks at the transcript, which the
 *     harness writes only as the turn produces records — so between "user hits
 *     send on their phone" and "the first user record is on disk" the chat is
 *     message-free on paper while a real turn is running. A conversion landing
 *     in that window (the same chat still open on the laptop, showing the empty
 *     state and its strip) kills the runner mid-turn. `turnActive` is the live
 *     registry's answer and `agent_sessions.status` is its persisted mirror;
 *     either saying "running" is enough to refuse.
 */
async function conversionRefusal(
  db: Database.Database,
  p: PaneSpec,
  bridge?: AgentBridge | undefined,
): Promise<{ code: string; message: string } | null> {
  if (p.kind !== 'shell' || !(p.startup_cmd?.startsWith('muxpad agent') ?? false)) {
    return { code: 'not_an_agent', message: 'only an agent chat can be converted' };
  }
  // The CODE matters, not just the sentence. The client's empty state decides
  // what it believes about this chat from the answer: `has_messages` is the
  // server correcting our "this chat is empty" render (so the offer must
  // retire), while `mid_turn` is a WAIT — the chat really is empty and the
  // offer should come back when the turn ends. Sniffing the prose to tell
  // those apart would break the first time the wording improved.
  if (await agentPaneHasMessagesAsync(db, p.id)) {
    return {
      code: 'has_messages',
      message: 'this chat already has messages — open a new tab instead',
    };
  }
  const live = bridge?.turnActive(p.id) === true;
  const persisted = new AgentSessionStore(db).getByPane(p.id)?.status === 'running';
  if (live || persisted) {
    return {
      code: 'mid_turn',
      message: 'this chat is mid-turn — wait for it to finish, or open a new tab',
    };
  }
  return null;
}

// A pane URL lands in an <iframe src> with `allow-scripts allow-same-origin`.
// z.string().url() alone accepts `javascript:`/`data:`/`file:` schemes, so pin
// to http(s): the only schemes a web-face pane is ever meant to load, and the
// ones that can't smuggle an inline-script or local-file payload into the frame.
const httpUrl = z
  .string()
  .url()
  .refine((u) => /^https?:\/\//i.test(u), { message: 'url must be http(s)' });

/**
 * Panes are spawned under a specific tab — `POST /api/tabs/:id/panes`.
 */
export function panesTabScopedRoutes(deps: {
  db: Database.Database;
  ptyd: PaneOps;
  cache: PtydCache;
  events: EventBus;
}): Hono {
  const app = new Hono();
  const panes = new PaneStore(deps.db);
  const tabs = new TabStore(deps.db);

  app.post('/:id/panes', async (c) => {
    const tabId = c.req.param('id');
    const t = tabs.getById(tabId);
    if (!t) return c.json({ error: { code: 'not_found', message: 'tab not found' } }, 404);
    const parsed = z
      .object({
        kind: z.enum(['shell', 'url']).optional(),
        url: httpUrl.nullable().optional(),
        shell: z.string().optional(),
        startup_cmd: z.string().nullable().optional(),
        cwd: z.string().optional(),
        env: z.record(z.string(), z.string()).nullable().optional(),
        inherit_cwd_from: z.string().optional(),
        // Which face the pane opens on — agent panes land directly on chat.
        face: z.enum(['terminal', 'web', 'chat']).optional(),
        // Agent mode for an agent pane: 'chat' = Chat mode (muxpad's own
        // assistant, carrying the <dataDir>/chat-mode.md contract), 'agent' =
        // Agent mode, the harness exactly as it ships with capabilities
        // injection only. Omitted → derived from the startup command's own
        // `--mode` flag, and failing that DEFAULT_AGENT_MODE. Accepts the
        // pre-rename 'do'/'deep' from a version-skewed caller.
        mode: AgentModeInputSchema.optional(),
        // Layout placement. `append_to_layout` makes the new pane the tab's
        // layout atomically — into an EMPTY tab, the only kind that takes one.
        // `split_from`, `direction` and `position` are older CLI vocabulary
        // for where a split went; accepted so an old caller is not a 400, and
        // ignored, because there is no split to place.
        append_to_layout: z.boolean().optional(),
        split_from: z.string().optional(),
        // WHICH MACHINE to create this pane on. Omitted means "the
        // workspace's default host", which is itself `local` unless set — so
        // every existing client keeps creating panes exactly where it did.
        node_id: z.string().optional(),
        direction: z.enum(['row', 'column']).optional(),
        position: z.enum(['after', 'before']).optional(),
      })
      // safeParse (not parse): a rejected field — notably a non-http(s) url —
      // must surface as a clean 400, not bubble to Hono's default 500.
      .safeParse(await c.req.json().catch(() => ({})));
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

    // Review R3 (L1): a member in team mode gets an agent chat (or a web
    // pane), never a terminal — and never their own command, shell or
    // environment, which the pane's shell would run as the server's account.
    if (memberWithoutTerminal(principalOf(c)) && (body.kind ?? 'shell') === 'shell') {
      const cmd = body.startup_cmd ?? null;
      const agent = body.face === 'chat' || (cmd?.startsWith('muxpad agent') ?? false);
      if (!agent || (cmd !== null && !safeAgentCommand(cmd)) || body.shell || body.env)
        return c.json({ error: { code: 'forbidden', message: NO_TERMINAL } }, 403);
    }

    /**
     * ── NO SECOND THING IN A TAB, WHOEVER ASKS ───────────────────────────
     *
     * The split is gone. A tab holds ONE chat, agent or terminal, because
     * every question of the form "which pane is this tab's chat" had no
     * answer and the code guessed — and the guess was "the first one
     * created". The measured cost: a sub-chat's 77KB report delivered into
     * the left half of a split while its owner was reading the right half,
     * leaving a chat with no record of work it had itself dispatched.
     *
     * This used to refuse only a caller that asked the SERVER to place the
     * pane (`append_to_layout` / `split_from` — the CLI). The web never asked:
     * it created the pane, then PATCHed the split layout itself, so a terminal
     * tab could still be split from its `+`. The refusal is now about the TAB,
     * not the request: an occupied tab takes no new row on any path, and the
     * tab PATCH refuses a split layout on its own (routes/tabs.ts).
     *
     * "Occupied" is read off the layout (tabIsOccupied), which is what keeps a
     * document's backing tab — rows with no layout, never shown as a tab —
     * working, and keeps an EMPTY tab able to get its first chat.
     */
    if (
      tabIsOccupied(
        t.layout,
        panes.listByTab(tabId).map((p) => p.id),
      )
    )
      return c.json({ error: { code: 'conflict', message: ONE_THING_PER_TAB } }, 409);

    const kind = body.kind ?? 'shell';
    if (kind === 'url') {
      if (!body.url) {
        return c.json(
          { error: { code: 'bad_request', message: 'url required for kind=url' } },
          400,
        );
      }
      if (body.shell || body.startup_cmd || body.cwd || body.env || body.inherit_cwd_from) {
        return c.json(
          {
            error: {
              code: 'bad_request',
              message: 'shell/cwd/startup_cmd/env/inherit_cwd_from not allowed for kind=url',
            },
          },
          400,
        );
      }
      const pane = panes.create({ tab_id: tabId, kind: 'url', url: body.url });
      deps.events.emit({
        type: 'pane.added',
        tab_id: tabId,
        pane: decoratePane(deps.cache, pane, deps.db),
      });
      if (body.append_to_layout) {
        // The tab was empty (anything else was refused above), so placing the
        // pane IS the whole layout. `split_from` / `direction` / `position`
        // are still accepted from an older CLI and mean nothing now.
        const nextLayout: LayoutNode = pane.id;
        tabs.update(tabId, { layout: nextLayout });
      }
      const updated = tabs.getById(tabId);
      if (updated)
        deps.events.emit({ type: 'tab.updated', tab: decorateTab(deps.cache, deps.db, updated) });
      return c.json(pane, 201);
    }

    // cwd resolution order: explicit `cwd` wins → else inherit from a sibling
    // pane's *current* shell cwd (from the synchronous ptyd cache) → else
    // that sibling's stored spawn cwd → else homedir.
    let cwd = body.cwd;
    if (!cwd && body.inherit_cwd_from) {
      const source = panes.getById(body.inherit_cwd_from);
      if (source && source.tab_id === tabId) {
        const live = deps.cache.getCwd(source.id);
        // source.cwd is nullable since the schema widening for URL panes;
        // collapse null back to undefined so safeCwd's home fallback fires.
        cwd = live ?? source.cwd ?? undefined;
      }
    }

    // The chat face is agent-pane-only (the runner is the one chat driver);
    // enforcing it at the WRITE path is what keeps stale clients and scripts
    // from re-stranding panes on a driverless chat face (migration 14 swept
    // the legacy rows once — this keeps them swept).
    if (body.face === 'chat' && !body.startup_cmd?.startsWith('muxpad agent')) {
      return c.json(
        {
          error: {
            code: 'bad_request',
            message: 'only a chat or an agent can show the chat view — this is a terminal',
          },
        },
        400,
      );
    }
    // Fall back to home if the resolved cwd (often an inherited sibling cwd) no
    // longer exists — a deleted dir makes the shell spawn fail + the pane
    // cascade-delete itself (see safeCwd). For an AGENT pane, snap up to the git
    // root so it starts with project context (rules/MCP), not a random subdir.
    const isAgent = body.face === 'chat' || (body.startup_cmd?.startsWith('muxpad agent') ?? false);
    // ── WHICH MACHINE, RESOLVED BEFORE THE CWD ──────────────────────────
    //
    // An explicit `node_id` wins; else the workspace's default host; else
    // this machine. `defaultNodeFor` falls back to local for a workspace
    // naming a node since removed, so deleting a machine cannot make "new
    // pane" fail — it just makes new panes land here.
    //
    // Resolved HERE, above the cwd, because `safeCwd` and `agentCwd` are
    // LOCAL FILESYSTEM operations: they stat the path and fall back to THIS
    // machine's home, and `agentCwd` snaps to THIS machine's git root. Run
    // them for a remote pane and a perfectly good /home/owner/work silently
    // becomes /Users/owner — which is exactly what happened the first time
    // a pane was created on the VM.
    //
    // A remote pane's path is passed through untouched. We cannot stat
    // another machine's filesystem from here, and guessing is worse than
    // letting that node's ptyd fail loudly about a path it can see.
    //
    // The node is also stamped onto the row BEFORE anything spawns, which is
    // what makes the spawn land correctly: PaneRouter reads the column.
    const nodes = new NodeStore(deps.db);
    const wsId = tabs.getWorkspaceId(tabId);
    // A SECOND PANE JOINS THE FIRST ONE'S MACHINE. A tab holding a chat on the
    // VM and a terminal on the mac is not a split view of anything — and for
    // the pane the user is about to type in, "which machine am I on" would be
    // answered by whichever pane they clicked. Explicit `node_id` still wins,
    // then the tab's own panes, then the workspace default.
    const sibling = deps.db
      .prepare(
        'SELECT node_id AS n FROM panes WHERE tab_id = ? ORDER BY created_at ASC, id ASC LIMIT 1',
      )
      .get(tabId) as { n: string | null } | undefined;
    const nodeId =
      body.node_id ?? sibling?.n ?? (wsId ? nodes.defaultNodeFor(wsId) : LOCAL_NODE_ID);
    const resolvedCwd =
      nodeId === LOCAL_NODE_ID ? (isAgent ? agentCwd(safeCwd(cwd)) : safeCwd(cwd)) : (cwd ?? null);
    // THE ROW AND THE COMMAND MUST AGREE. The row is what the UI and
    // `muxpad claude` read; the command is what a respawn actually boots. An
    // API caller can supply either, both, or neither, so resolve once and
    // write both from the same value:
    //   explicit `mode`  wins (and is baked into the command),
    //   else the command's own `--mode` flag is believed,
    //   else DEFAULT_AGENT_MODE — the flip — and the flag is added to match.
    // The old code stamped `mode` on the row and left the command alone,
    // which could hand back a pane that reported Chat and respawned as Agent.
    // …and Chat mode is CLAUDE-ONLY (modeForBackend): the backend is whatever
    // the caller's own startup command selected, so a `--backend codex` pane
    // lands in Agent mode no matter what `mode` says.
    const requestedBackend = body.startup_cmd?.match(
      /--backend (claude|codex|cursor|antigravity)/,
    )?.[1];
    const agentMode: AgentMode | undefined = isAgent
      ? modeForBackend(
          body.mode ?? modeFromStartupCmd(body.startup_cmd) ?? DEFAULT_AGENT_MODE,
          requestedBackend,
        )
      : undefined;
    const startupCmd = agentMode
      ? applyModeToStartupCmd(body.startup_cmd ?? null, agentMode)
      : (body.startup_cmd ?? null);
    // THE SHELL BELONGS TO THE MACHINE THE PANE IS ON. `defaultShell` here is
    // THIS machine's, and `/bin/zsh` does not exist on a stock Ubuntu host —
    // the first pane the default-host picker created died instantly with only
    // "the pty exited immediately after starting" to show for it. PaneRouter
    // substitutes the host's shell at spawn time as a backstop for rows that
    // already exist; writing it correctly HERE is what makes the row, the UI
    // and the respawn command agree. Null when the host has not described
    // itself yet, in which case the backstop is all there is.
    const resolvedShell = body.shell ?? nodes.shellFor(nodeId) ?? defaultShell;
    const pane = panes.create({
      tab_id: tabId,
      shell: resolvedShell,
      cwd: resolvedCwd,
      startup_cmd: startupCmd,
      env: body.env ?? null,
      ...(body.face ? { face: body.face } : {}),
      ...(agentMode ? { mode: agentMode } : {}),
      node_id: nodeId,
    });
    deps.events.emit({
      type: 'pane.added',
      tab_id: tabId,
      pane: decoratePane(deps.cache, pane, deps.db),
    });
    if (body.append_to_layout) {
      // Empty tab (see the refusal above): the new pane is the whole layout.
      const nextLayout: LayoutNode = pane.id;
      tabs.update(tabId, { layout: nextLayout });
    }
    // Even an off-layout pane changes ownership and therefore corpus membership.
    const updated = tabs.getById(tabId);
    if (updated)
      deps.events.emit({ type: 'tab.updated', tab: decorateTab(deps.cache, deps.db, updated) });
    // Eager spawn: otherwise the PTY only starts when the frontend mounts
    // the XtermPane (i.e. when the user navigates to its tab). A CLI-created
    // pane with --cmd would sit idle until then. Same spec shape as ws.ts.
    //
    // Through provisionPane, exactly as bootstrapTab's is, because THIS route
    // makes chat panes too — HOUSE_CHAT_PANE_CREATE splits a new Chat into an
    // existing tab — and a chat-face pane has no lazy-spawn fallback: its client
    // attaches to /ws/chat, never to the pty. The old bare `catch {}` here was
    // the same silent death as the one on the tab path. A terminal pane loses
    // nothing by going through it either; it gains the retry.
    const workspaceId = tabs.getWorkspaceId(tabId);
    const provisioning = provisionPane(deps, {
      id: pane.id,
      shell: pane.shell ?? defaultShell,
      startup_cmd: pane.startup_cmd,
      cwd: safeCwd(pane.cwd),
      env: pane.env,
      tab_id: tabId,
      workspace_id: workspaceId,
    });
    // The FIRST attempt only — same trade as the tab path: this route is on the
    // client's create path, the retries are not worth holding it open for, and
    // `settled` is a promise nobody has to hold (it cannot reject).
    await provisioning.first;
    return c.json(pane, 201);
  });

  return app;
}

export function panesScopedRoutes(deps: {
  db: Database.Database;
  ptyd: PaneOps;
  cache: PtydCache;
  events: EventBus;
  /** Late-bound relay into the live runner registry — used to tell a running
   *  agent that its mode changed. Optional: without it a mode PATCH still
   *  persists and still takes full effect on the next respawn. */
  agentBridge?: AgentBridge;
  /** Only used to drop a deleted/moved pane's activity memo. */
  tabActivity?: TabActivity;
  /**
   * These queue rows were destroyed without being relayed — wired to
   * `ReportDelivery.noteQueueDropped`, exactly as ws.ts's own clears are.
   * Changing a chat's FOLDER drops its queue, and a worker's report sitting in
   * there is stamped delivered to a session that never read it.
   */
  onQueueDropped?: (queueIds: readonly string[]) => void;
}): Hono {
  const app = new Hono();
  const panes = new PaneStore(deps.db);
  const tabs = new TabStore(deps.db);
  /** Drop this pane's queue and give back any worker report riding in it. */
  const clearQueue = (paneId: string): void => {
    const queue = new AgentQueueStore(deps.db);
    const dropped = queue.list(paneId).map((row) => row.id);
    if (queue.clear(paneId) > 0) deps.onQueueDropped?.(dropped);
  };
  // Only for validating a `new_tab` move's destination workspace (below).
  const workspaces = new WorkspaceStore(deps.db);

  // Flat enumeration: every pane across all VISIBLE workspaces, decorated, each
  // row joined with its tab/workspace id+name. A supervisor's "org chart" view —
  // without this a caller must fan out over workspaces → tabs → panes.
  //
  // Hidden system containers are excluded unless `?all=1`, the same convention
  // (and the same reason) as GET /api/workspaces. This is not cosmetic: a
  // registered app is a pane in the hidden apps container, the universal agent
  // instructions point agents at `muxpad pane list --all` as "the map", and the
  // very next verb they are taught is `muxpad pane send <id>`. Listing an app's
  // pane here invites an agent to type keystrokes into a running web server —
  // for something it has no business touching, since `muxpad app` is the verb
  // for apps. `?all=1` keeps the escape hatch for debugging a stuck pty.
  app.get('/', async (c) => {
    const includeHidden = c.req.query('all') === '1';
    const rows = deps.db
      .prepare(
        `SELECT p.id AS pane_id, t.id AS tab_id, t.name AS tab_name,
                w.id AS workspace_id, w.name AS workspace_name
         FROM panes p
         JOIN tabs t ON t.id = p.tab_id
         JOIN workspaces w ON w.id = t.workspace_id
         ${includeHidden ? '' : 'WHERE w.hidden = 0'}
         ORDER BY w.position ASC, w.created_at ASC,
                  t.position ASC, t.created_at ASC,
                  p.created_at ASC`,
      )
      .all() as Array<{
      pane_id: string;
      tab_id: string;
      tab_name: string;
      workspace_id: string;
      workspace_name: string;
    }>;
    // One listPanes RPC instead of a hasPane per row; if ptyd is unreachable
    // every pane reads as not running — the rows themselves are still useful.
    let live: Set<string>;
    try {
      live = new Set(await deps.ptyd.listPanes());
    } catch {
      live = new Set();
    }
    const out = [];
    for (const r of rows) {
      const p = panes.getById(r.pane_id);
      if (!p) continue; // raced a delete between the join and the fetch
      out.push({
        ...decoratePane(deps.cache, p, deps.db),
        // Live shell cwd when ptyd has reported one; else the spawn cwd row.
        cwd: deps.cache.getCwd(p.id) ?? p.cwd,
        isRunning: live.has(p.id),
        tab_id: r.tab_id,
        tab_name: r.tab_name,
        workspace_id: r.workspace_id,
        workspace_name: r.workspace_name,
      });
    }
    return c.json(out);
  });

  app.get('/:id', async (c) => {
    const p = panes.getById(c.req.param('id'));
    if (!p) return c.json({ error: { code: 'not_found', message: ROW_NOT_FOUND } }, 404);
    // hasPane is an async RPC; this handler is rare (single-pane GET).
    // Fall back to false if ptyd is disconnected — the row is still
    // useful for the caller.
    let isRunning = false;
    try {
      isRunning = await deps.ptyd.hasPane(p.id);
    } catch {
      isRunning = false;
    }
    // Decorated (title/fg/attention/busy/app_urls) like the flat list — the
    // web's pinned rows seed their badges from this single-pane GET.
    return c.json({ ...decoratePane(deps.cache, p, deps.db), isRunning });
  });

  app.patch('/:id', async (c) => {
    const id = c.req.param('id');
    const p = panes.getById(id);
    if (!p) return c.json({ error: { code: 'not_found', message: ROW_NOT_FOUND } }, 404);
    const body = z
      .object({
        kind: z.enum(['shell', 'url']).optional(),
        url: httpUrl.nullable().optional(),
        // User-given pane name for the tab-strip label. '' or null clears it
        // back to the live-derived title. Independent of kind/url edits.
        name: z.string().nullable().optional(),
        // Which face the pane shows (terminal | web | chat) + the web face's
        // URL. Server-persisted so it survives reloads and follows the user
        // across devices; the emitted pane.updated syncs other clients live.
        face: z.enum(['terminal', 'web', 'chat']).optional(),
        // Same iframe sink as `url`, so same http(s) gate — but '' / null are
        // the legitimate "clear the web face" signals and must pass through.
        face_url: httpUrl.or(z.literal('')).nullable().optional(),
        // Agent mode (Chat / Agent). See the handler below for the
        // mid-session semantics — deliberately NOT a respawn. Accepts the
        // pre-rename 'do'/'deep': rejecting a version-skewed client's PATCH
        // would leave it unable to change a pane's mode at all.
        mode: AgentModeInputSchema.optional(),
      })
      // safeParse (not parse): a rejected url/face_url must 400, not 500.
      .safeParse(await c.req.json().catch(() => ({})));
    if (!body.success)
      return c.json(
        {
          error: { code: 'bad_request', message: body.error.issues[0]?.message ?? 'invalid body' },
        },
        400,
      );
    const patch = body.data;

    // ── VALIDATE EVERYTHING FIRST, THEN MUTATE ──────────────────────────────
    // This handler used to interleave the two: `{name:'renamed', mode:'chat'}`
    // against a non-agent pane persisted the rename and THEN returned 400, so
    // the caller saw a failure while half its patch had landed and no
    // pane.updated was emitted to tell anyone. A PATCH is one edit — it applies
    // whole or not at all. Every semantic check runs here, before the first
    // write; the writes themselves go in one transaction below.
    const isAgentPane = p.face === 'chat' || (p.startup_cmd?.startsWith('muxpad agent') ?? false);
    // Choosing a non-Claude harness IS choosing Agent mode (modeForBackend) —
    // so a `mode: 'chat'` patch against a codex/cursor pane resolves to Agent
    // rather than 400ing. Collapsed, not handled: the response carries the mode
    // the pane actually has, which is the only thing the caller needs.
    const paneBackend =
      p.startup_cmd?.match(/--backend (claude|codex|cursor|antigravity)/)?.[1] ?? 'claude';
    if (patch.mode !== undefined) patch.mode = modeForBackend(patch.mode, paneBackend);
    const modeChanged = patch.mode !== undefined && patch.mode !== p.mode;
    if (modeChanged && !isAgentPane) {
      return c.json(
        {
          error: {
            code: 'bad_request',
            message: 'only a chat or an agent has a mode — this is a terminal',
          },
        },
        400,
      );
    }
    if (patch.face === 'chat' && !p.startup_cmd?.startsWith('muxpad agent')) {
      // Chat face is agent-pane-only — see the create-path guard above.
      return c.json(
        {
          error: {
            code: 'bad_request',
            message: 'only a chat or an agent can show the chat view — this is a terminal',
          },
        },
        400,
      );
    }
    const kindFlip = patch.kind !== undefined && patch.kind !== p.kind;
    if (kindFlip && patch.kind === 'shell' && memberWithoutTerminal(principalOf(c))) {
      return c.json({ error: { code: 'forbidden', message: NO_TERMINAL } }, 403);
    }
    if (!kindFlip && patch.url !== undefined && p.kind !== 'url') {
      return c.json(
        { error: { code: 'bad_request', message: 'only a web view has a url of its own' } },
        400,
      );
    }

    // ── ptyd side effects (async — a better-sqlite3 transaction is strictly
    //    synchronous, so nothing that awaits may sit inside the commit below).
    if (kindFlip) {
      // Kind flip: close ptyd-attached clients FIRST (with code 4001) so
      // they don't see the PTY-exit close (code 1000) that killPane would
      // otherwise race ahead and emit. Then kill the PTY on ptyd. Lossy
      // by design — the new kind starts fresh.
      //
      // ptyd holds runtime state; SQLite is the source of truth. If ptyd
      // is unreachable, the DB mutation must still proceed — ptyd has no
      // persistent state, so when it reconnects it doesn't need cleanup.
      try {
        await deps.ptyd.closePtyClients(id);
      } catch {
        // ptyd disconnected; proceed with the kind flip in the DB.
      }
      try {
        await deps.ptyd.killPane(id);
      } catch {
        // ptyd disconnected; proceed — the reaper retries the kill until
        // ptyd confirms, so no straggler pty outlives the kind flip.
        queuePaneKill(deps.db, id);
      }
      deps.cache.forget(id);
    }

    // ── COMMIT: all-or-nothing.
    //
    // MODE, MID-SESSION SEMANTICS, stated honestly (see agent-modes.ts for the
    // harness-by-harness evidence): NO harness lets us rewrite a live
    // session's system prompt. So this endpoint does exactly two things and
    // does NOT respawn the pane (that would kill the conversation, background
    // subagents and scheduled wakeups — far too violent for a toggle):
    //   1. persists the mode and rewrites `startup_cmd`, so the very next
    //      respawn boots with the real system-prompt-level overlay; and
    //   2. relays a `mode` frame to the live runner (after the commit), which
    //      prepends ONE delimited <muxpad-mode> note to the next user message.
    // The live turn therefore gets an in-conversation instruction, not a new
    // system prompt — weaker, and it can drift over a long session. That's
    // the true behavior, so it's what we implement and document.
    deps.db.transaction(() => {
      if (patch.name !== undefined) panes.setName(id, patch.name);
      if (modeChanged) {
        const nextMode: AgentMode = patch.mode as AgentMode;
        panes.setMode(id, nextMode);
        const nextCmd = applyModeToStartupCmd(p.startup_cmd, nextMode);
        if (nextCmd !== p.startup_cmd) panes.setStartupCmd(id, nextCmd);
      }
      // Face flips never touch ptyd — the terminal keeps running underneath
      // whatever face is showing.
      if (patch.face !== undefined) panes.setFace(id, patch.face, patch.face_url);
      else if (patch.face_url !== undefined) panes.setFace(id, p.face, patch.face_url);
      if (kindFlip) {
        if (patch.kind === 'url') {
          panes.updateKind(id, { kind: 'url', url: patch.url ?? null });
        } else {
          // Default shell pane: pick the host's $SHELL + $HOME so the new
          // pane is usable on next WS attach. Lazy-spawn happens on connect.
          panes.updateKind(id, {
            kind: 'shell',
            shell: process.env.SHELL ?? '/bin/zsh',
            cwd: process.env.HOME ?? '/',
          });
        }
      } else if (patch.url !== undefined) {
        panes.updateUrl(id, patch.url ?? '');
      }
    })();
    // Live relay only after the row is committed, so the runner is never told
    // about a mode the DB rolled back.
    if (modeChanged) deps.agentBridge?.setMode(id, patch.mode as AgentMode);

    const refreshed = panes.getById(id);
    if (refreshed) {
      // Every pane.updated goes through decoratePane — no route hand-builds
      // the payload. A partial event here used to blank `busy` on the client
      // (TabView coalesces from the previous row, and an absent field reads as
      // undefined), so a face switch / rename mid-turn killed the spinner until
      // the next busy EDGE. It also poisoned the sidebar's (busy,attention)
      // dedup signature, swallowing the real busy→false edge afterwards.
      const decorated = decoratePane(deps.cache, refreshed, deps.db);
      deps.events.emit({ type: 'pane.updated', tab_id: refreshed.tab_id, pane: decorated });
      return c.json(decorated);
    }
    return c.json(refreshed);
  });

  app.delete('/:id', async (c) => {
    const id = c.req.param('id');
    const p = panes.getById(id);
    if (!p) return c.json({ error: { code: 'not_found', message: ROW_NOT_FOUND } }, 404);
    // Capture tab_id BEFORE the delete so the event still carries it.
    const tabId = p.tab_id;
    // ptyd holds runtime state; SQLite is the source of truth. If ptyd
    // is unreachable, the DB mutation must still proceed — ptyd has no
    // persistent state, so when it reconnects it doesn't need cleanup.
    try {
      await deps.ptyd.killPane(id);
    } catch {
      // ptyd disconnected/kill lost: proceed with the DB delete, but queue
      // the kill — the reaper retries until the pty is confirmed gone.
      queuePaneKill(deps.db, id);
      // (the runtime, if any, would otherwise run forever with no row.)
    }
    // Row FIRST, cache second. `cache.forget` fires 'paneRemoved', whose
    // subscriber emits a decorated `pane.updated` for any pane whose row still
    // exists — so forgetting before the delete announced an update for a pane
    // we were about to remove. Deleting first makes that lookup miss, and
    // `pane.removed` below is the only event this path produces.
    panes.delete(id);
    deps.cache.forget(id);
    deps.tabActivity?.forgetPane(id);
    deps.events.emit({ type: 'pane.removed', tab_id: tabId, pane_id: id });
    // No pane means no future turn-end or supervisor verdict can finish this
    // child. Apply the same orphan transition as startup reconciliation now.
    retireOrphanedChild(deps, tabId);
    // The tab's LAYOUT still names the pane we just deleted, and `pane.removed`
    // deliberately carries no layout — so every client holding this tab keeps a
    // leaf pointing at nothing (a phantom mosaic tile in split mode, a header
    // that opens blank in tabbed mode). The desktop's own close path PATCHes the
    // layout itself, which is why this was invisible there; the mobile sheet's
    // pane list, the CLI and any API caller do not, and the only repair on the
    // server is the lazy prune inside GET /api/tabs/:id — which the tab LIST
    // never runs. Prune here, where the pane actually goes away, and announce it.
    //
    // Emitted even when the layout was already clean (the desktop patched it
    // first): the tab's rollup — status, agents, unread — moved regardless, and
    // `pane.removed` is a dead end for it in web/src/tabs.ts.
    const sourceTab = tabs.getById(tabId);
    if (sourceTab) {
      const pruned = removeLeafFromLayout(sourceTab.layout, id);
      const tabRow =
        JSON.stringify(pruned) === JSON.stringify(sourceTab.layout)
          ? sourceTab
          : tabs.update(tabId, { layout: pruned });
      deps.events.emit({ type: 'tab.updated', tab: decorateTab(deps.cache, deps.db, tabRow) });
    }
    return c.body(null, 204);
  });

  /**
   * REBASE: same chat, fresh context, today's instructions.
   *
   * "We have a ton of these 'older build' chats and it's not helpful and I
   * keep creating new chats asking them to look at the old chat and try to
   * continue my work there."
   *
   * By default it is a TRANSCRIPT rebase (chat/transcript-rebase.ts): the
   * same turns, with the stale instructions that leaked into them removed and
   * the compactions undone, resumed by a fresh runner on today's system
   * prompt. A chat that cannot be replayed is RESUMED as it is — a new
   * process, so a new system prompt, and every message kept. Only an explicit
   * `{"mode":"fresh"}` replaces the history with a briefing (chat/rebase.ts).
   * See RebaseMode in chat/rebase-run.ts.
   *
   * A POST and never automatic: it ends background subagents, wake-ups and
   * any running turn, so the moment is the user's to pick.
   */
  app.post('/:id/rebase', async (c) => {
    const id = c.req.param('id');
    const p = panes.getById(id);
    if (!p) return c.json({ error: { code: 'not_found', message: ROW_NOT_FOUND } }, 404);
    const bridge = deps.agentBridge;
    if (!bridge) {
      return c.json(
        { error: { code: 'unavailable', message: 'no agent bridge — server still starting' } },
        503,
      );
    }
    const workspaceId = tabs.getWorkspaceId(p.tab_id);
    // BEST AVAILABLE unless the caller explicitly asks otherwise. The button
    // sends no mode at all — see RebaseMode; `fresh` is API/CLI only.
    const body = (await c.req.json().catch(() => ({}))) as {
      mode?: unknown;
      agent_mode?: unknown;
      from_pane?: unknown;
    };
    const mode = body?.mode === 'fresh' ? 'fresh' : body?.mode === 'keep' ? 'keep' : 'auto';
    // ─── A REBASE IS THE RESPAWN A MODE SWITCH IS NOT ALLOWED TO DO ────────
    //
    // `agent_mode`, NOT `mode`: this route already has a `mode` and it means
    // something else entirely (RebaseMode — auto|fresh|keep). Two different
    // "mode"s in one body is how someone eventually passes the wrong one.
    //
    // PATCH /panes/:id {mode} deliberately does not respawn — that would kill
    // the conversation, background subagents and wakeups, "far too violent for
    // a toggle" — so it persists the mode for the next boot and hands the live
    // session a one-off <muxpad-mode> note, which a long chat can drift from.
    // A rebase IS that next boot. Setting the mode here means the fresh
    // session reads the contract as a SYSTEM PROMPT rather than as a note, and
    // the transcript rebase hands it the real turns, so the switch costs no
    // context and no identity: same pane, so the same crons, tasks, name and
    // drawer, which is the whole reason this beats starting a new chat.
    //
    // Persisted BEFORE runRebase on purpose: the respawn above re-reads
    // `startup_cmd` from the row, so the overlay rides in with no extra wiring.
    let revertMode: (() => void) | null = null;
    const asked = body?.agent_mode;
    if (asked !== undefined) {
      if (asked !== 'chat' && asked !== 'agent') {
        return c.json(
          { error: { code: 'bad_request', message: "agent_mode must be 'chat' or 'agent'" } },
          400,
        );
      }
      // `modeForBackend` resolves chat -> agent for codex/cursor, which have no
      // overlay to carry. Refusing loudly beats silently rebasing into the
      // mode you did not ask for.
      // Derived the same way the PATCH route derives it, from the startup
      // command, defaulting to claude.
      const backend =
        p.startup_cmd?.match(/--backend (claude|codex|cursor|antigravity)/)?.[1] ?? 'claude';
      const resolved = modeForBackend(asked, backend);
      if (resolved !== asked) {
        return c.json(
          {
            error: {
              code: 'bad_request',
              message: `this chat's backend has no Chat mode — it stays an agent`,
            },
          },
          400,
        );
      }
      if (resolved !== p.mode) {
        panes.setMode(id, resolved);
        const nextCmd = applyModeToStartupCmd(p.startup_cmd, resolved);
        if (nextCmd !== p.startup_cmd) panes.setStartupCmd(id, nextCmd);
        // …and REMEMBER HOW TO PUT IT BACK. The write has to land before
        // runRebase, because the respawn reads `startup_cmd` from the row —
        // but a rebase refuses for several ordinary reasons (a turn in
        // flight, a queued message, a sub-chat still working), and leaving
        // the mode switched after a refusal would hand the pane a new
        // contract on some later, unrelated respawn, for a switch that
        // visibly did not happen.
        revertMode = () => {
          panes.setMode(id, p.mode);
          if (nextCmd !== p.startup_cmd) panes.setStartupCmd(id, p.startup_cmd);
        };
      }
    }
    // WHO ASKED, when a pane asked about itself — see `askedBy`. The CLI sends
    // its own MUXPAD_PANE_ID here. Not authenticated, and it does not need to
    // be: the only thing it buys is permission to end YOUR OWN turn, which is
    // what pressing the button in that chat does anyway.
    const askedBy = typeof body?.from_pane === 'string' ? body.from_pane : undefined;
    const result = await runRebase(
      {
        db: deps.db,
        respawn: async (paneId) => {
          try {
            await deps.ptyd.killPane(paneId);
          } catch {
            // Same as respawn: ensurePane below is what actually has to work.
          }
          deps.cache.forget(paneId);
          await deps.ptyd.ensurePane({
            id: p.id,
            shell: p.shell ?? defaultShell,
            // Re-read: runRebase has just rewritten its `--resume` — to the
            // rebased session, or (the briefing path) away entirely.
            startup_cmd: panes.getById(paneId)?.startup_cmd ?? p.startup_cmd,
            cwd: safeCwd(p.cwd),
            env: withPaneKey(p.env, p.id),
            tab_id: p.tab_id,
            ...(workspaceId !== undefined ? { workspace_id: workspaceId } : {}),
          });
        },
        submit: (paneId, text) => bridge.submitSend(paneId, text),
        // The quiesce probes — see RebaseDeps. A rebase replaces the
        // conversation file, so anything in flight when it runs is lost.
        turnActive: (paneId) => bridge.turnActive(paneId),
        queued: (paneId) => new AgentQueueStore(deps.db).count(paneId),
        openRounds: (tabId) => new SpawnRoundStore(deps.db).openRoundsByParent(tabId).length,
        undeliveredRounds: (tabId) =>
          new SpawnRoundStore(deps.db).undeliveredByParent(tabId).length,
      },
      id,
      mode,
      askedBy,
    );
    if (!result.ok) {
      revertMode?.();
      const status =
        result.code === 'not_found'
          ? 404
          : result.code === 'no_briefing' || result.code === 'respawn_failed'
            ? 503
            : // 409: nothing is wrong with the request, the chat is just not
              // quiet. The web turns this one into "try again in a moment"
              // rather than an error about the chat.
              result.code === 'busy'
              ? 409
              : 400;
      return c.json({ error: { code: result.code, message: result.message } }, status);
    }
    return c.json(result);
  });

  app.post('/:id/respawn', async (c) => {
    const id = c.req.param('id');
    const p = panes.getById(id);
    if (!p) return c.json({ error: { code: 'not_found', message: ROW_NOT_FOUND } }, 404);
    if (p.kind === 'url') {
      return c.json(
        { error: { code: 'bad_request', message: 'a web view has nothing running to restart' } },
        400,
      );
    }
    // ptyd holds runtime state; SQLite is the source of truth. If ptyd
    // is unreachable, swallow the kill — the second call (ensurePane)
    // below will still surface a 503 since respawn cannot proceed
    // without a fresh runtime.
    try {
      await deps.ptyd.killPane(id);
    } catch {
      // proceed to ensurePane; if ptyd is genuinely down it'll fail too.
    }
    deps.cache.forget(id);
    // p.shell / p.cwd are nullable on PaneSpec (URL panes), but we've
    // already returned early for kind === 'url' so they should be non-null
    // here. Fall back defensively in case a row is malformed.
    // workspace_id lets the respawned runtime inject MUXPAD_WORKSPACE_ID
    // into the new shell. The shared Tab shape omits workspace_id, so we
    // pull it via the dedicated TabStore helper.
    const workspaceId = tabs.getWorkspaceId(p.tab_id);
    // ensurePane after killPane is the one place a 5xx is legitimate:
    // respawn means "make this pane runnable now". If ptyd is unreachable
    // we can't start a runtime, so surface 503 to the caller.
    try {
      await deps.ptyd.ensurePane({
        id: p.id,
        shell: p.shell ?? defaultShell,
        startup_cmd: p.startup_cmd,
        cwd: safeCwd(p.cwd),
        env: withPaneKey(p.env, p.id),
        tab_id: p.tab_id,
        ...(workspaceId !== undefined ? { workspace_id: workspaceId } : {}),
      });
    } catch (err) {
      // A respawn is a USER-INITIATED retry, so it answers straight away rather
      // than starting a ladder underneath their finger — but the verdict is
      // recorded all the same. Without this, tapping "Start agent" on a chat
      // whose provisioning had failed and failing again would CLEAR the reason
      // from the row (the button owns its own local error string, the row does
      // not), so a reload came back to the neutral "no agent yet" and the
      // diagnosis was lost.
      const why = whyNot(`restart this ${rowNoun(p)}`, err);
      setProvisionError(id, { error: why, at: Date.now(), attempts: 1 });
      announceProvision(deps, id);
      return c.json({ error: { code: 'ptyd_unavailable', message: why } }, 503);
    }
    // It was ACCEPTED. That is not the same as it being alive, and clearing the
    // complaint here on the strength of the acknowledgement alone would rebuild
    // the original bug inside the retry button: a respawn that acks and whose
    // pty then dies would drop the reason and drop the chat back onto the
    // neutral "no agent yet".
    //
    // So the verdict is settled the same way a create's is — one more
    // `ensurePane` (idempotent: ptyd's getOrCreate hands back the runtime it
    // already has) followed by a liveness check a beat later, which then either
    // clears the reason or replaces it. `attempts: 1` because the user is
    // already retrying by hand and a ladder under their finger only delays the
    // honest answer. Unawaited: the 204 goes out now, exactly as it did before.
    void provisionPane(deps, {
      id: p.id,
      shell: p.shell ?? defaultShell,
      startup_cmd: p.startup_cmd,
      cwd: safeCwd(p.cwd),
      env: withPaneKey(p.env, p.id),
      tab_id: p.tab_id,
      attempts: 1,
      ...(workspaceId !== undefined ? { workspace_id: workspaceId } : {}),
    }).settled;
    return c.body(null, 204);
  });

  /**
   * Real health of a pane's web-face URL, probed FROM THE SERVER.
   *
   * The browser's own probe (`fetch(mode:'no-cors')`) can only tell "something
   * accepted the connection" from "nothing did" — an opaque response has no
   * readable status. Behind `tailscale serve` that is the wrong question: the
   * public port stays open when the local backend dies and answers 502, so the
   * browser sees "alive" and the user gets a silent blank iframe. The server
   * shares a machine with the app, so it can read the status and say what is
   * actually true. See url-health.ts.
   *
   * SSRF GUARD AND ITS RESIDUAL TRUST MODEL
   * ---------------------------------------
   * This endpoint makes the server issue a GET, so it must not become a blind
   * proxy. The allowlist has TWO sources, and they are trusted differently:
   *
   *  A. DECLARED — the pane's own DB-persisted `url` / `face_url`. Someone had
   *     to WRITE these. Match must be exact: origin + path + QUERY (sameUrl).
   *     Query used to be ignored, which let a declared `…/admin` authorize
   *     `…/admin?delete=true` — a probe is a real request, so an allowlist that
   *     ignores the query allows side effects. The exact URL is probed.
   *
   *  B. DETECTED — app URLs muxpad scraped out of the pane's OUTPUT. No write
   *     is needed to get a string in there: a pane prints whatever it prints
   *     (an agent `cat`s a file, a `curl` echoes a hostile page), and the
   *     scanner captures the full path AND query (runtime/pty-scanner.ts). So
   *     these authorize by ORIGIN ONLY, and we probe `<origin>/` — never the
   *     caller's path. Liveness is a property of the SERVER, not of a path;
   *     "is anything answering on this origin, and is it a 502 from a proxy
   *     whose backend died" is exactly the question, and the root answers it.
   *     A planted `http://127.0.0.1:2019/config/apps/...` therefore buys a GET
   *     of `http://127.0.0.1:2019/` and nothing more.
   *
   * On top of both:
   *
   *  C. Link-local and cloud-metadata targets (169.254.0.0/16 — including
   *     169.254.169.254 — fe80::/10, metadata.google.internal, …) are refused
   *     unconditionally. No muxpad pane legitimately faces one.
   *  D. A PRIVATE target (RFC1918, CGNAT, .local/.internal, ULA, bare intranet
   *     names) needs a DECLARED match — detection cannot authorize it. Loopback
   *     and public origins may come from detection: those are the two shapes an
   *     app URL really takes. NOTE loopback detected URLs must keep working and
   *     so must PUBLIC ones — `toReachableUrl` rewrites every localhost app URL
   *     to `https://<tailnet-name>:port` before it reaches the cache, so a
   *     loopback-only rule silently 403'd every real install and put the web
   *     face back on the browser's blind probe, i.e. back on the exact 502 bug
   *     this endpoint exists to fix.
   *
   * What this does NOT claim: the API has no auth (tailnet-only is the access
   * boundary, config.ts), and anyone who can PATCH a pane can also CREATE a
   * shell pane that runs arbitrary commands — so against a caller who can
   * write, an SSRF guard is not a boundary and pretending otherwise would be
   * theatre. What these rules do contain is the READ-ONLY drive-by: a cross-
   * origin page in the user's browser can emit a bare GET (no preflight) but
   * cannot first perform the write that declares a target, cannot choose the
   * path for a scraped one, and cannot read the response. Hostnames are not
   * resolved, so a public name pointing at a private address is classified
   * 'public'; it still has to be declared or detected.
   */
  app.get('/:id/url-health', async (c) => {
    const id = c.req.param('id');
    const p = panes.getById(id);
    if (!p) return c.json({ error: { code: 'not_found', message: ROW_NOT_FOUND } }, 404);
    const requested = c.req.query('url') ?? p.face_url ?? p.url;
    if (!requested) {
      return c.json(
        { error: { code: 'bad_request', message: 'there is no web address here to check' } },
        400,
      );
    }
    const hostClass = classifyUrlHost(requested);
    if (hostClass === null || hostClass === 'link_local') {
      return c.json(
        { error: { code: 'forbidden', message: 'refusing to probe this address' } },
        403,
      );
    }
    // (A) declared → probe exactly what was asked for.
    let target: string | null = [p.url, p.face_url].some((k) => sameUrl(k, requested))
      ? requested
      : null;
    // (B) detected → origin match, origin-root probe. Not for private targets (D).
    if (target === null && hostClass !== 'private') {
      const origin = originOf(requested);
      if (origin && deps.cache.getAppUrls(id).some((a) => originOf(a.url) === origin)) {
        target = `${origin}/`;
      }
    }
    if (target === null) {
      return c.json(
        { error: { code: 'forbidden', message: 'that url is not one of the addresses open here' } },
        403,
      );
    }
    return c.json(await probeUrlHealth(target));
  });

  // Choose the agent harness for a pending ('muxpad agent --pick') pane. The
  // harness picker lives in the chat page; picking one lands here, which rewrites
  // the pane's startup_cmd to the chosen backend and respawns it so the real
  // runner starts. Backend is an allowlisted enum → safe in the shell string.
  app.post('/:id/agent-backend', async (c) => {
    const id = c.req.param('id');
    const p = panes.getById(id);
    if (!p) return c.json({ error: { code: 'not_found', message: ROW_NOT_FOUND } }, 404);
    // Any EMPTY agent chat can be (re)assigned a harness — see
    // conversionRefusal for the two conditions and why the zero-message one
    // is enforced server-side rather than trusted from the UI.
    const refusal = await conversionRefusal(deps.db, p, deps.agentBridge);
    if (refusal) return c.json({ error: refusal }, 409);
    const body = z
      .object({
        backend: z.enum(['claude', 'codex', 'cursor', 'antigravity']),
        // Which mode the new session runs in. Omitted = keep the pane's
        // current one (the legacy harness-picker path, where the pane was
        // created with its mode already decided). The "or open instead:
        // Claude · Codex · Cursor" affordance passes 'agent' explicitly —
        // choosing a harness BY NAME means you want that harness, not
        // muxpad's assistant wearing it.
        mode: AgentModeInputSchema.optional(),
        // Where the session starts. The launch picker offers this at the
        // moment of choosing — the one moment the user is actually thinking
        // about it — instead of deferring it to a menu they must already know
        // exists. Omitted = keep the pane's current folder.
        cwd: z.string().min(1).optional(),
        // Which model to pin. Baked into `startup_cmd`, which runs through a
        // shell, so the charset is gated exactly as the tabs route gates it:
        // ids like 'claude-opus-4-8[1m]' pass, shell metacharacters cannot.
        // Omitted = no `--model` flag = whatever the harness's own default is.
        // The leading-dash exclusion is not cosmetic: the charset alone admits
        // `--dangerously-skip-permissions`, which reaches the runner as
        // `muxpad agent --model '--dangerously-skip-permissions'` and is taken
        // as the model VALUE. Not RCE (the value is single-quoted and the
        // charset has no quote, space, $ or backtick), but a flag-shaped model
        // is never a real model, so reject the shape outright.
        model: z
          .string()
          .regex(/^[A-Za-z0-9._[\]-]{1,64}$/)
          .refine((m) => !m.startsWith('-'), 'a model id cannot start with "-"')
          .optional(),
      })
      .safeParse(await c.req.json().catch(() => ({})));
    if (!body.success)
      return c.json(
        {
          error: {
            code: 'bad_request',
            message:
              'backend must be claude|codex|cursor|antigravity (and model must be a plain model id)',
          },
        },
        400,
      );
    const backend = body.data.backend;
    // Chat mode is CLAUDE-ONLY (modeForBackend). This is the exact moment a
    // harness is chosen, so it is where the rule has to bite: picking Codex or
    // Cursor from the launch card converts the pane to Agent mode even if it
    // was created as a Chat pane (which every `--pick` pane is).
    const nextMode: AgentMode = modeForBackend(body.data.mode ?? p.mode, backend);
    // Resolve the folder BEFORE anything is killed: a bad path must 400 with
    // the pane still running, not leave it dead between a kill and a refused
    // respawn. Same rules as POST /:id/cwd — expand `~`, require absolute,
    // require an existing directory — then snap to the project root so the
    // session lands with its rules/MCP/repo, as every other agent spawn does.
    let nextCwd = p.cwd;
    if (body.data.cwd !== undefined) {
      const dir = body.data.cwd.replace(/^~(?=\/|$)/, homedir());
      if (!dir.startsWith('/'))
        return c.json(
          { error: { code: 'bad_request', message: 'cwd must be an absolute path' } },
          400,
        );
      try {
        if (!statSync(dir).isDirectory()) throw new Error('not a dir');
      } catch {
        return c.json({ error: { code: 'bad_request', message: `not a directory: ${dir}` } }, 400);
      }
      nextCwd = agentCwd(dir);
    }
    const startupCmd = agentStartupCmd({
      backend,
      mode: nextMode,
      ...(body.data.model !== undefined ? { model: body.data.model } : {}),
    });
    const workspaceId = tabs.getWorkspaceId(p.tab_id);
    // SPAWN FIRST, PERSIST AFTER. The conversion used to be written to the DB
    // before ensurePane, so a ptyd outage returned 503 with the row ALREADY
    // converted and no `pane.updated` emitted: the client stayed on the old UI,
    // the DB described something else, and retrying 409'd because the pane no
    // longer matched the gate. Now a failed spawn leaves the pane exactly as it
    // was — the sweep respawns it from its unchanged row — and the conversion
    // only becomes true once the new runtime exists.
    try {
      await deps.ptyd.killPane(id);
    } catch {
      // proceed; ensurePane surfaces the failure if ptyd is down
    }
    deps.cache.forget(id);
    try {
      await deps.ptyd.ensurePane({
        id: p.id,
        shell: p.shell ?? defaultShell,
        startup_cmd: startupCmd,
        cwd: safeCwd(nextCwd),
        env: withPaneKey(p.env, p.id),
        tab_id: p.tab_id,
        ...(workspaceId !== undefined ? { workspace_id: workspaceId } : {}),
      });
    } catch (err) {
      return c.json(
        { error: { code: 'ptyd_unavailable', message: whyNot('start the agent', err) } },
        503,
      );
    }
    deps.db.transaction(() => {
      if (nextMode !== p.mode) panes.setMode(id, nextMode);
      panes.setStartupCmd(id, startupCmd);
      panes.setFace(id, 'chat');
      if (nextCwd !== p.cwd && nextCwd) {
        panes.updateCwd(id, nextCwd);
        // A different folder is a different project: anything queued against
        // the old one must not drain into the new session. Same reasoning as
        // POST /:id/cwd, which is the other way a pane changes folder.
        clearQueue(id);
      }
    })();
    const refreshed = panes.getById(id);
    if (refreshed)
      deps.events.emit({
        type: 'pane.updated',
        tab_id: refreshed.tab_id,
        pane: decoratePane(deps.cache, refreshed, deps.db),
      });
    // Return what was ACTUALLY used, not what was asked for. `agentCwd` snaps
    // the request to the project root, so a client echoing its own input can
    // name a different folder than the session got -- the confirmation said
    // `.../muxpad/src` while the greeting said `.../muxpad`: two folders on
    // screen for one conversion. The resolved values are the only honest thing
    // to show, and the caller cannot compute them.
    return c.json({
      backend,
      mode: nextMode,
      cwd: nextCwd ?? null,
      model: body.data.model ?? null,
    });
  });

  // Convert an EMPTY agent chat into a plain terminal. Same gate as
  // agent-backend (conversionRefusal), so we never wipe a conversation or a
  // shell someone is working in. Clears startup_cmd, flips face to terminal,
  // respawns so the user lands on a normal PTY.
  app.post('/:id/as-terminal', async (c) => {
    const id = c.req.param('id');
    if (memberWithoutTerminal(principalOf(c)))
      return c.json({ error: { code: 'forbidden', message: NO_TERMINAL } }, 403);
    const p = panes.getById(id);
    if (!p) return c.json({ error: { code: 'not_found', message: ROW_NOT_FOUND } }, 404);
    const refusal = await conversionRefusal(deps.db, p, deps.agentBridge);
    if (refusal) return c.json({ error: refusal }, 409);
    const workspaceId = tabs.getWorkspaceId(p.tab_id);
    // Spawn first, persist after — see the note on /agent-backend. A 503 here
    // must leave the pane an agent chat, not a half-converted row the client
    // can't recover from without a reload.
    try {
      await deps.ptyd.killPane(id);
    } catch {
      // proceed; ensurePane surfaces the failure if ptyd is down
    }
    deps.cache.forget(id);
    try {
      await deps.ptyd.ensurePane({
        id: p.id,
        shell: p.shell ?? defaultShell,
        startup_cmd: null,
        cwd: safeCwd(p.cwd),
        env: withPaneKey(p.env, p.id),
        tab_id: p.tab_id,
        ...(workspaceId !== undefined ? { workspace_id: workspaceId } : {}),
      });
    } catch (err) {
      return c.json(
        { error: { code: 'ptyd_unavailable', message: whyNot('start the terminal', err) } },
        503,
      );
    }
    deps.db.transaction(() => {
      panes.setStartupCmd(id, null);
      panes.setFace(id, 'terminal');
    })();
    const refreshed = panes.getById(id);
    if (refreshed)
      deps.events.emit({
        type: 'pane.updated',
        tab_id: refreshed.tab_id,
        pane: decoratePane(deps.cache, refreshed, deps.db),
      });
    return c.body(null, 204);
  });

  // Convert an EMPTY agent chat into a blank URL pane. UrlPaneTitle
  // auto-focuses an empty URL field when url is null. Same gate as
  // as-terminal / agent-backend (conversionRefusal).
  app.post('/:id/as-web', async (c) => {
    const id = c.req.param('id');
    const p = panes.getById(id);
    if (!p) return c.json({ error: { code: 'not_found', message: ROW_NOT_FOUND } }, 404);
    const refusal = await conversionRefusal(deps.db, p, deps.agentBridge);
    if (refusal) return c.json({ error: refusal }, 409);
    try {
      await deps.ptyd.closePtyClients(id);
    } catch {
      // ptyd disconnected; proceed with the kind flip in the DB.
    }
    try {
      await deps.ptyd.killPane(id);
    } catch {
      queuePaneKill(deps.db, id);
    }
    deps.cache.forget(id);
    panes.updateKind(id, { kind: 'url', url: null, startup_cmd: null });
    const refreshed = panes.getById(id);
    if (refreshed)
      deps.events.emit({
        type: 'pane.updated',
        tab_id: refreshed.tab_id,
        pane: decoratePane(deps.cache, refreshed, deps.db),
      });
    return c.body(null, 204);
  });

  // Change a pane's working directory and respawn it there (the folder switcher
  // in the chat header). For an agent pane we snap to the git root so it lands
  // with project context. Restarts the process — the caller expects that.
  app.post('/:id/cwd', async (c) => {
    const id = c.req.param('id');
    const p = panes.getById(id);
    if (!p) return c.json({ error: { code: 'not_found', message: ROW_NOT_FOUND } }, 404);
    if (p.kind !== 'shell')
      return c.json(
        { error: { code: 'bad_request', message: 'only a terminal has a folder to switch' } },
        400,
      );
    const body = z
      .object({ cwd: z.string().min(1) })
      .safeParse(await c.req.json().catch(() => ({})));
    if (!body.success)
      return c.json({ error: { code: 'bad_request', message: 'cwd required' } }, 400);
    let dir = body.data.cwd.replace(/^~(?=\/|$)/, homedir()); // expand a leading ~
    // Require an ABSOLUTE path: a relative one would resolve against the server
    // process cwd here but ptyd's cwd at spawn — different dirs.
    if (!dir.startsWith('/'))
      return c.json(
        { error: { code: 'bad_request', message: 'cwd must be an absolute path' } },
        400,
      );
    try {
      if (!statSync(dir).isDirectory()) throw new Error('not a dir');
    } catch {
      return c.json({ error: { code: 'bad_request', message: `not a directory: ${dir}` } }, 400);
    }
    const isAgent = p.face === 'chat' || (p.startup_cmd?.startsWith('muxpad agent') ?? false);
    let startupCmd = p.startup_cmd;
    if (isAgent) {
      dir = agentCwd(dir);
      // Start a FRESH session in the new folder: resuming the old session in a
      // different cwd fails for Claude (its transcript is cwd-keyed) and is
      // semantically wrong — a new folder is a new project. Drop --resume/--pick,
      // keep the chosen --backend; the runner re-hellos a new sid and self-heals.
      const backendMatch = p.startup_cmd?.match(/--backend (claude|codex|cursor|antigravity)/);
      // The pane's MODE survives the folder switch — it's a property of how
      // you want this pane to behave, not of the session being restarted.
      startupCmd =
        applyModeToStartupCmd(
          `muxpad agent${backendMatch ? ` --backend ${backendMatch[1]}` : ''}`,
          p.mode,
        ) ?? `muxpad agent${backendMatch ? ` --backend ${backendMatch[1]}` : ''}`;
      panes.setStartupCmd(id, startupCmd);
      // Switching folders starts a fresh session in a NEW project context —
      // messages queued against the old folder must not drain into it. Drop
      // them; the respawn's re-hello re-broadcasts the (now empty) queue to
      // open chat views via the refreshed session frame.
      clearQueue(id);
    }
    panes.updateCwd(id, dir);
    const workspaceId = tabs.getWorkspaceId(p.tab_id);
    try {
      await deps.ptyd.killPane(id);
    } catch {
      // proceed; ensurePane surfaces the failure
    }
    deps.cache.forget(id);
    try {
      await deps.ptyd.ensurePane({
        id: p.id,
        shell: p.shell ?? defaultShell,
        startup_cmd: startupCmd,
        cwd: dir,
        env: withPaneKey(p.env, p.id),
        tab_id: p.tab_id,
        ...(workspaceId !== undefined ? { workspace_id: workspaceId } : {}),
      });
    } catch (err) {
      return c.json(
        { error: { code: 'ptyd_unavailable', message: whyNot('switch folder', err) } },
        503,
      );
    }
    const refreshed = panes.getById(id);
    if (refreshed)
      deps.events.emit({
        type: 'pane.updated',
        tab_id: refreshed.tab_id,
        pane: decoratePane(deps.cache, refreshed, deps.db),
      });
    return c.body(null, 204);
  });

  // Mark a single pane as "seen". Counterpart to /tabs/:id/seen but
  // surgical — mobile uses it on tab mount / pane switch to clear
  // attention for just the pane the user is actually looking at, so
  // other panes in the same tab can keep flagging in the pane dropdown.
  // Desktop continues to use the bulk tab-seen since the mosaic shows
  // every pane simultaneously and "seen" applies to all of them.
  app.post('/:id/seen', async (c) => {
    const id = c.req.param('id');
    const pane = panes.getById(id);
    if (!pane) return c.json({ error: { code: 'not_found', message: ROW_NOT_FOUND } }, 404);
    // ─── READING A CHAT IS ACTIVITY, ON THE PHONE TOO ───────────────────────
    // The tab route stamps `last_activity_at` here for the same reason, and
    // stamping it THERE ONLY is a bug with a surface attached: desktop clears
    // read-state with `markTabSeen` and mobile with `markPaneSeen`, so the fix
    // for "when I touch a chat it doesn't go to the top" worked on the machine
    // and did nothing on the phone — which is where the sidebar's order was
    // reported wrong in the first place. Two routes mean the same thing to the
    // user ("I am looking at this"), so both have to say it.
    //
    // Keyed to the pane's TAB, because the sidebar sorts tabs; forced, for the
    // same bounded-fan-out reason given on the tab route (`canReorder`
    // suppresses the emit for a row that is already the most recent).
    deps.tabActivity?.touchTab(pane.tab_id, { force: true });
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
    // Viewing clears both read-state flags: the "done, unreviewed" bold
    // (persisted) and the BEL red dot (ptyd runtime). Emit pane.updated so the
    // bold drops immediately instead of waiting for the next nav poll.
    if (pane.unread) {
      panes.setUnread(id, false);
      const refreshed = panes.getById(id);
      if (refreshed)
        deps.events.emit({
          type: 'pane.updated',
          tab_id: refreshed.tab_id,
          pane: decoratePane(deps.cache, refreshed, deps.db),
        });
    }
    // D12: `unread` was UNCLEARABLE FROM MOBILE. Mobile takes this surgical
    // per-pane route (so other panes can keep flagging in the pane list), and
    // it never touched the TAB's own manual unread mark — so a "Mark as unread"
    // from the sheet's ⋯ menu persisted until you next opened the tab on a
    // desktop. Clear it once nothing in the tab is unread any more, which is
    // exactly the moment the tab-level bold stops meaning anything.
    if (tabs.isUnread(pane.tab_id)) {
      const stillUnread = panes.listByTab(pane.tab_id).some((p) => p.unread);
      if (!stillUnread) {
        tabs.setUnread(pane.tab_id, false);
        // …and SAY so. When the pane itself was already read the block above
        // didn't run, so this route cleared the tab's bold while emitting
        // nothing whatsoever: reading a tab on the phone left it bold on the
        // desktop until that device's next 5s poll — which is stopped while the
        // document is hidden or the workspace is collapsed, i.e. exactly when a
        // second device is sitting there wrong.
        const freshTab = tabs.getById(pane.tab_id);
        if (freshTab)
          deps.events.emit({
            type: 'tab.updated',
            tab: decorateTab(deps.cache, deps.db, freshTab),
          });
      }
    }
    try {
      await deps.ptyd.markSeen(id);
    } catch {
      // best-effort — same swallow as the tab-level seen
    }
    return c.body(null, 204);
  });

  // Move a pane to a different tab. Either to an existing tab (`to_tab_id`,
  // any workspace) or a freshly-created one (`new_tab: true`, in the source's
  // workspace unless `to_workspace_id` names another — that's the sidebar's
  // "drag a pane onto a workspace header" gesture).
  //
  // The pane's runtime/PTY is keyed by pane id and survives untouched — only
  // SQLite (the pane's tab_id) and the two tabs' layout trees change. The
  // running shell's baked-in MUXPAD_TAB_ID env goes stale until the next
  // respawn, which only matters for new in-pane CLI invocations; we
  // deliberately don't push a live env update for v1.
  //
  // If the source tab is left with no panes, it's deleted (mirrors the
  // client-side "last pane closed → close tab" cascade). `from_tab_removed`
  // in the response tells the client whether an "undo" is still possible.
  app.post('/:id/move', async (c) => {
    const id = c.req.param('id');
    const pane = panes.getById(id);
    if (!pane) return c.json({ error: { code: 'not_found', message: ROW_NOT_FOUND } }, 404);
    const body = z
      .object({
        to_tab_id: z.string().optional(),
        new_tab: z.boolean().optional(),
        /** Only meaningful with `new_tab`: which workspace the new tab lands in. */
        to_workspace_id: z.string().optional(),
      })
      .parse(await c.req.json().catch(() => ({})));

    const sourceTab = tabs.getById(pane.tab_id);
    if (!sourceTab)
      return c.json({ error: { code: 'not_found', message: 'source tab not found' } }, 404);
    const workspaceId = tabs.getWorkspaceId(pane.tab_id);
    if (!workspaceId)
      return c.json({ error: { code: 'not_found', message: 'source workspace not found' } }, 404);
    // Where a `new_tab` lands. Defaults to the source's workspace (the old
    // behaviour); an explicit id must exist and be a real, listed workspace,
    // or the tab would be created somewhere nothing shows it. Only consulted
    // on the new_tab path — a `to_tab_id` move already names its destination,
    // and rejecting it over a stale companion field would refuse a legal move.
    let destWorkspaceId = workspaceId;
    if (body.new_tab && body.to_workspace_id && body.to_workspace_id !== workspaceId) {
      const destWs = workspaces.getById(body.to_workspace_id);
      // Hidden workspaces are plumbing (a system container) — no user surface
      // lists them, so a tab parked there would simply disappear.
      if (!destWs || destWs.hidden)
        return c.json(
          { error: { code: 'not_found', message: 'destination workspace not found' } },
          404,
        );
      destWorkspaceId = destWs.id;
    }

    const decorate = (paneId: string) => {
      const p = panes.getById(paneId);
      return p ? decoratePane(deps.cache, p, deps.db) : null;
    };

    // Extracting the SOLE pane of a tab into a new tab is pure churn — it
    // would create a fresh tab and delete the old one, throwing away the
    // source tab's name/icon/slug for an identical single-pane result. Treat
    // it as a no-op so neither the UI nor a CLI caller can trash a tab's
    // identity by "extracting" its only pane. (Moving a sole pane to an
    // EXISTING tab is still allowed — that's the normal "last pane left, tab
    // closes" cascade, not identity churn.)
    //
    // Landing in ANOTHER workspace is not churn, though: that's a genuine
    // relocation with a visible result, so a sole pane may still make the
    // trip.
    if (
      body.new_tab &&
      destWorkspaceId === workspaceId &&
      panes.listByTab(pane.tab_id).length <= 1
    ) {
      return c.json({
        pane: decorate(id),
        from_tab_id: sourceTab.id,
        to_tab: sourceTab,
        from_tab_removed: false,
      });
    }

    // Resolve the destination tab. On the `new_tab` path we only PREPARE the
    // seed here; the row itself is created inside the transaction below, so a
    // failure part-way through the move can't leave an orphan tab behind.
    let destTab: typeof sourceTab | null = null;
    let newTabSeed: { name: string; icon?: string } | null = null;
    const createdNewTab = body.new_tab === true;
    if (body.new_tab) {
      // Seed the new tab from the pane's live title / foreground command, so
      // an extracted pane lands in a tab that reads like its contents instead
      // of a random codename. Sanitize it: strip stray control chars, and
      // split any LEADING emoji into the tab's dedicated icon slot. Left in
      // the name, that emoji renders as a tofu box — the label font has no
      // emoji fallback (the icon column does) — and the icon slot is exactly
      // where a tab's glyph belongs (see splitLeadingEmoji / tab-icons).
      const rawTitle = (deps.cache.getTitle(id) || deps.cache.getFg(id) || '')
        // Strip control chars (\p{Cc}) AND private-use glyphs (\p{Co}) — the
        // latter are Nerd Font / Powerline icons that shells stuff into the
        // terminal title (Starship, p10k, …); they're font-private, render as
        // tofu boxes in the chrome's label font, and are never meaningful text.
        .replace(/[\p{Cc}\p{Co}]/gu, '')
        .trim();
      const { icon: leadingIcon, rest } = splitLeadingEmoji(rawTitle);
      newTabSeed = {
        name: rest.trim() || randomWorkspaceName(),
        ...(leadingIcon ? { icon: leadingIcon } : {}),
      };
    } else {
      if (!body.to_tab_id)
        return c.json(
          { error: { code: 'bad_request', message: 'to_tab_id or new_tab required' } },
          400,
        );
      const t = tabs.getById(body.to_tab_id);
      if (!t)
        return c.json({ error: { code: 'not_found', message: 'destination tab not found' } }, 404);
      // Cross-workspace moves are allowed — a pane's home is pure metadata
      // (ptys and agent runners key by pane id, so nothing running notices),
      // and the sidebar drop targets naturally span workspaces.
      destTab = t;
    }

    // No-op move (same tab). For new_tab this can't happen; for an explicit
    // to_tab_id it can, so short-circuit before mutating anything.
    if (destTab && destTab.id === sourceTab.id) {
      return c.json({
        pane: decorate(id),
        from_tab_id: sourceTab.id,
        to_tab: destTab,
        from_tab_removed: false,
      });
    }

    // Moving INTO a tab that already holds its thing is the split by another
    // name — the destination would show two. A new tab, or an empty one, is
    // still a fine place to go.
    if (
      destTab &&
      tabIsOccupied(
        destTab.layout,
        panes.listByTab(destTab.id).map((p) => p.id),
      )
    )
      return c.json({ error: { code: 'conflict', message: ONE_THING_PER_TAB } }, 409);

    // ── ONE TRANSACTION FOR THE WHOLE MOVE ──────────────────────────────────
    // Reparenting the pane, repairing the destination layout and repairing (or
    // deleting) the source tab are three statements describing one change. Run
    // loose, a crash or a write failure between them leaves the source layout
    // pointing at a pane it no longer owns while the destination doesn't
    // mention it — a pane visible in no layout at all. The adjacent tab-merge
    // path already got this right; this now matches it.
    const sourceLayout = removeLeafFromLayout(sourceTab.layout, id);
    const sourceEmpty = sourceLayout === '' || sourceLayout == null;
    const seed = newTabSeed;
    const resolvedDest = destTab;
    // Exactly one of the two is set by construction above (new_tab ⇒ seed,
    // to_tab_id ⇒ resolvedDest); assert it rather than cast it away, so a
    // future edit to the resolution block fails loudly instead of creating a
    // nameless tab inside a transaction.
    if (!resolvedDest && !seed)
      return c.json({ error: { code: 'bad_request', message: 'no destination' } }, 400);
    const committed = deps.db.transaction(() => {
      const dest =
        resolvedDest ??
        tabs.create({
          ...(seed as { name: string; icon?: string }),
          layout: id,
          workspace_id: destWorkspaceId,
        });
      if (!resolvedDest) {
        // team-muxpad (review R1, V6): the chat moves with its owner and its
        // privacy — a fresh tab must not reset either to the mover's defaults.
        deps.db
          .prepare(
            `UPDATE tabs SET owner_id = (SELECT owner_id FROM tabs WHERE id = @src),
               visibility = CASE WHEN EXISTS (
                 SELECT 1 FROM tabs t LEFT JOIN workspaces w ON w.id = t.workspace_id
                  WHERE t.id = @src AND (t.visibility = 'private' OR w.visibility = 'private'))
               THEN 'private' ELSE visibility END
             WHERE id = @dest`,
          )
          .run({ src: sourceTab.id, dest: dest.id });
      }
      panes.setTab(id, dest.id);
      const finalDest = createdNewTab
        ? (tabs.getById(dest.id) ?? dest)
        : tabs.update(dest.id, { layout: appendLeafToLayout(dest.layout, id) });
      let updatedSource: typeof sourceTab | null = null;
      if (sourceEmpty) {
        // The pane already moved out (its tab_id points at dest), so the
        // ON DELETE CASCADE won't touch it — only the now-empty source row goes.
        tabs.delete(sourceTab.id);
      } else {
        updatedSource = tabs.update(sourceTab.id, { layout: sourceLayout });
      }
      return { dest, finalDest, updatedSource };
    })();
    destTab = committed.dest;
    const finalDest = committed.finalDest;
    // Drop the activity pre-filter memo: the pane now belongs to a different
    // tab, and the next tick should bump the NEW one immediately rather than
    // sit out the remainder of the old tab's throttle window.
    deps.tabActivity?.forgetPane(id);

    // Emit destination events first so a client already viewing the dest tab
    // has the pane in its list before the layout referencing it lands.
    const decorated = decorate(id);
    if (createdNewTab) {
      // tab.added carries the full tab (layout already = the moved pane), so
      // the dest is fully described in one event; no separate pane.added.
      // The workspace id is the DESTINATION's — a client listening on another
      // workspace must not be told a tab appeared in its own.
      deps.events.emit({
        type: 'tab.added',
        workspace_id: destWorkspaceId,
        tab: decorateTab(deps.cache, deps.db, finalDest),
      });
    } else {
      if (decorated) deps.events.emit({ type: 'pane.added', tab_id: destTab.id, pane: decorated });
      deps.events.emit({ type: 'tab.updated', tab: decorateTab(deps.cache, deps.db, finalDest) });
    }

    // Then the source side.
    deps.events.emit({ type: 'pane.removed', tab_id: sourceTab.id, pane_id: id });
    if (sourceEmpty) {
      deps.tabActivity?.forget(sourceTab.id); // emptied source tab is gone
      deps.events.emit({ type: 'tab.removed', workspace_id: workspaceId, tab_id: sourceTab.id });
    } else if (committed.updatedSource) {
      deps.events.emit({
        type: 'tab.updated',
        tab: decorateTab(deps.cache, deps.db, committed.updatedSource),
      });
    }

    return c.json({
      pane: decorated,
      from_tab_id: sourceTab.id,
      // Movers need the SOURCE workspace to refresh its tab cache — with
      // cross-workspace moves the caller only knows the destination's.
      from_workspace_id: workspaceId,
      to_tab: finalDest,
      from_tab_removed: sourceEmpty,
    });
  });

  return app;
}
