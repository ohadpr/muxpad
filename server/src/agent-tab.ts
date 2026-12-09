// Creating and destroying a bootstrapped tab, as ONE function each.
//
// Both operations were previously inlined in routes/tabs.ts. The cron
// scheduler's new-tab mode needs exactly the same thing (rows + layout +
// events + eager ptyd spawn; then the reverse), and a second hand-written copy
// of "how you make an agent tab" is how the two would drift on the next change
// to the startup-command shape. The route now calls these; nothing about its
// behaviour changed.
import {
  type AgentMode,
  type LayoutNode,
  type PaneSpec,
  type Tab,
  modeForBackend,
} from '@muxpad/shared';
import type Database from 'better-sqlite3';
import type { EventBus } from './events.js';
import type { PaneOps } from './node-link/PaneRouter.js';
import { clearProvisionError, provisionPane } from './pane-provision.js';
import { queuePaneKill } from './pane-reaper.js';
import { agentCwd } from './project-root.js';
import { type PtydCache, decoratePane, decorateTab } from './ptyd-cache.js';
import type { PtydClient } from './ptyd-client/PtydClient.js';
import { safeCwd } from './safe-cwd.js';
import { LOCAL_NODE_ID, NodeStore } from './store/NodeStore.js';
import { PaneStore } from './store/PaneStore.js';
import { TabStore } from './store/TabStore.js';
import type { TabActivity } from './tab-activity.js';

export interface BootstrapTabDeps {
  db: Database.Database;
  ptyd: PaneOps;
  cache: PtydCache;
  events: EventBus;
}

export interface BootstrapTabInput {
  workspace_id: string;
  /** Tab name. Omit for the bootstrap defaults (BOOTSTRAP_TAB_NAME / a random name). */
  name?: string | undefined;
  layout?: LayoutNode | undefined;
  bootstrap?: 'shell' | 'agent' | undefined;
  cwd?: string | undefined;
  /** Validated upstream against /^[A-Za-z0-9._[\]-]{1,64}$/ — it is baked into
   *  a shell command. */
  model?: string | undefined;
  backend?: 'claude' | 'codex' | 'codex-app' | 'cursor' | 'antigravity' | 'pick' | undefined;
  mode?: AgentMode | undefined;
  icon?: string | undefined;
  /** The chat this one is being spawned FROM. Shares that chat's decay clock
   *  and nests under it in the sidebar. Resolved (and dropped if the parent is
   *  gone) by the caller — see routes/tabs.ts. */
  spawned_by?: string | undefined;
  /**
   * WHICH MACHINE THE BOOTSTRAPPED PANE RUNS ON. Omitted = work it out:
   * inherit the parent chat's machine, else the workspace's default, else
   * this one. See {@link nodeForBootstrap}.
   *
   * Only a caller that KNOWS better should pass it — the host API does, for a
   * sub-chat that must land on the machine that asked.
   */
  node_id?: string | undefined;
  /**
   * A session to CONTINUE rather than start fresh: the pane boots straight into
   * `muxpad agent … --resume <sid>`. Used by chat fork (routes/session-fork.ts),
   * where the transcript copy already exists on disk before the runner spawns,
   * so there is no window in which a respawn would resume the source session.
   * Caller has already validated the sid's charset and created the file.
   */
  resume?: string | undefined;
  /**
   * Use `cwd` exactly — no snap up to the git root. A resumed Claude session
   * must run in the directory its transcript was recorded in (Claude keys
   * project dirs by cwd), so a forked session from a subdirectory would
   * otherwise boot one level up and fail to find its history.
   */
  exactCwd?: boolean | undefined;
}

/**
 * Which machine a bootstrapped pane belongs to.
 *
 * ── INHERITANCE BEATS THE WORKSPACE DEFAULT ──────────────────────────────
 * A sub-chat spawned from a chat on the Trayo VM runs on the VM, even if its
 * workspace defaults to this machine. That is the host-scoping rule — a chat's
 * workers live where the chat does — and it is also the only safe answer for
 * the host API: a machine asking for a worker must not be able to get one on
 * the mac by picking a workspace.
 *
 * ── AND THE DEFAULT MUST BE CONSULTED AT ALL ─────────────────────────────
 * It was not. `bootstrapTab` created its pane with no `node_id`, which the
 * column defaults to `local` — so the default-host picker worked for
 * `POST /api/tabs/:id/panes` and did nothing whatsoever for the web app's
 * "new chat", which comes through here. The picker's whole promise is that
 * Trayo work opens on the VM without being asked, and this is the door it
 * actually opens through.
 */
export function nodeForBootstrap(
  db: Database.Database,
  input: { workspace_id: string; spawned_by?: string | undefined; node_id?: string | undefined },
): string {
  if (input.node_id) return input.node_id;
  const nodes = new NodeStore(db);
  if (input.spawned_by) {
    const parentPane = db
      .prepare(
        'SELECT node_id AS n FROM panes WHERE tab_id = ? ORDER BY created_at ASC, id ASC LIMIT 1',
      )
      .get(input.spawned_by) as { n: string | null } | undefined;
    if (parentPane?.n) return parentPane.n;
  }
  return nodes.defaultNodeFor(input.workspace_id);
}

/**
 * The startup command for an agent pane. ONE builder, because the exact flag
 * ORDER is load-bearing: ws.ts's self-heal rewrite composes the same shape and
 * compares it to the stored command to tell a reconnect from a new runner, so
 * a different order re-flips the pane's face on every hello.
 */
export function agentStartupCmd(opts: {
  backend?: 'claude' | 'codex' | 'codex-app' | 'cursor' | 'antigravity' | 'pick' | undefined;
  mode?: AgentMode | undefined;
  model?: string | undefined;
  /** Same `--resume <sid>` tail ws.ts's self-heal writes after hello. */
  resume?: string | undefined;
}): string {
  // A PENDING pane keeps the exact literal `muxpad agent --pick`: several call
  // sites (the harness-choice routes' 409 gate, the dead-runner sweep's skip)
  // compare against it verbatim.
  if (opts.backend === 'pick') return 'muxpad agent --pick';
  const backendPart = opts.backend && opts.backend !== 'claude' ? ` --backend ${opts.backend}` : '';
  // Agent mode is the ABSENCE of the flag (agent-modes.ts), which is what
  // keeps every pre-rename bare `muxpad agent` command meaning exactly what it
  // always meant.
  const modePart = opts.mode === 'chat' ? ' --mode chat' : '';
  // Single-quoted model so zsh's nomatch can't glob-error on ids with brackets
  // ('claude-opus-4-8[1m]'); the charset gate upstream makes the quoting safe.
  const modelPart = opts.model ? ` --model '${opts.model}'` : '';
  const resumePart = opts.resume ? ` --resume ${opts.resume}` : '';
  return `muxpad agent${backendPart}${modePart}${modelPart}${resumePart}`;
}

/**
 * How long a create request will wait for ptyd to acknowledge the eager spawn
 * before answering anyway.
 *
 * WHY THERE IS A CAP AT ALL. ptyd's `ensurePane` RPC is nominally
 * fire-and-forget — its handler calls `getOrCreate` and replies immediately —
 * but `getOrCreate` ends in a SYNCHRONOUS `PaneRuntime.start()`, and the reply
 * is written after it returns. So the acknowledgement is gated on a real pty
 * fork on ptyd's single event loop, behind whatever else that loop is already
 * doing for every other live pane. Measured on this machine, `POST /api/tabs`
 * with an agent bootstrap: 0.03s idle, and 19.5s and 38.6s while ptyd was busy
 * spawning. The same request with no bootstrap — rows only, no ptyd call — is
 * 4–90ms throughout, which is where the seconds were.
 *
 * That wait bought the caller nothing. The result is discarded, the failure
 * path is a swallowed catch, and the runtime is recoverable either way (a
 * client attach re-ensures; ChatNoRunner offers "Start agent"). It was pure
 * latency, and it was latency the WEB SIDEBAR sat in: the create button could
 * not navigate until this resolved.
 *
 * WHY NOT ZERO. The common case is genuinely fast, and answering after it
 * leaves the old guarantee intact — the pty exists by the time the client
 * lands — which is what keeps ChatPane's 8s no-session grace measured against
 * a live pty rather than against a queue. 250ms covers the idle case several
 * times over and truncates the pathological one; it is a ceiling, not a delay,
 * so an idle ptyd still returns in its own 30ms.
 *
 * NOT FIXABLE FROM HERE. The blocking spawn is ptyd's, and ptyd only picks up
 * changes on a restart that kills every pane on the machine. This caps our
 * exposure to it; it does not make ptyd faster.
 */
const EAGER_SPAWN_WAIT_MS = 250;

/**
 * Eager spawns that have been ASKED FOR but not yet acknowledged, by pane id.
 *
 * The cap above means `bootstrapTab` can answer before the pty exists, which
 * opens a race the blocking await used to close by accident: **a pane can be
 * deleted before its own spawn has landed.** `killPane` on a pane ptyd has not
 * created yet is a successful no-op, so the delete completes, the queued spawn
 * then arrives, and ptyd is left holding a pty whose DB row is gone — invisible
 * to every UI and unreachable by anything except the straggler reconcile, which
 * only runs on a ptyd reconnect (i.e. a restart that kills every pane).
 *
 * The kill queue cannot cover this either: the sweeper dequeues as soon as
 * `killPane` *succeeds*, and against a not-yet-spawned pane it succeeds
 * immediately, doing nothing.
 *
 * This was observed, not theorised — a batch of agent tabs deleted while ptyd
 * was saturated left eight orphaned runners alive with no rows behind them.
 * So a delete BOOKS A SECOND KILL against any pane whose spawn is still in
 * flight, to run the moment that spawn lands.
 *
 * A chaser rather than an await, and the distinction is the whole design: the
 * delete must not inherit the unbounded wait this file exists to remove, and a
 * ptyd that never answers would hang the cascade instead of merely leaking a
 * pty — strictly worse than the bug. The delete therefore stays exactly as
 * fast as it was, and the chaser cleans up behind it.
 */
const inFlightSpawns = new Map<string, Promise<void>>();

/**
 * Create a tab (optionally with its bootstrapped pane), emit the events, and
 * eagerly spawn the pty. Rows commit in one transaction so a mid-request
 * failure can't leave a half-bootstrapped ghost tab.
 *
 * Resolves once the rows are committed and the events are out — NOT
 * necessarily once the pty is up. See EAGER_SPAWN_WAIT_MS.
 */
export async function bootstrapTab(
  deps: BootstrapTabDeps,
  input: BootstrapTabInput,
): Promise<{ tab: Tab; pane: PaneSpec | null }> {
  const tabs = new TabStore(deps.db);
  const panes = new PaneStore(deps.db);
  const agent = input.bootstrap === 'agent';
  // An agent bootstrap that doesn't name a mode gets the DEFAULT — Chat.
  // This is the one place the flipped default actually lands: the CLI
  // (`muxpad agent new`), the API, the cron scheduler's new-tab fire and the
  // web app all bootstrap through here, so "a new agent tab is a Chat" holds
  // no matter which door it came in. A non-agent bootstrap stays on the
  // baseline (PaneStore.create) — there is no agent in it to contract with.
  //
  // …except that Chat mode is CLAUDE-ONLY (modeForBackend): a codex/cursor
  // bootstrap lands in Agent mode whatever the caller asked for, because
  // neither harness can host the `reply` tool Chat mode is built on.
  const mode: AgentMode | undefined = agent ? modeForBackend(input.mode, input.backend) : undefined;
  const nodeId = nodeForBootstrap(deps.db, input);
  const remote = nodeId !== LOCAL_NODE_ID;
  const nodes = new NodeStore(deps.db);
  const created = deps.db.transaction(() => {
    let tab = tabs.create({
      name: input.name as string,
      layout: input.layout ?? '',
      workspace_id: input.workspace_id,
      ...(input.icon ? { icon: input.icon } : {}),
      ...(input.spawned_by ? { spawned_by: input.spawned_by } : {}),
    });
    if (!input.bootstrap) return { tab, pane: null as PaneSpec | null };
    const pane = panes.create({
      tab_id: tab.id,
      // The shell belongs to the machine the pane is on: there is no
      // `/bin/zsh` on a stock Linux host, and a pty spawned with one dies
      // instantly with nothing to show but "the pty exited immediately after
      // starting".
      shell: (remote ? nodes.shellFor(nodeId) : null) ?? process.env.SHELL ?? '/bin/zsh',
      // Agent panes snap up to the git root so they start with project
      // context — LOCALLY. `safeCwd`/`agentCwd` both stat THIS filesystem, so
      // for another machine they answer about the wrong disk and fall back to
      // this one's home; the path is recorded as asked and resolved there.
      cwd: remote
        ? (input.cwd ?? null)
        : agent && !input.exactCwd
          ? agentCwd(safeCwd(input.cwd))
          : safeCwd(input.cwd),
      node_id: nodeId,
      startup_cmd: agent
        ? agentStartupCmd({
            backend: input.backend,
            mode,
            model: input.model,
            resume: input.resume,
          })
        : null,
      // Agent tabs land directly on the chat face; the (hidden) terminal face
      // spawns the pty underneath, which runs the startup command.
      face: agent ? 'chat' : 'terminal',
      ...(mode ? { mode } : {}),
    });
    tab = tabs.update(tab.id, { layout: pane.id }) ?? tab;
    return { tab, pane };
  })();
  deps.events.emit({
    type: 'tab.added',
    workspace_id: input.workspace_id,
    tab: decorateTab(deps.cache, deps.db, created.tab),
  });
  if (created.pane) {
    // Through decoratePane like every other pane payload — a raw row's absent
    // status/agents fields blank the new pane's status rail until the next poll.
    deps.events.emit({
      type: 'pane.added',
      tab_id: created.tab.id,
      pane: decoratePane(deps.cache, created.pane, deps.db),
    });
    // ─── PROVISIONING IS PART OF CREATING ──────────────────────────────────
    // An agent tab created from a phone (or by the cron tick, with no browser
    // anywhere) starts its runner immediately — and for a CHAT-face pane that
    // is the only thing that ever will. Its client attaches to /ws/chat, never
    // to the pty, so there is no lazy-spawn fallback behind this the way there
    // is for a terminal.
    //
    // This used to be one `ensurePane` inside a bare `.catch(() => {})` whose
    // comment claimed the runtime would "spawn lazily when a client attaches".
    // For this pane it would not, and the result was the user's top complaint:
    // a new chat with correct rows, a correct startup_cmd, and no process,
    // showing the neutral "This chat has no agent yet" — a sentence about a
    // steady state, printed over a silent failure two seconds old.
    //
    // provisionPane RETRIES (the real failures — `ptyd disconnected` mid-blip,
    // `posix_spawnp failed` on a full process table — are transient) and
    // records the reason if it never lands, which is what the chat then shows
    // instead of the neutral screen. See server/src/pane-provision.ts.
    //
    // STARTED eagerly, WAITED FOR only briefly — see EAGER_SPAWN_WAIT_MS. We
    // race the FIRST attempt against the cap; the ladder runs long past the
    // response, which is what keeps `POST /api/tabs` as fast as 22688ec made it.
    const provisioning = provisionPane(deps, {
      id: created.pane.id,
      shell: created.pane.shell ?? process.env.SHELL ?? '/bin/zsh',
      startup_cmd: created.pane.startup_cmd,
      cwd: safeCwd(created.pane.cwd),
      env: created.pane.env,
      tab_id: created.tab.id,
      workspace_id: input.workspace_id,
    });
    // Published for deleteTabCascade — see inFlightSpawns. The WHOLE ladder, not
    // the first attempt: the chaser has to fire after the last thing that could
    // hand ptyd a pty, or a delete that beats attempt 3 leaks exactly the runner
    // inFlightSpawns exists to catch. Cleared on settle, so a pane that is never
    // deleted leaves nothing behind.
    const paneId = created.pane.id;
    const spawning = provisioning.settled;
    inFlightSpawns.set(paneId, spawning);
    void spawning.finally(() => {
      // Only if we are still the spawn of record: a respawn/recreate for the
      // same id must not have its entry dropped by an older settle.
      if (inFlightSpawns.get(paneId) === spawning) inFlightSpawns.delete(paneId);
    });
    let cap: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      provisioning.first,
      new Promise<void>((resolve) => {
        cap = setTimeout(resolve, EAGER_SPAWN_WAIT_MS);
      }),
    ]);
    clearTimeout(cap);
  }
  return created;
}

/**
 * Delete a tab, its panes' ptys, and their rows; emit a `pane.removed` per
 * pane and then `tab.removed`. ptyd
 * holds runtime state, SQLite is the source of truth — if ptyd is unreachable
 * the DB cascade must still proceed, so a kill lost in transit is queued for
 * the reaper rather than abandoning the delete (which would leave a pty
 * running forever with no row and no UI that could reach it).
 */
export async function deleteTabCascade(
  deps: BootstrapTabDeps & { tabActivity?: TabActivity | undefined },
  tabId: string,
): Promise<boolean> {
  const tabs = new TabStore(deps.db);
  const panes = new PaneStore(deps.db);
  const doomedTab = tabs.getById(tabId);
  if (!doomedTab) return false;
  const parentId = doomedTab.spawned_by ?? null;
  const workspaceId = tabs.getWorkspaceId(tabId);
  const doomed = panes.listByTab(tabId);
  for (const p of doomed) {
    // A pane whose own eager spawn has not landed yet gets a SECOND kill,
    // booked for the moment it does — see inFlightSpawns. Deliberately not an
    // `await`: the delete must not inherit the unbounded wait this file exists
    // to remove, and awaiting a ptyd that never answers would hang the cascade
    // outright (it hung a test teardown when written that way). So the kill
    // below still runs now, at its normal speed, and this only adds a chaser
    // for the one case where "now" was too early to catch anything.
    const spawning = inFlightSpawns.get(p.id);
    if (spawning) {
      void spawning.then(() => deps.ptyd.killPane(p.id).catch(() => queuePaneKill(deps.db, p.id)));
    }
    try {
      await deps.ptyd.killPane(p.id);
    } catch {
      queuePaneKill(deps.db, p.id);
    }
  }
  // Rows FIRST (the cascade), caches second: `cache.forget` fires
  // 'paneRemoved', whose subscriber emits a `pane.updated` for any pane whose
  // row still exists — forgetting first announced one update per pane of a tab
  // that was about to vanish. Clients infer the pane removals from tab.removed.
  tabs.delete(tabId);
  for (const p of doomed) {
    deps.cache.forget(p.id);
    deps.tabActivity?.forgetPane(p.id);
    // A recorded provisioning failure must not outlive the pane it was about.
    // Ids are ULIDs so nothing can reuse one, but the registry is process-lived
    // and this is the only place a pane stops existing — leaving the entry is a
    // small permanent leak for every chat that failed and was thrown away.
    clearProvisionError(p.id);
  }
  deps.tabActivity?.forget(tabId);
  // ── A PANE THAT STOPPED EXISTING SAYS SO ─────────────────────────────────
  //
  // This path emitted only `tab.removed`, on the reasoning that clients infer
  // the pane removals from it. They do — but the SERVER-SIDE subscribers do
  // not infer anything, and three of them key on `pane.removed`:
  //
  //   · VoiceSessionManager.notePaneRemoved — a wall-clock-BILLED voice call
  //     on a chat you deleted kept running until its own TTL, spending the
  //     daily cap on a conversation that no longer exists. That is the one
  //     that costs money, and it is why this is a fix rather than tidying.
  //   · push.ts's `lastAttention`, and CronScheduler's `inflight`/`closeOnDone`
  //     — process-lived maps that otherwise keep their entry for good.
  //
  // Emitted BEFORE `tab.removed` and after the rows are gone, the same order
  // the tab-move route uses.
  for (const p of doomed) {
    deps.events.emit({ type: 'pane.removed', tab_id: tabId, pane_id: p.id });
  }
  if (workspaceId) {
    deps.events.emit({ type: 'tab.removed', workspace_id: workspaceId, tab_id: tabId });
  }
  // Deleting a live sub-chat drops its parent's `status` (working → idle) and
  // `agents` count; announce the parent's updated tab and panes so the sidebar,
  // favicon, and open TabView drop the spinner immediately instead of waiting
  // on a poll or staying stuck until reload.
  if (parentId) {
    const parent = tabs.getById(parentId);
    if (parent) {
      deps.events.emit({ type: 'tab.updated', tab: decorateTab(deps.cache, deps.db, parent) });
      for (const p of panes.listByTab(parentId)) {
        deps.events.emit({
          type: 'pane.updated',
          tab_id: parentId,
          pane: decoratePane(deps.cache, p, deps.db),
        });
      }
    }
  }
  return true;
}
