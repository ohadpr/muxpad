import { Link, useRouterState } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import {
  type Peer,
  type PeerChat,
  type PeerScope,
  listPeers,
  loginName,
  peerChats,
  storeScope,
  storedScope,
} from '../lib/peers';
import './PeerSection.css';

/**
 * ANOTHER muxpad'S CHATS, BELOW THIS ONE'S (docs/team/FEDERATION.md).
 *
 * One section per configured peer, after every local workspace, never mixed
 * into one: a person must never be unsure which muxpad they are reading. So
 * the section has its own colour stripe, its header names the instance, and
 * every row carries the instance's badge — a row dragged out of context by a
 * screenshot still says where it lives.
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
    Promise.resolve()
      .then(listPeers)
      .then((r) => {
        if (live) setPeers(Array.isArray(r?.peers) ? r.peers : []);
      })
      .catch(() => {
        // An older server without /api/peers, or a team install (not
        // mounted): no peers, and no noise.
      });
    return () => {
      live = false;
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
  const [chats, setChats] = useState<PeerChat[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(true);
  const path = useRouterState({ select: (s) => s.location.pathname });

  useEffect(() => {
    let live = true;
    const load = () =>
      peerChats(peer.id, scope)
        .then((r) => {
          if (!live) return;
          setChats(r.chats);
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
  }, [peer.id, scope]);

  const flip = () => {
    const next: PeerScope = scope === 'mine' ? 'team' : 'mine';
    storeScope(peer.id, next);
    setScope(next);
  };

  return (
    <section className="peer-section" aria-label={`${peer.label} muxpad (another instance)`}>
      <div className="peer-head">
        <button
          type="button"
          className="peer-head-toggle"
          aria-expanded={open}
          onClick={() => setOpen((o) => !o)}
        >
          <span className="peer-badge">{peer.label}</span>
          <span className="peer-head-title">other muxpad</span>
        </button>
        <button
          type="button"
          className="peer-scope"
          data-scope={scope}
          aria-pressed={scope === 'team'}
          onClick={flip}
          title={
            scope === 'mine'
              ? 'Showing your chats there. Click to also show chats your team can see.'
              : 'Showing every chat a member can see there. Click to show only yours.'
          }
        >
          {scope === 'mine' ? 'mine' : 'mine + team'}
        </button>
      </div>
      {open && (
        <div className="peer-list">
          {error && (
            <p className="peer-note peer-error" title={error}>
              {peer.label} unreachable
            </p>
          )}
          {!error && chats && chats.length === 0 && (
            <p className="peer-note">
              {scope === 'mine' ? 'No chats of yours there.' : 'Nothing visible there.'}
            </p>
          )}
          {chats?.map((c) => {
            const href = `/peer/${peer.id}/${c.id}`;
            return (
              <Link
                key={c.id}
                to="/peer/$peerId/$tabId"
                params={{ peerId: peer.id, tabId: c.id }}
                className="peer-row"
                data-active={path === href ? 'true' : undefined}
                {...(onNavigate ? { onClick: onNavigate } : {})}
                title={`${c.name} — on ${peer.label}${c.mine ? '' : `, ${loginName(c.owner)}'s`}`}
              >
                <span className="peer-row-badge" aria-label={`on ${peer.label}`}>
                  {peer.label.slice(0, 1).toUpperCase()}
                </span>
                <span className="peer-row-name" dir="auto">
                  {c.name}
                </span>
                {c.visibility === 'private' && (
                  <span className="peer-row-mark" title="private">
                    🔒
                  </span>
                )}
                {!c.mine && <span className="peer-row-owner">{loginName(c.owner)}</span>}
              </Link>
            );
          })}
        </div>
      )}
    </section>
  );
}
