import type { ChatEvent } from '@muxpad/shared';
import { useParams } from '@tanstack/react-router';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ChatDraft, type ChatDraftHandle } from '../components/ChatDraft';
import { ChatRow, QueuedText } from '../components/ChatTranscript';
import { trackKeyboardInset } from '../lib/keyboard-inset';
import { isMobileLayout } from '../lib/mobile-layout';
import {
  type Peer,
  type PeerChat,
  type PeerProblemKind,
  listPeers,
  peerChatEvents,
  peerProblem,
  sendFailure,
  sendPeerMessage,
  setOpenPeerChatTitle,
} from '../lib/peers';
import { useDocumentTitle } from '../use-document-title';
import '../components/ChatPane.css';
import './PeerChatView.css';

/**
 * A CHAT ON ANOTHER muxpad, opened here like any chat (docs/team/FEDERATION.md).
 *
 * THE SAME CHAT SURFACE. No header of its own — a local chat has none either;
 * the rail row (and on a phone, the top bar's name) says which chat this is.
 * The ORDINARY composer: sending posts the message to the peer, which decides
 * on its own whether this person may write here (writes.ts on the peer). A
 * refusal, an unreachable peer or a timeout reads like any failed send: the
 * bubble goes, the words go back into the composer, one line says why.
 *
 * WHAT IS NOT THE SAME, and is not papered over: the peer is a different
 * server and the federation link is request/response, so the agent's reply is
 * not streamed token by token — it lands whole, on the next poll (every 5 s,
 * every 1.5 s for a minute after you send).
 */

const POLL_MS = 5_000;
const EAGER_POLL_MS = 1_500;
const EAGER_FOR_MS = 60_000;

type Shown = { kind: 'event'; event: ChatEvent } | { kind: 'tools'; id: string; names: string[] };

/**
 * Tool calls fold into one muted line per run, NAMING the tools: they cannot
 * be expanded here (the peer sends no results worth reading across), so a bare
 * "3 tool calls" said nothing a reader could use.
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

const userCount = (events: readonly ChatEvent[]) =>
  events.reduce((n, e) => (e.kind === 'user' ? n + 1 : n), 0);

/** A message on its way: shown at once, dropped when the transcript has it. */
interface Outgoing {
  text: string;
  /** User lines in the transcript when it was sent; one more means it landed. */
  baseline: number;
}

export function PeerChatView() {
  const { peerId, tabId } = useParams({ strict: false }) as { peerId: string; tabId: string };
  const [peer, setPeer] = useState<Peer | null>(null);
  const [chat, setChat] = useState<PeerChat | null>(null);
  const [events, setEvents] = useState<ChatEvent[]>([]);
  const [loaded, setLoaded] = useState(false);
  // The raw failure; worded at render so it uses the peer's NAME once known.
  const [failure, setFailure] = useState<unknown>(null);
  const [input, setInput] = useState('');
  const [outgoing, setOutgoing] = useState<Outgoing | null>(null);
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [eagerUntil, setEagerUntil] = useState(0);
  const [composerH, setComposerH] = useState(0);
  const paneRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<HTMLDivElement>(null);
  const stuck = useRef(true);
  const loadRef = useRef<() => void>(() => {});
  const draftRef = useRef<ChatDraftHandle>(null);

  const label = peer?.label ?? peerId;
  const problem: { kind: PeerProblemKind; text: string } | null =
    failure === null ? null : peerProblem(failure, label);
  // The chat's own name, as the peer stores it — never one made up here.
  const title = chat?.name ?? '';
  useDocumentTitle(chat ? `${title} · ${label}` : `${label} · muxpad`);
  // The phone's top bar names the chat, as it does a local one.
  useEffect(() => {
    setOpenPeerChatTitle(title);
  }, [title]);
  useEffect(() => () => setOpenPeerChatTitle(''), []);

  useEffect(() => {
    let live = true;
    listPeers()
      .then((r) => live && setPeer(r.peers.find((p) => p.id === peerId) ?? null))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [peerId]);

  // A different chat starts clean.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset on route change only.
  useEffect(() => {
    setChat(null);
    setEvents([]);
    setFailure(null);
    setLoaded(false);
    setOutgoing(null);
    setNotice(null);
    setInput('');
    stuck.current = true;
  }, [peerId, tabId]);

  useEffect(() => {
    let live = true;
    const load = () =>
      peerChatEvents(peerId, tabId)
        .then((r) => {
          if (!live) return;
          setChat(r.chat);
          setEvents(r.events);
          setLoaded(true);
          setFailure(null);
        })
        .catch((e: unknown) => {
          if (!live) return;
          setLoaded(true);
          setFailure(e);
        });
    loadRef.current = () => void load();
    void load();
    return () => {
      live = false;
    };
  }, [peerId, tabId]);

  // Poll: faster for a minute after a send, so the reply shows up promptly.
  // Gone is gone — asking again will not bring it back.
  const gone = problem?.kind === 'gone';
  useEffect(() => {
    if (gone) return;
    const eager = eagerUntil > Date.now();
    const timer = setInterval(
      () => {
        loadRef.current();
        if (eager && Date.now() > eagerUntil) setEagerUntil(0);
      },
      eager ? EAGER_POLL_MS : POLL_MS,
    );
    return () => clearInterval(timer);
  }, [gone, eagerUntil]);

  // The echo goes when the transcript has the message.
  useEffect(() => {
    if (outgoing && !sending && userCount(events) > outgoing.baseline) setOutgoing(null);
  }, [events, outgoing, sending]);

  const send = () => {
    const text = input.trim();
    if (!text || sending) return;
    setNotice(null);
    setOutgoing({ text, baseline: userCount(events) });
    setInput('');
    setSending(true);
    stuck.current = true;
    sendPeerMessage(peerId, tabId, text)
      .then(() => {
        setEagerUntil(Date.now() + EAGER_FOR_MS);
        loadRef.current();
      })
      .catch((e: unknown) => {
        // As a local send that did not go: the bubble goes, the words come
        // back to the composer, and one line says why.
        setOutgoing(null);
        setInput((prev) => prev || text);
        setNotice(sendFailure(e, label));
      })
      .finally(() => setSending(false));
  };

  // Track the floating composer's height so the log reserves exactly that.
  useEffect(() => {
    const el = composerRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const measure = () => {
      if (el.offsetHeight) setComposerH(el.offsetHeight);
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // The software keyboard lifts the composer, as in a local chat.
  useEffect(() => {
    const pane = paneRef.current;
    if (!pane || !isMobileLayout()) return;
    return trackKeyboardInset(pane, { viewport: window.visualViewport ?? null });
  }, []);

  // Auto-grow the composer as a local chat's does (ChatPane): content height,
  // capped by the CSS max-height, scrolling only past it.
  // biome-ignore lint/correctness/useExhaustiveDependencies: input is the resize trigger.
  useLayoutEffect(() => {
    const el = draftRef.current?.el();
    if (!el) return;
    el.style.height = 'auto';
    // No box to measure (hidden, or not laid out): leave it at its natural size.
    if (!el.scrollHeight) return;
    const max = Number.parseFloat(getComputedStyle(el).maxHeight) || Number.POSITIVE_INFINITY;
    el.style.height = `${el.scrollHeight}px`;
    el.style.overflowY = el.scrollHeight > max ? 'auto' : 'hidden';
  }, [input]);

  const shown = useMemo(() => fold(events), [events]);

  // Follow the bottom while the reader is at it, as a chat does.
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-run when the list grows.
  useEffect(() => {
    const el = scrollRef.current;
    if (el && stuck.current) el.scrollTop = el.scrollHeight;
  }, [shown.length, outgoing]);

  const canSend = !!input.trim() && !sending && !gone;

  return (
    <div className="chat-pane peer-chat" data-peer={peerId} ref={paneRef}>
      <div
        className="chat-scroll"
        ref={scrollRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          stuck.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
        }}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable region must be keyboard-focusable.
        tabIndex={0}
        role="log"
        aria-label={title || 'Conversation'}
      >
        <div className="chat-list">
          {problem && (
            <p className="peer-chat-problem" data-kind={problem.kind} aria-live="polite">
              {problem.text}
            </p>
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
          {outgoing ? (
            <div
              className="chat-turn chat-turn-arrive chat-turn-user"
              data-sending={sending || undefined}
            >
              <div className="chat-bubble" dir="auto">
                <QueuedText text={outgoing.text} />
              </div>
            </div>
          ) : null}
          <div
            className="chat-composer-reserve"
            aria-hidden="true"
            style={
              composerH
                ? { height: `calc(${composerH + 14}px + var(--chat-keyboard-inset, 0px))` }
                : undefined
            }
          />
        </div>
      </div>
      <div className="chat-composer-wrap" ref={composerRef}>
        {notice ? <div className="chat-notice -danger">{notice}</div> : null}
        <div className="chat-composer">
          <div className="chat-composer-main">
            <ChatDraft
              ref={draftRef}
              className="chat-input"
              value={input}
              corpus={[]}
              disabled={gone || (!loaded && !chat)}
              placeholder="Message…"
              onChange={(text) => {
                setInput(text);
                if (notice) setNotice(null);
              }}
              onCaret={() => {}}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && !isMobileLayout()) {
                  e.preventDefault();
                  send();
                }
              }}
              aria={{ 'aria-label': 'Message' }}
            />
            <button
              type="button"
              className="chat-send"
              onClick={send}
              disabled={!canSend}
              aria-label="Send"
              title="Send"
            >
              <span className="chat-send-glyph" aria-hidden="true">
                ↑
              </span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
