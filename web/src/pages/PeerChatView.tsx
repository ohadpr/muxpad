import { useParams } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import {
  PEERS_CHANGED_EVENT,
  type Peer,
  type PeerRail,
  listPeers,
  peerProblem,
  peerRail,
  setOpenPeerChatTitle,
} from '../lib/peers';
import { useDocumentTitle } from '../use-document-title';
import './PeerChatView.css';

/**
 * A CHAT ON ANOTHER muxpad, rendered BY THAT muxpad (docs/team/FEDERATION.md).
 *
 * NOT A LOOKALIKE. The first version was a page of its own borrowing a row and
 * a draft box from ChatPane — and every capability ChatPane has (uploads,
 * forking, approvals, question cards, voice, streaming, Stop) was one more
 * thing to grow back, found missing one at a time. ChatPane binds to its own
 * origin (~60 same-origin endpoints and two sockets, no transport seam), and
 * the peer owns the rows, so the honest way to have ALL of it is to let the
 * peer draw its own chat: an iframe of `<peer>/w/<ws>/t/<tab>?embed=1`. That
 * is lib/embed's existing mode — "the SAME chat at the SAME url with the
 * chrome off" — used the same way by apps that embed their chat.
 *
 * IDENTITY is the peer's own sign-in: the browser's direct tailnet connection,
 * named by the peer's `tailscale serve` (WhoIs; client-sent identity headers
 * are stripped). The peer enforces everything itself. Nothing passes through
 * this server.
 *
 * IT MUST NOT LOOK LIKE ANOTHER APP, so the frame is told this window's theme
 * (`&theme=`, honoured only in an embed — settings.ts `guestTheme`). The theme
 * is latched in the framed document at load, so a theme switch here RELOADS
 * the frame with the new value: a theme switch is rare, the framed chat keeps
 * its draft (ChatPane stores it) and restores its place, and a reload is the
 * one mechanism that cannot leave the two documents disagreeing. postMessage
 * would avoid the reload at the cost of a second, live channel into the frame.
 *
 * The rail and its rows stay native (NavTree `RemoteInstances`); this is the
 * chat BODY only.
 */

/** The theme this window is painting right now, resolved (never "system"). */
function paintedTheme(): string {
  return document.documentElement.dataset.theme ?? '';
}

/** Follow this window's theme, so the frame can be re-told when it changes. */
function usePaintedTheme(): string {
  const [theme, setTheme] = useState(paintedTheme);
  useEffect(() => {
    const el = document.documentElement;
    const mo = new MutationObserver(() => setTheme(paintedTheme()));
    mo.observe(el, { attributes: true, attributeFilter: ['data-theme'] });
    return () => mo.disconnect();
  }, []);
  return theme;
}

/** Where the peer's own UI shows this chat, chrome off, in `theme`. */
export function peerEmbedUrl(
  webUrl: string,
  rail: Pick<PeerRail, 'workspaces' | 'tabs'>,
  tabId: string,
  theme: string,
): { url: string; name: string } | null {
  for (const w of rail.workspaces) {
    const t = (rail.tabs[w.id] ?? []).find((x) => x.id === tabId);
    if (!t) continue;
    let base: string;
    try {
      base = new URL(webUrl).origin;
    } catch {
      base = webUrl.replace(/\/+$/, '');
    }
    const q = new URLSearchParams({ embed: '1' });
    if (theme) q.set('theme', theme);
    return {
      url: `${base}/w/${encodeURIComponent(w.slug)}/t/${encodeURIComponent(t.slug)}?${q}`,
      name: t.name,
    };
  }
  return null;
}

function railHasTab(rail: PeerRail | null, tabId: string): boolean {
  if (!rail) return false;
  return rail.workspaces.some((w) => (rail.tabs[w.id] ?? []).some((t) => t.id === tabId));
}

export function PeerChatView() {
  const { peerId, tabId } = useParams({ strict: false }) as { peerId: string; tabId: string };
  const [peer, setPeer] = useState<Peer | null>(null);
  const [peersLoaded, setPeersLoaded] = useState(false);
  const [rail, setRail] = useState<PeerRail | null>(null);
  const [railLoading, setRailLoading] = useState(true);
  const [failure, setFailure] = useState<unknown>(null);
  const [reloadGen, setReloadGen] = useState(0);
  const reqIdRef = useRef(0);
  const loadedPeerRef = useRef<string | null>(null);
  const loadedGenRef = useRef(-1);
  const theme = usePaintedTheme();

  useEffect(() => {
    const onChanged = () => setReloadGen((n) => n + 1);
    window.addEventListener(PEERS_CHANGED_EVENT, onChanged);
    return () => window.removeEventListener(PEERS_CHANGED_EVENT, onChanged);
  }, []);

  // Re-fetch when switching peers, when Settings updates peers, OR when
  // navigating to a tabId not present in the cached rail (e.g. a chat just
  // created via the peer workspace "+" button while already on this peer).
  // biome-ignore lint/correctness/useExhaustiveDependencies: rail is checked to avoid refetching already-known tabs on the same peer.
  useEffect(() => {
    const peerChanged = loadedPeerRef.current !== peerId;
    const genChanged = loadedGenRef.current !== reloadGen;
    if (!peerChanged && !genChanged && rail !== null && railHasTab(rail, tabId)) return;
    const seq = ++reqIdRef.current;
    loadedPeerRef.current = peerId;
    if (peerChanged) {
      loadedGenRef.current = -1;
      setPeer(null);
      setPeersLoaded(false);
      setRail(null);
    }
    setRailLoading(true);
    setFailure(null);
    Promise.all([
      listPeers().then(
        (r) => ({ ok: true as const, peers: r.peers }),
        (e: unknown) => ({ ok: false as const, error: e }),
      ),
      peerRail(peerId).then(
        (r) => ({ ok: true as const, rail: r }),
        (e: unknown) => ({ ok: false as const, error: e }),
      ),
    ]).then(([pRes, rRes]) => {
      if (seq !== reqIdRef.current) return;
      if (pRes.ok) {
        setPeer(pRes.peers.find((p) => p.id === peerId) ?? null);
        setPeersLoaded(true);
      } else {
        setFailure(pRes.error);
      }
      if (rRes.ok) {
        setRail(rRes.rail);
        if (pRes.ok) {
          loadedGenRef.current = reloadGen;
          setFailure(null);
        }
      } else {
        setRail(null);
        setFailure(rRes.error);
      }
      setRailLoading(false);
    });
    return () => {
      // Invalidates any in-flight request when deps change or unmount occurs.
      reqIdRef.current++;
    };
  }, [peerId, tabId, reloadGen]);

  const matchedPeer = peer?.id === peerId ? peer : null;
  const label = matchedPeer?.label ?? peerId;
  const target =
    matchedPeer?.webUrl && rail ? peerEmbedUrl(matchedPeer.webUrl, rail, tabId, theme) : null;
  const name = target?.name ?? '';
  useDocumentTitle(name ? `${name} · ${label}` : `${label} · muxpad`);
  useEffect(() => {
    setOpenPeerChatTitle(name);
  }, [name]);
  useEffect(() => () => setOpenPeerChatTitle(''), []);

  // The only things said here are why there is no chat to show.
  const note =
    failure !== null
      ? peerProblem(failure, label).text
      : peersLoaded && !matchedPeer
        ? `${label} is no longer set up on this muxpad (Settings → Other muxpads).`
        : matchedPeer && !matchedPeer.webUrl
          ? `Add ${label}’s web address in Settings → Other muxpads to open its chats here.`
          : !railLoading && matchedPeer?.webUrl && rail && !target
            ? `This chat isn’t on ${label} any more — it was deleted, or made private.`
            : null;

  return (
    <div className="peer-chat" data-peer={peerId}>
      {target ? (
        <iframe
          // A new url (another chat, or a theme switch) is a new document.
          key={target.url}
          className="peer-chat-frame"
          src={target.url}
          title={name}
          allow="clipboard-read; clipboard-write; microphone; fullscreen"
        />
      ) : note ? (
        <p className="peer-chat-note" aria-live="polite">
          {note}
        </p>
      ) : null}
    </div>
  );
}
