import { useSyncExternalStore } from 'react';

/**
 * team-muxpad: the server refused this browser as NOBODY (401 `unauthenticated`).
 *
 * The app used to spin on "loading" forever with that answer already in hand
 * (measured: /api/health 200, /api/workspaces 401, a spinner — four probes to
 * diagnose). The server now says why in the refusal itself (team/identity.ts
 * explainUnauthenticated); the first one latches here and the SignedOut page
 * shows it. Latched, not cleared by a later success: who you are does not
 * change without a reload, and a flicker between the page and a half-empty
 * cockpit would be worse than either.
 */
export interface SignedOutReason {
  message: string;
  hint: string | null;
  mode: string | null;
  claimed: string | null;
}

let reason: SignedOutReason | null = null;
const listeners = new Set<() => void>();

export function noteUnauthenticated(raw: unknown): void {
  if (reason) return;
  const e = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v : null);
  reason = {
    message: str(e.message) ?? 'this server does not know who you are',
    hint: str(e.hint),
    mode: str(e.mode),
    claimed: str(e.claimed),
  };
  for (const l of listeners) l();
}

export function signedOutReason(): SignedOutReason | null {
  return reason;
}

/** Test seam. */
export function resetSignedOut(): void {
  reason = null;
  for (const l of listeners) l();
}

export function useSignedOut(): SignedOutReason | null {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => reason,
    () => null,
  );
}
