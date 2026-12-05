import { describe, expect, it } from 'vitest';
import { type Me, mayUseTerminal } from './me';

/** Review R3 (L1): a team member is not offered a terminal; admins are. */
const me = (over: Partial<Me>): Me => ({
  mode: 'proxy',
  kind: 'user',
  user: null,
  admin: false,
  signOutUrl: null,
  ...over,
});

describe('mayUseTerminal', () => {
  it('hides it from a team member only', () => {
    expect(mayUseTerminal(me({}))).toBe(false);
    expect(mayUseTerminal(me({ admin: true }))).toBe(true);
    expect(mayUseTerminal(me({ mode: 'off' }))).toBe(true);
    expect(mayUseTerminal(null)).toBe(true);
  });
});
