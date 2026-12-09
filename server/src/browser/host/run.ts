import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { type IncomingMessage, type ServerResponse, createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocketServer, type WebSocket as WsSocket } from 'ws';
import { AgentCdpGate, bridgeAgentCdp } from '../AgentCdp.js';
import {
  type PageEvidence,
  WALL_CHECK_DELAY_MS,
  botWallVerdict,
  pageEvidenceExpression,
} from '../BotWall.js';
import {
  type KeyInput,
  type MouseInput,
  type TouchInput,
  keyEvents,
  mouseEvent,
  probeEditable,
  touchEvent,
} from '../BrowserInput.js';
import { browserLaunchSpec } from '../BrowserLaunch.js';
import { browserViewerPort } from '../BrowserProfile.js';
import { CdpConnection } from '../CdpConnection.js';
import {
  type CdpCookie,
  type StorageState,
  cdpCookiesToStorageState,
  storageStateToCdpCookies,
} from '../CookieJar.js';
import {
  fieldBoxesExpression,
  fillLoginExpression,
  focusProbeExpression,
  loginFormExpression,
} from '../FocusProbe.js';
import { pageOutlineExpression } from '../HandbackPage.js';
import { appendKeyboardLog } from '../KeyboardLog.js';
import {
  emulationParams,
  shouldReloadForSignals,
  typedInputExpression,
} from '../MobileEmulation.js';
import { isBrowsingUrl } from '../PageAttachment.js';
import { clearStaleProfileLock } from '../ProfileLock.js';
import {
  type RemoteBrowserConfig,
  chooseBrowserEndpoint,
  releaseRemoteBrowser,
} from '../RemoteBrowser.js';
import { ScreencastSession } from '../ScreencastSession.js';
import {
  clearSelectMarkExpression,
  selectAtExpression,
  selectChoiceExpression,
} from '../SelectProbe.js';
import { type HeartbeatSocket, heartbeatRound } from '../SocketHeartbeat.js';
import { stampViewer } from '../ViewerBuild.js';
import { hostRoute } from './route.js';
import { VIEWER_HTML } from './viewer.js';

/**
 * The owner process for one browser profile.
 *
 * This is what an app row runs. It owns exactly three things and nothing else:
 *
 *   1. a headless Chrome, launched against ONE named profile directory — which
 *      is the whole point, because one owner per profile is what makes cookies
 *      survivable (see BrowserProfile.ts);
 *   2. a CDP connection to it, attached at the BROWSER endpoint so the agent's
 *      Playwright MCP can attach to the same browser at the same time;
 *   3. a loopback HTTP server: the viewer page, the frame stream, and the input
 *      channel back.
 *
 * WHY IT LAUNCHES CHROME ITSELF INSTEAD OF LETTING THE MCP DO IT
 * -------------------------------------------------------------
 * Because whoever launches it owns its lifetime. Today the MCP launches one per
 * agent session, which is why there are ninety of them and why none of them
 * share a cookie. Putting the launch here makes the browser a supervised thing
 * with a start, a stop and logs, and leaves the MCP as one more client dialling
 * in over `--cdp-endpoint`.
 *
 * EVERYTHING BINDS LOOPBACK. This machine is on a tailnet and this process is a
 * driveable browser holding every cookie the user has; bound wide it would be
 * offered to every device on the network. Reaching it from a phone is muxpad's
 * job, through muxpad's own auth — not this server's.
 */

export interface BrowserHostOptions {
  profile: string;
  /** CDP port. The viewer is derived from it — see browserViewerPort. */
  port: number;
  dataDir: string;
  chromePath: string;
  /** Overrides the derived viewer port. Tests only; production wants it stable. */
  viewerPort?: number;
  /** Shared seed jar to read. Exports are merged by the muxpad API writer. */
  jarPath?: string;
  /**
   * Where to announce the first page actually visited, so the conversation gets
   * its card at the right moment, and submit cookie changes to the sole jar
   * writer. Optional: without it browsing works, but announcements and cookie
   * exports are unavailable.
   */
  apiUrl?: string;
  /** Called when Chrome exits on its own. Defaults to taking this process with it. */
  onChromeExit?: () => void;
  /**
   * Drive a browser somewhere else instead of spawning one — see
   * RemoteBrowser.ts. Null or absent is today's path exactly; a provider that
   * fails falls back to it.
   */
  remote?: RemoteBrowserConfig | null;
  /** Overrides CDP readiness timeout. Tests only; production uses 20_000ms. */
  cdpReadyTimeoutMs?: number;
  log?: (line: string) => void;
}

/** A running owner. */
export interface BrowserHost {
  /** Where a person goes to watch and drive. */
  url: string;
  /** Where the agent's Playwright MCP dials in with --cdp-endpoint. */
  cdpUrl: string;
  close(): Promise<void>;
}

const CDP_READY_TIMEOUT_MS = 20_000;

/** How long to wait when asking whether somebody already owns our port. */
const PORT_PROBE_MS = 1_500;

/**
 * How long a tidy shutdown gets before the browser is killed anyway. Short on
 * purpose: everything inside it is a courtesy, and a host that cannot finish is
 * exactly the host whose Chrome must not be left running.
 */
const SHUTDOWN_BUDGET_MS = 5_000;

/**
 * The page, stamped with its own build, once.
 *
 * Module scope because it cannot change while this process lives — and that is
 * the whole point: a page carrying a DIFFERENT stamp was served by a different
 * process, which is exactly what a viewer needs to be told.
 */
const VIEWER_PAGE = stampViewer(VIEWER_HTML);

export async function startBrowserHost(opts: BrowserHostOptions): Promise<BrowserHost> {
  const log = opts.log ?? ((line: string) => console.log(line));
  const jarPath = opts.jarPath ?? null;
  const onChromeExit = opts.onChromeExit ?? (() => process.exit(1));
  let closing = false;
  const spec = browserLaunchSpec(opts);

  /**
   * ── IS SOMETHING ALREADY ON OUR PORT? THEN DO NOT SPAWN ────────────────
   *
   * Every instance of a profile asks for the same debugging port. If one is
   * already answering there, a second Chrome cannot have it — it will start,
   * fail to bind, never answer CDP, and be left behind when this host gives
   * up. That is precisely how one leak became 452 on this machine: the first
   * orphan held 9495 forever, and every restart donated another.
   *
   * Checked BEFORE the spawn, so the failure costs nothing. The supervisor
   * restarts us either way; the difference is whether each attempt leaves a
   * process behind.
   */
  // ── WHICH BROWSER ─────────────────────────────────────────────────────
  // A remote one only if somebody opted in AND it answered; everything else is
  // the local headless shell, started exactly as it always was.
  const choice = await chooseBrowserEndpoint({
    config: opts.remote ?? null,
    profile: opts.profile,
  });
  if (choice.kind === 'local' && choice.reason)
    log(`[remote] using the local browser instead: ${choice.reason}`);
  const remoteEndpoint = choice.kind === 'remote' ? choice.endpoint : null;
  if (remoteEndpoint) log(`[remote] driving ${remoteEndpoint}`);
  const endpoint = remoteEndpoint ?? spec.url;
  let localChrome: ChildProcess | null = null;
  let killLocalChrome = () => {};

  if (!remoteEndpoint) {
    if (await portIsLive(spec.url)) {
      throw new Error(
        `a browser is already answering on ${spec.url} for profile ${opts.profile} — not starting a second one (stop the owner first)`,
      );
    }

    mkdirSync(spec.profileDir, { recursive: true });
    // A lock left by an unclean exit makes every subsequent launch die on
    // startup, which `muxpad serve` then retries forever. One profile has one
    // owner, so a lock present as WE start is by definition stale.
    clearStaleProfileLock(spec.profileDir);
    const chrome = spawn(spec.command, spec.args, { stdio: ['ignore', 'pipe', 'pipe'] });
    chrome.stderr?.on('data', (b) => log(`[chrome] ${String(b).trimEnd()}`));
    /**
     * CHROME DOES NOT OUTLIVE THIS PROCESS. EVER.
     *
     * The tidy paths were all covered — `close()` kills it, and the signal
     * handlers in cli.ts call `close()`. What was not covered is the untidy
     * one, and it is the one that happened: a throw anywhere in the ~200 lines
     * of startup below took the process down with Chrome already running, and
     * nothing killed it. The supervisor restarted the host, which leaked
     * another, for ten hours.
     *
     * `exit` fires for a normal return, an uncaught exception and an unhandled
     * rejection alike, and `kill` is a synchronous syscall, so it is safe in
     * that handler. It cannot help if the host is SIGKILLed — nothing can —
     * but that is now the only way to orphan a browser.
     */
    const killChrome = () => {
      try {
        chrome.kill('SIGKILL');
      } catch {
        // already gone, which is the outcome this wanted
      }
    };
    process.once('exit', killChrome);
    // WHEN CHROME DIES, THIS PROCESS DIES. It used to just log, and the result was
    // a host serving a viewer against a dead browser: the socket opened, no frames
    // ever came, and /healthz cheerfully said ok. `muxpad serve` already supplies
    // crash-loop backoff, so exiting is how a restart happens — a second opinion
    // about recovery, inside a process whose CDP connection is already gone, is
    // how you get a thing that looks alive and does nothing.
    chrome.on('exit', (code) => {
      log(`[chrome] exited ${code}`);
      if (!closing) onChromeExit();
    });

    // findChrome deliberately does NOT verify a path inside an app bundle —
    // stat-ing there is what raises a macOS permission dialog on the real screen.
    // So a wrong path arrives HERE instead, and this is where it has to become a
    // sentence rather than an unhandled 'error' event that takes the process down
    // with a stack trace nobody can act on.
    let spawnFailure: Error | null = null;
    chrome.on('error', (err) => {
      spawnFailure = new Error(`cannot launch ${spec.command}: ${err.message}`);
      log(`[chrome] ${spawnFailure.message}`);
    });

    /**
     * ── EVERY FAILURE FROM HERE ON KILLS THE BROWSER IT STARTED ────────────
     *
     * Chrome is already running by this line. Nothing below used to be guarded,
     * so any failure — a CDP port that never answered, a refused websocket, a
     * bad page — propagated out of this function, took the process down, and
     * LEFT CHROME RUNNING. `muxpad serve` then restarted the host, which
     * spawned another, which leaked too.
     *
     * It is not a slow leak. Measured on this machine: 1,001 orphaned
     * `chrome-headless-shell` processes, 3,014 processes with their gpu and
     * utility helpers, against 4,040 on the box — one profile had 452 of them.
     * The machine was unusable.
     *
     * And it could not recover on its own, because every instance of a profile
     * asks for the SAME debugging port. The first orphan holds it forever, so
     * each restart times out waiting for a port it can never have, and leaks
     * one more. The loop is self-feeding: one leak is permanent failure.
     *
     * So: one try, one kill, and the error still propagates — a host that
     * cannot start must still exit, because the supervisor's restart is the
     * recovery. What changes is that it no longer leaves a process behind to
     * guarantee the restart fails too.
     */
    try {
      await waitForCdp(spec.url, chrome, () => spawnFailure, opts.cdpReadyTimeoutMs);
    } catch (err) {
      closing = true; // the exit handler above must not call onChromeExit now
      chrome.kill('SIGKILL');
      throw err;
    }

    localChrome = chrome;
    killLocalChrome = killChrome;
  }

  const cdp = new CdpConnection({
    endpoint,
    onError: (where, err) => {
      log(`[cdp] ${where}: ${err.message}`);
      // A REMOTE browser has no process here to watch exit, so its connection
      // closing is the same news: go down, and let the supervisor's restart
      // ask the provider again — or fall back to the local browser.
      if (remoteEndpoint && where === 'closed' && !closing) onChromeExit();
    },
  });
  await cdp.connect();
  const target = await cdp.attachToPage();
  log(`[host] attached to ${target.url}`);

  // The page the browser is ON, kept current. Captured once at attach it goes
  // stale the first time anything navigates — and this value is what a card in
  // a chat says the browser is looking at, so a stale one is a card that lies.
  let currentUrl = target.url;
  const announceUrl = () => {
    const msg = JSON.stringify({ t: 'url', url: currentUrl });
    for (const viewer of viewers) if (viewer.readyState === 1) viewer.send(msg);
  };
  /**
   * "Browser opened", once, when a page is actually visited.
   *
   * NOT when the browser was provisioned. That happens as the agent's MCP
   * server starts — before the person has typed anything — so a card stamped
   * there sorted above the very prompt that caused it, in every new chat. And
   * it announced a process rather than an event: a session that never browses
   * got a card about a browser nobody used.
   *
   * Once per host process. A browser that navigates forty times has opened
   * once, and the conversation is not a log of its address bar.
   */
  let announcedFirstPage = false;
  const announceFirstPage = () => {
    if (announcedFirstPage || !opts.apiUrl || !isBrowsingUrl(currentUrl)) return;
    announcedFirstPage = true;
    void fetch(`${opts.apiUrl}/api/browsers/${encodeURIComponent(opts.profile)}/opened`, {
      method: 'POST',
      headers: apiHeaders({ 'content-type': 'application/json' }),
      body: '{}',
      // A card is decoration on a conversation. It must never be able to take
      // the browser down with it, so a failure here is silence and nothing else.
    }).catch(() => undefined);
  };

  /**
   * A SITE THAT TURNS THIS BROWSER AWAY GETS A BETTER ONE.
   *
   * muxpad drives the headless shell because it has no app surface to raise a
   * macOS prompt about; the cost is that it announces itself as automated and
   * some sites refuse it. Rather than making that somebody's setting, the
   * refusal is NOTICED and this session is upgraded to the full browser —
   * which is 1.3 GB, which is why it happens per session and only on evidence.
   *
   * Read AFTER a beat, because the text of a challenge page arrives a moment
   * after the navigation does, and once per page: a wall that is still a wall
   * on reload is the same wall.
   */
  let wallReported: string | null = null;
  const checkForWall = (): void => {
    if (!opts.apiUrl || !isBrowsingUrl(currentUrl) || wallReported === currentUrl) return;
    const url = currentUrl;
    setTimeout(() => {
      if (currentUrl !== url) return; // moved on; whatever it was is gone
      void (async () => {
        try {
          const seen = await cdp.send('Runtime.evaluate', {
            expression: pageEvidenceExpression(),
            returnByValue: true,
          });
          const evidence = (seen as { result?: { value?: unknown } })?.result?.value;
          const verdict = botWallVerdict((evidence ?? {}) as PageEvidence);
          if (!verdict.walled) return;
          wallReported = url;
          log(`[browser] ${url} refused this browser — ${verdict.why}`);
          await fetch(`${opts.apiUrl}/api/browsers/${encodeURIComponent(opts.profile)}/walled`, {
            method: 'POST',
            headers: apiHeaders({ 'content-type': 'application/json' }),
            body: JSON.stringify({ why: verdict.why, url }),
          });
        } catch {
          // Noticing a wall is a courtesy. It must never be able to take the
          // browser down with it.
        }
      })();
    }, WALL_CHECK_DELAY_MS).unref?.();
  };

  cdp.on('Page.frameNavigated', ((p: { frame: { parentId?: string; url: string } }) => {
    if (p.frame.parentId) return;
    currentUrl = p.frame.url;
    // The viewer shows the address, so it has to hear about every navigation —
    // including ones the AGENT made, which is most of them.
    announceUrl();
    announceFirstPage();
    checkForWall();
  }) as never);

  const viewers = new Set<WsSocket>();
  let pendingFileChooser: { backendNodeId: number } | null = null;

  // The host owns emulation, so it owns the repaint kick too — the default one
  // clears device metrics and would wipe the mobile layout on every re-arm.
  let emulation = emulationParams(false);
  const applyEmulation = async () => {
    if (emulation.metrics) await cdp.send('Emulation.setDeviceMetricsOverride', emulation.metrics);
    else await cdp.send('Emulation.clearDeviceMetricsOverride');
  };
  /**
   * Everything a CDP session has to be told, in one place.
   *
   * All of it is per-SESSION, and the session is replaced whenever the page
   * target is swapped — which happens on its own, for reasons nothing to do with
   * the person. Applied once at startup, each of these silently stopped being
   * true the first time that happened:
   *
   *   · file-chooser interception — uploads then do nothing at all, because the
   *     chooser is never intercepted and the viewer is never told to offer one.
   *     Measured: broken on a re-attached host, perfect on a freshly started one.
   *   · the phone layout — the page quietly reverts to 1280px mid-handoff.
   *
   * Called after every attach, so "what a session needs" is a list rather than a
   * thing you remember.
   */
  const applySessionState = async () => {
    await cdp.send('Page.setInterceptFileChooserDialog', { enabled: true });
    await applyEmulation();
    await cdp.send('Emulation.setTouchEmulationEnabled', emulation.touch);
    await cdp.send('Emulation.setUserAgentOverride', emulation.userAgent ?? { userAgent: '' });
  };

  const screencast = new ScreencastSession(cdp, {
    kick: async () => {
      // One pixel taller than whatever is currently in force, then back — a
      // commit without losing the override.
      const base = emulation.metrics ?? {
        width: 1280,
        height: 900,
        deviceScaleFactor: 0,
        mobile: false,
      };
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        ...base,
        height: (base.height as number) + 1,
      });
      await applyEmulation();
    },
    onError: (where, err) => log(`[screencast] ${where}: ${err.message}`),
    onFrame: ({ bytes, metadata }) => {
      const header = JSON.stringify({ t: 'frame', meta: metadata, bytes: bytes.length });
      for (const viewer of viewers) {
        if (viewer.readyState !== 1) continue;
        viewer.send(header);
        viewer.send(bytes, { binary: true });
      }
    },
  });

  // The file chooser is INTERCEPTED, never shown. A native file dialog is a
  // window on the user's screen, which is the thing this whole design forbids —
  // and intercepting it is also what lets somebody upload from their phone.
  cdp.on('Page.fileChooserOpened', ((p: { backendNodeId: number }) => {
    pendingFileChooser = p;
    for (const viewer of viewers) {
      if (viewer.readyState === 1) viewer.send(JSON.stringify({ t: 'fileChooser' }));
    }
  }) as never);
  // SEED FROM THE SHARED JAR. A browser muxpad launches for an agent starts
  // with the logins a PERSON has already performed — that is the whole point of
  // the jar, and without it a per-session browser is just a cold one with extra
  // steps. Best-effort: a missing or unreadable jar is the ordinary first-run
  // case, not a reason to refuse to start.
  let cookieSeed: StorageState = { cookies: [], origins: [] };
  if (jarPath && existsSync(jarPath)) {
    try {
      const cookies = storageStateToCdpCookies(JSON.parse(readFileSync(jarPath, 'utf8')));
      if (cookies.length) await cdp.send('Storage.setCookies', { cookies });
      cookieSeed = cdpCookiesToStorageState(cookies);
      log(`[host] seeded ${cookies.length} cookies from the shared jar`);
    } catch (err) {
      log(`[host] could not seed cookies: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // Exports describe changes from the cookies this browser was seeded with,
  // not ownership of the entire shared jar. Existing profile-only logins count
  // as additions, so a human can still save those on handback.
  let cookieExport: Promise<void> = Promise.resolve();
  const exportCookies = async (): Promise<StorageState> => {
    if (!opts.apiUrl) throw new Error('cookie export requires the muxpad API writer');
    const { cookies } = (await cdp.send('Storage.getCookies')) as unknown as {
      cookies: CdpCookie[];
    };
    const current = cdpCookiesToStorageState(cookies);
    const response = await fetch(
      `${opts.apiUrl}/api/browsers/${encodeURIComponent(opts.profile)}/cookies`,
      {
        method: 'POST',
        headers: apiHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({ seed: cookieSeed, current }),
      },
    );
    if (!response.ok) throw new Error('shared cookie export failed');
    cookieSeed = current;
    return current;
  };

  await applySessionState();
  await screencast.start();

  let selectedAgentTarget: string | undefined;
  const agentGate = new AgentCdpGate(async () => {
    if (!opts.apiUrl) return false;
    const response = await fetch(
      `${opts.apiUrl}/api/browsers/${encodeURIComponent(opts.profile)}`,
      {
        headers: apiHeaders(),
        signal: AbortSignal.timeout(2500),
      },
    );
    if (!response.ok) return false;
    const state = (await response.json()) as { wheel?: { holder: string } };
    return state.wheel?.holder !== 'human';
  });
  const agentVersion = (await (await fetch(`${endpoint}/json/version`)).json()) as {
    webSocketDebuggerUrl: string;
  };
  const agentWss = new WebSocketServer({ noServer: true });
  // WHO IS ACTUALLY HOLDING THIS BROWSER. Counted here rather than inferred
  // anywhere else, because this process is the only one that knows: agent
  // traffic rides a single CDP socket, so the HTTP route that opened it sees one
  // request and nothing after. A reaper reading the route's timestamp would call
  // a browser that is being driven hard "idle".
  const agentSockets = new Set<WsSocket>();
  // When the last client let go. Starts now, so a browser nobody ever attaches
  // to still ages out from birth.
  let lastEmptyAt = Date.now();
  const noteClients = () => {
    if (agentSockets.size === 0 && viewers.size === 0) lastEmptyAt = Date.now();
  };
  agentWss.on('connection', (socket) => {
    agentSockets.add(socket as unknown as WsSocket);
    socket.on('close', () => {
      agentSockets.delete(socket as unknown as WsSocket);
      noteClients();
    });
    bridgeAgentCdp(socket, agentVersion.webSocketDebuggerUrl, agentGate, (target) => {
      selectedAgentTarget = target;
    });
  });

  const http = createServer((req, res) => void handleHttp(req, res));
  // The path is NOT pinned to '/ws': muxpad proxies this viewer under
  // /browser/<profile>/, and the upgrade arrives with that prefix intact.
  // Anything ending in /ws is us — nothing else is listening on this port.
  const wss = new WebSocketServer({ noServer: true });
  http.on('upgrade', (req, socket, head) => {
    if (new URL(req.url ?? '/', 'http://127.0.0.1').pathname === '/agent-cdp') {
      agentWss.handleUpgrade(req, socket, head, (ws) => agentWss.emit('connection', ws, req));
      return;
    }
    if (!new URL(req.url ?? '/', 'http://127.0.0.1').pathname.endsWith('/ws')) {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });

  /**
   * The repair loop, and there is exactly ONE of it.
   *
   * It first lived on each socket's own timer, which is wrong in a way that only
   * shows with two viewers open: both notice the same broken attachment in the
   * same tick, both re-attach, and both call `screencast.start()` on a session
   * the other has just replaced. Whose browser it is does not depend on how many
   * people are looking at it.
   *
   * Only while somebody IS looking, though — a black viewer nobody has open is
   * not worth waking Chrome for.
   */
  let repairTimer: ReturnType<typeof setInterval> | null = null;
  const repairOnce = async () => {
    try {
      // A page target can be swapped out from under us — navigating away from
      // the new-tab page does it — leaving the session attached to something
      // that no longer exists.
      const moved = await cdp.reattachIfLost();
      if (moved) {
        log(`[host] re-attached to ${moved.url}`);
        currentUrl = moved.url;
        // The new session knows none of what the old one was told.
        await applySessionState();
        await screencast.start();
        // Everyone watching is looking at an address that is no longer the one
        // on screen.
        announceUrl();
      }
      // AND CHECK THE PICTURE IS REAL. Chrome refuses startScreencast on a WebUI
      // page, `chrome://newtab` included — which is where every browser begins,
      // so the first start of every session can fail. That failure is silent:
      // the error is handled, the session goes on saying it is running, and the
      // viewer is black from boot with every layer reporting health.
      await screencast.ensureStreaming(Date.now());
    } catch {
      // Next tick tries again; this is the repair path, not the happy one.
    }
  };
  const startWatching = () => {
    if (repairTimer) return;
    repairTimer = setInterval(() => {
      void repairOnce();
      for (const viewer of viewers) {
        if (viewer.readyState !== 1) continue;
        void sendFieldBoxes(viewer);
        void sendLoginState(viewer);
      }
    }, 2000);
  };
  const stopWatching = () => {
    if (!repairTimer) return;
    clearInterval(repairTimer);
    repairTimer = null;
  };

  wss.on('connection', (socket) => {
    viewers.add(socket);
    // Tell a new viewer where the browser IS, before any frame arrives.
    if (socket.readyState === 1) socket.send(JSON.stringify({ t: 'url', url: currentUrl }));
    // A viewer that arrives after the page settled would otherwise see black
    // forever: the compositor only commits on change, and a finished page never
    // changes again. Cost is one frame.
    void screencast.repaint();
    socket.on('close', () => {
      viewers.delete(socket);
      noteClients();
    });
    socket.on('message', (raw) => void handleInput(socket, raw.toString()));
    // A viewer that has just connected knows nothing about the page, so its
    // first tap would be a guess. Measure now, and keep measuring while it is
    // attached: pages grow forms, collapse them and scroll themselves without
    // anybody touching the mouse, and a stale box is a keyboard in the wrong
    // place — or, worse, none where there should be one.
    // FIRST, before anything else it might act on: a page running yesterday's
    // script should find out before it starts reporting bugs in it.
    socket.send(JSON.stringify({ t: 'build', id: VIEWER_PAGE.build }));
    void sendFieldBoxes(socket);
    void sendLoginState(socket);
    startWatching();
    socket.on('close', () => {
      if (viewers.size === 0) stopWatching();
    });
  });

  // ─── THE HEARTBEAT, AND THE 64 GB IT EXISTS FOR ─────────────────────────────
  // Both sets above shrink on ONE event: the socket's 'close'. A WebSocket
  // severed abruptly — the agent's runner killed, a pane respawned, a viewer
  // tab crashed, a tailnet blip — does not fire 'close' until the OS gives up
  // on the connection, which can be hours and in practice was never.
  //
  // That is not merely untidy here, because `agentSockets.size` is what `/idle`
  // reports and the server's idle-stop refuses to stop any browser with a
  // client attached. One ghost socket therefore pins a Chrome FOREVER: it reads
  // as "in use" at every sweep, is never stopped, and so never restarts. Found
  // on this install as 84 processes across 6 profiles, the oldest running four
  // days, with macOS putting up "your system has run out of application
  // memory" — while the server's own log showed the idle sweep working
  // perfectly on the sessions whose sockets had closed cleanly.
  //
  // The fix is the one ws.ts already uses for the same reason (see its
  // HEARTBEAT_MS note): ping everyone on an interval, and terminate anyone who
  // did not answer the previous round. `terminate()` fires 'close', so the
  // existing handlers do the bookkeeping — this adds no second source of truth
  // about who is attached.
  //
  // 30s, not ws.ts's 15s: detection inside ~60s is far tighter than the 20
  // minute idle threshold it feeds, and the extra slack makes a false positive
  // on a briefly-blocked client less likely. A wrong answer here costs one
  // reconnect; the bug it replaces cost the machine.
  const HOST_HEARTBEAT_MS = 30_000;
  const markAlive = (socket: WsSocket) => {
    const live = socket as WsSocket & HeartbeatSocket;
    live.isAlive = true;
    socket.on('pong', () => {
      live.isAlive = true;
    });
  };
  agentWss.on('connection', markAlive);
  wss.on('connection', markAlive);
  const heartbeat = setInterval(() => {
    const gone =
      heartbeatRound(agentWss.clients as Set<WsSocket & HeartbeatSocket>) +
      heartbeatRound(wss.clients as Set<WsSocket & HeartbeatSocket>);
    // Said out loud, because a browser that WAS immortal going quiet is the
    // thing anyone debugging this next will be looking for.
    if (gone > 0) log(`[host] dropped ${gone} dead socket(s) — they stopped answering pings`);
  }, HOST_HEARTBEAT_MS);
  // Never hold the process open for a ping.
  heartbeat.unref?.();

  /**
   * Every text field's box, so the viewer can answer a tap without asking.
   *
   * Viewport coordinates, which is what CDP mouse events already use, so no
   * conversion is needed at either end — and they follow the page as it scrolls
   * for free, provided they are refreshed after anything that scrolls it.
   *
   * Capped: a pathological page with a thousand inputs would put a payload on
   * every scroll bigger than the frame it is decorating.
   */

  /**
   * Tells the viewer whether a sign-in is on screen.
   *
   * The viewer answers by putting up a real form of its own — see the login
   * panel there — because a password manager fills the page it is looking at,
   * and that page is muxpad rather than the site.
   */
  async function sendLoginState(socket: WsSocket) {
    try {
      const r = (await cdp.send('Runtime.evaluate', {
        expression: loginFormExpression(),
        returnByValue: true,
      })) as unknown as { result?: { value?: unknown } };
      const login = r.result?.value as { present?: boolean } | undefined;
      if (login && socket.readyState === 1) {
        socket.send(JSON.stringify({ t: 'login', ...login }));
      }
    } catch {
      // No panel offered. Typing by hand still works.
    }
  }

  async function sendFieldBoxes(socket: WsSocket) {
    try {
      const r = (await cdp.send('Runtime.evaluate', {
        expression: fieldBoxesExpression(),
        returnByValue: true,
      })) as unknown as { result?: { value?: unknown } };
      const rects = r.result?.value;
      if (Array.isArray(rects) && socket.readyState === 1) {
        socket.send(JSON.stringify({ t: 'fields', rects }));
      }
    } catch {
      // The viewer falls back to guessing, which is the old behaviour.
    }
  }

  /**
   * Where the finger last was. `touchEnd` carries no point of its own, by the
   * protocol, and the lift is exactly when "what did they just tap?" has to be
   * answered.
   */
  let lastTouch: { x: number; y: number } | null = null;

  async function handleInput(socket: WsSocket, raw: string) {
    let message: { t: string } & Record<string, unknown>;
    try {
      message = JSON.parse(raw);
    } catch {
      return;
    }
    /**
     * After a tap or a click, tell the viewer whether the page now has a text
     * field focused. A phone shows no keyboard unless something on ITS side is
     * focused, so tapping a text box in a video stream is otherwise a tap into
     * a picture. Shared by the mouse and touch paths — it is the same question.
     */
    const reportFocus = async () => {
      try {
        const read = async () => {
          // Descends into shadow roots and same-origin frames — see
          // FocusProbe.ts. The flat version reported the IFRAME or the shadow
          // HOST, said "not editable", and the viewer took the keyboard away a
          // third of a second after the tap raised it.
          const r = (await cdp.send('Runtime.evaluate', {
            expression: focusProbeExpression(),
            returnByValue: true,
          })) as unknown as { result?: { value?: boolean } };
          return Boolean(r.result?.value);
        };
        // Asked twice before believing "no" — see probeEditable. A keyboard is
        // already up by now, and taking it away wrongly is the bug.
        const editable = await probeEditable(read, (ms) => new Promise((r) => setTimeout(r, ms)));
        if (socket.readyState === 1) socket.send(JSON.stringify({ t: 'focus', editable }));
        // A click can reveal a form, or move the page. Re-measure.
        void sendFieldBoxes(socket);
      } catch {
        // Not knowing is fine; the viewer keeps whatever it had.
      }
    };
    /**
     * DID THAT TAP LAND ON A NATIVE DROP-DOWN?
     *
     * A `<select>` popup is drawn by the browser, outside the page's own
     * compositing, so `Page.startScreencast` never sees it: the click lands on
     * a real element and NOTHING appears in the viewer. So the page is asked
     * what the list contains and the viewer draws it — see SelectProbe.ts.
     *
     * Asked on the lift rather than the press, because that is when a real
     * browser opens one, and asked at the same coordinates the click went to
     * rather than from the focused element: a select is focusable but a tap on
     * one that was ALREADY focused still has to open it.
     */
    const offerSelect = async (x: number, y: number) => {
      try {
        const r = (await cdp.send('Runtime.evaluate', {
          expression: selectAtExpression(x, y),
          returnByValue: true,
        })) as unknown as { result?: { value?: string } };
        const raw = r.result?.value;
        if (!raw || socket.readyState !== 1) return;
        const described = JSON.parse(raw) as {
          options: unknown[];
          multiple: boolean;
          size: number;
          label: string;
        };
        if (!Array.isArray(described.options) || described.options.length === 0) return;
        // A multi-select and a `size > 1` list box are not popups — they render
        // inside the page, so they are already on screen and already work. A
        // sheet over one would be the only thing in the way.
        if (described.multiple || described.size > 1) return;
        socket.send(JSON.stringify({ t: 'select', ...described }));
      } catch {
        // A page that cannot be asked is a page with no drop-down, as far as
        // the viewer is concerned. The click already went through.
      }
    };

    try {
      if (message.t === 'touch') {
        /**
         * A FINGER, RELAYED AS A FINGER.
         *
         * Scrolling used to be synthesized: the viewer classified a drag and
         * sent mouseWheel deltas. That gets vertical scrolling roughly right
         * and everything else wrong — horizontal barely moved, nested
         * scrollers did not take it, there was no momentum, and the whole
         * thing felt, in the report, "wonky".
         *
         * None of that needs solving here. The page is already under touch
         * emulation in phone mode, so a real touch sequence makes IT do the
         * scrolling, with its own axes, its own inertia and its own idea of
         * which element the gesture belongs to. The viewer stops guessing what
         * a drag meant, which is the only way to stop guessing wrong.
         */
        const event = touchEvent(message as unknown as TouchInput);
        if (!event) return;
        await cdp.send('Input.dispatchTouchEvent', event);
        // The lift is what makes a tap a tap, so it is also when to ask whether
        // the page now has a text field focused — and whether the thing under
        // the finger was a drop-down the viewer has to draw itself.
        if (event.type === 'touchEnd') {
          void reportFocus();
          // touchEnd carries no point of its own, by the protocol. The last
          // place the finger WAS is where the tap landed.
          if (lastTouch) void offerSelect(lastTouch.x, lastTouch.y);
        } else if (event.type === 'touchStart' || event.type === 'touchMove') {
          const p = (event.touchPoints as Array<{ x: number; y: number }>)[0];
          if (p) lastTouch = p;
        }
      } else if (message.t === 'mouse') {
        await cdp.send('Input.dispatchMouseEvent', mouseEvent(message as unknown as MouseInput));
        // After a RELEASE, report whether the page now has a text field focused.
        // A phone shows no keyboard unless something on ITS side is focused, so
        // the viewer needs to know when to put one there — tapping a text box in
        // a video stream is otherwise a tap into a picture.
        if (message.type === 'mouseReleased') {
          await reportFocus();
          void offerSelect(Number(message.x), Number(message.y));
        }
        // Scrolling moves every box on the page.
        if (message.type === 'mouseWheel') void sendFieldBoxes(socket);
      } else if (message.t === 'hello') {
        // A VIEWER SAYING WHAT IT IS. The one that matters is `build`: a page
        // whose stamp is not the one this process serves is running a script that
        // was replaced, and everything measured on it is measured on code that no
        // longer exists. Said out loud here so the answer is in the logs rather
        // than inferred from the outside.
        const stale = message.build !== VIEWER_PAGE.build;
        log(
          `[host] viewer connected · build ${String(message.build)}` +
            `${stale ? ` STALE (serving ${VIEWER_PAGE.build})` : ' current'}` +
            ` · ${String(message.mode)} · ${String(message.w)}x${String(message.h)}`,
        );
      } else if (message.t === 'diag') {
        // A phone reporting what its keyboard actually did. The browser runs
        // here and the keyboard is three hundred miles away on somebody's
        // handset, so without this the only evidence available is a person
        // describing what they saw — which is how three fixes in a row came to
        // be aimed at the wrong thing. Appended, never read back by the page.
        appendKeyboardLog(
          opts.dataDir,
          opts.profile,
          message as { what?: unknown; events?: unknown },
        );
      } else if (message.t === 'fillLogin') {
        // WHAT A PASSWORD MANAGER FILLED, PUT INTO THE PAGE. The viewer's own
        // form is a stand-in: 1Password can see it, the site's cannot be seen at
        // all. Typed here with the events a controlled form needs, and NOT
        // submitted — pressing the button stays the person's decision.
        const ok = (await cdp.send('Runtime.evaluate', {
          expression: fillLoginExpression(
            String(message.username ?? ''),
            String(message.password ?? ''),
          ),
          returnByValue: true,
        })) as unknown as { result?: { value?: boolean } };
        if (socket.readyState === 1) {
          socket.send(JSON.stringify({ t: 'filled', ok: Boolean(ok.result?.value) }));
        }
        void sendFieldBoxes(socket);
      } else if (message.t === 'reveal') {
        // Scroll the thing that needs a person into view and report where it
        // landed, so the viewer can ring it.
        //
        // SCROLL AND HIGHLIGHT, NOT CROP. A cropped login box with no address
        // and no branding is indistinguishable from a phishing overlay, and
        // credential entry is the one screen that must not lose its context.
        // Forms move as you type, too — autocomplete, validation, multi-step
        // logins — so a locked viewport ends up framing the wrong rectangle.
        // Put the person in front of the field; let them keep the page.
        const sel = String(message.selector ?? '');
        try {
          const r = (await cdp.send('Runtime.evaluate', {
            expression: `(() => {
              const el = document.querySelector(${JSON.stringify(sel)});
              if (!el) return null;
              el.scrollIntoView({ block: 'center', inline: 'center' });
              const b = el.getBoundingClientRect();
              return JSON.stringify({ x: b.x, y: b.y, w: b.width, h: b.height });
            })()`,
            returnByValue: true,
          })) as unknown as { result?: { value?: string | null } };
          const rect = r.result?.value ? JSON.parse(r.result.value) : null;
          if (socket.readyState === 1) socket.send(JSON.stringify({ t: 'revealed', rect }));
        } catch {
          // A selector that does not resolve is not an error — the browser is
          // simply left where it was, which is the old behaviour.
        }
      } else if (message.t === 'pick') {
        // The answer to a drop-down the viewer drew. Applied with the events a
        // controlled component needs — see applySelectChoice — and reported
        // back so the viewer can say so rather than guess.
        const ok = (await cdp.send('Runtime.evaluate', {
          expression: selectChoiceExpression(String(message.value ?? '')),
          returnByValue: true,
        })) as unknown as { result?: { value?: boolean } };
        if (socket.readyState === 1) {
          socket.send(JSON.stringify({ t: 'picked', ok: Boolean(ok.result?.value) }));
        }
        // The chosen value can change what the form shows.
        void sendFieldBoxes(socket);
      } else if (message.t === 'unpick') {
        // A sheet somebody dismissed. The stamp must not outlive it, or the
        // next choice lands on the wrong element.
        await cdp.send('Runtime.evaluate', { expression: clearSelectMarkExpression() });
      } else if (message.t === 'text') {
        // Whole strings, not keystrokes. A phone keyboard gives autocorrect,
        // dictation and emoji as composed text, and replaying that as synthetic
        // keydowns loses all three — insertText is what the page would have got
        // from a real IME.
        await cdp.send('Input.insertText', { text: String(message.text ?? '') });
      } else if (message.t === 'emulate') {
        // Phone layout on demand. All three signals together — see
        // MobileEmulation.ts for why metrics alone is not enough.
        // THE SHAPE OF THE SCREEN LOOKING AT IT. The viewer sends its own size,
        // so turning the phone gives the page a landscape viewport instead of
        // leaving a portrait column with a black half beside it. Absent or
        // implausible, it falls back to a phone — see phoneViewport.
        const wanted = emulationParams(Boolean(message.mobile), {
          width: Number(message.width),
          height: Number(message.height),
        });
        // A RELOAD IS EXPENSIVE and an orientation change is not a new page.
        // Reload only when the mobile SIGNALS change; a pure resize is a resize.
        const signalsChanged =
          Boolean(wanted.metrics) !== Boolean(emulation.metrics) ||
          wanted.userAgent?.userAgent !== emulation.userAgent?.userAgent;
        emulation = wanted;
        await applyEmulation();
        await cdp.send('Emulation.setTouchEmulationEnabled', emulation.touch);
        await cdp.send('Emulation.setUserAgentOverride', emulation.userAgent ?? { userAgent: '' });
        // The page has to be re-fetched for a server-rendered mobile layout;
        // a resize alone gets a desktop page in a narrow window. But a page
        // somebody has typed into is NOT refetchable — see
        // shouldReloadForSignals for the evening that proved it.
        if (signalsChanged) {
          const typed = await cdp
            .send('Runtime.evaluate', {
              expression: typedInputExpression(),
              returnByValue: true,
            })
            .then((r) => Boolean((r as { result?: { value?: unknown } })?.result?.value))
            // Unreadable page → assume it holds something. Losing a layout beats
            // losing a card number.
            .catch(() => true);
          if (shouldReloadForSignals({ signalsChanged, hasTypedInput: typed })) {
            await cdp.send('Page.reload', {});
          } else {
            log('[emulate] signals changed but the page has input in it — not reloading');
          }
        }
      } else if (message.t === 'nav') {
        // Back, forward and reload. A person looking at a page they did not
        // navigate to needs a way out of it that is not "ask the agent".
        if (message.action === 'back')
          await cdp.send('Page.goBack' as string, {}).catch(async () => {
            await cdp.send('Runtime.evaluate', { expression: 'history.back()' });
          });
        else if (message.action === 'forward')
          await cdp.send('Runtime.evaluate', { expression: 'history.forward()' });
        else if (message.action === 'reload') await cdp.send('Page.reload', {});
        // A different page has entirely different fields. Measured after a beat,
        // because the boxes of a page mid-load are the boxes of the old one.
        setTimeout(() => void sendFieldBoxes(socket), 700);
      } else if (message.t === 'key') {
        for (const event of keyEvents(message as unknown as KeyInput)) {
          await cdp.send('Input.dispatchKeyEvent', event);
        }
      }
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err);
      log(`[input] ${text}`);
      if (socket.readyState === 1) socket.send(JSON.stringify({ t: 'error', error: text }));
    }
  }

  async function handleHttp(req: IncomingMessage, res: ServerResponse) {
    // Served either directly or behind muxpad's /browser/<profile>/ proxy, so
    // match on the TAIL rather than the whole path.
    // Review R3 (F8): the WHOLE path (after that one prefix) is the route;
    // a nested alias like `/x/storage-state` names nothing.
    const full = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    const path = hostRoute(full) ?? '';

    if (path === '/agent-quiesce' && req.method === 'POST') {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          agentGate.quiesce(),
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error('agent command still running')), 5000);
          }),
        ]);
        res.writeHead(200).end('{}');
      } catch {
        res.writeHead(503).end('agent command still running');
      } finally {
        clearTimeout(timer);
      }
      return;
    }
    /**
     * A PERSON HAS HANDED THE BROWSER BACK. Two things happen, both for the
     * agent that is about to be woken.
     *
     * EVERY AGENT SOCKET IS CUT. They were all opened before the person took
     * over, and an agent holding one still holds the element references it
     * took then — refs into a page somebody else has since clicked through.
     * playwright-mcp drops its whole context when its connection closes and
     * builds a fresh one on the next tool call, so a ref from before the
     * handoff answers "Ref eN not found in the current page snapshot" instead
     * of clicking whatever now sits where that element used to be. That is the
     * re-check made mechanical: the stale ref is REFUSED, not trusted.
     *
     * AND THE PAGE IS READ, so the message that wakes the agent carries it. See
     * HandbackPage.ts — labels and filled/empty, never a value.
     */
    if (path === '/handback' && req.method === 'POST') {
      const severed = agentSockets.size;
      for (const socket of [...agentSockets]) {
        try {
          socket.close(4001, 'a person had the browser — reconnect and take a fresh snapshot');
        } catch {
          // Already going; that is the outcome this wanted.
        }
      }
      let page: unknown = null;
      try {
        const read = (await cdp.send('Runtime.evaluate', {
          expression: pageOutlineExpression(),
          returnByValue: true,
        })) as unknown as { result?: { value?: unknown } };
        page = read.result?.value ?? null;
      } catch {
        // An unreadable page is reported as unread, not as an empty one.
      }
      res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ severed, page }));
      return;
    }
    if (path === '/handoff' && req.method === 'POST') {
      try {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const body = JSON.parse(Buffer.concat(chunks).toString());
        await agentGate.run(async () => {
          const pages = (await cdp.listTargets()).filter(
            (t) => t.type === 'page' && !t.url.startsWith('devtools://'),
          );
          const targetId =
            body.targetId ??
            selectedAgentTarget ??
            (pages.length === 1 ? pages[0]?.targetId : undefined);
          if (typeof targetId !== 'string' || !pages.some((t) => t.targetId === targetId)) {
            res.writeHead(409).end('name targetId for the page needing a person');
            return;
          }
          await screencast.stop();
          const page = await cdp.attachToPage(targetId);
          currentUrl = page.url;
          await applySessionState();
          await screencast.start();
          announceUrl();
          res.writeHead(200).end('{}');
        });
      } catch {
        res.writeHead(503).end('could not bind handoff page');
      }
      return;
    }
    /**
     * The browser's version document, served from the HOST — whichever browser
     * that is. The lazy CDP route used to read it straight off Chrome's local
     * debugging port, which does not exist when the browser is remote; asking
     * the host instead answers for both, and an answer here also proves the
     * viewer is listening.
     */
    if (path === '/json/version') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(agentVersion));
      return;
    }
    if (path === '/' || path === '/index.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(VIEWER_PAGE.html);
      return;
    }
    // The shared jar. Agents start warm from this file — see CookieJar.ts for
    // why they cannot simply share this browser. Written on demand rather than
    // on a timer: the API merges this host's changes, and a stale file is
    // better than a write every few seconds against a live profile.
    // A state change: POST only (R3, F8) — a GET from anything that can
    // reach the host must not write the shared jar.
    if (path === '/storage-state' && req.method === 'POST') {
      try {
        // Serialize this host's exports too, so an older snapshot cannot arrive
        // after a newer one and become its baseline.
        const pending = cookieExport.then(exportCookies);
        cookieExport = pending.then(
          () => {},
          () => {},
        );
        const state = await pending;
        res
          .writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify({ ok: true, cookies: state.cookies.length, path: jarPath }));
      } catch (err) {
        res
          .writeHead(500, { 'content-type': 'application/json' })
          .end(
            JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }),
          );
      }
      return;
    }
    /**
     * A still of what the browser is looking at, right now.
     *
     * Page.captureScreenshot rather than the last streamed frame: the screencast
     * only commits on CHANGE, so a page that has finished loading and is sitting
     * still — which is exactly the moment worth photographing, the one an agent
     * stops on — may not have produced a frame for minutes. This asks.
     */
    if (path === '/shot') {
      try {
        const shot = (await cdp.send('Page.captureScreenshot', {
          format: 'jpeg',
          quality: 55,
          captureBeyondViewport: false,
        })) as unknown as { data?: string };
        const bytes = Buffer.from(shot.data ?? '', 'base64');
        if (!bytes.length) throw new Error('empty screenshot');
        res.writeHead(200, { 'content-type': 'image/jpeg', 'content-length': bytes.length });
        res.end(bytes);
      } catch (err) {
        res
          .writeHead(503, { 'content-type': 'application/json' })
          .end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
      }
      return;
    }
    // HOW LONG HAS NOBODY WANTED THIS BROWSER. Read by the server's reaper,
    // which cannot work this out for itself (see `agentSockets`). Reporting
    // only — the decision to stop is the server's, because stopping ourselves
    // would be a crash as far as `muxpad serve` is concerned and it would put
    // us straight back up with its crash-loop backoff.
    if (path === '/idle') {
      const clients = agentSockets.size + viewers.size;
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          agents: agentSockets.size,
          viewers: viewers.size,
          // 0 while anyone is attached, so a busy browser can never read as idle
          // however long its socket has been quiet.
          idleMs: clients > 0 ? 0 : Date.now() - lastEmptyAt,
        }),
      );
      return;
    }
    if (path === '/healthz') {
      // PROBE, do not assert. This used to return ok:true unconditionally, so a
      // host whose Chrome had died reported healthy to the app status probe and
      // to anyone reading it — while the viewer sat black. A health check that
      // cannot fail is worse than none, because it is believed.
      try {
        await cdp.send('Runtime.evaluate', { expression: '1', returnByValue: true });
      } catch (err) {
        res.writeHead(503, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            ok: false,
            error: `browser unreachable: ${err instanceof Error ? err.message : String(err)}`,
          }),
        );
        return;
      }
      res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ ok: true, viewers: viewers.size, url: currentUrl }));
      return;
    }
    if (path === '/upload' && req.method === 'POST') {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      try {
        if (!pendingFileChooser) throw new Error('no file chooser is open');
        // The page chose when to ask and the name rides a header, so basename
        // it — it must not be able to climb out of the temp dir.
        const raw = String(req.headers['x-filename'] ?? 'upload.bin');
        const safe = raw.replace(/[/\\]/g, '_').slice(-120) || 'upload.bin';
        // THE PAGE SEES THIS NAME. Prefixing the file made a photo arrive as
        // "muxpad-handoff-IMG_0421.jpg" — measured — which is our plumbing
        // written into somebody's upload, and a name a site is entitled to
        // validate. The uniqueness goes in a directory instead, where the page
        // never looks.
        const dir = mkdtempSync(join(tmpdir(), 'muxpad-handoff-'));
        const file = join(dir, safe);
        writeFileSync(file, Buffer.concat(chunks));
        await cdp.send('DOM.setFileInputFiles', {
          files: [file],
          backendNodeId: pendingFileChooser.backendNodeId,
        });
        pendingFileChooser = null;
        res
          .writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify({ ok: true }));
      } catch (err) {
        res
          .writeHead(500, { 'content-type': 'application/json' })
          .end(
            JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }),
          );
      }
      return;
    }
    res.writeHead(404).end('not found');
  }

  // LOOPBACK, and a DERIVED port. Both matter: this process is a driveable
  // browser holding every cookie the user has, and its URL ends up in a card in
  // a chat log that outlives the process — an ephemeral port would strand it.
  const viewerPort = opts.viewerPort ?? browserViewerPort(opts.port);
  await new Promise<void>((resolve) => http.listen(viewerPort, '127.0.0.1', resolve));
  log(`[host] viewer on http://127.0.0.1:${viewerPort}/ (profile ${opts.profile})`);

  return {
    url: `http://127.0.0.1:${viewerPort}`,
    cdpUrl: endpoint,
    async close() {
      closing = true;
      // PHOTOGRAPH IT ON THE WAY OUT, before anything is torn down. The card for
      // a closed browser is the only record of what it was doing, and a still
      // captured when it OPENED would show the first page it visited dressed as
      // the last — confidently wrong. Bounded and best-effort: a browser being
      // shut down must not be held up by a picture of itself, and one that is
      // killed outright never gets here at all.
      if (opts.apiUrl) {
        try {
          const shot = (await Promise.race([
            cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 55 }),
            new Promise((_, reject) => setTimeout(() => reject(new Error('slow')), 2500)),
          ])) as { data?: string };
          const bytes = Buffer.from(shot?.data ?? '', 'base64');
          if (bytes.length) {
            await fetch(`${opts.apiUrl}/api/browsers/${encodeURIComponent(opts.profile)}/closing`, {
              method: 'POST',
              headers: apiHeaders({ 'content-type': 'image/jpeg' }),
              body: bytes,
              signal: AbortSignal.timeout(2500),
            });
          }
        } catch (err) {
          log(`[host] no last picture: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      // CHROME DIES NO MATTER WHAT HAPPENS ABOVE IT.
      //
      // This used to be the last statement of a sequence of awaits, which meant
      // any one of them hanging left a live headless browser behind — and an
      // orphan still holds the debugging port, so the NEXT host dials 9452,
      // reaches a browser nobody owns, and serves a viewer that shows a picture
      // of nothing and relays input into the void. Measured: nineteen orphans
      // for one profile, a fresh one every thirty seconds, each leaked by a host
      // that could not finish shutting down.
      //
      // The specific hang was `http.close()`, which waits for every connection
      // to drain and therefore waits forever on an attached viewer — the VIEWER
      // sockets were never terminated, only the agent's.
      try {
        await Promise.race([
          (async () => {
            await screencast.stop().catch(() => {});
            cdp.close();
            clearInterval(heartbeat);
            for (const socket of agentWss.clients) socket.terminate();
            for (const socket of wss.clients) socket.terminate();
            agentWss.close();
            wss.close();
            await new Promise<void>((resolve) => http.close(() => resolve()));
          })(),
          new Promise<void>((resolve) => setTimeout(resolve, SHUTDOWN_BUDGET_MS)),
        ]);
      } catch (err) {
        log(`[host] untidy shutdown: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        clearInterval(heartbeat);
        localChrome?.kill();
        process.off('exit', killLocalChrome);
        if (remoteEndpoint && opts.remote) await releaseRemoteBrowser(opts.remote, opts.profile);
      }
    },
  };
}

/** Is a browser already answering on this endpoint? One short probe: a port
 *  nothing holds refuses at once, so this does not delay an honest start. */
async function portIsLive(endpoint: string): Promise<boolean> {
  try {
    const res = await fetch(`${endpoint}/json/version`, {
      signal: AbortSignal.timeout(PORT_PROBE_MS),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Waits for the debugging port to answer.
 *
 * Polls rather than trusting a fixed sleep, and gives up the moment Chrome
 * exits — otherwise a browser that died on a bad flag is indistinguishable from
 * one that is merely slow, for twenty seconds, on every single start.
 */
async function waitForCdp(
  endpoint: string,
  chrome: ChildProcess,
  spawnFailure: () => Error | null,
  timeoutMs: number = CDP_READY_TIMEOUT_MS,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const failed = spawnFailure();
    if (failed) throw failed;
    if (chrome.exitCode !== null) {
      throw new Error(`chrome exited (${chrome.exitCode}) before CDP came up`);
    }
    try {
      if ((await fetch(`${endpoint}/json/version`)).ok) return;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, Math.min(150, Math.max(20, Math.floor(timeoutMs / 4)))));
  }
  throw new Error(`CDP did not come up at ${endpoint} within ${timeoutMs}ms`);
}

/**
 * The install credential, for the host's own calls back to the muxpad API.
 *
 * READ PER CALL, like the CLI and the agent runner, and for the same reason: a
 * browser host runs for days (one on this machine was up eleven), so anything
 * captured at startup would be a credential from a different era. Per call
 * means auth can be switched on without restarting the hosts and killing the
 * pages they hold.
 *
 * The VIEWER's own fetches need none of this — that page is served from the
 * muxpad origin and the browser attaches the cookie itself.
 */
function apiHeaders(extra: Record<string, string> = {}): Record<string, string> {
  try {
    const dir = process.env.MUXPAD_DATA_DIR ?? join(homedir(), '.muxpad');
    const key = readFileSync(join(dir, 'api-secret'), 'utf8').trim();
    if (key.length >= 32) return { ...extra, 'x-muxpad-key': key };
  } catch {
    // Absent is normal: in the default `off` mode nothing asks for one.
  }
  return extra;
}
