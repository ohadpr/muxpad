import { act } from 'react';
import { createRoot } from 'react-dom/client';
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

  it('the foot names the signed-in person, and nothing else', () => {
    // ONE CONTROL. The row used to carry a build stamp and a permanent
    // "Sign out" beside the name; both are in the menu now, so what the
    // closed foot shows is who you are and that there is more.
    const html = renderToStaticMarkup(<IdentityFoot />);
    expect(html).toContain('>alice</span>');
    expect(html).toContain('>AL</span>');
    expect(html).toContain('aria-haspopup="true"');
    expect(html).not.toContain('href="/oauth2/sign_out"');
  });

  it('…and the way out is one click inside it', async () => {
    // The property the old assertion protected — sign-out is REACHABLE —
    // survives the redesign, so it is still asserted. A static render cannot
    // see it any more, which is the whole reason this test opens the menu
    // rather than being deleted.
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => {
      root.render(<IdentityFoot />);
    });
    expect(host.querySelector('a[href="/oauth2/sign_out"]')).toBeNull();
    await act(async () => {
      host.querySelector<HTMLButtonElement>('.navtree-identity-who')?.click();
    });
    expect(host.querySelector('a[href="/oauth2/sign_out"]')).not.toBeNull();
    expect(host.textContent).toContain('alice@trayo.ai');
    await act(async () => root.unmount());
    host.remove();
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
