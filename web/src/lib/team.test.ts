import { afterEach, describe, expect, it } from 'vitest';
import { brandTitle, initials, isTeamShell } from './team';

afterEach(() => {
  delete document.documentElement.dataset.team;
});

describe('team shell (identity batch)', () => {
  it('titles say "muxpad team" on a team server, and only there', () => {
    expect(brandTitle('Cards · muxpad')).toBe('Cards · muxpad');
    document.documentElement.dataset.team = '1';
    expect(isTeamShell()).toBe(true);
    expect(brandTitle('Cards · muxpad')).toBe('Cards · muxpad team');
    expect(brandTitle('muxpad team')).toBe('muxpad team');
  });

  it('initials come from the name, else the email local part', () => {
    expect(initials({ email: 'alice@trayo.ai', name: null })).toBe('AL');
    expect(initials({ email: 'bob.smith@trayo.ai', name: null })).toBe('BS');
    expect(initials({ email: 'x@trayo.ai', name: 'Dana Lee' })).toBe('DL');
  });
});
