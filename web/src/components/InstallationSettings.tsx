import { useCallback, useEffect, useState } from 'react';
import { req } from '../api';
import './InstallationSettings.css';

/**
 * ── SETTINGS → INSTALLATION ─────────────────────────────────────────────
 *
 * The configuration that used to be hand-edited files, each beside a check
 * that asks the real thing. "Saved" is never shown as success: every section
 * has a Check button, and a save runs it.
 *
 * Admin-only in team mode — the nav hides it from members, and the SERVER
 * refuses them (routes/install.ts). Nothing here is a permission.
 */

type State = 'ok' | 'warn' | 'blocked' | 'unknown';
export interface Check {
  id: string;
  question: string;
  state: State;
  found?: string;
  remedy?: string;
}
interface EnvRow {
  name: string;
  group: string;
  what: string;
  value: string | null;
  set: boolean;
  secret: boolean;
  fallback?: string;
}
interface Overview {
  auth: {
    mode: 'off' | 'proxy' | 'tailscale';
    you: {
      kind: string | null;
      login: string | null;
      role: string | null;
      admin: boolean;
      configuredAdmin: boolean;
      how: string;
    };
    admins: string[];
    allowedDomains: string[];
    allowedEmails: string[];
    host: string;
  };
  environment: EnvRow[];
  data: {
    dataDir: string;
    defaultInstall: boolean;
    freeBytes: number | null;
    totalBytes: number | null;
    retention: { what: string; value: string }[];
  };
  publish: { env: string | null; pinned: string | null; publicPort: number };
  browser: BrowserState;
  integrations: IntegrationsView;
}
interface BrowserState {
  path: string;
  state: 'absent' | 'ignored' | 'active';
  provider: string | null;
  problem?: string;
}
interface IntegrationsView {
  path: string;
  file: 'absent' | 'untrusted' | 'ok';
  problem?: string;
  msgvault: Record<string, unknown> | null;
  checks: Check[];
}
interface BaseInfo {
  url: string | null;
  source: string;
  reachable: boolean | null;
  durability: string;
  note?: string;
  warning?: string;
}

const MARK: Record<State, string> = { ok: '✓', warn: '!', blocked: '✕', unknown: '?' };
const WORD: Record<State, string> = {
  ok: 'ok',
  warn: 'works, with a catch',
  blocked: 'broken',
  unknown: 'cannot check from here',
};

function worst(checks: Check[]): State {
  const rank: Record<State, number> = { ok: 0, unknown: 1, warn: 2, blocked: 3 };
  return checks.reduce<State>((w, c) => (rank[c.state] > rank[w] ? c.state : w), 'ok');
}

export function CheckList({ checks }: { checks: Check[] }) {
  if (!checks.length) return null;
  return (
    <ul className="install-checks">
      {checks.map((c) => (
        <li key={c.id} className={`install-check install-check--${c.state}`}>
          <span className="install-check__mark" aria-label={WORD[c.state]} title={WORD[c.state]}>
            {MARK[c.state]}
          </span>
          <div className="install-check__body">
            <div className="install-check__q">{c.question}</div>
            {c.found ? <div className="install-check__found">{c.found}</div> : null}
            {c.remedy ? <div className="install-check__remedy">{c.remedy}</div> : null}
          </div>
        </li>
      ))}
    </ul>
  );
}

export function Summary({ checks }: { checks: Check[] | null }) {
  if (!checks) return null;
  const s = worst(checks);
  return <span className={`install-summary install-summary--${s}`}>{WORD[s]}</span>;
}

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function InstallationSettings({ active }: { active: boolean }) {
  const [view, setView] = useState<Overview | null>(null);
  const [error, setError] = useState('');
  const load = useCallback(async () => {
    try {
      setView(await req<Overview>('/api/install'));
      setError('');
    } catch (e) {
      setError(errMsg(e));
    }
  }, []);
  useEffect(() => {
    if (active) void load();
  }, [active, load]);

  return (
    <section hidden={!active} aria-label="Installation" className="install-settings">
      <p className="install-lede">
        How this muxpad is set up. Each part can be checked against the real thing — a saved value
        is not the same as a working one.
      </p>
      {error ? <p className="install-error">{error}</p> : null}
      {view ? (
        <>
          <PublishSection view={view} onChange={load} />
          <BrowserSection state={view.browser} onChange={load} />
          <IntegrationsSection initial={view.integrations} />
          <AuthSection auth={view.auth} />
          {view.auth.mode !== 'off' ? (
            // NOT DUPLICATED HERE. The pool (who contributed, health, per-window
            // use) and each person's spend cap already live in Team, beside
            // the people they belong to; a second copy would drift.
            <div className="install-card">
              <h3 className="settings-heading">Claude subscriptions and spend caps</h3>
              <p className="install-note">
                In <strong>Team</strong>: who contributed a subscription, whether each is healthy
                and how much of its window is used, and each person’s daily cap. The default caps
                are in the service environment below.
              </p>
            </div>
          ) : null}
          <DataSection data={view.data} />
          <EnvSection rows={view.environment} />
        </>
      ) : null}
    </section>
  );
}

// ── Artifact domain ─────────────────────────────────────────────────────────

function PublishSection({ view, onChange }: { view: Overview; onChange: () => void }) {
  const [base, setBase] = useState<BaseInfo | null>(null);
  const [draft, setDraft] = useState('');
  const [checks, setChecks] = useState<Check[] | null>(null);
  const [checked, setChecked] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const loadBase = useCallback(() => {
    req<BaseInfo>('/api/publish/base?audience=public')
      .then(setBase)
      .catch(() => setBase(null));
  }, []);
  useEffect(() => {
    loadBase();
  }, [loadBase]);

  const check = async (url: string) => {
    setBusy(true);
    setError('');
    try {
      const r = await req<{ checks: Check[] }>('/api/install/publish/check', {
        method: 'POST',
        body: JSON.stringify({ url }),
      });
      setChecks(r.checks);
      setChecked(url);
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusy(false);
    }
  };
  const save = async () => {
    const url = draft.trim();
    setBusy(true);
    setError('');
    try {
      await req('/api/publish/base', {
        method: 'PUT',
        body: JSON.stringify({ url }),
      });
      setDraft('');
      onChange();
      loadBase();
    } catch (e) {
      setError(errMsg(e));
      return;
    } finally {
      setBusy(false);
    }
    await check(url);
  };
  const clear = async () => {
    setBusy(true);
    try {
      await req('/api/publish/base', { method: 'DELETE' });
      setChecks(null);
      onChange();
      loadBase();
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="install-card">
      <h3 className="settings-heading">
        Artifact domain <Summary checks={checks} />
      </h3>
      <p className="install-note">
        Where links from <code>muxpad publish</code> point. It must reach this machine’s public port
        ({view.publish.publicPort}).
      </p>
      <dl className="install-facts">
        <dt>In use now</dt>
        <dd>
          {base?.url ? <code>{base.url}</code> : 'none — links are local only'}
          {base ? (
            <span className="install-dim">
              {' '}
              ({base.source}, {base.durability}
              {base.reachable === false ? ', NOT answering' : ''})
            </span>
          ) : null}
        </dd>
        {view.publish.env ? (
          <>
            <dt>From the service environment</dt>
            <dd>
              <code>{view.publish.env}</code>{' '}
              <span className="install-dim">
                MUXPAD_PUBLIC_BASE_URL outranks anything saved here.
              </span>
            </dd>
          </>
        ) : null}
        <dt>Saved here</dt>
        <dd>{view.publish.pinned ? <code>{view.publish.pinned}</code> : 'nothing'}</dd>
      </dl>
      {base?.warning ? <p className="install-error">{base.warning}</p> : null}
      <form
        className="install-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (draft.trim()) void check(draft.trim());
        }}
      >
        <input
          className="install-input"
          type="url"
          placeholder="https://artifacts.example.com"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          aria-label="Artifact domain"
        />
        <button type="submit" disabled={busy || !draft.trim()}>
          Check
        </button>
        <button type="button" disabled={busy || !draft.trim()} onClick={() => void save()}>
          Save
        </button>
        {base?.url ? (
          <button type="button" disabled={busy} onClick={() => void check(base.url as string)}>
            Check the one in use
          </button>
        ) : null}
        {view.publish.pinned ? (
          <button type="button" disabled={busy} onClick={() => void clear()}>
            Clear saved
          </button>
        ) : null}
      </form>
      {busy ? <p className="install-dim">Checking…</p> : null}
      {error ? <p className="install-error">{error}</p> : null}
      {checks ? (
        <>
          <p className="install-dim">
            Checked <code>{checked}</code> from this machine. A network that blocks it on the
            reader’s side cannot be seen from here.
          </p>
          <CheckList checks={checks} />
        </>
      ) : null}
    </div>
  );
}

// ── Remote browser ──────────────────────────────────────────────────────────

function BrowserSection({ state, onChange }: { state: BrowserState; onChange: () => void }) {
  const [draft, setDraft] = useState('');
  const [checks, setChecks] = useState<Check[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const check = async (provider?: string) => {
    setBusy(true);
    setError('');
    try {
      const r = await req<{ checks: Check[] }>('/api/install/browser/check', {
        method: 'POST',
        body: JSON.stringify(provider ? { provider } : {}),
      });
      setChecks(r.checks);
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
      await req('/api/install/browser', {
        method: 'PUT',
        body: JSON.stringify({ provider: draft.trim() }),
      });
      setDraft('');
      onChange();
    } catch (e) {
      setError(errMsg(e));
      setBusy(false);
      return;
    }
    setBusy(false);
    await check();
  };
  const off = async () => {
    setBusy(true);
    try {
      await req('/api/install/browser', { method: 'DELETE' });
      setChecks(null);
      onChange();
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="install-card">
      <h3 className="settings-heading">
        Remote browser <Summary checks={checks} />
      </h3>
      <p className="install-note">
        A provider that runs a real Chrome somewhere without a screen you can see. When it fails,
        browsing quietly falls back to the local headless shell — so check it.
      </p>
      <dl className="install-facts">
        <dt>Status</dt>
        <dd>
          {state.state === 'absent'
            ? 'off — browsers run locally (no file, the default)'
            : state.state === 'active'
              ? 'on'
              : 'IGNORED — the browser treats this file as absent'}
        </dd>
        {state.provider ? (
          <>
            <dt>Provider</dt>
            <dd>
              <code>{state.provider}</code>
            </dd>
          </>
        ) : null}
        {state.problem ? (
          <>
            <dt>Why ignored</dt>
            <dd className="install-error">{state.problem}</dd>
          </>
        ) : null}
        <dt>File</dt>
        <dd>
          <code>{state.path}</code>
        </dd>
      </dl>
      <form
        className="install-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (draft.trim()) void check(draft.trim());
        }}
      >
        <input
          className="install-input"
          type="url"
          placeholder="http://browser-vm:19333"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          aria-label="Remote browser provider"
        />
        <button type="submit" disabled={busy || !draft.trim()}>
          Check
        </button>
        <button type="button" disabled={busy || !draft.trim()} onClick={() => void save()}>
          Save
        </button>
        {state.state === 'active' ? (
          <button type="button" disabled={busy} onClick={() => void check()}>
            Check the saved one
          </button>
        ) : null}
        {state.state !== 'absent' ? (
          <button type="button" disabled={busy} onClick={() => void off()}>
            Turn off
          </button>
        ) : null}
      </form>
      {busy ? <p className="install-dim">Asking the provider for a browser…</p> : null}
      {error ? <p className="install-error">{error}</p> : null}
      {checks ? <CheckList checks={checks} /> : null}
    </div>
  );
}

// ── msgvault (root-owned: checked and proposed, never written) ─────────────

const FIELDS = [
  ['draftSourceId', 'Draft source id', 'the msgvault source new emails are drafted into, e.g. 1'],
  ['draftAccount', 'Draft account', 'that mailbox’s address (ignored while a source id is set)'],
  ['defaultCalendar', 'Default calendar', 'you@example.com or you@example.com/<calendar-id>'],
  ['binary', 'Binary', '/usr/local/libexec/msgvault/msgvault'],
] as const;

function IntegrationsSection({ initial }: { initial: IntegrationsView }) {
  const [view, setView] = useState(initial);
  const [edits, setEdits] = useState<Record<string, string>>({});
  const [proposal, setProposal] = useState<{
    text: string;
    command: string;
    checks: Check[];
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  useEffect(() => setView(initial), [initial]);

  const recheck = async () => {
    setBusy(true);
    try {
      setView(await req<IntegrationsView>('/api/install/integrations'));
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusy(false);
    }
  };
  const propose = async () => {
    setBusy(true);
    setError('');
    setCopied(false);
    try {
      const changed = Object.fromEntries(
        Object.entries(edits).filter(([k, v]) => v !== String(view.msgvault?.[k] ?? '')),
      );
      setProposal(
        await req('/api/install/integrations/propose', {
          method: 'POST',
          body: JSON.stringify({ edits: changed }),
        }),
      );
    } catch (e) {
      setProposal(null);
      setError(errMsg(e));
    } finally {
      setBusy(false);
    }
  };
  const value = (k: string) =>
    edits[k] ?? (view.msgvault?.[k] != null ? String(view.msgvault[k]) : '');

  return (
    <div className="install-card">
      <h3 className="settings-heading">
        Mail &amp; calendar (msgvault) <Summary checks={view.checks} />
      </h3>
      <p className="install-note">
        Declared in <code>{view.path}</code>, which only root can write — on purpose, since it
        decides which binary runs and which mailbox a draft lands in. Edit here, then run the
        command it gives you, then re-check.
      </p>
      {view.msgvault ? (
        <dl className="install-facts">
          {['home', 'account', 'agentUrl', 'tokenFile'].map((k) =>
            view.msgvault?.[k] != null ? (
              <div key={k} className="install-facts__row">
                <dt>{k}</dt>
                <dd>
                  <code>{String(view.msgvault[k])}</code>
                </dd>
              </div>
            ) : null,
          )}
        </dl>
      ) : null}
      <CheckList checks={view.checks} />
      <button type="button" disabled={busy} onClick={() => void recheck()}>
        Re-check
      </button>
      {view.file !== 'untrusted' ? (
        <form
          className="install-grid"
          onSubmit={(e) => {
            e.preventDefault();
            void propose();
          }}
        >
          {FIELDS.map(([k, label, hint]) => (
            <label key={k} className="install-grid__row">
              <span>{label}</span>
              <input
                className="install-input"
                value={value(k)}
                placeholder={hint}
                onChange={(e) => setEdits((m) => ({ ...m, [k]: e.target.value }))}
              />
            </label>
          ))}
          <div>
            <button type="submit" disabled={busy || !Object.keys(edits).length}>
              Validate and get the command
            </button>
          </div>
        </form>
      ) : null}
      {error ? <p className="install-error">{error}</p> : null}
      {proposal ? (
        <div className="install-proposal">
          <CheckList checks={proposal.checks} />
          <p className="install-dim">Run this in your own terminal (it keeps a backup):</p>
          <pre className="install-cmd">{proposal.command}</pre>
          <button
            type="button"
            onClick={() => {
              void navigator.clipboard?.writeText(proposal.command).then(() => setCopied(true));
            }}
          >
            {copied ? 'Copied' : 'Copy command'}
          </button>{' '}
          <button type="button" disabled={busy} onClick={() => void recheck()}>
            I ran it — re-check
          </button>
        </div>
      ) : null}
    </div>
  );
}

// ── Sign-in ─────────────────────────────────────────────────────────────────

function AuthSection({ auth }: { auth: Overview['auth'] }) {
  const modeWord =
    auth.mode === 'off'
      ? 'single user (no sign-in)'
      : auth.mode === 'tailscale'
        ? 'team — Tailscale sign-in'
        : 'team — sign-in proxy';
  return (
    <div className="install-card">
      <h3 className="settings-heading">Sign-in</h3>
      <dl className="install-facts">
        <dt>Mode</dt>
        <dd>{modeWord}</dd>
        {auth.mode !== 'off' ? (
          <>
            <dt>You are</dt>
            <dd>
              {auth.you.login ? <code>{auth.you.login}</code> : `the ${auth.you.kind ?? 'unknown'}`}
              {' — '}
              {auth.you.admin ? 'admin' : 'member'}
              {auth.you.configuredAdmin
                ? ' (by MUXPAD_ADMINS, so it cannot be taken away here)'
                : ''}
            </dd>
            <dt>Admins by configuration</dt>
            <dd>{auth.admins.length ? auth.admins.join(', ') : 'none'}</dd>
            <dt>Admitted</dt>
            <dd>
              {auth.allowedDomains.length || auth.allowedEmails.length
                ? [...auth.allowedDomains.map((d) => `@${d}`), ...auth.allowedEmails].join(', ')
                : auth.mode === 'tailscale'
                  ? 'everyone on the tailnet'
                  : 'nobody (no allowlist set)'}
            </dd>
          </>
        ) : null}
        <dt>Listening on</dt>
        <dd>
          <code>{auth.host}</code>
        </dd>
      </dl>
      <p className="install-note">{auth.you.how}</p>
      <p className="install-dim">
        These are read at startup from the service environment. Changing them means editing it and
        restarting muxpad — which stops every running chat — so it is not done from this page.
      </p>
    </div>
  );
}

// ── Data ────────────────────────────────────────────────────────────────────

const gb = (n: number) => `${(n / 1e9).toFixed(n > 1e11 ? 0 : 1)} GB`;

function DataSection({ data }: { data: Overview['data'] }) {
  const low = data.freeBytes !== null && data.freeBytes < 10e9;
  return (
    <div className="install-card">
      <h3 className="settings-heading">Data</h3>
      <dl className="install-facts">
        <dt>Data directory</dt>
        <dd>
          <code>{data.dataDir}</code>
          {data.defaultInstall ? null : (
            <span className="install-dim"> (not the default — a separate instance)</span>
          )}
        </dd>
        {data.freeBytes !== null && data.totalBytes !== null ? (
          <>
            <dt>Free space</dt>
            <dd className={low ? 'install-error' : undefined}>
              {gb(data.freeBytes)} of {gb(data.totalBytes)}
              {low ? ' — low' : ''}
            </dd>
          </>
        ) : null}
        {data.retention.map((r) => (
          <div key={r.what} className="install-facts__row">
            <dt>{r.what}</dt>
            <dd>{r.value}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

// ── Environment ─────────────────────────────────────────────────────────────

function EnvSection({ rows }: { rows: EnvRow[] }) {
  const groups = [...new Set(rows.map((r) => r.group))];
  return (
    <details className="install-card install-env">
      <summary>
        <h3 className="settings-heading">Service environment</h3>
      </summary>
      <p className="install-dim">
        Read at startup from the launchd plist (or systemd unit). Secrets say only whether they are
        set.
      </p>
      <table className="install-table">
        <tbody>
          {groups.map((g) => (
            <GroupRows key={g} group={g} rows={rows.filter((r) => r.group === g)} />
          ))}
        </tbody>
      </table>
    </details>
  );
}

function GroupRows({ group, rows }: { group: string; rows: EnvRow[] }) {
  return (
    <>
      <tr>
        <th colSpan={2} className="install-table__group">
          {group}
        </th>
      </tr>
      {rows.map((r) => (
        <tr key={r.name}>
          <td>
            <code>{r.name}</code>
            <div className="install-dim">{r.what}</div>
          </td>
          <td>
            {r.secret ? (
              r.set ? (
                'set'
              ) : (
                <span className="install-dim">not set</span>
              )
            ) : r.set ? (
              <code>{r.value}</code>
            ) : (
              <span className="install-dim">not set{r.fallback ? ` — ${r.fallback}` : ''}</span>
            )}
          </td>
        </tr>
      ))}
    </>
  );
}
