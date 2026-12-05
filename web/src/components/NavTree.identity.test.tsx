import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const me = {
  mode: 'proxy' as 'proxy' | 'off',
  kind: 'user' as const,
  user: { id: 'u1', email: 'alice@trayo.ai', name: null, role: 'member' as const },
  admin: false,
  signOutUrl: '/oauth2/sign_out',
};
vi.mock('../lib/team', async (orig) => ({
  ...(await orig<typeof import('../lib/team')>()),
  useTeamMe: () => me,
  useTeamUsers: () =>
    new Map([['u2', { id: 'u2', email: 'bob.smith@trayo.ai', name: null, role: 'member' }]]),
}));

const { IdentityFoot, OwnerMarks } = await import('./NavTree');

describe('identity batch: who is who in the sidebar', () => {
  beforeEach(() => {
    document.documentElement.dataset.team = '1';
  });
  afterEach(() => {
    delete document.documentElement.dataset.team;
    me.mode = 'proxy';
  });

  it('the foot names the signed-in person, with a chip and Sign out', () => {
    const html = renderToStaticMarkup(<IdentityFoot />);
    expect(html).toContain('>alice</span>');
    expect(html).toContain('>AL</span>');
    expect(html).toContain('href="/oauth2/sign_out"');
  });

  it('no foot on a single-user install', () => {
    me.mode = 'off';
    expect(renderToStaticMarkup(<IdentityFoot />)).toBe('');
  });

  it('a row shows its owner’s initials, and a lock when private', () => {
    const html = renderToStaticMarkup(
      <OwnerMarks tab={{ owner_id: 'u2', visibility: 'private' }} />,
    );
    expect(html).toContain('aria-label="Owner: bob.smith"');
    expect(html).toContain('>BS</span>');
    expect(html).toContain('aria-label="Private"');
    const shared = renderToStaticMarkup(
      <OwnerMarks tab={{ owner_id: 'u2', visibility: 'team' }} />,
    );
    expect(shared).not.toContain('Private');
  });

  it('nothing on a single-user install', () => {
    delete document.documentElement.dataset.team;
    expect(
      renderToStaticMarkup(<OwnerMarks tab={{ owner_id: 'u2', visibility: 'private' }} />),
    ).toBe('');
  });
});
