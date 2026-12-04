// The React-shaped wrapper. Owns exactly one thing: the LIFETIME of a session.
//
// All the hard logic lives in session.ts, which knows nothing about React,
// WebRTC or the DOM. This file is the part that cannot be unit tested — it
// touches getUserMedia, a peer connection, a wake lock and the visibility API —
// so it is kept deliberately thin and free of decisions.
//
// THE GESTURE RULE SHAPES THIS FILE. `start()` must be invoked directly by a
// click handler, and `requestMic()` must be the first thing it does, before any
// await. Anything else — a status fetch first, a confirm dialog, a state update
// that suspends — and Safari has already decided the gesture is over and will
// refuse the microphone. That is why there is no "check the budget, then ask
// for the mic" ordering here, even though it would be tidier.

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  type VoiceStatus,
  VoiceUnavailableError,
  createVoiceSession,
  endVoiceSession,
  fetchVoiceStatus,
  minutesRemaining,
} from './client';
import {
  type EndReason,
  ScreenWakeLock,
  endReasonMessage,
  isMicDenial,
  isSilentlyBlocked,
  onBackgrounded,
  requestMic,
  unlockPlayback,
  voiceAudioElement,
} from './lifecycle';
import { type AgentLink, VoiceSession, type VoiceUiState } from './session';
import { createRtcTransport } from './transport';

/** `off` is the resting state; the other five are session.ts's. */
export type VoiceControlState = VoiceUiState | 'off';

export interface UseVoiceOpts {
  paneId: string;
  /** Both modes now — Agent panes answer through the server's synthesis (see
   *  server/src/spoken-answer.ts). */
  enabled: boolean;
  agent: AgentLink;
  /**
   * The pane's agent mode, FROM THE CLIENT that already knows it.
   *
   * The session can also read a mode off the server's snapshot, and that is
   * not enough on its own: the snapshot is re-sent only when its fingerprint
   * changes, the fingerprint does not include whether a turn is running, and
   * the frame taps do not replay the socket's first frame. So a call started
   * on a pane that was already open never saw one, fell back to "assume
   * Chat", and hung up after its first silent turn with advice that is false
   * in Agent mode. ChatPane has had the mode all along.
   */
  mode?: string | null;
}

export interface UseVoiceResult {
  /** Does this browser have the APIs at all? */
  supported: boolean;
  status: VoiceStatus | null;
  state: VoiceControlState;
  /** The sentence shown under an error/ended state. */
  detail: string | null;
  minutesLeft: number | null;
  elapsedMs: number;
  /** MUST be called straight from a click handler. */
  start: () => void;
  stop: (reason?: EndReason) => void;
  /** Audio arrived but the browser refused to play it — offer a tap. */
  muted: boolean;
  /** Unblock playback. MUST be called straight from a click handler. */
  enableSound: () => Promise<void>;
}

const hasVoiceApis = () =>
  typeof window !== 'undefined' &&
  typeof RTCPeerConnection !== 'undefined' &&
  !!navigator.mediaDevices?.getUserMedia;

export function useVoice(opts: UseVoiceOpts): UseVoiceResult {
  const { paneId, enabled, agent, mode } = opts;
  const [status, setStatus] = useState<VoiceStatus | null>(null);
  const [state, setState] = useState<VoiceControlState>('off');
  const [detail, setDetail] = useState<string | null>(null);
  const [startedAt, setStartedAt] = useState<number | null>(null);
  const [elapsedMs, setElapsedMs] = useState(0);

  const sessionRef = useRef<VoiceSession | null>(null);
  const closeTransport = useRef<(() => void) | null>(null);
  const remoteId = useRef<string | null>(null);
  /**
   * A start is under way but has not produced a session yet.
   *
   * `sessionRef` is not a usable "is voice on?" answer during that window, and
   * the window is long: a mic permission sheet plus an SDP round trip. Both the
   * re-entry guard and the teardown effects have to consult this as well, or a
   * second tap buys a second paid session and a pane closed mid-start tears
   * down nothing.
   */
  const starting = useRef(false);
  /** Bumped by every start, and by every stop/unmount. An attempt whose
   *  generation is stale abandons itself and cleans up after itself. */
  const generation = useRef(0);
  /**
   * The server's deadline for this call, and the timer that honours it.
   *
   * THE SERVER CANNOT HANG THE CALL UP. Audio is browser↔OpenAI, peer to peer;
   * muxpad is only in the SDP handshake. So when the TTL fires, or when the
   * daily budget the TTL was clamped to runs out, the server stops COUNTING and
   * makes a best-effort DELETE upstream — and that is the whole of its power.
   * If the browser ignores `expiresAt`, the call carries on.
   *
   * Measured, before this existed: with the cap set to one minute, the manager
   * logged "closed session after its 1-minute limit" at 60s and froze the meter
   * at exactly 1.0 — and the model was still answering out loud at 76s. The cap
   * was not merely exceeded, it was exceeded INVISIBLY, because the local meter
   * had stopped. Reading the deadline is what makes the ceiling real.
   */
  const deadline = useRef<number | null>(null);
  const expiryTimer = useRef<number | undefined>(undefined);
  const wakeLock = useRef<ScreenWakeLock | null>(null);
  const unBackground = useRef<(() => void) | null>(null);
  // The agent link is re-created on every ChatPane render; the session must not
  // be. Indirect through a ref so the live session always reaches the CURRENT
  // socket without being torn down and rebuilt.
  const agentRef = useRef(agent);
  agentRef.current = agent;
  // EVERY verb the link offers has to be forwarded here, not just the two the
  // session happened to need first. This wrapper silently dropped `cancelQueued`
  // and `answer`, and because both are optional on AgentLink nothing failed to
  // compile — it just meant a spoken "stop" left the backlog running, and a
  // spoken answer to a blocked agent went out as a `send` that the server
  // queued behind the very question it was answering.
  const stableAgent = useRef<AgentLink>({
    send: (t) => agentRef.current.send(t),
    stop: () => agentRef.current.stop(),
    cancelQueued: (id) => agentRef.current.cancelQueued?.(id),
    answer: (qid, answers) => agentRef.current.answer?.(qid, answers),
    onFrame: (cb) => agentRef.current.onFrame(cb),
  });

  const supported = hasVoiceApis();

  const refreshStatus = useCallback(() => {
    if (!enabled) return;
    void fetchVoiceStatus().then(setStatus);
  }, [enabled]);

  useEffect(() => {
    refreshStatus();
  }, [refreshStatus]);

  // Playback can be refused even after a gesture (Safari ties permission to the
  // ELEMENT, and an element that has never played is not blessed). On a phone
  // that failure is invisible — you talk, it answers, you hear nothing — so it
  // has to become a tappable affordance rather than a console warning.
  const [muted, setMuted] = useState(false);
  const soundCheckRef = useRef<number | undefined>(undefined);

  // Stable: it touches a ref and nothing else, and all three of `stop`,
  // `enableSound` and `start` close over it — an identity that changed every
  // render would either rebuild them all or leave them holding a stale one.
  const clearSoundCheck = useCallback(() => {
    if (soundCheckRef.current !== undefined) window.clearTimeout(soundCheckRef.current);
    soundCheckRef.current = undefined;
  }, []);

  /** Re-entry guard. `stop` disposes the session, and disposing it fires
   *  `onState('ended')`, which now calls `stop` — once, not forever. */
  const ending = useRef(false);

  const stop = useCallback(
    // `detailOverride` exists because a session can end for a reason only IT
    // knows — a pane that turns out to be unable to speak at all, say. Without
    // it the generic `endReasonMessage` overwrote that sentence on the way out
    // and the user was told the connection dropped, which was a lie.
    (reason: EndReason = 'user', detailOverride?: string) => {
      if (ending.current) return;
      ending.current = true;
      try {
        // Abandon any start still in flight. It will find its generation stale,
        // close whatever it managed to create and hang up its own session — the
        // refs below cannot do it, because nothing has been written to them yet.
        generation.current += 1;
        starting.current = false;
        // The sound check was armed by `start()` and has a 2.5s fuse. A session
        // ended inside that window left it burning, and it fires into a dead
        // session: `isSilentlyBlocked` is true of a stopped element, so the UI
        // raises "tap to hear sound" on a call that is already over.
        clearSoundCheck();
        setMuted(false);
        if (expiryTimer.current !== undefined) window.clearTimeout(expiryTimer.current);
        expiryTimer.current = undefined;
        deadline.current = null;
        unBackground.current?.();
        unBackground.current = null;
        wakeLock.current?.release();
        wakeLock.current = null;
        sessionRef.current?.dispose(reason);
        sessionRef.current = null;
        closeTransport.current?.();
        closeTransport.current = null;
        const id = remoteId.current;
        remoteId.current = null;
        if (id) void endVoiceSession(id);
        setStartedAt(null);
        setElapsedMs(0);
        setState('off');
        setDetail(detailOverride ?? (reason === 'user' ? null : endReasonMessage(reason)));
        void fetchVoiceStatus().then(setStatus);
      } finally {
        ending.current = false;
      }
    },
    [clearSoundCheck],
  );

  const enableSound = useCallback(async () => {
    const el = voiceAudioElement();
    // Unmute FIRST. "Tap to hear" that only calls play() is useless against the
    // failure it exists for — an element that is already playing, muted.
    el.muted = false;
    el.volume = 1;
    try {
      await el.play();
      clearSoundCheck();
      setMuted(isSilentlyBlocked(el));
    } catch {
      setMuted(true);
    }
  }, [clearSoundCheck]);

  const start = useCallback(() => {
    // ═══ THE GUARD HAS TO COVER THE WINDOW, NOT JUST THE RESULT ═══
    //
    // `sessionRef.current` is assigned at the very END of the body below —
    // after the mic permission sheet and a full SDP round trip. That is
    // hundreds of ms at best and unbounded while iOS holds the prompt up, and
    // for all of it the old guard read null. A second tap therefore bought a
    // second PAID session, and the two attempts shared one set of single-slot
    // refs: the loser's `remoteId`, `deadline` and `closeTransport` were
    // overwritten, so its peer connection was never closed and its DELETE
    // never fired.
    if (!enabled || !supported || sessionRef.current || starting.current) return;
    // Everything this attempt does is checked against its generation. `stop()`
    // and unmount bump it, which is what lets a start that is still negotiating
    // be ABANDONED — cleanly, by the only code that has handles on what it
    // created — instead of running to completion on a dead component.
    const gen = ++generation.current;
    starting.current = true;
    const current = () => generation.current === gen;
    setDetail(null);
    setState('connecting');

    const audioEl = voiceAudioElement();
    // Both inside the gesture, both before any await that we control.
    void unlockPlayback(audioEl);
    setMuted(false);
    // If the element still isn't AUDIBLE shortly after the remote track lands,
    // treat it as blocked and offer the tap. Cheap poll beats guessing which of
    // play()'s several rejection paths fired. `paused` alone was not enough:
    // the failure that actually shipped left the element playing and muted.
    const soundCheck = window.setTimeout(() => {
      if (current() && isSilentlyBlocked(audioEl)) setMuted(true);
    }, 2500);
    soundCheckRef.current = soundCheck;
    const micPromise = requestMic();

    void (async () => {
      // This attempt's OWN handles. They are published to the shared refs only
      // once it has won — before that, two overlapping starts would clobber
      // each other's ids and the loser's session would become unhangupable.
      let myRemoteId: string | null = null;
      let myDeadline: number | null = null;
      let stream: MediaStream;
      try {
        stream = await micPromise;
      } catch (e) {
        // NEVER clear `starting.current` when superseded: `stop()` already
        // cleared it for us, and a newer `start()` may have set it true again.
        // Clobbering it here drops both the double-tap guard and the unmount
        // teardown guard for the newer in-flight attempt.
        if (!current()) return;
        starting.current = false;
        clearSoundCheck();
        setState('error');
        setDetail(
          isMicDenial(e) ? endReasonMessage('mic-denied') : 'Couldn’t open the microphone.',
        );
        return;
      }
      if (!current()) {
        // Abandoned while the permission sheet was up. Nothing was paid for
        // yet; just give the microphone back — leave `starting.current` alone
        // because it belongs to whichever newer start/stop bumped generation.
        for (const t of stream.getTracks()) t.stop();
        return;
      }
      try {
        const transport = await createRtcTransport({
          micStream: stream,
          audioEl,
          exchangeSdp: async (offer) => {
            const answer = await createVoiceSession(paneId, offer);
            myRemoteId = answer.sessionId;
            myDeadline = answer.expiresAt;
            return { sdp: answer.sdp, sessionId: answer.sessionId };
          },
        });
        if (!current()) {
          // ABANDONED MID-NEGOTIATION, and by now a session EXISTS and is
          // billing. The component that would have owned it is gone, so this
          // closure is the last code that will ever hold its id: hang up here
          // or nothing ever does. Leave `starting.current` untouched: a newer
          // start() after stop() owns it now.
          transport.close();
          if (myRemoteId) void endVoiceSession(myRemoteId);
          return;
        }
        remoteId.current = myRemoteId;
        deadline.current = myDeadline;
        closeTransport.current = () => transport.close();

        const session = new VoiceSession({
          transport,
          agent: stableAgent.current,
          ...(mode ? { mode } : {}),
          // Loud on purpose. The `text`-instead-of-`content` bug rejected every
          // append for a whole release and produced not one observable symptom
          // except a voice that never answered; a console warning would have
          // named it in a minute.
          onProtocolError: (line) => console.warn('[voice] model rejected an event:', line),
          onState: (s, d) => {
            setState(s);
            if (d) setDetail(d);
            // A transport that dies takes the session with it; don't leave the
            // meter running or the mic light on.
            //
            // THE METER IS THE POINT, and it used to be the half that was
            // missing. This branch released the wake lock and stopped there, so
            // a dropped connection — wifi gone, peer connection failed, the tab
            // losing its network — left `remoteId` set and the server session
            // OPEN. Nothing then fired `DELETE /api/voice/session/:id`, so the
            // call went on billing until the TTL expired, up to ten minutes of
            // a call nobody was on. Measured against a live session: after the
            // peer connection was closed the UI said "ended" while
            // /api/voice/status still reported `live: true` and a climbing
            // meter. `stop()` is the only path that hangs up; take it.
            if (s === 'ended' || s === 'error') {
              wakeLock.current?.release();
              wakeLock.current = null;
              // The session's own reason wins. It ends itself for reasons the
              // transport knows nothing about, and "the voice connection
              // dropped" is the wrong story for every one of them.
              stop('transport-failed', d);
            }
          },
        });
        session.start();
        sessionRef.current = session;

        // Hang up ON the server's deadline, not after it. `settle` clamps what
        // it charges to this instant anyway, so every second past it is spend
        // nobody is counting. Fires immediately if the deadline has already
        // passed, which is the right answer to a clock that disagrees.
        if (deadline.current != null) {
          expiryTimer.current = window.setTimeout(
            () => stop('expired'),
            Math.max(0, deadline.current - Date.now()),
          );
        }

        wakeLock.current = new ScreenWakeLock();
        void wakeLock.current.acquire();
        // THE iOS RULE: capture is gone the moment we background, so end the
        // session rather than leave a zombie that bills for silence.
        unBackground.current = onBackgrounded(() => stop('backgrounded'));

        setStartedAt(Date.now());
        starting.current = false;
        void fetchVoiceStatus().then(setStatus);
      } catch (e) {
        // ═══ HANG UP FIRST. A FAILED START CAN STILL HAVE A PAID SESSION. ═══
        //
        // `exchangeSdp` sets `remoteId` the instant the POST answers — which is
        // the instant a session exists at OpenAI and the meter starts. Every
        // step after it can throw: the browser refusing the answer SDP, the
        // session constructor, `session.start()`. All of them land here.
        //
        // This catch used to stop the mic tracks and render an error. It did
        // not hang up. So a start that failed one line past the POST left the
        // server session live for its ENTIRE TTL — ten minutes billed — and,
        // because the manager allows one live session per install, 409'd every
        // retry for those ten minutes against a call that never connected.
        // Nothing logged it: no upstream error, no server line, just a mic
        // button that refused and a bill.
        // `myRemoteId` first: a failure INSIDE `createRtcTransport` never got
        // as far as publishing to the shared ref, and that is precisely the
        // failure with a live session behind it.
        const orphan = myRemoteId ?? remoteId.current;
        for (const t of stream.getTracks()) t.stop();
        if (orphan) void endVoiceSession(orphan);
        if (!current()) return;
        starting.current = false;
        clearSoundCheck();
        closeTransport.current?.();
        closeTransport.current = null;
        deadline.current = null;
        remoteId.current = null;
        setState('error');
        setDetail(
          e instanceof VoiceUnavailableError
            ? e.message
            : e instanceof Error && e.message
              ? e.message
              : 'Voice couldn’t start.',
        );
        void fetchVoiceStatus().then(setStatus);
      }
    })();
    // `mode` is in the deps because the callback CAPTURES it: a pane that
    // re-rendered Chat→Agent before the call started still built a session
    // saying `chat`, and an Agent turn with no prose then tripped the
    // mute-runner hang-up with advice that is false there.
  }, [enabled, supported, paneId, stop, clearSoundCheck, mode]);

  // The meter. Ticks locally rather than polling the server — this number is
  // shown next to a running cost, so it should never freeze because a fetch
  // failed.
  useEffect(() => {
    if (startedAt == null) return;
    const h = window.setInterval(() => setElapsedMs(Date.now() - startedAt), 1000);
    return () => window.clearInterval(h);
  }, [startedAt]);

  // Leaving Chat mode, or unmounting the pane, ends the session. Voice exists
  // in Chat mode only, and a session outliving its pane is a meter with no
  // off switch.
  // `|| starting.current`: a start that is still negotiating has no session
  // object yet but may already have a PAID one on the server. Gating teardown
  // on `sessionRef` alone meant a pane closed inside that window tore down
  // nothing at all, and the async body ran to completion on a dead component —
  // taking a wake lock, registering `pagehide` listeners, and leaving a call
  // billing that no UI could ever reach.
  useEffect(() => {
    if (!enabled && (sessionRef.current || starting.current)) stop('unmounted');
  }, [enabled, stop]);

  useEffect(() => {
    return () => {
      if (sessionRef.current || starting.current) stop('unmounted');
    };
  }, [stop]);

  return {
    supported,
    status,
    state,
    detail,
    minutesLeft: minutesRemaining(status),
    elapsedMs,
    start,
    stop,
    /** True when audio arrived but the browser refused to play it. */
    muted,
    /** Call from a user gesture to unblock playback. */
    enableSound,
  };
}
