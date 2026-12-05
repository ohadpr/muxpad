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
 * does not exist, and stays quiet. When the team identity payload lands, this
 * is the one place that needs to read it.
 */
export function PersonalApprovals({ paneId }: { paneId: string }) {
  return <SlackApprovalAlert paneId={paneId} />;
}
