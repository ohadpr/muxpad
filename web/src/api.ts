import type { AgentMode, LayoutNode, PaneSpec, Tab, UrlHealth, Workspace } from '@muxpad/shared';
import type { WorkspaceTabs } from './lib/nav-search';
import { noteUnauthenticated } from './lib/signed-out';
import { primeTabDetail } from './lib/tab-detail-prime';

/**
 * Turn a failed response into something a human can read.
 *
 * The API answers errors as `{error:{code,message}}`, and the old wrapper
 * threw the raw body — so a refused action surfaced in the UI as literal
 * `409 {"error":{"code":"conflict","message":"…"}}`. Pull the message out
 * when the envelope is there; fall back to the status for anything else
 * (HTML error pages, proxies, an empty body).
 */
async function errorEnvelope(
  res: Response,
): Promise<{ message: string; code: string | null; error?: unknown }> {
  const text = await res.text().catch(() => '');
  try {
    const body = JSON.parse(text) as { error?: { message?: unknown; code?: unknown } };
    const m = body?.error?.message;
    const code = typeof body?.error?.code === 'string' ? body.error.code : null;
    if (typeof m === 'string' && m.trim()) return { message: m, code, error: body.error };
  } catch {
    // not our envelope — fall through
  }
  return {
    message: text.trim() ? `${res.status} ${text.slice(0, 200)}` : `request failed (${res.status})`,
    code: null,
  };
}

/**
 * A non-2xx response, carrying the STATUS alongside the human message.
 *
 * Callers used to get a bare Error and could only string-match, so a refusal
 * that means something specific (409 "this chat already has messages") was
 * indistinguishable from a generic failure and the UI couldn't act on the
 * server's answer. Still an Error, so every existing `e instanceof Error`
 * message path keeps working unchanged.
 */
/** One chat's last message (server chat/last-message), or `elsewhere` when the
 *  chat runs on another machine and its transcript is deliberately unreadable
 *  from here. `null` on the wire is every other absence. */
export type TabPreview = { text: string; by: 'user' | 'assistant' } | { elsewhere: true };

export class ApiError extends Error {
  readonly status: number;
  /**
   * The envelope's machine-readable `code`, when it had one.
   *
   * The status alone is too coarse for the refusals that matter: `has_messages`
   * and `mid_turn` are both 409 and mean opposite things to the UI (one says
   * "your view of this chat is wrong", the other says "not yet"). The
   * alternative — matching on the human sentence — breaks the first time the
   * wording is improved.
   */
  readonly code: string | null;
  constructor(message: string, status: number, code: string | null = null) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

/** The one JSON fetch wrapper — exported so feature libs (push, …) don't
 *  grow divergent copies of the same content-type/error/204 handling. */
export async function req<T>(input: RequestInfo, init?: RequestInit): Promise<T> {
  const send = (extra?: RequestInit) =>
    fetch(input, {
      ...init,
      ...extra,
      headers: {
        'content-type': 'application/json',
        ...(init?.headers ?? {}),
      },
    });
  let res = await send();
  // ── A 304 MUST NEVER REACH A CALLER ──────────────────────────────────────
  //
  // Every JSON GET carries an etag now (server/src/json-cache.ts), and the
  // browser is supposed to resolve the revalidation itself: it sends
  // If-None-Match, gets a bodiless 304, and hands US the cached body as an
  // ordinary 200. That is the whole mechanism, and it works.
  //
  // It worked 24 times out of 24 in a loop and failed ONCE — on the very first
  // load of a fresh origin, where a conditional request raced the cache entry
  // it was conditioned on. Chrome then has a 304 and nothing to resurrect, so
  // it passes the 304 up, `res.ok` is false, and `refreshWorkspaces` throws at
  // module scope: a blank cockpit from a cache race.
  //
  // There is no body to parse and nothing cached to fall back on, so the only
  // honest recovery is to ask again without the cache. `reload` sends no
  // validator, so the server cannot answer 304 to it and this can never loop.
  // GET ONLY. A 304 to a POST cannot come from this server (json-cache.ts
  // answers one only for a GET), but "cannot happen" is not a reason to build
  // a retry that would REPLAY A MUTATION if it ever did — a proxy, a captive
  // portal, or a future route are all somebody else's decision. Verified in
  // review: the unguarded version sent two identical POSTs and reported the
  // second as success.
  const method = (init?.method ?? 'GET').toUpperCase();
  if (res.status === 304 && method === 'GET') res = await send({ cache: 'reload' });
  if (!res.ok) {
    const { message, code, error } = await errorEnvelope(res);
    // team-muxpad: the server does not know who this browser is. Show WHY
    // (components/SignedOut) rather than leaving the cockpit loading forever.
    if (res.status === 401 && code === 'unauthenticated') noteUnauthenticated(error);
    throw new ApiError(message, res.status, code);
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

export interface TabWithPanes extends Tab {
  panes: PaneSpec[];
}

/** A folder the user has recently worked in — a one-tap option in the
 *  launch card. `path` is already snapped to its project root, so the chip
 *  and the session that starts from it name the same directory. */
export interface RecentFolder {
  path: string;
  name: string;
  /** `~`-relative form, for the chip's second line. */
  short: string;
  hasProject: boolean;
}

export interface AgentLaunchOptions {
  folders: RecentFolder[];
  /** Per-backend model lists, absent for a backend that has never run here —
   *  the card then offers only the harness's own default, which is honest. */
  models: Record<string, Array<{ value: string; displayName: string; resolvedModel?: string }>>;
  home: string;
}

/** One `/api/search` hit: where it was said, and the FTS5 snippet of it. */
export interface ArchiveSearchHit {
  sid: string;
  ts: number;
  role: string;
  snippet: string;
  /** team-muxpad (identity batch): who typed it, for a person's message. */
  author?: string;
  session?: {
    sid: string;
    pane_id: string | null;
    cwd: string | null;
    assistant: string | null;
  };
  /**
   * The MACHINE this was said on, when it was not this one.
   *
   * Absent for a local hit — presence is the fact, the same rule as the chat's
   * host cell. A remote hit carries no `session`: that enrichment comes out of
   * this machine's session tables, where another machine's sid does not
   * appear, and an empty one would read as a chat with no provenance rather
   * than a chat whose provenance lives elsewhere.
   */
  host?: string;
  node_id?: string;
}

export interface ArchiveSearchResponse {
  query: string;
  /** True when the raw FTS5 expression didn't parse and the server retried it
   *  as a quoted phrase — the results are still real, just less precise. */
  fallback: boolean;
  hits: ArchiveSearchHit[];
  /**
   * Which machines were asked and what each said — only when the cross-host
   * search ran.
   *
   * The errors are the point: "no results" and "the VM was asleep" are
   * different answers, and a machine that did not report must not be
   * indistinguishable from one with nothing in it.
   */
  machines?: Array<{ node_id: string; name: string; hits: number; error?: string }>;
}

export interface MovePaneResult {
  pane: PaneSpec | null;
  from_tab_id: string;
  /** Source workspace — may differ from the destination's (cross-ws moves). */
  from_workspace_id?: string;
  to_tab: Tab;
  /** True if the source tab was deleted because the pane was its last one. */
  from_tab_removed: boolean;
}

export const api = {
  /** One pane, decorated (title/attention/busy/…) + isRunning. */
  getPane: (id: string) =>
    req<PaneSpec & { isRunning: boolean }>(`/api/panes/${encodeURIComponent(id)}`),

  // ── Workspaces (the new top-level concept) ─────────────────────────────

  /** `all: true` includes hidden workspaces — the caller is responsible for
   *  keeping them out of user-facing lists. */
  listWorkspaces: (opts?: { all?: boolean }) =>
    req<Workspace[]>(`/api/workspaces${opts?.all ? '?all=1' : ''}`),

  createWorkspace: (name?: string) =>
    req<Workspace>('/api/workspaces', {
      method: 'POST',
      body: JSON.stringify(name ? { name } : {}),
    }),

  getWorkspace: (id: string) => req<Workspace>(`/api/workspaces/${id}`),

  patchWorkspace: (
    id: string,
    patch: { name?: string; slug?: string; default_node_id?: string | null },
  ) =>
    req<Workspace>(`/api/workspaces/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),

  deleteWorkspace: (id: string) => req<void>(`/api/workspaces/${id}`, { method: 'DELETE' }),

  reorderWorkspaces: (ids: string[]) =>
    req<void>('/api/workspaces/reorder', {
      method: 'POST',
      body: JSON.stringify({ ids }),
    }),

  // ── Tabs (per-workspace, what was historically called "workspaces") ───

  listTabs: (workspaceId: string) =>
    req<Tab[]>(`/api/tabs?workspaceId=${encodeURIComponent(workspaceId)}`),

  /**
   * EVERY visible workspace's tabs, grouped, in ONE request — the corpus the
   * sidebar's search box matches against.
   *
   * Deliberately not a fan-out of `listTabs` per workspace: `useTabs` only
   * fetches a workspace once something mounts for it, and a collapsed
   * workspace never has. Issuing N requests to fill that gap is exactly the
   * cold-load cost the per-workspace caches exist to avoid, so this is one
   * request, taken lazily on first focus of the box.
   */
  /**
   * ONE SETTING THAT BELONGS TO THE INSTALL — see server/src/store/PrefStore.
   *
   * The server pushes `prefs.updated` to every connected client afterwards,
   * which is what makes a theme pick land in every open window. `null` means
   * "nothing stored", and the browser's own default shows through.
   */
  /** The install's settings as they are NOW — the recovery path for a
   *  `prefs.updated` push that a disconnected window never heard. */
  prefs: () => req<{ prefs: Record<string, string> }>('/api/prefs'),

  setPref: (key: string, value: string | null) =>
    req<{ prefs: Record<string, string> }>(`/api/prefs/${encodeURIComponent(key)}`, {
      method: 'PUT',
      body: JSON.stringify({ value }),
    }),

  listAllTabs: () => req<{ workspaces: WorkspaceTabs[] }>('/api/tabs/all'),
  // Every unread chat, finished ones included — the inbox, not the live corpus
  // (web/src/lib/unread-tabs). Report text stripped; stored order kept.
  listUnreadTabs: () => req<{ workspaces: WorkspaceTabs[] }>('/api/tabs/unread'),

  /**
   * BOUNDED lookup over every chat, finished history included — the
   * historical half of ⌘K and the `@` picker, and how an archive hit whose
   * pane is not in the live corpus finds its chat. Exactly one of `q` (name /
   * headline / workspace), `paneIds`, or `tabIds` (exact references; both id
   * forms capped at 60 by the server). Report prose is stripped. Client side: lib/tab-lookup.
   */
  lookupTabs: (
    by: { q: string } | { paneIds: readonly string[] } | { tabIds: readonly string[] },
  ) =>
    req<{ workspaces: WorkspaceTabs[] }>(
      'q' in by
        ? `/api/tabs/lookup?q=${encodeURIComponent(by.q)}`
        : 'paneIds' in by
          ? `/api/tabs/lookup?paneIds=${by.paneIds.map(encodeURIComponent).join(',')}`
          : `/api/tabs/lookup?tabIds=${by.tabIds.map(encodeURIComponent).join(',')}`,
    ),

  /** Each chat's last message, for the phone's Activity list — its own request,
   *  never on the polled tab row (see server chat/last-message). */
  tabPreviews: (ids: readonly string[]) =>
    req<{ previews: Record<string, TabPreview | null> }>(
      `/api/tabs/previews?ids=${ids.map(encodeURIComponent).join(',')}`,
    ),

  /**
   * Full-text search over archived session transcripts — the search box's
   * "In messages" tier.
   *
   * OPTIONAL ENDPOINT. `/api/search` is mounted only when the archive exists
   * (server.ts), so a 404 here is a normal configuration, not a failure: the
   * caller stands the whole tier down and keeps the instant tier working.
   */
  /**
   * `hosts` asks every connected machine to search its own archive too and
   * merges the answers. On by default FROM THE UI: a person typing in the
   * search box is looking for a conversation, not for a conversation on a
   * particular computer — and on a single-machine install the flag costs
   * nothing, because the server has nobody to ask.
   *
   * (The in-pane `muxpad search` deliberately does NOT send it: a host's own
   * tools stay scoped to that host.)
   */
  searchMessages: (q: string, limit = 8, hosts = true) =>
    req<ArchiveSearchResponse>(
      `/api/search?q=${encodeURIComponent(q)}&limit=${encodeURIComponent(String(limit))}${
        hosts ? '&hosts=1' : ''
      }`,
    ),

  createTab: (
    workspaceId: string,
    body: {
      name?: string;
      layout?: LayoutNode;
      // Atomic tab-with-pane creation (the tabs-first default): 'shell' =
      // full-size terminal, 'agent' = a chat-native agent session.
      bootstrap?: 'shell' | 'agent';
      cwd?: string;
      // Which agent backend an 'agent' bootstrap runs. 'pick' creates it pending
      // (harness chosen in the chat page); default claude.
      backend?: 'claude' | 'codex' | 'codex-app' | 'cursor' | 'antigravity' | 'pick';
      /** Agent mode for an 'agent' bootstrap. Omitted → the server's
       *  DEFAULT_AGENT_MODE, which is 'chat'. */
      mode?: AgentMode;
    } = {},
  ) =>
    req<Tab & { panes?: TabWithPanes['panes'] }>('/api/tabs', {
      method: 'POST',
      body: JSON.stringify({ workspace_id: workspaceId, ...body }),
    }).then((t) => {
      // The create answers with its bootstrapped pane; hand it to the TabView
      // about to open this tab so it need not wait for a detail GET.
      if (Array.isArray(t.panes)) primeTabDetail(t as TabWithPanes);
      return t;
    }),

  getTab: (id: string) => req<TabWithPanes>(`/api/tabs/${id}`),

  patchTab: (
    id: string,
    patch: {
      name?: string;
      slug?: string;
      icon?: string;
      layout?: LayoutNode;
      view_mode?: 'split' | 'tabbed';
      /** Hold this tab at the top of its workspace block, above the rest. The
       *  whole list is in manual order now (shared/tab-order); pinning is what
       *  puts a chat in the block that is drag-reorderable and keeps it in
       *  view above however many chats accumulate below. */
      pinned?: boolean;
      /** The chat's own theme, or `null` to follow the device's default. A
       *  bare string rather than the ThemeChoice union: the server stores
       *  whatever it is given, and a client older than the theme it is being
       *  handed must not be the thing that refuses it. */
      theme?: string | null;
    },
  ) =>
    req<Tab>(`/api/tabs/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),

  /**
   * Retire a chat to the `done` group by hand — the manual path to the same
   * place decay leads. NOT a delete: nothing is removed, the chat keeps its
   * transcript, it stays findable by `@`, and sending it a message revives it.
   * This is what the row's × does now.
   *
   * A verb endpoint, like `seen` above, because that is the house style for
   * "do this to the tab" as opposed to "set this field" — and because `done`
   * is DERIVED from the clock server-side (see server/src/tab-clock.ts), so
   * archiving is "expire the clock now", not a column the client may write.
   */
  archiveTab: (id: string) => req<void>(`/api/tabs/${id}/archive`, { method: 'POST' }),

  /** PERMANENT. Behind the row's context menu, never a one-click affordance. */
  deleteTab: (id: string) => req<void>(`/api/tabs/${id}`, { method: 'DELETE' }),

  markTabSeen: (id: string) => req<void>(`/api/tabs/${id}/seen`, { method: 'POST' }),

  // Manually flag a tab unread — restores its attention dot until viewed.
  markTabUnread: (id: string) => req<void>(`/api/tabs/${id}/unread`, { method: 'POST' }),

  // Surgical "I'm looking at this one pane right now" used by mobile.
  // Keeps other panes' attention flags alive so the pane dropdown can
  // surface them.
  markPaneSeen: (id: string) => req<void>(`/api/panes/${id}/seen`, { method: 'POST' }),

  reorderTabs: (ids: string[]) =>
    req<void>('/api/tabs/reorder', {
      method: 'POST',
      body: JSON.stringify({ ids }),
    }),

  // ── Panes ──────────────────────────────────────────────────────────────

  createPane: (
    tabId: string,
    body: {
      kind?: 'shell' | 'url';
      url?: string;
      shell?: string;
      startup_cmd?: string | null;
      cwd?: string;
      env?: Record<string, string> | null;
      inherit_cwd_from?: string;
      face?: 'terminal' | 'web' | 'chat';
      /** Agent mode for an agent pane: 'chat' = Chat mode (muxpad's
       *  assistant, house contract overlaid), 'agent' = Agent mode (the
       *  harness as it ships). Omitted → derived from the startup command's
       *  own --mode flag, else the server default. */
      mode?: AgentMode;
      /** Server places the pane atomically (root append) — for callers
       *  without a local layout to patch (CLI, the nav sheet). */
      append_to_layout?: boolean;
    } = {},
  ) =>
    req<PaneSpec>(`/api/tabs/${tabId}/panes`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  deletePane: (id: string) => req<void>(`/api/panes/${id}`, { method: 'DELETE' }),

  /** Choose the harness for an EMPTY agent pane — sets the backend (and,
   *  optionally, the folder and model it starts with) and respawns the runner. */
  setAgentBackend: (
    paneId: string,
    backend: 'claude' | 'codex' | 'codex-app' | 'cursor' | 'antigravity',
    /** Omit to keep the pane's current mode; pass 'agent' for Agent mode —
     *  the harness exactly as it ships, no house contract on top. */
    mode?: AgentMode,
    /** Chosen at the moment of picking, in the launch card. Omit either to
     *  keep the pane's folder / let the harness pick its own model. */
    start?: { cwd?: string | undefined; model?: string | undefined },
  ) =>
    req<{
      backend: 'claude' | 'codex' | 'codex-app' | 'cursor' | 'antigravity';
      mode: AgentMode;
      /** The folder the session ACTUALLY got. The server snaps the request to
       *  the project root, so echoing our own input can name a different
       *  folder than the one running. Always prefer this. */
      cwd: string | null;
      model: string | null;
    }>(`/api/panes/${paneId}/agent-backend`, {
      method: 'POST',
      body: JSON.stringify({
        backend,
        ...(mode ? { mode } : {}),
        ...(start?.cwd ? { cwd: start.cwd } : {}),
        ...(start?.model ? { model: start.model } : {}),
      }),
    }),

  /** Folder + model choices for the empty chat's launch card, in one read.
   *  See server/src/routes/agent-launch.ts for why they travel together. */
  agentLaunchOptions: () => req<AgentLaunchOptions>('/api/agent-launch/options'),

  /** Convert an agent pane into a plain terminal (clears the startup command,
   *  flips to the terminal face, respawns). */
  convertPaneToTerminal: (paneId: string) =>
    req<void>(`/api/panes/${paneId}/as-terminal`, { method: 'POST' }),

  /** Convert an agent pane into a blank URL pane (URL chrome auto-focused). */
  convertPaneToWeb: (paneId: string) =>
    req<void>(`/api/panes/${paneId}/as-web`, { method: 'POST' }),

  /** Change a pane's working directory and respawn it there. */
  setPaneCwd: (paneId: string, cwd: string) =>
    req<void>(`/api/panes/${paneId}/cwd`, { method: 'POST', body: JSON.stringify({ cwd }) }),

  // Move a pane to another tab (any workspace). `toTabId` targets an
  // existing tab; `newTab` extracts it into a fresh tab — in `toWorkspaceId`
  // if given (dropping a pane on a workspace header), otherwise its own
  // workspace. The PTY keeps running — only the pane's parent tab + both
  // tabs' layouts change.
  movePane: (id: string, dest: { toTabId?: string; newTab?: boolean; toWorkspaceId?: string }) =>
    req<MovePaneResult>(`/api/panes/${id}/move`, {
      method: 'POST',
      body: JSON.stringify({
        to_tab_id: dest.toTabId,
        new_tab: dest.newTab,
        to_workspace_id: dest.toWorkspaceId,
      }),
    }),

  // Merge a whole tab into another: every pane moves over (keeping strip
  // order), the emptied source tab is deleted. Panes keep running.
  mergeTab: (id: string, intoTabId: string) =>
    req<{ to_tab: Tab; from_tab_id: string; moved_pane_ids: string[] }>(`/api/tabs/${id}/merge`, {
      method: 'POST',
      body: JSON.stringify({ into_tab_id: intoTabId }),
    }),

  // Move a whole tab (and its panes) to a different workspace.
  moveTabToWorkspace: (id: string, workspaceId: string) =>
    req<Tab>(`/api/tabs/${id}/move`, {
      method: 'POST',
      body: JSON.stringify({ workspace_id: workspaceId }),
    }),

  patchPane: (
    id: string,
    patch: {
      kind?: 'shell' | 'url';
      url?: string | null;
      name?: string | null;
      face?: 'terminal' | 'web' | 'chat';
      face_url?: string | null;
      /** Agent mode (Chat / Agent). Takes effect from the NEXT message: the
       *  live session gets a one-time in-band note, because no harness can
       *  rewrite a running session's system prompt. The full system-prompt
       *  overlay lands on the pane's next respawn. The mode chip says so. */
      mode?: AgentMode;
    },
  ) =>
    req<PaneSpec>(`/api/panes/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),

  respawnPane: (id: string) => req<void>(`/api/panes/${id}/respawn`, { method: 'POST' }),

  /** THIS CONVERSATION, ON TODAY'S INSTRUCTIONS — the one promise the Rebase
   *  button makes. NO mode is sent: the server picks the best it can do for
   *  this chat (see RebaseMode), which is how the button gets better when the
   *  transcript rebase lands without anything here changing. The `fresh`
   *  escape hatch — history summarised out of the window — is deliberately
   *  not reachable from the UI. */
  /**
   * WHAT THIS MACHINE HAS ON THE INTERNET, with each link's shelf life.
   *
   * `publish.create` is the most-used action muxpad has (118 of 230 recorded
   * acts) and until now the only way to see what was out there, or that a
   * link had three days left, was `muxpad publish --list` in a terminal.
   */
  listPublished: () =>
    req<{
      /**
       * `publishes`, which is what the route actually answers with
       * (routes/publish.ts). This said `items` for its first day — a field
       * name invented at the client and never checked against the server, so
       * `live.items` was undefined and `.find` took the whole drawer down
       * with "Cannot read properties of undefined". `req<T>` casts, it does
       * not validate, so TypeScript had nothing to disagree with and the
       * drawer's own tests mocked this function. publish-api.test.ts now pins
       * the two together.
       */
      publishes: {
        slug: string;
        name: string;
        url: string | null;
        files: number;
        bytes: number;
        created: number;
        expires: number | null;
        expired: boolean;
      }[];
    }>('/api/publish'),

  /** Another `days` from now — the link's own term is replaced, not added to.
   *  `days: 0` means never expires; the server owns the ceiling. */
  extendPublish: (slug: string, days: number) =>
    req<{ slug: string; expires: number | null; expired: boolean }>(
      `/api/publish/${encodeURIComponent(slug)}/lifespan`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ days }),
      },
    ),

  /** Take the link down. The BYTES stay — this is the reversible half; only
   *  `muxpad publish --rm` destroys anything. */
  expirePublish: (slug: string) =>
    req<{ slug: string; expires: number | null; expired: boolean }>(
      `/api/publish/${encodeURIComponent(slug)}/lifespan`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ expire: true }),
      },
    ),

  /**
   * Fork a chat into a new peer tab resuming a server-side copy of its whole
   * transcript (Claude and Codex).
   */
  forkChat: (paneId: string) =>
    req<
      Tab & {
        panes?: TabWithPanes['panes'];
        forked?: { from: string; sid: string; messages: number | null };
      }
    >(`/api/agent-sessions/${paneId}/fork`, {
      method: 'POST',
      body: '{}',
    }),

  /**
   * Rebase a pane. `agentMode` makes it the STRONG mode switch: the fresh
   * session boots under that mode's overlay as a system prompt, which a live
   * PATCH cannot do — and the pane is unchanged, so its crons, tasks, name and
   * drawer come with it. See the route's `agent_mode`.
   */
  rebasePane: (id: string, agentMode?: 'chat' | 'agent') =>
    req<{
      ok: boolean;
      /** Which rebase it managed — they are different acts (see RebaseMode). */
      mode?: 'transcript' | 'keep' | 'fresh';
      /** Why the transcript rebase was not the one used, when `auto` tried. */
      fallback?: string;
    }>(`/api/panes/${id}/rebase`, {
      method: 'POST',
      ...(agentMode ? { body: JSON.stringify({ agent_mode: agentMode }) } : {}),
    }),

  /**
   * Ask the SERVER whether this pane's web-face URL is actually serving.
   *
   * The page can only probe with `fetch(mode:'no-cors')`, and an opaque
   * response has no readable status — so `tailscale serve` answering 502 for a
   * dead local backend looks exactly like a healthy 200, and the user gets a
   * silent blank iframe. The server shares a machine with the app, isn't bound
   * by CORS, and can read the real status. See face-switch.ts's probeUrlLive
   * for how the two probes are combined.
   *
   * Throws (like every `req` call) when the endpoint itself is unavailable —
   * callers fall back to the opaque probe rather than treating that as "dead".
   */
  paneUrlHealth: (paneId: string, url: string) =>
    req<UrlHealth>(
      `/api/panes/${encodeURIComponent(paneId)}/url-health?url=${encodeURIComponent(url)}`,
    ),

  /** Summarize an agent pane's conversation to its deliverable (document
   *  surface's collapse-to-summary). Best-effort — returns empty strings if the
   *  transcript/session isn't available yet. */
  summarizePane: (paneId: string) =>
    req<{ summary: string; title: string; artifacts: string[] }>(`/api/panes/${paneId}/summarize`, {
      method: 'POST',
    }),

  /**
   * Upload one attachment, reporting how far it has got.
   *
   * XHR, NOT FETCH, and that is the whole reason this is not three lines of
   * `fetch`. `fetch` has no upload-progress event — the request body is sent
   * opaquely, and the promise settles once, at the end. The ceiling on this
   * route is 512 MB (a screen recording is a normal attachment here), so the
   * difference between the two is a spinner that spins for four minutes
   * against a bar that says 38%.
   *
   * `onProgress` is called with bytes sent and the total when the browser can
   * compute it (`lengthComputable` is false for a stream it cannot measure, and
   * a caller that assumed a total would divide by zero). `signal` aborts the
   * transfer for real — the request stops, rather than being left to finish
   * into a handler nobody reads.
   */
  uploadAttachment: (
    paneId: string,
    blob: Blob,
    name: string,
    opts: {
      onProgress?: (loaded: number, total: number | null) => void;
      signal?: AbortSignal;
    } = {},
  ): Promise<{ path: string }> =>
    new Promise((resolve, reject) => {
      if (opts.signal?.aborted) {
        reject(new DOMException('Upload canceled', 'AbortError'));
        return;
      }
      const fd = new FormData();
      fd.append('file', blob, name);
      const xhr = new XMLHttpRequest();
      xhr.open('POST', `/api/panes/${encodeURIComponent(paneId)}/attachments`);
      xhr.responseType = 'text';
      const onAbort = () => xhr.abort();
      opts.signal?.addEventListener('abort', onAbort);
      const done = () => opts.signal?.removeEventListener('abort', onAbort);
      if (opts.onProgress)
        xhr.upload.addEventListener('progress', (e) => {
          opts.onProgress?.(e.loaded, e.lengthComputable ? e.total : null);
        });
      xhr.addEventListener('load', () => {
        done();
        // SAME ERROR SHAPE AS BEFORE: the body text, which lib/upload-error
        // unwraps from the server's JSON envelope. A status line here instead
        // would have thrown away the sentence the server wrote for the user.
        if (xhr.status < 200 || xhr.status >= 300) {
          reject(new Error(xhr.responseText || `upload failed (${xhr.status})`));
          return;
        }
        try {
          resolve(JSON.parse(xhr.responseText) as { path: string });
        } catch {
          reject(new Error('upload returned an unreadable response'));
        }
      });
      // A dropped connection and a cancel are different events with different
      // words: one is a failure to report, the other is something the user did.
      xhr.addEventListener('error', () => {
        done();
        reject(new Error('upload failed — the connection dropped'));
      });
      xhr.addEventListener('abort', () => {
        done();
        reject(new DOMException('Upload canceled', 'AbortError'));
      });
      xhr.send(fd);
    }),
};
