import { useCallback, useEffect, useState } from 'react';
import { req } from '../api';
import {
  type AccountHealth,
  type ConversionPlan,
  type QuotaUse,
  windowName,
} from '../lib/claude-onboarding';
import { type TeamUser, useMe } from '../lib/me';

/**
 * Settings → Team (team-muxpad, admins only): the people who have signed in,
 * their roles, and the audit log — who did what, through which chat, newest
 * first. Read-only except for the role switch; the log itself cannot be
 * edited by anybody (the database refuses).
 */
interface AuditEntry {
  id: number;
  at: number;
  actor_kind: string;
  user_email: string | null;
  pane_id: string | null;
  verb: string;
  target: string | null;
  outcome: string;
}

interface Usage {
  caps: { userUsd: number | null; agentUsd: number | null };
  users: {
    id: string;
    email: string;
    spent: number;
    cap: number | null;
    daily_cap_usd: number | null;
  }[];
  agents: {
    tab_id: string;
    name: string | null;
    owner: string | null;
    spent: number;
    cap: number | null;
  }[];
}

const usd = (n: number | null | undefined) => (n == null ? '—' : `$${n.toFixed(2)}`);

export function useIsTeamAdmin(): boolean {
  const me = useMe();
  return !!me && me.mode !== 'off' && me.admin && me.kind === 'user';
}

export function TeamSection() {
  const [users, setUsers] = useState<TeamUser[]>([]);
  const [entries, setEntries] = useState<AuditEntry[]>([]);
  const [usage, setUsage] = useState<Usage | null>(null);
  const [verb, setVerb] = useState('');
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    req<{ users: TeamUser[] }>('/api/users')
      .then((r) => setUsers(r.users))
      .catch((e: Error) => setError(e.message));
    req<{ entries: AuditEntry[] }>(
      `/api/audit?limit=200${verb ? `&verb=${encodeURIComponent(verb)}` : ''}`,
    )
      .then((r) => setEntries(r.entries))
      .catch((e: Error) => setError(e.message));
    req<Usage>('/api/team/usage')
      .then(setUsage)
      .catch(() => setUsage(null));
  }, [verb]);
  // `useEffect(load, [load])` reads to biome as a hook listing its own body
  // as a dependency, and its advice — drop the dep — would pin the effect to
  // the first `load` and stop it re-running when `verb` changes. Calling it
  // from a body of its own keeps the behaviour and makes the dependency real.
  useEffect(() => {
    load();
  }, [load]);

  const setRole = (u: TeamUser, role: 'member' | 'admin') =>
    req(`/api/users/${encodeURIComponent(u.id)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ role }),
    })
      .then(load)
      .catch((e: Error) => setError(e.message));

  // Review R2 (D3): taking someone's access away (and giving it back).
  const setDisabled = (u: TeamUser, disabled: boolean) => {
    if (
      disabled &&
      !window.confirm(
        `Disable ${u.email}? Their sign-in and their agents stop working, their schedules stop firing, their apps stop and their pending approvals are denied. Their chats are kept.`,
      )
    )
      return;
    void req(`/api/users/${encodeURIComponent(u.id)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ disabled }),
    })
      .then(load)
      .catch((e: Error) => setError(e.message));
  };

  const setCap = (id: string, raw: string) => {
    const v = raw.trim() === '' ? null : Number(raw);
    if (v !== null && !(v > 0)) return;
    void req(`/api/users/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ daily_cap_usd: v }),
    })
      .then(load)
      .catch((e: Error) => setError(e.message));
  };

  return (
    <div className="settings-team">
      {error && <p className="machines-error">{error}</p>}
      <h3>People</h3>
      <table className="settings-team-table">
        <tbody>
          {users.map((u) => (
            <tr key={u.id}>
              <td>{u.name || u.email}</td>
              <td>{u.email}</td>
              <td>
                <select
                  aria-label={`Role for ${u.email}`}
                  value={u.role}
                  onChange={(e) => void setRole(u, e.target.value as 'member' | 'admin')}
                >
                  <option value="member">member</option>
                  <option value="admin">admin</option>
                </select>
              </td>
              <td>
                <button type="button" onClick={() => setDisabled(u, !u.disabled_at)}>
                  {u.disabled_at ? 'Enable' : 'Disable'}
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <ClaudePool />
      {usage && (
        <>
          <h3>Model spend, last 24h</h3>
          <p className="settings-team-note">
            Team default caps: {usd(usage.caps.userUsd)} per person, {usd(usage.caps.agentUsd)} per
            chat. A person's own cap overrides the default (blank = default).
          </p>
          <table className="settings-team-table settings-team-usage">
            <tbody>
              {usage.users.map((u) => (
                <tr key={u.id} data-over={u.cap != null && u.spent >= u.cap ? '' : undefined}>
                  <td>{u.email}</td>
                  <td>{usd(u.spent)}</td>
                  <td>
                    <input
                      aria-label={`Daily cap for ${u.email}`}
                      className="settings-team-cap"
                      defaultValue={u.daily_cap_usd ?? ''}
                      placeholder={
                        usage.caps.userUsd == null ? 'no cap' : String(usage.caps.userUsd)
                      }
                      onBlur={(e) => setCap(u.id, e.target.value)}
                    />
                  </td>
                </tr>
              ))}
              {usage.agents.map((a) => (
                <tr key={a.tab_id} data-over={a.cap != null && a.spent >= a.cap ? '' : undefined}>
                  <td>{a.name ?? a.tab_id}</td>
                  <td>{usd(a.spent)}</td>
                  <td>{a.owner ?? ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
      <h3>Audit log</h3>
      <input
        className="settings-team-filter"
        placeholder="Filter by verb prefix, e.g. slack. or publish"
        value={verb}
        onChange={(e) => setVerb(e.target.value.trim())}
      />
      <table className="settings-team-table settings-team-audit">
        <tbody>
          {entries.map((e) => (
            <tr key={e.id} data-outcome={e.outcome}>
              <td>{new Date(e.at).toLocaleString()}</td>
              <td>{e.user_email ?? e.actor_kind}</td>
              <td>{e.verb}</td>
              <td className="settings-team-target">{e.target}</td>
              <td>{e.outcome === 'ok' ? '' : e.outcome}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

interface PoolView {
  configured: boolean;
  preferred: string | null;
  accounts: {
    id: string;
    label: string;
    owner: { id: string; name: string | null; email: string | null } | null;
    priority: number;
    enabled: boolean;
    preferred: boolean;
    health: AccountHealth;
    usage: QuotaUse[];
  }[];
  people: { id: string; name: string | null; email: string; accounts: string[] }[];
  conversion?: ConversionPlan;
}

function healthText(h: AccountHealth): string {
  switch (h.state) {
    case 'ok':
      return 'healthy';
    case 'full':
      return `full until ${new Date(h.until).toLocaleString()}`;
    case 'signed_out':
      return h.retrying ? 'signed out (retrying)' : 'signed out';
    case 'disabled':
      return 'switched off';
  }
}

/**
 * THE ACCOUNT POOL, for admins: whose subscription each account is, whether
 * it is well, and how full each usage window is — and who has not
 * contributed one yet. Names and numbers only; no paths, never a token.
 */
function ClaudePool() {
  const [pool, setPool] = useState<PoolView | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const load = useCallback(() => {
    req<PoolView>('/api/team/claude-pool')
      .then((r) => setPool(Array.isArray(r?.accounts) && Array.isArray(r?.people) ? r : null))
      .catch(() => setPool(null));
  }, []);
  // An older server answers something else (or nothing); `load` draws nothing then.
  useEffect(() => {
    load();
  }, [load]);
  if (!pool) return null;
  const missing = pool.people.filter((p) => !p.accounts?.length);
  const plan = pool.conversion;
  // EXPLICIT, AND ONLY AFTER READING. The repair rewrites links in profiles
  // somebody set up by hand; the consequences are listed and confirmed first.
  const convert = () => {
    if (!plan?.needed || plan.blocked) return;
    if (
      !window.confirm(
        `Move the Claude account pool to a muxpad-owned profile?\n\n${plan.consequences.map((c) => `• ${c}`).join('\n')}`,
      )
    )
      return;
    void req<{ ok: boolean; error?: string; transcripts?: number }>(
      '/api/team/claude-pool/convert',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ confirm: true }),
      },
    )
      .then((r) =>
        setNote(r.ok ? `Moved. ${r.transcripts ?? 0} chat transcripts copied.` : (r.error ?? '')),
      )
      .then(load)
      .catch((e: Error) => setNote(e.message));
  };
  return (
    <>
      <h3>Claude subscriptions</h3>
      {plan?.needed ? (
        <div className="settings-team-pool-convert">
          <p className="settings-team-note">
            <strong>This pool shares one person’s Claude profile</strong> ({plan.source}): its
            history, skills, plugins, commands and settings are linked into every account. Nobody
            can connect a subscription until it moves to a muxpad-owned profile.
          </p>
          <ul className="settings-team-note">
            {plan.steps.map((s) => (
              <li key={s.id}>
                {s.label}:{' '}
                {s.action === 'relink'
                  ? 'relinked'
                  : s.action === 'disable'
                    ? 'leaves the pool'
                    : 'unchanged'}{' '}
                — {s.why}
              </li>
            ))}
          </ul>
          {plan.blocked ? (
            <p className="settings-team-note">{plan.blocked}</p>
          ) : (
            <button type="button" onClick={convert}>
              Move to a muxpad-owned profile…
            </button>
          )}
        </div>
      ) : null}
      {note ? <p className="settings-team-note">{note}</p> : null}
      <p className="settings-team-note">
        Each person contributes their own subscription. New work goes to the preferred account and
        moves down the list when one hits a usage limit. Only the owner of a signed-out account is
        asked to reconnect it.
      </p>
      <table className="settings-team-table settings-team-pool">
        <tbody>
          {pool.accounts.map((a) => (
            <tr key={a.id} data-health={a.health.state}>
              <td>
                {a.label}
                {a.preferred ? ' ★' : ''}
              </td>
              <td>
                {a.owner ? a.owner.name || a.owner.email || a.owner.id : 'install (no owner)'}
              </td>
              <td>{healthText(a.health)}</td>
              <td>
                {a.usage.length
                  ? a.usage
                      .map((u) => `${windowName(u.scope)} ${Math.round(u.utilization)}%`)
                      .join(' · ')
                  : 'no reading yet'}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {missing.length ? (
        <p className="settings-team-note">
          No subscription added (optional): {missing.map((p) => p.name || p.email).join(', ')}
        </p>
      ) : null}
    </>
  );
}
