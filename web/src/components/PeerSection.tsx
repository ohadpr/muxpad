import { Link, useRouterState } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import {
  PEERS_CHANGED_EVENT,
  type Peer,
  type PeerChat,
  type PeerScope,
  chatTitle,
  listPeers,
  ownerPhrase,
  ownerWord,
  peerChats,
  peerProblem,
  storeScope,
  storedScope,
} from '../lib/peers';
import { activeAge } from '../lib/short-age';
import './PeerSection.css';

/**
 * ANOTHER muxpad'S CHATS, BELOW THIS ONE'S (docs/team/FEDERATION.md).
 *
 * One section per configured peer, after every local workspace, never mixed
 * into one: a person must never be unsure which muxpad they are reading. So
 * the section has its own colour stripe and its header says, in this order:
 *
 *   1. ON ANOTHER MUXPAD — the eyebrow. It was the least legible thing in the
 *      first version ("TEAM other muxpad mine" read as three unrelated
 *      words), and it is the whole point of the section.
 *   2. which one — the peer's name, as the section's title.
 *   3. which chats — a two-option segmented control, both options visible,
 *      so it reads as a choice and not as a label. It was a single pill whose
 *      text ("mine") looked like a caption.
 *
 * Rows do not repeat the instance (the stripe and the header already say it;
 * a letter square on every row said nothing). They carry the OWNER instead,
 * which on someone else's instance is the interesting fact.
 *
 * Renders NOTHING when no peer is configured (the solo default): one GET of
 * `/api/peers` that answers `[]`, and no DOM.
 */

const POLL_MS = 20_000;

export function PeerSections({ onNavigate }: { onNavigate?: () => void }) {
  const [peers, setPeers] = useState<Peer[]>([]);
  useEffect(() => {
    let live = true;
    // Through a resolved promise, so even a synchronous failure (a test's
    // module mock without this export) is a quiet "no peers", never a crash
    // of the rail it sits in.
    const load = () =>
      Promise.resolve()
        .then(listPeers)
        .then((r) => {
          if (live) setPeers(Array.isArray(r?.peers) ? r.peers : []);
        })
        .catch(() => {
          // An older server without /api/peers, or a team install (not
          // mounted): no peers, and no noise.
        });
    void load();
    // Settings → Other muxpads added, edited or removed one.
    window.addEventListener(PEERS_CHANGED_EVENT, load);
    return () => {
      live = false;
      window.removeEventListener(PEERS_CHANGED_EVENT, load);
    };
  }, []);
  if (!peers.length) return null;
  return (
    <>
      {peers.map((p) => (
        <PeerSection key={p.id} peer={p} {...(onNavigate ? { onNavigate } : {})} />
      ))}
    </>
  );
}

function PeerSection({ peer, onNavigate }: { peer: Peer; onNavigate?: () => void }) {
  const [scope, setScope] = useState<PeerScope>(() => storedScope(peer.id));
  // The list AND the scope it answers: after a switch, the old list stays on
  // screen (dimmed, aria-busy) until the new one lands, rather than a list for
  // one scope sitting under the other scope's pressed button.
  const [loaded, setLoaded] = useState<{ scope: PeerScope; chats: PeerChat[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(true);
  const [now, setNow] = useState(() => Date.now());
  const path = useRouterState({ select: (s) => s.location.pathname });

  useEffect(() => {
    let live = true;
    const load = () =>
      peerChats(peer.id, scope)
        .then((r) => {
          if (!live) return;
          setLoaded({ scope, chats: Array.isArray(r?.chats) ? r.chats : [] });
          setError(null);
          setNow(Date.now());
        })
        .catch((e: unknown) => {
          if (live) setError(peerProblem(e, peer.label).text);
        });
    void load();
    const t = setInterval(load, POLL_MS);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [peer.id, peer.label, scope]);

  const choose = (next: PeerScope) => {
    if (next === scope) return;
    storeScope(peer.id, next);
    setScope(next);
  };
  const chats = loaded?.chats ?? null;
  const stale = !!loaded && loaded.scope !== scope;

  return (
    <section className="peer-section" aria-label={`Chats on ${peer.label}, another muxpad`}>
      {/* The title is TEXT, not a button: a person clicking the name to read
          it must not collapse the section. Collapsing is its own control, the
          chevron, labelled for what it does. */}
      <div className="peer-head">
        <div className="peer-head-text">
          <span className="peer-eyebrow">On another muxpad · read-only</span>
          <span className="peer-badge">{peer.label}</span>
        </div>
        <button
          type="button"
          className="peer-collapse"
          aria-expanded={open}
          aria-label={open ? `Hide chats from ${peer.label}` : `Show chats from ${peer.label}`}
          title={open ? `Hide chats from ${peer.label}` : `Show chats from ${peer.label}`}
          onClick={() => setOpen((o) => !o)}
        >
          <span className="peer-chevron" aria-hidden="true" data-open={open}>
            ›
          </span>
        </button>
      </div>
      {open && (
        <>
          {/* biome-ignore lint/a11y/useSemanticElements: a two-button toggle group, not a form fieldset. */}
          <div className="peer-scope" role="group" aria-label={`Whose chats on ${peer.label}`}>
            <button
              type="button"
              aria-pressed={scope === 'mine'}
              onClick={() => choose('mine')}
              title={`Only chats you own on ${peer.label}`}
            >
              Mine
            </button>
            <button
              type="button"
              aria-pressed={scope === 'team'}
              onClick={() => choose('team')}
              title={`Yours, plus every chat your team can see on ${peer.label} — never someone else's private one`}
            >
              Whole team
            </button>
          </div>
          <div className="peer-list" aria-busy={stale || !loaded} data-stale={stale || undefined}>
            {error && (
              <p className="peer-note peer-error" aria-live="polite">
                {error}
                {chats?.length ? ' Showing the last list it sent.' : ''}
              </p>
            )}
            {!error && !loaded && <p className="peer-note">Asking {peer.label}…</p>}
            {!error && !stale && chats && chats.length === 0 && (
              <p className="peer-note">
                {scope === 'mine'
                  ? `You have no chats on ${peer.label}. “Whole team” shows the ones your team can see.`
                  : `Nothing on ${peer.label} is visible to you.`}
              </p>
            )}
            {chats?.map((c) => {
              const href = `/peer/${peer.id}/${c.id}`;
              const title = chatTitle(c);
              const when = c.last_activity_at ?? c.created_at;
              const showOwner = (loaded?.scope ?? scope) === 'team' || !c.mine;
              const busy = c.status === 'running';
              return (
                <Link
                  key={c.id}
                  to="/peer/$peerId/$tabId"
                  params={{ peerId: peer.id, tabId: c.id }}
                  className="peer-row"
                  data-active={path === href ? 'true' : undefined}
                  {...(onNavigate ? { onClick: onNavigate } : {})}
                  title={`${title.text} — ${ownerPhrase(c)} on ${peer.label}${c.workspace ? `, in ${c.workspace.name}` : ''}${c.visibility === 'private' ? ', private' : ''}. Last active ${new Date(when).toLocaleString()} (${peer.label}’s clock).`}
                >
                  <span
                    className="peer-row-name"
                    dir="auto"
                    data-untitled={title.untitled || undefined}
                  >
                    {title.untitled && c.workspace ? `Untitled · ${c.workspace.name}` : title.text}
                  </span>
                  {c.visibility === 'private' && (
                    <span className="peer-row-mark" role="img" aria-label="private">
                      🔒
                    </span>
                  )}
                  {/* In "Mine" every row is yours and the header says so; in
                      "Whole team" each row names whose it is, you included,
                      so a mixed list never leaves one ambiguous. */}
                  {showOwner && (
                    <span
                      className="peer-row-owner"
                      data-mine={c.mine ? 'true' : undefined}
                      data-shared={!c.mine && !c.owner ? 'true' : undefined}
                    >
                      {ownerWord(c)}
                    </span>
                  )}
                  <span className="peer-row-age" data-busy={busy || undefined}>
                    {busy ? 'working' : activeAge(Math.max(0, now - when))}
                  </span>
                </Link>
              );
            })}
          </div>
        </>
      )}
    </section>
  );
}
