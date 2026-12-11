import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { mountPersonalFeatures, personalFeaturesEnabled } from './personal-features.js';
import { openDb } from './store/db.js';

/**
 * ── ONE SEAM, SO A MERGE STOPS COSTING TWELVE CONFLICTS ─────────────────
 *
 * Slack-as-the-user and the mail archive belong to a single person. The team
 * fork removed them, and a trial merge of 70 upstream commits — about one day
 * of divergence — produced 25 conflicts, TWELVE of them modify/delete on
 * exactly those files and their tests. Mounting them from one place instead
 * makes that number zero without losing anything on a personal install.
 *
 * The predicate is the interesting half. It keys on the TEAM switch rather
 * than inventing a flag of its own, because there is only one question here
 * and two names for it would eventually disagree.
 */
describe('personalFeaturesEnabled', () => {
  it('is on for a personal install — unset is the default', () => {
    expect(personalFeaturesEnabled({})).toBe(true);
    expect(personalFeaturesEnabled({ MUXPAD_AUTH_MODE: '' })).toBe(true);
    expect(personalFeaturesEnabled({ MUXPAD_AUTH_MODE: 'off' })).toBe(true);
    expect(personalFeaturesEnabled({ MUXPAD_AUTH_MODE: ' OFF ' })).toBe(true);
  });

  it('is off behind a team sign-in proxy', () => {
    expect(personalFeaturesEnabled({ MUXPAD_AUTH_MODE: 'proxy' })).toBe(false);
  });

  // A TYPO MUST NOT MOUNT THE OWNER'S MAIL ARCHIVE ON A TEAM SERVER. The
  // same rule the team fork's own config parser states: anything that is not
  // plainly off is treated as a team install, because the failure directions
  // are not symmetric — a personal install that wrongly withholds Slack is an
  // annoyance, a team server that wrongly serves one person's inbox is not.
  it('treats a MIS-TYPED mode as a team install, not a personal one', () => {
    for (const typo of ['prox', 'Proxy ', 'team', 'on', 'true', 'ofF!']) {
      expect(personalFeaturesEnabled({ MUXPAD_AUTH_MODE: typo }), typo).toBe(false);
    }
  });
});

describe('mountPersonalFeatures', () => {
  const deps = () => ({ db: openDb(':memory:'), dataDir: '/tmp/muxpad-personal-test' });

  it('mounts both namespaces on a personal install, and says which', () => {
    const app = new Hono();
    const prev = process.env.MUXPAD_AUTH_MODE;
    process.env.MUXPAD_AUTH_MODE = '';
    try {
      expect(mountPersonalFeatures(app, deps())).toEqual(['slack', 'msgvault', 'peers']);
    } finally {
      if (prev === undefined) process.env.MUXPAD_AUTH_MODE = '';
      else process.env.MUXPAD_AUTH_MODE = prev;
    }
  });

  it('mounts NOTHING in team mode — not a route that refuses, no route at all', () => {
    const app = new Hono();
    const prev = process.env.MUXPAD_AUTH_MODE;
    process.env.MUXPAD_AUTH_MODE = 'proxy';
    try {
      expect(mountPersonalFeatures(app, deps())).toEqual([]);
    } finally {
      if (prev === undefined) process.env.MUXPAD_AUTH_MODE = '';
      else process.env.MUXPAD_AUTH_MODE = prev;
    }
  });
});
