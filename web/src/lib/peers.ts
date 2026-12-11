import type { ChatEvent } from '@muxpad/shared';
import { req } from '../api';

/**
 * OTHER muxpad INSTANCES — the personal side of federation
 * (docs/team/FEDERATION.md). A peer's chats are NOT this muxpad's chats: they
 * live in the peer's database, are filtered there for the person the peer's
 * whois names, and are read-only here. Everything that draws one must say
 * which muxpad it belongs to.
 */

export interface Peer {
  id: string;
  label: string;
  /** The peer's own UI, where writing happens. */
  webUrl: string | null;
}

export type PeerScope = 'mine' | 'team';

export interface PeerChat {
  id: string;
  name: string;
  headline: string | null;
  icon: string | null;
  workspace: { id: string; name: string } | null;
  owner: string | null;
  mine: boolean;
  visibility: 'team' | 'private';
  status: string | null;
  last_activity_at: number | null;
  created_at: number;
}

export interface PeerWhoami {
  login: string;
  role: 'member' | 'admin';
}

export const listPeers = () => req<{ peers: Peer[] }>('/api/peers');

export const peerWhoami = (peer: string) =>
  req<PeerWhoami>(`/api/peers/${encodeURIComponent(peer)}/whoami`);

export const peerChats = (peer: string, scope: PeerScope) =>
  req<{ scope: PeerScope; chats: PeerChat[] }>(
    `/api/peers/${encodeURIComponent(peer)}/chats?scope=${scope}`,
  );

export const peerChatEvents = (peer: string, tabId: string) =>
  req<{ chat: PeerChat; events: ChatEvent[]; complete: boolean }>(
    `/api/peers/${encodeURIComponent(peer)}/chats/${encodeURIComponent(tabId)}/events`,
  );

const SCOPE_KEY = (peer: string) => `muxpad.peer-scope.${peer}`;

/** The widen switch, per peer, remembered on this device. Off (`mine`) by default. */
export function storedScope(peer: string): PeerScope {
  try {
    return localStorage.getItem(SCOPE_KEY(peer)) === 'team' ? 'team' : 'mine';
  } catch {
    return 'mine';
  }
}

export function storeScope(peer: string, scope: PeerScope): void {
  try {
    localStorage.setItem(SCOPE_KEY(peer), scope);
  } catch {
    // private mode: the switch just does not persist
  }
}

/** "bo@example.com" → "bo": people are shown by their login's local part. */
export const loginName = (login: string | null) => (login ? (login.split('@')[0] ?? login) : '');
