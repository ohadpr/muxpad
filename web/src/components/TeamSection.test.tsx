import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TeamSection } from './TeamSection';

/** Settings → Team (team-muxpad): people + the audit log, for admins. */
let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;
const calls: string[] = [];

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  calls.length = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo, init?: RequestInit) => {
      const url = String(input);
      calls.push(`${init?.method ?? 'GET'} ${url}`);
      const body = url.startsWith('/api/users')
        ? { users: [{ id: 'u1', email: 'ana@trayo.ai', name: 'Ana', role: 'member' }] }
        : url.startsWith('/api/team/usage')
          ? {
              caps: { userUsd: 20, agentUsd: null },
              users: [
                { id: 'u1', email: 'ana@trayo.ai', spent: 21.5, cap: 20, daily_cap_usd: null },
              ],
              agents: [
                {
                  tab_id: 't1',
                  name: 'log watcher',
                  owner: 'ana@trayo.ai',
                  spent: 21.5,
                  cap: null,
                },
              ],
            }
          : {
              entries: [
                {
                  id: 2,
                  at: 1,
                  actor_kind: 'user',
                  user_email: 'bo@trayo.ai',
                  pane_id: null,
                  verb: 'tab.delete',
                  target: 't1',
                  outcome: 'refused',
                },
                {
                  id: 1,
                  at: 1,
                  actor_kind: 'pane',
                  user_email: 'ana@trayo.ai',
                  pane_id: 'p1',
                  verb: 'slack.post',
                  target: 'C1',
                  outcome: 'ok',
                },
              ],
            };
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }),
  );
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe('TeamSection', () => {
  it('lists people and the audit log, refusals marked', async () => {
    await act(async () => root.render(<TeamSection />));
    await act(async () => {});
    expect(host.textContent).toContain('ana@trayo.ai');
    const rows = host.querySelectorAll('.settings-team-audit tr');
    expect(rows).toHaveLength(2);
    expect(rows[0]?.getAttribute('data-outcome')).toBe('refused');
    expect(rows[0]?.textContent).toContain('tab.delete');
    // Spend: a person over their cap is marked.
    const spend = host.querySelectorAll('.settings-team-usage tr');
    expect(spend[0]?.hasAttribute('data-over')).toBe(true);
    expect(spend[0]?.textContent).toContain('$21.50');
    expect(spend[1]?.textContent).toContain('log watcher');
  });

  it('changes a role through PATCH /api/users/:id', async () => {
    await act(async () => root.render(<TeamSection />));
    await act(async () => {});
    const select = host.querySelector('select') as HTMLSelectElement;
    await act(async () => {
      select.value = 'admin';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(calls).toContain('PATCH /api/users/u1');
  });

  it('disables a person after a confirmation (review R2, D3)', async () => {
    vi.stubGlobal(
      'confirm',
      vi.fn(() => true),
    );
    await act(async () => root.render(<TeamSection />));
    await act(async () => {});
    const btn = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Disable');
    expect(btn).toBeDefined();
    await act(async () => btn?.click());
    expect(calls).toContain('PATCH /api/users/u1');
  });
});
