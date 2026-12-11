import type Database from 'better-sqlite3';
import type { Hono } from 'hono';
import { peersRoutes } from './routes/peers.js';
import { connectorRoutes } from './routes/slack.js';

/**
 * ── THE FEATURES THAT BELONG TO ONE PERSON, BEHIND ONE SEAM ─────────────
 *
 * Slack-as-the-user and the mail/calendar archive exist because ONE human
 * owns the account being acted on: a post goes out under his name, the
 * archive is his mail, and the passkey approval in front of both is the
 * mechanism by which he consents each time.
 *
 * None of that survives contact with a team. There the post goes out as a
 * workspace bot and is attributed; nobody owns the keys personally; and the
 * owner's rule for that mode is that **everything is approved by definition**
 * — so an approval flow there is a dialog asking a question with no one
 * standing behind it.
 *
 * ── WHY A SEAM RATHER THAN A DELETION ───────────────────────────────────
 *
 * The team fork solved this by deleting these files. Measured on a trial
 * merge of 70 upstream commits — about one day of divergence — that produced
 * 25 conflicts, of which **12 were modify/delete**: `broker/core.mjs`,
 * `broker/msgvault.mjs`, `SlackPasskeyApproval.tsx`, `SlackApprovalAlert.tsx`,
 * `approval-request.ts` and their tests. Files one side keeps editing and the
 * other side has removed conflict on every merge, forever, and resolving them
 * carries no information at all.
 *
 * So they are MOUNTED here instead, from one place, and a mode that does not
 * want them simply does not call this. Twelve recurring conflicts become
 * zero, and nothing is lost on a single-user install — which is the whole
 * point, because the broker stays an option there.
 */
export interface PersonalFeatureDeps {
  db: Database.Database;
  dataDir: string;
  /** Lets a connector call relayed from a host be proven to come from it,
   *  which is what allows a remote machine to hold a timed approval. Shaped
   *  by routes/slack.ts rather than restated, so the two cannot drift. */
  signOrigin?: NonNullable<Parameters<typeof connectorRoutes>[0]['signOrigin']>;
}

/**
 * Are the single-person features part of this install?
 *
 * Keyed on the TEAM switch rather than a flag of its own, because there is
 * only one question here and two names for it would eventually disagree.
 * `MUXPAD_AUTH_MODE` is unset or `off` on a personal install — the upstream
 * default — and `proxy` on a team server behind its sign-in proxy.
 *
 * Read from `env` rather than captured at import, so a test can answer it
 * both ways in one process without reaching for a module reset.
 */
export function personalFeaturesEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const mode = (env.MUXPAD_AUTH_MODE ?? '').trim().toLowerCase();
  // Anything that is not plainly `off`/unset is treated as a team install.
  // A TYPO MUST NOT TURN THE PERSONAL FEATURES BACK ON: `MUXPAD_AUTH_MODE=prox`
  // is a team server somebody mis-typed, and mounting the owner's mail archive
  // on it would be the worst possible reading of an ambiguous value.
  return mode === '' || mode === 'off';
}

/**
 * Mount them, or do nothing. Returns what it mounted so a caller — or a test
 * — can see which namespaces exist, rather than inferring it from a 404.
 */
export function mountPersonalFeatures(app: Hono, deps: PersonalFeatureDeps): string[] {
  if (!personalFeaturesEnabled()) return [];
  const connectors = connectorRoutes({
    db: deps.db,
    dataDir: deps.dataDir,
    ...(deps.signOrigin ? { signOrigin: deps.signOrigin } : {}),
  });
  app.route('/api/slack', connectors.slack);
  // Its own top-level path: the archive is not part of Slack, and the two
  // only share the approval funnel behind them.
  app.route('/api/msgvault', connectors.archive);
  // Federation, the personal side: reading the owner's chats on a team muxpad
  // as HIM (the team instance names him by tailscaled whois). On a team
  // install this would let every member read through the box's tailnet
  // identity, so it exists only here. With no peers.json it lists nothing.
  app.route('/api/peers', peersRoutes({ db: deps.db, dataDir: deps.dataDir }));
  return ['slack', 'msgvault', 'peers'];
}
