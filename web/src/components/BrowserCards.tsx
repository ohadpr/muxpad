import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  type BrowserCardData,
  type BrowserMoment,
  type BrowserOpenIntent,
  browserMoments,
  browserOpenIntent,
  browserViewerPath,
} from '../lib/browser-card';
import { sameJson } from '../lib/same-json';
import { BrowserCard } from './BrowserCard';
import { BrowserModal } from './BrowserModal';

/**
 * Every browser muxpad owns, as cards in a conversation.
 *
 * WHY THIS POLLS RATHER THAN SUBSCRIBING. The state that matters — "an agent is
 * waiting for you" — is a fact on the server, and the whole point of the card is
 * that you learn it by LOOKING rather than by having been present when it
 * happened. A poll is correct after a reload, after a reconnect, and on a phone
 * that was asleep; a subscription is correct only while it is connected, which
 * is exactly when you did not need it.
 *
 * ANSWERING A SUMMONS TAKES THE WHEEL ON OPEN. Passive cards only watch.
 * Opening the stream to answer a summons IS the act of taking over — a person
 * looking at a live page will click on it,
 * and a viewer that renders input while the agent still holds the wheel is the
 * two-writers race the wheel exists to prevent. So: take, then show. Closing
 * hands it straight back rather than letting a ten-minute lease lapse with an
 * agent waiting on it.
 */

const POLL_MS = 4000;
const SHARED_FRESH_MS = 2000;

/**
 * ONE shared `/api/browsers` poller for every mounted ChatPane.
 *
 * WorkspaceLayout keeps every visited chat mounted (hidden when inactive), so
 * a per-hook interval scaled with visited tabs: 10 visited chats ran 10
 * independent 4s timers against the same global endpoint — even while the
 * document was hidden — and every cold tab switch paid another `/api/browsers`.
 *
 * Default-fetch callers share one cache and one visibility-aware timer; tests
 * injecting `fetchImpl` stay isolated per mount (and still respect visibility).
 */
let sharedBrowsers: BrowserCardData[] = [];
let sharedSettledAt = 0;
let sharedInFlight: Promise<void> | null = null;
let sharedRefs = 0;
let sharedTimer: ReturnType<typeof setInterval> | null = null;
const sharedListeners = new Set<(next: BrowserCardData[]) => void>();

function documentIsVisible(): boolean {
  return typeof document === 'undefined' || document.visibilityState !== 'hidden';
}

async function fetchSharedBrowsers(force = false): Promise<void> {
  if (!force && sharedSettledAt > 0 && Date.now() - sharedSettledAt < SHARED_FRESH_MS) return;
  if (sharedInFlight) return sharedInFlight;
  sharedInFlight = (async () => {
    try {
      const res = await fetch('/api/browsers');
      if (!res.ok) return;
      const body = (await res.json()) as { browsers?: BrowserCardData[] };
      const next = body.browsers ?? [];
      sharedSettledAt = Date.now();
      const updated = sameJson(sharedBrowsers, next);
      if (updated !== sharedBrowsers) {
        sharedBrowsers = updated;
        for (const fn of sharedListeners) fn(sharedBrowsers);
      }
    } catch {
      // A failed poll leaves the last known state on screen.
    } finally {
      sharedInFlight = null;
    }
  })();
  return sharedInFlight;
}

function startSharedTimer(): void {
  if (sharedTimer !== null) return;
  sharedTimer = setInterval(() => {
    if (documentIsVisible()) void fetchSharedBrowsers(true);
  }, POLL_MS);
}

function stopSharedTimer(): void {
  if (sharedTimer === null) return;
  clearInterval(sharedTimer);
  sharedTimer = null;
}

const onSharedVisibility = () => {
  if (documentIsVisible()) {
    void fetchSharedBrowsers(true);
    startSharedTimer();
  } else {
    stopSharedTimer();
  }
};

function acquireSharedDriver(): void {
  sharedRefs += 1;
  if (sharedRefs > 1) return;
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onSharedVisibility);
  }
  if (documentIsVisible()) startSharedTimer();
}

function releaseSharedDriver(): void {
  sharedRefs -= 1;
  if (sharedRefs > 0) return;
  sharedRefs = 0;
  if (typeof document !== 'undefined') {
    document.removeEventListener('visibilitychange', onSharedVisibility);
  }
  stopSharedTimer();
}

/** Test seam — drop the shared browser cache and driver state. */
export function resetSharedBrowsersForTests(): void {
  sharedBrowsers = [];
  sharedSettledAt = 0;
  sharedInFlight = null;
  sharedRefs = 0;
  stopSharedTimer();
  if (typeof document !== 'undefined') {
    document.removeEventListener('visibilitychange', onSharedVisibility);
  }
  sharedListeners.clear();
}

export interface BrowserCardsProps {
  /** Identifies this pane to the wheel. */
  by: string;
  /** The chat these cards belong to; moments from elsewhere are not shown. */
  tabId: string;
  /** Injected in tests. */
  fetchImpl?: typeof fetch;
  pollMs?: number;
  openTab?: (url: string) => void;
  viewportWidth?: number;
}

/**
 * The browser machinery, as a hook.
 *
 * A hook rather than a wrapper component because the CARDS belong inside the
 * conversation's log, interleaved by time, and only ChatPane knows where that
 * is — while the polling, the wheel and the modal belong here. Wrapping the log
 * in a render prop would have meant reshaping six thousand lines of JSX to move
 * two cards.
 */
export function useBrowsers({
  by,
  tabId,
  fetchImpl,
  pollMs = POLL_MS,
  openTab,
  viewportWidth,
}: BrowserCardsProps) {
  const useShared = fetchImpl === undefined && pollMs === POLL_MS;
  const doFetch = fetchImpl ?? fetch;
  const [browsers, setBrowsers] = useState<BrowserCardData[]>(() =>
    useShared ? sharedBrowsers : [],
  );
  // Read ONLY on the non-shared path (an injected fetchImpl or a custom
  // interval). The shared poller runs its own equality check before it
  // notifies, so it already never calls setState on an unchanged poll.
  const browsersRef = useRef<BrowserCardData[]>(browsers);
  const [openProfile, setOpenProfile] = useState<string | null>(null);
  const [openIntent, setOpenIntent] = useState<BrowserOpenIntent>('watch');

  const refresh = useCallback(async () => {
    if (useShared) {
      await fetchSharedBrowsers(true);
      return;
    }
    try {
      const res = await doFetch('/api/browsers');
      if (!res.ok) return;
      const body = (await res.json()) as { browsers?: BrowserCardData[] };
      // Skip setState entirely when unchanged: calling setState(prev => prev)
      // still runs one full ChatPane render in React 18 whenever the alternate
      // fiber holds older state from an unrelated update (typing, new event).
      const next = sameJson(browsersRef.current, body.browsers ?? []);
      if (next !== browsersRef.current) {
        browsersRef.current = next;
        setBrowsers(next);
      }
    } catch {
      // A failed poll leaves the last known state on screen. Blanking the cards
      // on one dropped request would make a brief hiccup look like "the browser
      // is gone", which is the opposite of what a card is for.
    }
  }, [doFetch, useShared]);

  useEffect(() => {
    if (useShared) {
      sharedListeners.add(setBrowsers);
      setBrowsers(sharedBrowsers);
      if (documentIsVisible()) void fetchSharedBrowsers(false);
      acquireSharedDriver();
      return () => {
        sharedListeners.delete(setBrowsers);
        releaseSharedDriver();
      };
    }
    let id: ReturnType<typeof setInterval> | null = null;
    const start = () => {
      if (id !== null) return;
      id = setInterval(() => {
        if (documentIsVisible()) void refresh();
      }, pollMs);
    };
    const stop = () => {
      if (id === null) return;
      clearInterval(id);
      id = null;
    };
    const onVisibility = () => {
      if (documentIsVisible()) {
        void refresh();
        start();
      } else {
        stop();
      }
    };
    if (documentIsVisible()) {
      void refresh();
      start();
    }
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      stop();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [refresh, pollMs, useShared]);

  const post = useCallback(
    async (path: string, body: unknown): Promise<boolean> => {
      let ok = false;
      try {
        const res = await doFetch(path, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        ok = res.ok;
      } catch {
        // Same reasoning as refresh: the next poll re-reads the truth.
      }
      void refresh();
      return ok;
    },
    [doFetch, refresh],
  );

  const open = useCallback(
    async (data: BrowserCardData, mode: 'modal' | 'tab', intent: BrowserOpenIntent) => {
      // WATCHING TAKES NOTHING. Looking over the agent's shoulder is the common
      // case — the session card exists so you can — and seizing the browser to
      // do it stalls a task you asked for, for a reason the agent cannot see.
      //
      // Answering a summons takes the wheel FIRST, before any input can reach
      // the page: a viewer accepting clicks while the agent still holds it is
      // the exact race the wheel exists to prevent.
      if (intent === 'drive') {
        const ok = await post(`/api/browsers/${data.profile}/wheel/take`, {
          by,
          ...(data.needsYou ? { reason: data.needsYou.reason } : {}),
        });
        if (!ok) return;
      }
      if (mode === 'tab') {
        const url = `${
          data.viewerUrl + (intent === 'watch' ? '?mode=watch&' : '?')
        }by=${encodeURIComponent(by)}`;
        (openTab ?? ((u: string) => window.open(u, '_blank')))(url);
      } else {
        setOpenProfile(data.profile);
        setOpenIntent(intent);
      }
    },
    [by, post, openTab],
  );

  const close = useCallback(
    async (profile: string) => {
      setOpenProfile(null);
      try {
        await doFetch(`/api/browsers/${profile}/wheel`, {
          method: 'DELETE',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ by }),
        });
      } catch {
        // The lease expires on its own; this only makes it prompt.
      }
      void refresh();
    },
    [by, doFetch, refresh],
  );

  /**
   * "I'm done" / "Skip" from a card. Wakes the agent parked on the summons —
   * the server reads the page and tells it what is there. Closes the viewer if
   * it was open over this browser: the person has said they are finished.
   */
  const answer = useCallback(
    async (profile: string, outcome: 'done' | 'skip'): Promise<boolean> => {
      if (openProfile === profile) setOpenProfile(null);
      return post(`/api/browsers/${profile}/handback`, { by, outcome });
    },
    [by, post, openProfile],
  );

  // One card per MOMENT, in the conversation where it happened. See
  // browserMoments — a browser that merely exists produces no cards at all.
  //
  // MEMOIZED, and not as a micro-optimisation: this array is a dependency of
  // the transcript memo in ChatPane. A fresh identity every render would
  // rebuild a six-thousand-line conversation on every keystroke.
  const moments = useMemo(() => browserMoments(browsers, tabId), [browsers, tabId]);
  // Stable identity for the same reason `moments` is memoized.
  const openSync = useCallback(
    (browser: BrowserCardData, mode: 'modal' | 'tab', intent: BrowserOpenIntent) =>
      void open(browser, mode, intent),
    [open],
  );

  const answerSync = useCallback(
    (profile: string, outcome: 'done' | 'skip') => void answer(profile, outcome),
    [answer],
  );

  const active = browsers.find((b) => b.profile === openProfile) ?? null;

  return {
    /** What this conversation should draw, oldest first. */
    moments,
    /** Takes the wheel and shows the stream. Stable — see `moments`. */
    open: openSync,
    /** Answers a summons from its card. */
    answer: answerSync,
    /** Render this anywhere; it is fixed-position and draws nothing when closed. */
    modal: active ? (
      <BrowserModal
        data={active}
        intent={openIntent}
        by={by}
        onClose={() => void close(active.profile)}
        onRenew={() => void post(`/api/browsers/${active.profile}/wheel/renew`, { by })}
      />
    ) : null,
    viewportWidth,
  };
}

/** Standalone use: draws every moment in order, then the modal. */
export function BrowserCards(props: BrowserCardsProps) {
  const { moments, open, answer, modal, viewportWidth } = useBrowsers(props);
  return (
    <>
      {moments.map((moment: BrowserMoment) => (
        <BrowserCard
          key={`${moment.profile}:${moment.at}:${moment.kind}`}
          moment={moment}
          {...(viewportWidth !== undefined ? { viewportWidth } : {})}
          onOpen={(mode) => open(moment.browser, mode, browserOpenIntent(moment))}
          onAnswer={(outcome) => answer(moment.profile, outcome)}
        />
      ))}
      {modal}
    </>
  );
}
