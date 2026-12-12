import { createHash } from 'node:crypto';
import type { Server } from 'node:http';
import type { Duplex } from 'node:stream';
import {
  type AgentMode,
  BASELINE_AGENT_MODE,
  ROW_NOT_FOUND,
  isBootstrapTabName,
  isMachineMessage,
  modeForBackend,
  parseCronMarker,
  renderTaskContinuation,
  sanitizeAgentStatus,
} from '@muxpad/shared';
import type Database from 'better-sqlite3';
import { WebSocket, WebSocketServer } from 'ws';
import type { AgentBridge } from './agent-bridge.js';
import { recordModelCatalog } from './agent-model-catalog.js';
import {
  PARK_AFTER_MS,
  PARK_RETIRED_AFTER_MS,
  PARK_SWEEP_MS,
  shouldParkPane,
} from './agent-park.js';
import {
  type ResumeRepair,
  describeRepair,
  locateAnyTranscript,
  repairAllResumeTargets,
  repairPaneResume,
} from './agent-resume-repair.js';
import {
  type AgentQuestion,
  CLOSE_RUNNER_DISPLACED,
  CLOSE_RUNNER_FOREIGN_PANE,
  type NotifyStatus,
  type RunnerFrame,
  type ServerFrame,
  type SubagentProgress,
  isBackendId,
  parseFrame,
} from './agent-runner/protocol.js';
import { sessionHadTurn } from './agent-runner/session-marks.js';
import {
  authMode,
  isExempt,
  presentedCredential,
  throttleRefusal,
  verifyCredential,
} from './api-auth.js';
import { readAttachmentForRelay } from './attachment-files.js';
import { parseBrowserProxyPath } from './browser/BrowserProxy.js';
import { TaskStore } from './chat/TaskStore.js';
import { TranscriptTail, identityNormalize, muxpadLocate } from './chat/TranscriptReader.js';
import { agentPaneHasMessages } from './chat/has-messages.js';
import {
  QuestionRoutes,
  presentRouted,
  reconcileRoutes,
  resolveQuestionAction,
  storeLookup,
  workerQuestionDoneFrame,
  workerQuestionFrame,
} from './chat/question-route.js';
import { shouldContinue } from './chat/task-continue.js';
import { remoteHostName } from './chat/transcript-access.js';
import { CronStore } from './cron/CronStore.js';
import type { EventBus } from './events.js';
import type { HostLinks } from './node-link/HostLinks.js';
import type { PaneOps } from './node-link/PaneRouter.js';
import { remotePtyTarget } from './node-link/pty-target.js';
import { withPaneKey } from './pane-key.js';
import { clearProvisionError, provisionError } from './pane-provision.js';
import { hasProjectContext } from './project-root.js';
import { type PtydCache, decoratePane, decorateTab } from './ptyd-cache.js';
import type { PtydClient } from './ptyd-client/PtydClient.js';
import { proxyAttach } from './ptyd-client/proxyAttach.js';
import type { PaneNotifier } from './push.js';
import {
  RESPAWN_COOLDOWN_MS,
  RESPAWN_MAX_ATTEMPTS,
  RESPAWN_PROBATION_MS,
  RESPAWN_STARTUP_GRACE_MS,
  RESPAWN_SWEEP_MS,
  STUCK_TURN_PROBE_MS,
} from './respawn-policy.js';
import { runnerIsStale } from './runner-build.js';
import { safeCwd } from './safe-cwd.js';
import { checkOrigin, parseAllowedOrigins } from './same-origin.js';
import { spokenAnswerFrom } from './spoken-answer.js';
import { AgentQueueStore } from './store/AgentQueueStore.js';
import { AgentSessionStore } from './store/AgentSessionStore.js';
import { LOCAL_NODE_ID, NodeStore } from './store/NodeStore.js';
import { PaneStore } from './store/PaneStore.js';
import { TabStore } from './store/TabStore.js';
import { WorkspaceStore } from './store/WorkspaceStore.js';
import { TabActivity } from './tab-activity.js';
import { tabLifecycle } from './tab-clock.js';
import { canActOnPane, canSeePane } from './team/access.js';
import { runAs } from './team/actor.js';
import { recordAudit } from './team/audit.js';
import { recordAuthor, stampSend } from './team/authorship.js';
import { browserAccess } from './team/browser-access.js';
import { capBreachForPane, onSpend, recordUsage, turnLimitBreach } from './team/costs.js';
import { queuedCronRefused } from './team/cron-access.js';
import { filterEventFor, subscriberView } from './team/event-filter.js';
import {
  type Principal,
  ambiguousPath,
  funnelUpgrade,
  principalForNodeHeaders,
  teamAuthConfig,
} from './team/identity.js';
import {
  freshPrincipal,
  mayAct,
  maySee,
  recheckLiveSockets,
  sameEventViewer,
  trackLiveSocket,
} from './team/live-access.js';
import { paneOwnerDisabled } from './team/revoke.js';
import { sessionClaimRefused } from './team/session-access.js';
import { ptyAttachRefusal, ptyInputRefusal } from './team/terminal-access.js';

export interface WsServerHandle {
  close(): Promise<void>;
  /**
   * The ordinary send road, for a caller outside the socket layer — today the
   * anti-yield gate (chat/YieldGate.ts). Exposed rather than re-implemented so
   * a prod is indistinguishable from any other message: the same durable
   * queue, the same one-per-turn drain, the same Stop button.
   */
  submitSend(paneId: string, text: string): { status: string; reason?: string };
  /**
   * Run one dead-runner sweep now. Exposed so a test can drive the supervision
   * pass deterministically — its real cadence (20s sweep, 45s cooldown) makes
   * it untestable otherwise, and the ptyd-outage behaviour is exactly the part
   * that must not regress. Single-flight, same as the timer's call.
   */
  sweepDeadRunners(): Promise<void>;
  /** Run parking deterministically without waiting for the production interval. */
  sweepParkedPanes(): Promise<void>;
}

// Initial chat history window: only the last ~128 KB of the transcript ship on
// connect (≈ a few hundred recent messages for typical transcripts). Older
// messages page in on scroll-up via the `load-older` request, so opening a chat
// backed by a tens-of-MB transcript stays instant.
const CHAT_HISTORY_TAIL_BYTES = 128 * 1024;

// A turn completing within this window of the user's own chat send is an
// interactive conversation — its turn-done must not push-notify (the user
// is right there). Longer turns and autonomous wakeup/cron turns do push.
const INTERACTIVE_PUSH_SUPPRESS_MS = 2 * 60_000;

/**
 * Minimum gap between two EXPLICIT `notify` pushes from one pane.
 *
 * The heuristic push paths are self-limiting — a BEL needs a program to ring
 * it, a turn-done needs a turn to end. A tool is not: a model in a loop, or one
 * that has decided every step is worth a buzz, can call `notify` twenty times
 * in a minute, and a phone that buzzes twenty times is a phone whose owner
 * turns muxpad's notifications off for good. That is an unrecoverable failure
 * mode, so it gets a hard cap rather than a plea in the tool description.
 *
 * A minute is the coarsest window that still lets a genuinely eventful session
 * ring more than once (a build fails, then the fallback also fails), and the
 * excess is DROPPED rather than queued: a notification held for 60s and then
 * delivered is archaeology, and the model is told it was dropped so it can put
 * the news in its reply instead.
 *
 * Only a push that actually WENT OUT starts the clock — see the handler.
 */
const EXPLICIT_NOTIFY_MIN_GAP_MS = 60_000;

/**
 * Cap on an explicit notification's body. A lock screen shows about two lines
 * and truncates the rest mid-word; the tool's schema asks for one sentence, and
 * this is what happens when the model ignores that.
 */
const NOTIFY_BODY_MAX = 180;

// Upper bound on a pane's pending send queue. Generous for real batches (queue a
// dozen follow-ups) but a hard stop against unbounded growth from a wedged turn
// or a runaway client / HTTP caller.
const MAX_QUEUED_SENDS = 200;

/** How soon after a relayed send a Stop still counts as having killed THAT
 *  send rather than work the turn had already done. Generous: a turn that has
 *  produced nothing in five seconds has produced nothing. */
const STOP_ABANDON_WINDOW_MS = 5_000;

/**
 * Hard bound on the SERVER's mirror of a pane's subagent roster. The runner
 * enforces its own cap (SubagentRoster.MAX_ROSTER_ENTRIES) — this is the
 * independent one, because runners are version-skewed by design: a pane keeps
 * its old runner process until it respawns, and a pre-durable runner never
 * emits a terminal frame, so this map only ever grew. Deliberately the same
 * number, so the two agree about what "absurd" means.
 */
export const MAX_PANE_SUBAGENTS = 32;

/** Rate limit for the roster-overflow warning, per pane. */
const OVERFLOW_WARN_MS = 60_000;

/**
 * How long a roster entry may show NO forward progress before the server
 * retires it on its own authority.
 *
 * Deliberately generous. A healthy subagent bumps `steps` on every tool call,
 * so minutes of total silence is already abnormal — but "abnormal" is not
 * "dead", and a single very long tool call (a full test suite, a slow network
 * fetch) must not cost a live agent its row. 20 minutes is far past any real
 * tool call and far short of the multi-hour ghosts this exists to kill.
 */
export const SUBAGENT_STALL_MS = 20 * 60_000;

/** How often the stall sweep runs. Cheap: a walk of a handful of small maps. */
const STALL_SWEEP_MS = 60_000;

/**
 * Retire roster entries that have stopped making progress.
 *
 * WHY THE SERVER NEEDS ITS OWN COPY OF THIS. The runner already ends its
 * subagents on four paths, and does it well — but a runner only picks up that
 * code when its PANE RESPAWNS, and panes live for weeks. A pre-durable runner
 * emits no terminal frame at all, so before this the server's mirror had
 * exactly one escape: {@link evictOverflowEntries}, which is a bound (32), not
 * a policy. A pane leaking 2 ghosts never reaches 32 and reads `working`
 * forever. (Live pane, 2026-09: 2 ghosts, 13-day-old runner, an hour after
 * both processes were killed.)
 *
 * WHY NOT JUST TIME-SINCE-LAST-FRAME. The runner's 5s keepalive re-announces
 * every live entry, ghosts included, so arrival time says nothing. What the
 * keepalive deliberately does NOT do is invent progress: it re-sends the last
 * REAL payload unchanged. So the signal is CONTENT CHANGE, not arrival —
 * `steps` advancing is a subagent doing something, and a frozen `steps` across
 * 20 minutes of heartbeats is a subagent that no longer exists.
 *
 * SCOPE — ONLY rows from runners too old to send `seenAt`. This is the whole
 * safety argument, and it is narrow on purpose.
 *
 * A modern runner does not need us. It ends its subagents on four paths plus an
 * authoritative LEVEL signal (`system/background_tasks_changed` carries the full
 * live set), and it knows two things the server cannot see: which rows are
 * PARKED behind a rate limit — `sweepSuspended`, whose own comment is "absence
 * must never be the thing that kills a running subagent" — and that a row's
 * silence may just be one enormous tool call. Neither survives `wireProgress`.
 * So silence, at the server, is not evidence: a rate-limit hold runs for hours
 * and `muxpad agent wait --timeout=3600` is a thing this very codebase does.
 * Second-guessing a modern runner from silence trades a rare leak for a common
 * false negative on a perfectly healthy agent — and a false negative here hides
 * a LIVE agent's row and reads the pane as idle while real work runs.
 *
 * A pre-`seenAt` runner is the opposite case: it has no terminal frame at all,
 * no level reconciliation, and no keepalive. Its leaks are permanent by
 * construction, its `changedAt` is a true "nothing has happened since", and
 * nothing else in the system can ever clean up after it. That is the population
 * worth acting on, and the only one.
 *
 * Reaping is not destructive: nothing is killed, only unlisted. A reaped row
 * returns on its next materially-different frame. But note the tombstone makes
 * that return conditional on real progress rather than automatic — which is
 * exactly why this must not fire on runners whose quiet rows are legitimate.
 */
/**
 * ── WHICH MACHINE IS THIS SOCKET ENTITLED TO SPEAK FOR ───────────────────
 *
 * `/ws/agent-runner/:paneId` and `/ws/pane/:id` identify their pane by ID
 * ALONE, and the runner arm lets the NEWEST connection displace the previous
 * one. That is fine while every runner is a local process started by this
 * server. It stops being fine the moment frames can arrive from another
 * machine: an adversarial review of the multi-node plan found that a
 * compromised node could name any pane id, terminate a LOCAL runner and
 * impersonate it — receiving what the user types and answering in its place.
 *
 * So a socket may only act for a pane that lives on the machine the socket
 * speaks for.
 *
 * ── READ THIS BEFORE TRUSTING THE HEADER ─────────────────────────────────
 *
 * An earlier version of this comment claimed `x-muxpad-node-id` is "stamped by
 * the mac-side half of a node link, not by the remote peer". **That was
 * fiction.** A trust-boundary review grepped it: there are only READERS of
 * this header in the tree (here and the pty arm). Nothing writes it, because
 * the node link does not exist yet. A security argument that describes code
 * which was never written is worse than no argument, because the next reader
 * believes it.
 *
 * WHAT IS ACTUALLY TRUE TODAY. Nothing sets the header, so every caller reads
 * as `local`: browsers, local runners, the CLI. The check therefore refuses
 * nothing in practice and is a placeholder — useful only because it makes the
 * RULE explicit and keeps the pane's machine in the decision.
 *
 * WHAT MUST HAPPEN WHEN THE LINK LANDS. Identity must come from the link
 * OBJECT in process — the node the server dialed — and never from a header on
 * a request the host could shape. The review's words: refactor the runner arm
 * into `attachRunner(paneId, transport, speaksFor)` that the local upgrade and
 * the link both call, rather than re-entering through a loopback WebSocket.
 * And absence must NOT mean `local` for anything that arrived over a link.
 */

function socketNodeId(headers: import('node:http').IncomingHttpHeaders): string {
  const raw = headers['x-muxpad-node-id'];
  const v = (Array.isArray(raw) ? raw[0] : raw)?.trim();
  return v && v.length > 0 ? v : LOCAL_NODE_ID;
}

/** True when a socket claiming `speaksFor` may act on `paneNode`. */
export function nodeOwnershipOk(paneNode: string | null, speaksFor: string): boolean {
  return (paneNode ?? LOCAL_NODE_ID) === speaksFor;
}

export function reapStalledEntries(
  subagents: Map<string, SubagentProgress>,
  changedAt: Map<string, number>,
  now: number,
  reaped?: Map<string, SubagentProgress>,
  staleMs: number = SUBAGENT_STALL_MS,
): string[] {
  const dropped: string[] = [];
  for (const [id, p] of subagents) {
    // `seenAt` present ⟹ a runner new enough to end its own subagents and to
    // know which of them are legitimately quiet. Leave it alone; see the scope
    // note above. This is a capability probe, not a freshness read — we never
    // compare against `seenAt`, we only ask whether the field exists.
    if (p.seenAt !== undefined) continue;
    const fresh = changedAt.get(id);
    // No stamp: adopt `now` so the entry gets a full window from when we first
    // noticed it, rather than being reaped on sight.
    if (fresh === undefined) {
      changedAt.set(id, now);
      continue;
    }
    if (now - fresh > staleMs) dropped.push(id);
  }
  for (const id of dropped) {
    // Record what the row looked like at death BEFORE dropping it: the
    // tombstone is what lets the insert path tell a keepalive echo of this
    // exact payload from the row genuinely coming back to life.
    const p = subagents.get(id);
    if (reaped && p) {
      reaped.set(id, p);
      // A bound, not a policy — same reasoning as MAX_PANE_SUBAGENTS. A
      // tombstone is released by a `done`, by real progress, or by teardown;
      // the ghost this exists for does none of those, so its entry would
      // otherwise live as long as the connection, and connections live weeks.
      // Dropping the oldest only risks one more reap/echo cycle for a row
      // nobody has heard from in a very long time.
      while (reaped.size > MAX_PANE_SUBAGENTS) {
        const oldest = reaped.keys().next();
        if (oldest.done) break;
        reaped.delete(oldest.value);
      }
    }
    subagents.delete(id);
    changedAt.delete(id);
  }
  return dropped;
}

/**
 * Did this frame carry real news about the subagent, or is it the keepalive
 * re-sending what we already had? Only the former restarts the stall clock.
 */
export function isMaterialProgress(
  prev: SubagentProgress | undefined,
  next: SubagentProgress,
): boolean {
  if (!prev) return true;
  return (
    prev.steps !== next.steps ||
    prev.lastTool !== next.lastTool ||
    prev.label !== next.label ||
    prev.seenAt !== next.seenAt
  );
}

/**
 * Keep a pane's server-side roster under {@link MAX_PANE_SUBAGENTS} by dropping
 * the oldest INSERTIONS (Map iteration order). Returns the ids evicted so the
 * caller can log; empty in every healthy case.
 */
export function evictOverflowEntries(subagents: Map<string, unknown>): string[] {
  const dropped: string[] = [];
  while (subagents.size > MAX_PANE_SUBAGENTS) {
    const oldest = subagents.keys().next();
    if (oldest.done) break;
    subagents.delete(oldest.value);
    dropped.push(oldest.value);
  }
  return dropped;
}

/**
 * Say no to an upgrade before it becomes a WebSocket.
 *
 * The socket is still a raw TCP stream here — `ws` has not touched it — so the
 * refusal is a hand-written HTTP response. It must be a real one and not a bare
 * `socket.destroy()`: a browser reports a destroyed socket as an opaque
 * connection error, while a 403 shows up in devtools with a body naming the
 * escape hatch. That is the difference between "muxpad is broken" and "muxpad
 * told me exactly which env var to set".
 *
 * Nothing in here may throw. A raw upgrade socket has no 'error' listener yet,
 * and an unhandled 'error' on a net.Socket is a process-level throw — a peer
 * that resets while we write the 403 would take the whole server down, which
 * would be a far better attack than the one we are closing. Hence the no-op
 * listener before the write, and the try/catch around both calls.
 */
/** Events after which an open socket's access must be decided again. */
const ACCESS_EVENTS = new Set<string>([
  'tab.updated',
  'tab.removed',
  'workspace.updated',
  'workspace.removed',
  'pane.updated',
  'pane.removed',
  'pane.added',
]);

/**
 * May this caller open `/ws/agent-runner/:paneId`? The runner socket is
 * newest-wins control of a live chat, so: never a signed-in PERSON, and a
 * PANE credential speaks for that pane only (review R1, critical — before,
 * any pane's key could displace any other pane's runner). The install key
 * (system) and solo mode (no principal resolved) keep upstream behaviour.
 * Returns why it is refused, or null.
 */
export function runnerUpgradeRefusal(p: Principal | null, paneId: string): string | null {
  if (p?.kind === 'user') return 'agent-runner sockets are for runners';
  if (p?.kind === 'pane' && p.paneId !== paneId) return 'a pane may only run its own agent';
  return null;
}

function refuseUpgrade(socket: Duplex, why: string): void {
  socket.on('error', () => {
    // The peer is being refused; a reset mid-write is expected, not news.
  });
  const body = JSON.stringify({
    error: {
      code: 'cross_origin_refused',
      message: `cross-origin WebSocket upgrade refused (${why}); set MUXPAD_ALLOWED_ORIGINS to allow this origin`,
    },
  });
  // write-then-destroy delivers this body whole — measured against a client
  // that never reads, truncation only starts around 8 MB, where write() starts
  // returning false. Keep the body small (it is a fixed ~250 bytes) or switch
  // to socket.end(), which flushes but leaves the socket alive until the peer
  // closes it — a worse trade for a refusal an attacker can repeat.
  const head = [
    'HTTP/1.1 403 Forbidden',
    'Connection: close',
    'Content-Type: application/json',
    `Content-Length: ${Buffer.byteLength(body)}`,
  ].join('\r\n');
  try {
    socket.write(`${head}\r\n\r\n${body}`);
  } catch {
    // socket already gone
  }
  try {
    socket.destroy();
  } catch {
    // already destroyed
  }
}

/**
 * Rate limiter for the refusal log. One line per offending origin per minute:
 * enough to diagnose a lockout, not enough for a page (or a wedged client of
 * the user's own) reconnecting in a loop to fill the log with the same line.
 */
function makeRefusalLogger(log: (line: string) => void): (origin: string, why: string) => void {
  const lastLoggedAt = new Map<string, number>();
  const WINDOW_MS = 60_000;
  return (origin, why) => {
    const now = Date.now();
    const previous = lastLoggedAt.get(origin);
    if (previous !== undefined && now - previous < WINDOW_MS) return;
    // Unbounded growth would be a (very slow) leak, and a caller that varies
    // its Origin per request defeats the key anyway. The map only exists to
    // suppress repeats, so dropping the whole thing when it gets silly costs
    // at most one extra line PER FORGOTTEN ORIGIN — up to 256 of them at once,
    // not one. Still bounded and still worth it, but say the number: "at most
    // one extra X" is precisely the sentence that hid the `last_activity_at`
    // collapse for days (true of the write count, catastrophic about the
    // value), and it should not be reintroduced by habit anywhere.
    // Cleared BEFORE the set, or the origin that tripped the limit would be
    // evicted immediately and log again next time — which is exactly the flood
    // this is here to stop.
    if (lastLoggedAt.size > 256) lastLoggedAt.clear();
    lastLoggedAt.set(origin, now);
    log(
      `muxpad: refused WebSocket upgrade from ${origin} — ${why}. If this is your own front end, add its origin to MUXPAD_ALLOWED_ORIGINS.`,
    );
  };
}

export function attachWsServer(deps: {
  http: Server;
  /**
   * Resolves a `/browser/<profile>/ws` path to the host's loopback socket url,
   * or null when there is no such browser. Injected rather than imported so the
   * ws layer keeps knowing nothing about the browser subsystem.
   */
  browserViewerSocket?: (pathname: string) => string | null;
  db: Database.Database;
  /**
   * THE CONCRETE CLIENT. This module proxies the pty byte stream at ptyd's
   * unix socket (`socketPath`), which is a LOCAL-only capability: a remote
   * node's pty arrives over its own authenticated link. Typed concretely so
   * attaching a remote pane here is a compile error rather than a silent
   * attach to the wrong machine.
   */
  ptyd: PtydClient;
  /**
   * The NODE-AWARE transport, for the one thing in this module that is not a
   * local socket operation: the `ensurePane` that spawns a pane before its
   * bytes are bridged.
   *
   * It has to be separate from `ptyd` above, because this module needs BOTH —
   * the concrete client for `socketPath`, and a router to decide which machine
   * the spawn goes to. Using `ptyd` for the spawn is what made a pane created
   * with node_id=trayo exist as a ROW on the mac with no pty on the VM: the
   * row was right and the process was simply never created there.
   *
   * Absent means "use the local client", so a caller that has not been taught
   * about nodes behaves exactly as before.
   */
  paneOps?: PaneOps;
  /** Links to other machines, for chats whose history lives there. */
  hostLinks?: HostLinks;
  cache: PtydCache;
  events: EventBus;
  /** Liveness ping interval in ms. Defaults to 15s; tests pass a small value. */
  heartbeatMs?: number;
  /** How long a cut-off turn waits for its runner to come back before it is
   *  called a crash (see `partedTurns`). Defaults to 20s; tests shorten it. */
  reconnectGraceMs?: number;
  /** When provided, gets its `send` bound to the live runner registry. */
  agentBridge?: AgentBridge;
  /**
   * Web Push sender for chat-runner events that never touch the terminal
   * BEL/attention path: turn-done and agent questions. Optional — tests
   * and push-less deployments omit it.
   */
  notifyPane?: PaneNotifier;
  /**
   * Shared per-tab activity recorder (the living sidebar's recency signal).
   * Optional so existing tests can omit it; when absent this module builds
   * its own, which only costs a duplicate throttle window.
   */
  tabActivity?: TabActivity;
  /**
   * Extra hostnames the upgrade guard trusts as an Origin, on top of loopback
   * and "same hostname as Host". Production omits it and the guard reads
   * MUXPAD_ALLOWED_ORIGINS; this is the injection seam for tests. Same shape
   * and same meaning as AppDeps.allowedOrigins — deliberately, since both feed
   * the one predicate in same-origin.ts.
   */
  allowedOrigins?: Set<string>;
  /** Refusal sink. Defaults to console.warn; tests pass a collector. */
  logRefusal?: (line: string) => void;
  /**
   * Called whenever a pane's set of live chat sockets changes size, with the new
   * count. Voice mode is the only subscriber: a paid, wall-clock-billed session
   * must not outlive the chat view that started it, and this socket closing is
   * the earliest evidence the server gets that a phone was backgrounded or a tab
   * was closed. Deliberately a raw count and not a "disconnected" callback —
   * whether a momentary drop should hang up is a POLICY question, and policy
   * belongs with the thing that owns the money (VoiceSessionManager), not in the
   * socket layer.
   */
  onChatPresence?: (paneId: string, clients: number) => void;
  /**
   * Where attachments live (`<dataDir>/attachments`), so a runner on another
   * machine can ask for one it was sent a path to. Absent = every such request
   * is answered "missing", which the runner tells its agent.
   */
  dataDir?: string;
  /**
   * The dead-runner sweep has GIVEN UP on this pane — three respawns spent, no
   * runner, and the foreground probe answered (a ptyd outage skips the pane
   * instead of reaching here). Wired to `ChatRetirer.onRunnerDead`, which
   * retires a sub-chat whose worker died as `died` rather than leaving it
   * looking live for ever.
   *
   * An injected callback and not a bus event, deliberately: `MuxpadEventSchema`
   * is a strict discriminated union the client `.parse()`s, so a new event type
   * would have to be taught to every client for a fact none of them needs — a
   * browser learns about this as the `tab.updated` and `pane.updated` that
   * already fire. Same seam shape as RetireDeps' own `onFinished`/`blocked`.
   *
   * Called synchronously from the sweep, so it must never throw.
   */
  onRunnerDead?: (paneId: string) => void;
  /**
   * A worker STATED its result (the runner's `report` tool).
   *
   * Same seam shape and same reason as `onRunnerDead` above: a fact one
   * server-side writer needs and no client does. The web learns about it as
   * the `tab.updated` the delivery already emits.
   *
   * Called synchronously from the frame handler, so it must never throw.
   */
  onReportStated?: (tabId: string, text: string) => void;
  /**
   * A runner said hello and is NOT mid-turn — wired to
   * `ChatRetirer.armIfIdleSubChat`, which re-arms a retirement settle for a
   * worker whose last turn ended while no runner was connected to decide it.
   *
   * Same seam shape and same reason as `onRunnerDead` above. Called
   * synchronously from the frame handler, so it must never throw.
   */
  onRunnerIdle?: (paneId: string) => void;
  /**
   * These queue rows were destroyed WITHOUT being relayed — the give-up wipe,
   * or the user's own clear/cancel. Wired to
   * `ReportDelivery.noteQueueDropped`, which un-stamps any worker report that
   * was riding one of them so the sweep delivers it again.
   *
   * A queued delivery is stamped `delivered_at` the moment it is accepted, and
   * before this nothing told the delivery layer that its message had been
   * thrown away: the round read delivered and the sweep (which only retries
   * unstamped rounds) never looked at it again. One lost worker result per
   * parent that died with a report in its queue.
   *
   * Called synchronously, so it must never throw.
   */
  onQueueDropped?: (queueIds: readonly string[]) => void;
}): WsServerHandle {
  /**
   * Count this socket as alive on anything it sends.
   *
   * Replaces three copies of `isAlive = true` on attach + pong. The pong half
   * was never the useful half: a peer that is sending frames is alive by
   * definition, and the peers most likely to miss a ping are precisely the ones
   * working hardest. See the heartbeat sweep for what this costs and collects.
   */
  function keepAlive(ws: WebSocket): void {
    const live = ws as WebSocket & { misses?: number };
    const seen = () => {
      live.misses = 0;
    };
    seen();
    ws.on('pong', seen);
    ws.on('message', seen);
  }

  const wss = new WebSocketServer({ noServer: true });
  const allowedOrigins =
    deps.allowedOrigins ?? parseAllowedOrigins(process.env.MUXPAD_ALLOWED_ORIGINS);
  const logRefusal = makeRefusalLogger(deps.logRefusal ?? ((line: string) => console.warn(line)));
  const panes = new PaneStore(deps.db);
  // Review R1 (I3/V3): anything that can change who sees a pane re-decides
  // every open chat/terminal socket. Coalesced: a burst of events is one pass.
  let recheckQueued = false;
  const unsubAccess = deps.events.subscribe((e) => {
    if (!ACCESS_EVENTS.has(e.type) || recheckQueued) return;
    recheckQueued = true;
    queueMicrotask(() => {
      recheckQueued = false;
      recheckLiveSockets();
      // Review R3 (F11): and queued schedule work is re-authorized too, so a
      // private schedule's pending prompt never shows in a chat just shared.
      try {
        purgeAllRefusedCronWork();
      } catch {
        /* best effort; dispatch re-checks anyway */
      }
    });
  });
  // Which machine owns a pane. One resolver, so no two call sites can
  // disagree about where a chat actually lives.
  const nodes = new NodeStore(deps.db);
  /**
   * The transport for pane LIFECYCLE — create, kill, probe.
   *
   * One accessor rather than `deps.paneOps ?? deps.ptyd` at each site: the
   * recovery sweep had its own `deps.ptyd.hasPane`, and a sweep asking THIS
   * machine whether a remote pane is alive gets `false` and then recreates
   * the conversation here. Every lifecycle call in this module goes through
   * this; `deps.ptyd` is for `socketPath` and nothing else.
   */
  const lifecycle = (): PaneOps => deps.paneOps ?? deps.ptyd;
  const tabs = new TabStore(deps.db);
  // ── A SUB-CHAT'S QUESTION IS ALSO SHOWN IN ITS ROOT CHAT ──────────────
  // See chat/question-route.ts: a worker lives in a drawer nobody has open,
  // so its `ask_user` card is drawn in the top-level chat as well, keyed by
  // the WORKER's pane + qid so an answer from there unblocks the worker.
  const questionRoutes = new QuestionRoutes();
  const routeLookup = storeLookup(tabs, panes);
  const workspaceStore = new WorkspaceStore(deps.db);
  const describeAsker = (paneId: string) => {
    const pane = panes.getById(paneId);
    const tab = pane ? tabs.getById(pane.tab_id) : null;
    if (!pane || !tab) return null;
    const wsId = tabs.getWorkspaceId(tab.id);
    const wsSlug = wsId ? workspaceStore.getById(wsId)?.slug : undefined;
    return {
      paneId,
      tabId: tab.id,
      name: tab.name || pane.name || 'a sub-chat',
      tabSlug: tab.slug,
      ...(wsSlug ? { workspaceSlug: wsSlug } : {}),
    };
  };
  /** Withdraw every routed card one asker has open (turn over, or runner gone). */
  const withdrawRouted = (asker: string) => {
    for (const { qid, dest } of questionRoutes.releaseAll(asker))
      bcastToPane(dest, workerQuestionDoneFrame(asker, qid));
  };
  deps.events.setTabWorkspaceResolver((id) => tabs.getWorkspaceId(id));
  // Living sidebar: bumps `tabs.last_activity_at`. Forced for discrete
  // moments (turn done, user send), throttled for raw pty chatter.
  const activity = deps.tabActivity ?? new TabActivity(deps.db);
  const agents = new AgentSessionStore(deps.db);
  // Server-owned queue of user messages waiting for a busy/reconnecting agent.
  // The server drains it one message per turn (see drainQueue), so a queue keeps
  // feeding the agent even with no browser open; chat clients render the pending
  // bubbles from here, so they survive reloads and follow the user across devices.
  const queue = new AgentQueueStore(deps.db);
  // Tasks that outlive a turn (chat/TaskStore.ts). Read on every turn-done of
  // every chat, which is why its index is partial on `state = 'open'`.
  const tasks = new TaskStore(deps.db);
  // Any headless writer / running status persisted by a previous process is a
  // turn that died with it (restart mid-turn) — clear it or panes look stuck.
  agents.reconcileStartup();
  // Live chat sockets per pane. Turn lifecycle frames (turn-start / stream /
  // turn-done) broadcast to every open chat view of the pane — including one
  // that reconnected mid-turn — not just the socket that sent the message.
  const chatClients = new Map<string, Set<(obj: unknown) => void>>();
  // Accumulated streamed text of the in-flight turn per pane, so a socket
  // that (re)connects mid-turn can show the partial assistant text instead of
  // a bare typing indicator until the next delta. Capped: it's a typing
  // preview, not the source of truth (the transcript is) — a runaway turn
  // must not balloon server memory or reconnect payloads.
  const streamBufs = new Map<string, string>();
  const STREAM_BUF_MAX = 256 * 1024;
  const appendStreamBuf = (paneId: string, delta: string) => {
    const next = (streamBufs.get(paneId) ?? '') + delta;
    streamBufs.set(paneId, next.length > STREAM_BUF_MAX ? next.slice(-STREAM_BUF_MAX) : next);
  };
  // Fan a frame out to every open chat view of a pane.
  /**
   * How each pane's recent background commands ENDED — the drawer's history
   * (see background-commands.ts, FinishedCommand). Per pane and in the server
   * rather than on the runner connection, so a runner reconnecting does not
   * erase what a reader was about to look at. Bounded; never membership.
   */
  type EndedCommand = Extract<RunnerFrame, { t: 'background-done' }>['command'];
  const BACKGROUND_ENDED_CAP = 20;
  const backgroundEnded = new Map<string, EndedCommand[]>();
  const bcastToPane = (paneId: string, obj: unknown) => {
    for (const fn of chatClients.get(paneId) ?? []) fn(obj);
  };
  // Push a pane's fresh row to every browser (face flips, startup_cmd) so
  // views sync live instead of on their next fetch.
  const emitPaneUpdated = (paneId: string) => {
    const pane = panes.getById(paneId);
    if (pane) {
      deps.events.emit({
        type: 'pane.updated',
        tab_id: pane.tab_id,
        pane: decoratePane(deps.cache, pane, deps.db),
      });
    }
  };
  // Parking changes corpus membership even when a retired tab remains in history.
  const emitPaneTabUpdated = (paneId: string) => {
    const pane = panes.getById(paneId);
    const tab = pane && tabs.getById(pane.tab_id);
    if (tab) deps.events.emit({ type: 'tab.updated', tab: decorateTab(deps.cache, deps.db, tab) });
  };
  /**
   * Has this pane's chat already left the live list?
   *
   * Asked at turn-done, after `emitTurn('done')` — a SYNCHRONOUS bus emit, so
   * ChatRetirer has already had its say by then. A chat that retired on this
   * very turn must not then be marked "done, unreviewed": the mark is the
   * thing retirement exists to clear, and once written to a row nobody will
   * ever open again, nothing clears it a second time.
   *
   * Reads the lifecycle rather than a local flag because retirement is not the
   * only way to be gone — a chat can equally have decayed while the turn ran.
   */
  const chatHasLeftTheLiveList = (paneId: string): boolean => {
    const tabId = panes.getById(paneId)?.tab_id;
    // No row: the pane went away mid-turn. `setUnread` is a harmless no-op on
    // it, so answer in the direction that changes nothing.
    return tabId ? tabLifecycle(deps.db, tabId, Date.now()).done : false;
  };

  // ── Stranded-conversation repair ──────────────────────────────────────────
  // A pane's resume target can drift onto a session that never wrote a
  // transcript, at which point every resume starts fresh and the pane reads as
  // "my conversation got cleared" while the real one sits on disk one row away.
  // See agent-resume-repair.ts for the mechanism and the decisions.
  //
  // Announcing is half the fix. A silent recovery is indistinguishable from the
  // silent LOSS it repairs, which is how the original went unnoticed for three
  // days — so every repair gets a server log line, a chat notice for anyone
  // watching, and (once per sweep, not once per pane) a push.
  //
  // WHICH OF THOSE THREE ACTUALLY LAND DEPENDS ON WHEN IT RUNS, and the `boot`
  // pass is the weak one. It fires during this function's own construction —
  // before the HTTP server listens — so `chatClients` is empty and nothing has
  // subscribed to the bus yet: the chat notice and the `pane.updated` /
  // `agent_session.updated` emits reach ZERO clients, by construction. Only
  // the console line and the push survive it. That is acceptable (a chat
  // socket opening afterwards gets the repaired sid on its first `session`
  // frame, and the push is the channel that reaches a person), but it must be
  // stated rather than implied — a comment promising three channels where two
  // are no-ops is the same shape of untrue claim this module exists to kill.
  // The `respawn` pass below runs with clients connected and gets all three.
  const announceRepairs = (repairs: ResumeRepair[], source: string): void => {
    if (repairs.length === 0) return;
    for (const r of repairs) {
      const line = describeRepair(r);
      console.warn(`[agent-resume-repair · ${source}] pane ${r.pane_id}: ${line}`);
      emitPaneUpdated(r.pane_id);
      bcastToPane(r.pane_id, { t: 'notice', message: line });
      deps.events.emit({ type: 'agent_session.updated', pane_id: r.pane_id });
    }
    // ONE push, even for a boot pass that repairs several panes: this reaches a
    // phone, and a per-pane loop would burn the whole rate limit on one event.
    const first = repairs[0] as ResumeRepair;
    const more = repairs.length > 1 ? ` (+${repairs.length - 1} more pane(s))` : '';
    // EXPLICIT, because this is muxpad speaking about its own repairs, not a
    // sub-chat's ordinary work. The push is keyed on repairs[0] and covers all
    // of them, so if that one pane happened to be a sub-chat the sub-chat gate
    // would have swallowed the whole announcement — including the top-level
    // panes counted in "+N more".
    deps.notifyPane?.(first.pane_id, `${describeRepair(first)}${more}`, { explicit: true });
  };
  // Boot pass: fix every pane that has ALREADY drifted, before a chat client
  // connects and reads current_sid. The resume-time pass in the dead-runner
  // sweep below only ever reaches panes something is respawning; a pane that
  // drifted days ago and is just sitting there empty is never respawned, so
  // without this it would never be fixed and the user would never learn why.
  announceRepairs(repairAllResumeTargets(deps.db), 'boot');

  // Auto-name agent panes/tabs from the session's AI title (the `ai-title`
  // records Claude appends to the transcript after the first turn and on topic
  // shifts).
  //
  // A USER-GIVEN NAME WINS PERMANENTLY, and that is now a persisted fact
  // (`tabs.name_sticky`, set by PATCH /api/tabs whenever a name is supplied)
  // rather than the in-memory map it used to be. The map's own comment
  // conceded the flaw: after a restart every existing auto-name was treated as
  // user-given, so the guard held only by the accident that a manual name
  // matched neither the bootstrap sentinel nor the last title — and a tab
  // renamed BACK to something the namer had once produced was fair game again.
  //
  // The in-memory map survives for PANES (which have no sticky column and use
  // `name === null` as their sentinel) and as the "we set this one" record for
  // tabs within a process lifetime.
  const autoTitledPanes = new Map<string, string>();
  const autoTitledTabs = new Map<string, string>();
  const applyAiTitle = (paneId: string, rawTitle: string) => {
    const title = rawTitle.trim().slice(0, 80);
    if (!title) return;
    // Only agent-native panes (persistent SDK runner) self-name; a terminal
    // pane where the user runs `muxpad claude` keeps its own labeling.
    if (agents.getByPane(paneId)?.writer !== 'sdk') return;
    const pane = panes.getById(paneId);
    if (!pane) return;
    if (pane.name === null || pane.name === autoTitledPanes.get(paneId)) {
      if (pane.name !== title) {
        panes.setName(paneId, title);
        autoTitledPanes.set(paneId, title);
        emitPaneUpdated(paneId);
      } else {
        autoTitledPanes.set(paneId, title);
      }
    }
    // Rename the tab too when this pane is its only one (the agent-tab shape)
    // and the tab still wears the bootstrap default or our previous title.
    const tab = tabs.getById(pane.tab_id);
    if (!tab || panes.listByTab(tab.id).length !== 1) return;
    // The one check that outranks everything else, restart included.
    if (tabs.isNameSticky(tab.id)) return;
    if (isBootstrapTabName(tab.name) || tab.name === autoTitledTabs.get(tab.id)) {
      if (tab.name !== title) {
        const updated = tabs.update(tab.id, { name: title });
        autoTitledTabs.set(tab.id, title);
        if (updated)
          deps.events.emit({ type: 'tab.updated', tab: decorateTab(deps.cache, deps.db, updated) });
      } else {
        autoTitledTabs.set(tab.id, title);
      }
    }
  };
  // Connected agent runners (`muxpad agent` processes living in panes),
  // keyed by pane. A connected runner owns its pane's session: chat sends
  // and stops relay to it instead of spawning per-turn `claude -p` workers,
  // and its turn lifecycle fans back out through chatClients.
  interface AgentRunnerConn {
    /**
     * How to reach this runner.
     *
     * A TRANSPORT rather than a WebSocket, because a runner on another machine
     * has none: its frames ride the host link, and `send` puts one on that
     * link instead of on a socket. `readyState` keeps the same meaning and the
     * same numbers, so every liveness check below is unchanged — there are
     * only six uses and all of them are send-or-readyState.
     *
     * A local runner passes its socket straight in; it already satisfies this.
     */
    ws: {
      readyState: number;
      send(data: string): void;
      /** Displacement closes the previous runner with 4001 (see below). */
      close(code?: number, reason?: string): void;
      /** A dead peer never completes the close handshake, so a displaced
       *  runner is force-terminated after a grace. For a relayed runner this
       *  tears down its stream on the host instead of a socket here. */
      terminate(): void;
    };
    sid: string | null;
    /** Which harness drives this pane (claude|codex|cursor); set at hello. */
    backend: string;
    /**
     * The build the runner reported at hello — the code it is ACTUALLY
     * executing, not the code this server runs. Compared against
     * {@link currentBuildId} to decide whether the pane is behind; see
     * runner-build.ts for why that is the question rather than "how old is
     * it". `null` until a hello arrives, and a hello without the field means
     * a runner predating it (stale by definition).
     */
    build: string | null;
    turnActive: boolean;
    /**
     * Questions awaiting the user, oldest first (Map preserves insertion
     * order), so a (re)connecting chat client can render one and the nav can
     * say `blocked`.
     *
     * PLURAL, because the runner's side is plural and always was: the backend
     * keeps its own `pendingQuestions` Map and `onConnected` re-emits EVERY
     * entry. Two producers feed it — the `ask_user` tool and the reversibility
     * gate's PreToolUse hook — and the hook is per tool call, so one assistant
     * message containing two gated actions blocks on two questions at once
     * with no `ask_user` involved at all.
     *
     * This used to be a single slot, and a second question silently evicted
     * the first. The first was then unanswerable — its card had been replaced,
     * its qid was gone from the server, and nothing re-announced it — while
     * the gate hook it belonged to sat on a 7-day timeout. Answering the
     * SECOND then cleared the slot and dropped the pane out of `blocked`, so a
     * pane frozen mid-tool-call rendered as plain idle in the nav.
     *
     * Only the FRONT entry is broadcast to chat clients (see the `question`
     * handler): the client holds one question card, so the queue is served one
     * at a time rather than clobbering itself. That keeps the whole repair on
     * this side of the wire — no new frame, no client change.
     */
    pendingQuestions: Map<string, AgentQuestion[]>;
    /**
     * Did the running turn produce a SPOKEN reply (a `speak` frame)?
     *
     * Only Chat mode can: `reply` is the one tool that emits those, and it is
     * registered in Chat mode alone. This is the flag that lets an Agent-mode
     * turn be given a voice at all — see the synthesis at `turn-done`.
     */
    spokeThisTurn: boolean;
    /**
     * The user pressed Stop on the running turn.
     *
     * Claude reports an interrupted turn as `turn-done ok:true` — it did stop
     * cleanly — so "ok" cannot tell the two apart, and the Agent-mode voice
     * synthesis would otherwise speak the scratchpad of a turn somebody
     * deliberately cut short. The written chat has guarded this for ages
     * (`needsReplyFallback`'s `interrupted` rule); this is the same guard on
     * the live path.
     */
    stoppedThisTurn: boolean;
    /** When that Stop was issued — see {@link markStopped}. */
    stoppedAt: number;
    /** Latest per-task subagent progress for mid-turn (re)connects. */
    subagents: Map<string, SubagentProgress>;
    /**
     * How many BACKGROUND SHELL COMMANDS are running — `Bash` calls the agent
     * backgrounded, which outlive the turn that started them.
     *
     * Held here for the same reason the roster is: a chat that connects or
     * reloads while one is running has no other way to learn about it, and
     * the runner only speaks when the number CHANGES.
     *
     * NOT subagents, and the UI must never say they are. A subagent is a
     * conversation with a pane, a transcript and a report; this is a process
     * with an exit code.
     */
    backgroundLive: number;
    /** The live set itself, so a (re)connecting client can LIST what is
     *  running rather than only count it. Empty whenever the count is 0. */
    backgroundCommands: { taskId: string; toolUseId?: string; description?: string }[];
    /**
     * When each roster entry's payload last CHANGED, by toolUseId. Not when a
     * frame last arrived — the 5s keepalive re-sends ghosts unchanged, so
     * arrival time cannot tell a live subagent from a dead one. Feeds
     * {@link reapStalledEntries} for runners too old to send `seenAt`.
     */
    subagentChangedAt: Map<string, number>;
    /**
     * Rows this server retired for stalling, and the payload they carried when
     * we did. A TOMBSTONE, and the reason the reaper terminates.
     *
     * Reaping alone is not enough: a keepalive-era runner re-announces its
     * whole roster every 5s and knows nothing about our decision, so a reaped
     * row reappears within one tick, gets re-reaped by the next sweep, and the
     * pane's count blinks between N and N+1 forever — spraying a bogus `done`
     * at every chat client each minute. Suppressing the re-announce is what
     * makes the reap stick.
     *
     * The tombstone is NOT permanent, and that is the whole safety argument for
     * reaping something that might be alive: it is lifted the moment the row
     * shows real progress (see {@link isMaterialProgress}), so a subagent that
     * was merely parked — a rate-limit hold, one enormous tool call — gets its
     * row back on its very next step rather than staying invisible.
     */
    subagentReaped: Map<string, SubagentProgress>;
    /** Rate limit for the roster-overflow warning (see MAX_PANE_SUBAGENTS). */
    lastOverflowWarnAt: number;
    /** Latest session status (model, context fill, model list) for hellos. */
    status: (RunnerFrame & { t: 'status' }) | null;
    /** When the last chat send was relayed — see the stop handler's gate. */
    lastSendAt: number;
    /**
     * When the last HUMAN message was relayed. Distinct from `lastSendAt`,
     * which any relay bumps: a cron fire is a relay but nobody is sitting
     * there. Provenance is read off the message itself (a cron fire carries
     * its marker), so it survives the durable queue and a server restart —
     * there is no in-memory flag to lose.
     *
     * Two consumers, both of which mean "is a human present?": the turn-done
     * push gate (an autonomous turn SHOULD push — you weren't watching) and
     * the cron `quiet_mins` policy (don't barge into a live conversation).
     */
    lastHumanSendAt: number;
    /**
     * The message that started the turn in flight was MACHINERY, not a person.
     *
     * It was `turnFromCron` and read only `parseCronMarker`, which is the
     * narrow version of a mistake `shared/src/spawn-delivery.ts` predicted in
     * writing: "every new injected message type after cron would have silently
     * read as human". By the time it was audited there were four — a cron
     * fire, a sub-chat's REPORT, a cron RESULT, a rebase briefing — plus the
     * durable-task continuation added two days before. All but the first were
     * treated as the user typing.
     *
     * The cost was not theoretical. `Build reading app for 4-year-old` went
     * bold overnight because two of its retired children reported in; their
     * parent was obliged to answer a message nobody had sent, and the owner
     * was pulled into a sub-chat that is supposed to be its parent's business:
     * "the whole idea is that they do not bother me".
     *
     * One predicate now, `isMachineMessage`, read off the message itself so it
     * survives the durable queue and a restart — there is no in-memory flag to
     * lose. See the push gate and the unread gate below for what it buys.
     */
    turnFromMachine: boolean;
    /**
     * When this pane's last EXPLICIT `notify` push actually went out (held and
     * dropped calls don't count — they spent none of the user's attention).
     *
     * Two readers, and the second is the point: the rate limiter, and the
     * turn-done push, which stands down when an explicit notification just
     * fired. Without that, an agent that buzzes "staging deploy failed" and
     * then ends its turn eight seconds later buzzes the phone twice, the second
     * time with the strictly less useful "finished its turn" — which is exactly
     * how a notification channel earns itself a mute.
     */
    lastExplicitNotifyAt: number;
    /**
     * The message we last relayed and whose turn has NOT started yet.
     *
     * A CORRELATION IDENTIFIER, and the only one available. Chat frames are a
     * flat per-pane stream with no send id on them, so a client with two
     * requests in flight — the voice layer, which can now have a task running
     * and another queued behind it — cannot tell whose answer a `speak` is. It
     * used to guess "the first turn-start after my send", which silently
     * mis-attributes the moment anyone ELSE sends into the same pane (the user
     * typing, a cron, a wakeup): the guess binds the typed turn to the voice
     * request and speaks the wrong answer to the wrong question.
     *
     * Stamped onto the `turn-start` broadcast and CONSUMED there, so a turn
     * that no send started — a cron fire inside the SDK session, a wakeup —
     * carries no text and is correctly attributed to nobody.
     *
     * SINGLE USE, AND CLEARED BY EVERY PATH THAT ENDS THE SEND IT NAMES —
     * not just by the turn-start that consumes it. It used to be cleared ONLY
     * on consumption, which left it standing whenever a relayed send died
     * before its turn began: a Stop that cancels a runner-queued send makes the
     * runner emit a bare `turn-done` with no preceding `turn-start`, and the
     * stamp survived it. The next AUTONOMOUS turn — a cron, a wakeup — then
     * broadcast a `turn-start` wearing a dead send's text, and a voice client
     * bound its still-waiting task to the cron's turn and spoke the cron's
     * output as the answer to the user's question. That is the exact failure
     * the stamp exists to prevent, so clearing it is part of the invariant:
     * a stamp names a send that can still start a turn, or it is null.
     *
     * Why the text and not the queue row id: the id would be a better
     * correlation key, but it is also one the client cannot always have — a
     * send on the idle fast path never becomes a queue row, so it has no id to
     * match on. The text is the one field both ends hold in every case.
     */
    pendingSendText: string | null;
    /** Did the send named by {@link pendingSendText} come off the QUEUE?
     *  Only for the abandonment log in `markStopped` — a drained message is
     *  gone from the queue by the time its turn starts, so if that turn dies
     *  at once there is nothing left anywhere that says what it was. */
    lastSendWasQueued: boolean;
    /** Full disconnect cleanup (registry, DB writer/status, cache, parked turn).
     *  Exposed so non-OPEN zombie drops (sweep, drainQueue) run the exact same
     *  teardown path as a socket close rather than deleting the map entry and
     *  muting the late close handler. */
    teardown: () => void;
  }
  /**
   * The question a chat client should be showing: the oldest unanswered one,
   * which is the only one {@link AgentRunnerConn.pendingQuestions} ever
   * broadcasts. One reader per surface (the live `question` bcast and the
   * `session` snapshot) must agree, or a reload swaps the card out from under
   * the user for a question they haven't got to yet.
   */
  const frontQuestion = (
    conn: AgentRunnerConn | undefined,
  ): { qid: string; questions: AgentQuestion[] } | null => {
    const first = conn?.pendingQuestions.entries().next();
    if (!first || first.done) return null;
    return { qid: first.value[0], questions: first.value[1] };
  };
  // Was this typed by a person? One predicate, shared by both relay paths.
  //
  // NOT `parseCronMarker(text) === null`, which is what this was. The question
  // is "is a PERSON typing", and cron stopped being the only thing muxpad
  // injects the moment the join landed: a batch of sub-chat reports arriving
  // would have read as the user's own keystrokes, which suppresses the push for
  // the very turn they are waiting on and defers a due cron behind `quiet_mins`.
  // `isMachineMessage` owns the list so the next injected type cannot miss it.
  const isHumanMessage = (text: string) => !isMachineMessage(text);
  const agentRunners = new Map<string, AgentRunnerConn>();
  /**
   * The tree changed — a chat retired, was deleted, or moved under another.
   * Every open question is routed again (chat/question-route.ts
   * `reconcileRoutes`): a card shown in a chat that just left the live view,
   * or that is no longer this worker's root, moves to the one that is.
   */
  const reconcileQuestionRoutes = () => {
    const open: Array<{ asker: string; qid: string; questions: AgentQuestion[] }> = [];
    for (const [asker, c] of agentRunners) {
      const front = frontQuestion(c);
      if (front) open.push({ asker, qid: front.qid, questions: front.questions });
    }
    if (open.length === 0 && questionRoutes.all().length === 0) return;
    reconcileRoutes(open, {
      lookup: routeLookup,
      routes: questionRoutes,
      describe: describeAsker,
      send: bcastToPane,
    });
  };
  deps.events.subscribe((e) => {
    if (
      e.type === 'tab.updated' ||
      e.type === 'tab.removed' ||
      e.type === 'pane.added' ||
      e.type === 'pane.removed'
    )
      reconcileQuestionRoutes();
  });
  /**
   * TURN ENDS WAITING TO SEE WHETHER THE RUNNER COMES BACK.
   *
   * A socket that dies mid-turn tells us the turn did not reach its own end;
   * it does not tell us whether the WORK did. The runner retries every 2 s, so
   * the pane's own next move is the evidence — see the teardown for the two
   * cases and what each one costs when guessed wrong.
   *
   * Keyed by pane: a replacement runner for the same pane is exactly the
   * answer this is waiting for, and there is only ever one in flight.
   */
  const partedTurns = new Map<
    string,
    { timer: ReturnType<typeof setTimeout>; sid: string | null; backend: string }
  >();

  /**
   * How long to wait for a reconnect before calling a cut-off turn a crash.
   *
   * The runner's own retry is 2 s (agent-runner/index.ts), and a ws blip
   * resolves in one or two of those. Long enough to cover a slow one; short
   * enough that a genuine death is reported while anybody still cares, and far
   * inside the respawn sweep's 135 s to its give-up — which is the OTHER,
   * stronger path to the same verdict (`onRunnerDead`).
   */
  const RECONNECT_GRACE_MS = deps.reconnectGraceMs ?? 20_000;

  /** Hold this pane's cut-off turn end; `fatal` if nothing comes back. */
  function parkTurnEnd(paneId: string, sid: string | null, backend: string): void {
    clearTimeout(partedTurns.get(paneId)?.timer);
    const timer = setTimeout(() => {
      partedTurns.delete(paneId);
      // Review R3 (F6): the parked turn held its owner's slot under the
      // running-turn limit; it is over now, so queued work elsewhere may go.
      drainOthers(paneId);
      // Nothing came back. The turn is over and it did not finish — which is
      // what `fatal` says, and what the retirement settle, the crashed mark on
      // the card and `holdOpen` all already handle.
      deps.events.emit({ type: 'agent_turn', pane_id: paneId, phase: 'fatal', sid, backend });
    }, RECONNECT_GRACE_MS);
    // Never hold the process open for a socket that is not coming back.
    timer.unref?.();
    partedTurns.set(paneId, { timer, sid, backend });
  }

  /**
   * A runner for this pane said hello — settle its parked turn end.
   *
   * `stillMidTurn` is the whole question. Back mid-turn means the turn NEVER
   * ENDED: the parked end is dropped and the caller must not emit a duplicate
   * `start` either, or the bus sees two starts for one turn. Back idle means
   * it ended while we were not looking, and badly.
   *
   * Returns whether a parked end was resolved by a mid-turn return, which is
   * the caller's signal to stay quiet.
   */
  function resumeParkedTurn(paneId: string, stillMidTurn: boolean): boolean {
    const parked = partedTurns.get(paneId);
    if (!parked) return false;
    clearTimeout(parked.timer);
    partedTurns.delete(paneId);
    if (stillMidTurn) return true;
    queueMicrotask(() => drainOthers(paneId)); // its slot is free (R3, F6)
    deps.events.emit({
      type: 'agent_turn',
      pane_id: paneId,
      phase: 'fatal',
      sid: parked.sid,
      backend: parked.backend,
    });
    return false;
  }
  /**
   * Is this pane's runner executing a different build from the one the server
   * would start for it now? (runner-build.ts has the definition and the
   * reasoning about what it deliberately is NOT.)
   *
   * False for a pane with NO runner — nothing is running the wrong code, and
   * "this chat has no agent" is a sentence the empty state already says
   * better. Only an attached runner can be behind.
   */
  /**
   * A Stop was issued. Both doors go through here — the chat socket's and
   * `agentBridge.stop` (the CLI, a cron, a supervisor) — because the thing it
   * guards, the Agent-mode voice synthesis, cannot tell them apart and must
   * not read out the working-out of a turn somebody cut short.
   *
   * `stoppedAt` exists for the race: a Stop can be sent BEFORE the runner's
   * `turn-start` arrives (a send relayed, stopped a beat later), and turn-start
   * clearing the flag unconditionally erased it. See the clear site.
   */
  const markStopped = (paneId: string, conn: AgentRunnerConn): void => {
    conn.stoppedThisTurn = true;
    conn.stoppedAt = Date.now();
    // ─── WHAT THE STOP TOOK WITH IT ────────────────────────────────────────
    //
    // A Stop inside the relay window kills a send that never produced a
    // single frame, and for a message that came off the QUEUE that is the last
    // copy: `drainQueue` removes the row before the turn starts, and the
    // backend's stop empties its own pending list. The transcript keeps the
    // prompt, but nothing in the chat, the log or the queue says the turn that
    // was carrying it died 400ms old — which is exactly how a 2.4KB
    // instruction to a remote chat vanished with the chat reading idle and
    // everyone assuming it had been ignored.
    //
    // This does not try to decide whether the Stop MEANT that message: a
    // person who sends and stops a beat later is a supported pattern, and
    // re-queueing it would re-run something they just cancelled. It only
    // refuses to let it go unrecorded.
    const sinceSend = Date.now() - conn.lastSendAt;
    if (conn.pendingSendText && sinceSend < STOP_ABANDON_WINDOW_MS) {
      const head = conn.pendingSendText.replace(/\s+/g, ' ').slice(0, 140);
      console.warn(
        `[agent] pane ${paneId}: a Stop ${sinceSend}ms after the send abandoned ${
          conn.lastSendWasQueued ? 'a QUEUED message (no copy left in the queue)' : 'a direct send'
        } before its turn produced anything — "${head}${conn.pendingSendText.length > 140 ? '…' : ''}"`,
      );
    }
  };
  const staleRunner = (paneId: string): boolean => {
    const conn = agentRunners.get(paneId);
    return conn ? runnerIsStale(conn.build ?? undefined) : false;
  };
  /**
   * Publish the pane's subagent count to the cache — the number `GET /api/panes`
   * renders as `agents:` and `getStatus` reads as "working".
   *
   * DERIVED, never independently maintained: it is always the REGISTERED
   * runner's roster size, and zero when no runner owns the pane. That
   * one-liner is the whole point — the count used to be written from the
   * `subagent` frame handler and cleared only from teardown, which gave it a
   * lifecycle of its own. Teardown is deliberately muted for a DISPLACED
   * runner (a replaced socket must not detach its successor), so a runner that
   * was replaced rather than closed left its count standing with nothing alive
   * that could ever retire it: the pane rendered a dead process's subagents
   * forever and read `working` for good — a spinner with no way back.
   */
  const syncSubagentCount = (paneId: string): void => {
    deps.cache.setSubagentCount(paneId, agentRunners.get(paneId)?.subagents.size ?? 0);
  };
  /**
   * The bus edge for an OPTIMISTIC turn start — the moment the server relays a
   * send and claims `turnActive` before the runner's own `turn-start` echoes
   * back. Without it that round trip is dark to every subscriber: `turn_active`
   * reads true, `busy` reads false, and no `agent_turn` fires (D14). The
   * runner's real turn-start emits a second `start` a beat later; `start` is
   * idempotent for every consumer (a waiter is already waiting, the Archiver
   * dedupes by sid), so a duplicate is strictly better than a gap.
   */
  const emitOptimisticTurnStart = (paneId: string, queueId?: string): void => {
    const conn = agentRunners.get(paneId);
    if (!conn) return;
    // Mirror the optimism into the PERSISTED turn state too. The runner's real
    // `turn-start` sets this, but it's a round trip away, and readers of the
    // row — PaneWebSwitch, `muxpad agent list`, conversionRefusal's mid-turn
    // guard — would meanwhile see 'idle' for a turn that has already been
    // relayed. Same D14 lesson as the cache/bus mirroring above: the three
    // views of "is it running" must not disagree for the length of a round
    // trip. Idempotent; the runner's turn-start writes the same value.
    agents.setStatus(paneId, 'running');
    deps.events.emit({
      type: 'agent_turn',
      pane_id: paneId,
      phase: 'start',
      sid: conn.sid,
      backend: conn.backend,
      ...(queueId ? { queue_id: queueId } : {}),
    });
  };
  const sendToRunner = (paneId: string, frame: ServerFrame): boolean => {
    const r = agentRunners.get(paneId);
    if (!r || r.ws.readyState !== WebSocket.OPEN) return false;
    r.ws.send(JSON.stringify(frame));
    return true;
  };
  // Bind the HTTP route layer's late-bound relay (POST /agent-sessions/
  // :paneId/send) to the live registry. Runner-owned panes only — the
  // headless-spawn path with its guard cascade stays chat-socket-only.
  if (deps.agentBridge) {
    // Route external HTTP sends through the same queue path as chat: a message
    // that can't run right now is persisted and drained later, never dropped.
    deps.agentBridge.send = (paneId, text) => {
      const r = submitSend(paneId, text);
      return r.status === 'rejected'
        ? { ok: false, reason: r.reason ?? 'could not send' }
        : { ok: true, queued: r.status === 'queued' };
    };
    // Real turn state for the HTTP layer (`agent wait`): the registry's
    // turnActive, not pty-output `busy`.
    deps.agentBridge.turnActive = (paneId) => agentRunners.get(paneId)?.turnActive ?? null;
    deps.agentBridge.backgroundLive = (paneId) => agentRunners.get(paneId)?.backgroundLive ?? 0;
    // Mode switches from PATCH /api/panes/:id reach the live runner here.
    // False just means "no runner right now" — the row + startup_cmd already
    // carry the mode, so the next respawn is correct either way.
    deps.agentBridge.setMode = (paneId, mode) => sendToRunner(paneId, { t: 'mode', mode });
    // The UNWRAPPED queue answer, for the cron scheduler's run history. Same
    // single injection path as `send` above — it just doesn't flatten
    // 'sent'/'queued' into one boolean, because a run log that can't tell "it
    // ran" from "it's waiting behind a turn" is most of the way back to the
    // silent failure this whole thing exists to escape.
    deps.agentBridge.submitSend = (paneId, text) => submitSend(paneId, text);
    // Registry reads the cron policies key on. All null/false with no runner
    // connected, which every caller treats as "unknown → don't block on it".
    deps.agentBridge.contextPct = (paneId) =>
      agentRunners.get(paneId)?.status?.context?.pct ?? null;
    deps.agentBridge.lastSendAt = (paneId) => {
      const conn = agentRunners.get(paneId);
      // The HUMAN send, not any relay: a cron's own fire must not count as
      // "the user is right here", or a 5-minute cron with quiet_mins set would
      // defer itself forever. 0 is the never-sent sentinel — report it as
      // "unknown", not as 1970.
      return conn && conn.lastHumanSendAt > 0 ? conn.lastHumanSendAt : null;
    };
    // A /compact is a paid turn: over a cap it does not start (R1, A5), and
    // it takes a running-turn slot like a send (R3, F6).
    deps.agentBridge.slash = (paneId, cmd) => {
      if (slashRefusal(paneId, cmd)) return false;
      if (!sendToRunner(paneId, { t: 'slash', cmd })) return false;
      reserveSlashTurn(paneId, cmd);
      return true;
    };
    /**
     * STOP A TURN FROM OUTSIDE THE BROWSER.
     *
     * The same `{ t: 'stop' }` the chat composer's Stop button relays, reached
     * over HTTP instead of over a chat socket — because until this existed
     * there was NO way to interrupt a wedged chat-mode turn except opening the
     * UI. `muxpad pane send <id> --key=esc` reports success and does nothing
     * here: it types Escape into the PTY, and a chat-mode pane's turn is owned
     * by the runner, not by whatever the terminal face happens to be showing.
     *
     * That gap is a stall vector, not an inconvenience. A tool call into a dead
     * browser broker never times out, so an orchestrated sub-chat can sit in
     * `working` indefinitely with its parent waiting on it and no mechanism —
     * CLI, cron or supervisor — able to break the deadlock from the outside.
     *
     * Mirrors the socket's own relay rule: a turn that is active OR a send
     * relayed in the last 15s (turnActive lags a fresh send by a round trip).
     * `false` means "nothing was running", which the caller reports as such
     * rather than as a failure.
     */
    deps.agentBridge.stop = (paneId) => {
      const conn = agentRunners.get(paneId);
      if (!conn) return false;
      const sendInFlight = Date.now() - conn.lastSendAt < 15_000;
      if (!conn.turnActive && !sendInFlight) return false;
      // markStopped FIRST: it reads the stamp to say what the Stop abandoned,
      // and the clear below is what destroys the last copy of a drained one.
      markStopped(paneId, conn);
      // A Stop ABANDONS the relayed send, exactly as the socket path does —
      // leaving the stamp on would let the next autonomous turn wear it.
      conn.pendingSendText = null;
      // (…and it is a Stop like any other. This path — `muxpad agent stop`, a
      // cron, a supervisor — did not set the flag, so the Agent-mode voice
      // synthesis used to read out the scratchpad of a turn somebody stopped
      // from the CLI. One rule, both doors.)
      return sendToRunner(paneId, { t: 'stop' });
    };
    deps.agentBridge.blocked = (paneId) =>
      (agentRunners.get(paneId)?.pendingQuestions.size ?? 0) > 0;
  }

  // -------------------------------------------------------------------------
  // Dead-runner supervision. The runner is a node process typed into the
  // pane's shell; when it dies the shell prompt returns, the pty stays alive,
  // and ptyd sees nothing wrong — but the pane's chat face would say "agent
  // is reconnecting" forever. Sweep the runner-owned panes (startup_cmd is
  // the durable marker): no registered runner AND no agent-runner process in
  // the pty foreground ⇒ the process is dead. Respawn by bouncing the pane —
  // killPane + ensurePane retypes the startup_cmd, whose `--resume <sid>`
  // brings the same session back from disk. Bounded: a cooldown between
  // attempts (a booting runner takes seconds to register) and a give-up cap
  // so a crash-looping runner (broken build, bad model) converges to a
  // visible "agent exited" instead of an infinite kill/spawn loop. A runner
  // that registers (hello) AND then stays up for the probation window resets
  // its pane's record.
  //
  // Probation, not the bare hello, is what makes the cap bite. A runner whose
  // session can't start (`--resume` of a sid the harness no longer has) still
  // connects and says hello before it dies a second later — clearing the record
  // there re-armed the counter on every cycle, so a pane crash-looped on the
  // sweep interval forever, attempts stuck at 1. Recovery means STAYING alive.
  // The four rails (sweep/cooldown/cap/probation) live in respawn-policy.ts —
  // shared verbatim with the serve supervisor, so tuning one can't silently
  // diverge from the other. Only the liveness PROBE differs between them.
  //
  // A resume against a session id the harness can't find is not a transient
  // crash — retrying the same command is guaranteed to fail identically. The
  // sweep drops `--resume` once and brings the pane back as a fresh session in
  // the same cwd instead of burning the attempt budget on a certainty.
  const DEAD_SESSION_RE = /No conversation found with session ID/i;
  interface RespawnState {
    attempts: number;
    lastAt: number;
    gaveUp: boolean;
    /** Last fatal frame from this pane's runner (cleared once acted on). */
    fatal?: string | undefined;
    /** We already dropped a dead `--resume` from this pane's startup_cmd. */
    healed?: boolean;
  }
  const respawns = new Map<string, RespawnState>();
  // Pending "the runner survived probation" timers, keyed by pane.
  const probation = new Map<string, ReturnType<typeof setTimeout>>();
  const clearProbation = (paneId: string) => {
    const t = probation.get(paneId);
    if (t) {
      clearTimeout(t);
      probation.delete(paneId);
    }
  };
  const armProbation = (paneId: string) => {
    clearProbation(paneId);
    const t = setTimeout(() => {
      probation.delete(paneId);
      respawns.delete(paneId);
    }, RESPAWN_PROBATION_MS);
    t.unref?.();
    probation.set(paneId, t);
  };
  // `respawn`, NOT a bare `muxpad agent`. This said "rerun `muxpad agent` from
  // the pane's terminal face", and on a pane that still carries `--resume` in
  // its startup_cmd — which a dead pane does — that is advice to mint a SECOND
  // session and strand the conversation the pane is there to hold. `respawn`
  // replays the pane's own startup command, `--resume` and all, so it restarts
  // the session instead of competing with it. scripts/muxpad's guard refuses
  // the bare form and names this same command; the two have to agree.
  const agentExitedMessage = (paneId: string) =>
    `agent exited — automatic restarts failed; see ~/.muxpad/agent-logs/${paneId}.log, then run \`muxpad agent respawn ${paneId}\``;
  // Single-flight: a slow ptyd must not stack overlapping sweeps.
  let sweepInFlight = false;
  /**
   * Give this pane a process. Shared by the DEAD path and the PARKED one.
   *
   * Extracted so the two can differ in everything that matters — what the
   * reader is told, and whether an attempt is spent — while the act of starting
   * a process stays one piece of code. They used to be the same path, which is
   * why reviving a parked chat announced "agent process died".
   */
  const spawnAgentPane = async (paneId: string): Promise<void> => {
    try {
      try {
        // Routed: a respawn must kill the pty on the machine that has it.
        await lifecycle().killPane(paneId);
      } catch {
        // pane not in ptyd (reboot-orphaned, or parked) — ensurePane spawns it
      }
      // Both probes awaited RPCs. Deletion, archival, or conversion in that gap
      // revokes our ownership; never resurrect their stale row. This also picks
      // up a resume repair or move made during the wait.
      const fresh = panes.getById(paneId);
      if (
        !fresh ||
        fresh.kind !== 'shell' ||
        !fresh.startup_cmd?.startsWith('muxpad agent') ||
        tabs.clockRow(fresh.tab_id)?.retired_at !== null
      )
        return;
      const workspaceId = tabs.getWorkspaceId(fresh.tab_id);
      await lifecycle().ensurePane({
        id: fresh.id,
        shell: fresh.shell ?? process.env.SHELL ?? '/bin/zsh',
        startup_cmd: fresh.startup_cmd,
        cwd: safeCwd(fresh.cwd),
        env: withPaneKey(fresh.env, fresh.id),
        tab_id: fresh.tab_id,
        ...(workspaceId !== undefined ? { workspace_id: workspaceId } : {}),
      });
    } catch {
      // ptyd unreachable — for the dead path the attempt is spent and the next
      // sweep retries after the cooldown; for a revival the next sweep simply
      // tries again, since nothing was counted.
    }
  };

  const sweepDeadRunners = async () => {
    if (sweepInFlight) return;
    sweepInFlight = true;
    try {
      // ─── WHAT THE SWEEP IS ALLOWED TO SEE ────────────────────────────────
      // `listAgentPanes` answers "which panes need a process" from the DB
      // alone: a turn in flight, or queued work. That is the right question for
      // the lazy-start policy — it is what stopped the sweep resurrecting every
      // chat ever created (103 live panes on this machine) — and it is BLIND to
      // the one thing the DB cannot know: somebody has this chat OPEN.
      //
      // An idle chat with a dead runner and a reader watching it is precisely
      // the case the sweep exists for. Nothing is in flight and nothing is
      // queued, so the DB says "needs no process"; the reader types, and the
      // only signal they get is silence. ws-respawn's control case asserts the
      // opposite ("the sweep must act on it — otherwise the test below proves
      // nothing") and it was failing.
      //
      // So the set is the UNION: panes the DB says need a process, plus panes a
      // live chat client is attached to. The second half costs nothing — it is
      // an in-memory map this module already maintains for broadcast — and it
      // cannot reintroduce the resurrection bug, because an unattended chat has
      // no client by definition.
      const agentPanes = (() => {
        const byDb = panes.listAgentPanes();
        const have = new Set(byDb.map((p) => p.id));
        const watched: typeof byDb = [];
        for (const paneId of chatClients.keys()) {
          if (have.has(paneId)) continue;
          const p = panes.getById(paneId);
          // Same two gates the query applies, re-asserted here rather than
          // assumed: runner-owned, and not in a retired tab.
          if (!p || !p.startup_cmd?.startsWith('muxpad agent')) continue;
          // Read the column, not the shaped row: TabStore.getById returns the
          // wire `Tab`, which does not carry `retired_at`.
          const retired = deps.db
            .prepare('SELECT retired_at FROM tabs WHERE id = ?')
            .get(p.tab_id) as { retired_at: number | null } | undefined;
          if (!retired || retired.retired_at != null) continue;
          watched.push(p);
        }
        return [...byDb, ...watched];
      })();
      // Prune records of panes that are gone or no longer runner-owned.
      const liveIds = new Set(agentPanes.map((p) => p.id));
      for (const id of respawns.keys()) if (!liveIds.has(id)) respawns.delete(id);
      for (const pane of agentPanes) {
        const registered = agentRunners.get(pane.id);
        if (registered) {
          // A SKIP IS INVISIBLE UNTIL IT IS WRONG. The sweep is the only thing
          // that can rescue a pane with undelivered work, and "a runner is
          // registered" is the branch that silently retires that rescue — for
          // a zombie socket it is wrong and nothing anywhere says so. One line,
          // only when there is work waiting, so a healthy install prints
          // nothing.
          const waiting = queue.count(pane.id);
          if (waiting > 0 && registered.ws.readyState !== WebSocket.OPEN) {
            console.warn(
              `[agent] pane ${pane.id}: ${waiting} message(s) queued behind a runner registration whose socket is ${registered.ws.readyState} — dropping it`,
            );
            registered.teardown();
            try {
              registered.ws.terminate();
            } catch {
              // already gone
            }
          } else if (waiting > 0 && registered.turnActive) {
            // ── A REGISTRATION IS NOT A HEARTBEAT ──────────────────────────
            //
            // This warned and continued, which for a LOCAL runner is right:
            // the socket closing is what tells us it died, and until then a
            // long turn is just a long turn.
            //
            // A REMOTE pane has no such guarantee. Its runner's websocket is
            // proxied through the host link, so when the process on the other
            // machine dies no FIN reaches this side — the registration
            // survives with `readyState === OPEN` and `turnActive` stuck true.
            // The branch above only catches a socket that is NOT open, so the
            // zombie fell through here and was skipped every twenty seconds,
            // for ever. Measured: 146 identical warnings for one chat, each
            // reading `a turn that has been active since
            // 1970-01-01T00:00:00.000Z` — the epoch being the second tell,
            // since `lastSendAt` is 0 when no send of ours started that turn.
            // The reader's message sat queued the whole time and the chat
            // looked idle. "What's with Funnel analysis, it's stuck."
            //
            // So past a threshold we stop believing the registration and go
            // and LOOK. It is not a turn timeout — turns here legitimately run
            // for an hour — it is the point at which a pty probe is cheaper
            // than being wrong, and the probe is what decides, never the clock.
            const since = registered.lastSendAt || 0;
            if (Date.now() - since < STUCK_TURN_PROBE_MS) {
              console.warn(
                `[agent] pane ${pane.id}: ${waiting} message(s) queued behind a turn that has been active since ${new Date(since).toISOString()}`,
              );
              continue;
            }
            let runnerGone: boolean;
            try {
              const livePty = await lifecycle().hasPane(pane.id);
              const fg = livePty ? await lifecycle().getForegroundCommand(pane.id) : null;
              // No pty, or a pty whose foreground is no longer the runner.
              runnerGone = !livePty || !fg?.includes('agent-runner');
            } catch {
              // Liveness UNKNOWN (ptyd unreachable) is not death — the same
              // distinction the dead-runner path below is careful about.
              continue;
            }
            if (!runnerGone) {
              console.warn(
                `[agent] pane ${pane.id}: ${waiting} message(s) queued behind a turn that has been active since ${new Date(since).toISOString()}`,
              );
              continue;
            }
            console.warn(
              `[agent] pane ${pane.id}: runner is gone but its registration is still OPEN (${waiting} message(s) queued) — dropping it and respawning`,
            );
            registered.teardown();
            try {
              registered.ws.terminate();
            } catch {
              // already gone
            }
          } else {
            continue;
          }
        }
        // A PENDING agent ('muxpad agent --pick') has no session/runner to
        // supervise — it idles waiting for the user to pick a harness. It never
        // registers, so the fg probe is its only guard; skip it outright rather
        // than rely on that string match (a flaky probe would wrongly respawn a
        // pane whose only "fault" is waiting to be picked).
        if (pane.startup_cmd === 'muxpad agent --pick') continue;
        // A just-created pane may not have typed its startup command yet —
        // the foreground probe would misread the bare shell as a dead
        // runner and bounce a healthy boot.
        if (Date.now() - pane.created_at < RESPAWN_STARTUP_GRACE_MS) continue;
        const st = respawns.get(pane.id) ?? { attempts: 0, lastAt: 0, gaveUp: false };
        if (st.gaveUp) continue;
        if (Date.now() - st.lastAt < RESPAWN_COOLDOWN_MS) continue;
        // Foreground probe: a live-but-disconnected runner (ws blip mid-
        // reconnect) still owns the pty foreground — leave it alone, it
        // re-registers on its own. Only a shell prompt (or a pane ptyd
        // doesn't even have) is a dead runner.
        //
        // A THROW IS NOT DEATH. `getForegroundCommand` only rejects when the
        // ptyd socket isn't OPEN (see PtydClient.call) — an unknown pane
        // RESOLVES with `cmd: null`. So a rejection means LIVENESS UNKNOWN,
        // and judging it "dead" would let a multi-minute ptyd outage burn
        // every agent pane's whole attempt budget, mark healthy panes dead
        // and — worse — permanently clear their durable send queues. Skip the
        // pane entirely: no attempt spent, no cooldown anchor moved, retried
        // on the next sweep once ptyd is back. Same distinction the serve
        // supervisor makes with `hasPane`.
        // ─── IS THERE A PTY AT ALL? ASK, DO NOT INFER FROM A STRING ─────────
        // The foreground command is a CACHED value in ptyd's PaneManager and it
        // outlives the runtime it describes. Measured on this install, ptyd up
        // 18 days:
        //
        //   stuck pane  hasPane=false  fg="node …/agent-runner/index.js --mode chat"
        //   live pane   hasPane=true   fg="node …/agent-runner/index.js --resume …"
        //
        // Identical answers to the only question the sweep was asking. So it
        // read `agent-runner`, concluded "live but disconnected — it
        // re-registers on its own", and continued. Every twenty seconds. For a
        // day.
        //
        // What that cost: 25 messages undelivered across 8 sub-chats, the
        // oldest 25 hours old, each pinning its worker in the live rail
        // (`stillWorking` counts queued work) while the chat read `idle`. The
        // rescue path existed the whole time and was never reached.
        //
        // `hasPane` is the authoritative question — it is what the scrollback
        // route uses to say "pane has no live pty" — and a THROW still means
        // liveness UNKNOWN, which is the one distinction this sweep must never
        // get wrong: a ptyd outage spending every pane's attempt budget is the
        // bug the comments above were written for.
        let live: boolean;
        try {
          live = await lifecycle().hasPane(pane.id);
        } catch {
          continue;
        }
        if (live) {
          // There IS a pty, so the foreground means something again: a runner
          // that owns it is mid-reconnect and must not be bounced.
          let fg: string | null = null;
          try {
            fg = await lifecycle().getForegroundCommand(pane.id);
          } catch {
            continue;
          }
          if (fg?.includes('agent-runner')) continue;
        }
        // ── The runner really is gone. Only NOW may we change anything. ──
        //
        // Resume-time repair, and it runs BEFORE the dead-session heal below on
        // purpose. Both handle "the resume target is no good", but they are not
        // equal outcomes: recovering the pane's most recent sid that still has a
        // transcript brings the conversation BACK, while stripping `--resume`
        // starts an empty one. Recovery wins whenever it is available — and when
        // it fires, the old fatal diagnosis no longer describes the new target,
        // so it is cleared rather than left to strip a resume we just fixed.
        const repaired = repairPaneResume(deps.db, pane.id);
        if (repaired) {
          st.fatal = undefined;
          st.attempts = 0;
          respawns.set(pane.id, st);
          announceRepairs([repaired], 'respawn');
          // The repair rewrote startup_cmd; the ensurePane below already
          // re-reads the row rather than typing this loop's stale copy.
        }
        //
        // Dead-session self-heal: the runner told us (fatal) that its resume
        // target is gone from the harness's store — a bridged session, a
        // pruned transcript, a sid that never got a message. Strip `--resume`
        // so the respawn lands a NEW session in the same cwd/backend/model,
        // and let it use the normal attempt budget from there. The old sid
        // stays in the agent session's lineage; nothing is deleted.
        //
        // This block sits BELOW the fg probe on purpose. Above it, a ptyd
        // outage — the case the probe's `continue` exists to survive — still
        // rewrote startup_cmd, threw the resume target away for good and
        // shouted a notice at every open chat client, all for a pane whose
        // liveness we had just decided we could not judge.
        const deadSid = st.fatal !== undefined && DEAD_SESSION_RE.test(st.fatal);
        if (deadSid && !st.healed) {
          const cmd = pane.startup_cmd ?? '';
          const fresh = cmd.replace(/\s--resume\s+[A-Za-z0-9._-]+/, '');
          if (fresh !== cmd) {
            // Clear the fatal only when we ACT on it. Clearing unconditionally
            // (as this used to) forgot the diagnosis on a command with no
            // `--resume` to strip, so a later respawn that did grow one would
            // never be healed.
            st.fatal = undefined;
            st.healed = true;
            st.attempts = 0;
            respawns.set(pane.id, st);
            panes.setStartupCmd(pane.id, fresh);
            emitPaneUpdated(pane.id);
            bcastToPane(pane.id, {
              t: 'notice',
              message:
                'previous session not found on disk — starting a fresh one in the same folder…',
            });
          }
        }
        // ─── PARKED IS NOT DEAD ────────────────────────────────────────
        // muxpad stopped this one on purpose (agent-park.ts) and something now
        // wants it: a queued send, or somebody opening the chat. That is a
        // REVIVAL, and it must not borrow the death path's two behaviours —
        // telling the reader "agent process died", and spending one of the
        // three attempts that exist to stop a genuinely broken command looping.
        //
        // `unpark` answers "was it parked" and clears the flag in one statement,
        // so this cannot fire twice for one waking.
        if (panes.unpark(pane.id)) {
          emitPaneTabUpdated(pane.id);
          bcastToPane(pane.id, { t: 'notice', message: 'waking this chat…' });
          emitPaneUpdated(pane.id);
          await spawnAgentPane(pane.id);
          continue;
        }
        st.lastAt = Date.now();
        st.attempts += 1;
        respawns.set(pane.id, st);
        if (st.attempts > RESPAWN_MAX_ATTEMPTS) {
          st.gaveUp = true;
          // The pane is DEAD, not idle. Surface it in the nav (a × in the
          // status rail) instead of leaving a corpse that merely looks quiet.
          deps.cache.setDead(pane.id, true);
          bcastToPane(pane.id, { t: 'error', message: agentExitedMessage(pane.id) });
          // The agent is dead for good — drop its orphaned queue so the pending
          // bubbles don't linger, and a much-later hand-restart (a fresh session)
          // doesn't suddenly flood them all in. New sends are already rejected.
          // Read the rows BEFORE wiping them: a worker's report may be
          // sitting in there, already stamped delivered, and the stamp has to
          // be taken back or the result is lost (see `onQueueDropped`).
          const dropped = queue.list(pane.id).map((row) => row.id);
          if (queue.clear(pane.id) > 0) {
            broadcastQueue(pane.id);
            deps.onQueueDropped?.(dropped);
          }
          // …AND ITS TAB'S LIFECYCLE ENDS TOO, if it is a sub-chat. This is the
          // only place that knows a runner is gone FOR GOOD rather than for the
          // moment, and until it said so the tab kept `retired_at IS NULL` for
          // ever: three workers killed by the ptyd bug sat in the sidebar for
          // hours reading exactly like running ones. Everything the tab
          // lifecycle hangs off — retirement, the spawn report, the round —
          // fires at TURN-END, and a dead runner never reaches one.
          //
          // The POLICY (single-pane sub-chats report crashes; pins keep rows)
          // is tab-retire.ts's; this is the one line of fact. Same
          // separation as the queue clear above, and the same reason cron's
          // keep-list is not re-derived here.
          deps.onRunnerDead?.(pane.id);
          continue;
        }
        bcastToPane(pane.id, {
          t: 'notice',
          message: `agent process died — restarting (attempt ${st.attempts}/${RESPAWN_MAX_ATTEMPTS})…`,
        });
        await spawnAgentPane(pane.id);
      }
    } finally {
      sweepInFlight = false;
    }
  };
  const respawnSweep = setInterval(() => void sweepDeadRunners(), RESPAWN_SWEEP_MS);

  /**
   * Stop the process of a chat nobody has touched in days — the other half of
   * the lazy-start policy (agent-park.ts has the argument and the numbers).
   *
   * HERE, and not in index.ts with the other sweeps, for one reason: the
   * decision needs to know who has a chat OPEN, and that is `chatClients` —
   * live websockets, which only this module can see. Parking a chat somebody is
   * reading would be the one unforgivable version of this feature.
   *
   * Nothing new is needed to bring them back. `listAgentPanes` already starts a
   * pane that has queued work, and the sweep above already starts one somebody
   * is watching; the only change was teaching that path to tell a parked pane
   * from a dead one.
   */
  const sweepParkedPanes = async (): Promise<void> => {
    try {
      const now = Date.now();
      for (const c of panes.listParkCandidates()) {
        if (
          !shouldParkPane({
            status: c.status,
            watched: chatClients.has(c.pane.id),
            queued: c.queued,
            openRounds: c.openRounds,
            isSubChat: c.isSubChat,
            retired: c.retired,
            // The cache's own five-state answer, not a second opinion about
            // what `blocked` means — `blocked` is "a question awaits you, or a
            // BEL rang", and that definition lives there (see getStatus).
            blocked: deps.cache.getStatus(c.pane.id, false) === 'blocked',
            parked: c.parked,
            idleMs: c.lastActivityAt === null ? null : now - c.lastActivityAt,
            idleThresholdMs: PARK_AFTER_MS,
            retiredThresholdMs: PARK_RETIRED_AFTER_MS,
          })
        )
          continue;
        // A runner that is connected right now is told nothing: killing the pty
        // takes its socket with it, and the runner's own exit path is what the
        // registry already handles for any pane that goes away.
        try {
          await lifecycle().killPane(c.pane.id);
        } catch {
          // Already gone, or ptyd is unreachable. Marking it parked anyway is
          // right in both cases: there is no process, which is the state this
          // records, and a pane wrongly marked is un-marked by the first thing
          // that wants it.
        }
        panes.park(c.pane.id, now);
        emitPaneTabUpdated(c.pane.id);
        emitPaneUpdated(c.pane.id);
      }
    } catch (err) {
      console.error('[park] sweep failed', err);
    }
  };
  const parkSweep = setInterval(() => void sweepParkedPanes(), PARK_SWEEP_MS);

  /**
   * Unlist subagents that stopped making progress. See {@link reapStalledEntries}
   * for why the server needs this even though the runner ends its own agents:
   * runners are version-skewed by design and old ones never send a terminal
   * frame, so without this a leaked entry outlives every process involved.
   */
  const sweepStalledSubagents = (): void => {
    const now = Date.now();
    for (const [paneId, conn] of agentRunners) {
      const reaped = reapStalledEntries(
        conn.subagents,
        conn.subagentChangedAt,
        now,
        conn.subagentReaped,
      );
      if (reaped.length === 0) continue;
      // Must look like an end to every client, or the rows linger until the
      // next 10s session poll happens to notice (same contract as eviction).
      for (const id of reaped)
        bcastToPane(paneId, { t: 'subagent', progress: { toolUseId: id, steps: 0, done: true } });
      syncSubagentCount(paneId);
      console.warn(
        `[ws] pane ${paneId}: retired ${reaped.length} subagent row(s) with no progress in ${Math.round(SUBAGENT_STALL_MS / 60_000)}m. Either a runner end-path leaked (stale runner build?) or the work really is over.`,
      );
    }
  };
  const stallSweep = setInterval(sweepStalledSubagents, STALL_SWEEP_MS);
  stallSweep.unref?.();

  // -------------------------------------------------------------------------
  // Server-owned send queue. A user message that can't run right now (agent
  // mid-turn, or its runner between connections) is persisted to `queue` and
  // fed to the runner one turn at a time — on turn-done and on runner
  // (re)connect — so a batch of 20 keeps draining into the agent even after
  // every browser tab is closed. Chat clients render the pending bubbles from
  // this queue (broadcastQueue), so the view survives reloads and follows the
  // user across devices.
  //
  // `started` names the item a DRAIN just relayed, so the client can put the
  // message and the working line on screen in the same commit that removes
  // its pending row. Without it the only thing that did so was the runner's
  // own `turn-start`, a round trip later (50-200ms to a runner on another
  // machine): between `turn-done` and that echo the tail had neither the
  // pending row nor the turn replacing it, so the chat got SHORTER, and a
  // scroll landing in the gap was measured missing by 300-440px when the tail
  // regrew. A field on this frame rather than an early `turn-start`, because
  // a dozen consumers (voice, retire, the runner relay tests) count those.
  const broadcastQueue = (paneId: string, started?: { id: string; text: string }) => {
    bcastToPane(paneId, {
      t: 'queue',
      items: queue.list(paneId).map((r) => ({ id: r.id, text: r.text })),
      ...(started ? { started } : {}),
    });
  };
  // Relay the oldest queued message to the runner if it's idle and connected.
  // Runs one message per call; the next drains when this message's turn-done
  // arrives (or when the runner reconnects), keeping the batch strictly serial
  // and each pending bubble visible until its own turn actually starts.
  // Review R3 (F6): a turn whose runner's SOCKET dropped is still running
  // until the runner hellos back idle or the reconnect grace gives it up
  // (`partedTurns`), so it keeps its slot — or a send in that gap would take
  // it, and the hello would restore a second busy turn over the limit.
  const runningTurns = () => [
    ...new Set([
      ...[...agentRunners].filter(([, c]) => c.turnActive).map(([id]) => id),
      ...partedTurns.keys(),
    ]),
  ];
  // Review R3 (F6): a /compact is a paid turn, so it takes a slot like a
  // send. Null = it may go; else why it waits. A runner already mid-turn
  // queues it behind that turn and needs no second slot.
  const slashRefusal = (paneId: string, cmd: string): string | null => {
    if (cmd !== 'compact') return null;
    const over = capBreachForPane(deps.db, paneId);
    if (over) return `cost cap reached — ${over.message}`;
    if (agentRunners.get(paneId)?.turnActive) return null;
    return turnLimitBreach(deps.db, paneId, runningTurns());
  };
  const reserveSlashTurn = (paneId: string, cmd: string) => {
    const conn = agentRunners.get(paneId);
    if (cmd !== 'compact' || !conn || conn.turnActive) return;
    // Only Claude runs /compact as a turn (the others log "not supported" and
    // would never end one, leaving the chat busy forever).
    if (conn.backend !== 'claude') return;
    // Optimistic, like a send's: the runner's turn-start/turn-done settle it.
    conn.turnActive = true;
    deps.cache.setAgentBusy(paneId, true);
  };
  // A finished turn may free a slot under the per-person turn limit for a
  // DIFFERENT chat's queued work; offer it to every idle runner with a queue.
  const drainOthers = (except: string) => {
    for (const [id, c] of agentRunners)
      if (id !== except && !c.turnActive && queue.count(id) > 0) drainQueue(id);
  };
  // Review R3 (F11): queued text from a schedule is dropped once that
  // schedule may no longer drive this chat (deleted, owner disabled, or a
  // private schedule whose chat is now shared). Returns true if any went.
  const purgeRefusedCronWork = (paneId: string): boolean => {
    let dropped = false;
    for (const r of queue.list(paneId))
      if (queuedCronRefused(deps.db, r.text, paneId) && queue.remove(r.id, paneId)) dropped = true;
    if (dropped) broadcastQueue(paneId);
    return dropped;
  };
  const purgeAllRefusedCronWork = () => {
    const ids = deps.db.prepare('SELECT DISTINCT pane_id FROM agent_queue').all() as {
      pane_id: string;
    }[];
    for (const { pane_id } of ids) purgeRefusedCronWork(pane_id);
  };
  const drainQueue = (paneId: string): string | null => {
    const conn = agentRunners.get(paneId);
    if (!conn || conn.turnActive) return null; // no runner, or busy → wait
    purgeRefusedCronWork(paneId);
    const next = queue.peek(paneId);
    if (!next) return null;
    // team-muxpad (review R1, A5): the cap is checked at DISPATCH, not only at
    // admission — a turn that crossed it must not let queued work start. The
    // work stays queued (its owner can cancel it) until the window rolls.
    if (capBreachForPane(deps.db, paneId) || paneOwnerDisabled(deps.db, paneId)) return null;
    // Review R2 (B4): and only so many of one person's turns run at once —
    // this stays queued until one of theirs finishes (drainOthers).
    if (turnLimitBreach(deps.db, paneId, runningTurns())) return null;
    if (sendToRunner(paneId, { t: 'send', text: next.text })) {
      // Claim busy immediately: the runner's turn-start reaffirms it, but a
      // second drain must not fire before it echoes back.
      //
      // D14: this used to set turnActive WITHOUT touching the cache or the bus,
      // so for a whole round trip `turn_active` read true while `busy` read
      // false and no event fired at all. Mirror the optimism into both.
      conn.turnActive = true;
      conn.lastSendAt = Date.now();
      conn.pendingSendText = next.text;
      conn.lastSendWasQueued = true;
      if (isHumanMessage(next.text)) conn.lastHumanSendAt = conn.lastSendAt;
      conn.turnFromMachine = isMachineMessage(next.text);
      deps.cache.setAgentBusy(paneId, true);
      emitOptimisticTurnStart(paneId, next.id);
      queue.remove(next.id, paneId);
      broadcastQueue(paneId, { id: next.id, text: next.text });
      return next.id;
    }
    // ─── A RELAY THAT FAILS MUST RELEASE THE PANE ───────────────────────────
    // "Leave it queued; hello/turn-done retry" is true only if one of those
    // ever arrives. For a socket that died without firing 'close' — the exact
    // case the liveness ping below exists for, and one a severed TCP connection
    // can hold open for minutes — neither does: the registry still has a conn,
    // so the respawn sweep SKIPS this pane (`agentRunners.get(pane.id)`
    // continues), and the drain has nobody to send to. The work sits in the
    // queue, and because `stillWorking` counts queued work the worker is also
    // pinned in the live rail for ever.
    //
    // Measured on this install: 7 live sub-chats holding 24 messages, the
    // oldest 24 hours old, all with `status: idle` and no pty.
    //
    // Dropping the dead registration is the whole fix: the next sweep sees a
    // pane with queued work and no runner, which is precisely the case it was
    // written for.
    const stale = agentRunners.get(paneId);
    if (stale && stale.ws.readyState !== WebSocket.OPEN) {
      console.warn(
        `[agent] pane ${paneId}: dropping a runner registration whose socket is ${stale.ws.readyState} — ${queue.count(paneId)} message(s) queued`,
      );
      stale.teardown();
      try {
        stale.ws.terminate();
      } catch {
        // already gone
      }
      void sweepDeadRunners();
    }
    return null;
  };
  /**
   * A HUMAN SPOKE IN THIS CHAT — what that does to its open task.
   *
   * Two things, and both are about who is in charge. The continuation budget
   * starts over, because somebody engaging is the one event that makes further
   * autonomous work reasonable again (without it a long-lived chat would spend
   * its six once and never continue anything again). And a BLOCKED task goes
   * back to open, because "blocked" means it stopped to ask the user something
   * and the user has now said something — holding it shut would make the
   * answer worthless.
   *
   * Machine sends are excluded by `isHumanMessage`: a cron fire, a sub-chat
   * report or a continuation of this very task must not look like engagement,
   * or the budget could never run out and the bound would be decorative.
   */
  const noteHumanForTasks = (tabId: string, text: string): void => {
    if (!isHumanMessage(text)) return;
    // THE OWNER'S WORDS RETIRE THE AUTOPILOT'S GUESS ABOUT THEM. An
    // autopilot task is an inference written when a chat tried to yield; the
    // moment he says something himself there is no inference left to serve.
    // See TaskStore.settleAutopilotTasks for the chat this came from.
    //
    // FIRST, before anything asks what is open — and it was last, behind an
    // early return that made it unreachable in the only case it was written
    // for. An OPEN autopilot task meant `openFor` found a row, the budget
    // was reset, and the function returned without ever retiring anything.
    // So the fix for the that chat chat ("the anti yield is driving the agent
    // crazy stupid") shipped tested and never once ran on the real path: its
    // unit tests called the store method directly, which passes whether or
    // not anybody calls it.
    const retired = tasks.settleAutopilotTasks(tabId);
    if (retired > 0)
      console.log(`[task] ${tabId}: retired ${retired} autopilot task(s) — he spoke`);
    // What is left open is the chat's OWN plan. He engaged, so its budget
    // starts over — that is what engaging buys.
    if (tasks.openFor(tabId)) {
      tasks.resetBudget(tabId);
      return;
    }
    // Only the chat's MOST RECENT task may come back — see
    // TaskStore.reopenLatestBlocked for what reopening an older one did.
    if (tasks.reopenLatestBlocked(tabId)) tasks.resetBudget(tabId);
  };

  /**
   * HAND THE TASK BACK, IF THE RULE SAYS SO — the two lines both callers need.
   *
   * Called from turn-done, and from the moment BACKGROUND WORK DRAINS. The
   * second one is the gap: a task declined because `background > 0` was never
   * looked at again, because the background frame only emits on the bus and
   * no turn-done follows when a command finishes without starting a turn —
   * the exact case that frame handler's own comment documents. So a chat that
   * correctly deferred to its own running job had its task stranded until a
   * human spoke.
   *
   * This is not new autonomy: `shouldContinue` is unchanged and still owns
   * every guard, including the budget and the progress rule. It only makes
   * the existing decision reachable at the instant its blocking condition
   * clears, which is where the comment above already says the settle belongs.
   */
  const handBackTask = (
    paneId: string,
    ctx: {
      queued: number;
      blocked: boolean;
      stopped: boolean;
      turnFailed: boolean;
      background: number;
    },
  ): void => {
    const openTask = tasks.openFor(panes.getById(paneId)?.tab_id ?? '');
    const carryOn = shouldContinue(openTask, ctx);
    if (!carryOn.continue || !openTask) return;
    const text = renderTaskContinuation(
      { id: openTask.id, attempt: carryOn.attempt, limit: carryOn.limit },
      openTask,
    );
    // Stamp FIRST. A send that is relayed and then fails to record its own
    // attempt is an unbounded loop — the budget would never move and
    // `continued_from` would stay null, so every call would hand the same task
    // back forever. Spending the attempt before the send costs one at most.
    tasks.noteContinuation(openTask.id);
    const out = submitSend(paneId, text);
    if (out.status === 'rejected')
      console.warn(
        `[task] pane ${paneId}: continuation ${carryOn.attempt} refused — ${out.reason}`,
      );
  };

  // Submit a user message. Idle + connected + nothing already waiting → start
  // the turn now. Otherwise persist to the queue (the drain loop feeds it when
  // the agent frees up / the runner returns). Only runner-owned agent panes
  // have a drainer; a read-only TUI-driven pane is rejected. Returns what
  // happened so the caller can ack the sending socket.
  const submitSend = (
    paneId: string,
    text: string,
  ): { status: 'sent' | 'queued' | 'rejected'; id?: string; reason?: string } => {
    const t = text.trim();
    if (!t) return { status: 'rejected', reason: 'empty message' };
    const pane = panes.getById(paneId);
    if (!pane) return { status: 'rejected', reason: ROW_NOT_FOUND };
    // team-muxpad M7: over a cost cap, nothing new starts here.
    const overCap = capBreachForPane(deps.db, paneId);
    if (overCap) return { status: 'rejected', reason: `cost cap reached — ${overCap.message}` };
    // Review R2 (D3): a disabled person's chats start nothing new.
    if (paneOwnerDisabled(deps.db, paneId))
      return { status: 'rejected', reason: "this chat's owner has been disabled by an admin" };
    // An attempted send is attention even when rejected, but only accepted
    // work may revive the chat or open a worker round. Record recency here;
    // noteUserMessage below runs after relay/enqueue, before turn-start.
    activity.touchTab(pane.tab_id, { force: true });
    const conn = agentRunners.get(paneId);
    // Fast path: agent free and nothing queued ahead of it → run immediately.
    // Review R2 (B4): over the per-person turn limit it queues instead.
    if (
      conn &&
      !conn.turnActive &&
      queue.count(paneId) === 0 &&
      !turnLimitBreach(deps.db, paneId, runningTurns())
    ) {
      if (sendToRunner(paneId, { t: 'send', text: t })) {
        activity.noteUserMessage(pane.tab_id);
        noteHumanForTasks(pane.tab_id, t);
        conn.turnActive = true; // optimistic; runner's turn-start reaffirms
        conn.lastSendAt = Date.now();
        conn.pendingSendText = t;
        conn.lastSendWasQueued = false;
        if (isHumanMessage(t)) conn.lastHumanSendAt = conn.lastSendAt;
        conn.turnFromMachine = isMachineMessage(t);
        // Same D14 mirroring as drainQueue: turn state, pane status and the
        // bus must not disagree for the duration of the round trip.
        deps.cache.setAgentBusy(paneId, true);
        emitOptimisticTurnStart(paneId);
        return { status: 'sent' };
      }
      // Relay lost a race with the socket close → fall through and queue it.
    }
    const runnerOwned = pane.startup_cmd?.startsWith('muxpad agent') ?? false;
    if (!runnerOwned) return { status: 'rejected', reason: 'pane has no agent runner' };
    // A runner whose automatic restarts were exhausted will never drain — don't
    // let messages pile into a dead agent; surface the same guidance as a send.
    if (respawns.get(paneId)?.gaveUp)
      return { status: 'rejected', reason: agentExitedMessage(paneId) };
    // Cap the backlog so a stuck turn + a spammy client (or the HTTP send path)
    // can't grow the queue without bound.
    if (queue.count(paneId) >= MAX_QUEUED_SENDS)
      return {
        status: 'rejected',
        reason: `too many queued messages (max ${MAX_QUEUED_SENDS}) — wait for some to run`,
      };
    const row = queue.enqueue(paneId, t);
    activity.noteUserMessage(pane.tab_id);
    noteHumanForTasks(pane.tab_id, t);
    broadcastQueue(paneId);
    // Nudge delivery: if the runner is idle we lost a relay race (drain now);
    // if it's absent, a sweep is the best "is it back yet?" probe. If drain
    // immediately dispatched THIS row, report 'sent' so the caller does not
    // emit a stale `queued` frame that clears the running turn's echo.
    if (conn) {
      if (drainQueue(paneId) === row.id) return { status: 'sent' };
    } else void sweepDeadRunners();
    return { status: 'queued', id: row.id };
  };

  // Server-side liveness detection. A WebSocket severed abruptly (browser
  // hard-reload, crashed tab, network blip) does NOT fire 'close' until the
  // OS TCP timeout — minutes later. Until then the dead client stays on
  // ptyd's side, and a pane.kind flip can't clean up its bucket until the
  // 'close' eventually fires.
  //
  // Standard ws fix: ping every client on an interval; browsers answer
  // protocol-level pings with a pong automatically (the page never sees it).
  // Any client that missed the previous round gets terminated, which fires
  // 'close' → proxyAttach teardown.
  //
  // Note: ptyd runs its OWN heartbeat against its `/control` and `/pty/:id`
  // sockets. This heartbeat is independent — it's the main server detecting
  // browser-side ghosts on the WSes IT terminates.
  const HEARTBEAT_MS = deps.heartbeatMs ?? 15_000;
  /**
   * ── A BUSY PEER IS NOT A DEAD PEER ──────────────────────────────────────
   *
   * This counted PONGS and nothing else, and terminated anything that missed
   * ONE round. A runner mid-turn — streaming output, event loop saturated by
   * the very work it is reporting — cannot always answer a protocol ping
   * inside 15s. It was killed as a ghost while actively delivering frames,
   * reconnected two seconds later, and because its turn was still open the
   * server told every chat client `agent disconnected`. 382 reconnects in one
   * pane in a day, each one a red banner and a stall, with nothing in any log
   * saying why. Reported as "constantly see agent disconnected… still works".
   *
   * Two changes, and the first is the real one:
   *
   *   · ANY INBOUND FRAME IS LIVENESS. A socket that just handed you data is
   *     alive, and no amount of pong bookkeeping is a better answer than
   *     that. See {@link keepAlive}.
   *   · TWO STRIKES. One missed round is noise — a GC pause, a burst of
   *     output, a laptop lid. Two consecutive misses (30s of total silence,
   *     not merely of pongs) is a pattern. The ghost this exists to collect
   *     is still collected, half a minute later.
   */
  const MISSES_BEFORE_TERMINATE = 2;
  const heartbeat = setInterval(() => {
    for (const client of wss.clients) {
      const live = client as WebSocket & { misses?: number };
      live.misses = (live.misses ?? 0) + 1;
      if (live.misses > MISSES_BEFORE_TERMINATE) {
        live.terminate();
        continue;
      }
      try {
        live.ping();
      } catch {
        // socket already closing; the next sweep (or 'close') cleans up.
      }
    }
  }, HEARTBEAT_MS);

  deps.http.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://x');
    // TAILSCALE FUNNEL IS THE PUBLIC INTERNET (tailscale mode). Refused first,
    // above every other arm: before the origin check, the install-key gate,
    // the pane key and any exemption, so no credential can carry it in.
    if (funnelUpgrade(req.headers)) {
      refuseUpgrade(socket, 'unauthenticated');
      return;
    }
    if (teamAuthConfig().mode !== 'off' && ambiguousPath(url.pathname)) {
      refuseUpgrade(socket, 'ambiguous path');
      return;
    }
    // CSRF for WebSockets. FIRST, above the path dispatch, so it covers every
    // arm below — /ws/pane/:id, /ws/agent-runner/:paneId, /ws/chat/:paneId,
    // /ws/events — and any arm added later without anyone remembering this.
    //
    // Why it is needed at all: muxpad has no auth (reachability is
    // authorization, bounded by the tailnet), the HTTP guard in same-origin.ts
    // exempts GET, and a WS handshake IS a GET that never reaches Hono anyway.
    // So until this, any page the user visited while their browser sat on the
    // tailnet could open /ws/pane/<id> and write OP_INPUT frames straight into
    // a live shell. Browsers apply no CORS to WebSockets; they do send Origin.
    // Exactly the same predicate as the HTTP guard, so there is one policy.
    //
    // MISSING Origin STAYS ALLOWED, same as HTTP, and here is the check of
    // that reasoning for this path specifically — every non-browser WS client
    // in the repo, traced:
    //
    //   - the agent runner (agent-runner/index.ts) opens
    //     `new WebSocket(MUXPAD_API_URL→ws + /ws/agent-runner/:paneId)` with
    //     the `ws` library and no options, which sends NO Origin. It also
    //     reconnects forever across every `muxpad restart`, so refusing it
    //     would not fail loudly — it would spin.
    //   - the `muxpad` CLI never opens a WebSocket at all; `muxpad events`
    //     curls the SSE mirror at /api/events (guarded as a GET, i.e. not).
    //   - every server-side test client is `ws` on 127.0.0.1: no Origin, and
    //     loopback besides.
    //
    // and no browser reaches this branch: RFC 6455 §4.1 makes Origin
    // mandatory for browser clients, and Chrome/Firefox/Safari all send it on
    // every `new WebSocket()`. So "no Origin" means "not a page", which is the
    // whole population this guard is aimed at. A non-browser attacker who can
    // already reach port 7777 on the tailnet is outside the threat model by
    // construction — they could equally curl the API.
    // Node types unknown headers as string | string[]; a repeated header
    // arrives as an array. Take the first — a browser sends exactly one.
    const rawSecFetchSite = req.headers['sec-fetch-site'];
    const verdict = checkOrigin(
      {
        origin: req.headers.origin,
        host: req.headers.host,
        secFetchSite: Array.isArray(rawSecFetchSite) ? rawSecFetchSite[0] : rawSecFetchSite,
      },
      allowedOrigins,
    );
    if (!verdict.ok) {
      logRefusal(req.headers.origin ?? '(no origin)', `${verdict.why} on ${url.pathname}`);
      refuseUpgrade(socket, verdict.why);
      return;
    }
    // ── AND WHO IS CALLING ────────────────────────────────────────────────
    //
    // The same two-caller shape as `checkOrigin` above: one policy, applied
    // here for the upgrade and by the Hono middleware for HTTP. Gating only
    // HTTP would make the whole credential decorative, because every
    // interesting capability on this server is behind a socket — the chat
    // itself, a pane's pty, and `/ws/agent-runner/:paneId`, where the newest
    // connection WINS, so an unauthenticated caller can displace the runner
    // behind a live chat and answer in its place.
    //
    // `isExempt` keeps the app shell open (the cookie is handed out by
    // loading it) and gates `/browser/<slug>/ws` too, which is not under
    // `/ws/` and is live control of a Chrome session holding the user's
    // logged-in cookie jar.
    //
    // Default `off` installs nothing; see api-auth.ts on the rollout.
    const wsAuth = authMode();
    // Team sign-in supersedes the legacy shared-secret gate, exactly as the
    // HTTP stack does (server.ts): browsers never hold the install key there.
    if (wsAuth !== 'off' && teamAuthConfig().mode === 'off' && !isExempt(url.pathname)) {
      const rawKey = req.headers['x-muxpad-key'];
      const headerBag = {
        get: (name: string): string | null => {
          if (name === 'x-muxpad-key') return (Array.isArray(rawKey) ? rawKey[0] : rawKey) ?? null;
          const v = req.headers[name];
          return (Array.isArray(v) ? v[0] : v) ?? null;
        },
      };
      if (!verifyCredential(presentedCredential(headerBag))) {
        // Through the SAME throttle as the HTTP side. The first draft called
        // console.log straight, so every socket reconnect printed a line with
        // a raw pane id in it — the exact flooding the throttle exists to
        // stop, reintroduced two files away from where it was fixed. Visible
        // within a minute of switching `observe` on.
        const ua = req.headers['user-agent'];
        const line = throttleRefusal(
          'UPGRADE',
          url.pathname,
          (Array.isArray(ua) ? ua[0] : ua) ?? '-',
        );
        if (line) console.log(line);
        if (wsAuth === 'enforce') {
          refuseUpgrade(socket, 'unauthorized');
          return;
        }
      }
    }
    // ── TEAM SIGN-IN (team-muxpad M3) ─────────────────────────────────────
    // The same resolution as the HTTP middleware (team/identity.ts). Only
    // refuses in MUXPAD_AUTH_MODE=proxy; the principal is kept for the
    // per-socket visibility filters (M4).
    const upgradePrincipal = principalForNodeHeaders(req.headers, deps.db);
    if (!upgradePrincipal && !isExempt(url.pathname)) {
      refuseUpgrade(socket, 'unauthenticated');
      return;
    }
    // App-level event stream. One socket per browser; receives JSON-encoded
    // MuxpadEvent frames for structural state changes (panes/tabs/workspaces).
    // PTY I/O still goes through /ws/pane/:id below.
    // The browser viewer's frame stream, proxied so the link can be a tailnet
    // one (see browser/BrowserProxy.ts). It rides the origin check above, which
    // is the main reason it lives here rather than on the host's own port.
    if (url.pathname.startsWith('/browser/') && url.pathname.endsWith('/ws')) {
      const target = deps.browserViewerSocket?.(url.pathname);
      const viewerProfile = parseBrowserProxyPath(url.pathname)?.profile ?? null;
      // team-muxpad (review R1, V11): someone who may see the owning chat
      // may WATCH; only someone who may act on it may drive (input frames are
      // dropped for everyone else).
      const viewerVerdict = viewerProfile
        ? browserAccess(deps.db, upgradePrincipal, viewerProfile, true)
        : 'hidden';
      const viewerSees =
        viewerVerdict === 'ok' ||
        (viewerProfile !== null &&
          browserAccess(deps.db, upgradePrincipal, viewerProfile, false) === 'ok');
      if (!target || !viewerSees) {
        refuseUpgrade(socket, 'no such browser');
        return;
      }
      // team-muxpad (review R2): decided AGAIN, not once — input is checked on
      // every frame against the CURRENT principal, and the socket registers
      // for revocation so it closes when the chat turns private, the binding
      // goes, or the person is demoted.
      const viewerMay = (write: boolean) =>
        !!viewerProfile &&
        browserAccess(deps.db, freshPrincipal(deps.db, upgradePrincipal), viewerProfile, write) ===
          'ok';
      wss.handleUpgrade(req, socket, head, (ws) => {
        // A plain byte pipe in both directions. Nothing here inspects frames:
        // the host already validates every input message, and a second opinion
        // about the protocol is a second thing to keep in sync.
        const upstream = new WebSocket(target);
        upstream.binaryType = 'nodebuffer';
        const closeBoth = () => {
          try {
            ws.close();
          } catch {}
          try {
            upstream.close();
          } catch {}
        };
        const untrack = trackLiveSocket({
          db: deps.db,
          principal: upgradePrincipal,
          paneId: '',
          close: closeBoth,
          check: () => viewerMay(false),
        });
        upstream.on('open', () => {
          // Revoked during the handshake: never start relaying.
          if (!viewerMay(false)) return closeBoth();
          ws.on('message', (d) => viewerMay(true) && upstream.readyState === 1 && upstream.send(d));
        });
        // Review R3 (F9): OUTBOUND frames are decided too. A profile rebound
        // to a private chat is a database write with no access event, so the
        // revocation pass may never run; each frame checks the current
        // binding (a few indexed reads) and the socket closes on the first
        // frame it may no longer see.
        upstream.on('message', (d, isBinary) => {
          if (!viewerMay(false)) return closeBoth();
          if (ws.readyState === 1) ws.send(d, { binary: isBinary });
        });
        upstream.on('close', closeBoth);
        upstream.on('error', closeBoth);
        ws.on('close', () => {
          untrack();
          closeBoth();
        });
        ws.on('error', closeBoth);
      });
      return;
    }
    if (url.pathname === '/ws/events') {
      wss.handleUpgrade(req, socket, head, (ws) => {
        // Heartbeat participation: the sweep above pings every wss client.
        // Mark this socket alive on attach + pong so it doesn't get
        // terminated as a ghost on the next round.
        keepAlive(ws);
        const untrackEvents = upgradePrincipal
          ? trackLiveSocket({
              db: deps.db,
              principal: upgradePrincipal,
              paneId: '',
              check: () => sameEventViewer(deps.db, upgradePrincipal),
              close: () => ws.close(4403, 'access revoked'),
            })
          : () => {};
        const view = subscriberView(deps.db, upgradePrincipal);
        const unsub = deps.events.subscribe((e) => {
          // team-muxpad: private rows never reach a socket that may not see them.
          const out = filterEventFor(deps.db, upgradePrincipal, e, deps.cache, view);
          if (out && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(out));
        });
        const cleanup = () => {
          untrackEvents();
          unsub();
        };
        ws.on('close', cleanup);
        ws.on('error', cleanup);
      });
      return;
    }
    // Agent runner link: a `muxpad agent` process (living inside the pane's
    // pty) hosting a persistent Claude session. On hello it becomes the
    // pane's single writer, the pane's shared face flips to chat, and the
    // pane's startup_cmd is rewritten to `muxpad agent --resume <sid>` so a
    // ptyd restart/reboot self-heals into the same session. Turn lifecycle
    // frames fan out to the pane's chat clients; sends/stops relay back.
    const runnerMatch = url.pathname.match(/^\/ws\/agent-runner\/([^/]+)$/);
    if (runnerMatch) {
      // team-muxpad: the runner socket is newest-wins control of a live chat.
      // Runners present the install key or their pane's key; a signed-in
      // PERSON has no business here.
      const paneId = runnerMatch[1] as string;
      // Review R1 (critical): checked before the registry is touched, so a
      // refused attempt cannot displace the live runner.
      const runnerRefusal = runnerUpgradeRefusal(upgradePrincipal, paneId);
      if (runnerRefusal) {
        refuseUpgrade(socket, runnerRefusal);
        return;
      }
      const runnerPane = panes.getById(paneId);
      if (!runnerPane) {
        socket.destroy();
        return;
      }
      // A runner may only speak for a pane on its OWN machine. See
      // nodeOwnershipOk: without this, a node could displace a local runner
      // and answer in its place.
      const runnerSpeaksFor = socketNodeId(req.headers);
      if (!nodeOwnershipOk(runnerPane.node_id ?? null, runnerSpeaksFor)) {
        console.warn(
          `[ws] refused runner for pane ${paneId}: socket speaks for ${runnerSpeaksFor}, pane lives on ${runnerPane.node_id ?? LOCAL_NODE_ID} — telling it to exit`,
        );
        // ── REFUSE BY CLOSING, NOT BY SLAMMING THE DOOR ────────────────────
        // This used to call `refuseUpgrade`, which (a) answers with "set
        // MUXPAD_ALLOWED_ORIGINS", a reason that has nothing to do with
        // ownership, and (b) gives the runner no close code — so its error
        // path retried every two seconds, forever. One stray local runner
        // for a trayo pane wrote 180,397 refusal lines over four days, and
        // the chat it belonged to queued every message with nothing to drain
        // it.
        //
        // The upgrade is ACCEPTED and immediately closed with a code that
        // means stop. That is not a weaker check — the request is already
        // past authentication and CSRF, and ownership is a routing fact, not
        // an authorisation one — and it reuses the exit path the runner
        // already honours for 4001.
        wss.handleUpgrade(req, socket, head, (ws) => {
          ws.close(CLOSE_RUNNER_FOREIGN_PANE, 'pane belongs to another machine');
        });
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        keepAlive(ws);
        // Newest runner wins: a respawn (pane reload, crashed process) may
        // connect before the old socket's close fires. Close the old one
        // with 4001 — a DISPLACED runner that is still a live process (an
        // orphaned pty duplicate) must exit rather than reconnect, or the
        // two processes trade the registration forever, strobing the chat's
        // status/busy on every steal. A dead peer never completes the close
        // handshake, so force-terminate after a grace; the teardown handler
        // guards on registration, so late close events from it are inert.
        const prev = agentRunners.get(paneId);
        if (prev) {
          agentRunners.delete(paneId);
          // A displaced runner's TURN dies with it, and this is the only place
          // that can say so. Teardown — which closes the turn out on a plain
          // disconnect — refuses to act for a socket that is no longer the
          // registered one, so a runner replaced MID-TURN used to emit `start`
          // and never `done`: `muxpad agent wait` and the Archiver's realtime
          // enqueue both block to timeout on a turn that ended when the process
          // was told to exit. Same shape as teardown's, with this conn's own
          // sid/backend (the successor's are not known yet, and would be a lie).
          if (prev.turnActive) {
            prev.turnActive = false;
            deps.cache.setAgentBusy(paneId, false);
            bcastToPane(paneId, {
              t: 'turn-done',
              ok: false,
              error: 'agent replaced by a newer runner',
            });
            deps.events.emit({
              type: 'agent_turn',
              pane_id: paneId,
              phase: 'done',
              sid: prev.sid,
              backend: prev.backend,
              // The bcast two lines up says `ok: false`; the bus said nothing,
              // so the anti-yield gate prodded a chat whose runner had just
              // been displaced. See AgentTurnEventSchema.failed.
              failed: true,
            });
          }
          // The dead runner's half-streamed sentence is not the successor's.
          // Teardown drops it on every other exit path; without this a chat
          // socket that (re)connects while the NEW runner is mid-turn renders
          // the corpse's partial text as the live stream.
          streamBufs.delete(paneId);
          // ITS QUESTIONS DIE WITH IT. The displaced conn's teardown is a
          // no-op by design (it is no longer the registered runner), so its
          // open cards — here AND routed up to a root chat — were left on
          // screen, answerable, with clicks going to a successor that holds
          // no such call. A reload filtered them out, which hid the bug from
          // anyone who looked twice. Withdraw them now; whatever the new
          // runner is genuinely still waiting on, its onConnected re-emits.
          for (const qid of prev.pendingQuestions.keys())
            bcastToPane(paneId, { t: 'question-done', qid });
          withdrawRouted(paneId);
          const stale = prev.ws;
          try {
            stale.close(CLOSE_RUNNER_DISPLACED, 'replaced by a newer runner for this pane');
          } catch {
            // already dead
          }
          setTimeout(() => {
            try {
              stale.terminate();
            } catch {
              // already dead
            }
          }, 5_000).unref?.();
        }
        const conn: AgentRunnerConn = {
          ws,
          sid: null,
          backend: 'claude',
          build: null,
          turnActive: false,
          spokeThisTurn: false,
          stoppedThisTurn: false,
          stoppedAt: 0,
          pendingQuestions: new Map(),
          subagents: new Map(),
          subagentChangedAt: new Map(),
          subagentReaped: new Map(),
          backgroundLive: 0,
          backgroundCommands: [],
          lastOverflowWarnAt: 0,
          status: null,
          lastSendAt: 0,
          lastHumanSendAt: 0,
          turnFromMachine: false,
          lastExplicitNotifyAt: 0,
          pendingSendText: null,
          lastSendWasQueued: false,
          teardown: () => {},
        };
        agentRunners.set(paneId, conn);
        // THIS runner owns the pane's per-connection state from this instant,
        // and it starts empty. Anything the previous connection left in the
        // CACHE has to go with it — the displaced conn's teardown is a no-op by
        // design (see the guard in teardown), so this is the only place that
        // can retire it. Both fields are rebuilt within a beat by the runner's
        // own `onConnected` re-announce (roster + any question it is really
        // holding), so a plain ws blip costs a blink, not a lost subagent. What
        // it buys is that a REPLACED runner can no longer bequeath a phantom
        // `agents: N` / stuck `working` (or a stuck `blocked`) to its successor.
        syncSubagentCount(paneId);
        // Same rule, same hazard: a replaced runner must not bequeath a
        // phantom background count and a `working` nothing can clear.
        conn.backgroundLive = 0;
        conn.backgroundCommands = [];
        deps.cache.setBackgroundCount(paneId, 0);
        deps.cache.setBlocked(paneId, false);
        const bcast = (obj: unknown) => bcastToPane(paneId, obj);
        /**
         * Put a question in front of the user: render it and ring their phone.
         *
         * One function for both the moment a question ARRIVES at the front of
         * an empty queue and the moment one is PROMOTED to the front, because
         * those are the same event from the user's side — a card appearing.
         * Splitting them is how the push went missing: it used to fire on
         * arrival, so a question that had to wait its turn rang for a card
         * nobody could see yet and then stayed silent when it finally showed.
         */
        const presentQuestion = (qid: string, questions: AgentQuestion[]) => {
          bcast({ t: 'question', qid, questions });
          // …and in the root chat, if this pane is somebody's sub-chat. The
          // push below is unchanged: a sub-chat's automatic push is held by
          // policy (push.ts, "sub chats should not trigger push notifications
          // unless clearly instructed"), so this draws a card, it does not ring.
          presentRouted(paneId, qid, questions, {
            lookup: routeLookup,
            routes: questionRoutes,
            describe: describeAsker,
            send: bcastToPane,
          });
          const q = questions[0]?.question;
          deps.notifyPane?.(
            paneId,
            q ? `asks: ${q.length > 80 ? `${q.slice(0, 80)}…` : q}` : 'has a question',
          );
        };
        const emitChange = () =>
          deps.events.emit({ type: 'agent_session.updated', pane_id: paneId });
        // Turn lifecycle on the GLOBAL bus (spec A4): a supervisor watching N
        // workers holds one /ws/events (or /api/events SSE) subscription
        // instead of N chat sockets. Ids only — content stays off the bus.
        /**
         * `background` rides the DONE, because that is the event the
         * retirement settle is armed from and a turn ending is not the same as
         * the work ending (see AgentTurnEventSchema.background).
         */
        const emitTurn = (
          phase: 'start' | 'done' | 'fatal',
          background?: number,
          failed?: boolean,
        ) =>
          deps.events.emit({
            type: 'agent_turn',
            pane_id: paneId,
            phase,
            sid: conn.sid,
            backend: conn.backend,
            ...(background !== undefined ? { background } : {}),
            // Stop is not advice, and the anti-yield gate subscribes to this
            // bus — see the field's note in shared/types. Carried on `done`
            // only: a start has nothing to have been stopped yet.
            ...(phase === 'done' && conn.stoppedThisTurn ? { stopped: true } : {}),
            // …and neither is a crash. Same reason, same `done`-only rule.
            ...(phase === 'done' && failed ? { failed: true } : {}),
          });
        ws.on('message', (data) => {
          // A displaced socket can still deliver in-flight frames during the
          // close handshake — a stale runner's state must not leak into the
          // pane (busy flips, status strobing) once a successor registered.
          if (agentRunners.get(paneId) !== conn) return;
          const frame = parseFrame<RunnerFrame>(data);
          if (!frame) return;
          if (frame.t === 'hello') {
            // The sid ends up in a startup_cmd that PaneRuntime TYPES INTO A
            // SHELL on respawn — constrain its charset (same rule as the
            // HTTP register/hook routes) so a crafted hello can't smuggle
            // shell syntax into the pane. cwd only lands in SQLite, but must
            // at least be a string.
            if (
              typeof frame.sid !== 'string' ||
              !/^[A-Za-z0-9._-]{1,128}$/.test(frame.sid) ||
              typeof frame.cwd !== 'string'
            ) {
              return;
            }
            // Review R2 (F4): a hello may not claim a session bound to a
            // chat this runner's pane has no rights over — the same rule as
            // the HTTP register/hook routes. Re-decided against the CURRENT
            // owner, not the principal captured at upgrade.
            if (
              sessionClaimRefused(
                deps.db,
                freshPrincipal(deps.db, upgradePrincipal),
                paneId,
                frame.sid,
              )
            ) {
              console.warn(
                `[agent] pane ${paneId}: refused a hello claiming session ${frame.sid}, bound to another chat`,
              );
              return;
            }
            // ACCEPTED (re)hello = new runner process or new session id — the
            // cached status may describe the OLD session; the runner re-sends
            // its current status right after hello. (After validation: a
            // rejected hello must not wipe a status nothing will re-send.)
            conn.status = null;
            conn.sid = frame.sid;
            conn.turnActive = frame.turnActive === true;
            // Which backend drives this pane (claude|codex|cursor). Absent =
            // legacy runner = claude. Validated against the allowlist so it's
            // safe both as a DB label AND baked into the self-heal shell cmd.
            const backendId = isBackendId(frame.backend) ? frame.backend : 'claude';
            conn.backend = backendId;
            // The build the runner is executing. Taken as an opaque label and
            // never interpreted beyond equality, so an untrusted value cannot
            // do anything but make the pane read stale (which is the safe way
            // to be wrong). Length-capped because it rides the session frame.
            conn.build =
              typeof frame.build === 'string' && frame.build.length <= 64 ? frame.build : null;
            // Registering is a claim of recovery, not proof of it: a runner
            // that can't resume its session says hello and dies seconds later.
            // Clear the respawn record only after it has held the pane for the
            // probation window (the close handler cancels the timer). A pane
            // that had already given up is the exception — a hand-restart is a
            // deliberate act by the user, so re-arm supervision immediately.
            if (respawns.get(paneId)?.gaveUp) respawns.delete(paneId);
            else armProbation(paneId);
            // A runner saying hello is the strongest possible refutation of a
            // recorded provisioning failure: the pty not only exists, something
            // in it booted and connected back. Drop the complaint — the whole
            // point of recording it was to stop a working chat from being
            // described as broken, and describing a WORKING one as broken is
            // the same bug wearing the other hat. The syncSession below is what
            // repaints the open chat.
            clearProvisionError(paneId);
            agents.attachRunner({
              pane_id: paneId,
              cwd: frame.cwd,
              session_id: frame.sid,
              assistant: backendId,
            });
            if (conn.turnActive) agents.setStatus(paneId, 'running');
            // This pane's "working" now comes from the RUNNER REGISTRY, not
            // from pty output. Registering flips that gate (see
            // PtydCache.getStatus) — otherwise the runner's own terminal log
            // keeps the pane lit while it idles, and a silently-thinking agent
            // reads idle because it prints nothing.
            deps.cache.setRunnerOwned(paneId, true);
            deps.cache.setAgentBusy(paneId, conn.turnActive);
            // A hand-restart is a fresh claim on the pane: it is no longer dead.
            deps.cache.setDead(paneId, false);
            // A NEW runner attaching (fresh `muxpad agent`, or a resume under
            // a different sid) is the "this pane is chat now" signal — flip
            // the persisted face on every device. A RECONNECT of the same
            // session (server restart, ws blip) must NOT: the user may have
            // deliberately switched to the terminal face since.
            // Preserve a launch-time --model pin across the rewrite. The
            // value is read back from the startup_cmd the server itself wrote
            // (tabs route or a previous rewrite) — never from the ws frame —
            // so no new injection surface; the single-quoted form is the
            // tabs-route shape, the bare form a hand-typed `muxpad agent`.
            let prevPane = panes.getById(paneId);
            // Chat is Claude; picking another harness IS picking Agent mode
            // (modeForBackend — the one coercion point). Every door that
            // decides a mode already runs through it, but a ROW can still
            // arrive here saying 'chat' on a codex/cursor pane: one created
            // before the rule, or a hand-typed startup command. The hello is
            // the moment we learn which harness is ACTUALLY running, so it is
            // where such a row gets settled — the mode is corrected, the
            // startup_cmd loses its `--mode chat` below, and `pane.updated`
            // re-renders the chip. No UI, no notice: the state just stops
            // existing.
            const settledMode = modeForBackend(prevPane?.mode, backendId);
            if (prevPane && settledMode !== prevPane.mode) {
              panes.setMode(paneId, settledMode);
              prevPane = panes.getById(paneId) ?? prevPane;
              emitPaneUpdated(paneId);
            }
            const prevCmd = prevPane?.startup_cmd ?? '';
            const modelMatch = prevCmd.match(/--model ('[^']*'|[^\s']+)/);
            const modelPart = modelMatch ? ` --model ${modelMatch[1]}` : '';
            // Preserve the backend selector across the rewrite. Claude stays
            // implicit (bare `muxpad agent …`) so existing panes' startup_cmd
            // never churns; codex/cursor get an explicit, allowlist-safe flag.
            const backendPart = backendId === 'claude' ? '' : ` --backend ${backendId}`;
            // Agent mode, taken from the PANE ROW (the source of truth), not
            // parsed back out of the previous command — a PATCH may have just
            // changed it. Agent mode stays implicit for the same
            // never-churn-existing-panes reason as claude above.
            const modePart = prevPane?.mode === 'chat' ? ' --mode chat' : '';
            const selfHealCmd = `muxpad agent${backendPart}${modePart}${modelPart} --resume ${frame.sid}`;
            const isReconnect = prevCmd === selfHealCmd;
            // Self-heal: the pane's startup command now resumes THIS session,
            // so the pane survives ptyd restarts and reboots.
            panes.setStartupCmd(paneId, selfHealCmd);
            if (!isReconnect) {
              panes.setFace(paneId, 'chat');
              emitPaneUpdated(paneId);
            }
            // A mid-turn reconnect: already-open chat clients still show an
            // idle composer (their session frame doesn't change shape), so
            // re-broadcast the running state — idempotent client-side.
            // The bus edge matters as much as the chat one: the server's
            // per-connection state was rebuilt from nothing, so to every bus
            // subscriber (a supervisor, `muxpad agent wait`, the Archiver)
            // this IS the start of the turn they can observe. Without it a
            // waiter that attached across the reconnect blocks to timeout on
            // a turn that will only ever emit `done`.
            // Did this pane leave a cut-off turn parked (see `partedTurns`)?
            // Settling it here is what makes a ws blip cost nothing: back
            // mid-turn and the turn simply never ended.
            const resumed = resumeParkedTurn(paneId, conn.turnActive);
            if (conn.turnActive) {
              bcast({ t: 'turn-start' });
              // …and that is why the bus may hear NOTHING here. A resumed
              // turn was never ended on the bus, so announcing a second
              // `start` for it would leave the pair unbalanced the other way
              // — two starts, one end — and `muxpad agent wait` would return
              // on the first end of a turn it had already been told about.
              // The chat clients still get their `turn-start` above: their
              // state WAS reset by the disconnect banner, and theirs is a
              // statement about this moment rather than a lifecycle pair.
              if (!resumed) emitTurn('start');
            } else {
              // AN IDLE RECONNECT CAN BE THE END OF A JOB NOBODY WILL REPORT.
              //
              // Every sub-chat's lifecycle hangs off a turn ENDING. A worker
              // killed mid-turn emits its `fatal` above, which arms a settle —
              // but a settle only decides once the runner is back, and a
              // respawn that takes longer than the settle window (a failed
              // first attempt, a ptyd outage) finds nothing left to decide
              // with and drops. The runner then comes back HERE, idle, and no
              // turn of its will ever end again: the round stays open, the row
              // reads `working` for ever, and only the next server restart
              // recovers it.
              //
              // So an idle hello re-asks the ordinary question. Arming is not
              // deciding — every condition is re-read a window later, and a
              // real turn-start disarms it — so this is safe for a worker that
              // came back to keep going.
              deps.onRunnerIdle?.(paneId);
            }
            emitChange();
            // Converge the runner on the DB's mode. A runner that booted from
            // a startup_cmd predating a mode change (or a hand-typed `muxpad
            // agent`) would otherwise run the wrong contract until its next
            // respawn. Equal-mode frames are a no-op backend-side, so the
            // common case costs nothing; a genuine mismatch surfaces as the
            // one-time <muxpad-mode> note on the next message.
            if (prevPane) sendToRunner(paneId, { t: 'mode', mode: prevPane.mode });
            // Runner is back — resume feeding any queue that was waiting for it
            // (server restart, ws blip, crash+respawn). No-op if it reconnected
            // mid-turn (turnActive) or the queue is empty.
            drainQueue(paneId);
          } else if (frame.t === 'turn-start') {
            conn.turnActive = true;
            conn.spokeThisTurn = false;
            // NOT UNCONDITIONALLY, and not on a timer either.
            //
            // A Stop can be issued BEFORE the runner's turn-start reaches us —
            // the send is relayed, the user stops it a beat later, and the
            // runner announces the turn it is already cancelling. Clearing
            // here erased the Stop and the turn spoke. A five-second grace
            // fixed that and bought a worse one: stop A, send B, and B's
            // perfectly good answer was suppressed too, because B started
            // inside A's window.
            //
            // A NEW SEND IS THE SIGNAL, not the clock. The user asking for
            // something is unambiguous evidence they want to hear the answer,
            // and it is already recorded — `lastSendAt` moves on every relay.
            // So the mark survives only while no send has happened since.
            if (conn.lastSendAt > conn.stoppedAt) conn.stoppedThisTurn = false;
            streamBufs.set(paneId, '');
            agents.setStatus(paneId, 'running');
            // Busy propagates via the cache's own paneChange → pane.updated
            // event; no agent_session.updated here — emitting per turn made
            // every open view refetch the session twice per turn.
            deps.cache.setAgentBusy(paneId, true);
            // Stamp the turn with the message that started it, and CONSUME the
            // stamp — see `pendingSendText`. A turn with no pending send (cron,
            // wakeup, a resume that picks up mid-thought) broadcasts bare, which
            // is what tells a listening client "this one isn't yours".
            const startedBy = conn.pendingSendText;
            conn.pendingSendText = null;
            // ── AND THE CRON FLAG BELONGS TO THIS TURN, NOT THE LAST ──────
            // It was set when a send was relayed and cleared by nothing else,
            // so after a cron finished, the next AUTONOMOUS turn — a wakeup, a
            // background completion — inherited its notification suppression
            // and went unannounced until some unrelated send overwrote the
            // flag. Reproduced over real sockets, and it affects panes with no
            // voice session at all.
            //
            // A turn nobody sent carries no marker, which is exactly the
            // question `parseCronMarker` answers, so the stamp decides it: a
            // stamped cron turn is from a cron, anything else is not.
            conn.turnFromMachine = startedBy ? isMachineMessage(startedBy) : false;
            bcast({ t: 'turn-start', ...(startedBy ? { text: startedBy } : {}) });
            emitTurn('start');
          } else if (frame.t === 'stream') {
            if (typeof frame.delta !== 'string') return;
            appendStreamBuf(paneId, frame.delta);
            bcast({ t: 'stream', delta: frame.delta });
          } else if (frame.t === 'speak' || frame.t === 'speak-delta') {
            // The agent's SPEECH, relayed the moment it exists, for a consumer
            // that has to act on it (voice) rather than draw it.
            //
            // Relayed and NOTHING ELSE — deliberately. It does not touch
            // `streamBufs`: that buffer is the scratchpad preview the chat
            // replays on a mid-turn reconnect, and a reply is not scratchpad.
            // It does not touch turn state, unread, or the push body; those are
            // already decided at turn-done from the same replies. The one job
            // here is latency.
            //
            // It also cannot double-render. The chat client's frame handler is
            // an if/else chain with no branch for these kinds, so the text UI
            // ignores them structurally — not by deduping against the
            // transcript, which would be a rule two sides have to keep
            // agreeing on. The transcript tail stays the only thing that draws
            // a reply bubble.
            if (typeof frame.id !== 'string' || !frame.id) return;
            if (frame.t === 'speak') {
              if (typeof frame.text !== 'string' || !frame.text) return;
              conn.spokeThisTurn = true;
              bcast({ t: 'speak', id: frame.id, text: frame.text, n: frame.n });
            } else {
              if (typeof frame.delta !== 'string' || !frame.delta) return;
              bcast({ t: 'speak-delta', id: frame.id, delta: frame.delta });
            }
          } else if (frame.t === 'usage') {
            // team-muxpad M7: spend for the cost caps (team/costs.ts).
            if (typeof frame.session === 'string' && typeof frame.total_usd === 'number') {
              if (
                recordUsage(deps.db, {
                  paneId,
                  session: frame.session,
                  totalUsd: frame.total_usd,
                }) > 0
              )
                onSpend(deps.db, paneId, {
                  disableCron: (id) => new CronStore(deps.db).setEnabled(id, false),
                });
            }
          } else if (frame.t === 'turn-done') {
            conn.turnActive = false;
            // SNAPSHOT BEFORE THE CLEAR. The task continuation below must not
            // hand work back to a chat that is waiting on a question, and the
            // very next line destroys the only record that it was — which is
            // not a hypothetical: the e2e for it failed on exactly this
            // ordering, sending a continuation over an open question card.
            const askedSomething = conn.pendingQuestions.size > 0;
            conn.pendingQuestions.clear();
            withdrawRouted(paneId);
            // Retire the correlation stamp with the turn. Normally turn-start
            // already consumed it, but a `turn-done` can arrive with NO
            // preceding `turn-start` — a Stop that cancels a send the runner
            // had queued reports exactly that — and the stamp would otherwise
            // outlive the send it names and be worn by the next autonomous
            // turn. See `pendingSendText`.
            conn.pendingSendText = null;
            // No question outlives its turn (the runner resolves them all on
            // interrupt/result), so the blocked state can't either.
            deps.cache.setBlocked(paneId, false);
            // conn.subagents is deliberately NOT cleared here. A
            // run_in_background Task routinely outlives the turn that launched
            // it; wiping the roster at turn-done is exactly what made those
            // subagents vanish from the sidebar and the in-pane list the moment
            // the turn ended — with no way to rebuild, since the roster rode
            // only the (now-empty) session snapshot. Entries leave on their
            // runner's `done` frame or on teardown, and nowhere else.
            // ── AN AGENT-MODE TURN GETS A VOICE ────────────────────────
            //
            // A voice session hears exactly one thing: `speak` frames. Those
            // come from the `reply` tool, and `reply` is registered in Chat
            // mode ONLY — deliberately, because when it was offered in both,
            // 3 of 5 live Agent turns called it AND wrote a closing recap, so
            // the user got the same answer twice, the second time in the
            // third person. Not offering it is the mechanism.
            //
            // The consequence was that voice could not exist in Agent mode at
            // all. It can: an Agent-mode turn's plain text IS its answer (the
            // contract says so in those words — "write your answer as ordinary
            // text and make it the LAST thing in your turn; muxpad delivers
            // it"), and the whole turn's prose is already here in the stream
            // buffer. So the server says it on the turn's behalf.
            //
            // WHY THE SERVER AND NOT THE RUNNER: every backend emits `stream`,
            // so one site here covers claude, codex and cursor, and none of
            // them needs to learn what a voice session is. It also cannot
            // double-speak — `spokeThisTurn` is set by the only other source
            // of `speak` frames there is.
            //
            // It is NOT a second written reply. This frame is relayed to
            // voice and to nothing else: the chat UI has no branch for
            // `speak` (see the note on the relay above), and in Agent mode
            // the prose is already on screen as prose.
            if (
              frame.ok !== false &&
              // A turn the user STOPPED reports ok — it stopped cleanly — so
              // `ok` cannot tell the two apart, and speaking the scratchpad of
              // a turn somebody cut short is the one thing this whole
              // mechanism exists to avoid.
              !conn.stoppedThisTurn &&
              !conn.spokeThisTurn &&
              panes.getById(paneId)?.mode !== 'chat'
            ) {
              const spoken = spokenAnswerFrom(streamBufs.get(paneId));
              // A turn that wrote nothing at all (pure tool work) has nothing
              // to say, and inventing a sentence is the one thing this whole
              // mechanism exists to avoid.
              if (spoken) {
                bcast({ t: 'speak', id: `agent:${paneId}:${Date.now()}`, text: spoken, n: 1 });
              }
            }
            streamBufs.delete(paneId);
            agents.setStatus(paneId, 'idle');
            deps.cache.setAgentBusy(paneId, false);
            bcast({
              t: 'turn-done',
              ok: frame.ok !== false,
              ...(frame.error ? { error: frame.error } : {}),
            });
            // ─── THE DONE FRAME'S COUNT IS AUTHORITATIVE, SO WRITE IT BACK ──
            //
            // `conn.backgroundLive` was written in exactly two places: zeroed
            // when a runner registers, and set by a `background` frame. And
            // the runner "only speaks when the number CHANGES" — so a `live:
            // 0` that never arrives (the command was killed, the frame was
            // dropped, the task was stopped from outside) leaves the count
            // stuck above zero FOREVER, and `getStatus` reads
            // `backgroundCounts > 0` as `working`. The result is a chat whose
            // row says it is doing something with nothing to show, until the
            // runner happens to respawn.
            //
            // Unlike the subagent roster, which has a reaper, tombstones and a
            // changedAt to decay against, background counts had no
            // reconciliation of any kind. They do not need a reaper: every
            // turn-done already carries a fresh count, and a count that can
            // only be refreshed by a change is exactly the thing that should
            // be re-read from an authoritative frame. A timeout would be
            // WRONG here — with no keepalive there is nothing to distinguish
            // a genuinely long job from a lost completion, and a 17-minute
            // test run is a normal thing to be waiting on.
            if (typeof frame.background === 'number') {
              conn.backgroundLive = frame.background;
              // The done frame carries the COUNT only, so the list can just be
              // emptied when the count is zero — a `background` frame is the
              // only thing that can repopulate it, and it always will.
              if (frame.background === 0) conn.backgroundCommands = [];
              deps.cache.setBackgroundCount(paneId, frame.background);
            }
            // `done` regardless of ok — the turn ENDED (an errored turn is
            // still a finished wait); a dying runner reports `fatal` below.
            emitTurn(
              'done',
              typeof frame.background === 'number' ? frame.background : undefined,
              frame.ok === false,
            );
            // Living sidebar: a finished turn is the single most meaningful
            // "something happened here" signal, so it bypasses the throttle.
            activity.touchPane(paneId, { force: true });
            // Chat-native agents never ring BEL, so the attention-push path
            // can't see them — notify turn completion here instead. Gated on
            // interactivity: a turn answered within the suppress window of
            // the user's own chat send is a conversation they're actively
            // driving (every reply would buzz their phone mid-chat).
            // Long-running turns (the user walked away) and autonomous
            // wakeup/cron turns (no recent send) do push.
            // ─── A SILENT TURN HAS NOTHING TO PUSH ABOUT ──────────────────
            // The bold mark below already asks this (`frame.silent !== true`)
            // and the push did not, so the two channels disagreed about the
            // same turn: a scheduled job that is TOLD to say nothing left the
            // row unbolded — correctly — and still vibrated a phone, every
            // fire, for ever.
            //
            // Found on `feed-card`, a */30 cron whose whole job is to
            // rewrite a card: "every hour or so it sends me a push
            // notification about a card being updated". The quiet channel was
            // quiet and the loud one was not, which is exactly backwards.
            //
            // A FAILED silent turn still pushes: `silent` is already false for
            // those (see isSilentTurn), because an error is news whatever was
            // or wasn't said.
            // ─── AND NOBODY IS LOOKING AT IT ──────────────────────────────
            //
            // `lastHumanSendAt` answers "when did you last TYPE", and the
            // question is "are you LOOKING" — the same mismatch this file
            // already records for the bold mark, which was moved OUT of this
            // gate for it. For the push it fails the other way: ANY turn over
            // two minutes buzzes a phone, including the one you are sitting
            // there watching.
            //
            // Measured across this install's agent logs: 938 of 4,094 turns
            // (23%) ran past the threshold, 463 of them in a single
            // foreground chat. Reported as "I keep getting a ton of push
            // notifications".
            //
            // `chatClients` is the live answer and is already trusted for the
            // decision this file calls the one unforgivable version of its
            // feature — parking a chat somebody is reading. A chat nobody has
            // open still pushes, which is the case the feature is for.
            //
            // An EXPLICIT `notify` is untouched: the agent was told to
            // interrupt somebody, and that judgement outranks this one.
            // ─── AND A CRON FIRE DOES NOT PUSH ON ITS PROSE ───────────────
            //
            // The runner already answers this (`proseSpeaks`, silent-turn.ts):
            // muxpad's instructions say a scheduled turn is machinery end to
            // end, the chat refuses to promote a fire's prose
            // (MACHINE_TURN_VARIANTS), and `muxpad say` is the one channel
            // that speaks. So `frame.silent` should already be true here.
            //
            // It is asked AGAIN, here, because that answer lives in a
            // long-lived process. `nw-hourly` kept buzzing a phone after the
            // runner fix shipped — its runner had been up for seven days, so
            // the fix was simply not in it, and the second screenshot said
            // "Quiet.", which is the agent's own prose being read as news.
            //
            // The server restarts on every deploy; a runner does not, and must
            // not be respawned to deliver a fix (it would kill background
            // subagents and wakeups). A push channel that has now leaked twice
            // gets the half that ships immediately.
            //
            // An explicit `notify` is untouched: it does not come through
            // here, and the agent judging that it must interrupt somebody
            // outranks every heuristic in this file.
            if (
              frame.silent !== true &&
              // …EXCEPT A FAILURE, which is news whatever started the turn and
              // whatever it said. Caught by the test on the first run: the
              // gate was unconditional and took the error notification with
              // it, which is the one thing a scheduled job most needs to be
              // able to send — nobody is watching it.
              (!conn.turnFromMachine || frame.ok === false) &&
              !chatClients.has(paneId) &&
              Date.now() - conn.lastHumanSendAt > INTERACTIVE_PUSH_SUPPRESS_MS
            ) {
              // …unless the agent just notified DELIBERATELY. It already said
              // the specific thing; "finished its turn" landing on top of it a
              // few seconds later is a second buzz carrying less information
              // than the first. The unread mark below still goes up — that is
              // the quiet channel, and it costs nobody a vibration.
              if (Date.now() - conn.lastExplicitNotifyAt >= EXPLICIT_NOTIFY_MIN_GAP_MS) {
                // Prefer a snippet of what the agent actually said over the
                // generic "finished its turn".
                deps.notifyPane?.(
                  paneId,
                  frame.ok !== false ? frame.summary?.trim() || 'finished its turn' : 'turn failed',
                );
              }
            }
            // ─── THE BOLD MARK — OUTSIDE THE PUSH GATE ────────────────────────
            // Reported as "the sidebar isn't consistent in marking tabs that
            // have new messages in bold", and it was not: this used to sit
            // INSIDE the `lastHumanSendAt` gate above, so whether a finished
            // turn bolded its row depended on how long the turn took. Send a
            // message, switch tabs, turn lands in 90 seconds → no mark. The
            // identical turn taking three minutes → mark. Same chat, same
            // reader, opposite answers.
            //
            // The gate's stated reason — "a turn you're actively driving isn't
            // unread (you're watching it)" — is a question about LOOKING, and
            // `lastHumanSendAt` answers a question about TYPING. Those come
            // apart the instant you send something and go elsewhere, which is
            // the single commonest way to use this thing.
            //
            // The right test already exists and is exact: TabView clears the
            // mark on the tab you actually have open, keyed on a signature that
            // moves when a turn finishes (see `seenSignature`). So a reader who
            // is watching never sees a bold row, a reader who is not always
            // does, and neither answer depends on a clock.
            //
            // The PUSH keeps the gate. A vibration during a conversation you
            // are driving is a real cost; a bold name is not — it is the quiet
            // channel, and it is the channel a navigator is for.
            //
            // …unless that same turn just RETIRED the chat. `emitTurn('done')`
            // above is a synchronous bus emit, so ChatRetirer has already run
            // by the time control reaches here and has already cleared this
            // pane's marks — re-setting one puts the row back into the exact
            // state retirement exists to end (`done: true` wearing a READY
            // dot), and nothing will ever clear it again, because nobody opens
            // a tab that finished last week. The mark is not needed either way:
            // a retired sub-chat delivered its result to the parent, which is
            // what "reviewed" was asking about.
            //
            // …AND UNLESS THE TURN SAID NOTHING. Reported as "@Investing keeps
            // showing as new message but nothing is happening there": that
            // chat carries six scheduled jobs, one of them hourly, and the
            // hourly one refreshes a card and is told in its own prompt to
            // "say nothing". Every fire was a turn, every turn-done bolded the
            // row, and the row then promised something to read that the log
            // did not contain — the mark means "there is something new here",
            // and there was not.
            //
            // The runner answers this, because it is the only party that can:
            // prose, a reply and a `muxpad say` arrive by three different
            // routes and `silent` is the one bit that covers all three (see
            // silentField in backends/claude.ts). It is only ever set for a
            // turn NOBODY TYPED — a human-started turn that ends quiet still
            // marks, because somebody is waiting on it.
            //
            // A backend that never sends the field keeps today's behaviour
            // exactly, which is the right failure direction: an extra bold
            // mark is noise, a missing one loses news.
            //
            // …AND THE SAME RULE AS THE PUSH GATE, FOR THE SAME REASON — which
            // is the half of this that was missing and the reason the symptom
            // came back. `silent` is sent by the RUNNER, and a runner is not
            // respawned to deliver a fix (it would kill background subagents
            // and wakeups): the panes that fire the most crons are the
            // longest-lived, so the one place the fix was most needed is the
            // one place it could not reach. The Investing chat's runner was
            // three weeks old and had never heard of the field.
            //
            // So a CRON FIRE marks only when its runner positively says it
            // spoke. Absent field = no mark, which inverts the usual failure
            // direction for scheduled turns only — and it is the direction
            // muxpad's own contract already promises: a fire's prose never
            // reaches the conversation (`cron` is in MACHINE_TURN_VARIANTS),
            // so a mark on it promises something to read that the log does not
            // contain. "@Investing keeps showing as new message but nothing is
            // happening there."
            //
            // A FAILURE still marks, whatever started the turn and whatever it
            // said — the same exception the push gate makes, and for the same
            // reason: nobody is watching a scheduled job, so its errors are
            // the news it most needs to be able to deliver.
            // …AND THE SAME IS TRUE OF EVERY OTHER MACHINE-STARTED TURN.
            // This was `cronSaidNothing` and the rule was right; its reach was
            // not. A sub-chat's report arriving is WORK ARRIVING, not a person
            // asking — the parent owes the child a review and owes the user
            // nothing until it has something to say. The owner's principle,
            // verbatim: "sub chats should be a technical detail of main
            // chats… the whole idea is that they do not bother me and I
            // interface with the main chats that utilize the sub chats as a
            // way to get shit done and not to bug me."
            const machineSaidNothing =
              conn.turnFromMachine && frame.silent !== false && frame.ok !== false;
            if (!chatHasLeftTheLiveList(paneId) && frame.silent !== true && !machineSaidNothing) {
              panes.setUnread(paneId, true);
              emitPaneUpdated(paneId);
            }
            // ─── DID THIS CHAT SAY IT WAS NOT FINISHED? ────────────────
            //
            // Decided BEFORE the drain, deliberately: `queued > 0` is one of
            // the stop conditions, so the decision has to see the queue as it
            // was. If anything is waiting, that IS the next step and the drain
            // below is what runs it — a continuation here would jump a human's
            // place in the line.
            //
            // The whole rule is chat/task-continue.ts, pure and model-free.
            // What happens here is only the two halves it cannot do: read the
            // live turn's state, and put the message on the ordinary send road
            // so a continuation is indistinguishable from any other message —
            // same durable queue, same one-per-turn drain, same Stop button.
            const openTask = tasks.openFor(panes.getById(paneId)?.tab_id ?? '');
            const carryOn = shouldContinue(openTask, {
              queued: queue.count(paneId),
              blocked: askedSomething,
              stopped: conn.stoppedThisTurn,
              turnFailed: frame.ok === false,
              // THE SAME NUMBER THE DONE FRAME ALREADY CARRIES. It was read
              // three hundred lines up to decorate `agent_turn` and never
              // consulted here, so a chat parked on a background subagent got
              // its task handed back anyway — three times, in that chat's case,
              // each turn able to say only "still running". `conn` is the
              // fallback for a frame that omitted the field.
              background:
                typeof frame.background === 'number' ? frame.background : conn.backgroundLive,
            });
            // Consume the stop flag now that this turn's voice gate, bus event,
            // and task-continue decision have all read it. Leaving it set until
            // `lastSendAt > stoppedAt` poisoned any subsequent AUTONOMOUS turn
            // (which never advances `lastSendAt`) with `stopped: true`.
            conn.stoppedThisTurn = false;
            // Turn finished → feed the next queued message. This is the loop
            // that drains a batch with no browser open: turn-done → drain →
            // turn-start → … until the queue empties.
            drainQueue(paneId);
            drainOthers(paneId);
            if (carryOn.continue && openTask) {
              const text = renderTaskContinuation(
                { id: openTask.id, attempt: carryOn.attempt, limit: carryOn.limit },
                openTask,
              );
              // Stamp FIRST. A send that is relayed and then fails to record
              // its own attempt is an unbounded loop — the budget would never
              // move and `continued_from` would stay null, so every turn-done
              // would hand the same task back forever. Spending the attempt
              // before the send can only ever cost one continuation.
              tasks.noteContinuation(openTask.id);
              const out = submitSend(paneId, text);
              if (out.status === 'rejected')
                console.warn(
                  `[task] pane ${paneId}: continuation ${carryOn.attempt} refused — ${out.reason}`,
                );
            }
          } else if (frame.t === 'question') {
            if (typeof frame.qid !== 'string' || !Array.isArray(frame.questions)) return;
            const firstOpen = conn.pendingQuestions.size === 0;
            conn.pendingQuestions.set(frame.qid, frame.questions);
            // D5: "needs input" had NO representation in the nav. The question
            // reached chat sockets and a push and touched nothing else, so a
            // chat parked on ask_user read as plain idle in the sidebar — the
            // highest-value missing state. It is now the top-precedence one.
            // No emitPaneUpdated here: setBlocked fans a `paneChange` on the
            // status edge, and the main entry already forwards that as a
            // DECORATED pane.updated. Emitting again would double every
            // blocked edge on the bus — invisible to the web client (which
            // dedups) but wrong for anything counting edges.
            deps.cache.setBlocked(paneId, true);
            // Only the FRONT of the queue reaches the clients. A chat client
            // holds ONE question card (`setQuestion` in ChatPane), so
            // broadcasting a second question while the first is unanswered
            // replaces the card — which is precisely how the first one used to
            // become unanswerable. Held questions are released by the
            // `question-done` branch below, in order.
            //
            // This also gives the runner's reconnect re-emit the right shape
            // for free: `onConnected` replays every pending frame into a fresh
            // (empty) conn, so the oldest lands first and is the one shown.
            if (firstOpen) presentQuestion(frame.qid, frame.questions);
          } else if (frame.t === 'question-done') {
            const wasFront = conn.pendingQuestions.keys().next().value === frame.qid;
            conn.pendingQuestions.delete(frame.qid);
            // Unblock only when NOTHING is left. The single-slot version
            // unblocked on whichever question happened to be in the slot, so
            // answering the second of two dropped the pane out of `blocked`
            // while the first still held a tool call frozen.
            if (conn.pendingQuestions.size === 0) deps.cache.setBlocked(paneId, false);
            // Harmless for a held qid the clients never saw — their handler is
            // qid-guarded (`q?.qid === msg.qid ? null : q`).
            bcast({ t: 'question-done', qid: frame.qid });
            const routedTo = questionRoutes.release(paneId, frame.qid);
            if (routedTo) bcastToPane(routedTo, workerQuestionDoneFrame(paneId, frame.qid));
            // The card just cleared and someone is next in line: promote them.
            // Without this the user answers one question and the pane sits
            // `blocked` with no card, which is the same wedge one level down.
            if (wasFront) {
              const next = conn.pendingQuestions.entries().next();
              if (!next.done) presentQuestion(next.value[0], next.value[1]);
            }
          } else if (frame.t === 'notify') {
            // The `notify` TOOL — the agent deciding this one is worth a phone.
            //
            // Deliberately NOT under the turn-done path's interactivity gate.
            // That gate ("only push if the user hasn't typed for two minutes")
            // is a guess about whether anyone is watching, and this frame is
            // the agent OVERRIDING that guess with knowledge the gate does not
            // have. A five-second turn that discovers the production database
            // is down must be able to ring.
            //
            // Presence is a different question and is still respected, inside
            // the notifier: "nobody is watching" is a guess, "this device
            // reported a keystroke nine seconds ago" is an observation. A
            // backgrounded tab does not heartbeat (web/src/lib/presence.ts
            // requires visible + real interaction), so the at-my-desk case
            // still reaches the desktop.
            if (typeof frame.nid !== 'string' || !frame.nid) return;
            const ack = (status: NotifyStatus) =>
              sendToRunner(paneId, { t: 'notify-result', nid: frame.nid, status });
            const body =
              typeof frame.text === 'string' ? frame.text.replace(/\s+/g, ' ').trim() : '';
            if (!body || !deps.notifyPane) {
              ack('unavailable');
              return;
            }
            const now = Date.now();
            if (now - conn.lastExplicitNotifyAt < EXPLICIT_NOTIFY_MIN_GAP_MS) {
              console.warn(
                `[ws] pane ${paneId}: notify dropped — one per ${EXPLICIT_NOTIFY_MIN_GAP_MS / 1000}s (agent called it again after ${Math.round((now - conn.lastExplicitNotifyAt) / 1000)}s)`,
              );
              ack('rate-limited');
              return;
            }
            const outcome = deps.notifyPane(
              paneId,
              body.length > NOTIFY_BODY_MAX ? `${body.slice(0, NOTIFY_BODY_MAX - 1)}…` : body,
              // THE ONE EXPLICIT PUSH. Everything else that reaches a phone —
              // a turn ending, a question appearing, a bell — is automatic and
              // is refused for a sub-chat (see createPaneNotifier). An agent
              // calling `notify` was told to interrupt somebody, which is the
              // instruction that gate is waiting for.
              { explicit: true },
            );
            // Only a push that WENT OUT starts the clock. One held because the
            // user is looking at the screen, or dropped for want of a
            // subscription, has cost them nothing — so it must not cost the
            // next, genuinely urgent call its window.
            if (outcome === 'sent') conn.lastExplicitNotifyAt = now;
            ack(outcome);
          } else if (frame.t === 'attachment') {
            // A RUNNER ASKING FOR AN ATTACHMENT IT CANNOT SEE. A message names
            // the file by this machine's path, and a runner on a remote host
            // has no such file — it asks here, on the socket it already has,
            // and gets the bytes back on the same one. See protocol.ts.
            //
            // The name is untrusted (a remote host sent it): the same
            // basename-and-extension guard as the HTTP serve route.
            if (typeof frame.id !== 'string' || !frame.id) return;
            const name = typeof frame.name === 'string' ? frame.name : '';
            const got = deps.dataDir
              ? readAttachmentForRelay(deps.dataDir, frame.name)
              : ({ ok: false, reason: 'this server keeps no attachments' } as const);
            sendToRunner(
              paneId,
              got.ok
                ? { t: 'attachment-data', id: frame.id, name, b64: got.b64 }
                : { t: 'attachment-missing', id: frame.id, name, reason: got.reason },
            );
          } else if (frame.t === 'report') {
            // THE WORKER'S OWN SENTENCE, for the round it is in. Not written
            // and not delivered here: a report belongs to a ROUND, the round
            // is still open while the turn runs, and the writer picks it up at
            // the close — which is also what makes "call again if it changes"
            // true rather than a race between two writes.
            if (typeof frame.text !== 'string') return;
            const tabId = panes.getById(paneId)?.tab_id;
            if (!tabId) return;
            try {
              deps.onReportStated?.(tabId, frame.text);
            } catch (err) {
              // A report is worth more than the bookkeeping around it, and the
              // generator still covers this worker.
              console.error('[report] stating failed', err);
            }
          } else if (frame.t === 'background-done') {
            const c = frame.command;
            if (!c || typeof c.taskId !== 'string' || typeof c.status !== 'string') return;
            const list = (backgroundEnded.get(paneId) ?? []).filter((e) => e.taskId !== c.taskId);
            list.push(c);
            backgroundEnded.set(paneId, list.slice(-BACKGROUND_ENDED_CAP));
            bcastToPane(paneId, { t: 'background-done', command: c });
          } else if (frame.t === 'task-output') {
            // A background command's output tail, answering a chat's ask. To
            // every open view of the pane rather than the one that asked: the
            // runner frame does not say who, the payload is capped at 8 KiB by
            // the SDK, and it is only ever produced while somebody is looking.
            if (typeof frame.taskId !== 'string') return;
            bcastToPane(paneId, {
              t: 'task-output',
              taskId: frame.taskId,
              ...(typeof frame.output === 'string' ? { output: frame.output } : {}),
              ...(typeof frame.totalBytes === 'number' ? { totalBytes: frame.totalBytes } : {}),
              ...(frame.truncated === true ? { truncated: true } : {}),
              ...(typeof frame.error === 'string' ? { error: frame.error } : {}),
            });
          } else if (frame.t === 'background') {
            // THE DRAIN IS THE EDGE THAT MATTERS. A worker whose turn ended
            // with a command still running was left un-settled on purpose (see
            // emitTurn's `background`), and a command that finishes WITHOUT
            // starting a new turn produces no other frame — so without this it
            // would never be retired at all.
            //
            // Reported as a `done` with nothing outstanding, which is exactly
            // what it is: the same event the settle is armed from, arriving at
            // the moment the work actually stopped rather than at the moment
            // the turn did. A pane mid-turn is skipped — its own turn-done is
            // the authority and will carry the then-current count.
            if (typeof frame.live !== 'number') return;
            // THE CHAT WANTS THIS TOO. A backgrounded command is the one piece
            // of still-running work the cockpit showed NOTHING for: no row, no
            // mark, no way to know it was there until its completion notice
            // arrived minutes later. Remembered for (re)connects and
            // broadcast for the open ones.
            conn.backgroundLive = frame.live;
            conn.backgroundCommands = Array.isArray(frame.commands) ? frame.commands : [];
            // AND THE RAIL. The chat showed a chip while the row beside it read
            // idle — "this doesn't cause the chat to show a working indicator
            // in the sidebar". Same treatment as the subagent roster, which is
            // the precedent the owner named: work that outlives a turn still
            // means the chat is busy.
            deps.cache.setBackgroundCount(paneId, frame.live);
            bcastToPane(paneId, {
              t: 'background',
              live: frame.live,
              commands: conn.backgroundCommands,
            });
            if (frame.live === 0 && !conn.turnActive) {
              // RE-LATCH THE STOP FIRST. `stoppedThisTurn` is consumed at
              // turn-done, and this hand-back happens later — between turns,
              // when the last background command finally exits. The question
              // here is not "was the last turn stopped" but "is a Stop still
              // the most recent thing the user did on this pane", which is
              // exactly what these two stamps answer. Both readers below need
              // it: the bus event the anti-yield gate subscribes to, and the
              // task hand-back. Stop means stop; a background job finishing is
              // not permission to carry on.
              conn.stoppedThisTurn = conn.stoppedAt > conn.lastSendAt;
              emitTurn('done', 0);
              // …and the task that deferred to this work gets its turn back.
              // See handBackTask: no turn-done is coming, so this is the only
              // place that can notice the block cleared.
              handBackTask(paneId, {
                queued: queue.count(paneId),
                blocked: conn.pendingQuestions.size > 0,
                stopped: conn.stoppedThisTurn,
                turnFailed: false,
                background: 0,
              });
            }
          } else if (frame.t === 'subagent') {
            if (!frame.progress || typeof frame.progress.toolUseId !== 'string') return;
            if (frame.progress.done) {
              conn.subagents.delete(frame.progress.toolUseId);
              conn.subagentChangedAt.delete(frame.progress.toolUseId);
              conn.subagentReaped.delete(frame.progress.toolUseId);
            } else {
              const id = frame.progress.toolUseId;
              const tomb = conn.subagentReaped.get(id);
              if (tomb !== undefined) {
                // We retired this row for stalling. The runner does not know
                // that and keeps re-announcing it every 5s. Ignore the echo —
                // otherwise the reap never sticks and the count flaps forever.
                // Real progress lifts the tombstone and the row comes back.
                if (!isMaterialProgress(tomb, frame.progress)) return;
                conn.subagentReaped.delete(id);
              }
              // Stamp only on real news. A keepalive re-announce is byte-identical
              // to what we hold, and must NOT restart the stall clock — otherwise
              // a ghost keeps itself alive with the runner's own heartbeat.
              if (isMaterialProgress(conn.subagents.get(id), frame.progress))
                conn.subagentChangedAt.set(id, Date.now());
              conn.subagents.set(id, frame.progress);
            }
            // Independent backstop on the SERVER's copy. The runner caps its own
            // roster, but runners are version-skewed by design — they only pick
            // up new code when their pane respawns, and a pre-durable runner
            // never sends a `done` frame at all, so this map grew for the life
            // of the process (live pane, 2026-08: 19 entries, 7 real). The cap
            // is a bound, never a policy: it drops the OLDEST insertion, so a
            // leak can no longer render an absurd number in the status rail.
            const evicted = evictOverflowEntries(conn.subagents);
            for (const id of evicted) conn.subagentChangedAt.delete(id);
            // An eviction must LOOK like an end to every client, or the rows
            // linger until the next 10s session poll happens to notice.
            for (const id of evicted)
              bcast({ t: 'subagent', progress: { toolUseId: id, steps: 0, done: true } });
            // Loud, but once a minute per pane: a leaking runner sends one of
            // these per frame, and the log must stay readable.
            if (evicted.length > 0 && Date.now() - conn.lastOverflowWarnAt > OVERFLOW_WARN_MS) {
              conn.lastOverflowWarnAt = Date.now();
              console.warn(
                `[ws] pane ${paneId}: subagent roster over ${MAX_PANE_SUBAGENTS} — evicting the oldest entries. A runner end-path is leaking (stale runner build?).`,
              );
            }
            // The roster is a status SOURCE, not a decaying hint: a non-empty
            // roster means "work is running here" whether or not a turn is.
            // setSubagentCount is edge-triggered on the COUNT, so the runner's
            // 5s keepalive (which re-sends the same ids) fans no events.
            syncSubagentCount(paneId);
            bcast({ t: 'subagent', progress: frame.progress });
          } else if (frame.t === 'status') {
            // Validate off the wire — version-skewed runners are NORMAL
            // (they only pick up new code when their pane respawns), and an
            // unvalidated frame cached here would be re-delivered in every
            // hello and crash clients at render. Merge rather than replace:
            // the models list rides only fetch frames, but reconnect hellos
            // must still carry the last known list.
            const clean = sanitizeAgentStatus(frame);
            if (!clean) return;
            // Remember this backend's model list so the LAUNCH picker (which
            // runs before any session exists) can offer real models instead of
            // only "Default". See agent-model-catalog.ts.
            recordModelCatalog(deps.db, conn.backend, clean.models);
            const merged = {
              t: 'status' as const,
              ...clean,
              ...(clean.models ? {} : conn.status?.models ? { models: conn.status.models } : {}),
            };
            conn.status = merged;
            bcast(merged);
          } else if (frame.t === 'title') {
            // Runner-generated conversation title (SDK sessions get no
            // ai-title transcript records) — same rename policy as the
            // transcript-tail path: user-given names always win.
            if (typeof frame.title === 'string') applyAiTitle(paneId, frame.title);
          } else if (frame.t === 'fatal') {
            // A fatal means this runner is on its way out — it never survives
            // probation, so cancel the pending "recovered" timer and hand the
            // reason to the sweep, which decides between a plain retry and the
            // dead-session heal.
            clearProbation(paneId);
            const st = respawns.get(paneId) ?? { attempts: 0, lastAt: 0, gaveUp: false };
            st.fatal = typeof frame.error === 'string' ? frame.error : '';
            respawns.set(paneId, st);
            bcast({ t: 'error', message: `agent exited: ${frame.error}` });
            emitTurn('fatal');
          }
        });
        const teardown = () => {
          // Only tear down if this socket is still the registered runner —
          // a replaced (old) socket must not detach its successor.
          if (agentRunners.get(paneId) !== conn) return;
          // It didn't hold the pane for the probation window — leave the
          // respawn record standing so the attempt budget keeps counting.
          clearProbation(paneId);
          agentRunners.delete(paneId);
          agents.detachRunner(paneId);
          deps.cache.setRunnerOwned(paneId, false);
          deps.cache.setAgentBusy(paneId, false);
          deps.cache.setBlocked(paneId, false);
          // A dead runner's questions cannot be answered: clear them on both
          // the pane's own chat and any root chat they were routed to. A
          // reconnecting runner re-emits what it is really still holding.
          for (const qid of conn.pendingQuestions.keys())
            bcastToPane(paneId, { t: 'question-done', qid });
          conn.pendingQuestions.clear();
          withdrawRouted(paneId);
          // The runner's death is the ONE thing besides a finish notice that
          // retires roster entries: its subagents die with the process, and
          // nothing else will ever report them done. (A reconnecting runner
          // re-announces its live roster in onConnected, so a ws blip costs at
          // most a blink, not a permanently lost subagent.)
          conn.subagents.clear();
          conn.subagentChangedAt.clear();
          conn.subagentReaped.clear();
          // Registry-derived, and this conn has just left the registry — so
          // this is a zero, by the same rule as everywhere else.
          syncSubagentCount(paneId);
          // Registry-derived too — this conn has just left it.
          deps.cache.setBackgroundCount(paneId, 0);
          streamBufs.delete(paneId);
          // The dead runner's in-flight send dies with it; its stamp must not
          // outlive it (this conn object is still reachable from a closure
          // until GC, and a resurrected one starts from a fresh record anyway).
          conn.pendingSendText = null;
          if (conn.turnActive) {
            conn.turnActive = false;
            bcast({ t: 'turn-done', ok: false, error: 'agent disconnected' });
            // ── THE BUS IS TOLD LATE, BECAUSE THIS LAYER DOES NOT YET KNOW ──
            //
            // A turn was in flight when the SOCKET died, and that is all we
            // have observed. Two very different things produce it:
            //
            //   · the runner died — the turn's work is lost, and the pair has
            //     to be balanced or `muxpad agent wait` blocks to timeout and
            //     the Archiver misses its realtime enqueue;
            //   · the SOCKET died and the runner is fine. It retries every 2 s
            //     (agent-runner/index.ts) and hellos back mid-turn, still
            //     working. The heartbeat note below measured 382 of these in
            //     one pane in a day.
            //
            // Emitting `done` called the first case a success: a worker killed
            // mid-job reconnected idle, the settle read "connected and idle",
            // and the parent got a green card over half-done work. Emitting
            // `fatal` immediately called the SECOND case a crash, which is
            // worse — a cron `--new-tab` schedule writes a durable `kept` row
            // and wedges on max_open for ever, and `agent wait` exits 2 for a
            // worker that is still working, which an orchestrator reads as
            // "respawn it".
            //
            // So neither is emitted yet. The end is PARKED for a reconnect
            // grace, and the pane's own next move answers the question: back
            // mid-turn and the turn never ended, back idle (or never back at
            // all) and it ended badly.
            parkTurnEnd(paneId, conn.sid, conn.backend);
          }
          emitChange();
        };
        conn.teardown = teardown;
        ws.on('close', teardown);
        ws.on('error', teardown);
      });
      return;
    }
    // Chat view of an agent session: replay the tracked session's transcript
    // as normalized chat events, then stream live appends. Reading works even
    // while the TUI is the live writer (we only tail the JSONL, never the
    // terminal). Driving (composer → headless turn) is gated on single-writer:
    // see the message handler below.
    const chatMatch = url.pathname.match(/^\/ws\/chat\/([^/]+)$/);
    if (chatMatch) {
      const chatPaneId = chatMatch[1] as string;
      if (!panes.getById(chatPaneId)) {
        socket.destroy();
        return;
      }
      // team-muxpad M4: a private chat is invisible to non-owners; a team chat
      // is WATCHABLE by anyone and drivable only by its owner or an admin.
      if (!canSeePane(deps.db, upgradePrincipal, chatPaneId)) {
        socket.destroy();
        return;
      }
      const chatReadOnly = !canActOnPane(deps.db, upgradePrincipal, chatPaneId);
      wss.handleUpgrade(req, socket, head, (ws) => {
        keepAlive(ws);
        const send = (obj: unknown) => {
          if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
        };
        // Register for pane-wide broadcasts (turn lifecycle frames) and tell
        // the client whether a turn is ALREADY in flight — a socket that
        // reconnected mid-turn must restore its working/Stop state instead of
        // stranding the composer as idle.
        let clients = chatClients.get(chatPaneId);
        if (!clients) {
          clients = new Set();
          chatClients.set(chatPaneId, clients);
        }
        clients.add(send);
        deps.onChatPresence?.(chatPaneId, clients.size);
        // OPENING a parked chat should wake it, not make you wait for the next
        // sweep. The sweep is what does the waking — it is the one place that
        // knows how — but it runs on a 20s timer, and twenty seconds of a chat
        // that looks dead is how a feature meant to save memory gets reported
        // as a bug. Sending already nudges it for the same reason; this is the
        // other way in. Cheap: the sweep is single-flight and a pane with a
        // live runner falls out of it immediately.
        if (panes.isParked(chatPaneId)) void sweepDeadRunners();
        const unregister = () => {
          clients.delete(send);
          const remaining = clients.size;
          if (remaining === 0) chatClients.delete(chatPaneId);
          // Fires on BOTH 'close' and 'error' below, so it must stay idempotent
          // — reporting the same count twice is harmless; reporting it never
          // would leave a paid voice session running with nobody listening.
          deps.onChatPresence?.(chatPaneId, remaining);
        };
        ws.on('close', unregister);
        ws.on('error', unregister);
        // Review R1 (I3/V3): re-decided whenever access changes.
        const untrackChat = trackLiveSocket({
          db: deps.db,
          principal: upgradePrincipal,
          paneId: chatPaneId,
          close: () => {
            unregister();
            ws.close(4403, 'access revoked');
          },
        });
        ws.on('close', untrackChat);
        const bcast = (obj: unknown) => bcastToPane(chatPaneId, obj);
        // Session + tail lifecycle. The session row (and its current_sid) can
        // change AFTER this socket connects: `muxpad claude` launches later, a
        // SessionStart hook lands late, or a resume/compact/fork mints a new
        // id mid-turn. A tail bound once at connect goes silently stale in all
        // of those — the classic "I send messages and nothing comes back". So
        // re-sync on every agent_session.updated event for this pane (all the
        // store mutation points emit it), with a slow poll as the belt-and-
        // braces fallback: rebind the tail whenever the sid changes and push a
        // fresh `session` frame whenever the row's shape changes.
        let tail: TranscriptTail | null = null;
        /**
         * Set instead of `tail` when this pane's chat lives on another
         * machine: its history arrives over that host's link rather than from
         * a local file. Held so the socket closing can unwatch — otherwise the
         * host keeps tailing a chat nobody is looking at.
         */
        let remoteRelay: Parameters<NonNullable<typeof deps.hostLinks>['watch']>[1] | null = null;
        let tailSid: string | null = null;
        let lastHello = '';
        // Mode last delivered to this socket — the gate for the pane.updated
        // subscription below.
        let lastSentMode: AgentMode = BASELINE_AGENT_MODE;
        // Provisioning verdict last delivered, for the same gate.
        let lastSentProvision: string | null = null;
        // "Has anything been said here?" — shipped on the session frame so the
        // empty-state UI never has to GUESS from `events.length`, which is 0
        // for a beat on every reconnect while history replays asynchronously.
        // That guess made the "open instead" offer flash over real
        // conversations. Using the SAME predicate the conversion routes
        // enforce also means the offer and the server's refusal can never
        // disagree.
        //
        // Cached per sid and latched: messages don't un-say themselves, so
        // once it's true we stop re-reading the transcript. While it's false
        // the check short-circuits cheaply (no session row, or no transcript
        // file yet), so a quiet chat costs nothing on the 10s poll either.
        let msgProbeSid: string | null = null;
        let msgProbeResult = false;
        const paneHasMessages = (sid: string | null): boolean => {
          if (!sid) return false;
          if (msgProbeSid === sid && msgProbeResult) return true;
          if (msgProbeSid !== sid) {
            msgProbeSid = sid;
            msgProbeResult = false;
          }
          msgProbeResult = agentPaneHasMessages(deps.db, chatPaneId);
          return msgProbeResult;
        };
        /**
         * Render a chat whose history lives on another machine.
         *
         * Subscribed over that host's link instead of tailed here: the host
         * runs the same reader against its own disk and pushes rendered
         * events, which land in the SAME sink a local tail feeds — so the
         * browser cannot tell the difference.
         */
        const watchRemote = (): void => {
          const relay = (m: {
            paneId: string;
            kind: 'events' | 'title' | 'unavailable';
            phase?: string;
            events?: unknown[];
            title?: string;
            reason?: string;
          }) => {
            if (m.kind === 'events')
              send({ t: 'events', phase: m.phase ?? 'live', events: m.events ?? [] });
            else if (m.kind === 'title' && m.title) applyAiTitle(chatPaneId, m.title);
            else if (m.kind === 'unavailable')
              // `message`, not `text` — that is the field every other notice
              // on this socket uses, and the wrong one renders as undefined.
              send({ t: 'notice', message: m.reason ?? 'history unavailable' });
          };
          if (!deps.hostLinks?.watch(chatPaneId, relay, CHAT_HISTORY_TAIL_BYTES)) {
            send({
              t: 'notice',
              message: 'This chat runs on another machine, which is not reachable right now.',
            });
            return;
          }
          remoteRelay = relay;
        };

        const syncSession = (first: boolean) => {
          const session = agents.getByPane(chatPaneId);
          // The pane's agent mode rides the session frame so every open chat
          // view learns about a switch — the chip in the composer's status bar
          // renders straight off this, and so does a switch made from another
          // device, the CLI, or automation via PATCH /api/panes/:id {mode}.
          // The 10s poll below re-reads the row and the hello signature
          // includes `mode`, so a change re-pushes.
          //
          // BASELINE, not the default: the `??` only fires when the pane row
          // has gone (a delete racing this socket), and inventing "Chat" for a
          // pane we can no longer read would put a contract claim on screen
          // with nothing behind it.
          const paneMode = panes.getById(chatPaneId)?.mode ?? BASELINE_AGENT_MODE;
          const hasMessages = paneHasMessages(session?.current_sid ?? null);
          // WHY THIS PANE HAS NO AGENT, when something refused to make one.
          //
          // It rides the session frame because the chat view's whole model of
          // the world is this socket, and the alternative it replaces was a
          // guess: with no session and the grace window elapsed, the UI showed
          // "Nothing running here · This chat has no agent yet", which is the
          // right sentence for a pane that never had one and a LIE for a pane
          // whose spawn failed thirty seconds ago. The client renders this
          // instead when it is set. See server/src/pane-provision.ts.
          //
          // In the hello signature (below) so a failure recorded after this
          // socket connected — which is the normal order, the ladder runs for
          // seconds — actually re-pushes, and so does the recovery that clears
          // it. Null in every healthy case, so it adds nothing to the common
          // frame and cannot cause churn.
          const provision = provisionError(chatPaneId);
          const hello = JSON.stringify({
            sid: session?.current_sid ?? null,
            provision,
            writer: session?.writer ?? null,
            view: session?.view_mode ?? null,
            mode: paneMode,
            hasMessages,
            // Re-send when the working dir changes (folder switch → respawn →
            // re-hello) so the chat header's folder chip updates.
            cwd: deps.cache.getCwd(chatPaneId) ?? session?.cwd ?? null,
            // MEMBERSHIP fingerprint of the durable subagent roster. Without it
            // the 10s poll below could never push a later snapshot: a socket
            // that connected before a background subagent launched would keep
            // matching its old hello forever, so only a brand-new socket ever
            // learned about the roster — and it used to be empty by then.
            // Ids only, sorted: progress churn (steps/lastTool) and the
            // runner's keepalive must NOT re-push the whole session frame.
            subagents: [...(agentRunners.get(chatPaneId)?.subagents.keys() ?? [])].sort().join(','),
            background: agentRunners.get(chatPaneId)?.backgroundLive ?? 0,
            // In the fingerprint so the flag can arrive LATE: a pane that was
            // current when this socket connected becomes stale the moment a
            // build lands under it, with no hello and no other frame to ride.
            stale: staleRunner(chatPaneId),
            // In the fingerprint so the snapshot is RE-SENT the moment a
            // runner attaches. That re-send is what carries the truth after a
            // restart: the first frame says "no runner, cannot tell", and the
            // second says whether the turn is still running.
            runner: !!agentRunners.get(chatPaneId),
          });
          if (first || hello !== lastHello) {
            lastHello = hello;
            lastSentMode = paneMode;
            lastSentProvision = provision;
            const runner = agentRunners.get(chatPaneId);
            const turnRunning = runner?.turnActive === true;
            // ── IS THERE A RUNNER AT ALL ──────────────────────────────────
            // `turnRunning: false` is two different facts wearing one value:
            // "the turn finished" and "nobody is attached to this pane yet".
            // A voice session reads this to decide whether a turn it is
            // waiting on has ended, and the two are opposite answers.
            //
            // THE CASE THAT MADE THIS NECESSARY is an ordinary `muxpad
            // restart`. The browser's chat socket comes back in about a
            // second; the runner retries on a fixed two. So for that second
            // the pane HAS a live chat socket and NO runner, the snapshot
            // says `turnRunning: false` about a turn that is still running,
            // and voice retired it and announced an answer that had not
            // arrived yet.
            const runnerAttached = !!runner;
            const streamText = streamBufs.get(chatPaneId);
            const question = frontQuestion(runner);
            const cwd = deps.cache.getCwd(chatPaneId) ?? session?.cwd ?? null;
            send({
              t: 'session',
              session,
              mode: paneMode,
              hasMessages,
              // Only when set: an absent field reads the same as null to the
              // client, and the healthy frame stays exactly the bytes it was.
              ...(provision ? { provisionError: provision } : {}),
              turnRunning,
              runnerAttached,
              // Server-owned pending queue so a (re)connecting or reloaded
              // client renders the same bubbles — the queue is authoritative
              // state, not this socket's local memory.
              queue: queue.list(chatPaneId).map((r) => ({ id: r.id, text: r.text })),
              ...(cwd ? { cwd, hasProject: hasProjectContext(cwd) } : {}),
              ...(turnRunning && streamText ? { streamText } : {}),
              // Mid-turn (re)connect extras: a question awaiting the user and
              // live subagent progress would otherwise be lost to this socket.
              // The FRONT of the queue — the same one live clients were
              // broadcast — so a reloading client and an already-open one show
              // the same card. (The wire field is singular; the rest of the
              // queue is served as each is answered.)
              ...(question ? { question } : {}),
              // Questions routed HERE from this chat's sub-chats.
              ...(() => {
                const shown = questionRoutes.shownAt(chatPaneId).flatMap(({ asker, qid }) => {
                  const qs = agentRunners.get(asker)?.pendingQuestions.get(qid);
                  const from = describeAsker(asker);
                  return qs && from ? [workerQuestionFrame(qid, qs, from)] : [];
                });
                return shown.length
                  ? {
                      workerQuestions: shown.map(({ qid, questions, from }) => ({
                        qid,
                        questions,
                        from,
                      })),
                    }
                  : {};
              })(),
              ...(runner?.status ? { status: runner.status } : {}),
              ...(runner && runner.subagents.size > 0
                ? { subagents: [...runner.subagents.values()] }
                : {}),
              // Only when there is something to say — absent reads as zero
              // everywhere, and every other backend sends no such field.
              ...(runner?.backgroundLive
                ? {
                    background: runner.backgroundLive,
                    ...(runner.backgroundCommands.length
                      ? { backgroundCommands: runner.backgroundCommands }
                      : {}),
                  }
                : {}),
              ...(backgroundEnded.get(chatPaneId)?.length
                ? { backgroundEnded: backgroundEnded.get(chatPaneId) }
                : {}),
              // ── THIS PANE IS RUNNING CODE THE SERVER NO LONGER RUNS ─────
              // Only when true, so a healthy frame is the same bytes it has
              // always been. See runner-build.ts: this is NOT "the runner is
              // old" and NOT "it predates this server process" — it is "it is
              // executing a different build", which is the only version of
              // the question that neither cries wolf after an ordinary
              // restart nor stays quiet for a pane that really is behind.
              ...(staleRunner(chatPaneId) ? { staleRunner: true } : {}),
              // ── THIS CHAT IS NOT RUNNING ON THIS MACHINE ────────────────
              // Only when that is true, so a local chat's frame is the bytes
              // it has always been — and the field's PRESENCE is the render
              // condition, so the client needs no second fetch and no join
              // against a machine list it may not have yet.
              //
              // On the session frame rather than the pane payload because
              // this is the surface the chat actually reads: the pane row
              // reaches it through a different path, on a different poll, and
              // an indicator that says WHERE YOUR WORDS ARE GOING must not
              // lag the socket that carries them.
              ...(() => {
                const host = remoteHostName(deps.db, chatPaneId);
                return host ? { host } : {};
              })(),
            });
          }
          // ── THE RESUME TARGET MUST ACTUALLY HAVE A TRANSCRIPT ──────────
          //
          // `current_sid` is re-pointed by `recordSessionId` the instant the
          // SessionStart hook names a session. That is right in the normal
          // case and wrong whenever the named session then writes NOTHING — an
          // interrupted first turn, a probe, a runner that died — because the
          // pointer now names a file that will never exist while the real
          // conversation sits in `lineage`.
          //
          // The repair for this already exists and already runs, at boot and on
          // respawn. Neither reaches a pane that drifts while it is simply
          // sitting open, which is precisely when somebody is looking at it:
          // observed on a 130 MB conversation whose pane had chased three
          // successive sids with no file, showing an empty chat on every device
          // and surviving every client-side remedy, because the fault was here.
          //
          // So the same repair runs at BIND, the moment of harm, and only when
          // the sid fails to resolve — which is rare, and costs one stat per
          // candidate when it happens. It rewrites `current_sid` and the pane's
          // `startup_cmd` together, so the next respawn cannot re-break it.
          let session2 = session;
          const bound = session?.current_sid ?? null;
          // ── NOT FOR A PANE ON ANOTHER MACHINE ──────────────────────────
          //
          // `locateAnyTranscript` stats LOCAL paths, so for a remote pane it
          // fails every time. The planner already refuses to act on a remote
          // pane (see agent-resume-repair.ts), which stops the corruption —
          // but the *diagnosis* below would still fire, telling the user their
          // history could not be recovered for a chat whose history is simply
          // on the other machine and perfectly intact. A false alarm on every
          // bind is its own bug: it trains people to ignore the one case where
          // the warning is real.
          //
          // Skipped entirely rather than reworded, because this code cannot
          // tell "absent" from "not mine to see" — and the honest third
          // answer, "unavailable", must never authorise a repair.
          const paneIsLocal = nodes.nodeForPane(chatPaneId) === LOCAL_NODE_ID;
          if (paneIsLocal && bound && !locateAnyTranscript(bound)) {
            const repaired = repairPaneResume(deps.db, chatPaneId);
            if (repaired) {
              announceRepairs([repaired], 'chat-bind');
              session2 = agents.getByPane(chatPaneId);
            } else if (sessionHadTurn(bound)) {
              // ── ONLY A SESSION THAT HAS SPOKEN CAN HAVE LOST ITS HISTORY ──
              //
              // The CLI writes a transcript at the FIRST PROMPT, not at launch,
              // so a brand-new chat binds here every time: its runner has said
              // hello under a fresh sid and there is no file yet, because there
              // is nothing in it yet. This branch used to fire for every one of
              // them — 6,648 times in the live server.log — and the user saw
              // "No transcript found … could not be recovered" seconds into a
              // chat they had just made. That is the claim agent-resume-repair
              // warns against ("cry wolf at every new pane").
              //
              // The runner's turn mark (session-marks.ts) is the fact that
              // separates the two: written the first time a session takes a
              // turn, so "missing transcript AND a mark" is a conversation that
              // existed and is gone, and "missing transcript, no mark" is a
              // session nobody has talked to yet. Only the first is news.
              //
              // NOTHING TO RECOVER, and this is the case that cost hours: the
              // pane renders an empty chat that is indistinguishable from a new
              // one, with no toast, no error and no log line. Say it once, here,
              // with the sid in hand.
              console.warn(
                `[chat] pane ${chatPaneId}: no transcript for current_sid ${bound} and no recoverable sid in its history — the chat will render empty`,
              );
              send({
                t: 'notice',
                message: `No transcript found for this chat's session (${bound.slice(0, 8)}…). Its history could not be recovered.`,
              });
            }
          }
          const sid = session2?.current_sid ?? null;
          // ── A REMOTE CHAT NEEDS NO SID FROM US ──────────────────────────
          //
          // Handled ABOVE the sid comparison, because for a chat that has only
          // ever run on another machine `current_sid` is NULL here — every
          // path that records one (`register`, `/hook`, runner `hello`)
          // travels host→server, the direction that cannot initiate. A review
          // predicted this exact failure and I wrote the branch inside the
          // `if (sid)` below anyway: the result was a chat that rendered
          // nothing and did not even say why.
          //
          // The HOST resolves its own session. Once watched, nothing here
          // needs to re-run on a sid change — the host re-tails itself when
          // its runner hellos with a new one.
          if (!paneIsLocal) {
            if (remoteRelay) return; // already watching
            watchRemote();
            return;
          }
          if (sid === tailSid) return;
          tail?.close();
          if (remoteRelay) {
            deps.hostLinks?.unwatch(chatPaneId, remoteRelay);
            remoteRelay = null;
          }
          tail = null;
          tailSid = sid;
          if (sid) {
            // Open with only the recent tail (a big transcript can be tens of
            // MB); the client pages older history in via `load-older`. The
            // client dedupes by event id, so a rebind re-emitting overlapping
            // history is harmless.
            // Non-Claude backends (codex/cursor) don't write a Claude-format
            // transcript — the runner writes a muxpad-owned normalized log
            // instead. Point the tail at that log with the identity normalizer;
            // Claude keeps its ~/.claude file + schema translation unchanged.
            // ── NEVER TAIL THIS MACHINE'S DISK FOR ANOTHER MACHINE'S PANE ──
            //
            // `TranscriptTail` locates a transcript BY SESSION ID on the
            // server's own filesystem. A trust review found the consequence:
            // a host can `hello` for its own pane carrying a PERSONAL chat's
            // sid — the hello validates the sid's shape and nothing else — and
            // the server would then tail that personal transcript as the
            // remote pane's history, serve it back to the host through its own
            // correctly-scoped route, and push it to every browser watching
            // that chat. Session ids are not secret; they sit in plain sight
            // as `--resume <sid>` inside `startup_cmd`.
            //
            // So the lookup is gated on the pane living HERE. A remote pane's
            // history has to arrive from its own host over the link, which is
            // not built yet — until it is, a remote chat renders empty, and
            // empty is the correct answer. Showing somebody else's
            // conversation would not be.
            const nonClaude = session2?.assistant && session2.assistant !== 'claude';
            tail = new TranscriptTail(sid, {
              tailBytes: CHAT_HISTORY_TAIL_BYTES,
              onEvents: (events, phase) => send({ t: 'events', phase, events }),
              onTitle: (title) => applyAiTitle(chatPaneId, title),
              ...(nonClaude ? { locate: muxpadLocate, normalize: identityNormalize } : {}),
            });
            tail.start();
          }
        };
        syncSession(true);
        const unsubEvents = deps.events.subscribe((e) => {
          if (e.type === 'agent_session.updated' && e.pane_id === chatPaneId) syncSession(false);
          // A mode PATCH from another device fans out as pane.updated. Gate
          // hard on the mode actually differing: pane.updated also fires on
          // every busy/title/cwd churn, and re-running syncSession on all of
          // those would burn two SQLite reads per output burst for a value
          // that changes maybe twice a day.
          else if (e.type === 'pane.updated' && e.pane.id === chatPaneId) {
            const m = e.pane.mode ?? BASELINE_AGENT_MODE;
            // A provisioning verdict (failed, or recovered) is the OTHER thing
            // worth a resync, and it has to be here rather than on the 10s poll:
            // the user is looking at a spinner that is about to be wrong either
            // way, and ten seconds of "Starting…" over a spawn that has already
            // given up is the silence this whole change exists to remove.
            // Compared, not merely present, for the same reason `mode` is — this
            // event also fires on every busy/title/cwd churn.
            const nextProvision = e.pane.provision_error ?? null;
            if (m !== lastSentMode || nextProvision !== lastSentProvision) syncSession(false);
          }
        });
        const sessionPoll = setInterval(() => syncSession(false), 10_000);
        const teardown = () => {
          clearInterval(sessionPoll);
          unsubEvents();
          tail?.close();
          if (remoteRelay) {
            deps.hostLinks?.unwatch(chatPaneId, remoteRelay);
            remoteRelay = null;
          }
        };
        ws.on('close', teardown);
        ws.on('error', teardown);
        // Composer: drive a turn from chat by relaying to the pane's agent
        // runner (the only chat driver — TUI sessions are view-only here).
        ws.on('message', (data) => {
          const msg = parseFrame<{
            t?: string;
            text?: string;
            qid?: string;
            id?: string;
            model?: string;
            cmd?: string;
            /** `/compact` instructions — what the summary must keep. */
            args?: string;
            answers?: Array<{ question: string; answers: string[] }>;
            /** `answer`/`dismiss` from a ROOT chat for a sub-chat's routed
             *  question: the asking worker's pane. Absent = this chat's own. */
            pane?: string;
            /** `task-output`: the background command to peek at. */
            taskId?: string;
          }>(data);
          if (!msg) return;
          // App-level heartbeat: the client pings on an interval and treats a
          // missing pong as a zombie socket (browsers can't observe protocol-
          // level ping/pong, so this rides the JSON channel).
          if (msg.t === 'ping') {
            send({ t: 'pong' });
            return;
          }
          // Read-only chat frames (scrollback pagination and background task
          // output peeking) require only visibility, not write authority.
          if (msg.t === 'load-older') {
            if (!maySee(deps.db, upgradePrincipal, chatPaneId)) {
              ws.close(4403, 'access revoked');
              return;
            }
            if (remoteRelay) {
              deps.hostLinks?.loadOlder(chatPaneId);
              send({ t: 'older-done', hasMore: true });
              return;
            }
            const hasMore = tail?.loadOlder() ?? false;
            send({ t: 'older-done', hasMore });
            return;
          }
          if (msg.t === 'task-output') {
            if (!maySee(deps.db, upgradePrincipal, chatPaneId)) {
              ws.close(4403, 'access revoked');
              return;
            }
            const taskId = typeof msg.taskId === 'string' ? msg.taskId : '';
            if (!/^[\w-]{1,64}$/.test(taskId)) return;
            if (!sendToRunner(chatPaneId, { t: 'task-output', taskId })) {
              send({ t: 'task-output', taskId, error: 'the agent is not connected right now' });
            }
            return;
          }
          // A watcher's socket is a window, not a keyboard — decided NOW, not
          // at upgrade (review R1): a chat moved or a person demoted since.
          if (chatReadOnly || !mayAct(deps.db, upgradePrincipal, chatPaneId)) {
            // Review R1 (A10): a watcher trying to drive is on record.
            if (msg.t === 'send' || msg.t === 'stop' || msg.t === 'slash')
              runAs(upgradePrincipal ?? { kind: 'system' }, () =>
                recordAudit(deps.db, {
                  verb: msg.t === 'send' ? 'chat.send' : `chat.${msg.t}`,
                  target: chatPaneId,
                  outcome: 'refused',
                }),
              );
            send({
              t: 'error',
              message: 'read-only: only the owner (or an admin) can drive this chat',
            });
            return;
          }
          if (msg.t === 'stop') {
            // Relay when a turn is active OR a send was just relayed —
            // turnActive lags a fresh send by a full round trip, and
            // "send, then immediately Stop (oops)" is the most common stop
            // pattern; the runner cancels the queued send. Otherwise answer
            // THIS socket with a turn-done resync: a stray Stop proves this
            // client thinks a turn is running, and a per-socket reply heals
            // it without wiping other clients' in-flight sends — and works
            // even with the runner gone.
            const conn = agentRunners.get(chatPaneId);
            const sendInFlight = conn ? Date.now() - conn.lastSendAt < 15_000 : false;
            if (conn && (conn.turnActive || sendInFlight)) {
              // A Stop ABANDONS the relayed send: the runner either interrupts
              // the turn it started or cancels it before it starts, and in the
              // second case the only frame that comes back is a bare
              // `turn-done`. Drop the stamp now — the send it names is over
              // either way, and an un-retired stamp gets worn by the next
              // autonomous turn (see `pendingSendText`). Erring toward "no
              // stamp" is deliberate: an unstamped turn-start binds nothing,
              // which is silence; a wrongly stamped one speaks a cron's output
              // as the answer to the user's question.
              // Before the clear, for the reason the other door gives.
              markStopped(chatPaneId, conn);
              conn.pendingSendText = null;
              sendToRunner(chatPaneId, { t: 'stop' });
            } else {
              send({ t: 'turn-done', ok: true });
            }
            return;
          }
          // Control-relay failures reply with `notice`, NOT `error`: the
          // client's error handler treats errors as a rejected SEND and
          // resets sending/optimistic state — wrong for a menu action that
          // failed while a turn may be streaming.
          if (msg.t === 'set-model') {
            if (typeof msg.model === 'string' && msg.model.length <= 128) {
              if (!sendToRunner(chatPaneId, { t: 'set-model', model: msg.model })) {
                send({ t: 'notice', message: 'agent is reconnecting — try again in a moment' });
              }
            }
            return;
          }
          if (msg.t === 'slash') {
            if (msg.cmd === 'compact' || msg.cmd === 'clear') {
              // Instructions ride only `/compact`, and are bounded: this ends
              // up as the head of a prompt, not as a command argument.
              const args =
                msg.cmd === 'compact' && typeof msg.args === 'string'
                  ? msg.args.slice(0, 2000)
                  : undefined;
              // A /compact is a paid turn: over a cap it does not start (R1,
              // A5), and it takes a running-turn slot like a send (R3, F6).
              const refused = slashRefusal(chatPaneId, msg.cmd);
              if (refused) {
                send({ t: 'notice', message: refused });
                return;
              }
              if (
                !sendToRunner(chatPaneId, { t: 'slash', cmd: msg.cmd, ...(args ? { args } : {}) })
              ) {
                send({ t: 'notice', message: 'agent is reconnecting — try again in a moment' });
              } else reserveSlashTurn(chatPaneId, msg.cmd);
            }
            return;
          }
          if (msg.t === 'answer' || msg.t === 'dismiss') {
            // Validated (a malformed entry would throw inside the runner's
            // blocked tool call) and ADDRESSED in question-route.ts: with a
            // `pane`, this is the root chat answering a sub-chat's routed
            // question, accepted only if it was routed here — and the frame
            // goes to the WORKER's runner, which is blocked on that qid.
            const action = resolveQuestionAction(chatPaneId, msg, questionRoutes);
            if (!action) {
              const qid = typeof msg.qid === 'string' ? msg.qid : '';
              const pane = typeof msg.pane === 'string' && msg.pane ? msg.pane : undefined;
              if (qid) {
                if (pane && pane !== chatPaneId) {
                  if (questionRoutes.destOf(pane, qid) !== chatPaneId)
                    send(workerQuestionDoneFrame(pane, qid));
                } else if (!agentRunners.get(chatPaneId)?.pendingQuestions.has(qid)) {
                  send({ t: 'question-done', qid });
                }
              }
            } else if (!sendToRunner(action.target, action.frame)) {
              send({ t: 'notice', message: 'agent is reconnecting — try again in a moment' });
            }
            return;
          }
          if (msg.t === 'queue-cancel') {
            // Drop a still-pending message before it runs. Broadcast the new
            // queue to every view (this cancel followed the user across devices).
            if (typeof msg.id === 'string' && queue.remove(msg.id, chatPaneId)) {
              broadcastQueue(chatPaneId);
              // Cancelling a worker's report is allowed — it is a message in
              // the queue like any other — but it must not leave the round
              // marked delivered, or the result is gone for good.
              deps.onQueueDropped?.([msg.id]);
            }
            return;
          }
          if (msg.t === 'queue-clear') {
            const dropped = queue.list(chatPaneId).map((row) => row.id);
            if (queue.clear(chatPaneId) > 0) {
              broadcastQueue(chatPaneId);
              deps.onQueueDropped?.(dropped);
            }
            return;
          }
          if (msg.t !== 'send' || typeof msg.text !== 'string' || !msg.text.trim()) return;
          // Ack receipt immediately. The client arms a watchdog on send: with
          // no ack/error/turn-start coming back it knows the socket was dead
          // and restores the composer instead of spinning forever.
          send({ t: 'send-ack' });
          // Chat drives exactly one thing: the pane's agent runner. The server
          // decides whether this runs now or waits in the queue — a busy or
          // reconnecting agent enqueues instead of dropping, and the server
          // drains it later even with no browser open. (TUI sessions are
          // terminal-driven; chat is a read-only view and submitSend rejects.)
          // Identity batch: the author is the socket's VERIFIED identity, read
          // fresh now — never a field of the frame (a client-sent `author` is
          // ignored). A non-owner's words reach the agent tagged.
          const sender = freshPrincipal(deps.db, upgradePrincipal);
          const delivered = stampSend(deps.db, sender, chatPaneId, msg.text);
          const outcome = submitSend(chatPaneId, delivered);
          if (outcome.status !== 'rejected') recordAuthor(deps.db, sender, chatPaneId, delivered);
          // team-muxpad M6: a person typing into a chat is an act on record
          // (hash + size only — the transcript already holds the words).
          // Recorded once the OUTCOME is known (review R1, A10: a cap-refused
          // send was logged `ok`), sized in UTF-8 bytes (A13).
          if (upgradePrincipal?.kind === 'user') {
            const bytes = Buffer.from(msg.text, 'utf8');
            runAs(upgradePrincipal, () =>
              recordAudit(deps.db, {
                verb: 'chat.send',
                target: chatPaneId,
                outcome: outcome.status === 'rejected' ? 'refused' : 'ok',
                detail: {
                  bytes: bytes.length,
                  sha256: createHash('sha256').update(bytes).digest('hex'),
                  ...(outcome.status === 'rejected' && outcome.reason
                    ? { reason: outcome.reason.slice(0, 120) }
                    : {}),
                },
              }),
            );
          }
          if (outcome.status === 'rejected') {
            send({
              t: 'error',
              message:
                outcome.reason === 'pane has no agent runner'
                  ? 'This session is driven from its terminal — chat is a read-only view. Start an ✳ Agent tab for a chat-native session.'
                  : (outcome.reason ?? 'could not send'),
            });
          } else if (outcome.status === 'queued') {
            // Tell the sending socket its message was parked so it can drop the
            // optimistic turn state; the pending bubble arrives via the queue
            // broadcast (which every view, including this one, already got).
            send({ t: 'queued', id: outcome.id, text: msg.text.trim() });
          }
          // 'sent' → the runner's turn-start broadcasts the working state.
        });
      });
      return;
    }
    const match = url.pathname.match(/^\/ws\/pane\/([^/]+)$/);
    if (!match) {
      socket.destroy();
      return;
    }
    const paneId = match[1] as string;
    const pane = panes.getById(paneId);
    if (!pane) {
      socket.destroy();
      return;
    }
    // team-muxpad M4: same rule as the chat socket — see, or see and type.
    if (!canSeePane(deps.db, upgradePrincipal, paneId)) {
      socket.destroy();
      return;
    }
    // Review R3 (L1): a member in team mode never attaches to a terminal,
    // and watches an agent chat's pty read-only (it is a shell underneath).
    const noAttach = ptyAttachRefusal(deps.db, upgradePrincipal, paneId);
    if (noAttach) {
      refuseUpgrade(socket, noAttach);
      return;
    }
    const paneReadOnly =
      !canActOnPane(deps.db, upgradePrincipal, paneId) || !!ptyInputRefusal(upgradePrincipal);
    // ── THE PTY STREAM'S RULE IS ASYMMETRIC, AND THE FIRST DRAFT WAS NOT ──
    //
    // Two different callers reach this arm and they deserve different answers:
    //
    //   a MACHINE claiming to speak for a node (header present) may only
    //     touch that node's panes — this is the impersonation the review
    //     warned about, and it stays strictly enforced;
    //   a USER'S BROWSER (no header) may attach to ANY of their panes, and
    //     the server's job is to proxy the bytes to whichever machine the
    //     pane lives on.
    //
    // The first version enforced the same symmetric match on both, so a
    // browser — which naturally sends no node header and therefore reads as
    // `local` — was refused its own remote pane. Correct-looking, and it made
    // remote chats unopenable.
    const ptyClaim = req.headers['x-muxpad-node-id'];
    const ptyClaimed = (Array.isArray(ptyClaim) ? ptyClaim[0] : ptyClaim)?.trim();
    if (ptyClaimed && !nodeOwnershipOk(pane.node_id ?? null, ptyClaimed)) {
      console.warn(
        `[ws] refused pty attach for pane ${paneId}: socket claims ${ptyClaimed}, pane lives on ${pane.node_id ?? LOCAL_NODE_ID}`,
      );
      refuseUpgrade(socket, 'pane belongs to another machine');
      return;
    }
    // URL panes have no PTY; reject upgrade before reaching ptyd
    // (ensurePane on a null shell would crash node-pty inside ptyd).
    if (pane.kind === 'url') {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      // Review R1 (I3/V3): a terminal viewer who loses sight of the pane (or
      // is demoted from admin on a plain terminal) is disconnected.
      const untrackPty = trackLiveSocket({
        db: deps.db,
        principal: upgradePrincipal,
        paneId,
        check: () =>
          maySee(deps.db, upgradePrincipal, paneId) &&
          !ptyAttachRefusal(deps.db, freshPrincipal(deps.db, upgradePrincipal), paneId),
        close: () => ws.close(4403, 'access revoked'),
      });
      ws.on('close', untrackPty);
      // Liveness on anything this socket sends, not only on pongs — a
      // terminal that is pouring output is alive. See keepAlive.
      keepAlive(ws);

      // pane.shell / pane.cwd are nullable on PaneSpec (URL panes), but
      // we've already rejected kind === 'url' upgrades above; fall back
      // defensively if a row is malformed.
      // Look up the tab's workspace_id so the spawned shell gets the
      // full identity env (MUXPAD_WORKSPACE_ID).
      const workspaceId = tabs.getWorkspaceId(pane.tab_id);

      // Issue ensurePane against ptyd before bridging. If ptyd is
      // disconnected, ensurePane rejects and we close the browser WS so
      // the client knows to retry. ensurePane is idempotent on ptyd's
      // side — repeated calls for the same id are no-ops.
      // Through the ROUTER: this decides which machine spawns the pane, and
      // it must agree with `remotePtyTarget` below about where the bytes are.
      lifecycle()
        .ensurePane({
          id: pane.id,
          shell: pane.shell ?? process.env.SHELL ?? '/bin/zsh',
          startup_cmd: pane.startup_cmd,
          cwd: safeCwd(pane.cwd),
          env: withPaneKey(pane.env, pane.id),
          tab_id: pane.tab_id,
          ...(workspaceId !== undefined ? { workspace_id: workspaceId } : {}),
        })
        .then(() => {
          // Race: the client may have already closed (e.g. tab nav)
          // while ensurePane was inflight. Skip the bridge in that case.
          if (ws.readyState !== WebSocket.OPEN) return;
          const replay = url.searchParams.get('replay') !== '0';
          // Where this pane's bytes actually are. For a local pane this is
          // the unix socket, exactly as before; for a remote one it is that
          // node's pty endpoint, with its token. `remotePtyTarget` returns
          // null when the pane is local OR when its node has no link, and a
          // null for an unreachable node must NOT silently fall through to
          // the local socket — that would attach the user to a pane id on the
          // wrong machine. So it refuses the upgrade instead.
          const remote = remotePtyTarget(deps.db, pane);
          if (remote === 'unavailable') {
            ws.close(1013, 'that machine is not reachable right now');
            return;
          }
          proxyAttach({
            socketPath: deps.ptyd.socketPath,
            ...(remote ? { ptyUrl: remote.url, headers: remote.headers } : {}),
            paneId: pane.id,
            browser: ws,
            replay,
            // Per frame, against current access (review R1, I3/V3).
            readOnly: () =>
              paneReadOnly ||
              !mayAct(deps.db, upgradePrincipal, pane.id) ||
              !!ptyInputRefusal(freshPrincipal(deps.db, upgradePrincipal)),
            // Discount the echo the user's own typing produces from busy
            // detection (see PtydCache.noteInput / markBusy).
            onInput: () => {
              deps.cache.noteInput(pane.id);
              // Living sidebar: typing in a terminal pane is activity too.
              // THROTTLED (one DB write per tab per 60s) — this fires per
              // keystroke frame, so it is exactly the noisy signal the
              // throttle exists for. pane.tab_id is captured at upgrade time
              // and is stale only if the pane was moved mid-attach, which
              // costs at most one bump on the wrong tab.
              activity.touchTab(pane.tab_id);
            },
          });
        })
        .catch(() => {
          try {
            ws.close(1011, 'ptyd unavailable');
          } catch {
            // already closing
          }
        });
    });
  });

  return {
    sweepDeadRunners,
    sweepParkedPanes,
    /** The ordinary send road, for callers outside the socket layer — today
     *  the anti-yield gate, so a prod is indistinguishable from any other
     *  message: same durable queue, same drain, same Stop button. */
    submitSend,
    close: () =>
      new Promise<void>((resolve) => {
        unsubAccess();
        clearInterval(heartbeat);
        clearInterval(respawnSweep);
        clearInterval(parkSweep);
        clearInterval(stallSweep);
        for (const paneId of [...probation.keys()]) clearProbation(paneId);
        for (const parked of partedTurns.values()) clearTimeout(parked.timer);
        partedTurns.clear();
        for (const client of wss.clients) {
          try {
            client.terminate();
          } catch {
            // ignore
          }
        }
        wss.close(() => resolve());
      }),
  };
}
