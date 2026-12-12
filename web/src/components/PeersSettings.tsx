import { useCallback, useEffect, useRef, useState } from 'react';
import { req } from '../api';
import { announcePeersChanged } from '../lib/peers';
import { type Check, CheckList, Summary } from './InstallationSettings';
import './InstallationSettings.css';

/**
 * ── SETTINGS → OTHER MUXPADS ────────────────────────────────────────────
 *
 * The peers in `~/.muxpad/peers.json` (docs/team/FEDERATION.md): list, add,
 * edit, remove — and a check that DIALS each one, the way the rail will.
 * Same shape as Settings → Installation, and the same rule: "saved" is not
 * success. Every saved peer is checked when this opens, and a save runs the
 * check, because the whole value is learning it is broken before the day it
 * is needed.
 *
 * Solo only: `/api/peers` does not exist on a team install, and the nav does
 * not offer the section there. There is no secret in a peer to show — the
 * peer names you by tailscale whois — and the server refuses a url that would
 * carry one.
 */

interface PeerConfig {
  id: string;
  label: string;
  url: string;
  webUrl: string | null;
}
interface SettingsView {
  path: string;
  file: 'absent' | 'unreadable' | 'ok';
  problem?: string;
  peers: PeerConfig[];
  ignored: { id: string; why: string }[];
}
interface CheckResult {
  checks: Check[];
  identity: { login: string; role: string | null } | null;
}

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function PeersSettings({ active }: { active: boolean }) {
  const [view, setView] = useState<SettingsView | null>(null);
  const [error, setError] = useState('');
  const [adding, setAdding] = useState(false);
  const load = useCallback(async () => {
    try {
      setView(await req<SettingsView>('/api/peers/settings'));
      setError('');
    } catch (e) {
      setError(errMsg(e));
    }
  }, []);
  useEffect(() => {
    if (active) void load();
  }, [active, load]);
  const changed = () => {
    announcePeersChanged();
    void load();
  };

  return (
    <section hidden={!active} aria-label="Other muxpads" className="install-settings">
      <p className="install-lede">
        Other muxpad servers — a team’s, say — whose workspaces and chats appear in your rail and
        open right here. It knows who you are from Tailscale, so nothing secret is stored here.
      </p>
      {error ? <p className="install-error">{error}</p> : null}
      {view?.file === 'unreadable' ? (
        <div className="install-card">
          <h3 className="settings-heading">
            The file is not usable <Summary checks={[blockedFile(view)]} />
          </h3>
          <CheckList checks={[blockedFile(view)]} />
        </div>
      ) : null}
      {view?.peers.map((p) => (
        <PeerCard key={p.id} peer={p} active={active} onChange={changed} />
      ))}
      {view && view.file !== 'unreadable' && !view.peers.length && !adding ? (
        <p className="install-dim">
          None yet — this muxpad shows only its own chats. Add one to see your chats from another
          muxpad here too.
        </p>
      ) : null}
      {view && view.file !== 'unreadable' ? (
        adding ? (
          <div className="install-card">
            <h3 className="settings-heading">Add a muxpad</h3>
            <PeerForm
              initial={null}
              onDone={() => setAdding(false)}
              onSaved={() => {
                setAdding(false);
                changed();
              }}
            />
          </div>
        ) : (
          <div>
            <button type="button" onClick={() => setAdding(true)}>
              Add a muxpad…
            </button>
          </div>
        )
      ) : null}
      {view?.ignored.length ? (
        <div className="install-card">
          <h3 className="settings-heading">Entries the rail ignores</h3>
          <p className="install-note">
            In <code>{view.path}</code> by hand, and not usable. Settings leaves them in the file;
            fix or delete them there.
          </p>
          <CheckList
            checks={view.ignored.map((x, i) => ({
              id: `ignored-${i}`,
              question: x.id ? `“${x.id}”` : 'an entry with no id',
              state: 'blocked',
              found: x.why,
            }))}
          />
        </div>
      ) : null}
      {view ? (
        <p className="install-dim">
          Stored in <code>{view.path}</code>. No restart needed — it is read on every request.
        </p>
      ) : null}
    </section>
  );
}

function blockedFile(view: SettingsView): Check {
  return {
    id: 'file',
    question: 'Can the peers file be read?',
    state: 'blocked',
    found: `${view.path}: ${view.problem ?? 'unreadable'} — so no peer is shown`,
    remedy: 'Fix it by hand, or delete it to start over. Settings will not overwrite it.',
  };
}

function PeerCard({
  peer,
  active,
  onChange,
}: {
  peer: PeerConfig;
  active: boolean;
  onChange: () => void;
}) {
  const [result, setResult] = useState<CheckResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);

  const reqIdRef = useRef(0);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      reqIdRef.current++;
    };
  }, []);

  const check = useCallback(async () => {
    const seq = ++reqIdRef.current;
    setBusy(true);
    setError('');
    try {
      const next = await req<CheckResult>('/api/peers/check', {
        method: 'POST',
        body: JSON.stringify({ id: peer.id }),
      });
      if (!mountedRef.current || seq !== reqIdRef.current) return;
      setResult(next);
    } catch (e) {
      if (!mountedRef.current || seq !== reqIdRef.current) return;
      setResult(null);
      setError(errMsg(e));
    } finally {
      if (mountedRef.current && seq === reqIdRef.current) setBusy(false);
    }
  }, [peer.id]);
  // Checked on open and after every edit (the url or web url may have changed).
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-check when the saved values change.
  useEffect(() => {
    if (active) void check();
  }, [active, check, peer.url, peer.webUrl]);

  const remove = async () => {
    setBusy(true);
    try {
      await req(`/api/peers/${encodeURIComponent(peer.id)}`, { method: 'DELETE' });
      onChange();
    } catch (e) {
      setError(errMsg(e));
      setBusy(false);
    }
  };

  return (
    <div className="install-card">
      <h3 className="settings-heading">
        {peer.label} <Summary checks={result?.checks ?? null} />
      </h3>
      {editing ? (
        <PeerForm
          initial={peer}
          onDone={() => setEditing(false)}
          onSaved={() => {
            setEditing(false);
            onChange();
          }}
        />
      ) : (
        <>
          <dl className="install-facts">
            <dt>Federation address</dt>
            <dd>
              <code>{peer.url}</code>
            </dd>
            <dt>Opens in a browser at</dt>
            <dd>
              {peer.webUrl ? (
                <code>{peer.webUrl}</code>
              ) : (
                <span className="install-dim">not set</span>
              )}
            </dd>
            {result?.identity ? (
              <>
                <dt>You are, there</dt>
                <dd>
                  <code>{result.identity.login}</code>
                  {result.identity.role ? (
                    <span className="install-dim"> ({result.identity.role})</span>
                  ) : null}
                </dd>
              </>
            ) : null}
          </dl>
          <p className="install-dim">
            In your rail: a heading named {peer.label}, marked team, mirroring its workspaces and
            chats. Opening one frames {peer.label}’s own chat here.
          </p>
          {busy && !result ? <p className="install-dim">Dialling {peer.label}…</p> : null}
          {result ? <CheckList checks={result.checks} /> : null}
          {error ? <p className="install-error">{error}</p> : null}
          <div className="install-form">
            <button type="button" disabled={busy} onClick={() => void check()}>
              {busy ? 'Checking…' : 'Check again'}
            </button>
            <button type="button" disabled={busy} onClick={() => setEditing(true)}>
              Edit
            </button>
            {confirmRemove ? (
              <>
                <button type="button" disabled={busy} onClick={() => void remove()}>
                  Remove {peer.label} from the rail
                </button>
                <button type="button" onClick={() => setConfirmRemove(false)}>
                  Keep it
                </button>
              </>
            ) : (
              <button type="button" disabled={busy} onClick={() => setConfirmRemove(true)}>
                Remove…
              </button>
            )}
          </div>
        </>
      )}
    </div>
  );
}

/** Add (initial null) or edit. "Check" dials the draft without saving; "Save" saves, then the card checks it. */
function PeerForm({
  initial,
  onSaved,
  onDone,
}: {
  initial: PeerConfig | null;
  onSaved: () => void;
  onDone: () => void;
}) {
  const [label, setLabel] = useState(initial?.label ?? '');
  const [url, setUrl] = useState(initial?.url ?? '');
  const [webUrl, setWebUrl] = useState(initial?.webUrl ?? '');
  const [result, setResult] = useState<CheckResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const draft = () => ({ label: label.trim(), url: url.trim(), webUrl: webUrl.trim() || null });

  const check = async () => {
    setBusy(true);
    setError('');
    setResult(null);
    try {
      setResult(
        await req<CheckResult>('/api/peers/check', {
          method: 'POST',
          body: JSON.stringify({ url: draft().url, webUrl: draft().webUrl }),
        }),
      );
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusy(false);
    }
  };
  const save = async () => {
    setBusy(true);
    setError('');
    try {
      await req(initial ? `/api/peers/${encodeURIComponent(initial.id)}` : '/api/peers', {
        method: initial ? 'PUT' : 'POST',
        body: JSON.stringify(draft()),
      });
      onSaved();
    } catch (e) {
      setError(errMsg(e));
      setBusy(false);
    }
  };

  return (
    <form
      className="install-grid"
      onSubmit={(e) => {
        e.preventDefault();
        void check();
      }}
    >
      <label className="install-grid__row">
        <span>Name</span>
        <input
          className="install-input"
          value={label}
          maxLength={40}
          placeholder="Team"
          onChange={(e) => setLabel(e.target.value)}
        />
      </label>
      <label className="install-grid__row">
        <span>Federation address</span>
        <input
          className="install-input"
          value={url}
          placeholder="http://100.64.0.10:7830"
          onChange={(e) => setUrl(e.target.value)}
        />
      </label>
      <label className="install-grid__row">
        <span>Web address</span>
        <input
          className="install-input"
          value={webUrl}
          placeholder="https://muxpad.example.ts.net/"
          onChange={(e) => setWebUrl(e.target.value)}
        />
      </label>
      <p className="install-dim">
        The federation address is the other muxpad’s tailnet IPv4 (<code>tailscale ip -4</code> on
        it) or its <code>*.ts.net</code> name, and its federation port — 7830 unless it set{' '}
        <code>MUXPAD_FEDERATION_PORT</code>. The web address is where its own UI lives, required to
        open its chats here.
      </p>
      <div className="install-form">
        <button type="submit" disabled={busy || !url.trim()}>
          Check
        </button>
        <button
          type="button"
          disabled={busy || !url.trim() || !label.trim()}
          onClick={() => void save()}
        >
          Save
        </button>
        <button type="button" disabled={busy} onClick={onDone}>
          Cancel
        </button>
      </div>
      {busy ? <p className="install-dim">Working…</p> : null}
      {error ? <p className="install-error">{error}</p> : null}
      {result ? <CheckList checks={result.checks} /> : null}
    </form>
  );
}
