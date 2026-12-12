import type { Tab, Workspace } from '@muxpad/shared';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

/**
 * A chat on the team instance was in the sidebar tree and NOWHERE ELSE — not
 * in Activity, not in ⌘K — because the corpus those read came off a local
 * route. These hold the flattening that fixed it, and the two ways a peer can
 * be absent without taking the search box down with it.
 */
const state = vi.hoisted(() => ({
  peers: null as unknown,
  rails: {} as Record<string, unknown>,
  railCalls: 0,
}));

vi.mock('./peers', () => ({
  PEERS_CHANGED_EVENT: 'muxpad:peers-changed',
  listPeers: async () => {
    if (state.peers instanceof Error) throw state.peers;
    return state.peers;
  },
  peerRail: async (id: string) => {
    state.railCalls += 1;
    const r = state.rails[id];
    if (r instanceof Error) throw r;
    return r;
  },
}));

const { loadPeerChats, resetPeerChats } = await import('./peer-chats');

const ws = (id: string, name: string) => ({ id, slug: id, name }) as Workspace;
const tab = (id: string, name: string) => ({ id, slug: id, name }) as Tab;

beforeEach(() => {
  resetPeerChats();
  state.railCalls = 0;
  state.peers = { peers: [] };
  state.rails = {};
});
afterEach(() => vi.useRealTimers());

it('stamps every row with the peer it came from, and keeps the peer’s own names', async () => {
  state.peers = { peers: [{ id: 'team', label: 'Trayo', webUrl: null }] };
  state.rails.team = {
    me: 'u1',
    workspaces: [ws('w1', 'Shared'), ws('w2', 'Mine')],
    tabs: { w1: [tab('t1', 'Deploy')], w2: [tab('t2', 'Notes')] },
    users: [],
  };
  const rows = await loadPeerChats(true);
  expect(rows.map((r) => [r.tabId, r.tabName, r.workspaceName, r.peerId, r.peerLabel])).toEqual([
    ['t1', 'Deploy', 'Shared', 'team', 'Trayo'],
    ['t2', 'Notes', 'Mine', 'team', 'Trayo'],
  ]);
});

it('a workspace the peer listed with no chats contributes no rows', async () => {
  state.peers = { peers: [{ id: 'team', label: 'Trayo', webUrl: null }] };
  state.rails.team = { me: 'u1', workspaces: [ws('w1', 'Shared')], tabs: {}, users: [] };
  expect(await loadPeerChats(true)).toEqual([]);
});

it('one unreachable peer does not empty the others', async () => {
  state.peers = {
    peers: [
      { id: 'down', label: 'Down', webUrl: null },
      { id: 'up', label: 'Up', webUrl: null },
    ],
  };
  state.rails.down = new Error('ECONNREFUSED');
  state.rails.up = {
    me: 'u1',
    workspaces: [ws('w1', 'Shared')],
    tabs: { w1: [tab('t1', 'Deploy')] },
    users: [],
  };
  const rows = await loadPeerChats(true);
  expect(rows.map((r) => r.peerId)).toEqual(['up']);
});

it('an install with no /api/peers — a team app, or an older server — is a quiet empty', async () => {
  state.peers = new Error('404');
  expect(await loadPeerChats(true)).toEqual([]);
});

it('holds its answer briefly, so two lists opening together are one round trip', async () => {
  state.peers = { peers: [{ id: 'team', label: 'Trayo', webUrl: null }] };
  state.rails.team = {
    me: 'u1',
    workspaces: [ws('w1', 'Shared')],
    tabs: { w1: [tab('t1', 'Deploy')] },
    users: [],
  };
  await loadPeerChats();
  await loadPeerChats();
  expect(state.railCalls).toBe(1);
});

it('coalesces concurrent loads into one request', async () => {
  state.peers = { peers: [{ id: 'team', label: 'Trayo', webUrl: null }] };
  state.rails.team = {
    me: 'u1',
    workspaces: [ws('w1', 'Shared')],
    tabs: { w1: [tab('t1', 'Deploy')] },
    users: [],
  };
  await Promise.all([loadPeerChats(true), loadPeerChats(true), loadPeerChats(true)]);
  expect(state.railCalls).toBe(1);
});
