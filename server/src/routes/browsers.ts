import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type Database from 'better-sqlite3';
import { type Context, Hono } from 'hono';
import { z } from 'zod';
import { type BrowserAppState, ensureBrowserApp, listBrowserApps } from '../browser/BrowserApps.js';
import { type BrowserEvent, BrowserEvents } from '../browser/BrowserEvents.js';
import { BrowserOwner } from '../browser/BrowserOwner.js';
import { browserAppSlug, browserJarPath, normalizeProfileName } from '../browser/BrowserProfile.js';
import { browserViewerLink, parseBrowserProxyPath } from '../browser/BrowserProxy.js';
import { browserShotPath, saveBrowserShot } from '../browser/BrowserShots.js';
import { tierOf, upgrade } from '../browser/BrowserTier.js';
import {
  BrowserAttention,
  BrowserWheel,
  type NeedsYou,
  type WheelLease,
} from '../browser/BrowserWheel.js';
import { type StorageState, mergeCookieChanges } from '../browser/CookieJar.js';
import { type RemoteBrowserConfig, readRemoteConfig } from '../browser/RemoteBrowser.js';
import {
  type HandbackOutcome,
  type HandbackPage,
  agentPaneForTab,
  handbackMessage,
  nudgeForHandback,
  outstandingSummons,
} from '../browser/ResumeAfterHandback.js';
import { findChrome } from '../browser/findChrome.js';
import { AppStore } from '../store/AppStore.js';
import { canActOnTab } from '../team/access.js';
import { browserAccess } from '../team/browser-access.js';
import { type Principal, isAdmin, principalOf, teamAuthConfig } from '../team/identity.js';
import { freshPrincipal, recheckLiveSockets } from '../team/live-access.js';

function canActOnTabIfTeam(db: Database.Database, p: Principal | null, tabId: string): boolean {
  if (teamAuthConfig().mode === 'off' || p?.kind === 'system' || isAdmin(p)) return true;
  return canActOnTab(db, p, tabId);
}

/**
 * REST for muxpad-owned browsers.
 *
 * Thin, like the apps routes: lifecycle lives in browser/BrowserApps.ts and the
 * mutual exclusion in browser/BrowserWheel.ts. What lives here is validation and
 * the one judgement a route is the right place for — WHO IS ASKING.
 *
 * THE ONE THING THIS FILE MUST NOT GET WRONG
 * ------------------------------------------
 * `holder` is not a free field. If a caller could put `holder: "human"` on a
 * request, every agent would simply say it was a person and the wheel would
 * mean nothing — the asymmetry that the whole feature rests on would be a
 * convention rather than a rule. So the routes are SPLIT by who may call them:
 *
 *   /wheel/take     always takes as a HUMAN. It is reached from the UI.
 *   /wheel/claim    always claims as an AGENT. It is reached from a tool.
 *
 * Neither accepts a holder. A tool calling the human route is a thing to fix in
 * the tool registration, not something to defend against with a flag the caller
 * supplies about itself.
 *
 * Routes:
 *   GET    /api/browsers                    → { browsers: BrowserView[] }
 *   POST   /api/browsers                    → BrowserView, 201   (ensure + start)
 *   GET    /api/browsers/:profile           → BrowserView
 *   POST   /api/browsers/:profile/wheel/take    → BrowserView  (human takes over)
 *   POST   /api/browsers/:profile/wheel/claim   → BrowserView | 409 (agent asks)
 *   POST   /api/browsers/:profile/wheel/renew   → BrowserView | 409
 *   DELETE /api/browsers/:profile/wheel         → BrowserView  (hand it back)
 *   POST   /api/browsers/:profile/needs-you     → BrowserView  (agent asks for a person)
 *   DELETE /api/browsers/:profile/needs-you     → BrowserView  (agent got past it)
 *   POST   /api/browsers/:profile/handback      → BrowserView  (person: "I'm done" / "Skip")
 */

export interface BrowserView extends BrowserAppState {
  /** The host's loopback origin. Used by the proxy, not by a person. */
  localUrl: string;
  /** The moments worth a card in a conversation, oldest first. */
  events: BrowserEvent[];
  /** Who is driving, or null. */
  wheel: WheelLease | null;
  /** Set when an agent has asked for a person, and why. */
  needsYou: NeedsYou | null;
}

/**
 * How long one capture serves everybody. A chat can hold a dozen cards about
 * the same browser, each on its own refresh timer; this makes the cost a
 * function of how many BROWSERS are being watched rather than how many cards
 * mention one. Short enough that "now" is still now.
 */
const SHOT_COALESCE_MS = 1_000;

/**
 * How long a browser stays "already announced" for.
 *
 * The dedupe in POST /:profile/opened exists for one measured case: a host that
 * restarts underneath a conversation and announces again, which produced a bare
 * "Browser opened" nine minutes after a summons had already said the same thing
 * more loudly. An hour swallows a crash-and-respawn cycle comfortably.
 *
 * It used to be UNBOUNDED — any prior announcement, at any point in the chat's
 * history, suppressed every launch after it. See the route for what that cost.
 */
export const OPENED_QUIET_MS = 60 * 60 * 1_000;

const TakeSchema = z.object({
  /** Pane or chat id — whatever identifies this specific claimant. */
  by: z.string().min(1).max(200),
  reason: z.string().max(400).optional(),
  ttlMs: z
    .number()
    .int()
    .positive()
    .max(60 * 60 * 1000)
    .optional(),
});

const EnsureSchema = z.object({
  profile: z.string().min(1).max(64),
  /** The chat this happened in, so its card lands in the right log. */
  tabId: z.string().min(1).max(64).optional(),
  /**
   * False registers the row and launches NOTHING.
   *
   * This is how an agent's session gets a browser without one existing: about
   * 200 MB of Chrome per session, for every session, most of which never browse.
   * The agent's wrapper registers and is handed a LAZY endpoint; the browser
   * starts the first time a tool actually reaches for it. See /:profile/cdp.
   */
  start: z.boolean().optional(),
});

/** What the agent is stuck on, in words a person can act on. */
const NeedsYouSchema = z.object({
  targetId: z.string().min(1).max(200).optional(),
  reason: z.string().min(1).max(400),
  tabId: z.string().min(1).max(64).optional(),
  /** What needs them, so the viewer can arrive pointing at it. */
  selector: z.string().min(1).max(200).optional(),
});

/** What the host said the page was — checked, because it came off a socket. */
function readPage(raw: unknown): HandbackPage | null {
  if (!raw || typeof raw !== 'object') return null;
  const p = raw as { url?: unknown; title?: unknown; outline?: unknown };
  if (typeof p.url !== 'string') return null;
  return {
    url: p.url,
    title: typeof p.title === 'string' ? p.title : '',
    outline: Array.isArray(p.outline)
      ? p.outline.filter((l): l is string => typeof l === 'string').slice(0, 40)
      : [],
  };
}

/**
 * A person answering a summons from its card or the viewer.
 *
 * HUMAN-ONLY, like /wheel/take: it is reached from the UI, and the only thing
 * it can do is give the browser BACK. There is no outcome in which it hands an
 * agent a wheel a person is holding against that person's will — pressing it
 * IS the person letting go.
 */
const HandbackSchema = z.object({
  by: z.string().min(1).max(200),
  outcome: z.enum(['done', 'skip']),
});

/**
 * Builds a TakeRequest without undefined-valued keys.
 *
 * `exactOptionalPropertyTypes` is on, so spreading a parsed body — where an
 * absent `reason` is present-as-undefined — is a type error rather than a
 * harmless no-op. Worth keeping: it is the same setting that stops an absent
 * field from silently overwriting a real one.
 */
function takeRequest(
  data: { by: string; reason?: string | undefined; ttlMs?: number | undefined },
  holder: 'human' | 'agent',
) {
  return {
    holder,
    by: data.by,
    ...(data.reason !== undefined ? { reason: data.reason } : {}),
    ...(data.ttlMs !== undefined ? { ttlMs: data.ttlMs } : {}),
  };
}

/**
 * Passes a viewer request through to the host on loopback.
 *
 * Streaming rather than buffering: a screencast frame is ~50 KB and the viewer
 * page itself is the only thing here small enough to buffer without thinking
 * about it. `duplex: 'half'` is required by undici for a request with a body.
 */
export function browserProxyRoutes(deps: {
  db: Database.Database;
  fetchImpl?: typeof fetch;
  /**
   * Starts the browser, because somebody asked to look at it.
   *
   * Browsers are lazy now, so "registered but not running" is the ordinary
   * state of one nobody has used for a while — and tapping its card used to
   * land on a bare "the browser is not running" 502, a dead end at the exact
   * moment somebody asked. Optional so the proxy still works standalone.
   */
  wake?: (profile: string) => Promise<boolean>;
}) {
  const app = new Hono();
  const doFetch = deps.fetchImpl ?? fetch;

  app.all('/*', async (c) => {
    const parsed = parseBrowserProxyPath(new URL(c.req.url).pathname);
    if (!parsed) return c.text('not found', 404);

    const state = listBrowserApps(deps.db).find((b) => b.profile === parsed.profile);
    if (!state) return c.text('no such browser', 404);
    // team-muxpad (review R1, V11): the viewer is the browser's owner's.
    const verdict = browserAccess(
      deps.db,
      principalOf(c),
      parsed.profile,
      !(c.req.method === 'GET' || c.req.method === 'HEAD'),
    );
    if (verdict === 'hidden') return c.text('no such browser', 404);
    if (verdict === 'forbidden') return c.text('read-only: this browser is not yours', 403);
    // The row's url IS the viewer's loopback origin. Nothing else is trusted
    // here — the profile came off a URL and is only ever used as a lookup key.
    const target = `${state.viewerUrl}${parsed.rest}${new URL(c.req.url).search}`;
    // team-muxpad (review R2): the host's INTERNAL endpoints (cookie export,
    // handback/handoff, quiesce, the agent's CDP) are server-to-host only —
    // never reachable through the person-facing proxy, by GET or otherwise.
    // And the only write a viewer page makes through here is an upload.
    //
    // Review R3 (F8): an EXACT allowlist, not a deny list. The host used to
    // dispatch on the last path segment, so `/x/storage-state` slipped past a
    // prefix deny. A person's viewer needs the page and its upload, nothing
    // else (WebSockets go through ws.ts).
    if (teamAuthConfig().mode !== 'off') {
      const hostPath = parsed.rest.split('?')[0] ?? '';
      const read = c.req.method === 'GET' || c.req.method === 'HEAD';
      const allowed =
        (read && (hostPath === '/' || hostPath === '/index.html')) ||
        (c.req.method === 'POST' && hostPath === '/upload');
      if (!allowed) return c.text('not found', 404);
    }

    const pass = async () =>
      doFetch(target, {
        method: c.req.method,
        headers: viewerRequestHeaders(c.req.raw.headers),
        // A redirect from the host is relayed as-is, never followed here.
        redirect: 'manual',
        ...(c.req.method === 'GET' || c.req.method === 'HEAD'
          ? {}
          : { body: c.req.raw.body, duplex: 'half' }),
      } as RequestInit);

    try {
      const upstream = await pass();
      return new Response(upstream.body, {
        status: upstream.status,
        headers: viewerResponseHeaders(upstream.headers),
      });
    } catch {
      // Not up. ASK FOR IT rather than reporting a dead end: wanting to look at
      // a browser is a perfectly good reason to start one, and since browsers
      // became lazy this is the ordinary state of any that has been idle.
      // Only for a request that can afford the wait — a GET of the page itself.
      if (deps.wake && (c.req.method === 'GET' || c.req.method === 'HEAD')) {
        try {
          if (await deps.wake(parsed.profile)) {
            // Review R3 (F9): a wake takes seconds; decide access again
            // with a fresh principal before anything comes back.
            if (
              browserAccess(
                deps.db,
                freshPrincipal(deps.db, principalOf(c)),
                parsed.profile,
                false,
              ) !== 'ok'
            )
              return c.text('no such browser', 404);
            const upstream = await pass();
            return new Response(upstream.body, {
              status: upstream.status,
              headers: viewerResponseHeaders(upstream.headers),
            });
          }
        } catch {
          // Fall through to the honest answer below.
        }
      }
      // An iframe showing a connection error reads as "muxpad is broken", so
      // say what is true instead.
      return c.text('the browser is not running', 502);
    }
  });

  return app;
}

/**
 * Asks a host to write the shared jar.
 *
 * Fire-and-forget on purpose: it runs on the path where a person hands the
 * browser back, and that response must not wait on — or fail because of — a
 * cookie export. A jar that is one login stale is a much smaller problem than a
 * handoff that appears to hang.
 */
async function harvestJar(localUrl: string, fetchImpl: typeof fetch = fetch): Promise<void> {
  await fetchImpl(`${localUrl}/storage-state`, { method: 'POST' }).catch(() => undefined);
}

export function browsersRoutes(deps: {
  db: Database.Database;
  dataDir: string;
  hostEntry: string;
  cwd: string;
  registry: { start(appId: string): Promise<unknown>; stop(appId: string): Promise<unknown> };
  chromePath?: () => { path: string; source: string } | null;
  /** This machine's tailnet host, so the link works from a phone. */
  tailnetHost?: () => string | null;
  /** This server's loopback address, so a host can announce its first page. */
  apiUrl?: string;
  /**
   * Wakes the conversation that asked for a person, when they hand the browser
   * back. Optional so the routes still stand up without a runner attached —
   * a missing relay means the handoff works exactly as it did before, which is
   * the right degradation for a convenience.
   */
  resumeAgent?: (paneId: string, text: string) => void;
  /**
   * Somebody was summoned, or stopped being. The server re-derives which chats
   * are waiting on a person (see AwaitingPerson.ts) and keeps the browser's
   * machine awake while one is. Optional for the same reason as resumeAgent.
   */
  onSummonsChange?: (profile: string, waiting: boolean) => void;
  /** The remote-browser opt-in. Defaults to reading it from the data dir. */
  remoteBrowser?: () => RemoteBrowserConfig | null;
  /**
   * How long discovery waits for BOTH listeners (Chrome, then the viewer)
   * before giving up with a 504. Injectable only so the test that pins the
   * never-ready case does not have to sit out the real one — a 30s test is a
   * 30s shard, and the server suite's budget is already the tightest thing in
   * CI.
   */
  cdpReadyTimeoutMs?: number;
}) {
  const app = new Hono();
  const wheel = new BrowserWheel(deps.db);
  const attention = new BrowserAttention(deps.db);
  const events = new BrowserEvents(deps.db);
  const owner = new BrowserOwner(deps.db);
  // WHICH BINARY THIS PROFILE GETS. Light until a site refuses it — see
  // BrowserTier.ts for why the heavy one cannot be the default and why the
  // upgrade is forgotten when the browser stops.
  const chromeFor = (profile?: string) => {
    if (deps.chromePath) return deps.chromePath();
    const prefer = profile && tierOf(deps.dataDir, profile) === 'real' ? 'real' : 'light';
    return findChrome({ prefer });
  };

  const view = (state: BrowserAppState): BrowserView => ({
    ...state,
    // What a PERSON is given: muxpad's own origin, tailnet when we know it, so
    // the link opens on a phone. The loopback url stays on `localUrl` because
    // the proxy still needs it — and because "which one do I dial" should not
    // be a judgement the client has to make.
    viewerUrl: browserViewerLink(state.profile, deps.tailnetHost?.() ?? null),
    localUrl: state.viewerUrl,
    wheel: wheel.holder(state.profile),
    needsYou: attention.get(state.profile),
    events: events.list(state.profile),
  });

  const find = (profile: string): BrowserAppState | null =>
    listBrowserApps(deps.db).find((b) => b.profile === profile) ?? null;

  /** Normalizes and 400s on a bad name rather than letting it reach the filesystem. */
  const profileParam = (raw: string): string | null => {
    try {
      return normalizeProfileName(raw);
    } catch {
      return null;
    }
  };

  /**
   * Photographs the page for a moment that is about to be recorded.
   *
   * Best-effort and BOUNDED: a browser that is slow, wedged or already gone must
   * not hold up the card that says so. Returns whether it landed, and the caller
   * records the moment either way.
   */
  const fetchShot = async (state: BrowserAppState): Promise<Uint8Array | null> => {
    try {
      // state.viewerUrl is the LOOPBACK host url here — view() renames it to
      // localUrl for the client, but this is the raw row.
      const res = await fetch(`${state.viewerUrl}/shot`, { signal: AbortSignal.timeout(4000) });
      if (!res.ok) return null;
      const bytes = new Uint8Array(await res.arrayBuffer());
      return bytes.length ? bytes : null;
    } catch {
      return null;
    }
  };

  /**
   * A capture no older than {@link SHOT_COALESCE_MS}, shared by everyone who
   * asks in that window.
   *
   * In flight is shared too, not just the result: ten cards expanding together
   * is one burst of ten simultaneous requests, and without this they would be
   * ten screenshots of the same page taken in the same instant.
   */
  const shotCache = new Map<string, { at: number; work: Promise<Uint8Array | null> }>();
  const freshShot = (profile: string, state: BrowserAppState): Promise<Uint8Array | null> => {
    const now = Date.now();
    const cached = shotCache.get(profile);
    if (cached && now - cached.at < SHOT_COALESCE_MS) return cached.work;
    const work = fetchShot(state);
    shotCache.set(profile, { at: now, work });
    // A failed capture must not be remembered for a second — a browser that is
    // mid-navigation would then look dead to everyone who asked next.
    void work.then((bytes) => {
      if (!bytes && shotCache.get(profile)?.work === work) shotCache.delete(profile);
    });
    return work;
  };

  /**
   * THE HANDBACK, in one place — the card's two buttons, the viewer's Done, and
   * closing a viewer you were summoned to all end here.
   *
   * Order matters. The summons is read BEFORE `resolved` closes it; the host is
   * asked to cut the agent's old sockets and read the page BEFORE the agent is
   * woken, so the first thing it sees is the page as it is now and the first
   * stale ref it tries is refused (see the host's /handback).
   */
  const handBack = async (
    profile: string,
    state: BrowserAppState,
    outcome: HandbackOutcome,
    waiting: { reason: string } | null,
  ): Promise<void> => {
    let page: HandbackPage | null = null;
    try {
      const res = await fetch(`${state.viewerUrl}/handback`, {
        method: 'POST',
        signal: AbortSignal.timeout(4000),
      });
      if (res.ok) {
        const body = (await res.json()) as { page?: HandbackPage | null };
        page = readPage(body.page);
      }
    } catch {
      // A browser that cannot answer still gets handed back — the message says
      // the page was not read rather than holding up the agent.
    }
    const bytes = await fetchShot(state);
    const moment = events.record(profile, {
      kind: 'resolved',
      outcome,
      ...(bytes ? { shot: true } : {}),
    });
    const shotPath =
      bytes && saveBrowserShot(deps.dataDir, profile, moment.at, bytes)
        ? browserShotPath(deps.dataDir, profile, moment.at)
        : null;
    attention.clear(profile);
    deps.onSummonsChange?.(profile, false);
    const tabId = owner.get(profile);
    const paneId = tabId ? agentPaneForTab(deps.db, tabId) : null;
    if (waiting && paneId)
      deps.resumeAgent?.(paneId, handbackMessage(waiting.reason, outcome, page, shotPath));
  };

  // team-muxpad (review R1, V11): a profile is governed by its owning chat
  // and app row. Every /:profile route passes through here first; the DevTools
  // proxy is control even when it is a GET.
  const gate = async (c: Context, next: () => Promise<void>): Promise<Response | undefined> => {
    const profile = profileParam(c.req.param('profile') ?? '');
    if (!profile) return next() as Promise<undefined>;
    const path = new URL(c.req.url).pathname;
    const write = !(c.req.method === 'GET' || c.req.method === 'HEAD') || path.includes('/cdp/');
    const verdict = browserAccess(deps.db, principalOf(c), profile, write);
    if (verdict === 'hidden') return c.json({ error: 'no such browser' }, 404);
    if (verdict === 'forbidden')
      return c.json({ error: 'only the owner (or an admin) can drive this browser' }, 403);
    await next();
    return undefined;
  };
  app.use('/:profile', gate);
  app.use('/:profile/*', gate);

  app.get('/', (c) => {
    const p = principalOf(c);
    return c.json({
      browsers: listBrowserApps(deps.db)
        .filter((b) => browserAccess(deps.db, p, b.profile, false) === 'ok')
        .map(view),
    });
  });

  app.post('/', async (c) => {
    const parsed = EnsureSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return c.json({ error: 'profile is required' }, 400);

    const profile = profileParam(parsed.data.profile);
    if (!profile) return c.json({ error: 'invalid profile name' }, 400);
    // Registering (or re-registering) a profile claims it for a chat: the
    // caller must be entitled to both the profile and that chat.
    const who = principalOf(c);
    if (
      browserAccess(deps.db, who, profile, true) !== 'ok' ||
      (parsed.data.tabId && !canActOnTabIfTeam(deps.db, who, parsed.data.tabId))
    )
      return c.json({ error: 'only the owner (or an admin) can claim this browser' }, 403);

    // No browser is a configuration fact, not a crash — and the message names
    // the fix, because "failed to start browser" sends somebody reading logs
    // for twenty minutes.
    //
    // The message names the two SAFE answers and nothing else. It deliberately
    // does not mention the user's real Chrome, even to rule it out: an error
    // body is read as a to-do list, and "point it at /Applications" is exactly
    // the habit that put a TCC dialog on somebody's screen. The reason lives in
    // findChrome.ts, where the next person to edit discovery will read it.
    const chrome = chromeFor(profile);
    if (!chrome) {
      return c.json(
        {
          error:
            'no browser muxpad can own — run `npx playwright install chromium`, or set MUXPAD_CHROME_BIN to a browser binary',
        },
        503,
      );
    }

    const state = await ensureBrowserApp(profile, {
      db: deps.db,
      dataDir: deps.dataDir,
      chromePath: chrome.path,
      hostEntry: deps.hostEntry,
      registry: deps.registry,
      cwd: deps.cwd,
      ...(deps.apiUrl ? { apiUrl: deps.apiUrl } : {}),
      ...(parsed.data.start === false ? { start: false } : {}),
    });
    // NOT the moment for a card. This runs when the agent's MCP server starts,
    // which is before the person has typed anything — so an "opened" recorded
    // here is stamped earlier than the prompt that caused it and sorts above it,
    // every time, in every new chat. The conversation gets its card when a page
    // is actually visited; see POST /:profile/opened, which the host calls.
    //
    // The tab is remembered here because this is the only place that knows it.
    if (parsed.data.tabId) {
      owner.set(profile, parsed.data.tabId);
      // Review R3 (F9): a rebinding can take the browser away from people
      // watching it (shared chat → private chat): re-decide open viewers now.
      recheckLiveSockets();
    }
    return c.json(view(state), 201);
  });

  /**
   * THE HOST SAYS A PAGE WAS ACTUALLY VISITED.
   *
   * This — not registration — is when a browser becomes a thing that happened
   * in a conversation. Called once per host process, on the first page that is
   * a page (a browser parked on its start screen has not been used), so a
   * session that never browses says nothing at all rather than announcing a
   * process nobody asked about.
   *
   * The tab comes from what registration remembered rather than from the
   * caller: the host has no idea which chat it belongs to, and a card scoped to
   * the wrong one is worse than no card.
   */
  app.post('/:profile/opened', async (c) => {
    const profile = profileParam(c.req.param('profile'));
    if (!profile) return c.json({ error: 'invalid profile name' }, 400);

    // ONCE PER CONVERSATION, and the rule is about the chat rather than the
    // process. The host announces on its first page, so a host that RESTARTS
    // announces again — and it restarts for reasons that are nothing to do with
    // the person: a crash, a reap, a change to its command line. Seen in a real
    // chat: a summons at 17:37 and a bare "Browser opened" at 17:46, arriving
    // after the agent had already explained itself and saying nothing the
    // conversation did not already know.
    //
    // A summons counts as having said it. It is a louder statement of the same
    // fact — there is a browser here, and here is the way into it — so a card
    // repeating it quietly afterwards is noise with a button on it.
    // …BUT THE RULE HAS TO BE BOUNDED, and it was not. It looked at the
    // profile's WHOLE history, so one `opened` suppressed every launch after it
    // for the life of the chat. Measured on this install: a chat that browses
    // most days had exactly one browser card, dated 30 September, describing a
    // Chrome that had died days before — while the live one, running and
    // photographable (GET /:profile/shot answered 200 with a 79 KB JPEG), had
    // nothing in the log to hang on. The peek control works and shipped weeks
    // ago; it had no card to be drawn on, which reads as "the feature is
    // broken".
    //
    // ONE HOUR, because that is the shape of the noise it exists to stop: the
    // real case was a summons at 17:37 and a bare "Browser opened" at 17:46,
    // nine minutes apart, from a host that had restarted underneath. A window
    // wide enough to swallow a crash-and-respawn cycle and narrow enough that
    // the next day's browsing gets a card where you are actually reading.
    //
    // NOT per-run state, which would be more precise and is the wrong trade: a
    // host that crashes and respawns IS a new run, so it would re-announce —
    // reintroducing exactly the noise the dedupe was written for.
    const announcedAt = events
      .list(profile)
      .filter((e) => e.kind === 'opened' || e.kind === 'needs-you')
      .reduce((latest, e) => Math.max(latest, e.at), 0);
    if (announcedAt > 0 && Date.now() - announcedAt < OPENED_QUIET_MS) {
      return c.json({ ok: true, events: events.list(profile) }, 200);
    }

    const tabId = owner.get(profile);
    // NO PICTURE HERE. A still taken now is the FIRST page the agent visited,
    // and the only card that would ever show it is the one for a browser that
    // has since closed — where the first page dressed as the last is a lie. The
    // browser photographs itself on the way out instead; see /:profile/closing.
    events.record(profile, {
      kind: 'opened',
      ...(tabId ? { tabId } : {}),
    });
    return c.json({ ok: true, events: events.list(profile) }, 201);
  });

  /**
   * THE LAZY CDP ENDPOINT — where a session browser actually starts.
   *
   * Every agent session used to launch a real Chrome, about 200 MB, when its
   * MCP server started: before the person had typed a word, and whether or not
   * that session would ever browse. Most never do. That is the memory complaint
   * this whole subsystem was built to answer, arriving from inside it.
   *
   * It works because playwright-mcp is lazy and we are not obliged to be eager.
   * Measured on the real thing: it advertises all 25 browser tools, answers
   * `initialize` and `tools/list`, and does not touch its `--cdp-endpoint`
   * until the first tool call — at which point it fetches `/json/version`. So
   * the wrapper registers the row without launching anything and hands
   * playwright THIS url. The first tool call lands here, the browser starts,
   * and the reply points at the host's lease-enforcing CDP bridge. Every agent
   * command continues through that bridge, including after human takeover.
   *
   * Only version discovery is exposed over HTTP. Mutating endpoints such as
   * /json/new and raw page socket discovery must not bypass the command gate.
   */
  /**
   * The still for one moment, by its timestamp.
   *
   * CACHE, not record: a missing file is a 404 and the card simply draws without
   * a picture, which is what it did before these existed. Immutable once
   * written — the moment is in the past — so it is worth caching hard.
   */
  /**
   * THE LAST THING IT WAS LOOKING AT. Posted by the host on its way out.
   *
   * A still captured when the browser OPENED shows the first page it visited,
   * and putting that on the card for a closed browser presents the beginning as
   * the end — confidently wrong, which is worse than no picture at all. So the
   * browser photographs itself as it shuts down and the newest moment adopts it.
   *
   * Best-effort by nature: a browser that is killed rather than asked to stop
   * never gets here, and its card simply has no picture.
   */
  app.post('/:profile/closing', async (c) => {
    const profile = profileParam(c.req.param('profile'));
    if (!profile) return c.json({ error: 'invalid profile name' }, 400);
    const moment = events.newestMoment(profile);
    if (!moment) return c.json({ ok: true, attached: false });
    const bytes = new Uint8Array(await c.req.arrayBuffer());
    if (!saveBrowserShot(deps.dataDir, profile, moment.at, bytes)) {
      return c.json({ ok: true, attached: false });
    }
    return c.json({ ok: true, attached: events.attachShot(profile, moment.at) });
  });

  /**
   * WHAT THAT BROWSER IS LOOKING AT, NOW.
   *
   * The sibling route below serves a SAVED still: the photograph attached to a
   * moment, immutable and cached forever, which is evidence of something that
   * already happened. This one is the opposite — a fresh capture, never cached
   * — and it exists so a card in the chat can be expanded into a picture that
   * keeps up without opening the viewer and taking the wheel.
   *
   * COALESCED, because the cost is a real screenshot of a real browser and the
   * callers are a chat full of cards. Several cards about the same profile — and
   * a long conversation can hold a dozen — would otherwise each poll it on their
   * own timer. One capture per profile per second serves all of them, which
   * makes the cost a function of how many BROWSERS are being watched rather
   * than of how many cards mention one.
   */
  app.get('/:profile/shot', async (c) => {
    const profile = profileParam(c.req.param('profile'));
    if (!profile) return c.json({ error: 'invalid profile name' }, 400);
    const state = find(profile);
    if (!state) return c.json({ error: 'no such browser' }, 404);
    const bytes = await freshShot(profile, state);
    if (!bytes) return c.json({ error: 'no picture' }, 503);
    return new Response(new Uint8Array(bytes), {
      status: 200,
      headers: {
        'content-type': 'image/jpeg',
        // NEVER cached: the whole point is that it is current. The coalescing
        // above is the only reuse, and it is measured in one second.
        'cache-control': 'no-store',
      },
    });
  });

  app.get('/:profile/shot/:at', async (c) => {
    const profile = profileParam(c.req.param('profile'));
    const at = Number(c.req.param('at'));
    if (!profile || !Number.isFinite(at)) return c.json({ error: 'no such still' }, 400);
    try {
      const bytes = await readFile(browserShotPath(deps.dataDir, profile, at));
      return new Response(new Uint8Array(bytes), {
        status: 200,
        headers: {
          'content-type': 'image/jpeg',
          'cache-control':
            teamAuthConfig().mode !== 'off'
              ? 'private, no-cache'
              : 'public, max-age=31536000, immutable',
        },
      });
    } catch {
      return c.json({ error: 'no such still' }, 404);
    }
  });

  /**
   * The host reporting that this page refused the browser it is driving.
   *
   * Upgrades the session to the full browser and restarts it, so the agent's
   * next navigation is made by something the site will talk to. Idempotent:
   * a page that says it three times upgrades once.
   *
   * Refusing past the cap is a 200, not an error — nothing went wrong, there
   * is simply no memory for a third heavy browser, and the caller's job is to
   * SAY so rather than retry.
   */
  app.post('/:profile/walled', async (c) => {
    const profile = profileParam(c.req.param('profile'));
    if (!profile) return c.json({ error: 'invalid profile name' }, 400);
    const body = (await c.req.json().catch(() => ({}))) as { why?: unknown; url?: unknown };
    const why =
      typeof body.why === 'string' && body.why.trim()
        ? body.why.trim().slice(0, 120)
        : 'the site refused this browser';
    const done = upgrade(deps.dataDir, profile, why);
    if (!done.ok) return c.json({ upgraded: false, reason: done.reason });
    if (done.already) return c.json({ upgraded: false, reason: 'already on the full browser' });
    console.log(`[browser] ${profile} upgraded to the full browser — ${why}`);
    // Restart so the new binary is the one running. The host's own command is
    // rebuilt from the tier on start, which is the hook this whole feature
    // hangs off. AppRegistry.stop expects the app ULID, not its slug.
    const appRow = new AppStore(deps.db).getBySlug(browserAppSlug(profile));
    if (appRow) await deps.registry.stop(appRow.id).catch(() => undefined);
    return c.json({ upgraded: true, why });
  });

  app.get('/:profile/cdp/*', async (c) => {
    const profile = profileParam(c.req.param('profile'));
    if (!profile) return c.json({ error: 'invalid profile name' }, 400);
    if (!wheel.canDrive(profile, 'agent'))
      return c.json({ error: 'a human has the wheel — wait, do not retry' }, 409);
    // chromeFor, not deps.chromePath: the dependency is optional and falls back
    // to discovery, which is how the POST route finds one. Reading the raw dep
    // here made this the only route that could not find a browser the rest of
    // the server was already using.
    const chrome = chromeFor(profile);
    if (!chrome) return c.json({ error: 'no browser muxpad can own' }, 503);

    const state = await ensureBrowserApp(profile, {
      db: deps.db,
      dataDir: deps.dataDir,
      chromePath: chrome.path,
      hostEntry: deps.hostEntry,
      registry: deps.registry,
      cwd: deps.cwd,
      ...(deps.apiUrl ? { apiUrl: deps.apiUrl } : {}),
    });

    // Chrome takes a couple of seconds from cold. The agent's first tool call
    // waits for it, which is the whole bargain: a small pause the first time
    // something browses, instead of a browser for every session that never does.
    // The path AFTER this route's own prefix. Splitting on '/cdp' looks
    // equivalent and is not: a profile named `cdp` makes the first match the
    // wrong one, and the request is proxied to the root of the browser instead
    // of to /json/version. Anchored on the actual prefix instead.
    const prefix = `/api/browsers/${c.req.param('profile')}/cdp`;
    const path = new URL(c.req.url).pathname.slice(prefix.length) || '/';
    if (path.replace(/\/$/, '') !== '/json/version')
      return c.json({ error: 'use the guarded CDP socket' }, 404);
    // OPTED IN TO A REMOTE BROWSER: ask the host, not Chrome's local port —
    // there is no local Chrome, and the host may also have fallen back to one,
    // so it is the only thing that knows. See RemoteBrowser.ts.
    const remote = (deps.remoteBrowser ?? (() => readRemoteConfig(deps.dataDir)))();
    const upstream = remote ? `${state.viewerUrl}/json/version` : `${state.cdpUrl}${path}`;
    const deadline = Date.now() + (deps.cdpReadyTimeoutMs ?? 30_000);
    /**
     * IS THE VIEWER LISTENING YET? Not "is Chrome", which is a different
     * process on a different port, and that distinction is the whole bug.
     *
     * This route polls CHROME's debugging port and then hands back the
     * VIEWER's `/agent-cdp` — the guarded socket (host/run.ts owns that
     * upgrade). Chrome comes up first. So the window where Chrome answers
     * `/json/version` and the viewer is still binding returns a perfectly
     * valid-looking 200 whose `webSocketDebuggerUrl` points at a port nothing
     * is accepting on, and the MCP client fails its very first call with
     *
     *   async initializeServer: WebSocket error:
     *   connect ECONNREFUSED 127.0.0.1:95xx
     *
     * Retrying by hand worked, which is exactly what a startup race looks
     * like. Any answer proves the listener is up — a 404 from the viewer's own
     * handler is as good as a 200 here, and better than guessing a path.
     */
    const viewerReady = async (): Promise<boolean> => {
      try {
        // HEAD, so there is no body to drain. The CDP probe below is a GET and
        // its body IS drained on the not-ready path — an undrained response per
        // 200ms tick is ~150 of them held open across a cold start.
        await fetch(state.viewerUrl, { method: 'HEAD' });
        return true;
      } catch {
        return false;
      }
    };
    // What the deadline actually ran out ON. A 504 that says only "did not
    // start" sent the reader to the ssh tunnel, the remote provider and the
    // credential — all healthy — while the real answer was that Chrome never
    // answered at all, because the row pointed at a port whose owner had been
    // dead for five days. Two states, and they have different cures: Chrome
    // silent means nothing launched; Chrome up and viewer silent means the
    // guarded socket lost its race.
    let sawChrome = false;
    for (;;) {
      try {
        const res = await fetch(upstream);
        if (res.ok) sawChrome = true;
        if (res.ok && !(await viewerReady())) {
          // Chrome is up, the viewer is not. Drain this body before looping:
          // the url it carries is useless until both are listening.
          await res.arrayBuffer().catch(() => undefined);
        } else if (res.ok) {
          // Never expose Chrome's unguarded socket to the MCP client.
          const payload = (await res.json()) as Record<string, unknown>;
          if (typeof payload.webSocketDebuggerUrl === 'string')
            payload.webSocketDebuggerUrl = `${state.viewerUrl.replace(/^http/, 'ws')}/agent-cdp`;
          return new Response(JSON.stringify(payload), {
            status: 200,
            headers: { 'content-type': res.headers.get('content-type') ?? 'application/json' },
          });
        }
      } catch {
        // Not listening yet.
      }
      if (Date.now() > deadline) {
        const why = sawChrome
          ? `chrome answered but the viewer never did (${state.viewerUrl})`
          : `nothing answered at ${upstream}`;
        console.log(`[browser] '${profile}' did not come up in time — ${why}`);
        return c.json({ error: `browser for '${profile}' did not start: ${why}` }, 504);
      }
      await new Promise((r) => setTimeout(r, 200));
    }
  });

  // ONE writer for the shared jar: browser hosts submit deltas here instead of
  // racing full snapshots on disk. No await between read and atomic rename, so
  // requests in this server cannot interleave their read/modify/write.
  app.post('/:profile/cookies', async (c) => {
    const profile = profileParam(c.req.param('profile'));
    if (!profile || !find(profile)) return c.json({ error: 'no such browser' }, 404);
    const cookie = z.object({
      name: z.string(),
      value: z.string(),
      domain: z.string(),
      path: z.string(),
      expires: z.number(),
      httpOnly: z.boolean(),
      secure: z.boolean(),
      sameSite: z.enum(['Strict', 'Lax', 'None']),
    });
    const state = z.object({ cookies: z.array(cookie), origins: z.array(z.unknown()) });
    const parsed = z
      .object({ seed: state, current: state })
      .safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'invalid cookie export' }, 400);
    const path = browserJarPath(deps.dataDir);
    let jar: StorageState = { cookies: [], origins: [] };
    try {
      jar = JSON.parse(readFileSync(path, 'utf8'));
    } catch (err) {
      // Do not overwrite a jar we could not read, except on the ordinary first run.
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    const merged = mergeCookieChanges(jar, parsed.data.seed, parsed.data.current);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(`${path}.tmp`, JSON.stringify(merged));
    renameSync(`${path}.tmp`, path);
    return c.json({ ok: true });
  });

  app.get('/:profile', (c) => {
    const profile = profileParam(c.req.param('profile'));
    if (!profile) return c.json({ error: 'invalid profile name' }, 400);
    const state = find(profile);
    return state ? c.json(view(state)) : c.json({ error: 'no such browser' }, 404);
  });

  /**
   * A PERSON takes precedence over any agent. Acknowledge readiness only
   * after the host drains commands forwarded before that precedence changed.
   */
  app.post('/:profile/wheel/take', async (c) => {
    const profile = profileParam(c.req.param('profile'));
    if (!profile) return c.json({ error: 'invalid profile name' }, 400);
    const state = find(profile);
    if (!state) return c.json({ error: 'no such browser' }, 404);

    const parsed = TakeSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return c.json({ error: 'by is required' }, 400);

    const leaseId = wheel.take(profile, takeRequest(parsed.data, 'human')).lease?.id;
    // Fence old permission checks and drain commands already forwarded before
    // telling a person they can type. A live 503 ("command still running")
    // leaves the protective lease held. A refused connection confirms there
    // was no listener to quiesce, so release only this attempt's lease and
    // allow CDP to relaunch. A timeout can still have work draining.
    try {
      const stopped = await fetch(`${state.viewerUrl}/agent-quiesce`, {
        method: 'POST',
        signal: AbortSignal.timeout(6000),
      });
      if (!stopped.ok)
        return c.json({ error: 'agent command still running; takeover not ready' }, 503);
    } catch (err) {
      const cause = err instanceof Error ? (err.cause as { code?: string } | undefined) : undefined;
      if (leaseId && cause?.code === 'ECONNREFUSED') {
        wheel.release(profile, parsed.data.by, leaseId);
      }
      return c.json({ error: 'browser unavailable; takeover not ready' }, 503);
    }
    if (wheel.holder(profile)?.id !== leaseId)
      return c.json({ error: 'takeover was superseded' }, 409);
    // Arriving IS the acknowledgement, so the card stops SHOUTING here — but it
    // does not disappear here. While you hold the wheel that card is your way
    // back to the browser: navigate away on a phone and, without it, there is
    // nothing in the conversation to tap. It is retired on release instead.
    attention.clear(profile);
    return c.json(view(state));
  });

  /**
   * RETIRED: links used to open in a streamed 'links' browser (#52). An
   * installed iOS PWA does not reload on a deploy, so a phone can still be
   * running that bundle — and it renders this route's `error` as TEXT. The
   * global 404's `error` is an object, which threw inside the render and took
   * the whole screen to the router's "Something went wrong". A string keeps an
   * old client on its own fallback: the message and an "open it in your
   * browser" link.
   */
  app.post('/:profile/open', (c) =>
    c.json({ error: 'muxpad was updated — reload it, or open the link in your browser' }, 410),
  );

  /** An AGENT asks. Refused with 409 while a person is driving. */
  app.post('/:profile/wheel/claim', async (c) => {
    const profile = profileParam(c.req.param('profile'));
    if (!profile) return c.json({ error: 'invalid profile name' }, 400);
    const state = find(profile);
    if (!state) return c.json({ error: 'no such browser' }, 404);

    const parsed = TakeSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return c.json({ error: 'by is required' }, 400);

    const result = wheel.take(profile, takeRequest(parsed.data, 'agent'));
    if (!result.granted) {
      // The reason is phrased for the agent to REPEAT rather than retry. 409 so
      // a client that only checks status still treats it as a refusal.
      return c.json({ ...view(state), error: result.reason }, 409);
    }
    return c.json(view(state));
  });

  /**
   * An agent asks for a person. It KEEPS the wheel — see BrowserAttention.
   */
  app.post('/:profile/needs-you', async (c) => {
    const profile = profileParam(c.req.param('profile'));
    if (!profile) return c.json({ error: 'invalid profile name' }, 400);
    const state = find(profile);
    if (!state) return c.json({ error: 'no such browser' }, 404);

    const parsed = NeedsYouSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return c.json({ error: 'reason is required' }, 400);

    if (!wheel.canDrive(profile, 'agent'))
      return c.json({ error: 'a human has the wheel — wait, do not retry' }, 409);

    // Bind BEFORE taking the screenshot or notifying the person. Ambiguous
    // multi-tab handoffs must name a target, never silently show another page.
    try {
      const bound = await fetch(`${state.viewerUrl}/handoff`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ targetId: parsed.data.targetId }),
        signal: AbortSignal.timeout(6000),
      });
      if (!bound.ok) return c.json({ error: 'could not bind handoff page; supply targetId' }, 409);
    } catch {
      return c.json({ error: 'browser unavailable for handoff' }, 503);
    }
    attention.raise(profile, parsed.data.reason, parsed.data.selector);
    // THE MOMENT MOST WORTH A PICTURE. "Amazon needs a login" is a claim you
    // have to take on trust and a tap to check; the same card showing the
    // sign-in page is the claim with its evidence attached.
    // TAKE THE PICTURE FIRST, NAME IT AFTERWARDS. `record` stamps its own `at`,
    // and the still is found by that number — so a timestamp taken out here is a
    // different one by however long the capture took (34ms, measured), and the
    // card points at a file that does not exist.
    const bytes = await fetchShot(state);
    const moment = events.record(profile, {
      kind: 'needs-you',
      reason: parsed.data.reason,
      ...(parsed.data.tabId ? { tabId: parsed.data.tabId } : {}),
      ...(bytes ? { shot: true } : {}),
    });
    if (bytes) saveBrowserShot(deps.dataDir, profile, moment.at, bytes);
    deps.onSummonsChange?.(profile, true);
    return c.json(view(state));
  });

  /**
   * The agent got past it on its own; put the hand down.
   *
   * AND CLOSE THE ERRAND. This used to lower the flag and leave the summons
   * open in the log, so the chat went on reading as waiting on a person — and
   * the next time anybody released the wheel, the agent was told a handoff it
   * had already abandoned was over.
   */
  app.delete('/:profile/needs-you', (c) => {
    const profile = profileParam(c.req.param('profile'));
    if (!profile) return c.json({ error: 'invalid profile name' }, 400);
    const state = find(profile);
    if (!state) return c.json({ error: 'no such browser' }, 404);
    attention.clear(profile);
    if (outstandingSummons(events.list(profile))) {
      events.record(profile, { kind: 'resolved' });
      deps.onSummonsChange?.(profile, false);
    }
    return c.json(view(state));
  });

  /**
   * "I'm done" or "Skip" — the person answering, explicitly.
   *
   * Closing a viewer used to be the only handback there was, and it is a
   * gesture people do not make on purpose: last night's owner finished on a
   * phone, never closed anything, and the agent sat with no idea. These are
   * two buttons that mean exactly one thing each, and they work whether or not
   * the person ever took the wheel — Skip from the card, without opening
   * anything, is the common case for "not now".
   *
   * Releases a HUMAN's lease, whoever's. There is one human here; refusing
   * their own Done because a different tab of theirs took the wheel is the
   * kind of correctness nobody wants.
   */
  app.post('/:profile/handback', async (c) => {
    const profile = profileParam(c.req.param('profile'));
    if (!profile) return c.json({ error: 'invalid profile name' }, 400);
    const state = find(profile);
    if (!state) return c.json({ error: 'no such browser' }, 404);

    const parsed = HandbackSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return c.json({ error: 'by and outcome (done|skip) are required' }, 400);

    const held = wheel.holder(profile);
    const waiting = outstandingSummons(events.list(profile));
    if (held?.holder === 'human') wheel.release(profile, held.by);
    if (!waiting) {
      // Nothing was asking. The release above is the whole of it.
      return c.json(view(state));
    }
    await handBack(profile, state, parsed.data.outcome, waiting);
    if (held?.holder === 'human' && parsed.data.outcome === 'done')
      void harvestJar(state.viewerUrl).catch(() => {});
    return c.json(view(state));
  });

  app.post('/:profile/wheel/renew', async (c) => {
    const profile = profileParam(c.req.param('profile'));
    if (!profile) return c.json({ error: 'invalid profile name' }, 400);
    const state = find(profile);
    if (!state) return c.json({ error: 'no such browser' }, 404);

    const parsed = TakeSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return c.json({ error: 'by is required' }, 400);

    const ok = parsed.data.ttlMs
      ? wheel.renew(profile, parsed.data.by, parsed.data.ttlMs)
      : wheel.renew(profile, parsed.data.by);
    return ok ? c.json(view(state)) : c.json({ ...view(state), error: 'not the holder' }, 409);
  });

  app.delete('/:profile/wheel', async (c) => {
    const profile = profileParam(c.req.param('profile'));
    if (!profile) return c.json({ error: 'invalid profile name' }, 400);
    const state = find(profile);
    if (!state) return c.json({ error: 'no such browser' }, 404);

    const parsed = TakeSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return c.json({ error: 'by is required' }, 400);

    const held = wheel.holder(profile);
    // BEFORE the handback below, which is the thing that closes it.
    const waiting = outstandingSummons(events.list(profile));
    const released = wheel.release(profile, parsed.data.by);
    // AND THE AGENT IS TOLD, because it is the only party that does not already
    // know. Pressing Done used to hand the browser back and leave the person to
    // go and say so in words — two taps and a sentence to deliver a fact muxpad
    // had the instant the wheel came back. See ResumeAfterHandback for every
    // case where this deliberately stays quiet; when it does speak, it goes
    // through the same handBack as the card's buttons.
    const tabId = owner.get(profile);
    const nudge = nudgeForHandback({
      held: held ? { holder: held.holder, by: held.by } : null,
      by: parsed.data.by,
      needsYou: waiting,
      paneId: tabId ? agentPaneForTab(deps.db, tabId) : null,
    });
    if (nudge) {
      await handBack(profile, state, 'done', waiting);
    } else if (held?.by === parsed.data.by && held.holder === 'human' && waiting) {
      // Handed back with nobody to tell (the chat has no pane left): the errand
      // is still over, so the card retires.
      events.record(profile, { kind: 'resolved' });
      deps.onSummonsChange?.(profile, false);
    }
    // A person has just finished with the browser, which is overwhelmingly when
    // a LOGIN has just happened. Harvest it into the shared jar now, so the next
    // session starts warm — otherwise the login only ever reaches whoever
    // happens to call /storage-state later, which is nobody.
    if (released && held?.holder === 'human') void harvestJar(state.viewerUrl).catch(() => {});
    return c.json(view(state));
  });

  return app;
}

/**
 * team-muxpad (review R2, critical): what crosses the viewer proxy. A signed-in
 * request carries the oauth2-proxy's proof, the session cookie and identity
 * headers; none of them is the browser host's business. Only content
 * negotiation, ranges/caching and the upload's own headers go upstream; only
 * the content's own headers come back (never a cookie).
 */
const VIEWER_REQUEST_HEADERS = [
  'accept',
  'accept-language',
  'content-type',
  'content-length',
  'range',
  'if-none-match',
  'if-modified-since',
  'x-filename',
  'user-agent',
];
const VIEWER_RESPONSE_HEADERS = [
  'content-type',
  'content-range',
  'accept-ranges',
  'cache-control',
  'etag',
  'last-modified',
  'location',
];
export function viewerRequestHeaders(h: Headers): Headers {
  const out = new Headers();
  for (const k of VIEWER_REQUEST_HEADERS) {
    const v = h.get(k);
    if (v !== null) out.set(k, v);
  }
  return out;
}
export function viewerResponseHeaders(h: Headers): Headers {
  const out = new Headers();
  for (const k of VIEWER_RESPONSE_HEADERS) {
    const v = h.get(k);
    if (v !== null) out.set(k, v);
  }
  // The host's pages run on the cockpit's origin: they may not script it.
  out.set('x-content-type-options', 'nosniff');
  return out;
}
