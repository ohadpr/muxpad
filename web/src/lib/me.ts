import { useEffect, useState } from 'react';
import { req } from '../api';

/** team-muxpad: who the server thinks this browser is (GET /api/me). */
export interface TeamUser {
  id: string;
  email: string;
  name: string | null;
  role: 'member' | 'admin';
  /** Review R2 (D3): set when an admin disabled this person. */
  disabled_at?: number | null;
}

export interface Me {
  mode: 'off' | 'proxy' | 'tailscale';
  kind: 'user' | 'pane' | 'system' | null;
  user: TeamUser | null;
  admin: boolean;
  signOutUrl: string | null;
}

let cached: Promise<Me> | null = null;

/** One request per page load; identity does not change without a reload. */
export function fetchMe(): Promise<Me> {
  if (!cached) {
    cached = req<Me>('/api/me').catch((e) => {
      cached = null;
      throw e;
    });
  }
  return cached;
}

/** Test seam. */
export function resetMeCache(): void {
  cached = null;
}

export function useMe(): Me | null {
  const [me, setMe] = useState<Me | null>(null);
  useEffect(() => {
    let live = true;
    fetchMe()
      .then((m) => live && setMe(m))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);
  return me;
}

/**
 * Review R3 (L1): on a team server a member gets no terminal (the server
 * refuses it; this only hides the offer). Unknown identity shows it — the
 * server is the one that decides.
 */
export function mayUseTerminal(me: Me | null): boolean {
  return !me || me.mode === 'off' || me.kind !== 'user' || me.admin;
}

/** How to name a person in the UI: their name, else the part before the @. */
export function displayName(u: Pick<TeamUser, 'email' | 'name'> | null | undefined): string {
  if (!u) return '';
  return u.name?.trim() || u.email.split('@')[0] || u.email;
}
