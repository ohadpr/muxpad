import { isTeamShell } from '../lib/team';
import { SlackApprovalAlert } from './SlackApprovalAlert';

/**
 * ── THE APPROVAL SURFACE THAT ONLY A SINGLE-PERSON INSTALL HAS ──────────
 *
 * The passkey dialog and the card above the composer exist because ONE human
 * owns the account being acted on — a Slack post goes out under his name, the
 * archive is his mail — and this is where he consents, each time.
 *
 * A team install has neither half of that. The post goes out as a workspace
 * bot and is attributed; nobody owns the keys personally; and the rule there
 * is that **everything is approved by definition**. An approval dialog in
 * that mode is a question with nobody standing behind it.
 *
 * ── WHY THIS WRAPPER EXISTS AT ALL ──────────────────────────────────────
 *
 * It is one import and one name, in front of a component that is rendered at
 * three places in ChatPane. The team fork removed those three lines and the
 * files behind them, and a trial merge measured what that costs: of 25
 * conflicts across one day of divergence, TWELVE were modify/delete — this
 * component, the passkey dialog, approval-request, the broker and their
 * tests. Files one side edits and the other has deleted conflict on every
 * merge forever, and resolving them teaches nobody anything.
 *
 * With a seam, a mode that does not want this renders nothing and the three
 * call sites never move. The gate itself is still server-side: the routes
 * behind it are not mounted (see server/src/personal-features.ts), so this
 * already draws nothing on a team install — it polls, is told the namespace
 * does not exist, and stays quiet.
 *
 * ── AND NOW IT READS THE IDENTITY, BECAUSE "QUIET" WAS NOT QUIET ────────
 *
 * Measured against a real team install (MUXPAD_AUTH_MODE=proxy behind a
 * header-injecting proxy, browser probe): the alert polls
 * `/api/slack/passkey/status` every 15 SECONDS, forever, and every one of
 * those was a 404 in the browser's console. The component swallows the error
 * — nothing is drawn, nothing is shown to the person — so this never failed a
 * test and never looked broken. It is still a request per quarter-minute per
 * open tab asking a team server for one man's approval queue.
 *
 * The mark on the HTML shell answers it, SYNCHRONOUSLY. The server sets
 * `data-team="1"` in team mode (team/brand.ts) precisely so branding is right
 * on the first paint, and this is the same question. No request, no first
 * frame in which the poller is mounted, nothing to unmount.
 *
 * A server that failed to mark the shell reads as PERSONAL, deliberately: the
 * same rule as `mayUseTerminal` in lib/me.ts — the server decides what a
 * caller may do, and this only hides the offer. Guessing the other way would
 * drop the passkey card on the install that needs it, and a Slack post would
 * then wait on a dialog that never opens.
 */
export function PersonalApprovals({ paneId }: { paneId: string }) {
  if (isTeamShell()) return null;
  return <SlackApprovalAlert paneId={paneId} />;
}
