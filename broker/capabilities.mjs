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
 * Slack: eleven verbs, SIX of which are reads.
 *
 * `slack.dm` moved into the read set. It is `conversations.open` — it turns a
 * person into the `D…` conversation id a post must be addressed to, notifies
 * nobody and delivers nothing — but it sat outside `readActions`, and
 * `#timedAllowed` will not approve a verb outside that set for a duration.
 * With `timedGrants: 'read'` that made every DM prompt for the LOOKUP even
 * when a standing grant already covered the message, which is the "it keeps
 * asking me for permission even if I say forever" that would not go away.
 *
 * What it can leak is what `slack.users` can: that a person exists. The
 * channel-allowlist refusal above it is untouched — with an allowlist set,
 * opening a DM is still refused outright, allowlist or grant.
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
    'slack.dm',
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
  writeActions: Object.freeze([
    'msgvault.draft-reply',
    'msgvault.draft-compose',
    'msgvault.calendar-create',
    'msgvault.calendar-update',
    'msgvault.calendar-delete',
    // THE ARGV PATH, and a write by definition: what it does depends on the
    // arguments, so it is classified by the worst thing it could be. It is
    // deliberately NOT in `timedWrite` — the curated verbs ride a duration
    // because what they do is fixed and described; free-form argv is
    // approved once, with the exact command in front of the person
    // approving it. "u just review them."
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
