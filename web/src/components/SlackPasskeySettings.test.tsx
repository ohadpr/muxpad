import { describe, expect, it } from 'vitest';
import { grantLabel } from './SlackPasskeySettings';

/**
 * ── A STANDING PERMISSION MUST SAY WHAT IT IS OVER ──────────────────────
 *
 * Every row in this panel rendered the literal string "Slack access", which
 * was harmless while Slack was the only thing that could hold a grant and
 * wrong the moment the mail archive could: a standing permission over the
 * owner's inbox was listed — and revoked — under the name of a different
 * product. The grant's own action is what knows.
 *
 * The rest of the panel needs a live broker to render, so this pins the part
 * that does not: the naming. The "Revoke all permissions" button and the
 * "until you revoke it" row are verified against the running install.
 */
describe('a grant is named by the capability it is over', () => {
  it('names Slack and the mail archive differently', () => {
    expect(grantLabel('slack.all')).toBe('Slack access');
    expect(grantLabel('slack.read-all')).toBe('Slack access');
    expect(grantLabel('msgvault.all')).toBe('Mail and calendar access');
    expect(grantLabel('msgvault.read-all')).toBe('Mail and calendar access');
  });

  it('shows an unknown capability rather than guessing at it', () => {
    // A capability this build has never heard of is a thing to show plainly,
    // not to label as whichever product happens to be first in the file.
    expect(grantLabel('calendar.all')).toBe('calendar access');
    expect(grantLabel(undefined)).toBe('Access');
    expect(grantLabel('')).toBe('Access');
  });
});
