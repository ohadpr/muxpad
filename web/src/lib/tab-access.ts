import { useEffect, useState } from 'react';
import { req } from '../api';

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
    if (!tabId) return;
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

