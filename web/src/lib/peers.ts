import type { ChatEvent, Tab, Workspace } from '@muxpad/shared';
import { ApiError, req } from '../api';

/**
 * OTHER muxpad INSTANCES — the personal side of federation
 * (docs/team/FEDERATION.md). A peer's chats are NOT this muxpad's chats: they
 * live in the peer's database and are filtered there for the person the peer's
 * whois names. What is drawn here is what the peer itself would draw.
 */

export interface Peer {
  id: string;
  label: string;
  /** The peer's own UI, where writing happens. */
  webUrl: string | null;
}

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
  /** Where it opens in the peer's own UI. Absent from an older peer. */
  path?: string | null;
  /** Its clock ran out (the peer's own rule) — "older chats". Absent = live. */
  done?: boolean;
}

export interface PeerWhoami {
  login: string;
  role: 'member' | 'admin';
}

/**
 * Settings → Other muxpads saved, edited or removed a peer. The rail listens
 * and re-reads `/api/peers`, so a new peer appears without a reload.
 */
export const PEERS_CHANGED_EVENT = 'muxpad:peers-changed';
export const announcePeersChanged = () => window.dispatchEvent(new Event(PEERS_CHANGED_EVENT));

export const listPeers = () => req<{ peers: Peer[] }>('/api/peers');

export const peerWhoami = (peer: string) =>
  req<PeerWhoami>(`/api/peers/${encodeURIComponent(peer)}/whoami`);

export const peerChatEvents = (peer: string, tabId: string) =>
  req<{ chat: PeerChat; events: ChatEvent[]; complete: boolean }>(
    `/api/peers/${encodeURIComponent(peer)}/chats/${encodeURIComponent(tabId)}/events`,
  );

/**
 * THE PEER'S RAIL, verbatim: the team app's own `GET /api/workspaces` and
 * `GET /api/tabs?workspaceId=` for this person, decorated, ordered and filtered
 * there. Drawn with the same components as a local rail — nothing renamed,
 * regrouped or added.
 */
export interface PeerRail {
  /** The caller's user id on the peer. */
  me: string;
  workspaces: Workspace[];
  tabs: Record<string, Tab[]>;
  /** The owners of the listed chats, for the owner chip. */
  users: { id: string; email: string; name: string | null }[];
}

export const peerRail = (peer: string) =>
  req<PeerRail>(`/api/peers/${encodeURIComponent(peer)}/rail`);

/** A new chat in one of the peer's workspaces, as its own "+" makes one. */
export const createPeerChat = (peer: string, workspaceId: string) =>
  req<Tab>(
    `/api/peers/${encodeURIComponent(peer)}/workspaces/${encodeURIComponent(workspaceId)}/chats`,
    { method: 'POST', body: '{}' },
  );

/**
 * Send a message into a peer chat. The PEER decides whether this person may
 * (its own canActOnTab); a refusal comes back as an ApiError like any other.
 */
export const sendPeerMessage = (peer: string, tabId: string, text: string) =>
  req<{ ok: true; queued: boolean }>(
    `/api/peers/${encodeURIComponent(peer)}/chats/${encodeURIComponent(tabId)}/messages`,
    { method: 'POST', body: JSON.stringify({ text }) },
  );

/**
 * Why a send did not go, in the words a local failed send uses. A send has
 * three ways to fail that a person can act on — the other muxpad is not
 * there, it said no, or it did not answer — and none of them needs the word
 * "federation".
 */
export function sendFailure(e: unknown, label: string): string {
  const code = e instanceof ApiError ? e.code : null;
  const msg = e instanceof Error ? e.message : String(e);
  if (code === 'peer_unreachable')
    return /timeout|timed out|aborted/i.test(msg)
      ? `Not sent — ${label} didn’t answer in time. Try again.`
      : `Not sent — can’t reach ${label}. Try again.`;
  if (code === 'forbidden') return `Not sent — ${label} doesn’t let you write in this chat.`;
  if (code === 'not_admitted' || code === 'disabled' || code === 'unidentified')
    return `Not sent — ${label} won’t accept messages from you.`;
  if (e instanceof ApiError && e.status === 404)
    return `Not sent — this chat isn’t on ${label} any more.`;
  if (e instanceof ApiError && e.status === 409) return `Not sent — ${msg}`;
  return `Not sent — ${msg}`;
}

// ── The open peer chat's name, for the phone's header ─────────────────────
// A local chat's name reaches MobileChatHeader from the tab store; a peer chat
// has no row there, so the view publishes it here.
let openTitle = '';
const titleListeners = new Set<() => void>();
export function setOpenPeerChatTitle(title: string): void {
  if (title === openTitle) return;
  openTitle = title;
  for (const l of titleListeners) l();
}
export const openPeerChatTitle = () => openTitle;
export function subscribeOpenPeerChatTitle(l: () => void): () => void {
  titleListeners.add(l);
  return () => titleListeners.delete(l);
}

export type PeerProblemKind = 'unreachable' | 'unknown-you' | 'refused' | 'gone' | 'other';

/**
 * What went wrong talking to a peer, as a sentence a person would say, and
 * what to do. Every failure in the federation UI goes through here so the
 * rail, the chat view and Settings agree on words.
 */
export function peerProblem(e: unknown, label: string): { kind: PeerProblemKind; text: string } {
  const code = e instanceof ApiError ? e.code : null;
  const status = e instanceof ApiError ? e.status : 0;
  if (code === 'peer_unreachable')
    return {
      kind: 'unreachable',
      text: `Can’t reach ${label} — it may be off, or this machine is off the tailnet. Settings → Other muxpads can check why.`,
    };
  if (code === 'unidentified')
    return {
      kind: 'unknown-you',
      text: `${label} can’t tell who you are. Settings → Other muxpads says why.`,
    };
  if (code === 'not_admitted' || code === 'disabled')
    return {
      kind: 'refused',
      text: `${label} knows you but won’t let you in — an admin there has to admit you.`,
    };
  if (status === 404 && e instanceof Error && /^no peer /.test(e.message))
    return {
      kind: 'gone',
      text: `${label} is no longer set up on this muxpad (Settings → Other muxpads).`,
    };
  if (status === 404)
    return {
      kind: 'gone',
      text: `This chat isn’t on ${label} any more — it was deleted, or made private.`,
    };
  const msg = e instanceof Error ? e.message : String(e);
  return { kind: 'other', text: `${label} answered with an error: ${msg}` };
}
