import type Database from 'better-sqlite3';
import type { Hono } from 'hono';
import { personalFeaturesEnabled } from '../personal-features.js';
import { approvalsRoutes } from './approvals.js';
import { githubRoutes } from './connectors/github-app.js';
import { slackBotRoutes } from './connectors/slack-bot.js';

/**
 * ── THE TEAM'S CONNECTORS, AND WHY THEY NEED A DOOR OF THEIR OWN ────────
 *
 * The team's Slack is a workspace BOT: posts go out as the bot and are
 * attributed to whose agent sent them, and safe actions need no approval.
 * The personal Slack posts AS THE OWNER and asks him every time.
 *
 * They are different products. They were also, after the merge, mounted at
 * the SAME PATH — `/api/slack` — one unconditionally and one behind the
 * personal seam, so a personal install had both and Hono resolved it by
 * declaration order. Nothing failed loudly; the owner's approval dialog
 * simply stopped being the thing in front of `/api/slack`.
 *
 * The merge gate caught it (`scripts/team-policy-check.mjs`), which is the
 * whole argument for that rule: one namespace, one door, and the door says
 * which install it is for.
 */
export interface TeamConnectorDeps {
  db: Database.Database;
}

/**
 * Mount them, or do nothing. The inverse of `mountPersonalFeatures` and
 * deliberately expressed that way rather than re-reading the env: the two
 * must never both be true, and the cheapest way to guarantee that is for one
 * to be the negation of the other.
 */
export function mountTeamConnectors(app: Hono, deps: TeamConnectorDeps): string[] {
  if (personalFeaturesEnabled()) return [];
  app.route('/api/slack', slackBotRoutes({ db: deps.db }));
  app.route('/api/github', githubRoutes({ db: deps.db }));
  // Risky actions wait for an owner's yes/no. Safe ones never reach here —
  // that is the team rule, and it is why this is not an approval FUNNEL like
  // the personal broker but a short list of things that need a human.
  app.route('/api/approvals', approvalsRoutes({ db: deps.db }));
  return ['slack', 'github', 'approvals'];
}
