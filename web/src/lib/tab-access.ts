import { useEffect, useState } from 'react';
import { req } from '../api';
import { isTeamShell } from './team';

/** team-muxpad: what this browser's person may do with one chat. */
export interface TabAccess {
  canAct: boolean;
  visibility: 'team' | 'private';
  owner: { id: string; email: string; name: string | null } | null;
  mine: boolean;
}

export function fetchTabAccess(tabId: string): Promise<TabAccess> {
  return req<TabAccess>(`/api/team/access/tab/${encodeURIComponent(tabId)}`);
}

export function setTabVisibility(tabId: string, visibility: 'team' | 'private'): Promise<unknown> {
  return req(`/api/tabs/${encodeURIComponent(tabId)}/visibility`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ visibility }),
  });
}

/**
 * Null until known — and on an install without team sign-in, or a server
 * that predates it, it stays null, which every caller reads as "may act".
 */
export function useTabAccess(tabId: string | undefined | null): TabAccess | null {
  const [access, setAccess] = useState<TabAccess | null>(null);
  useEffect(() => {
    // Same reason: who-owns-this-chat has one answer on a personal install.
    if (!tabId || !isTeamShell()) return;
    let live = true;
    fetchTabAccess(tabId)
      .then((a) => live && setAccess(a))
      .catch(() => live && setAccess(null));
    return () => {
      live = false;
    };
  }, [tabId]);
  return access;
}

/** team-muxpad: a risky action an agent in this chat is waiting on. */
export interface PendingApproval {
  id: string;
  summary: string;
  detail: string | null;
  created_at: number;
}

export function decideApproval(id: string, approve: boolean): Promise<unknown> {
  return req(`/api/approvals/${encodeURIComponent(id)}/decide`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ approve }),
  });
}

/**
 * The chat's pending approvals, re-read every few seconds while the page is
 * visible. An agent blocked in `muxpad approval request` is waiting on this.
 */
export function usePendingApprovals(tabId: string | undefined | null): {
  pending: PendingApproval[];
  refresh: () => void;
} {
  const [pending, setPending] = useState<PendingApproval[]>([]);
  const [tick, setTick] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: tick forces a reload
  useEffect(() => {
    // TEAM ONLY. `/api/approvals` is not mounted on a personal install (see
    // team/team-connectors.ts), so this was a 5s interval and a 5s 404 in
    // every open chat — and it tripped a render-isolation test that pins
    // "no timers for a hidden pane", which is exactly what it was measuring.
    if (!tabId || !isTeamShell()) return;
    let live = true;
    const load = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      req<{ approvals: PendingApproval[] }>(
        `/api/approvals?state=pending&tab=${encodeURIComponent(tabId)}`,
      )
        .then((r) => live && setPending(r.approvals ?? []))
        .catch(() => live && setPending([]));
    };
    load();
    const t = setInterval(load, 5000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [tabId, tick]);
  return { pending, refresh: () => setTick((n) => n + 1) };
}
