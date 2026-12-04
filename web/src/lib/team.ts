import { useEffect, useState } from 'react';
import { req } from '../api';
import { type Me, type TeamUser, displayName, fetchMe } from './me';

/**
 * team-muxpad identity batch: the client half of "everyone always knows who
 * is who".
 *
 * A TEAM SERVER IS KNOWN SYNCHRONOUSLY. The server marks the HTML shell with
 * `data-team="1"` in team mode (server team/brand.ts), so branding, titles
 * and favicons are right on the first paint — no flash of a personal muxpad
 * while /api/me loads. Single-user mode has no mark and nothing here changes.
 */
export function isTeamShell(): boolean {
  return typeof document !== 'undefined' && document.documentElement?.dataset.team === '1';
}

/** "Trayo" — the pill reads "<name> team". */
export function teamName(): string {
  if (typeof document === 'undefined') return '';
  return document.documentElement?.dataset.teamName || 'Trayo';
}

/** A page title as a team server shows it: "Cards · muxpad team". */
export function brandTitle(title: string): string {
  if (!isTeamShell() || /\bmuxpad team\b/.test(title)) return title;
  return title.replace(/\bmuxpad\b/, 'muxpad team');
}

/** One or two letters for a person's chip. */
export function initials(u: Pick<TeamUser, 'email' | 'name'> | null | undefined): string {
  const name = displayName(u);
  const parts = name.split(/[\s._-]+/).filter(Boolean);
  const letters = (parts.length > 1 ? `${parts[0]?.[0]}${parts[1]?.[0]}` : name.slice(0, 2)) || '?';
  return letters.toUpperCase();
}

/** Every person on the team, by id — for owner chips. One request per page. */
let usersCached: Promise<Map<string, TeamUser>> | null = null;
export function fetchTeamUsers(): Promise<Map<string, TeamUser>> {
  if (!usersCached) {
    usersCached = req<{ users: TeamUser[] }>('/api/users')
      .then((r) => new Map((r.users ?? []).map((u) => [u.id, u])))
      .catch(() => {
        usersCached = null;
        return new Map<string, TeamUser>();
      });
  }
  return usersCached;
}

/** Test seam. */
export function resetTeamUsersCache(): void {
  usersCached = null;
}

const NO_USERS: ReadonlyMap<string, TeamUser> = new Map();

/** The team directory on a team server; empty (and no request) otherwise. */
export function useTeamUsers(): ReadonlyMap<string, TeamUser> {
  const [users, setUsers] = useState<ReadonlyMap<string, TeamUser>>(NO_USERS);
  useEffect(() => {
    if (!isTeamShell()) return;
    let live = true;
    void fetchTeamUsers().then((m) => live && setUsers(m));
    return () => {
      live = false;
    };
  }, []);
  return users;
}

/** Who is signed in — asked only on a team server (a personal install has
 *  nobody to name, and makes no request). */
export function useTeamMe(): Me | null {
  const [me, setMe] = useState<Me | null>(null);
  useEffect(() => {
    if (!isTeamShell()) return;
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

/** Ask the Settings dialog to open on a section (it listens for this). */
export const OPEN_SETTINGS_EVENT = 'muxpad:open-settings';
export function openSettings(section: 'general' = 'general'): void {
  window.dispatchEvent(new CustomEvent(OPEN_SETTINGS_EVENT, { detail: { section } }));
}
