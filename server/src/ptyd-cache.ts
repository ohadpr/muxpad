import { EventEmitter } from 'node:events';
import type { AppUrl, PaneSpec, PaneStatus, Tab, Workspace } from '@muxpad/shared';
import { rollupStatus, tabTakesPanes } from '@muxpad/shared';
import type Database from 'better-sqlite3';
import { provisionError } from './pane-provision-state.js';
import type { PtydClient } from './ptyd-client/PtydClient.js';
import { AppUrlDetector } from './runtime/app-url-detector.js';
import type { AppUrlMarker } from './runtime/pty-scanner.js';
import { LOCAL_NODE_ID } from './store/NodeStore.js';
import { PaneStore } from './store/PaneStore.js';
import { TabStore } from './store/TabStore.js';
import {
  type ClockSnapshot,
  childAwaitingReturn,
  clockSnapshot,
  liveChildCount,
  liveChildTabs,
  resolveTabClock,
  tabLifecycle,
  tabLiveChildRows,
  unreturnedChildCount,
} from './tab-clock.js';
import { viewerCronFilter, viewerTabFilter } from './team/access.js';

/**
 * Per-pane decoration state cached on the main server from ptyd push events.
 *
 * Fields:
 *  - `cwd` / `fg` are read synchronously by HTTP handlers (workspace lists,
 *    cwd-inherit-from-sibling) — round-tripping to ptyd for every list call
 *    would add latency to a hot path.
 *  - `title` / `attention` are read synchronously by the tab GET handler
 *    (which decorates each pane row with title/foreground_cmd) and by the
 *    workspace list (which folds attention across every pane in every tab).
 *
 * The shape mirrors the legacy in-process `PaneManager.emitDecorations`
 * snapshot: cache the same fields the main server used to read directly
 * off the runtime, but now sourced from ptyd's `paneCwd` / `paneFg` /
 * `paneTitle` / `paneAttention` events plus the initial `flushCwds()` seed
 * on (re)connect.
 *
 * Cold start: `cwd` is seeded synchronously from `PaneStore.listCwds()`
 * (see `seedCwds` and the main entry's startup wiring). `title`,
 * `foreground_cmd` and `attention` are NOT in SQLite — they live only in
 * ptyd's memory — so they arrive on the ptyd `connected` handshake instead,
 * via the `flushDecorations` snapshot, alongside `flushCwds`.
 *
 * That snapshot is load-bearing, not a nicety, and this comment used to say
 * the opposite: it described the gap as "the window between HTTP start and
 * the first ptyd-event" and called it an acceptable trade. It was not a
 * window. ptyd's decoration bus fires only on CHANGE and its diff maps are
 * keyed by pane id in ptyd's own memory — not per subscriber — so a value
 * that does not move is never re-announced to a server that reconnected.
 * A pane parked in one foreground command read `foreground_cmd: null` for
 * the life of that command, and a pane whose bell was still ringing came
 * back from every restart reading `idle` instead of `blocked`.
 *
 * Future-me should still not "fix" any of this by seeding from SQLite: those
 * values aren't persisted there, and ptyd is the one thing that knows them.
 */
export interface PaneState {
  cwd?: string;
  fg?: string | null;
  title?: string | null;
  attention?: boolean;
  // True while the pane is actively producing output (foreground app
  // working). Computed HERE from ptyd's raw `paneActivity` ticks + a decay
  // timer (see markBusy / busyQuietMs) — ptyd ships only the raw ticks so this
  // policy is a server-only restart away. Read synchronously by the
  // tab/workspace list handlers to roll a "busy" flag up to each tab.
  busy?: boolean;
  appUrls?: AppUrl[];
}

/**
 * Listens to PtydClient events and maintains a per-pane snapshot. Emits a
 * single 'paneChange' event after any field mutates so consumers (the main
 * server's `emitPaneUpdated` helper) can rebuild the decorated pane row in
 * one place.
 *
 * Lifecycle:
 *  - `paneCwd` / `paneFg` / `paneTitle` / `paneAttention` → upsert field,
 *    fire 'paneChange'.
 *  - `paneExit` → drop the entry entirely (no event — consumer will get a
 *    matching `pane.removed` from the route layer or react to `paneExit`
 *    on the client directly).
 *  - `connected` → snapshot every live runtime via `flushCwds()` +
 *    `flushDecorations()`, AND wash out every pane ptyd does not have. The
 *    second half is not symmetry for its own sake: after a ptyd restart no
 *    `paneExit` is ever delivered (ptyd was the thing that died), so a pane's
 *    decorations would otherwise stand unchallenged forever — see the prune's
 *    comment in the handler.
 */
export class PtydCache extends EventEmitter {
  private state = new Map<string, PaneState>();
  // Non-null only while a `connected`-driven `flushCwds()` is inflight.
  // The paneCwd handler appends to it during that window; the connected
  // handler reads it after the snapshot resolves to skip ids that got a
  // fresher event mid-flight. Outside the window the field is null and
  // the paneCwd handler's `?.add` is a no-op — so the set never grows
  // beyond a single inflight flushCwds.
  private cwdEventRacers: Set<string> | null = null;
  // The same idea as `cwdEventRacers`, for the decoration snapshot, but keyed
  // per FIELD: title/fg/attention move independently, and a `paneFg` landing
  // mid-flight says nothing about whether the snapshot's `title` is stale.
  // Non-null only while a `connected`-driven `flushDecorations()` is inflight.
  private decoEventRacers: Map<string, Set<'title' | 'fg' | 'attention'>> | null = null;
  // Ids whose pane EXITED while a `connected` snapshot was inflight. Both
  // snapshots are a picture ptyd took BEFORE the exit, so re-applying either
  // resurrects the entry — with the dead pane's decorations, and with the one
  // `paneExit` that would have removed it already spent. The result is a
  // permanent zombie: an entry no event will ever touch again, reading
  // `blocked` forever if the bell happened to be ringing.
  //
  // Same lifetime rule as the two racer collections above: non-null only
  // inside the inflight window, so nothing accumulates in steady state.
  private exitRacers: Set<string> | null = null;
  // Server-side app-url detection. ptyd ships raw URL sightings
  // (`paneUrlsSeen`); the detector classifies hosts + probes for a listener
  // and writes the confirmed list back into the cache. It lives here so this
  // logic is a server-only restart away — never a ptyd bounce.
  private readonly detector = new AppUrlDetector((paneId, urls) => {
    this.setAppUrls(paneId, urls);
  });
  // Per-pane decay timers for busy state. Armed/reset on each `paneActivity`
  // tick; on fire the pane goes idle. Cleared on pane removal so a pending
  // timer can't resurrect a deleted entry via update({busy:false}).
  private readonly busyTimers = new Map<string, ReturnType<typeof setTimeout>>();
  // First activity tick of the current spell, per pane, while still "warming
  // up" (not yet declared busy). Cleared once busy flips true, or when the
  // decay timer fires. See markBusy / busyWarmupMs.
  private readonly busyPending = new Map<string, number>();
  // Timestamp of the last user keystroke per pane (from proxyAttach's onInput).
  // Activity within busyInputGraceMs of this is treated as echo, not work.
  private readonly lastInputAt = new Map<string, number>();
  // Timestamp of the last activity tick that was NOT echo, per pane. Bounds how
  // long the user's own typing may keep an already-busy spell alive — see
  // markBusy's echo block.
  private readonly lastRealActivityAt = new Map<string, number>();
  // Panes with a headless (web-chat-driven) agent turn in flight. A chat turn
  // is a separate `claude -p` process writing the transcript FILE — it produces
  // zero PTY output, so the activity detector above never sees it. The ws chat
  // layer flips this on turn start/finish; isWorking() ORs it in, which is what
  // makes the tab/workspace spinners cover chat work like terminal work. Kept
  // OUTSIDE PaneState so PTY lifecycle (paneExit dropping the entry) can't
  // clear a turn that's still running.
  private readonly agentBusy = new Set<string>();
  // How many live BACKGROUND subagents each pane has, mirrored from the ws
  // layer's DURABLE server-owned roster (conn.subagents). A run_in_background
  // Task routinely outlives the turn that launched it, so a pane with an empty
  // turn and a non-empty roster is still working.
  //
  // This replaced a 15s decay timer poked by each out-of-turn subagent frame.
  // The timer over-reported by a designed 15s (the sidebar and the in-pane
  // roster disagreed by contract) and under-reported far worse: measured (P1,
  // 2026-08) a live background subagent parked in one tool call emits nothing
  // for 44s+, so the window expired under a running agent. The roster has real
  // launch and finish edges — no window can be right, so there is no window.
  private readonly subagentCounts = new Map<string, number>();
  /** Backgrounded shell commands still running per pane — see
   *  setBackgroundCount. Same role as subagentCounts: a status SOURCE. */
  private readonly backgroundCounts = new Map<string, number>();
  // Panes whose agent is BLOCKED on the user: a `question` frame is awaiting an
  // answer. Previously the question frame reached chat sockets and a push
  // notification and touched NOTHING else — so a chat parked on ask_user read
  // as plain idle in the nav, the single highest-value missing state. Kept here
  // (not in PaneState) for the same reason as agentBusy: pty lifecycle must not
  // be able to clear it.
  private readonly blocked = new Set<string>();
  /** Panes waiting on a person at their browser — see setAwaitingPerson. */
  private awaitingPerson: Set<string> = new Set();
  // Panes whose runner exhausted its automatic restarts (respawns.gaveUp) or
  // reported a fatal it can't come back from. Mirrored from the ws layer.
  private readonly dead = new Set<string>();
  // Panes owned by a connected agent runner. THE gate for the pty heuristic:
  // for these panes "working" is the runner registry and pty output is not a
  // status source at all (a `tail -f` in an agent pane's terminal face used to
  // spin forever, and a quietly-thinking agent read idle).
  private readonly runnerOwned = new Set<string>();
  private readonly busyQuietMs: number;
  private readonly busyWarmupMs: number;
  private readonly busyInputGraceMs: number;
  private readonly busyEchoSustainMs: number;

  /**
   * @param opts.busyQuietMs How long a pane may go without an activity tick
   *   before it's marked idle ("done / waiting"). This is the busy POLICY, and
   *   it lives here (not in ptyd) precisely so it can be tuned with a
   *   server-only restart. Must exceed ptyd's activity throttle AND the slowest
   *   steady output heartbeat we still want to read as busy — e.g. Claude's 1s
   *   elapsed-timer tick — so it doesn't flicker to idle mid-work. Default
   *   1500ms: clears the 1s tick with margin, ~1.5s lag before "ready" shows.
   * @param opts.busyWarmupMs How long output must be SUSTAINED before a pane is
   *   declared busy. Filters one-off bursts that aren't real work — chiefly the
   *   single redraw a foreground app emits when a tab is opened (the attach
   *   resizes the PTY → SIGWINCH → one repaint), but also quick commands that
   *   finish instantly. Genuine work (Claude thinking, a running build) streams
   *   well past this. Default 600ms.
   * @param opts.busyInputGraceMs After a user keystroke (noteInput), output
   *   within this window is treated as the echo of their typing — not the app
   *   working — and doesn't count toward busy. So typing into a pane (incl. a
   *   TUI that repaints its input on each key, like Claude's composer) doesn't
   *   light the spinner. A command's own output keeps streaming past the grace
   *   and still trips busy. Default 500ms.
   * @param opts.busyEchoSustainMs How long the user's TYPING alone may keep an
   *   already-busy pane busy, measured from the last non-echo tick. Activity
   *   ticks can't be attributed at this layer, so a pane that is streaming
   *   while you type looks identical to one that went quiet while you type.
   *   This bounds the ambiguity in the safe direction: the real case (typing a
   *   message at a working prompt) is seconds; beyond this the pane is allowed
   *   to decay. Default 10s.
   */
  constructor(
    opts: {
      busyQuietMs?: number;
      busyWarmupMs?: number;
      busyInputGraceMs?: number;
      busyEchoSustainMs?: number;
    } = {},
  ) {
    super();
    this.busyQuietMs = opts.busyQuietMs ?? 1500;
    this.busyWarmupMs = opts.busyWarmupMs ?? 600;
    this.busyInputGraceMs = opts.busyInputGraceMs ?? 500;
    this.busyEchoSustainMs = opts.busyEchoSustainMs ?? 10_000;
  }

  /**
   * Record that the user just typed into a pane. Activity ticks arriving within
   * busyInputGraceMs are then discounted as echo (see markBusy). Called by the
   * WS proxy on each OP_INPUT frame — server-side, so no ptyd involvement.
   */
  noteInput(id: string): void {
    this.lastInputAt.set(id, Date.now());
  }

  attach(client: PtydClient): void {
    client.on('paneCwd', (e: { id: string; cwd: string }) => {
      this.cwdEventRacers?.add(e.id);
      this.update(e.id, { cwd: e.cwd });
    });
    client.on('paneFg', (e: { id: string; cmd: string | null }) => {
      this.noteDecoRacer(e.id, 'fg');
      this.update(e.id, { fg: e.cmd });
    });
    client.on('paneTitle', (e: { id: string; title: string | null }) => {
      this.noteDecoRacer(e.id, 'title');
      this.update(e.id, { title: e.title });
    });
    client.on('paneAttention', (e: { id: string; attention: boolean }) => {
      this.noteDecoRacer(e.id, 'attention');
      this.update(e.id, { attention: e.attention });
    });
    client.on('paneActivity', (e: { id: string }) => {
      this.markBusy(e.id);
    });
    client.on('paneUrlsSeen', (e: { id: string; urls: string[]; markers: AppUrlMarker[] }) => {
      // Raw sightings from ptyd's scanner. Hand them to the detector, which
      // probes/classifies and calls back (its onAppUrls) into update() with
      // the confirmed list once it changes.
      this.detector.ingest(e.id, e.urls, e.markers);
    });
    client.on('paneExit', (e: { id: string }) => {
      // Drop the entry on exit so a respawned pane (same id) starts with a
      // clean slate. If the row still exists (delete is a separate
      // operation) the next ensurePane will surface fresh events to
      // repopulate the cache.
      this.clearBusyTimer(e.id);
      this.detector.forget(e.id);
      // Veto both connect snapshots for this id if one is inflight — see
      // {@link exitRacers}. No-op outside that window.
      this.exitRacers?.add(e.id);
      if (this.state.delete(e.id)) {
        this.emit('paneRemoved', e.id);
      }
    });
    client.on('connected', async () => {
      // Refresh cwds from the live ptyd snapshot. The cache is NOT cleared
      // on `disconnected` (other consumers still want the last-known cwd
      // while reconnect is in flight), and ptyd's `paneCwd` events only
      // fire on *change*. So on a clean reconnect we can't rely on events
      // alone to wash out stale values — we need to take a full snapshot.
      //
      // Race: between ptyd taking the snapshot and the response arriving
      // here, a `paneCwd` event may have already been broadcast with a
      // fresher value. We track ids that received paneCwd events during
      // the inflight window; for those ids the snapshot is stale and we
      // must NOT clobber the cache. For everyone else we overwrite (this
      // is the path that washes out pre-disconnect stale values).
      //
      // The racer set is scoped to this invocation — assigned to the
      // field for the paneCwd handler to populate, cleared in `finally`
      // so steady-state events don't accumulate ids forever.
      const racers = new Set<string>();
      this.cwdEventRacers = racers;
      const decoRacers = new Map<string, Set<'title' | 'fg' | 'attention'>>();
      this.decoEventRacers = decoRacers;
      const exited = new Set<string>();
      this.exitRacers = exited;
      try {
        // Both snapshots on the one connect, and both for the same reason:
        // ptyd's pushes fire only on CHANGE, so events alone cannot wash out a
        // stale value — or, for a server that has just started against a ptyd
        // that outlived it, supply one at all.
        //
        // `title` / `fg` / `attention` used to be left out of this, and the
        // file's own comment called that a small "boot window". It is not a
        // window: ptyd's diff maps are keyed by pane id in ptyd's memory, not
        // per subscriber, so a value that does not MOVE is never re-announced.
        // A pane parked in one foreground process kept `foreground_cmd: null`
        // for the life of that process, and a pane whose bell was still
        // ringing came back from a routine restart reading `idle` instead of
        // `blocked` — losing the status rail's × AND the sidebar's
        // "wants you now" promotion, silently, on every restart.
        // Each call is isolated. They are INDEPENDENT snapshots, and one of
        // them is newer than the other — a ptyd too old for
        // `flushDecorations` must not cost us the cwds, and the eager
        // evaluation inside a `Promise.allSettled([...])` array literal does
        // exactly that when the method is simply absent (it throws
        // synchronously, before allSettled ever runs). Caught by a unit test
        // whose fake client predates the method — which is precisely the
        // version skew this has to survive in the field.
        const snapshot = async <T>(fn: () => Promise<T>): Promise<T | null> => {
          try {
            return await fn();
          } catch {
            return null;
          }
        };
        const [cwds, decos] = await Promise.all([
          snapshot(() => client.flushCwds()),
          snapshot(() => client.flushDecorations()),
        ]);
        if (cwds) {
          for (const { id, cwd } of cwds) {
            if (racers.has(id) || exited.has(id)) continue;
            this.update(id, { cwd });
          }
        }
        if (decos) {
          const live = new Set(decos.map((d) => d.id));
          for (const { id, title, fg, attention } of decos) {
            if (exited.has(id)) continue;
            // Per-field, because the three move independently: a `paneFg`
            // that landed mid-flight makes the snapshot's `fg` stale and
            // says nothing about its `title`.
            const raced = decoRacers.get(id);
            this.update(id, {
              ...(raced?.has('title') ? {} : { title }),
              ...(raced?.has('fg') ? {} : { fg }),
              ...(raced?.has('attention') ? {} : { attention }),
            });
          }
          // …and now the panes ptyd does NOT have. The loop above only ever
          // WRITES ids ptyd currently knows, which leaves the opposite set —
          // ids this cache holds and ptyd has no opinion about — untouched
          // forever. Those are precisely the panes whose `paneExit` was never
          // delivered, because ptyd was the thing that died: after a ptyd
          // restart every pane is gone, and nothing has ever contradicted
          // their decorations. `busy` self-heals (its decay timer fires ~1.5s
          // later) but `attention` does not, and `attention` outranks
          // everything in getStatus and folds into decorateTab /
          // decorateWorkspace — so a pane whose bell was ringing when ptyd
          // died shows a red "wants you NOW" dot on its tab and its workspace
          // for the rest of that pane's life. Agent and serve panes heal on
          // respawn; a plain terminal pane is spawned LAZILY on browser
          // attach, so a terminal in a tab you don't open never heals at all.
          //
          // Runs only when the snapshot ANSWERED. On a ptyd too old for
          // flushDecorations `decos` is null, `live` would be empty, and this
          // would blank every pane in the cockpit — so the whole prune is
          // inside the `if (decos)`, which is the correct degradation.
          //
          // `cwd` deliberately survives: it is the one field seedCwds restores
          // from SQLite for a not-yet-spawned pane, and the last-known cwd is
          // still the right answer for a pane that is about to respawn.
          // `appUrls` also survives — the detector re-probes every 10s and
          // drops a dead listener on its own.
          //
          // "Absent from the snapshot" means absent when ptyd TOOK it, not
          // now. A pane that materialized after that moment announces its
          // first title/fg/attention while the snapshot travels — those land
          // in `decoRacers`, are fresher than anything here, and ptyd's diff
          // maps have recorded them, so they will never be re-sent. Blanking
          // them held a ringing bell at `idle` until it rang again. So the
          // racer veto is per field, exactly as in the loop above.
          for (const id of [...this.state.keys()]) {
            // A pane that exited mid-flight is legitimately absent from the
            // snapshot, and its entry is already gone; `update` would recreate
            // it for the same reason the deco loop would have.
            if (live.has(id) || exited.has(id)) continue;
            const s = this.state.get(id);
            if (!s) continue;
            const raced = decoRacers.get(id);
            const patch: PaneState = {};
            if (s.title !== undefined && !raced?.has('title')) patch.title = null;
            if (s.fg !== undefined && !raced?.has('fg')) patch.fg = null;
            if (s.attention && !raced?.has('attention')) patch.attention = false;
            if (s.busy) patch.busy = false;
            // The emptiness guard is load-bearing: `update` compares with
            // `!==`, so an unconditional `{busy: false}` on a pane whose busy
            // is `undefined` counts as a change and would fan a `pane.updated`
            // for every pane in the DB on every single reconnect.
            if (Object.keys(patch).length === 0) continue;
            this.clearBusyTimer(id);
            this.update(id, patch);
          }
        }
        // A ptyd too old for flushDecorations rejects with `unknown method`,
        // which lands here as a settled rejection and is simply the behaviour
        // that existed before this call — no snapshot, fields fill in from
        // events. Version skew is normal (a ptyd bounce kills every pane, so
        // it waits for the user's moment); it must never be an error.
      } catch {
        // ignore — cache will fill in via push events
      } finally {
        if (this.cwdEventRacers === racers) this.cwdEventRacers = null;
        if (this.decoEventRacers === decoRacers) this.decoEventRacers = null;
        if (this.exitRacers === exited) this.exitRacers = null;
      }
    });
  }

  /** Record that a decoration event for `id`.`field` landed while a
   *  `flushDecorations()` snapshot was inflight — see {@link decoEventRacers}.
   *  Outside that window the map is null and this is a no-op, so the racer
   *  state can never outlive a single connect. */
  private noteDecoRacer(id: string, field: 'title' | 'fg' | 'attention'): void {
    const racers = this.decoEventRacers;
    if (!racers) return;
    const set = racers.get(id);
    if (set) set.add(field);
    else racers.set(id, new Set([field]));
  }

  /**
   * Fold a raw activity tick into busy state. Two gates:
   *  - WARMUP: don't declare busy on the first tick — wait until output has
   *    been sustained for busyWarmupMs. A one-off burst (the redraw a tab emits
   *    when opened, a quick command) never crosses it, so it doesn't blip the
   *    spinner; real work streams well past it.
   *  - DECAY: once busy, stay busy until busyQuietMs of silence.
   * update() only emits paneChange on the actual false→true / true→false edge,
   * so sustained output doesn't spam consumers.
   */
  private markBusy(id: string): void {
    const now = Date.now();
    // Echo of the user's own typing isn't "busy work": activity within
    // busyInputGraceMs of their last keystroke must not accumulate warmup, so a
    // TUI repainting its composer on every key doesn't light the spinner.
    //
    // But echo must not SHORT-CIRCUIT. This used to `return` before the decay
    // block below, so typing into an ALREADY-BUSY pane at sub-grace intervals
    // starved the re-arm: busy expired busyQuietMs later while the app was
    // plainly still streaming, and the spinner went dark mid-work purely
    // because the user was typing. Echo suppresses the RISE; it may also SUSTAIN
    // a spell that is already running.
    //
    // "Sustain" is bounded, though, and the bound matters. Ticks are
    // indistinguishable at this layer — we only know one landed near a
    // keystroke — so if echo could extend indefinitely, typing steadily into a
    // pane that had gone quiet would hold it `working` forever. The extension
    // is therefore capped at busyEchoSustainMs past the last NON-echo tick:
    // long enough to cover the real case (composing a message while the app
    // streams, seconds), far short of "typing keeps it lit all afternoon".
    const alreadyBusy = this.state.get(id)?.busy === true;
    const isEcho = now - (this.lastInputAt.get(id) ?? 0) < this.busyInputGraceMs;
    if (isEcho && !alreadyBusy) return;
    if (isEcho) {
      const lastReal = this.lastRealActivityAt.get(id) ?? 0;
      if (now - lastReal > this.busyEchoSustainMs) return;
    } else {
      this.lastRealActivityAt.set(id, now);
    }
    if (!alreadyBusy) {
      const firstAt = this.busyPending.get(id);
      if (firstAt === undefined) {
        // First tick of a new spell — start warming up, don't show busy yet.
        this.busyPending.set(id, now);
      } else if (now - firstAt >= this.busyWarmupMs) {
        // Output has persisted past the warmup window → it's real work.
        this.busyPending.delete(id);
        this.update(id, { busy: true });
      }
      // else: still within the warmup window — keep waiting for more ticks.
    }
    // (re)arm the decay timer: on fire, drop busy AND abandon any warmup in
    // progress (the spell ended before it qualified).
    const existing = this.busyTimers.get(id);
    if (existing) clearTimeout(existing);
    const t = setTimeout(() => {
      this.busyTimers.delete(id);
      this.busyPending.delete(id);
      // Only emit the idle transition if we actually went busy — a warmup that
      // never qualified (a transient burst) must leave no trace, not flip an
      // undefined busy to false (which would fan a needless pane.updated).
      if (this.state.get(id)?.busy === true) this.update(id, { busy: false });
    }, this.busyQuietMs);
    // Don't let a pending decay timer keep the process alive.
    t.unref?.();
    this.busyTimers.set(id, t);
  }

  /** Cancel a pane's decay/warmup state (on removal) so nothing fires post-delete. */
  private clearBusyTimer(id: string): void {
    const t = this.busyTimers.get(id);
    if (t) {
      clearTimeout(t);
      this.busyTimers.delete(id);
    }
    this.busyPending.delete(id);
    this.lastInputAt.delete(id);
    this.lastRealActivityAt.delete(id);
  }

  private update(id: string, patch: PaneState): void {
    const prev = this.state.get(id) ?? {};
    const next: PaneState = { ...prev };
    let changed = false;
    for (const k of Object.keys(patch) as (keyof PaneState)[]) {
      const v = patch[k];
      if (prev[k] !== v) {
        // The cast is necessary because each field has its own type; the
        // Object.keys loop loses that fidelity for the compiler.
        (next as Record<string, unknown>)[k] = v;
        changed = true;
      }
    }
    if (!changed) return;
    this.state.set(id, next);
    this.emit('paneChange', id);
  }

  /**
   * Pre-populate cwd for known panes before ptyd's `connected` → `flushCwds()`
   * has had a chance to fire. The main server calls this on startup with
   * the last-known cwd persisted in SQLite so cwd-dependent handlers don't
   * see null during the (small but real) window between HTTP-start and the
   * first ptyd reply. Entries for ids already in the cache are skipped —
   * a real event from ptyd is always more trustworthy than the stale seed.
   */
  seedCwds(entries: Array<{ id: string; cwd: string }>): void {
    for (const { id, cwd } of entries) {
      if (this.state.has(id)) continue;
      this.state.set(id, { cwd });
    }
  }

  /** Synchronous read — returns null when ptyd hasn't reported a cwd yet. */
  getCwd(id: string): string | null {
    return this.state.get(id)?.cwd ?? null;
  }

  /** Synchronous read — null when fg hasn't resolved or pane has no fg. */
  getFg(id: string): string | null {
    const s = this.state.get(id);
    if (!s || s.fg === undefined) return null;
    return s.fg;
  }

  /** Synchronous read — null when ptyd hasn't reported a title yet. */
  getTitle(id: string): string | null {
    const s = this.state.get(id);
    if (!s || s.title === undefined) return null;
    return s.title;
  }

  /** Synchronous read — false when ptyd hasn't reported attention. */
  getAttention(id: string): boolean {
    return this.state.get(id)?.attention ?? false;
  }

  /**
   * Is this pane working? A thin read of {@link getStatus}, kept as a NAME
   * rather than a second concept: callers that only care about the one state
   * say so, and there is still exactly one place that decides what `working`
   * means.
   *
   * The wire field `busy` that used to shadow this is gone — see
   * PaneStatusSchema. It was a deprecated alias for one release, and the
   * release has shipped.
   */
  isWorking(id: string): boolean {
    return this.getStatus(id, false) === 'working';
  }

  /**
   * The pane's ONE status (see PaneStatus). Precedence, highest first:
   *
   *   blocked  a question awaits the user, a browser summons is outstanding,
   *            or a BEL rang. Those only — a runner that gave up is `dead`,
   *            two lines down.
   *   working  a turn is in flight, OR the durable subagent roster is non-empty,
   *            OR a backgrounded shell command is still running, OR — only for
   *            a pane with NO runner — the pty output heuristic
   *   dead     the runner gave up (outranks ready: a crash must not be masked
   *            by an unread turn)
   *   ready    `unread` (passed in; it lives on the DB row, not here)
   *   idle     otherwise
   *
   * The pty heuristic is gated to RUNNER-LESS panes on purpose. For a
   * runner-owned pane the registry is authoritative and pty output is noise:
   * the runner's own terminal log makes it "busy" while it idles, and a
   * silently-thinking agent produces no output at all. Every other consumer in
   * the codebase already says not to trust `busy` for turn state — this makes
   * the sidebar agree with them.
   */
  getStatus(id: string, unread: boolean): PaneStatus {
    if (
      this.blocked.has(id) ||
      this.awaitingPerson.has(id) ||
      (this.state.get(id)?.attention ?? false)
    )
      return 'blocked';
    // ── A BACKGROUNDED COMMAND IS WORK TOO ──────────────────────────────
    //
    // It counts for exactly the reason a subagent roster does, and the owner
    // put it plainly: "an agent could also have 2 sub chats doing something
    // for hours while it's technically available but we still show it as busy
    // in the sidebar." A Bash call the agent left running is the same claim
    // about the same question — is anything happening in this chat.
    //
    // The server already believed this everywhere else: tab-retire refuses to
    // retire a chat while `backgroundLive` is non-zero, so one half of the
    // server called it live work while the half that draws the rail did not
    // ask. The chat's own status bar showed a chip and the row beside it read
    // idle.
    const runnerWorking =
      this.agentBusy.has(id) ||
      (this.subagentCounts.get(id) ?? 0) > 0 ||
      (this.backgroundCounts.get(id) ?? 0) > 0;
    const ptyWorking = !this.runnerOwned.has(id) && (this.state.get(id)?.busy ?? false);
    if (runnerWorking || ptyWorking) return 'working';
    if (this.dead.has(id)) return 'dead';
    if (unread) return 'ready';
    return 'idle';
  }

  /**
   * The panes whose agent has summoned a person to its browser and is waiting
   * for them — see browser/AwaitingPerson.ts.
   *
   * `blocked`, not a sixth status: it is the same fact as an open question —
   * this chat cannot move until you do something — and the rail already knows
   * how to say that. Kept in its OWN set rather than folded into `blocked`,
   * because the two are cleared by different events: answering a question must
   * not lower a summons, and handing a browser back must not dismiss a
   * question.
   *
   * Replaced WHOLESALE. The waiting set is derived from the browser event log,
   * which is the source of truth, so the caller recomputes it and hands over
   * the answer; only the panes that changed are announced.
   */
  setAwaitingPerson(ids: ReadonlySet<string>): void {
    const touched = new Set<string>();
    for (const id of this.awaitingPerson) if (!ids.has(id)) touched.add(id);
    for (const id of ids) if (!this.awaitingPerson.has(id)) touched.add(id);
    if (touched.size === 0) return;
    const before = new Map([...touched].map((id) => [id, this.getStatus(id, false)]));
    this.awaitingPerson = new Set(ids);
    for (const id of touched)
      if (this.getStatus(id, false) !== before.get(id)) this.emit('paneChange', id);
  }

  /** The pane's agent is waiting on an answer (a `question` frame is open). */
  setBlocked(id: string, on: boolean): void {
    if (on === this.blocked.has(id)) return;
    const before = this.getStatus(id, false);
    if (on) this.blocked.add(id);
    else this.blocked.delete(id);
    if (this.getStatus(id, false) !== before) this.emit('paneChange', id);
  }

  /**
   * Has this pane's runner given up (automatic restarts exhausted)? The RAW
   * bit, not the rolled-up status — `getStatus` ranks `working` above `dead`,
   * so a corpse whose pty is still dribbling output reads as `working` there.
   * That precedence is right for the nav (a spinner is more informative than a
   * ×) but wrong for a caller deciding "is it worth sending to this pane",
   * which is exactly when the mask hurts most.
   */
  isDead(id: string): boolean {
    return this.dead.has(id);
  }

  /** The pane's runner gave up (automatic restarts exhausted). */
  setDead(id: string, on: boolean): void {
    if (on === this.dead.has(id)) return;
    const before = this.getStatus(id, false);
    if (on) this.dead.add(id);
    else this.dead.delete(id);
    if (this.getStatus(id, false) !== before) this.emit('paneChange', id);
  }

  /**
   * Register/unregister the pane as runner-owned. Flipping this can change the
   * pane's status on its own — a runner attaching disqualifies whatever pty
   * output was holding `working` — so it is edge-checked like the others.
   */
  setRunnerOwned(id: string, on: boolean): void {
    if (on === this.runnerOwned.has(id)) return;
    const before = this.getStatus(id, false);
    if (on) this.runnerOwned.add(id);
    else this.runnerOwned.delete(id);
    if (this.getStatus(id, false) !== before) this.emit('paneChange', id);
  }

  /** How many live background subagents this pane has (0 when none). Rendered
   *  as a count badge on the working glyph — a number, not a state. */
  getSubagentCount(id: string): number {
    return this.subagentCounts.get(id) ?? 0;
  }

  /**
   * Mirror the ws layer's durable subagent roster size onto the pane. Emits
   * 'paneChange' when the COUNT changes — the badge shows the number, so a
   * second subagent starting is a real visible change — but NOT when the runner
   * merely re-announces the same roster on its keepalive tick.
   */
  setSubagentCount(id: string, n: number): void {
    const prev = this.subagentCounts.get(id) ?? 0;
    if (prev === n) return;
    if (n > 0) this.subagentCounts.set(id, n);
    else this.subagentCounts.delete(id);
    this.emit('paneChange', id);
  }

  /** How many backgrounded shell commands this pane has still running. */
  getBackgroundCount(id: string): number {
    return this.backgroundCounts.get(id) ?? 0;
  }

  /**
   * Mirror the runner's live background-command count onto the pane.
   *
   * Edge-triggered on the COUNT, like the roster above: the runner re-sends
   * the same level set on every SDK level message, and a rail event per
   * message would be a churn feed.
   */
  setBackgroundCount(id: string, n: number): void {
    const prev = this.backgroundCounts.get(id) ?? 0;
    if (prev === n) return;
    if (n > 0) this.backgroundCounts.set(id, n);
    else this.backgroundCounts.delete(id);
    this.emit('paneChange', id);
  }

  /**
   * Mark a pane busy because a headless (web-chat-driven) agent turn started/
   * finished there. Emits 'paneChange' only when the EFFECTIVE busy value
   * flips (PTY-output busy may already hold it true), so consumers see the
   * same edge-triggered contract markBusy provides and a chat turn fans a
   * live `pane.updated` the moment it starts and ends.
   */
  setAgentBusy(id: string, on: boolean): void {
    if (on === this.agentBusy.has(id)) return;
    const before = this.getStatus(id, false);
    if (on) this.agentBusy.add(id);
    else this.agentBusy.delete(id);
    if (this.getStatus(id, false) !== before) this.emit('paneChange', id);
  }

  /** Synchronous read — empty array when no app urls have been reported. */
  getAppUrls(id: string): AppUrl[] {
    return this.state.get(id)?.appUrls ?? [];
  }

  /**
   * The confirmed app-url list for a pane. The detector's own callback is the
   * production writer; named and public (rather than an inline `update`) so
   * the write side is as visible as `setDead`/`setBlocked`, and so a test can
   * put the cache in the state a real detection produces without standing up
   * sockets and DNS.
   */
  setAppUrls(id: string, urls: AppUrl[]): void {
    this.update(id, { appUrls: urls });
  }

  /** Returns the full snapshot for the given pane, or undefined when unknown. */
  get(id: string): PaneState | undefined {
    return this.state.get(id);
  }

  /** Drop the entry for `id`. Used by route handlers on DELETE /api/panes/:id. */
  forget(id: string): void {
    this.clearBusyTimer(id);
    this.agentBusy.delete(id);
    this.subagentCounts.delete(id);
    this.backgroundCounts.delete(id);
    this.blocked.delete(id);
    this.dead.delete(id);
    this.runnerOwned.delete(id);
    this.detector.forget(id);
    if (this.state.delete(id)) {
      this.emit('paneRemoved', id);
    }
  }
}

/**
 * Decorate a stored pane row with its live runtime fields (title, foreground
 * command, attention/busy flags, detected app urls) from the cache. The single
 * place this composition lives: the tab GET, the pane-move endpoint, and the
 * ptyd→`pane.updated` forwarder all route through it, so a pane is described
 * identically however it's surfaced. EVERY `pane.updated` emitter routes
 * through this — a hand-built partial payload silently blanks `busy` on the
 * client and poisons the sidebar's change-dedup signature.
 */
/**
 * `{ node_name }` for a pane on another machine, `{}` for everything else.
 *
 * Returns an object to spread rather than a `string | undefined`, so a local
 * pane's payload does not grow a key at all — a `node_name: undefined` would
 * serialise away anyway, but it would also invite a client to test the key's
 * presence rather than its value.
 */
function remoteNodeName(
  db: Database.Database | undefined,
  nodeId?: string,
): { node_name?: string } {
  if (!db || !nodeId || nodeId === LOCAL_NODE_ID) return {};
  const row = db.prepare('SELECT name FROM nodes WHERE id = ?').get(nodeId) as
    | { name: string }
    | undefined;
  // A node row deleted from under a live pane: name it by id rather than
  // silently rendering as local, which is the one thing the chip exists to
  // prevent.
  return { node_name: row?.name ?? nodeId };
}

export function decoratePane(
  cache: PtydCache,
  pane: PaneSpec,
  /**
   * For the CHILD-CHAT half of `agents` (see below). Optional only so a caller
   * with no database — there are none in production — degrades to the harness
   * count instead of failing; every emitter passes it, because a payload that
   * left it out would publish a LOWER number than the one before it and the
   * client coalesces payloads onto the row it holds.
   */
  db?: Database.Database,
): PaneSpec {
  const liveChildren = db ? tabLiveChildRows(db, pane.tab_id, Date.now()) : [];
  const visibleChildren = db ? liveChildren.filter((r) => viewerTabFilter(db)(r.id)) : [];
  // Counted from the VISIBLE set for the same reason it is filtered at all: a
  // row that says "2 agents" about work the viewer cannot open is a number
  // with nothing behind it.
  const unreturnedChildren = visibleChildren.filter(childAwaitingReturn).length;
  const own = cache.getStatus(pane.id, pane.unread === true);
  // ── AND THE CHAT'S OWN STATUS BAR SAYS IT TOO ──────────────────────────
  //
  // Same rule as the tab row and the workspace rollup: a sub-chat that has not
  // reported is outstanding work, whatever this pane's process is doing right
  // now. Without it the one surface INSIDE the chat that could have said so
  // was the only one that didn't — you would see `idle` in the chat you were
  // standing in while its own drawer listed five workers mid-brief.
  //
  // Uses `childAwaitingReturn` rather than raw `liveChildren.length` so a
  // crashed, pinned-after-retirement, delivered-held-open, or unarchived child
  // does not pin the parent pane to `working` forever.
  //
  // Only `idle` is lifted. A pane that is already working, blocked, ready or
  // dead is saying something more specific about ITSELF, and rollupStatus's
  // precedence is not this function's to re-decide.
  const status: PaneStatus = own === 'idle' && unreturnedChildren > 0 ? 'working' : own;
  return {
    ...pane,
    // WHOSE MACHINE, in words, and only when it is not this one. See
    // PaneSpecSchema.node_name: absent IS the "it's local" signal, so the UI
    // needs no second fetch and a one-machine install sees nothing new.
    ...remoteNodeName(db, pane.node_id),
    title: cache.getTitle(pane.id),
    foreground_cmd: cache.getFg(pane.id),
    // `attention` keeps its ORIGINAL meaning — the raw BEL bit — deliberately.
    // The new `blocked` state is a superset (BEL ∪ an open question), and
    // widening this field would double-notify: attachAttentionPush
    // fires on its rising edge, and the ws layer already pushes explicitly when
    // a question arrives. Old clients keep exactly the behaviour they had.
    attention: cache.getAttention(pane.id),
    status,
    // Both kinds of parallel work, exactly as the tab row counts them (see
    // decorateTab): the harness roster in THIS pane, plus the chats spawned
    // under the tab it lives in. A chat's children are its work even though the
    // pointer that records them (`spawned_by`) names the tab and not the pane —
    // there is no pane-level spawn link to read, and no consumer sums this
    // field across a tab's panes (the tab and workspace rollups both go to the
    // cache and the clock index directly), so attributing them here cannot
    // double-count.
    // team-muxpad (review R1, V15): only the sub-chats this viewer may see.
    // `viewerTabFilter` is a no-op with no users, so a personal install
    // counts exactly what it counted before.
    agents: cache.getSubagentCount(pane.id) + visibleChildren.length,
    app_urls: cache.getAppUrls(pane.id),
    // Why this pane has no pty, when something refused to make one. Decorated
    // HERE, with every other runtime field, precisely because clients coalesce
    // pane payloads onto the row they hold: an emitter that left it out would
    // silently clear a live complaint on the next unrelated `pane.updated`.
    // Normally null, which is the "nothing is known to be wrong" case.
    provision_error: provisionError(pane.id),
  };
}

/**
 * The tab-level equivalent of {@link decoratePane}: fold the live status of
 * every pane in the tab (plus the tab's own manual unread mark) into the row.
 *
 * WHY THIS EXISTS. The tab LIST computed these fields inline while every
 * `tab.updated` / `tab.added` emitter shipped the raw TabStore row — no
 * `status`, no `agents`, no `attention`. Clients coalesce events onto their
 * cached row, so an absent field reads as undefined and BLANKS the sidebar's
 * status rail until the next 5s poll: rename a tab mid-turn and its spinner
 * vanished. Same invariant decoratePane already enforces for panes — EVERY
 * emitter routes through here.
 */
export function decorateTab(
  cache: PtydCache,
  db: Database.Database,
  tab: Tab,
  /** Pre-read manual-unread set, when the caller already has one for the
   *  whole workspace (the list path) — saves a query per row. */
  manualUnreadIds?: ReadonlySet<string>,
  /** Pre-read cron summary per tab, for the same reason (see cronsByTab). */
  cronsByTabId?: ReadonlyMap<string, TabCronSummary>,
  /** Pre-read clock inputs for EVERY tab AND the instant to resolve them at,
   *  for the same reason again — and because a row cannot be resolved from
   *  itself alone: whether its `spawned_by` parent still exists is what decides
   *  between a sub-chat and a root (see tab-clock.ts / TabStore.clockRows).
   *  The `now` rides along so one list is one snapshot (see ClockSnapshot). */
  clocks?: ClockSnapshot,
  /** Pre-read panes for EVERY tab in the workspace, keyed by tab id — the
   *  last per-row query on the list path, and the only one that scaled with
   *  the number of chats rather than the number of workspaces. See
   *  PaneStore.byTabForWorkspace. */
  panesByTabId?: ReadonlyMap<string, PaneSpec[]>,
): Tab {
  const tabs = new TabStore(db);
  const manualUnread = manualUnreadIds?.has(tab.id) ?? tabs.isUnread(tab.id);
  // The map is authoritative when it is given: a tab with no panes is absent
  // from it, which is an empty list and not a cache miss.
  const tabPanes = panesByTabId
    ? (panesByTabId.get(tab.id) ?? [])
    : new PaneStore(db).listByTab(tab.id);
  const attention = tabPanes.some((p) => cache.getAttention(p.id));
  const unread = manualUnread || tabPanes.some((p) => p.unread);
  // The tab's status is the highest-precedence status among its panes, and a
  // manual "mark unread" counts as a ready pane. One rollup primitive for every
  // level, so the tab strip and the sidebar can't drift apart.
  /**
   * ── A CHAT SPEAKS FOR THE WORK IT STARTED ──────────────────────────────
   *
   * Sub-chats are not rows on the rail — they live in the parent's own drawer
   * — so a chat whose own pane is idle while two sub-chats grind away showed
   * NOTHING anywhere on screen. Reported exactly that way: "the main chat
   * shows no activity but it has two active sub-chats".
   *
   * Only `working` and `blocked` climb. Those are the two states that mean
   * something is happening or something wants you, and neither has any other
   * way to reach the glance. `ready` deliberately does NOT: a finished child
   * reports back as a message, which already marks the parent unread, and a
   * ✓ that outlives the reading of that message is a mark nobody can clear.
   * `idle` and `dead` say nothing about the parent at all.
   *
   * Children are read from the SAME snapshot the row already has — the clock
   * index for parentage, the workspace's pane map for state — so this costs
   * no query on the list path. Sub-chats are created in their parent's
   * workspace (722 of them on this machine, none anywhere else), which is
   * what makes that map sufficient; the single-row path falls back to the
   * same two indexed reads `agents` already does.
   */
  // ROWS, not ids — `childAwaitingReturn` needs `has_rounds`/`owes_report` to
  // tell a worker that has not reported from one that merely has not retired.
  // Filtered by the viewer first (team, review R1/V15): a teammate's private
  // sub-chat must not light this row's status or its agent count for someone
  // who cannot see it. No-op with no users.
  const sees = viewerTabFilter(db);
  const childRows = (
    clocks
      ? liveChildTabs(clocks.index, tab.id, clocks.now, clocks.childrenOf)
          .map((id) => clocks.index.get(id))
          .filter((r): r is NonNullable<typeof r> => r !== undefined)
      : tabLiveChildRows(db, tab.id, Date.now())
  ).filter((r) => sees(r.id));
  const childTabs = childRows.map((r) => r.id);
  const childWork: PaneStatus[] = [];
  // ONE query for every child, or none at all — not `listByTab` per child.
  // See PaneStore.byTabs: the list path has the workspace map already, and
  // the single-row path is an event handler that fires whenever anything
  // moves, which is the worst place to put a round trip per sub-chat.
  const childPanesByTab =
    panesByTabId ?? (childTabs.length ? new PaneStore(db).byTabs(childTabs) : null);
  let hasUnreturnedChild = false;
  for (const child of childRows) {
    const childId = child.id;
    if (childAwaitingReturn(child)) hasUnreturnedChild = true;
    // …AND THE ONE THAT STOPPED TO ASK YOU SOMETHING. A worker ends its turn
    // with a question, so its pane is `ready` and nothing about its STATE
    // says it is stuck — the fact lives on the tab, as `spawn_report_state`.
    // Without this the signal reaches only the drawer, which you have to open
    // to read, and a sub-chat is not a row anywhere else.
    //
    // ── ONLY WHILE NOBODY HAS BEEN TOLD ──────────────────────────────────
    // `awaiting` is detected by reading the worker's last message
    // (chat/awaiting.ts), DELIBERATELY generously: "let me know", "your call",
    // and even "nothing implemented" all count, because an investigation that
    // recommends and then says it changed nothing has handed the decision
    // back. That is right for the drawer's label and wrong as a permanent
    // claim on a person's attention, because of WHEN it lands: retirement
    // happens at turn-end and the report is written up to thirty seconds
    // later, so a worker retires `delivered` and is THEN flagged `awaiting`.
    // Nothing ever revisits it — `clearSpawnReport` only runs when work
    // RESUMES, and a finished worker never resumes.
    //
    // Measured on the live cockpit: four sub-chats, one of them eight hours
    // old, each retired `delivered` with a written report, each still pushing
    // `blocked` onto its parent's row. Reported as "a sub chat that thinks
    // it's waiting for user action but it's not".
    //
    // So the claim expires when the report is DELIVERED. At that moment the
    // question has a reader — the parent, whose own instructions are to
    // review the report and send the worker back — and the row stops asking
    // for a human. The drawer still says `awaiting`, which stays true: it did
    // hand a decision back. What it no longer does is demand attention
    // forever for a job that landed.
    if (child.spawn_report_state === 'awaiting' && child.owes_report) childWork.push('blocked');
    const childPanes = childPanesByTab?.get(childId) ?? [];
    for (const p of childPanes) {
      const s = cache.getStatus(p.id, p.unread === true);
      if (s === 'working' || s === 'blocked') childWork.push(s);
      // ── …AND THE ONE WHOSE AGENT GAVE UP ───────────────────────────────
      //
      // `dead` used to be dropped here, which contradicted this app's own
      // precedence table one file over: STATUS_ORDER ranks `dead` ABOVE
      // `ready` precisely so that "it finished" cannot mask "it crashed".
      // A child's crash was then the one thing a parent's row never showed —
      // it read as a chat with nothing going on, and the only way to find out
      // was to open the drawer.
      //
      // It is pushed as `blocked`, NOT as `dead`. The parent's own agent is
      // fine, and `dead` on its row would say otherwise. What is true is that
      // something under this chat has stopped for good and will never report:
      // that wants a human, which is exactly what `blocked` means here.
      //
      // The delivery card still arrives when the crash report lands — this is
      // the signal for the gap before it, and for the case where the report
      // never comes at all.
      else if (s === 'dead') childWork.push('blocked');
    }
  }
  // ── A CHILD THAT HAS NOT REPORTED IS OUTSTANDING WORK, WHATEVER ITS ────
  //    PANE HAPPENS TO BE DOING THIS SECOND.
  //
  // Everything above reads the child's CURRENT pane state, and that is a
  // sample of a thing that blinks. A spawn-per-turn backend — antigravity
  // runs `agy -p` once per turn and exits — is `idle` in every gap between
  // turns, so a parent with five of them running read `idle` on the rail, in
  // the workspace rollup, in the tab strip and in the browser tab, while five
  // workers were mid-brief. Claude and Codex hold a session and hid the same
  // bug behind luck.
  //
  // The owner's rule, verbatim: "a chat is considered and should indicate
  // (everywhere) busy when it itself is busy OR when any of its sub-chats have
  // not returned yet."
  //
  // Gated by `childAwaitingReturn` rather than raw `childTabs.length`: a child
  // that already returned its report (crashed and exempt from HOLD_FLOOR_MS,
  // pinned after retirement, held open after delivery, or unarchived without
  // new work) stays in `liveChildTabs` so its row remains visible, and must
  // not pin its parent to `working` forever.
  // `blocked` still outranks it, so a child that crashed or is waiting on you
  // keeps saying so.
  const ownStatus = rollupStatus([
    ...tabPanes.map((p) => cache.getStatus(p.id, p.unread === true)),
    ...(manualUnread ? (['ready'] as const) : []),
    ...childWork,
  ]);
  if (hasUnreturnedChild) childWork.push('working');
  const status = rollupStatus([
    ...tabPanes.map((p) => cache.getStatus(p.id, p.unread === true)),
    ...(manualUnread ? (['ready'] as const) : []),
    ...childWork,
  ]);
  // PARALLEL WORK, both kinds. The harness roster (subagents, which die with
  // their turn) PLUS the chats this one spawned (which do not) — see
  // liveChildCount. Counting only the first is why a chat with a dozen working
  // children published `agents: 0`.
  // The same children the status rollup above just resolved — counted here
  // rather than resolved twice.
  const agents = tabPanes.reduce((n, p) => n + cache.getSubagentCount(p.id), 0) + childTabs.length;
  // A SCHEDULE, not a status: folded in here (rather than queried per row in
  // the client or the renderer) so the sidebar costs ONE cron query per list,
  // not one per tab. Absent when the tab has none, so the payload — and the
  // client's change-dedup signature — is unchanged for every tab without a cron.
  const cron = cronsByTabId ? cronsByTabId.get(tab.id) : cronsForTab(db, tab.id);
  // LIFECYCLE, resolved here and nowhere else. `done` and `clock` are computed
  // server-side and published on the row precisely so no client re-derives
  // them: a decay clock evaluated independently by the sidebar, the picker and
  // the chat header is three surfaces that will eventually disagree about one
  // chat. Both fields are UNCONDITIONAL, even when false/fresh — clients
  // coalesce `tab.updated` onto their cached row, so a field omitted when
  // false would leave a stale `done: true` after a revival.
  // ── SILENCE IS NOT THE SAME AS FINISHED ────────────────────────────────
  // The clock retires a chat after four days with nothing SAID in it. A chat
  // whose agent is still working, that is blocked on a question, or that is
  // holding a result nobody has read has had nothing said in it either — and
  // folding those into "older chats" hides the one row that needed looking at.
  // The status rollup above has already answered this for these panes, so the
  // override costs nothing extra.
  // ── …BUT A ZOMBIE WORKER MUST NOT PIN A CHAT TO THE SIDEBAR FOREVER ────
  //
  // This reads `ownStatus` — the rollup WITHOUT the "a live child makes me
  // busy" floor — on purpose. That floor is about what the chat INDICATES,
  // which is what was asked for; letting it also hold the decay clock open
  // would mean one sub-chat that never retires (parked, wedged, a runner that
  // died before its report) keeps its parent out of "older chats" for good,
  // with no surface that can clear it. A child that is genuinely working or
  // blocked still holds the parent live, because `childWork` already carries
  // those two before the floor is added.
  const heldLive = () => ownStatus === 'working' || ownStatus === 'blocked' || unread;
  const lifecycle = clocks
    ? resolveTabClock(clocks.index, tab.id, clocks.now, { heldLive })
    : // No pre-read (a single-row emit): resolve from at most two targeted row
      // reads rather than scanning the table. See tabLifecycle.
      tabLifecycle(db, tab.id, Date.now(), { heldLive });
  // `done_reason` is the one lifecycle field that IS conditional, and it can
  // be: it only ever appears alongside `done: true`, which is unconditional —
  // so a client coalescing a live row over a done one clears `done` in the
  // same merge, and a stale reason has nothing left to attach to.
  return {
    ...tab,
    attention,
    unread,
    status,
    agents,
    // Whether this tab's chrome offers a `+` at all — resolved from the panes
    // this function already read, so it costs nothing, and resolved HERE so the
    // rail, the pane strip and the mobile bar cannot each decide differently.
    takes_panes: tabTakesPanes(tabPanes),
    ...(cron ? { crons: cron.count, next_cron: cron.next } : {}),
    done: lifecycle.done,
    corpus_live: !lifecycle.done || tabPanes.some((p) => !p.parked),
    ...(lifecycle.done_reason ? { done_reason: lifecycle.done_reason } : {}),
    // WHEN it finished. Unconditional (null while live) for the same coalescing
    // reason `done` is: a field omitted when absent would leave a stale stamp on
    // a client's cached row after a revival, and that stamp is where a worker's
    // completion card is DRAWN in its parent's log.
    done_at: lifecycle.done_at,
    clock: lifecycle.clock,
  };
}

/** Per-tab cron rollup: how many enabled crons target its panes, and which
 *  fires soonest (the ⏱ tooltip). */
export interface TabCronSummary {
  count: number;
  next: { name: string; next_due_at: number };
}

interface CronTabRow {
  tab_id: string;
  name: string;
  next_due_at: number;
  owner_id?: string | null;
  visibility?: string | null;
}

/**
 * ONE query for a whole workspace's tabs: enabled pane-targeted crons joined
 * through their pane to its tab. The sidebar renders dozens of rows on every
 * 5s poll, so a per-row lookup here would be the most-executed query in the
 * app; this is the same pre-read shape `unreadIdsByWorkspace` already uses.
 *
 * new-tab crons are deliberately absent: they belong to a WORKSPACE and have
 * no tab until they fire, so there is no row to mark.
 */
export function cronsByTab(
  db: Database.Database,
  workspaceId?: string,
): Map<string, TabCronSummary> {
  const rows = (
    workspaceId === undefined
      ? db
          .prepare(
            `SELECT p.tab_id AS tab_id, c.name AS name, c.next_due_at AS next_due_at, c.owner_id AS owner_id, c.visibility AS visibility
             FROM crons c JOIN panes p ON p.id = c.target_pane
            WHERE c.enabled = 1 AND c.target_kind = 'pane'`,
          )
          .all()
      : db
          .prepare(
            `SELECT p.tab_id AS tab_id, c.name AS name, c.next_due_at AS next_due_at, c.owner_id AS owner_id, c.visibility AS visibility
               FROM crons c
               JOIN panes p ON p.id = c.target_pane
               JOIN tabs t ON t.id = p.tab_id
              WHERE c.enabled = 1 AND c.target_kind = 'pane' AND t.workspace_id = ?`,
          )
          .all(workspaceId)
  ) as CronTabRow[];
  return foldCronRows(rows);
}

/** Single-tab variant, for the emit paths that decorate one row at a time. */
function cronsForTab(db: Database.Database, tabId: string): TabCronSummary | undefined {
  let rows: CronTabRow[];
  try {
    rows = db
      .prepare(
        `SELECT p.tab_id AS tab_id, c.name AS name, c.next_due_at AS next_due_at, c.owner_id AS owner_id, c.visibility AS visibility
           FROM crons c JOIN panes p ON p.id = c.target_pane
          WHERE c.enabled = 1 AND c.target_kind = 'pane' AND p.tab_id = ?`,
      )
      .all(tabId) as CronTabRow[];
  } catch {
    // A DB that predates the crons table (a test fixture built at an older
    // migration) must not break tab decoration — the ⏱ is an accessory.
    return undefined;
  }
  return foldCronRows(rows).get(tabId);
}

function foldCronRows(rows: CronTabRow[]): Map<string, TabCronSummary> {
  const out = new Map<string, TabCronSummary>();
  // team-muxpad (review R1, V10): a private schedule's name and next fire are
  // not on a teammate's badge.
  const sees = viewerCronFilter();
  for (const r of rows) {
    if (!sees(r)) continue;
    const cur = out.get(r.tab_id);
    if (!cur) {
      out.set(r.tab_id, { count: 1, next: { name: r.name, next_due_at: r.next_due_at } });
    } else {
      cur.count += 1;
      if (r.next_due_at < cur.next.next_due_at)
        cur.next = { name: r.name, next_due_at: r.next_due_at };
    }
  }
  return out;
}

/**
 * The workspace-level equivalent: the highest-precedence status across every
 * pane in every tab, computed ALWAYS — collapsed or not. A collapsed workspace
 * has nothing mounted to observe its tabs, which is exactly why it needs the
 * server to answer "is something running in here?".
 */
export function decorateWorkspace(
  cache: PtydCache,
  db: Database.Database,
  workspace: Workspace,
  /** Pre-read clock inputs, when the caller is decorating a LIST of workspaces —
   *  same pre-read discipline (and same reason) as decorateTab's. */
  clocks: ClockSnapshot = clockSnapshot(db),
): Workspace {
  // ─── SCALAR ROLLUP ONLY — NO `SELECT *` ON TABS OR PANES ───────────────
  // This previously called `tabs.listByWorkspace` and `panes.byTabForWorkspace`,
  // which selected every column (including hundreds of KB of `spawn_report` TEXT)
  // and JSON.parsed `layout`, `spawn_artifacts`, and `env` for every historical
  // tab and pane on the install just to read `(id, unread)`. Measured at 23.9ms
  // in-memory (26ms live, even on 304) for a 1 KB, 4-workspace response on a
  // route polled every 5s and on every coalesced `tab.updated`.
  const tabRows = db
    .prepare('SELECT id, unread FROM tabs WHERE workspace_id = ?')
    .all(workspace.id) as { id: string; unread: number }[];
  const paneRows = db
    .prepare(
      `SELECT p.id, p.tab_id, p.unread FROM panes p
         JOIN tabs t ON t.id = p.tab_id
        WHERE t.workspace_id = ?`,
    )
    .all(workspace.id) as { id: string; tab_id: string; unread: number }[];
  let attention = false;
  let unread = false;
  let agents = 0;
  const statuses: PaneStatus[] = [];
  // team-muxpad: the rollup answers for the chats THIS viewer can see — a
  // teammate's private chat must not light a shared workspace's dot, and its
  // panes must not either. `viewerTabFilter` is a no-op with no users, so a
  // personal install rolls up exactly what it did before.
  //
  // Kept on the NARROW scalar queries rather than reverting to
  // `tabs.listByWorkspace` + `byTabForWorkspace`, which pulled >1MB of
  // spawn_report prose and JSON.parsed every layout on a 5s poll just to read
  // `(id, unread)`. Measured 23.9ms -> 7.5ms; the filter is a Set lookup.
  // team-muxpad: the rollup answers for the chats THIS viewer can see — a
  // teammate's private chat must not light a shared workspace's dot, and its
  // panes must not either. `viewerTabFilter` is a no-op with no users, so a
  // personal install rolls up exactly what it did before.
  //
  // Kept on the NARROW scalar queries rather than reverting to
  // `tabs.listByWorkspace` + `byTabForWorkspace`, which pulled >1MB of
  // spawn_report prose and JSON.parsed every layout on a 5s poll just to read
  // `(id, unread)`. Measured 23.9ms -> 7.5ms; the filter is a Set lookup.
  const viewerSees = viewerTabFilter(db);
  const visibleTabs = new Set<string>();
  for (const t of tabRows) {
    if (!viewerSees(t.id)) continue;
    visibleTabs.add(t.id);
    if (t.unread) {
      unread = true;
      statuses.push('ready');
    }
    // A collapsed workspace has nothing mounted to observe its tabs, so the
    // children spawned under them are exactly the work it cannot otherwise
    // see — counted through the same filter, for the same reason.
    const visibleChildren = liveChildTabs(clocks.index, t.id, clocks.now, clocks.childrenOf).filter(
      viewerSees,
    );
    agents += visibleChildren.length;
    // …AND UNRETURNED ONES MAKE IT BUSY, same rule as the tab row one
    // function up: a sub-chat that has not reported is outstanding work,
    // while a crashed/pinned/unarchived one that already returned must not
    // pin the workspace to `working` forever. Filtered by viewerSees so a
    // private sub-chat does not leak working status into a shared workspace.
    if (
      visibleChildren.some((id) => {
        const row = clocks.index.get(id);
        return row ? childAwaitingReturn(row) : false;
      })
    )
      statuses.push('working');
  }
  for (const p of paneRows) {
    if (!visibleTabs.has(p.tab_id)) continue;
    if (cache.getAttention(p.id)) attention = true;
    const paneUnread = p.unread === 1;
    if (paneUnread) unread = true;
    statuses.push(cache.getStatus(p.id, paneUnread));
    agents += cache.getSubagentCount(p.id);
  }
  // No `busy` alias here: WorkspaceSchema never carried one (the deprecated
  // alias exists on panes and tabs only), and inventing it would ship a field
  // no client reads.
  return { ...workspace, attention, unread, status: rollupStatus(statuses), agents };
}
