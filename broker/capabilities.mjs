/**
 * WHAT THE BROKER GUARDS, AS A LIST RATHER THAN AS SLACK.
 *
 * ── THE RULE THIS FILE EXISTS TO MAKE SINGULAR ───────────────────────────
 * The owner, after being handed a read-only msgvault grant with no dialog in
 * front of it:
 *
 *   "I WANT ALL APPROVAL MECHANISM TO BE SINGULAR. If we define something as
 *    needing approval it means: that thing has to run in a separate zone
 *    inaccessible to the agent no matter how hard the agent tries; any attempt
 *    to use it has to go through some muxpad tool, and that tool handles
 *    showing the user the permission dialog, and only when given permission
 *    does muxpad facilitate the secure access. Agents never receive the key or
 *    direct access. Once the approval window times out the agent can no longer
 *    make calls."
 *
 * That is one mechanism with three properties — a zone, a dialog, an expiry —
 * and the broker already had all three for Slack. What it did not have was a
 * SECOND thing to apply them to: `slack.` was written into the action names,
 * the scope strings, the executor and the dialog. So a capability is now a
 * value, and Slack is the first of them rather than the shape of the whole.
 *
 * ── WHY THE BROKER BUILDS ARGV AND NEVER FORWARDS IT ─────────────────────
 * An earlier design filtered an agent's own argv (see server connectors/
 * passthrough.ts). Filtering is the weaker move: it has to enumerate what is
 * dangerous, and it was broken in one line during review —
 * `--log-file search query 'SELECT …'` ran arbitrary SQL approved as a search,
 * because a value-taking flag swallowed the subcommand.
 *
 * Here the agent sends an ACTION and a validated PAYLOAD, and the broker
 * composes the command line itself from a fixed template. There is no argv to
 * smuggle a flag through, so the class of attack is absent rather than
 * defended against — and the string the human approves is the string that
 * runs.
 */

/**
 * Slack: eleven verbs, FIVE of which are reads.
 *
 * `slack.dm` is NOT one of them, and the reasoning that briefly put it there
 * was wrong in a way worth recording. It is `conversations.open` — it notifies
 * nobody and delivers nothing — so it was moved into `readActions` to stop
 * every DM prompting for the ADDRESS as well as the message, with the
 * justification "what it can leak is what `slack.users` can: that a person
 * exists". That is false, and an adversarial review found it: a `D…` handle is
 * not obtainable any other way under a read grant — `slack.channels` asks for
 * public and private channels and omits `im`, `slack.search` returns names and
 * never ids — so putting `dm` in the read set turns `U…` → `D…` → `slack.read`
 * into an unattended path to the owner's private one-to-one history with any
 * colleague.
 *
 * It costs the install nothing here: when `timedGrants` is not 'read' the
 * timed scope is the FULL scope, whose action list already contains `dm`, so
 * a standing grant covers it either way. Only a read-scoped install is
 * affected, and there it is exactly the permission that should be asked for.
 */
export const SLACK = Object.freeze({
  id: 'slack',
  label: 'Slack',
  readScope: 'slack-team-read-v1',
  fullScope: 'slack-team-all-v2',
  readActions: Object.freeze([
    'slack.read',
    'slack.search',
    'slack.channels',
    'slack.users',
    'slack.thread',
  ]),
  actions: Object.freeze([
    'slack.post',
    'slack.unpost',
    'slack.read',
    'slack.search',
    'slack.channels',
    'slack.users',
    'slack.dm',
    'slack.thread',
    'slack.react',
    'slack.edit',
    'slack.upload',
  ]),
});

/**
 * msgvault: the owner's mail.
 *
 * ── IT IS NOT ALL READS ANY MORE ─────────────────────────────────────────
 * It used to be, and this note used to say so: no write set to hold back, so
 * `readScope` and `fullScope` were one list and a timed grant covered exactly
 * what a single approval would have.
 *
 * Drafting breaks that, and the split is the point. A draft puts text written
 * by an agent into the owner's mailbox under their name. It cannot send — the
 * tool has no send verb at this grant and muxpad asks for none — but "it will
 * be sitting there next to things you wrote" is a different promise from "it
 * read your mail", and the two must not be approvable by one gesture.
 *
 * The write set is one verb, not two: replying is all a Gmail source permits
 * (see msgvault.mjs for the measurement). A single-element list is still a
 * set that must not ride a duration.
 *
 * So `readScope` keeps the four reads and `fullScope` names everything. The
 * rule in core.mjs does the rest: a duration is offered only when the scope
 * being asked for is the READ scope, so a draft is always approve-once, with
 * its text in front of the person approving it.
 */
export const MSGVAULT = Object.freeze({
  id: 'msgvault',
  label: 'your mail',
  readScope: 'msgvault-read-v1',
  fullScope: 'msgvault-all-v1',
  // THE READS. `list-senders`, `meetings` and `person` cannot work against
  // agent-delegated msgvault — `person get` answers "not available in
  // agent-delegated mode", and the agent-token permission list has no
  // contacts scope at all (search.read, message.read, attachment.read,
  // stats.read, draft.*, calendar.*). An action name the broker accepts and
  // the tool refuses is a dialog that asks for something that cannot happen.
  readActions: Object.freeze([
    'msgvault.search',
    'msgvault.show-message',
    'msgvault.show-thread',
    'msgvault.export-attachment',
    'msgvault.export-attachments',
    'msgvault.stats',
    'msgvault.calendar-freebusy',
    'msgvault.calendar-conflicts',
  ]),
  /** ONE WRITE. `draft.create` is a real agent-token permission and
   *  `draft-reply` reaches the tool in delegated mode — verified against a
   *  live Gmail draft. There is no compose verb: a Gmail source answers
   *  `draft-compose` with `draft_disabled` no matter who asks, so offering it
   *  would only ever raise a dialog for an action the archive then refuses. */
  /**
   * ── APPROVED ONCE, WHATEVER THE GRANT SAYS ─────────────────────────────
   *
   * Actions that may NEVER ride a duration, however broad the permission. A
   * timed grant is consent to a KIND of act described in advance; these are
   * the ones whose effect is not known until the payload exists, so there is
   * nothing for an earlier approval to have covered.
   *
   * It needed to exist because the claim was being made in prose and enforced
   * nowhere. Reproduced: approve one `msgvault.search` for an hour, and the
   * minted grant carried `msgvault.run` — so
   * `msgvault.run { args: ['calendar','delete','primary','evt-1'] }`
   * dispatched with no dialog at all. Three separate comments said that could
   * not happen, and `argvIsRead()`, the function that would have decided it,
   * had zero production callers.
   *
   * Enforced in three places on purpose: the offer (`#timedAllowed`), the
   * decision (`#decideAuthorized`), and the spend (`grantCovers`). One of
   * those is enough to stop it; three is what stops the next edit re-opening
   * it quietly.
   */
  /**
   * ── AND THE THREE THAT CHANGE A REAL CALENDAR ───────────────────────
   *
   * The entry above closed the ARGV path: `msgvault.run {args:['calendar',
   * 'delete',…]}` could no longer ride a grant minted by approving a search.
   * It left the FRONT DOOR open. `msgvault.calendar-delete` is a first-class
   * action; it needs no argv review to reach, and it was still in the timed
   * set.
   *
   * Why that was live on this install rather than theoretical: msgvault sets
   * `timedReadOnly: false` — a deliberate call, because DRAFTS may ride a
   * blanket approval ("nothing here can send"). That reasoning is true of a
   * draft and false of a calendar write, and the two sit in one
   * `writeActions` list. With no `timedGrants` in the installed config the
   * timed scope is the FULL scope, so approving one `msgvault.search` for an
   * hour authorised deleting an event from the owner's real Google Calendar,
   * with no dialog, for the life of the grant. Verified against the running
   * broker's own config, which has no `timedGrants` key.
   *
   * The reads keep their duration. `calendar-freebusy` and
   * `calendar-conflicts` are in `readActions` and are untouched: asking what
   * is in the calendar is the thing a standing approval is FOR.
   */
  neverTimed: Object.freeze([
    'msgvault.run',
    'msgvault.calendar-create',
    'msgvault.calendar-update',
    'msgvault.calendar-delete',
  ]),
  writeActions: Object.freeze([
    'msgvault.draft-reply',
    'msgvault.draft-compose',
    'msgvault.calendar-create',
    'msgvault.calendar-update',
    'msgvault.calendar-delete',
    // THE ARGV PATH, and a write by definition: what it does depends on the
    // arguments, so it is classified by the worst thing it could be. It is
    // approved ONCE, with the exact command in front of the person approving
    // it — "u just review them" — which is now said in `neverTimed` below,
    // where something enforces it. This comment used to point at `timedWrite`,
    // a field that exists in the SERVER's advisory table and has never existed
    // here; the broker is the gate, and the gate did not know.
    'msgvault.run',
    'msgvault.draft-get',
    'msgvault.draft-edit',
    'msgvault.draft-delete',
  ]),
  /**
   * ── A DURATION DOES COVER THE DRAFTS, AND THAT IS THE OWNER'S CALL ──────
   *
   * This was `true`, and the note here argued it: "anything may put mail in
   * your mailbox for an hour" is a different bargain from reading. The owner
   * overruled it, in these words: "drop the requirement to reapprove drafts.
   * CRUD for drafts should fall under the blanket msgvault approval, these
   * are just drafts they are not sent automatically."
   *
   * The argument holds, because the premise it rests on is checked
   * elsewhere and still true: THERE IS NO SEND. msgvault's agent grant
   * carries `draft.*` and no send permission, muxpad asks for none, and the
   * one verb that could reach a provider's outbox does not exist at this
   * grant. So the worst a duration now buys is drafts the owner finds
   * sitting in their mailbox — visible, editable, deletable, and never on
   * their way to anyone.
   *
   * What it costs is real and worth stating once: an approval given for a
   * search now also covers writing, editing and deleting drafts until it
   * expires. The dialog says so.
   */
  timedReadOnly: false,
  get actions() {
    return Object.freeze([...this.readActions, ...this.writeActions]);
  },
});

export const CAPABILITIES = Object.freeze({ slack: SLACK, msgvault: MSGVAULT });

/** The capability an action belongs to, or undefined. The prefix IS the
 *  capability — `slack.post` is Slack's, `msgvault.search` is msgvault's — so
 *  no action can be claimed by two of them and none can be orphaned. */
export function capabilityOf(action) {
  if (typeof action !== 'string') return undefined;
  const dot = action.indexOf('.');
  if (dot <= 0) return undefined;
  return Object.hasOwn(CAPABILITIES, action.slice(0, dot))
    ? CAPABILITIES[action.slice(0, dot)]
    : undefined;
}
