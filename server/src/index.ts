import { mkdirSync } from 'node:fs';
import { readdir, rm } from 'node:fs/promises';
import type { Server } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { isMachineMessage } from '@muxpad/shared';
import { createAgentBridge } from './agent-bridge.js';
import { ensureAgentNotes, migrateAgentFileEdits } from './agent-files.js';
import { INSTRUCTIONS_MIGRATION, seedAgentInstructions } from './agent-instructions.js';
import { CHAT_MODE_MIGRATION, retireLegacyChatModeFile, seedChatMode } from './agent-modes.js';
import { apiCredential } from './api-auth.js';
import {
  AppHealTracker,
  HEAL_MAX_ATTEMPTS,
  HEAL_MIN_STRIKES,
  shouldHealApp,
} from './apps/AppHeal.js';
import { createAppRegistry, startAppReconciler } from './apps/AppRegistry.js';
import { createAppStatusProbe } from './apps/AppStatus.js';
import { adoptServePanes } from './apps/adopt-serve-panes.js';
import { ArchiveDb } from './archive/ArchiveDb.js';
import { Archiver } from './archive/Archiver.js';
import { startAttachmentReaper } from './attachment-reaper.js';
import { awaitingPanes, liveSummonsAt } from './browser/AwaitingPerson.js';
import { ensureBrowserApp, listBrowserApps } from './browser/BrowserApps.js';
import { BrowserEvents } from './browser/BrowserEvents.js';
import { BrowserOwner } from './browser/BrowserOwner.js';
import { browserAppSlug, browserProfileDir } from './browser/BrowserProfile.js';
import { DEFAULT_BROWSER_PROFILES } from './browser/BrowserProfile.js';
import { parseBrowserProxyPath } from './browser/BrowserProxy.js';
import { clearBrowserShots } from './browser/BrowserShots.js';
import { clearTier } from './browser/BrowserTier.js';
import { BrowserAttention, BrowserWheel } from './browser/BrowserWheel.js';
import { shouldStopIdleBrowser } from './browser/IdleStop.js';
import {
  isDisposableSessionProfile,
  sessionBrowsersToReap,
  strandedProfilesToRemove,
} from './browser/SessionReaper.js';
import { findChrome } from './browser/findChrome.js';
import { browserHostEntry } from './browser/hostEntry.js';
import { HeadlineWriter } from './chat/HeadlineWriter.js';
import { SpawnReportWriter } from './chat/SpawnReportWriter.js';
import { projectsDir } from './chat/TranscriptReader.js';
import { YieldGate } from './chat/YieldGate.js';
import { paneAwaitsUser } from './chat/awaiting.js';
import { glossaryCache } from './chat/glossary.js';
import { sweepImplausibleHeadlines } from './chat/headline.js';
import { ReportDelivery } from './chat/report-delivery.js';
import { paneCarryover } from './chat/summarize.js';
import { setRemoteTranscriptReader, transcriptIsLocal } from './chat/transcript-access.js';
import { accountDataDir, readAccountConfigOrNull } from './claude-accounts/pool.js';
import { isDefaultInstall, loadConfig, voiceApiKey } from './config.js';
import { CronScheduler } from './cron/CronScheduler.js';
import { ResultDelivery } from './cron/result-delivery.js';
import { EventBus } from './events.js';
import {
  createFederationApp,
  federationConfig,
  federationStartupError,
  startFederationListener,
} from './federation/listener.js';
import { mountFederationReads } from './federation/scope.js';
import { tailscaledWhois } from './federation/whois.js';
import { mountFederationWrites } from './federation/writes.js';
import { createTailscaleFunnel, localFunnel } from './funnel.js';
import { HostLinks } from './node-link/HostLinks.js';
import { NodeLinks } from './node-link/NodeLinks.js';
import { PaneRouter } from './node-link/PaneRouter.js';
import { HostApi } from './node-link/host-api.js';
import { startPaneReaper } from './pane-reaper.js';
import { PtydCache, decoratePane, decorateTab } from './ptyd-cache.js';
import { PtydClient } from './ptyd-client/PtydClient.js';
import { createPublicApp } from './public-server.js';
import { hostMayPublishAs } from './publish-actions.js';
import { expiryOf } from './publish-expiry.js';
import { Presence, PushService, attachAttentionPush, createPaneNotifier } from './push.js';
import { releaseResidentPane } from './resident-release.js';
import { findExistingSlug, publicDirOf } from './routes/publish.js';
import { startServeSupervisor } from './serve-supervisor.js';
import { createApp } from './server.js';
import { mountStaticWeb } from './static-assets.js';
import { AppStore } from './store/AppStore.js';
import { GlobalsStore } from './store/GlobalsStore.js';
import { NodeStore } from './store/NodeStore.js';
import { PaneStore } from './store/PaneStore.js';
import { TabStore } from './store/TabStore.js';
import { openDb } from './store/db.js';
import { TabActivity } from './tab-activity.js';
import { ChatClockSweeper } from './tab-clock.js';
import { ChatRetirer, clearReadyMarks, reconcileDeadChats } from './tab-retire.js';
import { tailnetHostname } from './tailnet-hostname.js';
import { adoptTeamDataDir } from './team/data-adopt.js';
import { lockDownDataDir } from './team/data-perms.js';
import { teamAuthConfig } from './team/identity.js';
import { teamAuthStartupError } from './team/identity.js';
import { captureServiceSecrets } from './team/service-secrets.js';
import { clearOrphanedTunnelBase, ensureTunnelApp } from './tunnel/TunnelApp.js';
import { readNamedTunnel } from './tunnel/named.js';
import { VoiceSessionManager, glossaryInstructions } from './voice/VoiceSessionManager.js';
import { openAiVoiceTransport } from './voice/live.js';
import { attachWsServer } from './ws.js';

const config = loadConfig();
// team-muxpad (review R1): connector and proxy secrets leave process.env
// before anything is spawned, so no child of this server inherits them.
captureServiceSecrets();
// team-muxpad (review R1): a team install with a broken auth configuration
// refuses to start rather than running open.
const teamAuthProblem = teamAuthStartupError();
if (teamAuthProblem) {
  console.error(`muxpad: refusing to start — ${teamAuthProblem}`);
  process.exit(78); // EX_CONFIG
}
// Federation (docs/team/FEDERATION.md): a second listener, on the tailnet IP,
// naming callers by tailscaled whois. Checked separately from the main
// listener's loopback rule, which it does not loosen.
const federationProblem = federationStartupError();
if (federationProblem) {
  console.error(`muxpad: refusing to start — ${federationProblem}`);
  process.exit(78); // EX_CONFIG
}
mkdirSync(config.dataDir, { recursive: true });
// team-muxpad (review R3, live #10): umask 077 and a 0700 data dir.
if (teamAuthConfig().mode !== 'off') lockDownDataDir(config.dataDir);
const db = openDb(join(config.dataDir, 'db.sqlite'));
// The prompt files (agent-files.ts). agent-instructions.md and chat-mode.md are
// GENERATED — rewritten from source here on every boot, so they always describe
// this build — and agent-notes.md is the user's, created once and never touched.
// The migration runs FIRST and exactly once: it rescues anything the user had
// added to the two files back when they were user-owned, before the first
// generated write lands on them.
// `safe` is false only when something of the user's is still sitting in a
// generated file's path — then we generate NOTHING and retry next boot,
// because an overwrite can succeed where the rescue failed.
const rescue = migrateAgentFileEdits({
  db,
  dataDir: config.dataDir,
  files: [INSTRUCTIONS_MIGRATION, CHAT_MODE_MIGRATION],
});
for (const r of rescue.rescued)
  console.log(
    `muxpad: ${r.name} is now GENERATED and rewritten on every start. Your copy was saved as ${r.backup}${r.intoNotes ? ', and its content appended to agent-notes.md — the file muxpad never touches. Trim it to just what is yours.' : '.'}`,
  );
if (rescue.safe) {
  seedAgentInstructions(config.dataDir);
  seedChatMode(config.dataDir);
  // ⚡ Do mode became Chat mode, and its overlay file moved do-mode.md →
  // chat-mode.md. Clear the old copy away so the data dir doesn't hold two
  // contract-shaped files with no way to tell which one is live. Only ever
  // removes muxpad's OWN generated text; an edited one stays put.
  retireLegacyChatModeFile(config.dataDir);
} else {
  // Something of the user's is still in a generated file's path and could not
  // be moved. Say so: the alternative is instructions that silently stop
  // tracking the build, with nothing anywhere explaining why.
  console.warn(
    `muxpad: could not move your older agent-instructions.md / chat-mode.md aside in ${config.dataDir}, so they were NOT regenerated (check permissions). Retrying next start.`,
  );
}
// team-muxpad (review R1, L5): a reused personal data dir's notes and
// retired help pages do not reach team agents.
{
  // Review R2 (D7): adopted on a TEAM-mode boot only.
  const adopted = adoptTeamDataDir(config.dataDir, { team: teamAuthConfig().mode !== 'off' });
  if (adopted.quarantined)
    console.warn(
      `muxpad: the existing agent-notes.md predates team-muxpad and was moved to ${adopted.quarantined} — review it before copying anything back; team agents now get the team seed.`,
    );
  // A TEAM server whose Claude accounts share somebody's personal profile
  // (written by a CLI that could not tell it was on a team server — see
  // install-mode.ts). Said, never repaired here: the repair rewrites links in
  // profiles a person set up, so it is an admin's explicit act.
  if (teamAuthConfig().mode !== 'off') {
    const accounts = readAccountConfigOrNull(accountDataDir());
    if (accounts && accounts.shared !== 'pool')
      console.warn(
        `muxpad: this team server's Claude accounts share ${accounts.accounts[0]?.configDir}, one person's profile. Nothing was changed. Review and repair: muxpad claude-account pool-convert, or Settings → Team → Claude subscriptions.`,
      );
  }
}
ensureAgentNotes(config.dataDir);
const paneStore = new PaneStore(db);
const tabStore = new TabStore(db);
// EventBus is shared by the route layer (HTTP-driven mutations) and the
// /ws/events upgrade arm (server/src/ws.ts) which fans events out to
// subscribed browsers.
const events = new EventBus();
events.setTabWorkspaceResolver((id) => tabStore.getWorkspaceId(id));

// Connect to the (separately-managed) ptyd daemon. The main server no
// longer owns PTYs — it issues control RPCs and bridges WSes through
// proxyAttach. ptyd lifecycle (start/restart/launchd) is independent.
const ptyd = new PtydClient({ socketPath: config.ptydSocketPath });
// ── OTHER MACHINES ─────────────────────────────────────────────────────────
//
// `resetLinkStates()` FIRST and always: a row that was `up` when the previous
// process died describes a socket that cannot have survived it, and a rail
// showing a machine as reachable until something fails is the one thing a node
// badge must not do. Everything but `local` drops to `unknown` until a link
// proves otherwise.
//
// Then the links dial out — the mac initiates, nothing dials in. With no
// remote node configured this loop does nothing and `paneRouter` resolves
// every pane to the local client, so the whole seam is inert on a
// single-machine install.
const nodeStore = new NodeStore(db);
nodeStore.resetLinkStates();
const nodeLinks = new NodeLinks({ nodes: nodeStore, dataDir: config.dataDir });
nodeLinks.start();
// Links that carry host->server traffic: a remote runner's frames and a
// remote chat's history. Separate from `nodeLinks` above, which owns the
// `/control` dial for pane operations — see HostLink on why two sockets.
const selfUrl = `http://127.0.0.1:${config.port}`;
const hostLinks: HostLinks = new HostLinks({
  nodes: nodeStore,
  selfUrl,
  apiKey: () => apiCredential(),
  dataDir: config.dataDir,
  // What a remote chat's `muxpad card` / `say` / `agent send` may do — and
  // nothing else. `app` is declared further down; this closure only RUNS when
  // a host sends a request, which cannot happen before a link is up and a pane
  // has called the CLI. Deliberately NOT `app.fetch` as the surface: see
  // host-api.ts for what one unrestricted request would buy a compromised VM.
  hostApi: new HostApi({
    db,
    selfUrl,
    apiKey: () => apiCredential(),
    fetch: (req) => app.fetch(req),
    // Back into the links themselves: `muxpad publish` on a host needs the
    // server to PULL the artifact over that host's own link. `hostLinks` is
    // the const being declared — legal because this body only RUNS when a
    // host publishes, long after the declaration finishes.
    fetchFromHost: (nodeId, path) => hostLinks.fetchFromHost(nodeId, path),
    // A host may only republish an artifact IT published. `--name` is
    // republish-in-place against one flat namespace, so without this a
    // compromised machine could replace any artifact on the install at the
    // url somebody had already shared. See publish-actions.ts.
    mayPublishAs: (nodeId, name) =>
      hostMayPublishAs(db, findExistingSlug(publicDirOf(config.dataDir), name), nodeId),
  }),
});
hostLinks.start();
// Wire the transcript chokepoint's remote path to the live host links so every
// async reader (previews, headlines, summaries, spawn reports, cron capture,
// rebase briefings, conversion checks) reaches remote panes over the existing
// server→host link without threading HostLinks through every caller.
setRemoteTranscriptReader((req) => hostLinks.readTranscript(req));

const paneRouter = new PaneRouter({
  local: ptyd,
  nodes: nodeStore,
  remote: (id) => nodeLinks.get(id),
});

const cache = new PtydCache();
cache.attach(ptyd);
// Prime the cache with last-known cwds from SQLite so handlers that read
// cache.getCwd() during the window between HTTP-start and ptyd's first
// `connected → flushCwds()` reply don't see null. A real event from ptyd
// supersedes the seed (seedCwds skips already-present ids).
cache.seedCwds(paneStore.listCwds());

// Persist cwds as ptyd reports them, so respawning a pane after a daemon
// restart lands in the shell's actual cwd instead of the spawn cwd.
ptyd.on('paneCwd', (e: { id: string; cwd: string }) => {
  paneStore.updateCwd(e.id, e.cwd);
});

// Living sidebar: `tabs.last_activity_at`. One recorder shared with the ws
// layer so the throttle is per TAB, not per signal source. Raw pty output
// ticks land here (ptyd throttles them already, but a busy pane still emits
// several per second — hence the 5s output sample); ws.ts adds the forced
// bumps for turn-done / user sends and the 1s-batched one for keystrokes.
const tabActivity = new TabActivity(db, {
  // Recency changed AND the change can move a row → tell every open client
  // now, instead of leaving the reorder to their next 5s poll (which is
  // stopped entirely for a collapsed workspace or a hidden document).
  //
  // Rate, honestly: the recorder admits up to one write per tab per second
  // while you type and one per five seconds while a pane spews, so this is
  // NOT "one a minute" — and each event costs every connected client a full
  // `GET /api/workspaces?all=1`. TabActivity therefore drops the writes that
  // cannot reorder anything (the common case: bumping the tab that is already
  // the most recent). See TabActivity.canReorder for why that is lossless.
  onWrite: (tabId) => {
    const t = tabStore.getById(tabId);
    if (t) events.emit({ type: 'tab.updated', tab: decorateTab(cache, db, t) });
  },
});
// Both ptyd listeners at once — the raw activity tick AND the `connected`
// signal that re-arms the "our own restart is not activity" grace. They live
// inside TabActivity so the wiring is covered by its own tests; this file is a
// script and nothing can import it.
tabActivity.attach(ptyd);

// The chat CLOCK's one un-triggered transition: a chat crossing into `done`
// because four days passed with no message. Nothing else on the server will
// ever notice it — there is no request, no keystroke, no turn — so without
// this tick the sidebar would not move until the client's next poll, which is
// stopped entirely for a hidden document or a collapsed workspace. Rising edge
// only, and silent on the first pass (see ChatClockSweeper).
// `blocked` reads the AGENT BRIDGE, not the cache, and so is deliberately the
// same signal cron's keep-list reads: a question actually awaiting an answer.
// The cache's `blocked` status is a superset (question ∪ BEL), and a bell is
// not a reason to keep a delivered sub-chat in the live list. Declared lazily
// because the bridge is constructed further down; it is only ever CALLED from
// a turn event, which cannot arrive before the bridge exists.
// THE SPAWN REPORT's writer, built here so `retireDeps` below can hand it the
// one signal it needs. A worker retires the moment it delivers, so without this
// the parent's log says "you started this" and never says what came back — the
// whole of "i don't see the summary of the work of this card anywhere". It reads
// the child's own transcript rather than asking the child for a summary, which
// is what makes it survive a crash (chat/spawn-report.ts).
// THE JOIN — a finished child's report, into the parent's conversation. Built
// before the writer because the writer hands it the one signal it needs, and it
// reaches `agentBridge` (declared below) through a lazy closure exactly as
// `retireDeps` and the cron scheduler do: nothing calls it until the ws layer
// is attached, so the reference is resolved long before it is read.
const reportDelivery = new ReportDelivery({
  db,
  dataDir: config.dataDir,
  submitSend: (paneId, text) => agentBridge.submitSend(paneId, text),
});
const spawnReports = new SpawnReportWriter({
  db,
  events,
  cache,
  dataDir: config.dataDir,
  onReport: reportDelivery.onReport,
});
const retireDeps = {
  db,
  cache,
  events,
  blocked: (paneId: string) => agentBridge.blocked(paneId),
  // DID IT STOP TO ASK YOU SOMETHING? `blocked` above is the harness reporting a
  // pending prompt; this is the worker ending its prose with a question, which
  // raises no such thing and was therefore being filed as `delivered`. A bounded
  // transcript read, no model — see chat/awaiting.ts.
  awaitingUser: (paneId: string) => paneAwaitsUser(db, paneId),
  // IS A RUNNER STILL THERE? null means none is connected, and a worker with no
  // runner has not DELIVERED — a dying runner's synthesised `turn-done` would
  // otherwise be retired as a delivery ninety seconds before the dead-runner
  // sweep could say `died`. See the dep's note.
  turnActive: (paneId: string) => agentBridge.turnActive(paneId),
  // A backgrounded command outlives the turn that started it — see the dep.
  backgroundLive: (paneId: string) => agentBridge.backgroundLive(paneId),
  // Called when a sub-chat's WORK ends — which is not the same moment as its row
  // leaving the live list (a crashed worker keeps its row and still has plenty
  // to report). Fire-and-forget; retirement never waits on a model call.
  onFinished: spawnReports.onFinished,
  // A worker that stated its result does not wait out the settle — see the
  // dep's note.
  statedReport: (tabId: string) => spawnReports.hasStated(tabId),
};
const clockSweeper = new ChatClockSweeper(db, (tabId, { announce }) => {
  // A chat that has decayed is not "finished, waiting for you" — it is four
  // days past anyone caring. Clearing the marks as it crosses is the third
  // door into the `ready` expiry (delivery and archive are the other two), and
  // the one that catches the 41 agents in the screenshot: nobody will ever
  // open those tabs, so nothing else would ever turn them off.
  //
  // Runs on the priming pass too — a chat that decayed while the server was
  // down crossed just as truly as one that crossed a minute ago — but the
  // EVENT does not, because those rows were already done in every client's
  // first fetch.
  clearReadyMarks(retireDeps, tabId);
  if (!announce) return;
  const t = tabStore.getById(tabId);
  if (t) events.emit({ type: 'tab.updated', tab: decorateTab(cache, db, t) });
});
clockSweeper.start();

// A SUB-CHAT retires once its work has LANDED back in its parent and it has
// stayed quiet — not the moment a turn ends, which is a thing a running job
// does several times. Subscribed to the same `agent_turn` the cron scheduler
// watches, with cron's own keep-list (fatal / a pending question / an artifact
// / more queued work), and one difference: cron closes the tab, this retires
// it.
const chatRetirer = new ChatRetirer(retireDeps);
chatRetirer.start();
// A settle is an in-memory timer, so a worker that finished within one window
// of a restart lost its retirement to the restart and has no turn left to
// re-arm it. Arming is not deciding — everything is re-read when it fires, and
// a reconnecting runner disarms it.
chatRetirer.armLiveSubChats();

// …AND A SUB-CHAT WHOSE RUNNER DIED retires too, which turn-end cannot do for
// it: three workers killed by the ptyd bug kept `retired_at IS NULL` for hours
// and read as running. The one repair nothing live can reach — a retired chat
// whose round was left open, which every hand-archive produced — is done once,
// here, before anything is served. Its note carries the argument for what is
// deliberately NOT swept at boot (a runner absent at boot is not a dead one).
reconcileDeadChats(retireDeps);

// An EXPLICIT app-url declaration (`muxpad app-url` / `muxpad serve` — the
// OSC marker, not the output-scan heuristic) is the "this pane is a web app"
// signal: flip the pane's face to the web view, same pattern as an agent
// runner's first hello flipping to chat. Only on a NEW url — a redeclare
// (the serve wrapper announces on every restart of its loop) must not
// override a user who deliberately switched to the terminal face since.
ptyd.on(
  'paneUrlsSeen',
  (e: { id: string; urls: string[]; markers?: Array<{ url: string; label?: string }> }) => {
    const marker = e.markers?.[e.markers.length - 1];
    if (!marker) return;
    const pane = paneStore.getById(e.id);
    if (!pane || pane.kind !== 'shell') return;
    if (pane.face_url === marker.url) return; // redeclare — face choice stands
    paneStore.setFace(e.id, 'web', marker.url);
    const fresh = paneStore.getById(e.id);
    if (fresh) {
      events.emit({
        type: 'pane.updated',
        tab_id: fresh.tab_id,
        pane: decoratePane(cache, fresh, db),
      });
    }
  },
);

// Whenever any of (title, fg, attention, busy) changes for a pane, push a
// decorated `pane.updated` event on the EventBus so /ws/events
// subscribers see the diff. The cache emits a single 'paneChange' per
// field-mutation; we rebuild the full decorated row from the cache + db.
cache.on('paneChange', (paneId: string) => {
  const pane = paneStore.getById(paneId);
  if (!pane) return;
  events.emit({
    type: 'pane.updated',
    tab_id: pane.tab_id,
    pane: decoratePane(cache, pane, db),
  });
});

// Dropping a pane's whole cache entry (pty exit) is ALSO a status change, and
// it had no subscriber at all. A pane that exited while its BEL was ringing
// went from `blocked` to `idle` in the cache with nothing telling anyone, so
// the tabbed strip kept its attention mark until the user navigated or a poll
// happened along. When the row is gone too (a real delete) getById returns
// null and the route layer's own `pane.removed` is the right event — say
// nothing here.
cache.on('paneRemoved', (paneId: string) => {
  const pane = paneStore.getById(paneId);
  if (!pane) return;
  events.emit({
    type: 'pane.updated',
    tab_id: pane.tab_id,
    pane: decoratePane(cache, pane, db),
  });
});

// Shared between the route layer (built now) and the ws layer (attached after
// the HTTP server exists) — ws.ts binds the real runner relay onto it.
const agentBridge = createAgentBridge();

// Web Push: notify subscribed devices (the installed PWA) when a pane's
// attention flag rises. Requires the app to be reached over https (e.g.
// `tailscale serve`) — over plain http the client never subscribes and
// this sits dormant.
const push = new PushService(db, config.dataDir);
// Active-device presence: /api/presence heartbeats mark it; notifiers hold
// pushes while any device is active (see Presence / createPaneNotifier).
const presence = new Presence();
attachAttentionPush({
  events,
  db,
  push,
  presence,
  liveLabel: (id) => ({ title: cache.getTitle(id), fg: cache.getFg(id) }),
});

// Session archive: raw transcript mirrors + FTS5 index in a SEPARATE
// archive.sqlite (the index dwarfs the operational DB and FTS churn must not
// share the WAL the UI reads). All paths derive from config.dataDir so an
// isolated instance stays sandboxed; the Claude projects dir respects
// CLAUDE_CONFIG_DIR the same way TranscriptReader does.
// A corrupt/unopenable archive.sqlite must degrade to "archiving disabled",
// never kill the whole server at boot — the archive is an accessory to the
// cockpit, not a dependency of it.
let archiveDb: ArchiveDb | undefined;
try {
  archiveDb = new ArchiveDb(join(config.dataDir, 'archive.sqlite'));
} catch (err) {
  console.error('[archive] failed to open archive.sqlite — archiving disabled', err);
}
const archiver = archiveDb
  ? new Archiver({
      // Only this machine's chats. A remote host archives its own; its archive
      // and search index stay there, per the host-scoping rule.
      isLocalPane: (paneId) => transcriptIsLocal(db, paneId),
      archive: archiveDb,
      archiveDir: join(config.dataDir, 'archive'),
      claudeProjectsDir: projectsDir(),
      // Only the real install backfills the machine's whole transcript
      // history; a scratch instance on its own data dir archives only what
      // it runs. See config.ts isDefaultInstall for the measurement.
      ownsHostHistory: isDefaultInstall(config.dataDir),
      muxpadTranscriptsDir: join(config.dataDir, 'agent-transcripts'),
      db,
      events,
      // Re-clone settled mirrors so they share APFS blocks with their sources
      // again (archive/Reclone.ts). macOS only; MUXPAD_ARCHIVE_RECLONE=0 is
      // the off switch.
      reclone:
        process.platform === 'darwin' && process.env.MUXPAD_ARCHIVE_RECLONE !== '0'
          ? { logPath: join(config.dataDir, 'archive-reclone.log') }
          : false,
    })
  : undefined;

// The nav rail's second line. Subscribes to turn-end on the same bus the
// archiver uses and hands each finished turn to a rate-limited haiku one-shot
// (chat/headline.ts owns every decision about whether to spend a call).
// Unconditional, unlike the archiver: it has no store of its own to fail to
// open, and it degrades to "no second line" on every error by contract.
const headlines = new HeadlineWriter({ db, events, cache, dataDir: config.dataDir });

// Funnel manager for `POST /api/publish` — ensures the PUBLIC port (never
// the main UI port, which is unauthenticated) is funneled to the internet.
// MUXPAD_NO_FUNNEL=1 (isolated/test instances) swaps in an exec-free stub.
const funnel = config.funnelEnabled
  ? createTailscaleFunnel({ publicPort: config.publicPort })
  : localFunnel(config.publicPort, 'funnel disabled (MUXPAD_NO_FUNNEL=1)');

// The cron scheduler. Built BEFORE createApp (the routes need its store) but
// after the agentBridge, whose late-bound accessors it reads — every injection
// still goes through the ws layer's single `submitSend`, exactly like an HTTP
// send. Its tick doesn't start until `start()` below, after the ws layer is
// attached, so a fire can never race the registry into existence.
const cronScheduler = new CronScheduler({
  db,
  ptyd,
  cache,
  events,
  tabActivity,
  submitSend: (paneId, text) => agentBridge.submitSend(paneId, text),
  turnActive: (paneId) => agentBridge.turnActive(paneId),
  contextPct: (paneId) => agentBridge.contextPct(paneId),
  lastHumanSendAt: (paneId) => agentBridge.lastSendAt(paneId),
  slash: (paneId, cmd) => agentBridge.slash(paneId, cmd),
  blocked: (paneId) => agentBridge.blocked(paneId),
  notify: (title, body) => {
    void push.send({ title, body, url: '/', tag: 'cron' });
  },
  // Rotation handoff: summarize the pane whose window filled up, so the fresh
  // tab starts briefed instead of amnesiac. Swappable by design — a future
  // per-chat dossier replaces this one line.
  carryover: (paneId) => paneCarryover(db, paneId),
});

// Hosted APPS (`muxpad app`): supervised `muxpad serve` panes in a hidden
// workspace, so a long-running local web server stops costing a permanent tab.
// The registry only creates/destroys the pane; keeping it ALIVE is the serve
// supervisor's job below, which is why there is no second process supervisor
// here — one dying with the main server would take every app down on deploy.
// Voice mode. The server's ONLY job in a call is the SDP offer→answer relay at
// session start (the audio is browser↔OpenAI, peer to peer) — plus every cost
// control, because this is the first feature muxpad has that bills by wall
// clock and the first endpoint that can spend the user's money. See
// voice/VoiceSessionManager.ts for the caps and why each one exists.
//
// Built unconditionally, even with no key: the manager then reports itself
// unconfigured and refuses with 503, which the UI can render. The key is read
// here, at the one call site that needs it, and closed over by the transport —
// it is never put on `config` and never logged.
const voiceKey = voiceApiKey();
const voiceGlossary = glossaryCache(db, config.dataDir);
const voiceTransport = voiceKey ? openAiVoiceTransport(voiceKey) : null;
const voice = new VoiceSessionManager({
  globals: new GlobalsStore(db),
  ...(voiceTransport
    ? { exchange: voiceTransport.exchange, closeRemote: voiceTransport.close }
    : {}),
  // The same glossary the headline writer uses, behind the same cache. A live
  // voice model mishears "muxpad" as "Max pad" for exactly the reason iOS
  // dictation does, so it gets the install's own list of names rather than a
  // second one that can drift out of sync with it.
  instructions: glossaryInstructions(voiceGlossary),
  paneExists: (id) => paneStore.getById(id) !== undefined,
  voice: config.voice.voice,
  sessionTtlMs: config.voice.sessionTtlMs,
  dailyCapMinutes: config.voice.dailyCapMinutes,
});
// A deleted pane can't hang up, so close its call immediately — no grace, there
// is nothing to reconnect to. (The softer case, a chat socket merely dropping,
// comes through `onChatPresence` on the ws layer below.)
events.subscribe((e) => {
  if (e.type === 'pane.removed') voice.notePaneRemoved(e.pane_id);
});

const appRegistry = createAppRegistry({ db, ptyd, events });
// Late-bound so the status probe can read the supervisor's give-up ledger:
// the supervisor is constructed after the ws layer, and the probe is needed
// before it, by createApp.
let serveSupervisorRef: { gaveUp(paneId: string): boolean } | null = null;
const appStatus = createAppStatusProbe({
  db,
  ptyd,
  gaveUp: (paneId) => serveSupervisorRef?.gaveUp(paneId) ?? false,
});

// muxpad's OWN public tunnel — an app like any other (`muxpad tunnel --port
// <public port>` in a hidden pane), so ptyd owns it and it survives every
// deploy. See tunnel/TunnelApp.ts for the whole argument; the only thing wired
// here is the policy inputs it cannot discover for itself.
//
// MUXPAD_PUBLIC_BASE_URL is passed straight through because it does not merely
// OUTRANK the tunnel, it cancels it: a real domain means there is nothing for a
// quick tunnel to do, and running one anyway would hold a second public door
// open forever for no reason.
// Re-read on every call, not cached: `muxpad tunnel setup` writes this file
// while the server is running, and the whole promise of that command is that it
// takes effect without a restart.
const ensureTunnel = (opts?: { start?: boolean }) =>
  ensureTunnelApp({
    db,
    registry: appRegistry,
    publicPort: config.publicPort,
    namedTunnel: readNamedTunnel(config.dataDir),
    ...(config.publicBaseUrl ? { configuredBaseUrl: config.publicBaseUrl } : {}),
    ...(opts?.start !== undefined ? { start: opts.start } : {}),
  });

// Resolved once at boot, prompt-free (reverse DNS on the 100.64/10 address —
// see tailnet-hostname.ts). Cached because it does not change while the process
// lives, and because the browser view is read on every poll.
let cachedTailnetHost: string | null = null;
void tailnetHostname()
  .then((h) => {
    cachedTailnetHost = h;
    if (h) console.log(`[browser] viewer links will use https://${h}`);
    else console.log('[browser] no tailnet name — viewer links will be loopback only');
  })
  .catch(() => {});

const app = createApp({
  // The one deliberately cross-host surface — see routes/search.ts. A server
  // capability for the user to look at, NOT something a host can reach.
  searchHosts: (q, opts) => hostLinks.searchHosts(q, opts),
  // What lets a REMOTE machine hold a timed connector approval: it signs the
  // action with a key this machine does not have. See routes/slack.ts.
  //
  // The merge dropped this one line while KEEPING both ends of it — the
  // `signOrigin` field on AppDeps, and the `mountPersonalFeatures` call that
  // forwards it. So `deps.signOrigin` was always undefined, `proof` was
  // always null, and a machine-bound timed approval could never be proved
  // from the machine it was bound to. Nothing failed; the proof was simply
  // absent, which reads as "not approved".
  signOrigin: (nodeId, callId, action, payload) =>
    hostLinks.signOrigin(nodeId, callId, action, payload),
  // Pairing a machine takes effect at once: both link sets re-read the table
  // and dial (or drop) accordingly. Without this, `muxpad node add` would end
  // in "restart muxpad", which drops every runner's socket.
  onNodesChanged: () => {
    nodeLinks.sync();
    hostLinks.sync();
  },
  // The node-aware transport for pane lifecycle; `ptyd` below stays the
  // local socket client for the pty-proxy paths. See server.ts on why both.
  paneOps: paneRouter,
  db,
  ptyd,
  cache,
  dataDir: config.dataDir,
  browserTailnetHost: () => cachedTailnetHost,
  selfUrl: `http://127.0.0.1:${config.port}`,
  events,
  agentBridge,
  tabActivity,
  push,
  presence,
  cronScheduler,
  ...(archiveDb ? { archive: archiveDb } : {}),
  publish: {
    funnel,
    publicPort: config.publicPort,
    ...(config.publicBaseUrl ? { publicBaseUrl: config.publicBaseUrl } : {}),
    // THE ONE PLACE the no-exec tailnet lookup is wired. It answers the same
    // question as `tailscale status --json` — this machine's ts.net name — by
    // reverse-resolving its own 100.64/10 address through MagicDNS, so it costs
    // no exec and therefore no macOS "access data from other apps" prompt. That
    // matters here because Tailscale is a Mac App Store install: the only binary
    // lives in the sandboxed app bundle, and touching it always prompts.
    //
    // Behind `funnelEnabled` (MUXPAD_NO_FUNNEL=1 turns it off) for the same
    // reason `funnel` is: the url this produces is a FUNNEL url, meaningless on
    // an instance that has no funnel.
    ...(config.funnelEnabled ? { tailnetHostname } : {}),
    tunnel: { ensure: ensureTunnel },
  },
  apps: { registry: appRegistry, status: appStatus },
  voice,
  // A folder change drops a chat's queue; give back any worker report in it.
  onQueueDropped: (ids) => reportDelivery.noteQueueDropped(ids),
});

// Static asset serving (CSS, JS, fonts, images) from the built web bundle,
// plus the SPA fallback. Caching/compression policy lives in static-assets.ts.
const here = dirname(fileURLToPath(import.meta.url));
mountStaticWeb(app, join(here, '..', '..', 'web', 'dist'));

const server = serve({ fetch: app.fetch, port: config.port, hostname: config.host }, (info) => {
  console.log(`muxpad listening on http://${info.address}:${info.port}`);
});

// The public artifact server: a SECOND listener that serves nothing but
// static files from <dataDir>/public (see public-server.ts). This — and only
// this — port is what Tailscale Funnel exposes to the internet. Loopback by
// default: the funnel proxies to 127.0.0.1, nothing else needs it.
const publicDir = join(config.dataDir, 'public');
mkdirSync(publicDir, { recursive: true });
// Expiry is read PER REQUEST, not snapshotted at boot: `publish --extend` has
// to take effect on the next click, not on the next restart.
const publicApp = createPublicApp(publicDir, {
  expiresAt: (segment) => expiryOf(config.dataDir, segment),
});
const publicServer = serve(
  { fetch: publicApp.fetch, port: config.publicPort, hostname: config.publicHost },
  (info) => {
    console.log(`muxpad public artifacts on http://${info.address}:${info.port}`);
  },
) as unknown as Server;
// The public listener is an accessory (like archiving): an isolated instance
// that overrode the main port but not MUXPAD_PUBLIC_PORT would otherwise
// crash on EADDRINUSE against a live daemon. Log and carry on — publish
// still works, the artifacts are just unservable from this instance.
publicServer.on('error', (err) => {
  console.error(`[public] listener failed (${String(err)}) — public serving disabled`);
});

// Team instance only, and only when MUXPAD_FEDERATION_HOST is set: unset
// (every solo install) binds nothing.
const federation = federationConfig();
const federationServer = federation
  ? startFederationListener(
      federation,
      createFederationApp({
        db,
        whois: tailscaledWhois(),
        routes: (app) => {
          mountFederationReads(db, cache)(app);
          mountFederationWrites(db, {
            // paneRouter, as POST /api/tabs gets it (server.ts `lifecycle`): a
            // workspace whose new chats go to another machine starts them there.
            bootstrap: { db, ptyd: paneRouter, cache, events },
          })(app);
        },
      }),
    )
  : null;

const httpServer = server as unknown as Server;
// Chat-runner turn-done / question frames don't ring BEL — push them here.
// Shared with the serve supervisor, which uses it to announce an app server
// it has given up restarting.
// The live-label resolver lets the notification TITLE name the pane that rang
// ("claude · muxpad"), not just its tab — the pty title/foreground command are
// runtime-only, so they have to come from the cache.
const notifyPane = createPaneNotifier(db, push, presence, (id) => ({
  title: cache.getTitle(id),
  fg: cache.getFg(id),
}));
const wsServer = attachWsServer({
  http: httpServer,
  db,
  // Runners on other machines fetch the attachments they are sent from here.
  dataDir: config.dataDir,
  ptyd,
  // The spawn inside the attach path must go to the pane's MACHINE; `ptyd`
  // above stays the local client for the pty socket. See ws.ts on why both.
  paneOps: paneRouter,
  hostLinks,
  cache,
  events,
  agentBridge,
  tabActivity,
  notifyPane,
  // A wall-clock-billed call must not outlive the chat view that started it.
  onChatPresence: (paneId, clients) => voice.noteChatPresence(paneId, clients),
  // The dead-runner sweep GAVE UP on a pane: end its sub-chat's lifecycle too.
  // The sweep is the only thing that knows a runner is gone for good rather
  // than for the moment — it has spent three respawns and a ptyd probe getting
  // there — and nothing consumed that verdict before this line.
  onRunnerDead: (paneId) => chatRetirer.onRunnerDead(paneId),
  // A worker stated its own result; the writer holds it for the round's close.
  onReportStated: (tabId, text) => spawnReports.state(tabId, text),
  // A runner came back idle: re-ask whether the job it was cut off mid-way
  // through is over. The settle armed by its death had no runner to decide
  // with, so without this the round stays open until the next restart.
  onRunnerIdle: (paneId) => chatRetirer.armIfIdleSubChat(paneId),
  // A send queue was thrown away unspent: give back any worker report that was
  // riding in it, so the delivery sweep tries again instead of counting it
  // delivered to a runner that never read it.
  onQueueDropped: (ids) => reportDelivery.noteQueueDropped(ids),
  // Resolve /browser/<profile>/ws to the host's loopback socket, so the viewer
  // stream rides muxpad's tailnet origin and its upgrade guard.
  browserViewerSocket: (pathname) => {
    const parsed = parseBrowserProxyPath(pathname);
    if (!parsed) return null;
    const state = listBrowserApps(db).find((b) => b.profile === parsed.profile);
    return state ? `${state.viewerUrl.replace(/^http/, 'ws')}/ws` : null;
  },
});

// Straggler prevention: retry pane kills that failed in transit, and (once
// ptyd supports listPanes) kill any live pty whose DB row is gone.
startPaneReaper({ db, ptyd: paneRouter, paneExists: (id) => paneStore.getById(id) !== null });
// …and the same job for attachment FILES, whose rows are removed by a cascade
// the application never sees. See attachment-reaper.ts.
startAttachmentReaper({ db, dataDir: config.dataDir });

// Supervision for `muxpad serve` panes. ws.ts's sweep only knows about agent
// panes, so before this an app server whose pty vanished (ptyd restart, reboot)
// stayed down forever — its pty is only created lazily on a terminal attach,
// which never happens for a pane the user watches through its web face.
// Same rails as the agent sweep (respawn-policy.ts); see serve-supervisor.ts.
const serveSupervisor = startServeSupervisor({
  db,
  ptyd,
  cache,
  events,
  notifyPane,
  onPtydConnected: (fn) => {
    ptyd.on('connected', fn);
    return () => {
      ptyd.off('connected', fn);
    };
  },
});
serveSupervisorRef = serveSupervisor;

// One-shot: adopt the pre-registry `muxpad serve` panes (Notes, Reader) into
// the app registry and free their tabs. Non-destructive and behind a globals
// marker — see apps/adopt-serve-panes.ts. Best-effort: a failure here must not
// stop the server booting.
try {
  // The registry (built above) owns "which workspace do apps live in", so
  // adoption borrows its resolver instead of re-implementing it.
  const adopted = adoptServePanes({ db, events, cache, containerId: appRegistry.containerId });
  for (const line of adopted.log) console.log(`[apps/adopt] ${line}`);
} catch (err) {
  console.error('[apps/adopt] one-time adoption failed (harmless; retried next boot)', err);
}

// Bring registered apps up: a boot pass (which honours autostart=0 by leaving
// those apps honestly stopped rather than enabled-but-paneless), then a slow
// repair interval plus a pass on every ptyd (re)connect. This only creates and
// destroys PANES — keeping a pty alive is the serve supervisor's job above.
const appReconciler = startAppReconciler({
  db,
  ptyd,
  events,
  registry: appRegistry,
  onPtydConnected: (fn) => {
    ptyd.on('connected', fn);
    return () => {
      ptyd.off('connected', fn);
    };
  },
});

// The tunnel, at boot. Two jobs, and NEITHER of them is "start it" — that is
// the reconciler's, via the app row's autostart, so `muxpad app stop tunnel`
// still means stopped after a deploy.
//
//   · POLICY: if MUXPAD_PUBLIC_BASE_URL has since been set, or cloudflared has
//     been uninstalled, or the public port moved, fix that now rather than at
//     the next publish.
//   · THE STALE NAME: the database may hold a hostname from a tunnel whose pane
//     is gone. Reads already refuse it (tunnelBaseUrl checks ownership), but a
//     row that lies is worth deleting.
//
// Best-effort and fire-and-forget: a tunnel that cannot be sorted out must not
// hold up the boot of everything else.
if (clearOrphanedTunnelBase(db)) {
  console.log('[tunnel] dropped a tunnel url whose pane is gone');
}
void ensureTunnel({ start: false })
  .then((r) => {
    if (r.state === 'disabled' && r.reason) console.log(`[tunnel] not running: ${r.reason}`);
  })
  .catch((err) => console.error('[tunnel] boot check failed', err));

// Browsers muxpad owns. Registered at boot, NOT started: a browser is ~200 MB
// and most boots are followed by nobody browsing at all, so the row exists (and
// so its card, its URL and its port are stable and knowable) while the process
// waits to be asked for.
//
// Best-effort, like the tunnel above. A machine with no Chrome installed is a
// configuration fact, not a reason to hold up a boot — and it is reported once
// here rather than as a 503 the first time somebody clicks something.
void (async () => {
  const chrome = findChrome();
  if (!chrome) {
    // Deliberately does not go looking in /Applications: a syscall into another
    // app's bundle raises a macOS permission dialog on the user's real screen.
    console.log(
      '[browser] no browser to own — run `npx playwright install chromium`, or set MUXPAD_CHROME_BIN',
    );
    return;
  }
  // Say WHICH browser and WHY, because "it picked something" is the state that
  // took an hour to debug the last time discovery guessed.
  console.log(`[browser] using ${chrome.path} (${chrome.source})`);
  for (const profile of DEFAULT_BROWSER_PROFILES) {
    await ensureBrowserApp(profile, {
      db,
      dataDir: config.dataDir,
      chromePath: chrome.path,
      hostEntry: browserHostEntry(),
      registry: appRegistry,
      cwd: config.dataDir,
      start: false,
      // Must match what the route passes, or the two disagree about the command
      // and each "repairs" it back — a browser restarted on every boot AND
      // every registration, losing the flag either way round.
      apiUrl: `http://127.0.0.1:${config.port}`,
    });
  }
})().catch((err) => console.error('[browser] boot registration failed', err));

// Session browsers whose tab is gone. Each one is a real Chrome — about 200 MB
// — and one per agent tab with nothing collecting them is the memory complaint
// this whole project started from, rebuilt out of its own parts.
//
// Swept on a timer rather than on tab.removed, because the interesting case is
// the one no event covers: a tab that went away while the server was down.
const REAP_EVERY_MS = 5 * 60 * 1000;
const reapSessionBrowsers = async () => {
  try {
    // ARCHIVED COUNTS AS GONE. A chat you have finished with is finished with,
    // and archiving is the ordinary way to say so — it is what the swipe does.
    // Counting a retired tab as live meant its browser, its profile directory,
    // its moments and its stills all survived forever: measured on this machine,
    // 45 archived chats holding 45 browsers and 418 MB, seven of them still
    // running Chrome.
    //
    // Reviving an archived chat is a message away, and a browser that comes back
    // starts warm from the shared jar — so nothing worth keeping is lost by
    // letting it go.
    const live = new Set(
      db
        .prepare('SELECT id FROM tabs WHERE retired_at IS NULL')
        .all()
        .map((r) => String((r as { id: string }).id)),
    );
    // An empty table is a real answer ONLY if the read worked; a throw lands in
    // the catch below and reaps nothing, which is the safe direction.
    const apps = new AppStore(db);
    for (const profile of sessionBrowsersToReap(listBrowserApps(db), live)) {
      // PER PROFILE, and this is a fix rather than a style. The try used to wrap
      // the whole loop, so the first profile that failed to delete aborted every
      // profile after it in that pass — and the thing that fails is a transient
      // race, so it fired often: 24 times in this log.
      try {
        await reapOne(apps, profile);
      } catch (err) {
        console.error(`[browser] reap of '${profile}' failed — will retry`, err);
      }
    }
  } catch (err) {
    console.error('[browser] reap failed', err);
  }
};

/** One profile, so a failure is contained to it. Throws; the caller logs. */
const reapOne = async (apps: AppStore, profile: string): Promise<void> => {
  {
    const row = apps.getBySlug(browserAppSlug(profile));
    if (!row) return;
    if (row.enabled) await appRegistry.stop(row.id);
    // AND THEN REMOVE IT. Stopping alone left the row behind disabled, and the
    // condition above used to skip disabled rows — so nothing ever looked at
    // them again. `muxpad app list` grew one permanent row per agent session
    // ever opened, ninety-nine of them, each still holding a port out of a
    // hundred-port space and a profile directory on disk.
    //
    // A tab id is never reissued, so this session cannot come back and wants
    // none of it. The name is checked before anything is deleted, because the
    // adjacent directory holds every login on the machine.
    if (!isDisposableSessionProfile(profile)) return;
    // THE DIRECTORY FIRST, THE ROW SECOND, and the order is the whole bug.
    // It was the other way round: the row was deleted and then the rm threw
    // ENOTEMPTY, which left a directory with no row — and the sweep is driven
    // BY the rows, so nothing would ever look at it again. Measured before
    // this change: 48 profile directories against 28 rows, 42 of them
    // unreachable, 147 MB. Deleting the row last makes a failure a RETRY: the
    // row survives, the next sweep tries again, and the directory cannot be
    // stranded.
    //
    // maxRetries because the failure is a race, not a corruption: Chrome is
    // still writing into the profile it is being evicted from, so files
    // reappear between readdir and rmdir. Node's rm retries exactly this.
    await rm(browserProfileDir(config.dataDir, profile), {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 200,
    });
    apps.delete(row.id);
    new BrowserEvents(db).clear(profile);
    new BrowserOwner(db).clear(profile);
    new BrowserWheel(db).clear(profile);
    new BrowserAttention(db).clear(profile);
    clearBrowserShots(config.dataDir, profile);
    console.log(`[browser] reaped '${profile}' — its tab is gone`);
  }
};

/**
 * …AND THE ONES ALREADY STRANDED, which no row names.
 *
 * The sweep above walks APP ROWS, so a directory whose row is gone is invisible
 * to it forever. The bug that made them is fixed (the row is deleted last now),
 * but the ones it already made are still on disk: 42 of 48 directories, 147 MB,
 * with nothing left pointing at them.
 *
 * Driven by the DIRECTORY listing rather than the rows, which is the only way
 * to see them — the same reason the attachment reaper walks its directory.
 * Every name goes through `isDisposableSessionProfile`, which is what stands
 * between this and `browser-profiles/default`: the directory holding every
 * login on the machine.
 */
const reapStrandedProfiles = async (): Promise<void> => {
  try {
    const root = join(config.dataDir, 'browser-profiles');
    let names: string[];
    try {
      names = await readdir(root);
    } catch {
      return; // no browsers have ever run here
    }
    const known = new Set(listBrowserApps(db).map((a) => a.profile));
    let freed = 0;
    // The decision is pure and tested (SessionReaper); only the rm is here.
    for (const name of strandedProfilesToRemove(names, known)) {
      try {
        await rm(join(root, name), {
          recursive: true,
          force: true,
          maxRetries: 5,
          retryDelay: 200,
        });
        freed++;
      } catch (err) {
        console.error(`[browser] stranded profile '${name}' not removed`, err);
      }
    }
    if (freed) console.log(`[browser] removed ${freed} stranded profile(s)`);
  } catch (err) {
    console.error('[browser] stranded sweep failed', err);
  }
};
// ─── AND STOP THE ONES NOBODY IS USING ──────────────────────────────────────
// The reap above answers "is your tab gone?". That is the right question for a
// DEAD session and the wrong one for memory: a browser whose tab is still open
// is immortal, however long nobody has touched it. Measured on this machine —
// two idle headless Chromes, one blank `chrome://newtab/` between them, 1.1 GB
// each after four hours; and in the screenshot that prompted this, 22.37 GB
// EACH, with macOS putting up "Your system has run out of application memory".
//
// Stopping an idle one costs nothing anybody notices, because the cold-start
// bargain is already the design — `ensureBrowserApp` starts a browser on the
// first CDP call and the route says so: "a small pause the first time something
// browses, instead of a browser for every session that never does". This simply
// makes that true for the SECOND time too.
//
// STOP, NOT REAP. The profile directory, the app row, the events and the stills
// all stay: the tab is alive and its browser will be back, warm, with its
// logins. Only the process goes.
//
// IDLENESS IS THE HOST'S ANSWER, not ours. Agent traffic rides one long-lived
// CDP socket, so the HTTP route that opened it sees a single request and nothing
// for the next hour — a server-side timestamp would call a browser being driven
// hard "idle" and pull Chrome out from under a running agent. The host counts
// attached sockets and reports `idleMs: 0` while any remain.
const BROWSER_IDLE_STOP_MS = 20 * 60 * 1000;
// How long the last viewer must be gone before a human's wheel is handed back
// on their behalf. Long enough to go and fetch a 2FA code and come back; short
// enough that a closed view stops blocking the agent for ten minutes.
const BROWSER_WHEEL_GRACE_MS = 90 * 1000;
const stopIdleBrowsers = async () => {
  // The parked-on-a-person set expires (SUMMONS_HOLD_MS) and follows pane
  // respawns; nothing else re-derives it between summonses, so this sweep does.
  try {
    cache.setAwaitingPerson(awaitingPanes(db));
  } catch (err) {
    console.error('[browser] awaiting-person sync failed', err);
  }
  try {
    for (const row of listBrowserApps(db)) {
      if (row.state !== 'running') continue;
      const url = row.viewerUrl;
      if (!url) continue;
      type IdleReport = { agents: number; viewers: number; idleMs: number };
      let idle: IdleReport | null = null;
      try {
        const res = await fetch(`${url}/idle`, { signal: AbortSignal.timeout(2_000) });
        if (!res.ok) continue;
        idle = (await res.json()) as IdleReport;
      } catch {
        // Unreachable or too old to know the route. SKIP — never stop a browser
        // on a failed read, which is the same safe direction the reap takes.
        continue;
      }
      // THE WHEEL FOLLOWS PRESENCE. This loop already knows how long the host
      // has had nobody attached, which is exactly the fact a stale human lease
      // needs — so release it here rather than inventing a second poll. See
      // BrowserWheel.releaseIfUnattended for why the grace exists and why only
      // a human's lease is released this way.
      if (idle.viewers === 0) {
        const wheel = new BrowserWheel(db);
        if (wheel.releaseIfUnattended(row.profile, idle.idleMs, BROWSER_WHEEL_GRACE_MS)) {
          console.log(
            `[browser] '${row.profile}' — wheel released: no viewer for ${Math.round(idle.idleMs / 1000)}s`,
          );
        }
      }
      if (
        !shouldStopIdleBrowser({
          report: idle,
          running: true,
          agentMayDrive: new BrowserWheel(db).canDrive(row.profile, 'agent'),
          awaitingPerson:
            liveSummonsAt(new BrowserEvents(db).list(row.profile), Date.now()) !== null,
          idleThresholdMs: BROWSER_IDLE_STOP_MS,
        })
      )
        continue;
      const appRow = new AppStore(db).getBySlug(row.slug);
      if (!appRow) continue;
      await appRegistry.stop(appRow.id);
      // AND IT GOES BACK TO THE LIGHT BROWSER. A session upgraded because one
      // site refused it does not need 1.3 GB tomorrow; being refused again
      // costs one upgrade and a reload. See BrowserTier.ts.
      clearTier(config.dataDir, row.profile);
      console.log(
        `[browser] stopped '${row.profile}' — idle ${Math.round(idle.idleMs / 60_000)}m, nobody attached`,
      );
    }
  } catch (err) {
    console.error('[browser] idle stop failed', err);
  }
};
// ─── AN APP THAT WENT UNREACHABLE SHOULD COME BACK ──────────────────────────
// `reconcile` heals exactly one failure — the pane ROW is gone — and runs only
// at boot and on a ptyd reconnect. An app whose row is alive while the process
// behind it is dead reads `unreachable` and nothing ever looks again, so it
// stays that way. Measured before this: 8 apps unreachable at once, three of
// them for days, and a request to a dead browser host hanging for 30s.
//
// Timid on purpose — the decision, the strike count and the attempt budget all
// live in apps/AppHeal.ts with the reasoning. The sweep below is plumbing: it
// observes, asks, restarts, and says so.
const appHeal = new AppHealTracker();
const healUnreachableApps = async () => {
  try {
    const apps = new AppStore(db).list();
    const live = new Set(apps.map((a) => a.id));
    // Drop records for apps that no longer exist, so the map cannot grow with
    // every app ever deleted.
    for (const id of appHeal.known()) if (!live.has(id)) appHeal.forget(id);
    const statuses = await appStatus.statusMany(apps);
    for (const app of statuses) {
      const rec = appHeal.noteState(app.id, app.state);
      if (
        !shouldHealApp({
          state: app.state,
          strikes: rec.strikes,
          attempts: rec.attempts,
          minStrikes: HEAL_MIN_STRIKES,
          maxAttempts: HEAL_MAX_ATTEMPTS,
        })
      ) {
        // Out of attempts and still down: say so ONCE, then leave it to a human.
        if (
          app.state === 'unreachable' &&
          rec.attempts >= HEAL_MAX_ATTEMPTS &&
          appHeal.announceGiveUp(app.id)
        ) {
          console.warn(
            `[apps] ${app.slug}: still unreachable after ${HEAL_MAX_ATTEMPTS} restarts — leaving it alone`,
          );
        }
        continue;
      }
      appHeal.noteAttempt(app.id);
      console.log(
        `[apps] ${app.slug}: unreachable for ${rec.strikes} checks — restarting (attempt ${rec.attempts + 1}/${HEAL_MAX_ATTEMPTS})`,
      );
      try {
        // stop() disables and tears the pane down; start() re-enables and
        // rebuilds it. The pair, rather than materialize(), because the pane
        // row still EXISTS here — that is the whole condition — and
        // materialize is a no-op when it does.
        await appRegistry.stop(app.id);
        await appRegistry.start(app.id);
        // A stale "unreachable" cached for the next 3s would make the Hosted
        // view show a failure for an app that is already coming back.
        appStatus.invalidate(app.id);
      } catch (err) {
        console.error(`[apps] ${app.slug}: restart failed`, err);
      }
    }
  } catch (err) {
    console.error('[apps] heal sweep failed', err);
  }
};
setInterval(() => void healUnreachableApps(), REAP_EVERY_MS).unref();

setInterval(() => void stopIdleBrowsers(), REAP_EVERY_MS).unref();

setInterval(() => void reapSessionBrowsers(), REAP_EVERY_MS).unref();
void reapSessionBrowsers();
// Same timer, after the row-driven pass: anything it orphaned this round is
// caught on the next one rather than waiting for a restart.
setInterval(() => void reapStrandedProfiles(), REAP_EVERY_MS).unref();
void reapStrandedProfiles();

// Durable schedules. The tick starts only now, with the ws layer attached and
// the runner registry live behind the bridge; its own 15s startup grace then
// keeps the first pass from firing before runners have re-registered after a
// restart (which would land as a wave of rejections + fail streaks).
cronScheduler.start();

// Session archiver: boot backfill sweep (background, throttled reads) +
// 15-min re-sweep + near-realtime triggers off the event bus (turn-done,
// sid changes). See docs/plans/2026-08-28-session-archive.md.
archiver?.start();
headlines.start();
/**
 * THE ANTI-YIELD GATE. "The main chat is too fragile — all it takes is the
 * harness deciding it's done and bam, work is halted."
 *
 * Constructed here rather than beside HeadlineWriter because it needs the
 * send road, which only exists once the socket server is attached. Its
 * completion is the same tool-free, account-pooled, haiku-class call the
 * headlines use, so it inherits the quota failover and costs the same.
 */
const yieldGate = new YieldGate({
  db,
  events,
  send: wsServer.submitSend,
  isOwner: (text) => !isMachineMessage(text),
  decide: async (prompt) => {
    const { accountCompletion } = await import('./claude-accounts/completion.js');
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), 30_000);
    try {
      let out = '';
      for await (const m of accountCompletion({
        prompt,
        options: {
          model: 'haiku',
          maxTurns: 1,
          settingSources: [],
          allowedTools: [],
          abortController: abort,
        },
      })) {
        if (m.type === 'result' && m.subtype === 'success') out = m.result;
      }
      return out;
    } finally {
      clearTimeout(timer);
    }
  },
});
yieldGate.start();
// The other half of the spawn card: the LABEL on a worker's card, generated from
// its first message. Subscribed here (the report half is driven by ChatRetirer's
// `onFinished` instead — see the class note for why the two differ).
spawnReports.start();
// And retry the children that retired in an EARLIER process with the attempt
// stamped and no summary to show for it. Nothing else can reach them: the
// in-process retry hangs off a turn ending, and none of their turns will ever
// end again. Bounded to the most recent few — see `recoverStuck`.
spawnReports.recoverStuck();

// THE JOIN's drain. The interval is the liveness guarantee — a batch held
// behind a worker whose runner died is only reachable from here, since the
// nudge that would have flushed it will never fire again (see
// BATCH_MAX_HOLD_MS). The immediate sweep catches a batch that was pending when
// this process's predecessor went down: the queue is a column, not memory, so a
// restart mid-fan-out resumes instead of dropping it.
reportDelivery.start();
reportDelivery.sweep();

// AND A SCHEDULED JOB'S RESULT, into the chat its schedule names. Same shape
// and the same reason: the outbox is a column, so a result captured before
// this process's predecessor went down is still there to hand over. The
// immediate sweep is what makes a restart between capture and delivery
// invisible rather than lossy.
const cronResults = new ResultDelivery({
  db,
  store: cronScheduler.store,
  submitSend: (paneId, text) => agentBridge.submitSend(paneId, text),
});
cronResults.start();
cronResults.sweep();

// One-time repair of headlines written before the shape check existed — the
// generation that answered the conversation ("I'm not familiar with muxpad —
// is that an internal tool…") instead of labelling it, and was then stored
// verbatim. Clearing puts the row back to "never summarised" so the next
// finished turn regenerates it; nothing is rewritten and no good line is
// touched. Marker-guarded, so it happens once. Best-effort: a failure here
// must not stop the server booting.
try {
  const swept = sweepImplausibleHeadlines(db);
  if (swept.cleared.length > 0) {
    console.log(
      `[headline] cleared ${swept.cleared.length} malformed headline(s) for regeneration`,
    );
  }
} catch (err) {
  console.error('[headline] one-time sweep failed (harmless; retried next boot)', err);
}

// The "resident pane" primitive is retired — muxpad no longer creates or
// guards a singleton agent pane. An always-there chat is now just a chat you
// PIN (see the living sidebar's pinned block). This one-time sweep hands any
// pane stranded in the old hidden system workspace back to a visible one, so
// nothing is orphaned; it never deletes a pane or its history. Best-effort:
// a failure here must not stop the server booting.
try {
  const released = releaseResidentPane({ db, events, cache });
  if (released.released) {
    console.log(
      `[resident] released the retired system workspace (${released.movedTabIds.length} tab(s) moved)`,
    );
  }
} catch (err) {
  console.error('[resident] one-time release failed (harmless; retried next boot)', err);
}

let shuttingDown = false;
const shutdown = async () => {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log('shutting down…');
  // Stop queueing archive work; in-flight copies finish or resume next boot
  // (offsets only advance past complete lines, so a cut mid-copy is safe).
  archiver?.stop();
  // Settle any live voice call FIRST, before anything slow: it is the only
  // thing shutting down here that keeps costing money after we're gone, and
  // getting its minutes onto the books is what stops the next boot from
  // charging the full session limit for it (see recoverOrphan).
  voice.dispose();
  // Stop the cron tick — anything it started now would be an orphan.
  cronScheduler.stop();
  // Stop respawning app servers — we're on our way out; anything we started
  // here would just be an orphan for the next boot's supervisor to adopt.
  serveSupervisor.stop();
  // Same for the app reconciler: a pass landing now would materialise panes
  // for a server that is going away.
  appReconciler.stop();
  // Close browser-facing WSes first so they don't see ptyd's `close` (which
  // is going to follow as we disconnect the control channel) as a PTY-exit.
  //
  // IMPORTANT: `wsServer.close()` uses `terminate()` (not `ws.close(1000)`)
  // on remaining clients, which surfaces as a 1006 abnormal close on the
  // browser. The client treats 1006 as transient (its reconnect path
  // re-attaches when the server comes back) rather than as a natural shell
  // exit. Do NOT "clean this up" to `close(1000)` — the client would
  // interpret 1000 as the shell having exited and DELETE the pane from the
  // layout. The asymmetry is load-bearing.
  await wsServer.close();
  federationServer?.closeAllConnections();
  federationServer?.close();
  // Disconnect from ptyd. CRITICALLY we do NOT call killAll — that is
  // precisely the point of the split. ptyd outlives the main server and
  // keeps PTYs warm across main-server restarts.
  await ptyd.close();
  // Force keep-alive HTTP sockets to drop so server.close()'s callback fires.
  publicServer.closeAllConnections();
  publicServer.close();
  httpServer.closeAllConnections();
  httpServer.close(() => process.exit(0));
  // Belt-and-suspenders: hard exit if anything still pins the loop after 5s.
  setTimeout(() => process.exit(0), 5000).unref();
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
