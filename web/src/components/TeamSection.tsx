import { useCallback, useEffect, useState } from 'react';
import { req } from '../api';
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

export function useIsTeamAdmin(): boolean {
  const me = useMe();
  return !!me && me.mode === 'proxy' && me.admin && me.kind === 'user';
}

export function TeamSection() {
  const [users, setUsers] = useState<TeamUser[]>([]);
  const [entries, setEntries] = useState<AuditEntry[]>([]);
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
  }, [verb]);
  useEffect(load, [load]);

  const setRole = (u: TeamUser, role: 'member' | 'admin') =>
    req(`/api/users/${encodeURIComponent(u.id)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ role }),
    })
      .then(load)
      .catch((e: Error) => setError(e.message));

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
            </tr>
          ))}
        </tbody>
      </table>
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
