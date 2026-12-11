import type { ChatEvent } from '@muxpad/shared';
import { useParams } from '@tanstack/react-router';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ChatRow } from '../components/ChatTranscript';
import {
  type Peer,
  type PeerChat,
  type PeerProblemKind,
  type PeerWhoami,
  chatTitle,
  listPeers,
  ownerPhrase,
  peerChatEvents,
  peerChatHref,
  peerProblem,
  peerWhoami,
} from '../lib/peers';
import { useDocumentTitle } from '../use-document-title';
import '../components/ChatPane.css';
import './PeerChatView.css';

/**
 * A CHAT ON ANOTHER muxpad, READ HERE (docs/team/FEDERATION.md).
 *
 * READ-ONLY, deliberately, and SAID BEFORE ANYONE TRIES. Where the composer
 * would be there is a dock of the same size that says where replies are
 * written, with the one action that does it: open THIS chat in the peer's own
 * UI (a deep link when the peer reports the chat's path, the peer's front
 * page otherwise). Rejected: a disabled textarea — it invites typing and then
 * refuses, which is the discovered-after failure this has to prevent — and
 * writing through, which needs a POST route on the listener that was
 * deliberately not built (FEDERATION.md, Writes).
 *
 * WHEN THE PEER GOES AWAY MID-READ, what was loaded stays on screen under a
 * line saying what happened: "can't reach Team, retrying" (polling goes on),
 * or "this chat isn't on Team any more" (polling stops — it will not come
 * back by asking again).
 *
 * Refreshes on a timer rather than a socket: the peer is a different server
 * and the federation link is request/response.
 */

const POLL_MS = 5_000;

type Shown = { kind: 'event'; event: ChatEvent } | { kind: 'tools'; id: string; names: string[] };

/**
 * Tool calls fold into one muted line per run, NAMING the tools: they cannot
 * be expanded here (the peer sends no results worth reading across), so a bare
 * "3 tool calls" said nothing a reader could use. "Ran Bash ×2, Read" says
 * what the agent was doing.
 */
function fold(events: readonly ChatEvent[]): Shown[] {
  const out: Shown[] = [];
  for (const e of events) {
    if (e.kind === 'tool_use' || e.kind === 'tool_result') {
      if (e.kind === 'tool_result') continue;
      const name = (e as { name?: unknown }).name;
      const n = typeof name === 'string' && name ? name : 'a tool';
      const last = out[out.length - 1];
      if (last?.kind === 'tools') last.names.push(n);
      else out.push({ kind: 'tools', id: `tools-${e.id}`, names: [n] });
      continue;
    }
    if (e.kind === 'user' && e.folded) continue;
    out.push({ kind: 'event', event: e });
  }
  return out;
}

export function toolsLine(names: readonly string[]): string {
  const counts = new Map<string, number>();
  for (const n of names) counts.set(n, (counts.get(n) ?? 0) + 1);
  const parts = [...counts].map(([n, k]) => (k > 1 ? `${n} ×${k}` : n));
  const shown = parts.slice(0, 4).join(', ');
  return `Ran ${shown}${parts.length > 4 ? `, +${parts.length - 4} more` : ''}`;
}

const clock = (t: number) =>
  new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

export function PeerChatView() {
  const { peerId, tabId } = useParams({ strict: false }) as { peerId: string; tabId: string };
  const [peer, setPeer] = useState<Peer | null>(null);
  const [me, setMe] = useState<PeerWhoami | null>(null);
  const [chat, setChat] = useState<PeerChat | null>(null);
  const [events, setEvents] = useState<ChatEvent[]>([]);
  const [complete, setComplete] = useState(true);
  const [loadedAt, setLoadedAt] = useState<number | null>(null);
  // The raw failure; worded at render so it uses the peer's NAME once known
  // (the first poll can fail before /api/peers answers).
  const [failure, setFailure] = useState<unknown>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const stuck = useRef(true);

  const label = peer?.label ?? peerId;
  const problem: { kind: PeerProblemKind; text: string } | null =
    failure === null ? null : peerProblem(failure, label);
  const title = chat ? chatTitle(chat).text : null;
  // What a person would say: what it is, whose, and where.
  useDocumentTitle(
    chat
      ? `${title} — ${ownerPhrase(chat)} on ${label}`
      : problem?.kind === 'gone'
        ? `Gone from ${label}`
        : `Reading a chat on ${label}`,
  );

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
    let timer: ReturnType<typeof setInterval> | null = null;
    setChat(null);
    setEvents([]);
    setFailure(null);
    setLoadedAt(null);
    setComplete(true);
    stuck.current = true;
    const load = () =>
      peerChatEvents(peerId, tabId)
        .then((r) => {
          if (!live) return;
          setChat(r.chat);
          setEvents(r.events);
          setComplete(r.complete !== false);
          setLoadedAt(Date.now());
          setFailure(null);
        })
        .catch((e: unknown) => {
          if (!live) return;
          setFailure(e);
          // Gone is gone: asking every 5 s will not bring it back.
          if (peerProblem(e, '').kind === 'gone' && timer) {
            clearInterval(timer);
            timer = null;
          }
        });
    void load();
    timer = setInterval(load, POLL_MS);
    return () => {
      live = false;
      if (timer) clearInterval(timer);
    };
  }, [peerId, tabId]);

  const shown = useMemo(() => fold(events), [events]);
  // No reply link to a chat that is gone: it would open a front page that
  // does not have it either.
  const replyHref = problem?.kind === 'gone' ? null : peerChatHref(peer, chat);

  // Follow the bottom while the reader is at it, as a chat does.
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-run when the list grows.
  useEffect(() => {
    const el = scrollRef.current;
    if (el && stuck.current) el.scrollTop = el.scrollHeight;
  }, [shown.length]);

  return (
    <div className="peer-chat" data-peer={peerId}>
      <header className="peer-chat-banner">
        {/* Where it lives, in the rail's own words: the instance's name and
            the same quiet "remote" chip its heading carries. */}
        <span className="peer-chat-eyebrow">
          <span className="peer-chat-where">{label}</span>
          <span className="navtree-remote-chip">remote</span>
        </span>
        <span
          className="peer-chat-title"
          dir="auto"
          data-untitled={chat && chatTitle(chat).untitled ? true : undefined}
        >
          {title ?? (problem ? (problem.kind === 'gone' ? 'Chat not found' : 'Not loaded') : '…')}
        </span>
        {chat && (
          <span className="peer-chat-meta">
            {ownerPhrase(chat).replace(/^./, (x) => x.toUpperCase())}
            {chat.workspace ? ` · ${chat.workspace.name}` : ''}
            {me ? ` · you’re ${me.login} there` : ''}
          </span>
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
          {problem && (
            <p className="peer-chat-problem" data-kind={problem.kind} aria-live="polite">
              {problem.text}
              {loadedAt
                ? problem.kind === 'gone'
                  ? ` Below is the copy loaded at ${clock(loadedAt)}.`
                  : ` Showing what was loaded at ${clock(loadedAt)}; trying again.`
                : ''}
            </p>
          )}
          {!complete && (
            <p className="peer-chat-note">
              A long chat — this is its most recent part.{' '}
              {replyHref ? (
                <a href={replyHref} target="_blank" rel="noreferrer noopener">
                  The whole history is on {label} ↗
                </a>
              ) : (
                `The whole history is on ${label}.`
              )}
            </p>
          )}
          {!problem && !chat && <p className="peer-chat-note">Loading from {label}…</p>}
          {chat && shown.length === 0 && (
            <p className="peer-chat-note">No messages in this chat yet.</p>
          )}
          {shown.map((s) =>
            s.kind === 'tools' ? (
              <p key={s.id} className="peer-chat-tools">
                {toolsLine(s.names)}
              </p>
            ) : (
              <ChatRow key={s.event.id} event={s.event} />
            ),
          )}
        </div>
      </div>
      {/* WHERE THE COMPOSER WOULD BE: the same place, the same size, so the
          eye that goes there to reply finds out first — not after typing. */}
      <footer className="peer-chat-dock" aria-label="Replying">
        <div className="peer-chat-dock-text">
          <strong>Read-only here.</strong> This chat lives on {label}; replies are written there.
        </div>
        {problem?.kind === 'gone' ? null : replyHref ? (
          <a className="peer-chat-reply" href={replyHref} target="_blank" rel="noreferrer noopener">
            Reply in {label} ↗
          </a>
        ) : peer && !peer.webUrl ? (
          <span className="peer-chat-dock-hint">
            Add {label}’s web address in Settings → Other muxpads to get a reply link here.
          </span>
        ) : null}
      </footer>
    </div>
  );
}
