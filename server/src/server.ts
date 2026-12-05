import { setSayKey } from '@muxpad/shared';
import type Database from 'better-sqlite3';
import { Hono } from 'hono';
import type { AgentBridge } from './agent-bridge.js';
import { apiAuth, authMode, initApiAuth, rotateForTeamMode, throttleRefusal } from './api-auth.js';
import type { AppRegistry } from './apps/AppRegistry.js';
import type { AppStatusProbe } from './apps/AppStatus.js';
import type { ArchiveDb } from './archive/ArchiveDb.js';
import { awaitingPanes } from './browser/AwaitingPerson.js';
import { KeepAwake } from './browser/KeepAwake.js';
import { wakeBrowser } from './browser/WakeBrowser.js';
import { findChrome } from './browser/findChrome.js';
import { browserHostEntry } from './browser/hostEntry.js';
import type { CronScheduler } from './cron/CronScheduler.js';
import { EventBus } from './events.js';
import { type Funnel, localFunnel } from './funnel.js';
import { jsonCache } from './json-cache.js';
import type { PaneOps } from './node-link/PaneRouter.js';
import { initPaneKeys } from './pane-key.js';
import { mountPersonalFeatures, personalFeaturesEnabled } from './personal-features.js';
import { decorateWorkspace } from './ptyd-cache.js';
import type { PtydCache } from './ptyd-cache.js';
import type { PtydClient } from './ptyd-client/PtydClient.js';
import type { Presence, PushService } from './push.js';
import type { Transcriber } from './review/transcribe.js';
import { agentLaunchRoutes } from './routes/agent-launch.js';
import { agentSessionsRoutes } from './routes/agent-sessions.js';
import { appsRoutes } from './routes/apps.js';
import { attachmentsRoutes } from './routes/attachments.js';
import { bootRoutes } from './routes/boot.js';
import { browserProxyRoutes, browsersRoutes } from './routes/browsers.js';
import { allCardsRoutes, cardsRoutes } from './routes/cards.js';
import { chatActionsRoutes } from './routes/chat-actions.js';
import { cronsRoutes } from './routes/crons.js';
import { eventsRoutes } from './routes/events.js';
import { nodesRoutes } from './routes/nodes.js';
import { openRoutes } from './routes/open.js';
import { paneIoRoutes } from './routes/pane-io.js';
import { panesScopedRoutes, panesTabScopedRoutes } from './routes/panes.js';
import { prefsRoutes } from './routes/prefs.js';
import { publishRoutes } from './routes/publish.js';
import { pushRoutes } from './routes/push.js';
import { reviewRoutes } from './routes/review.js';
import { archiveRoutes, searchRoutes } from './routes/search.js';
import { secretsRoutes } from './routes/secrets.js';
import { sessionForkRoutes } from './routes/session-fork.js';
import { summaryRoutes } from './routes/summary.js';
import { tabsRoutes } from './routes/tabs.js';
import { tasksRoutes } from './routes/tasks.js';
import { voiceRoutes } from './routes/voice.js';
import { workspacesRoutes } from './routes/workspaces.js';
import { sameOriginGuard } from './same-origin.js';
import { readOrCreateSayKey } from './say-key.js';
import { PrefStore } from './store/PrefStore.js';
import { TabStore } from './store/TabStore.js';
import { WorkspaceStore } from './store/WorkspaceStore.js';
import type { TabActivity } from './tab-activity.js';
import { clockSnapshot } from './tab-clock.js';
import { orderedTabsForWorkspace } from './tab-list.js';
import { installPaneOwnerEnv, installPaneOwnerResolver } from './team/access.js';
import { viewerWorkspaceFilter } from './team/access.js';
import { auditMutations } from './team/audit-hooks.js';
import { teamGuard } from './team/guard.js';
import { principalOf, principalUser, teamAuth, teamAuthConfig } from './team/identity.js';
import { teamListFilter } from './team/list-filter.js';
import { publishAttribution } from './team/publish-attribution.js';
import { teamUserRoutes } from './team/routes.js';
import { mountTeamConnectors } from './team/team-connectors.js';
import type { VoiceSessionManager } from './voice/VoiceSessionManager.js';

export interface AppDeps {
  db: Database.Database;
  /**
   * Connected ptyd control client. The route layer issues control RPCs
   * (ensurePane, killPane, markSeen, closePtyClients) against this — no
   * PaneRuntime lives on the main server anymore.
   */
  /**
   * THE CONCRETE CLIENT — this is the root that owns it, and it hands it to
   * the pty-proxy routes that need `socketPath`.
   *
   * Modules doing only pane LIFECYCLE declare {@link PaneOps} instead, which
   * PtydClient satisfies. That is the seam a PaneRouter is injected at, once
   * every lifecycle path is node-aware.
   */
  ptyd: PtydClient;
  /**
   * The NODE-AWARE transport for pane LIFECYCLE, when one has been built.
   *
   * Two handles rather than one because they answer different questions.
   * `ptyd` above is this machine's socket client and is what the pty-PROXY
   * paths need (they read `socketPath`); `paneOps` is where a pane
   * operation should be SENT, which may be another machine.
   *
   * Optional, and absent means "use the local client" — so a caller that has
   * not been taught about nodes behaves exactly as before rather than failing
   * to start.
   */
  paneOps?: PaneOps;
  /**
   * Per-pane decoration cache populated from ptyd push events. The HTTP
   * handlers read this synchronously (workspace lists, tab GET, cwd-
   * inherit-from-sibling) instead of round-tripping to ptyd per request.
   */
  cache: PtydCache;
  dataDir: string;
  /**
   * This machine's tailnet host, if known. The viewer link is built on it so a
   * handoff can be answered from a phone; null falls back to loopback rather
   * than assembling a hostname that would fail later and less visibly.
   */
  browserTailnetHost?: () => string | null;
  /**
   * This server's own loopback address, handed to a browser host so it can say
   * a page was actually visited. Loopback rather than the tailnet name: the
   * host runs on this machine and the call is an internal one.
   */
  selfUrl?: string;
  /**
   * In-process pub/sub for structural state-change events. Routes emit
   * here after a successful mutation; the /ws/events upgrade arm
   * (server/src/ws.ts) fans the events out to subscribed browsers.
   * Optional in `AppDeps` so tests that don't care about events can omit
   * it — `createApp` materialises a bus locally in that case.
   */
  events?: EventBus;
  /**
   * Late-bound relay into the ws layer's agent-runner registry (see
   * agent-bridge.ts). Optional so HTTP-only tests can omit it — the send
   * route then reports the agent as unavailable.
   */
  agentBridge?: AgentBridge;
  /**
   * Shared per-tab activity recorder (the living sidebar's recency signal).
   * The routes only need it to DROP a deleted tab's throttle memo; the ws
   * layer owns the writes. Optional — without it the memo for a deleted tab
   * simply lingers until restart.
   */
  tabActivity?: TabActivity;
  /**
   * Queue rows destroyed without being relayed — see the same dep on
   * `panesScopedRoutes` and on the ws layer. Optional: without it a worker
   * report dropped by a folder change is lost, which is the pre-existing
   * behaviour.
   */
  onQueueDropped?: (queueIds: readonly string[]) => void;
  /**
   * Web Push subscriptions + delivery (see push.ts). Optional so tests
   * that don't exercise notifications can omit it — the /api/push routes
   * simply aren't mounted then.
   */
  push?: PushService;
  /**
   * Client active-device heartbeat sink. POST /api/presence marks it; the
   * pane notifier holds pushes while it reads active. Optional (tests / no
   * push).
   */
  presence?: Presence;
  /**
   * Session-archive index (`archive.sqlite`, see archive/). Optional so
   * tests that don't exercise search can omit it — /api/search and
   * /api/archive simply aren't mounted then.
   */
  archive?: ArchiveDb;
  /**
   * Ask the other machines to search their own archives too (`hosts=1`).
   *
   * Optional, and absent is the single-machine install: the flag then does
   * nothing rather than erroring, so a client can always send it.
   */
  /**
   * The node table changed — re-sync the live links.
   *
   * Absent in tests, where there are no links to sync; the routes then simply
   * write the rows.
   */
  onNodesChanged?: () => void;
  searchHosts?: (
    q: string,
    opts: { limit: number; role?: string; scope?: { hidePanes: string[] } },
  ) => Promise<
    Array<{ nodeId: string; name: string; hits: unknown[]; fallback: boolean; error?: string }>
  >;
  /**
   * Ask a host to prove the connector call it is relaying is its own.
   *
   * Optional, like every other host-shaped dep here: an install with no hosts
   * simply never has a proof to offer, and every connector call is local. Only
   * the single-person connectors use it (personal-features.ts), which is why
   * the team fork had no need of it and dropped it — but a merged muxpad still
   * runs them, so it comes back.
   */
  signOrigin?: (
    nodeId: string,
    callId: string,
    action: string,
    payload: unknown,
  ) => Promise<unknown | null>;
  /**
   * Publish deps (routes/publish.ts): the funnel manager that ensures the
   * public Tailscale Funnel on publish. Optional so tests can omit it — the
   * routes are still mounted, backed by a localFunnel that NEVER execs
   * tailscale (nothing a test does can expose content publicly).
   */
  publish?: {
    funnel: Funnel;
    publicPort?: number;
    /** MUXPAD_PUBLIC_BASE_URL — outranks every discovered base. See
     *  public-base.ts for why discovery cannot be trusted for a SHAREABLE url. */
    publicBaseUrl?: string | undefined;
    /** Test-only override for the base reachability probe. */
    baseProbe?: ((url: string) => Promise<import('@muxpad/shared').UrlHealth>) | undefined;
    baseProbeTtlMs?: number | undefined;
    /**
     * The no-exec tailnet-name lookup. Absent = off, like `funnel` absent means
     * localFunnel: a test-built app never touches the network by accident.
     */
    tailnetHostname?: (() => Promise<string | null>) | undefined;
    /**
     * muxpad's own Cloudflare tunnel (tunnel/TunnelApp.ts). Omitted here means
     * a publish never starts one — which is what every test wants: a suite
     * that could open a public tunnel by accident is not a suite.
     */
    tunnel?:
      | {
          ensure(opts?: { start?: boolean }): Promise<
            import('./tunnel/TunnelApp.js').TunnelEnsureResult
          >;
          firstUrlWaitMs?: number;
        }
      | undefined;
  };
  /**
   * The server-owned cron scheduler (cron/CronScheduler.ts). Optional so
   * HTTP-only tests can omit it — /api/crons is still mounted and answers
   * honestly (empty list, 503 on writes) rather than 404ing.
   */
  cronScheduler?: CronScheduler;
  /**
   * The app registry (apps/AppRegistry.ts) and its status probe. Optional so
   * HTTP-only tests can omit them — /api/apps is still mounted and answers
   * honestly: reads work against the DB, writes 503 rather than 404, and an
   * app's `state` degrades to the enabled flag with `pty`/`health` null instead
   * of inventing a status nothing measured.
   */
  apps?: { registry?: AppRegistry | undefined; status?: AppStatusProbe | undefined };
  /**
   * Voice mode's session manager (voice/VoiceSessionManager.ts) — the SDP relay
   * plus every cost control. Optional: without it /api/voice is still mounted
   * and answers `configured: false` / 503, which is renderable. An install with
   * no MUXPAD_OPENAI_API_KEY reaches the same answer through a manager that has
   * no transport, so the "voice is off" path is one behaviour, not two.
   */
  voice?: VoiceSessionManager;
  /**
   * Screen review's two stateless calls (review/): the transcriber for one
   * utterance of audio, and the install's vocabulary to bias it with. Optional
   * for the same reason voice is — /api/review stays mounted and answers
   * `configured: false` / 503 rather than 404.
   */
  review?: {
    transcribe?: Transcriber | undefined;
    glossary?: (() => readonly string[]) | undefined;
  };
  /**
   * Extra hostnames the CSRF guard trusts as an Origin, on top of loopback
   * and "same hostname as Host". Production reads MUXPAD_ALLOWED_ORIGINS;
   * this is the injection seam for tests. See same-origin.ts.
   */
  allowedOrigins?: Set<string>;
}

export function createApp(deps: AppDeps): Hono {
  const app = new Hono();
  // Default to a bus that has zero subscribers; emissions become no-ops.
  // Keeps the route-level emit() calls type-clean without forcing every
  // test harness (or the WS-less HTTP smoke tests) to construct one.
  // Lifecycle calls go through the router when there is one. Built here, once,
  // so no route module has to decide — a per-route choice is how two of them
  // end up disagreeing about which machine a pane is on.
  const resolved = {
    ...deps,
    events: deps.events ?? new EventBus(),
    paneOps: deps.paneOps ?? deps.ptyd,
  };
  const tabStore = new TabStore(deps.db);
  resolved.events.setTabWorkspaceResolver((id) => tabStore.getWorkspaceId(id));
  // CSRF: refuse a state-changing request that a foreign page made on the
  // user's behalf. muxpad has no auth — reachability is authorization — so
  // without this, any web page open on a tailnet browser could POST
  // /api/apps (an arbitrary command that autostarts every boot) or
  // /api/crons (unattended agent work across reboots) as a CORS *simple
  // request*, with no preflight to stop it. Mounted FIRST so it covers every
  // route below, including ones not yet written. See same-origin.ts for what
  // is allowed and why the CLI (which sends no Origin) still works.
  app.use('*', sameOriginGuard(deps.allowedOrigins ? { allowedOrigins: deps.allowedOrigins } : {}));
  // ── WHO IS CALLING ────────────────────────────────────────────────────
  //
  // The guard above answers "did a foreign PAGE make this request". This one
  // answers "does the caller hold this install's credential at all", which is
  // the question that has never been asked — see api-auth.ts for the list of
  // what an unauthenticated caller gets today (a shell, an autostarting
  // command, any readable file published, and the runner behind a live chat).
  //
  // It has to exist before the multi-node link does: a remote node is by
  // definition a caller that has the URL and not the filesystem, and the
  // whole point of that plan's secret boundary is that reaching muxpad is not
  // the same as being allowed to use it.
  //
  // DEFAULT IS `off` AND INSTALLS NOTHING. This machine runs ~120 panes, ~46
  // browser hosts and a published tunnel; flipping verification on in one
  // step would 401 all of them, and the repair for an agent pane is a respawn,
  // which kills its background subagents. `MUXPAD_API_AUTH=observe` logs what
  // WOULD be refused so the flip can be decided from evidence instead of from
  // this comment.
  initApiAuth(resolved.dataDir);
  // Review R1/R2 (D1): a key that single-user mode (or an upstream build,
  // which wrote no marker) may have handed to a browser is replaced on the
  // first team-mode boot, and again after any stint that issued it to one.
  // Scripts re-read the file each call; runners re-read it on every dial.
  if (teamAuthConfig().mode === 'proxy' && rotateForTeamMode(resolved.dataDir))
    console.warn('[team] install key rotated: it was not minted by a team-mode boot');
  // TEAM SIGN-IN (team-muxpad M3). Resolves the caller — a person via the
  // auth proxy, a pane via its key, or the install — for every route below,
  // and in `MUXPAD_AUTH_MODE=proxy` refuses anyone it cannot name. It
  // supersedes the shared-secret gate below, which would refuse browsers
  // (team mode never hands them the install cookie). See team/identity.ts.
  app.use('*', teamAuth({ db: resolved.db }));
  // ── THE SHARED-SECRET GATE, ABOVE EVERYTHING IT GATES ─────────────────
  //
  // `MUXPAD_API_AUTH=enforce` is how a single-person install refuses a caller
  // that does not hold its credential. It used to be mounted BELOW the team
  // user routes and the team connectors, and Hono stops at the first route
  // that matches — so on a personal install with enforce ON, `/api/tabs` and
  // `/api/workspaces` correctly answered 401 while `/api/users`, `/api/audit`
  // and `/api/team/usage` answered 200 to anybody who could reach the port,
  // and `PUT /api/tabs/:id/visibility` answered 200 TO A WRITE. Measured, on
  // a booted instance, after a review pointed at the ordering.
  //
  // It stays OFF in team mode (`teamAuth` above has already named the caller,
  // and a browser there never holds the install cookie — gating it here would
  // refuse every person who signed in properly). That condition is unchanged;
  // only the position is.
  if (authMode() !== 'off' && teamAuthConfig().mode !== 'proxy')
    app.use(
      '*',
      apiAuth({
        mode: () => authMode(),
        // Throttled and collapsed to the caller SHAPE — see api-auth.ts.
        // Unthrottled, the UI's five-second poll alone writes this log into
        // uselessness and buries the caller you needed to find.
        onRefusal: ({ method, path, agent }) => {
          const line = throttleRefusal(method, path, agent);
          if (line) console.log(line);
        },
      }),
    );
  // Owner + visibility (M4): read-only for non-owners, 404 for private rows.
  installPaneOwnerResolver();
  installPaneOwnerEnv(resolved.db);
  // M6: every act that changes who-runs-what lands in the audit log —
  // mounted before the guard so its refusals are recorded too.
  app.use('/api/*', auditMutations({ db: resolved.db }));
  app.use('/api/*', teamGuard({ db: resolved.db }));
  app.route(
    '/api',
    teamUserRoutes({ db: resolved.db, events: resolved.events, cache: resolved.cache }),
  );
  // M5: the team's bot connectors (no approval for safe actions) and owner
  // approval for risky ones — through ONE door, because the personal Slack
  // connector claims the same namespace and they must never both answer it.
  // See team/team-connectors.ts for what that collision looked like.
  mountTeamConnectors(app, { db: resolved.db });
  // A VALIDATOR AND A COMPRESSOR ON EVERY JSON GET.
  //
  // Measured on an idle page with 537 tabs: ~2.2 MB of JSON every twenty
  // seconds, nearly all of it byte-identical to what the client already held,
  // because the UI polls to catch edges the push bus can miss. An etag turns
  // each of those into a 304 with no body; compression handles the ones that
  // genuinely changed (the 497 KB tab list gzips to ~60 KB). Nothing on the
  // client changes — the browser does the revalidation itself. See
  // json-cache.ts, which also lists what it must never touch (the SSE feed
  // above all).
  //
  // Mounted straight after the origin guard so it covers every route below,
  // including ones not yet written: the set of endpoints something polls is
  // not a list anybody maintains.
  app.use('/api/*', jsonCache());
  // team-muxpad M4: drop private rows from list responses (inside the etag
  // layer, so it filters plain JSON and the etag covers what was sent).
  app.use('/api/*', teamListFilter({ db: resolved.db }));
  // M6: who published what; only the publisher or an admin may take it down.
  app.use('/api/*', publishAttribution({ db: resolved.db, dataDir: resolved.dataDir }));
  // `mode` rides along because the CLI needs it and has nowhere else to ask.
  // ONE binary ships both Slacks — the personal one posts as the owner through
  // the broker and waits for a passkey, the team one posts as a workspace bot
  // and waits for nobody — and `muxpad slack post` must pick the right one. The
  // shell cannot read `personalFeaturesEnabled()`, and guessing from the
  // presence of the broker would be wrong on a dev box that has both. The
  // status CODE is unchanged: node-vs-server detection keys on that, not the
  // body (see scripts/muxpad, the two-probe discriminator).
  //
  // This route is AUTH-EXEMPT (api-auth.ts: a liveness probe must not need a
  // secret), so `mode` is readable by anything that can reach the port. That
  // is deliberate and it is the reason this is not a route of its own: on a
  // team server an authenticated `/api/mode` is exactly what a local CLI
  // might be refused, and a slack post that silently took the PERSONAL arm
  // because the probe 403'd would fail for every team user. What leaks is
  // which product this is — which its sign-in page already says — and not a
  // credential, a name or a path.
  app.get('/api/health', (c) =>
    c.json({ ok: true, mode: personalFeaturesEnabled() ? 'personal' : 'team' }),
  );
  // Active-device heartbeat: the web app POSTs this while foregrounded and
  // interacted-with, so push notifications hold off while you're at a device.
  app.post('/api/presence', (c) => {
    // team-muxpad (review R1, V16): presence is per person.
    resolved.presence?.mark(principalUser(principalOf(c))?.id ?? null);
    return c.body(null, 204);
  });
  // ── LIFECYCLE ROUTES GET THE ROUTER ──────────────────────────────────
  //
  // Same deps, with `ptyd` swapped for the node-aware transport. Only the
  // routes that CREATE, KILL or INSPECT panes are given it; `paneIoRoutes`
  // below keeps the concrete client for local unix-socket attaches and also
  // takes `paneOps` so remote panes check liveness on their own machine.
  //
  // With no remote node configured, `paneOps` IS the local client, so this
  // substitution changes nothing at all — which is what makes it safe to
  // introduce ahead of the first remote pane.
  const lifecycle = { ...resolved, ptyd: resolved.paneOps };
  app.route('/api/workspaces', workspacesRoutes(lifecycle));
  // Which machines muxpad knows about. Read-only on purpose — see routes/nodes.ts.
  app.route(
    '/api/nodes',
    nodesRoutes({
      db: resolved.db,
      ...(resolved.dataDir ? { dataDir: resolved.dataDir } : {}),
      // Re-dial on change, so pairing a machine never ends in "now restart
      // muxpad" — a restart drops every runner's socket.
      ...(resolved.onNodesChanged ? { onChanged: resolved.onNodesChanged } : {}),
    }),
  );
  // `muxpad say` — the key that tells an invocation from a mention of one.
  // Set before any transcript is read, because a reader with no key leaves the
  // marker as raw tool output rather than guessing.
  // Per-pane keys, so a `muxpad` invocation can prove which pane it is in
  // without ptyd being asked anything — see pane-key.ts.
  initPaneKeys(resolved.dataDir);
  const theSayKey = readOrCreateSayKey(resolved.dataDir);
  setSayKey(theSayKey);
  // team-muxpad (review R3, live #9): the key is for `muxpad say` running in
  // a pane. A browser holding it could plant text that a teammate's agent
  // echoes as a forged "say" in their chat. People never need it.
  app.get('/api/say/key', (c) => {
    if (teamAuthConfig().mode !== 'off' && principalOf(c)?.kind === 'user')
      return c.json({ error: { code: 'forbidden', message: 'the say key is for agents' } }, 403);
    return c.json({ key: theSayKey });
  });

  // THE SINGLE-PERSON FEATURES, from one place. Slack-as-the-user and the
  // mail archive both rest on one human owning the account being acted on,
  // which a team install does not have — see personal-features.ts, which is
  // also what makes this mount a no-op there rather than a deletion.
  mountPersonalFeatures(app, {
    db: resolved.db,
    dataDir: resolved.dataDir,
    // A connector call relayed from a host can be PROVEN to come from that
    // host, which is what lets a remote machine hold a timed approval at all.
    ...(resolved.signOrigin ? { signOrigin: resolved.signOrigin } : {}),
  });
  // ONE request for the sidebar's first two rungs, fired by an inline script
  // in index.html while the bundle is still downloading. See routes/boot.ts
  // for the cold-load trace that justifies it.
  app.route(
    '/api/boot',
    bootRoutes({
      // One clock snapshot for the whole boot (it used to scan the tabs table
      // twice), and — team, review R1/V5 — the selected workspace is chosen
      // among the ones the caller can see, so a slug never resolves a hidden
      // id. Independent: the first is cost, the second is access.
      snapshot: () => clockSnapshot(resolved.db),
      canSee: (id: string) => viewerWorkspaceFilter(resolved.db)(id),
      prefs: () => new PrefStore(resolved.db).all(),
      // DECORATED THE SAME WAY `/api/workspaces` decorates them — the whole
      // value of a prefetch is that the app can use it verbatim.
      listWorkspaces: (opts, clocks) => {
        const snap = clocks ?? clockSnapshot(resolved.db);
        return new WorkspaceStore(resolved.db)
          .list(opts)
          .map((w) => decorateWorkspace(resolved.cache, resolved.db, w, snap));
      },
      // SAME SHAPE AS THE ROUTE IT STANDS IN FOR, report text included —
      // which here means excluded. `GET /api/boot` prefetches the sidebar's
      // first rungs, and tab-list.ts's whole reason for existing is that a
      // prefetch disagreeing with its endpoint makes the sidebar render one
      // thing and then change it.
      listTabs: (workspaceId, clocks) =>
        orderedTabsForWorkspace(resolved.db, resolved.cache, workspaceId, clocks, {
          omitReportText: true,
        }),
    }),
  );
  app.route('/api/tabs', tabsRoutes(lifecycle));
  app.route('/api/tabs', panesTabScopedRoutes(lifecycle));
  // Chat cards — named persistent blocks pinned in a conversation. Tab-scoped
  // because a card belongs to a chat; see routes/cards.ts.
  app.route('/api/tabs', cardsRoutes(resolved));
  // Every card on the install, across every chat — the cards page. See
  // allCardsRoutes for why it is not a child of /api/tabs.
  app.route('/api/cards', allCardsRoutes(resolved));
  app.route('/api/tabs', tasksRoutes({ db: resolved.db }));
  app.route('/api/panes', panesScopedRoutes(lifecycle));
  app.route(
    '/api/panes',
    paneIoRoutes({
      ...resolved,
      paneOps: resolved.paneOps,
      ...(resolved.dataDir ? { dataDir: resolved.dataDir } : {}),
    }),
  );
  app.route('/api/panes', chatActionsRoutes(resolved));
  // One theme for the whole install, pushed to every open window — see
  // store/PrefStore.ts. Mounted beside the other reads rather than under
  // /api/settings: there is no per-device settings endpoint and never was,
  // because every other setting IS per-device and lives in localStorage.
  app.route('/api/prefs', prefsRoutes({ db: resolved.db, events: resolved.events }));
  app.route('/api/panes', attachmentsRoutes(resolved));
  app.route('/api/panes', summaryRoutes(resolved));
  app.route('/api/open', openRoutes(resolved));
  // Voice mode's SDP relay + its cost controls. Always mounted (see
  // routes/voice.ts): "no API key" must be an answer, not a 404.
  app.route('/api/voice', voiceRoutes({ voice: resolved.voice }));
  // Screen review — talk while you point, get back addressed notes. Same
  // always-mounted contract as voice; see routes/review.ts.
  app.route(
    '/api/review',
    reviewRoutes({
      transcribe: resolved.review?.transcribe,
      glossary: resolved.review?.glossary,
    }),
  );
  // SSE mirror of /ws/events — curl-able subscription for scripts/agents.
  app.route('/api/events', eventsRoutes(resolved));
  app.route('/api/agent-sessions', agentSessionsRoutes(lifecycle));
  app.route('/api/agent-sessions', sessionForkRoutes(lifecycle));
  // What the empty chat's harness picker needs to offer folder + model at the
  // moment of choosing, in one read (see routes/agent-launch.ts).
  // ── SECRETS: a key gets saved WITHOUT being typed into a chat ─────────
  //
  // Mounted in BOTH modes, unlike the personal connectors, because it is not
  // one person's integration — it is somewhere for an API key to live that is
  // not a transcript. A team server needs that more than a laptop does.
  // See routes/secrets.ts for what it deliberately is not (a vault).
  app.route('/api/secrets', secretsRoutes({ dataDir: resolved.dataDir }));
  app.route('/api/agent-launch', agentLaunchRoutes(resolved));
  // Durable schedules (`muxpad cron`). See docs/plans/2026-08-14-muxpad-cron.md.
  app.route(
    '/api/crons',
    cronsRoutes({
      db: resolved.db,
      cache: resolved.cache,
      events: resolved.events,
      ...(resolved.cronScheduler ? { scheduler: resolved.cronScheduler } : {}),
    }),
  );
  // Hosted, kind one: supervised local app servers (`muxpad app`). Kind two —
  // published artifacts — is /api/publish below. Two verbs, two kinds; they
  // share a VIEW, never a primitive.
  app.route(
    '/api/apps',
    appsRoutes({
      db: resolved.db,
      ...(resolved.apps?.registry ? { registry: resolved.apps.registry } : {}),
      ...(resolved.apps?.status ? { status: resolved.apps.status } : {}),
    }),
  );
  // Browsers muxpad OWNS — one headless Chrome per named profile, with a
  // screencast a person can take the wheel of. Mounted next to apps because
  // that is what a browser owner IS (an app row in a hidden workspace); what
  // lives on its own surface is the profile naming and the wheel.
  //
  // Only mounted when the app registry is present: without a registry there is
  // nothing that could start a browser, and a route that 500s on every call is
  // worse than a 404.
  if (resolved.apps?.registry) {
    const keepAwake = new KeepAwake();
    // A server that restarts mid-summons must come back with the chat still
    // reading as parked — the event log survived, so the state should too.
    resolved.cache.setAwaitingPerson(awaitingPanes(resolved.db));
    app.route(
      '/api/browsers',
      browsersRoutes({
        db: resolved.db,
        dataDir: resolved.dataDir,
        hostEntry: browserHostEntry(),
        cwd: resolved.dataDir,
        registry: resolved.apps.registry,
        ...(resolved.selfUrl ? { apiUrl: resolved.selfUrl } : {}),
        ...(resolved.browserTailnetHost ? { tailnetHost: resolved.browserTailnetHost } : {}),
        // Pressing Done in the viewer tells the conversation that asked. The
        // relay is the same one the chat composer uses, so a message that
        // arrives mid-turn queues rather than being dropped.
        ...(resolved.agentBridge
          ? {
              resumeAgent: (paneId: string, text: string) =>
                resolved.agentBridge?.send(paneId, text),
            }
          : {}),
        // A summons parks its chat as `blocked` until the card answers it, and
        // keeps this machine awake for the person on their way. See
        // browser/AwaitingPerson.ts and browser/KeepAwake.ts.
        onSummonsChange: (profile: string, waiting: boolean) => {
          resolved.cache.setAwaitingPerson(awaitingPanes(resolved.db));
          if (waiting) keepAwake.hold(profile);
          else keepAwake.release(profile);
        },
      }),
    );
    // The viewer, served underneath muxpad's own origin so the link a person is
    // given is the tailnet one they can open on a phone. See BrowserProxy.ts —
    // the alternative is exposing another port, or a `tailscale serve` mapping
    // that would need the CLI inside the app bundle.
    app.route(
      '/browser',
      browserProxyRoutes({
        db: resolved.db,
        // Tapping a card is somebody asking to look. Start it for them.
        wake: async (profile) => {
          const chrome = findChrome();
          const registry = resolved.apps?.registry;
          if (!chrome || !registry) return false;
          const { awake } = await wakeBrowser({
            profile,
            deps: {
              db: resolved.db,
              dataDir: resolved.dataDir,
              chromePath: chrome.path,
              hostEntry: browserHostEntry(),
              registry,
              cwd: resolved.dataDir,
              ...(resolved.selfUrl ? { apiUrl: resolved.selfUrl } : {}),
            },
            probe: async (state) => {
              try {
                return (await fetch(`${state.viewerUrl}/healthz`)).ok;
              } catch {
                return false;
              }
            },
          });
          return awake;
        },
      }),
    );
  }
  // Artifact publishing (copies into <dataDir>/public, served by the separate
  // public-port app). Default funnel is exec-free — see AppDeps.publish.
  app.route(
    '/api/publish',
    publishRoutes({
      db: resolved.db,
      dataDir: resolved.dataDir,
      funnel:
        resolved.publish?.funnel ??
        localFunnel(resolved.publish?.publicPort ?? 7778, 'funnel not configured'),
      publicPort: resolved.publish?.publicPort ?? 7778,
      ...(resolved.publish?.publicBaseUrl ? { publicBaseUrl: resolved.publish.publicBaseUrl } : {}),
      ...(resolved.publish?.baseProbe ? { baseProbe: resolved.publish.baseProbe } : {}),
      ...(resolved.publish?.tailnetHostname
        ? { tailnetHostname: resolved.publish.tailnetHostname }
        : {}),
      ...(resolved.publish?.baseProbeTtlMs !== undefined
        ? { baseProbeTtlMs: resolved.publish.baseProbeTtlMs }
        : {}),
      ...(resolved.publish?.tunnel ? { tunnel: resolved.publish.tunnel } : {}),
    }),
  );
  if (resolved.push) app.route('/api/push', pushRoutes(resolved.push));
  if (resolved.archive) {
    const archiveDeps = { db: resolved.db, archive: resolved.archive };
    app.route(
      '/api/search',
      searchRoutes({
        ...archiveDeps,
        ...(resolved.searchHosts ? { searchHosts: resolved.searchHosts } : {}),
      }),
    );
    app.route('/api/archive', archiveRoutes(archiveDeps));
  }
  return app;
}
