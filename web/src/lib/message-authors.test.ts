import type { ChatEvent } from '@muxpad/shared';
import { inboundTextKey } from '@muxpad/shared';
import { describe, expect, it } from 'vitest';
import { matchMessageAuthors, splitAuthorTag } from './message-authors';

const user = (id: string, text: string, ts: number): ChatEvent => ({ kind: 'user', id, text, ts });
const row = (text: string, at: number, name: string) => ({
  key: inboundTextKey(text),
  at,
  user_id: `u-${name}`,
  name,
});

describe('matchMessageAuthors (identity batch)', () => {
  it('names each bubble from its own row; a repeat claims the next bubble, not the first', () => {
    const events = [user('e1', 'yes', 1_000), user('e2', 'yes', 60_000)];
    // newest first, as the server lists them
    const m = matchMessageAuthors(events, [row('yes', 59_000, 'boss'), row('yes', 900, 'bo')]);
    expect(m.get('e1')).toBe('bo');
    expect(m.get('e2')).toBe('boss');
  });

  it('never gives a row to a bubble from BEFORE the send', () => {
    const m = matchMessageAuthors([user('e1', 'hi', 1_000)], [row('hi', 60_000, 'boss')]);
    expect(m.size).toBe(0);
  });

  it('sees through a mode note the runner put in front', () => {
    const text = '<muxpad-mode>agent</muxpad-mode>\n\nrun it';
    const m = matchMessageAuthors([user('e1', text, 5_000)], [row('run it', 4_000, 'bo')]);
    expect(m.get('e1')).toBe('bo');
  });
});

describe('splitAuthorTag', () => {
  it('splits the leading server tag only', () => {
    expect(splitAuthorTag('[from alice] hi')).toEqual({ name: 'alice', rest: 'hi' });
    expect(splitAuthorTag('hi [from alice]')).toBeNull();
    expect(splitAuthorTag('[from agent: Ops] done')?.name).toBe('agent: Ops');
  });
});
