import { useEffect, useState } from 'react';
import { type SearchableTab, toSearchableTabs } from './nav-search';
import { PEERS_CHANGED_EVENT, listPeers, peerRail } from './peers';

/**
 * THE PEERS' CHATS, IN THIS INSTALL'S CORPUS — so Activity and ⌘K hold every
 * chat you have, not only the ones on this machine.
 *
 * The rail already draws a peer's tree from `GET /api/peers/:id/rail` (the
 * peer's OWN `/api/workspaces` + `/api/tabs`, decorated there). Activity and
 * the palette read a flat corpus instead (lib/nav-search `SearchableTab`), and
 * before this they read only `/api/tabs/all` — a local route — so a chat on
 * the team instance was reachable from the tree and from nowhere else. You
 * could see it in the sidebar and then fail to find it by name.
 *
 * So the same rail is flattened with the same `toSearchableTabs` the local
 * groups go through, with `peerId`/`peerLabel` stamped on, and the rows merge
 * into the corpus unchanged. Ranking, recency, sections, the unread filter and
 * the row component are all the local ones — nothing about a peer row is a
 * special case except WHERE it routes and the two server routes (previews,
 * archive search) that cannot speak for it.
 *
 * ─── IT IS A SECOND REQUEST PER PEER, SO IT IS NOT PAID EAGERLY ──────────────
 * Held module-level and shared by every consumer, coalesced, skipped while the
 * held answer is younger than STALE_MS, and refreshed on a slow interval only
 * while something is mounted that shows it. A peer is across a tailnet; the
 * cost of asking is a round trip, not a query.
 *
 * A peer that is unreachable, that does not know you, or that refuses
 * contributes NOTHING and is not an error here: the rail is the surface that
 * explains a broken peer (NavTree draws `peerProblem`), and a search box is
 * not the place to learn your tailnet is down. Same for a TEAM install, which
 * has no `/api/peers` at all.
 */
const STALE_MS = 15_000;
const REFRESH_MS = 60_000;

let held: SearchableTab[] = [];
let loadedAt = 0;
let inflight: Promise<SearchableTab[]> | null = null;
const listeners = new Set<(rows: SearchableTab[]) => void>();

/** Test seam — forget everything learned about peers. */
export function resetPeerChats(): void {
  held = [];
  loadedAt = 0;
  inflight = null;
}

export function cachedPeerChats(): SearchableTab[] {
  return held;
}

export function subscribePeerChats(fn: (rows: SearchableTab[]) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function publish(rows: SearchableTab[]): void {
  held = rows;
  loadedAt = Date.now();
  for (const l of listeners) l(rows);
}

/** The peer's rows as this install may hold them — see the call site. */
function peerRows(rows: SearchableTab[]): SearchableTab[] {
  return rows.map((r) => ({ ...r, paneIds: [] }));
}

export async function loadPeerChats(force = false): Promise<SearchableTab[]> {
  if (!force && Date.now() - loadedAt < STALE_MS) return held;
  if (inflight) return inflight;
  inflight = (async () => {
    try {
      const { peers } = await listPeers();
      const list = Array.isArray(peers) ? peers : [];
      if (list.length === 0) {
        publish([]);
        return [];
      }
      const rails = await Promise.all(
        list.map((p) =>
          peerRail(p.id)
            .then((rail) => ({ peer: p, rail }))
            // One dead peer must not empty the others' rows.
            .catch(() => null),
        ),
      );
      const rows: SearchableTab[] = [];
      for (const got of rails) {
        if (!got) continue;
        const { peer, rail } = got;
        rows.push(
          // PANE IDS DROPPED. They are the peer's, and the only thing this
          // install does with a pane id is resolve a hit in ITS OWN archive to
          // a tab and hand the pane off on arrival (lib/use-session-search's
          // `livePanes`, `openResult`). Neither can be true of a peer's pane,
          // and keeping them would let a local archive hit claim to be live in
          // a chat on another machine.
          ...peerRows(
            toSearchableTabs(
              (rail.workspaces ?? []).map((w) => ({
                id: w.id,
                slug: w.slug,
                name: w.name,
                tabs: rail.tabs?.[w.id] ?? [],
                peerId: peer.id,
                peerLabel: peer.label,
              })),
            ),
          ),
        );
      }
      publish(rows);
      return rows;
    } catch {
      // No `/api/peers` (an older server, or a team install): no peer rows,
      // and the held answer — which is `[]` — stands. Stamp the time anyway so
      // an install without peers does not retry on every mount.
      publish(held);
      return held;
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

/**
 * Every peer chat, for the corpus. First render answers from the held rows, so
 * a list that was already showing them does not blink on the way back.
 */
export function usePeerChats(): SearchableTab[] {
  const [rows, setRows] = useState(cachedPeerChats);
  useEffect(() => {
    const off = subscribePeerChats(setRows);
    void loadPeerChats();
    const timer = window.setInterval(() => void loadPeerChats(true), REFRESH_MS);
    const onPeers = () => void loadPeerChats(true);
    window.addEventListener(PEERS_CHANGED_EVENT, onPeers);
    return () => {
      off();
      window.clearInterval(timer);
      window.removeEventListener(PEERS_CHANGED_EVENT, onPeers);
    };
  }, []);
  return rows;
}
