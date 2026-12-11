import type { ChatEvent } from '@muxpad/shared';
import { useParams } from '@tanstack/react-router';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ChatRow } from '../components/ChatTranscript';
import {
  type Peer,
  type PeerChat,
  type PeerWhoami,
  listPeers,
  loginName,
  peerChatEvents,
  peerWhoami,
} from '../lib/peers';
import { useDocumentTitle } from '../use-document-title';
import '../components/ChatPane.css';
import '../components/PeerSection.css';
import './PeerChatView.css';

/**
 * A CHAT ON ANOTHER muxpad, READ HERE (docs/team/FEDERATION.md).
 *
 * READ-ONLY, deliberately: there is no composer. Writing into a team chat
 * from the personal UI is exactly the "which muxpad am I typing into?"
 * confusion the owner ruled out, and the federation listener serves only GET.
 * The banner names the instance and who it thinks you are, and links to the
 * chat's own muxpad, which is where writing happens.
 *
 * Refreshes on a timer rather than a socket: the peer is a different server
 * and the federation link is request/response.
 */

const POLL_MS = 5_000;

type Shown = { kind: 'event'; event: ChatEvent } | { kind: 'tools'; id: string; count: number };

/** Tool calls fold into one muted line per run: this is a reading view. */
function fold(events: readonly ChatEvent[]): Shown[] {
  const out: Shown[] = [];
  for (const e of events) {
    if (e.kind === 'tool_use' || e.kind === 'tool_result') {
      if (e.kind === 'tool_result') continue;
      const last = out[out.length - 1];
      if (last?.kind === 'tools') last.count++;
      else out.push({ kind: 'tools', id: `tools-${e.id}`, count: 1 });
      continue;
    }
    if (e.kind === 'user' && e.folded) continue;
    out.push({ kind: 'event', event: e });
  }
  return out;
}

export function PeerChatView() {
  const { peerId, tabId } = useParams({ strict: false }) as { peerId: string; tabId: string };
  const [peer, setPeer] = useState<Peer | null>(null);
  const [me, setMe] = useState<PeerWhoami | null>(null);
  const [chat, setChat] = useState<PeerChat | null>(null);
  const [events, setEvents] = useState<ChatEvent[]>([]);
  const [error, setError] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const stuck = useRef(true);

  const label = peer?.label ?? peerId;
  useDocumentTitle(`${chat?.name ?? 'chat'} · ${label} (other muxpad)`);

  useEffect(() => {
    let live = true;
    listPeers()
      .then((r) => live && setPeer(r.peers.find((p) => p.id === peerId) ?? null))
      .catch(() => {});
    peerWhoami(peerId)
      .then((w) => live && setMe(w))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [peerId]);

  useEffect(() => {
    let live = true;
    setChat(null);
    setEvents([]);
    setError(null);
    stuck.current = true;
    const load = () =>
      peerChatEvents(peerId, tabId)
        .then((r) => {
          if (!live) return;
          setChat(r.chat);
          setEvents(r.events);
          setError(null);
        })
        .catch((e: unknown) => {
          if (live) setError(e instanceof Error ? e.message : String(e));
        });
    void load();
    const t = setInterval(load, POLL_MS);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [peerId, tabId]);

  const shown = useMemo(() => fold(events), [events]);

  // Follow the bottom while the reader is at it, as a chat does.
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-run when the list grows.
  useEffect(() => {
    const el = scrollRef.current;
    if (el && stuck.current) el.scrollTop = el.scrollHeight;
  }, [shown.length]);

  return (
    <div className="peer-chat" data-peer={peerId}>
      <header className="peer-chat-banner">
        <span className="peer-badge">{label}</span>
        <span className="peer-chat-title" dir="auto">
          {chat?.name ?? '…'}
        </span>
        <span className="peer-chat-meta">
          {chat && !chat.mine ? `${loginName(chat.owner)}'s chat · ` : ''}
          on the {label} muxpad{me ? `, as ${me.login}` : ''} · read-only here
        </span>
        {peer?.webUrl && (
          <a
            className="peer-chat-open"
            href={peer.webUrl}
            target="_blank"
            rel="noreferrer noopener"
          >
            Write in {label} ↗
          </a>
        )}
      </header>
      <div
        className="chat-scroll peer-chat-scroll"
        ref={scrollRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          stuck.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
        }}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable region must be keyboard-focusable.
        tabIndex={0}
        role="log"
        aria-label={`Conversation on ${label}`}
      >
        <div className="chat-list">
          {error && <p className="peer-note peer-error">{error}</p>}
          {!error && chat && shown.length === 0 && (
            <p className="peer-note">Nothing said here yet.</p>
          )}
          {shown.map((s) =>
            s.kind === 'tools' ? (
              <p key={s.id} className="peer-chat-tools">
                {s.count} tool call{s.count === 1 ? '' : 's'}
              </p>
            ) : (
              <ChatRow key={s.event.id} event={s.event} />
            ),
          )}
        </div>
      </div>
      <footer className="peer-chat-foot">
        You are reading the <strong>{label}</strong> muxpad. Nothing typed here reaches it.
      </footer>
    </div>
  );
}
