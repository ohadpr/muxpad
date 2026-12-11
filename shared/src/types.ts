import { z } from 'zod';
import { ChatClockSchema } from './chat-clock.js';

export type LayoutNode =
  | string
  | {
      direction: 'row' | 'column';
      splitPercentage?: number | undefined;
      first: LayoutNode;
      second: LayoutNode;
    };

export const LayoutNodeSchema: z.ZodType<LayoutNode> = z.lazy(() =>
  z.union([
    z.string(),
    z.object({
      direction: z.enum(['row', 'column']),
      splitPercentage: z.number().min(0).max(100).optional(),
      first: LayoutNodeSchema,
      second: LayoutNodeSchema,
    }),
  ]),
);

/**
 * A web app muxpad detected a shell pane is serving — surfaced so the pane
 * can offer "switch into a web view of this" without the user adding a
 * separate URL pane. `url` is the address to load (already rewritten to a
 * viewer-reachable host where possible — e.g. a tailnet name instead of
 * localhost). `label` is a human tag (from an explicit `muxpad app-url`
 * marker, else null). `source` distinguishes an explicit marker from a
 * URL muxpad scraped out of the pane's output — the chrome can badge /
 * pre-select markers since they're zero-false-positive.
 */
export const AppUrlSchema = z.object({
  url: z.string(),
  label: z.string().nullable().default(null),
  source: z.enum(['marker', 'text']),
});
export type AppUrl = z.infer<typeof AppUrlSchema>;

/**
 * Result of the SERVER-side reachability probe for a pane's web-face URL
 * (GET /api/panes/:id/url-health). Shared because the web face's liveness
 * decision is made from these exact fields.
 *
 * It lives on the server because the browser cannot produce it: the web face
 * probes with `fetch(mode:'no-cors')`, whose opaque response has `status === 0`
 * and no headers — so a healthy 200 and a `tailscale serve` 502 (proxy up,
 * local backend dead) are indistinguishable from the page. The server shares a
 * machine with the app and can read the real status.
 *
 * `reason` is the decision, not just a label: 'gateway' (502/503/504) is the
 * one verdict the browser can never reach on its own, so the client treats it
 * as authoritative; 'unreachable'/'timeout' mean the SERVER couldn't get there,
 * which for a URL only the viewer's network can reach is not the last word.
 */
export const UrlHealthSchema = z.object({
  /** Should the web face mount the iframe? */
  alive: z.boolean(),
  /** Real HTTP status, or null on transport failure/timeout. */
  status: z.number().nullable(),
  reason: z.enum(['ok', 'client_error', 'server_error', 'gateway', 'unreachable', 'timeout']),
  /** Probe round-trip in ms (our cost, not the app's real latency). */
  elapsedMs: z.number(),
});
export type UrlHealth = z.infer<typeof UrlHealthSchema>;
export type UrlHealthReason = UrlHealth['reason'];

/**
 * How an agent pane is ARRANGED. Two modes, both user-facing and both named
 * in the UI:
 *
 *   'chat'   **Chat mode** — muxpad's own assistant. The house contract
 *            (`<dataDir>/chat-mode.md`) is overlaid on top of the harness's
 *            normal system prompt: decisive, terse, result-first, delegates.
 *            What a new tab opens as, and the DEFAULT.
 *   'agent'  **Agent mode** — the harness exactly as it ships, with no muxpad
 *            contract on top. You choose the backend, the working folder and
 *            the model at launch.
 *
 * Yes, Chat is also agent-powered. The names describe the ARRANGEMENT (a
 * house assistant vs. a raw harness you configured), not the engine — a
 * deliberate, accepted trade for two words a person can actually say.
 *
 * Stored per PANE (agent sessions are pane-scoped), never per tab. Surfaced
 * in the chat's bottom-right chip row beside the folder and model chips —
 * NOT in the sidebar rail, which runs on a strict one-bit (status) budget.
 *
 * WIRE COMPATIBILITY. These values were called 'do' and 'deep' until the
 * rename; stored rows were migrated (migrations.ts v26) but a version-skewed
 * CLI/runner can still SEND the old spellings, so every inbound seam parses
 * through {@link AgentModeInputSchema} / {@link coerceAgentMode} rather than
 * rejecting and wedging a pane.
 */
/**
 * What a freshly bootstrapped agent tab is called until the auto-titler names
 * it from the conversation.
 *
 * It used to be the literal string `'agent'`, which became actively confusing
 * the day "Agent" started naming a MODE: a new tab that defaults to CHAT mode
 * was sitting in the rail labelled "agent".
 *
 * This doubles as the auto-titler's SENTINEL — ws.ts renames a tab only while
 * it still wears this name (or the title ws itself last set), so a name the
 * user typed is never overwritten. Both spellings must therefore be honoured:
 * a tab created before this change still says `'agent'` on disk and must stay
 * renameable, which is why {@link isBootstrapTabName} exists rather than a
 * bare `===`. No migration: these names are transient by design, and rewriting
 * user-visible rows to fix a label nobody will see for long is not worth a
 * schema version.
 */
export const BOOTSTRAP_TAB_NAME = 'New chat';

/** Legacy bootstrap names still in the wild — see {@link BOOTSTRAP_TAB_NAME}. */
const LEGACY_BOOTSTRAP_TAB_NAMES = new Set(['agent']);

export function isBootstrapTabName(name: string | null | undefined): boolean {
  if (!name) return false;
  return name === BOOTSTRAP_TAB_NAME || LEGACY_BOOTSTRAP_TAB_NAMES.has(name);
}

export const AgentModeSchema = z.enum(['chat', 'agent']);
export type AgentMode = z.infer<typeof AgentModeSchema>;

/**
 * What a NEW agent pane opens in when the caller doesn't say: Chat mode.
 *
 * Deliberately NOT the same constant as {@link BASELINE_AGENT_MODE}. This one
 * is a CHOICE made at creation ("what should a new thing be?"); that one is a
 * READING of missing data ("what does a row with no recorded mode mean?").
 * They used to be one value, which is exactly why flipping the default was
 * dangerous: it would have silently re-interpreted every pre-existing row.
 */
export const DEFAULT_AGENT_MODE: AgentMode = 'chat';

/**
 * What an ABSENT or unrecognised mode means: 'agent' — inject nothing.
 *
 * This is the historical, pre-modes behaviour, and it is the only safe reading
 * of a row (or a `muxpad agent` startup command) that predates a mode being
 * recorded: claiming 'chat' would assert a contract that was never actually
 * put in front of the model. Also what a non-agent pane (plain terminal, URL
 * pane, a `muxpad claude` TUI wrapper) carries, so nothing gets overlaid on a
 * session the user launched by hand.
 */
export const BASELINE_AGENT_MODE: AgentMode = 'agent';

/** Pre-rename spellings, still accepted on every inbound seam for one release. */
const LEGACY_AGENT_MODES: Readonly<Record<string, AgentMode>> = { do: 'chat', deep: 'agent' };

/**
 * Narrow an off-the-wire / off-the-command-line value to an AgentMode,
 * accepting the pre-rename spellings. Returns null for anything else — the
 * caller decides whether that is a 400 or a fall-back to
 * {@link BASELINE_AGENT_MODE}.
 */
export function coerceAgentMode(v: unknown): AgentMode | null {
  if (v === 'chat' || v === 'agent') return v;
  if (typeof v === 'string' && v in LEGACY_AGENT_MODES) return LEGACY_AGENT_MODES[v] as AgentMode;
  return null;
}

/**
 * The schema for a mode arriving from OUTSIDE (an HTTP body, a CLI flag).
 * Accepts the legacy spellings and normalizes them, so a version-skewed
 * `muxpad agent new --mode=do` keeps working instead of 400ing and leaving the
 * caller with a pane it can't configure. Output is always a current value.
 */
export const AgentModeInputSchema = z
  .enum(['chat', 'agent', 'do', 'deep'])
  .transform((v): AgentMode => (coerceAgentMode(v) as AgentMode) ?? BASELINE_AGENT_MODE);

/** User-facing label for a mode. ONE table, so the chip, the menu and any
 *  future surface can never disagree about what these are called. */
export const AGENT_MODE_LABELS: Readonly<Record<AgentMode, string>> = {
  chat: 'Chat',
  agent: 'Agent',
};

/**
 * THE ONE COERCION POINT: mode and backend are not independent.
 *
 *   Chat  = Claude, implicitly. The harness is not a choice you make — the
 *           pane just says "Chat".
 *   Agent = you pick the harness (claude | codex | cursor | antigravity), plus
 *           folder and model.
 *
 * So choosing a non-Claude harness IS choosing Agent mode, and that is the
 * whole rule. It is not a restriction bolted onto two free variables; it is
 * what the two words mean.
 *
 * The mechanism underneath, for anyone wondering why it can't be otherwise:
 * Chat mode is built on the in-process `reply` tool (the agent's only
 * user-facing voice — see chat-events.ts), hosted by the Agent SDK's in-process
 * MCP server. `codex exec` and `cursor-agent` have no in-process tool surface
 * at all, so "codex in Chat mode" could only ever be a chip promising something
 * the harness cannot do.
 *
 * Every door that decides a mode runs its answer through here — bootstrapTab,
 * POST /api/tabs, POST /api/panes, PATCH /api/panes/:id, POST
 * /:id/agent-backend, the cron scheduler's new-tab fire, `muxpad agent new
 * --mode=` — and so does ws.ts when a runner's hello reveals which harness is
 * ACTUALLY running (the one place an old row or a hand-typed startup command
 * can be found out). No UI is built around the collapse: the state simply
 * cannot persist.
 *
 * `null`/`undefined` backend means "not chosen yet" (a `--pick` pane) or
 * "claude, by omission" — both keep the requested mode; `/agent-backend`
 * re-resolves at the moment a harness is actually picked.
 */
export function modeForBackend(
  mode: AgentMode | null | undefined,
  backend: string | null | undefined,
): AgentMode {
  const requested = mode ?? DEFAULT_AGENT_MODE;
  return backendSupportsChatMode(backend) ? requested : BASELINE_AGENT_MODE;
}

/**
 * Can this backend actually deliver Chat mode? See {@link modeForBackend}.
 *
 * AN ALLOW LIST, and it has to be. This read `backend !== 'codex' && backend
 * !== 'cursor'` — a deny list, which answers YES for every harness nobody has
 * named yet. Adding a fourth backend therefore shipped it claiming Chat mode
 * by default, and the failure is silent: the pane wears the chip, the contract
 * never reaches the session, and the only symptom is an agent that does not
 * behave the way its label says.
 *
 * Chat mode is built on the in-process `reply` tool, so the question is not
 * "which harnesses are excluded" but "which one hosts an MCP server in
 * process". That is Claude. A new backend has to be added HERE to claim it,
 * which is the direction this mistake should fall.
 *
 * TWO VALUES BESIDES CLAUDE STILL PASS, and both mean "no harness yet":
 * absent ("claude, by omission") and the literal `'pick'`, which is a pane
 * still showing the chooser. Collapsing those to Agent mode would take the
 * mode away from a pane BEFORE anybody chose a harness, and then the choice
 * could not give it back. Three tests caught exactly that; they are the
 * reason this clause is spelled out rather than implied.
 */
export function backendSupportsChatMode(backend: string | null | undefined): boolean {
  return !backend || backend === 'claude' || backend === 'pick';
}

/**
 * The ONE status a pane/tab/workspace is in. Five states, mutually exclusive,
 * evaluated in this precedence — highest first:
 *
 *   blocked  wants you NOW.       agent: a question is awaiting an answer,
 *                                 or it summoned you to its browser
 *                                 (`muxpad browser needs-you`) and is parked
 *                                 until you press Done or Skip;
 *                                 shell: BEL attention. Exactly those —
 *                                 a runner that gave up is `dead`, below.
 *   working  a turn or a background subagent is running. For a RUNNER-OWNED
 *            pane this is the runner registry, never pty output. For a pane
 *            with no runner it is the pty-output heuristic.
 *   dead     the runner gave up — automatic restarts exhausted.
 *   ready    finished, waiting for YOU (the persisted `unread` flag).
 *   idle     none of the above.
 *
 * Listed in PRECEDENCE order (STATUS_ORDER below), which is why `dead` sits
 * above `ready`: "it crashed" must not be masked by "it finished".
 *
 * `ready`, not `done`: the state is about the READER, not the machine. "done"
 * describes what the agent did and invites the reading "nothing left here";
 * this row is in fact the one with something waiting on it. Renamed wholesale
 * rather than aliased — `status` is decorated fresh on every row the server
 * emits, never persisted, so there is no stored value to migrate. The one
 * cross-version case is a stale cached client seeing `ready`: `rank()` below
 * clamps an unknown status to the bottom and StatusMark draws nothing, so it
 * degrades to a blank (reserved) column rather than throwing.
 *
 * Replaces three physically different conditions previously ORed into one
 * `busy` boolean. That alias was kept on the same rows for one release so the
 * CLI and older clients would keep working; the release has shipped and it is
 * GONE. One state has one name — the alias was a second vocabulary for the
 * same fact, and a reader could not tell which of the two a given surface had
 * been written against.
 *
 * `attention` is NOT an alias and deliberately keeps its ORIGINAL meaning —
 * the raw BEL bit. `blocked` is a superset (BEL ∪ an open agent question),
 * and widening `attention` to match it would double-notify: the
 * push bridge fires on `attention`'s rising edge, and the ws layer already
 * pushes explicitly when a question arrives. Read `status` for the new
 * semantics; `attention` still means exactly what it always did.
 *
 * A tab's status is the highest-precedence status among its panes; a
 * workspace's is the highest among its tabs — computed on the server, ALWAYS,
 * collapsed or not (a collapsed workspace used to have no busy signal at all).
 */
export const PaneStatusSchema = z.enum(['blocked', 'working', 'ready', 'dead', 'idle']);
export type PaneStatus = z.infer<typeof PaneStatusSchema>;

/**
 * Precedence order, highest first. Exported so every rollup — pane→tab,
 * tab→workspace, and any future surface — folds through ONE table rather than
 * re-deriving the priority in each renderer (which is how the sidebar and the
 * tab strip came to disagree in the first place).
 *
 * `dead` outranks `ready`: a runner that gave up needs the user's attention
 * more than an unread-but-fine turn does — "it finished" must not mask "it
 * crashed". (The audit's literal order had these two swapped; deliberate
 * deviation.)
 */
export const STATUS_ORDER: readonly PaneStatus[] = ['blocked', 'working', 'dead', 'ready', 'idle'];

/**
 * The higher-precedence of two statuses. The single rollup primitive.
 *
 * An UNKNOWN string (a newer server inventing a status, a hand-built row)
 * clamps to the bottom rather than winning: raw `indexOf` returns -1, which
 * compares as the HIGHEST precedence, so one unrecognised value used to
 * outrank `blocked` and swallow every real signal in a rollup. Degrading an
 * unknown to `idle` loses information; letting it win loses the whole rail.
 */
function rank(s: PaneStatus): number {
  const i = STATUS_ORDER.indexOf(s);
  return i === -1 ? STATUS_ORDER.length : i;
}

export function maxStatus(a: PaneStatus, b: PaneStatus): PaneStatus {
  return rank(a) <= rank(b) ? a : b;
}

/** Fold a list of statuses to the one that should represent them. */
export function rollupStatus(list: Iterable<PaneStatus>): PaneStatus {
  let out: PaneStatus = 'idle';
  for (const s of list) {
    out = maxStatus(out, s);
    if (out === 'blocked') break; // nothing outranks it
  }
  return out;
}

export const PaneSpecSchema = z.object({
  id: z.string(),
  tab_id: z.string(),
  kind: z.enum(['shell', 'url']).default('shell'),
  url: z.string().nullable().default(null),
  // shell/cwd are required for kind='shell', null for kind='url'.
  shell: z.string().nullable().default(null),
  startup_cmd: z.string().nullable().default(null),
  cwd: z.string().nullable().default(null),
  env: z.record(z.string(), z.string()).nullable().default(null),
  created_at: z.number(),
  // User-set pane name. Persistent (stored on the row), overriding the
  // live-derived label (terminal title → foreground_cmd → "Pane N") so a
  // rename sticks and isn't clobbered by whatever claude/the shell writes
  // to the terminal title. Null/absent → fall back to the live label.
  name: z.string().nullable().optional(),
  // Which face a shell pane shows. Server-persisted so the choice survives
  // reloads and follows the user across devices (synced via pane.updated
  // events). `face_url` is the web face's chosen URL.
  face: z.enum(['terminal', 'web', 'chat']).default('terminal'),
  face_url: z.string().nullable().default(null),
  // Agent mode (Chat / Agent). Meaningful only for agent panes; every other
  // pane carries the BASELINE ('agent' — nothing injected) and ignores it.
  // Persisted so the choice survives respawns and follows the user across
  // devices. Defaults to the BASELINE, not to DEFAULT_AGENT_MODE: an absent
  // value describes an existing row, and the honest reading of "no mode
  // recorded" is "no contract was overlaid".
  mode: AgentModeInputSchema.default(BASELINE_AGENT_MODE),
  // Runtime-only fields decorated by the route layer.
  title: z.string().nullable().optional(),
  foreground_cmd: z.string().nullable().optional(),
  // Runtime-only flag. True iff this pane has received a BEL (\x07) since
  // the user last interacted with it. Decorated at the route layer from
  // the ptyd cache (same source as Tab.attention / Workspace.attention).
  attention: z.boolean().optional(),
  // Runtime-only. DEPRECATED ALIAS for `status === 'working'` — kept for one
  // release so the CLI and older clients don't break. New code reads `status`.
  busy: z.boolean().optional(),
  // The pane's single status (see PaneStatusSchema). Runtime-only, decorated at
  // the route layer. Optional so a client can talk to an older server.
  status: PaneStatusSchema.optional(),
  // How many live BACKGROUND subagents are running in this pane. A NUMBER, not
  // a state: rendered as a count badge beside the `working` glyph. 0/absent
  // when none. Sourced from the durable server-owned roster (never a timer).
  agents: z.number().int().nonnegative().optional(),
  // "Done, unreviewed" — an agent turn finished here while you weren't
  // looking (or you manually marked it). Orthogonal to `attention` ("wants
  // you NOW", a red dot): unread is the calm "there are results to read",
  // rendered as a BOLD name (like unread mail), and cleared when you view the
  // pane. DB-persisted (survives restart), not a runtime cache flag.
  unread: z.boolean().optional(),
  /** Persisted process parking state, independent of tab retirement. */
  parked: z.boolean().optional(),
  // Runtime-only. Web apps muxpad detected this (shell) pane is serving,
  // confirmed listening. Decorated at the route layer from the ptyd cache.
  // Empty/absent for url panes and shells that aren't serving anything.
  app_urls: z.array(AppUrlSchema).optional(),
  // Runtime-only. Why this pane has NO pty, in the words of whatever refused to
  // make one ("posix_spawnp failed", "ptyd disconnected"). Set only after every
  // retry is spent (see server/src/pane-provision.ts); absent/null is the
  // normal case and means nothing is known to be wrong.
  //
  // It exists because "the rows are right and there is no process" used to be
  // indistinguishable from "this pane has no agent yet", and the UI showed the
  // second sentence for the first situation. A chat that could not start now
  // says why and offers to try again.
  provision_error: z.string().nullable().optional(),
  // WHICH MACHINE owns this pane's pty. `local` is a real node row, not a
  // null, so every caller has one spelling of "here" and no branch to forget
  // — in a multi-machine cockpit, two spellings is how two call sites end up
  // acting on different machines. Optional on the wire for rows and servers
  // that predate the column; absent reads as 'local'.
  node_id: z.string().optional(),
  /**
   * That machine's NAME, for the one thing the UI has to say about it: this
   * chat is not running here.
   *
   * Derived at read time, never stored, and ABSENT FOR A LOCAL PANE — which is
   * what makes it usable as the render condition. A client that has to join
   * `node_id` against a separately-fetched machine list to decide whether to
   * draw a chip would have a window where it draws nothing, and on a
   * single-machine install there is no list to fetch.
   */
  node_name: z.string().optional(),
});
export type PaneSpec = z.infer<typeof PaneSpecSchema>;

/**
 * A tab in the bar — what was historically called "workspace". Owns a
 * layout (binary tree of pane ids) and N panes. Belongs to a parent
 * workspace via tab_id (server-side field on tab rows).
 */
/**
 * ONE ROUND of a worker's life — given a job, finished that job.
 *
 * A sub-chat is not one job: `muxpad agent send` revives a retired worker and
 * hands it the next one. Both of its cards were anchored to `created_at` and
 * `retired_at`, which are one pair per TAB, so every round after the first was
 * invisible — measured at five handovers against one pair on the real database.
 *
 * Served from `GET /api/tabs/:id/spawn-rounds` for a whole conversation at once
 * rather than published on the tab row: a parent with thirty children would put
 * every round of every one of them into every five-second sidebar poll.
 */
export const SpawnRoundSchema = z.object({
  id: z.string(),
  tab_id: z.string(),
  started_at: z.number(),
  /** Null while this round is still running. */
  ended_at: z.number().nullable(),
  report: z.string().nullable(),
  /**
   * Same vocabulary as the tab's `spawn_report_state`, `failed` included: the
   * generator's lost-it verdict is written to the ROUND as well (that is where
   * a re-tasked worker's per-job result lives), and the enum omitting it only
   * meant this schema disagreed with the column.
   */
  report_state: z.enum(['ok', 'none', 'crashed', 'awaiting', 'failed']).nullable(),
  artifacts: z.array(z.string()),
});
export type SpawnRound = z.infer<typeof SpawnRoundSchema>;

export const TabSchema = z.object({
  id: z.string(),
  // team-muxpad: who owns this row (users.id; null = team-shared) and whether
  // the team can see it. Optional so an upstream server's rows still parse.
  owner_id: z.string().nullable().optional(),
  visibility: z.enum(['team', 'private']).optional(),
  slug: z.string(),
  name: z.string(),
  // A single emoji shown in the navigator's leading icon column. Assigned
  // a random default at creation; user-changeable via the icon picker.
  icon: z.string().optional(),
  layout: LayoutNodeSchema,
  // How the tab arranges its panes on desktop: the react-mosaic tiling
  // ('split', the default) or one-pane-at-a-time with a header strip
  // ('tabbed'). Server-persisted so the choice survives reloads and follows
  // the user across devices, like the pane-level terminal/chat view_mode.
  // Purely a rendering choice — the split layout tree above is kept either
  // way, so flipping back restores the tiling. Optional for rows/servers
  // that predate the column.
  view_mode: z.enum(['split', 'tabbed']).optional(),
  // ── THE CHAT'S OWN THEME, OR NULL TO FOLLOW THE DEVICE'S ────────────────
  // The theme has been a device setting since there was one — a fact about
  // the browser you are sitting at. This makes it a fact about the CHAT too:
  // open the same conversation from a phone and it looks the same, because
  // the value is on the row rather than in that browser's storage.
  //
  // NOT validated against the theme list on purpose. A server that is older
  // or newer than the client it is talking to must not drop a name it has not
  // heard of; the client resolves an unknown value to its default, which is
  // the same thing it does for a theme that was removed.
  theme: z.string().nullable().optional(),
  created_at: z.number(),
  updated_at: z.number(),
  // Runtime-only flag. True iff at least one pane in this tab has
  // received a BEL (\x07) since the user last interacted with it.
  attention: z.boolean().optional(),
  // Runtime-only. DEPRECATED ALIAS for `status === 'working'` (see PaneSpec).
  busy: z.boolean().optional(),
  // Rollup: the highest-precedence status among this tab's panes.
  status: PaneStatusSchema.optional(),
  // Sum of live background subagents across this tab's panes.
  agents: z.number().int().nonnegative().optional(),
  // Does this tab offer a SECOND thing — a `+` in its chrome? False for every
  // tab now (see tabTakesPanes): a tab holds one chat, agent or terminal, and
  // the server refuses a second. Still published so a client that reads it is
  // told the truth. Runtime-only, decorated at the route layer. Absent (an
  // older server) reads as "show it", which is the behaviour that predates
  // the field.
  takes_panes: z.boolean().optional(),
  // "Done, unreviewed" rollup (bold name). True iff this tab was manually
  // marked unread OR any of its panes is unread (an agent finished a turn
  // there unobserved). Distinct from `attention` (red dot / wants-you);
  // cleared when the tab is viewed.
  unread: z.boolean().optional(),
  // Pinned to the top of its workspace's sidebar block, in the user's manual
  // drag order. Unpinned tabs below the divider are auto-sorted by the server
  // (attention → busy → recency), so pinning is how you opt a tab OUT of the
  // shuffling. DB-persisted. Optional for rows/servers predating the column.
  pinned: z.boolean().optional(),
  // Epoch ms of the last thing that happened in this tab: an agent turn
  // finishing, a user send, or (throttled to one write per minute) pty
  // output. Drives the recency ordering of the unpinned block. Null on rows
  // migrated in before the column existed — those sort last.
  last_activity_at: z.number().nullable().optional(),
  // Epoch ms of the last act by the USER on this chat: creating it, sending it
  // a message, or unarchiving it. Nothing the machine does moves it — not pty
  // output, not a turn finishing — which is the entire difference from
  // `last_activity_at` above and the reason the GLOBAL (cross-workspace) list
  // orders on this instead. See shared/tab-order `userTouchAt` for why one
  // column cannot do both jobs, and migrations v33 for the backfill.
  //
  // ALWAYS SENT by a server that has the column. `.optional()` is wire-compat
  // with one that predates it, where absent falls back to `last_activity_at` —
  // i.e. to today's ordering — rather than to no order at all.
  last_user_at: z.number().nullable().optional(),
  // How many ENABLED crons target a pane in this tab. A schedule is a
  // PROPERTY of a chat, not a status, so it deliberately does NOT ride the
  // status rail (which is transient and mutually exclusive by construction) —
  // it gets the nav row's own META column instead, between the name and the
  // rail. 0 or absent = no schedule. Folded in by decorateTab off ONE
  // pre-read map per list, never a query per row.
  crons: z.number().int().nonnegative().optional(),
  // The soonest-due of those crons — rendered in the meta column as
  // `◷ 07:00` / `◷ Sun 09:00`, localized client-side from the epoch, with the
  // cron's name and full date in the tooltip. Absent when `crons` is 0.
  next_cron: z.object({ name: z.string(), next_due_at: z.number() }).optional(),
  // ONE LINE saying what this chat is currently about — the nav row's second
  // line, under the name. Machine-written from the transcript by a cheap
  // model, DB-persisted, and deliberately sticky: regenerated only when the
  // topic has materially moved, never on every turn (see
  // server/src/chat/headline.ts). Absent is a normal, permanent state — a
  // chat with no agent session never gets one, and the rail simply renders a
  // one-line row. Never a placeholder and never an error string: the rail is
  // a signal surface, and "couldn't summarise" is not a signal.
  headline: z.string().nullable().optional(),
  // True once the USER has named this tab by hand. Permanent, and the
  // auto-namer's hard stop: it may fill an empty or bootstrap name, but once
  // you have chosen one it never touches the name (or the icon) again. This
  // used to be an in-memory Map in ws.ts, which meant every server restart
  // forgot who had named what — the guard held only by the accident that a
  // manual name matched neither the bootstrap sentinel nor the last
  // auto-title.
  name_sticky: z.boolean().optional(),
  // The tab this chat was SPAWNED FROM — an agent working in that chat asked
  // for this one to exist. Null/absent for a chat a human made, which is most
  // of them. Deliberately NOT a foreign key in the DB: deleting a parent must
  // not cascade its children away (nothing in this model is ever deleted by a
  // clock), so a dangling id is an expected state and the resolver treats a
  // child whose parent is gone as a root in its own right.
  spawned_by: z.string().nullable().optional(),
  // ── LIFECYCLE, COMPUTED SERVER-SIDE ────────────────────────────────────────
  // This chat has left the live list and collapsed into the `done` group,
  // either because its clock ran out, because it was a sub-chat that finished
  // its work, or because the user archived it. Nothing is deleted and a
  // message revives it.
  //
  // ALWAYS SENT by any server that has this field, even when false, and that
  // is load-bearing: clients coalesce `tab.updated` onto their cached row, so
  // a field omitted when false would leave a stale `done: true` sitting there
  // forever after a revival. Same reason `attention`/`unread`/`busy` are
  // unconditional. `.optional()` here is wire-compat with a server that
  // predates the column, where absent correctly reads as "not done".
  done: z.boolean().optional(),
  // Always emitted on decorated lists/events: !done OR owns an unparked pane.
  // False ejects a cached corpus row; absent is older-server compatibility.
  corpus_live: z.boolean().optional(),
  // WHY it is done — each is visually distinct in the done group and in a
  // tooltip, and only the server can tell them apart. Absent while live.
  //   'decayed'   — four days with no message
  //   'delivered' — a sub-chat finished its work; its result went to the
  //                 parent as a card
  //   'archived'  — the user did it by hand (the row's ×)
  //   'died'      — its RUNNER was given up on, and the work is INCOMPLETE.
  //                 The one reason here that is not an ending anybody chose:
  //                 a killed worker and a finished one both stop existing and
  //                 they mean opposite things, so filing the first as
  //                 `delivered` is how a job disappears without being noticed.
  //                 Enumerated HERE and not only on the server because this is
  //                 a strict zod parse on the client — an unlisted reason
  //                 fails the whole tab row, so the row for the one chat that
  //                 most needs explaining would be the one that vanishes.
  done_reason: z.enum(['decayed', 'delivered', 'archived', 'died']).optional(),
  // WHEN it finished — epoch ms, null while it is live.
  //
  // A worker's conversation draws TWO entries for it: the LAUNCH at its
  // `created_at` ("you started this") and the COMPLETION at this one ("and here
  // is what came back"). One card that mutated in place instead is invisible the
  // moment the log has scrolled past it, which is exactly when a long job
  // finishes — so the result has to arrive where the reader is looking.
  //
  // The RETIREMENT stamp, not the spawn report's: that one is an attempt clock
  // which advances on failures and is rate-limited, so it can land half an hour
  // after the work ended. For a chat that decayed there was no event to stamp,
  // so it is the clock's own expiry.
  //
  // Unconditional (null, not absent) for the same reason as `done` — a client
  // coalescing rows must be able to un-say it.
  done_at: z.number().nullable().optional(),
  // How far through its clock the chat is — the one input the sidebar chip
  // renders (white → filling → dashed on the last day).
  //
  // NULL means THERE IS NO CLOCK, which is a different and truer statement
  // than "the clock is at 0%": a sub-chat does not decay, it retires when it
  // delivers, so nothing about elapsed time describes it. Render those as a
  // plain mark, not an empty tile.
  //
  // Unconditional (null rather than absent) for the same coalescing reason as
  // `done`; `stopped` is how a pinned chat says its clock does not run.
  clock: ChatClockSchema.nullable().optional(),
  // ── THE SPAWN REPORT ───────────────────────────────────────────────────────
  // What this SUB-CHAT did, read off its own transcript by a cheap model when
  // its work ended, and shown as an entry in its PARENT's conversation. A
  // worker retires the moment it delivers, so without this the log says "you
  // started this" and never says what came back.
  //
  // A few sentences at most: what it was asked, what it concluded, whether it
  // worked, and where the work IS (a report file, a published URL, an
  // attachment) — that last part being the actual complaint this answers, since
  // a push notification arrives and the work is then unfindable. NULL text with
  // a non-null state is a real answer ("finished with nothing to report"); the
  // FULL work is not here at all, it is fetched on demand from the transcript
  // endpoint when the card is expanded (a 25 KB report on a row that rides
  // every sidebar poll is 25 KB per poll per tab).
  //
  // All three are ABSENT together, not null, whenever there is no report —
  // which is every chat nobody spawned. Unlike `done`/`clock` there is nothing
  // to un-say: a report is only ever written, never withdrawn, so a client
  // coalescing rows cannot be left holding a stale one.
  // WHAT THIS WORKER WAS ASKED — one short line, read off its FIRST message the
  // moment it starts work (server/src/chat/spawn-task.ts). The pair with
  // `spawn_report` reads "asked" and "concluded".
  //
  // It exists for the same reason the report does and answers the earlier half:
  // a spawn card showed `status-line`, the `--name=` handle typed on a command
  // line, which says nothing about what is running. Deliberately NOT the
  // headline — that is a tab-wide facility built for stillness (a 6-minute
  // floor, an anti-drift prompt) and it answers "what is this chat ABOUT"
  // rather than "what was this worker ASKED". The headline remains the card's
  // fallback, which is the one job it is good at.
  //
  // Absent, not null, when there is none — which is every chat nobody spawned.
  spawn_task: z.string().nullable().optional(),
  /**
   * A STANDING worker: one that reports to nobody and runs indefinitely
   * (`--deliver=none`). Absent for every ordinary chat.
   *
   * It exists on the row because the client cannot otherwise tell the two
   * kinds of busy apart. A sub-chat you dispatched and are waiting on, and a
   * triage agent that has been running since Tuesday, both read as "a child
   * is working" — so the parent's badge spun around the clock for work nobody
   * was waiting for. In the owner's words: the spinner is "for actions that I
   * sent it off to do", not for the thing that just lives there.
   */
  standing: z.boolean().optional(),
  spawn_report: z.string().nullable().optional(),
  // Epoch ms the report was written. Its place in the parent's log — the moment
  // the result LANDED, not the spawn that may be hours further up.
  spawn_report_at: z.number().nullable().optional(),
  // Which kind of answer this is. 'ok' — a report. 'none' — the child produced
  // nothing usable and says so plainly (never an invented summary). 'crashed' —
  // its last turn was fatal; a crashed sub-chat deliberately KEEPS its row, so
  // this is the only thing that stops its card spinning forever. A report we
  // could not produce at all is the absence of these fields, and renders
  // nothing.
  // 'ok' a report · 'none' it produced nothing and said so · 'crashed' its last
  // turn was fatal · 'awaiting' IT STOPPED TO ASK YOU SOMETHING.
  //
  // That last one is a different state from `delivered` and they were one, which
  // is the bug it exists to fix: retirement fires at turn-end, so "I finished the
  // job" and "I finished a turn and the ball is in your court" arrived as the
  // same event — and the second was archived out of the live list, which is the
  // worst response available to somebody waiting on you. See chat/awaiting.ts.
  //
  // 'failed' WE TRIED AND LOST IT — the generator threw, timed out, or answered
  // with something the parser refused. Distinct from the column's ABSENCE, which
  // now means only "not attempted yet": those two were one value, and the card
  // said "No summary was generated" for both, so a worker whose 13 KB write-up
  // was thrown away by a length rule was indistinguishable from one nobody had
  // got to yet. The rejection used to appear in server.log alone.
  spawn_report_state: z.enum(['ok', 'none', 'crashed', 'awaiting', 'failed']).optional(),
  // WHERE THE WORK IS — the urls and files this worker produced, scraped from
  // its transcript rather than asked of a model, so it survives a generation the
  // model got wrong. Absent when there are none.
  spawn_artifacts: z.array(z.string()).optional(),
});
export type Tab = z.infer<typeof TabSchema>;

/**
 * The new top-level concept. A workspace contains tabs. The picker at `/`
 * lists workspaces; clicking one navigates into its tab bar.
 */
export const WorkspaceSchema = z.object({
  id: z.string(),
  // team-muxpad: who owns this row (users.id; null = team-shared) and whether
  // the team can see it. Optional so an upstream server's rows still parse.
  owner_id: z.string().nullable().optional(),
  visibility: z.enum(['team', 'private']).optional(),
  slug: z.string(),
  name: z.string(),
  position: z.number().int(),
  created_at: z.number(),
  updated_at: z.number(),
  // Derived at read time; not stored in the DB.
  tab_count: z.number().int().nonnegative(),
  // System container flag (the hidden workspace the retired resident-pane
  // primitive used as its container; see server/src/resident-release.ts).
  // Hidden workspaces are excluded from GET /api/workspaces (and thus the
  // sidebar tree) unless ?all=1. Optional for servers predating the column.
  hidden: z.boolean().optional(),
  // Runtime-only flag. True iff any pane in any tab in this workspace
  // has rung BEL since the user last interacted with it. The list
  // endpoint folds this in from PaneManager state.
  attention: z.boolean().optional(),
  // "Done, unreviewed" rollup (bold name). True iff any tab in this
  // workspace is unread. Distinct from `attention` (red dot).
  unread: z.boolean().optional(),
  // Rollup: the highest-precedence status across every pane in every tab.
  // Computed ALWAYS — collapsed or not. A collapsed workspace previously had
  // no working signal of any kind, so on a fresh profile (where only the
  // active workspace auto-expands) every agent working elsewhere was invisible.
  status: PaneStatusSchema.optional(),
  // Sum of live background subagents across the whole workspace.
  agents: z.number().int().nonnegative().optional(),
  /**
   * WHICH MACHINE A NEW CHAT HERE LANDS ON. `null`/absent = this one.
   *
   * The thing that makes more than one host usable rather than a toggle you
   * forget: Trayo work opens on the Trayo VM because the workspace says so,
   * not because you remembered to pick it. A node removed out from under a
   * workspace falls back to local rather than failing to create a chat.
   */
  default_node_id: z.string().nullable().optional(),
});
export type Workspace = z.infer<typeof WorkspaceSchema>;

// ── Event protocol ──────────────────────────────────────────────────────
// Pushed over /ws/events whenever structural state changes (panes/tabs/
// workspaces add/remove/update). PTY data still flows on the per-pane WS.

export const PaneAddedEventSchema = z.object({
  type: z.literal('pane.added'),
  tab_id: z.string(),
  pane: PaneSpecSchema,
});
export const PaneRemovedEventSchema = z.object({
  type: z.literal('pane.removed'),
  tab_id: z.string(),
  pane_id: z.string(),
});
export const PaneUpdatedEventSchema = z.object({
  type: z.literal('pane.updated'),
  tab_id: z.string(),
  pane: PaneSpecSchema,
});
export const TabAddedEventSchema = z.object({
  type: z.literal('tab.added'),
  workspace_id: z.string(),
  tab: TabSchema,
});
export const TabUpdatedEventSchema = z.object({
  type: z.literal('tab.updated'),
  // Optional only for compatibility with older servers. New servers always send it.
  workspace_id: z.string().optional(),
  tab: TabSchema,
});
export const TabRemovedEventSchema = z.object({
  type: z.literal('tab.removed'),
  workspace_id: z.string(),
  tab_id: z.string(),
});

// Tabs in one workspace were re-ordered by hand — a COARSE event, carrying no
// rows at all, because a per-row `tab.updated` provably cannot carry this:
// `Tab` has no `position`, and the client's `applyTabRow` re-sorts using its
// CURRENT index as the tiebreak, so a row-shaped event would faithfully
// reproduce the order the client already holds.
//
// It is not merely a tiebreak either. The PINNED block is ordered purely by
// `position` (`orderedForWorkspace` partitions a position-sorted read and
// `sortSidebarTabs` leaves that slice alone), so a drag inside it is a pure
// position change with a fully visible result — which, before this event,
// no other client ever saw. The poll did not cover it: it is stopped for a
// hidden document and a collapsed workspace, i.e. every second device.
//
// The handler's job is to re-fetch the workspace's tabs. That makes the event
// idempotent and impossible to drift from the store.
export const TabsReorderedEventSchema = z.object({
  type: z.literal('tabs.reordered'),
  workspace_id: z.string(),
});
/**
 * A SETTING THAT BELONGS TO THE INSTALL, not to a browser, changed.
 *
 * Carries the whole prefs object rather than a key and a value: there are a
 * handful of them, they are tiny, and a client that applies a partial update
 * has to merge — which is a second place for the two copies to disagree. The
 * one that exists today is the theme.
 */
export const PrefsUpdatedEventSchema = z.object({
  type: z.literal('prefs.updated'),
  prefs: z.record(z.string(), z.string()),
});
export const WorkspaceAddedEventSchema = z.object({
  type: z.literal('workspace.added'),
  workspace: WorkspaceSchema,
});
export const WorkspaceUpdatedEventSchema = z.object({
  type: z.literal('workspace.updated'),
  workspace: WorkspaceSchema,
});
export const WorkspaceRemovedEventSchema = z.object({
  type: z.literal('workspace.removed'),
  workspace_id: z.string(),
});

// Request to open a URL in a new real browser tab (window.open), not as
// an iframe pane. The web client surfaces this as a clickable toast so
// the actual window.open() call lands inside a user-gesture handler and
// bypasses popup blockers. `tab_id` scopes the toast to browser clients
// currently viewing that muxpad tab (so you don't get duplicate prompts
// across other tabs / multiple open browser windows). `pane_id` is
// passed through verbatim; the web client resolves it to a display
// label using the same logic as the pane chrome, so the toast and the
// tile header always agree.
export const ExternalUrlOpenEventSchema = z.object({
  type: z.literal('external_url.open'),
  url: z.string().min(1),
  tab_id: z.string().optional(),
  pane_id: z.string().optional(),
});

// A pane's agent session changed (runner attached/detached, view-mode
// switched, turn started/ended, session id recorded). Deliberately thin —
// pane_id only — the client re-fetches /api/agent-sessions/by-pane/:id, so
// the event can't go stale and the payload can't drift from the store.
export const AgentSessionUpdatedEventSchema = z.object({
  type: z.literal('agent_session.updated'),
  pane_id: z.string(),
});

// An agent turn's lifecycle on the global bus, so a supervisor watching N
// worker panes holds ONE /ws/events (or /api/events SSE) subscription
// instead of N chat sockets. Ids only — no content payload; a subscriber
// that wants the words pulls the transcript. `fatal` means the pane's
// runner reported it is dying (dead workers matter as much as finished
// ones). `sid` is null only for a runner that reached a turn before its
// hello was accepted (defensive — hello always comes first).
export const AgentTurnEventSchema = z.object({
  type: z.literal('agent_turn'),
  pane_id: z.string(),
  phase: z.enum(['start', 'done', 'fatal']),
  sid: z.string().nullable(),
  backend: z.string(),
  /** Present only when this start relays this durable queue row. */
  queue_id: z.string().optional(),
  /**
   * Did a HUMAN press Stop on this turn? `done` only.
   *
   * On the bus because the anti-yield gate (chat/yield-gate.ts) subscribes
   * here, and Stop is the one condition it must never talk over: it is not
   * advice, and a prod sent into a turn somebody just halted is the cockpit
   * arguing with the person holding the button. The flag lives in the socket
   * handler's per-turn state, so without carrying it here a bus subscriber
   * cannot know and would have to guess.
   */
  stopped: z.boolean().optional(),
  /**
   * Did this turn END IN FAILURE? `done` only.
   *
   * Here for the same reason `stopped` is, and it was the sharper omission.
   * A turn can end three ways — cleanly, halted by a human, or broken — and
   * the bus could express only the first two, so a subscriber had to treat a
   * crash as a hand-over. `task-continue` has refused to continue a failed
   * turn since it was written ("re-sending into a broken runner is a loop
   * with a bill attached") because it reads the FRAME and can see `ok`; the
   * anti-yield gate reads the bus and could not.
   *
   * The case that proves it: a runner displaced mid-turn (ws.ts's 4001 path)
   * broadcasts `turn-done ok:false, error:'agent replaced by a newer runner'`
   * and then emitted a bare `done` here — so the gate paid for a model call
   * and prodded a chat whose runner had just been torn down.
   *
   * NOT the same as `phase: 'fatal'`, which is the RUNNER dying. This is a
   * turn that ran and failed inside a runner that is still there.
   */
  failed: z.boolean().optional(),
  /**
   * How many BACKGROUND COMMANDS this pane still has running, on a `done`.
   *
   * A turn ending is not the same as the work ending. The model can background
   * a Bash call that keeps running after the turn, and its completion starts
   * ANOTHER turn — which is how four sub-chat results arrived 5h42m–7h51m late
   * (#22): the round had been closed and summarised before that turn existed.
   * A retirement settle armed on this `done` is armed against a worker that is
   * demonstrably still working.
   *
   * Absent means "nobody told us", which every pre-existing emitter and every
   * non-claude backend means, and which reads the same as zero — the behaviour
   * before this field.
   */
  background: z.number().optional(),
});

// A chat's CARDS changed (set, cleared, or one went stale enough to redraw).
// Thin on purpose, exactly like `agent_session.updated` above: tab_id only, and
// the client re-fetches /api/tabs/:id/cards. A card's content is free-form and
// can be tens of KB, so putting it on the bus would push it at every connected
// device on every write — including the ones not looking at that chat.
export const CardsUpdatedEventSchema = z.object({
  type: z.literal('cards.updated'),
  tab_id: z.string(),
});

export const MuxpadEventSchema = z.discriminatedUnion('type', [
  CardsUpdatedEventSchema,
  PaneAddedEventSchema,
  PaneRemovedEventSchema,
  PaneUpdatedEventSchema,
  AgentSessionUpdatedEventSchema,
  AgentTurnEventSchema,
  TabAddedEventSchema,
  TabUpdatedEventSchema,
  TabRemovedEventSchema,
  TabsReorderedEventSchema,
  PrefsUpdatedEventSchema,
  WorkspaceAddedEventSchema,
  WorkspaceUpdatedEventSchema,
  WorkspaceRemovedEventSchema,
  ExternalUrlOpenEventSchema,
]);
export type MuxpadEvent = z.infer<typeof MuxpadEventSchema>;
