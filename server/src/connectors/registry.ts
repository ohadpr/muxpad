/**
 * WHAT EACH CONNECTOR VERB ACTUALLY DOES — the table the approval model needs.
 *
 * ── WHY THIS EXISTS SEPARATELY FROM THE SCOPING RULE ─────────────────────
 * `scope.ts` answers "may this machine's chats use this connector at all".
 * This answers the question that comes next and is just as easy to get wrong:
 * given that they may, is THIS verb a read or a write, and may it run on a
 * grant you gave earlier rather than one you are giving now.
 *
 * The owner's shape, in their words: "Long time grants are ok — my main
 * concern is mixing personal/work". So reads ride a timed grant and writes do
 * not, which is what makes "approve msgvault for a day" safe to offer: a day
 * of searching is a day of searching, not a day of sending.
 *
 * ── THREE RULES, AND THE REASON FOR EACH ─────────────────────────────────
 *
 * 1. AN UNKNOWN VERB IS REFUSED. Not "treated as a write" — refused. A verb
 *    this build has never heard of has no classification, and guessing on
 *    behalf of a future msgvault release is how `calendar.invite` would have
 *    arrived as a read.
 *
 * 2. A WRITE NEVER RIDES A TIMED GRANT. The payload is the thing you are
 *    consenting to, and a grant issued before the payload existed cannot have
 *    consented to it. This is the rule the existing Slack grant breaks today:
 *    `{teamID, 'slack-team-all-v2'}` covers all eleven verbs for a day,
 *    posting included.
 *
 * 3. SOME WRITES REACH OTHER PEOPLE, and that is worth saying out loud in the
 *    prompt rather than leaving the reader to know it. `calendar.invite` emails
 *    the attendees; `slack.post` is visible to a channel; a draft is not. The
 *    owner's requirement was "create email drafts, never send email", and an
 *    invite is the verb that walks around that requirement without being
 *    called "send".
 *
 * ── THIS COPY IS ADVISORY, LIKE THE SCOPING RULE ─────────────────────────
 * muxpad's process can be edited by the agents it is classifying, so the
 * broker enforces its own copy of this table before it mints anything. What
 * this buys is a refusal that happens early and explains itself, and ONE place
 * where a new connector's verbs are written down.
 */

export type VerbKind = 'read' | 'write';

export interface VerbRule {
  kind: VerbKind;
  /** May this run on a grant approved earlier? Writes: never. */
  timed: boolean;
  /**
   * A WRITE THAT MAY RIDE A DURATION, named one verb at a time.
   *
   * `classify` refuses to time any write by default, so that a stray
   * `timed: true` on a Slack post can never become a standing permission to
   * speak as the owner. msgvault's drafts are the exception the owner asked
   * for — "these are just drafts they are not sent automatically" — and it
   * holds only while the premise does: there is no send verb at that grant.
   */
  timedWrite?: boolean;
  /** Does it reach people other than the owner? Shown in the prompt. */
  notifiesOthers?: boolean;
  /** Refused outright, with this reason. */
  refuse?: string;
}

/**
 * Slack, matching the broker's own `TEAM_ACTIONS` vocabulary.
 *
 * `unpost` and `edit` are writes even though they remove or change rather than
 * add: deleting someone's view of a message is as visible as posting one, and
 * an edit can turn an approved sentence into any other sentence.
 */
const SLACK: Record<string, VerbRule> = {
  'slack.read': { kind: 'read', timed: true },
  'slack.search': { kind: 'read', timed: true },
  'slack.channels': { kind: 'read', timed: true },
  'slack.users': { kind: 'read', timed: true },
  'slack.thread': { kind: 'read', timed: true },
  // A LOOKUP, NOT A SEND. `conversations.open` turns a person into the `D…`
  // conversation id a post has to be addressed to; the recipient is not
  // notified and nothing appears anywhere. Classed as an untimed write that
  // notifies others, it demanded its own single-use approval before every DM
  // — so a standing grant that covered the message did not cover addressing
  // it, and "approve forever" kept asking on the next DM.
  //
  // `timed: true` with the reads: it may ride a grant, and the thing it can
  // leak is the same thing `slack.users` can — that a person exists.
  'slack.dm': { kind: 'read', timed: true, notifiesOthers: false },
  'slack.post': { kind: 'write', timed: false, notifiesOthers: true },
  'slack.react': { kind: 'write', timed: false, notifiesOthers: true },
  'slack.edit': { kind: 'write', timed: false, notifiesOthers: true },
  'slack.unpost': { kind: 'write', timed: false, notifiesOthers: true },
  'slack.upload': { kind: 'write', timed: false, notifiesOthers: true },
};

/**
 * msgvault — the ACTIONS THE BROKER ACCEPTS, which is now the only vocabulary.
 *
 * ── WHY THIS LIST CHANGED SHAPE ──────────────────────────────────────────
 * It used to mirror the permission words `agent-token issue` takes
 * (`search.read`, `draft.create`, `calendar.invite`…), because the design at
 * the time was: hand the agent a scoped token and FILTER the argv it writes.
 * That design is gone. The broker composes the command line itself from a
 * validated payload (broker/capabilities.mjs, broker/msgvault.mjs), so what
 * muxpad must be able to classify is the broker's action, not msgvault's
 * permission word.
 *
 * Two vocabularies for one connector is how a verb ends up approved under a
 * name that does not describe it — which is the exact bug a reviewer found in
 * the argv filter. So there is one.
 *
 * FOUR, not seven. `list-senders`, `meetings` and `person` were listed and
 * cannot work against msgvault 0.22.0 — verified against the real binary:
 * `list-senders` is refused by agent-delegated mode, and the other two are
 * parent command trees with no positional and no `--json`. A verb muxpad
 * will classify and the tool will refuse is a prompt asking for something
 * that cannot happen.
 *
 * ── IT IS NOT ALL READS ANY MORE ────────────────────────────────────────
 * It was, and this note said so. Drafting is the exception, and it is listed
 * as what it is: `kind: 'write'`, `timed: false`. A draft may never ride an
 * existing grant, so every one of them is approved on its own with its text
 * on screen — enforced in the broker (capabilities' `timedReadOnly`) and said
 * again here, because this table is what muxpad uses to describe an approval
 * before the broker ever sees it.
 *
 * `calendar.write` and `calendar.invite` are still absent, and that is still
 * stronger than refusing them: no action name to request, no validator to
 * reach, no argv template to fill. Inviting attendees is sending mail under
 * somebody's name, which is the line drafting deliberately does not cross —
 * the grant carries draft permissions and no send permission at all.
 */
const MSGVAULT: Record<string, VerbRule> = {
  'msgvault.search': { kind: 'read', timed: true },
  'msgvault.show-message': { kind: 'read', timed: true },
  'msgvault.show-thread': { kind: 'read', timed: true },
  'msgvault.export-attachment': { kind: 'read', timed: true },
  // Same bytes, reached from a MESSAGE id rather than a content hash — the
  // hash is only learnable from an approved read, so the per-file verb alone
  // meant two dialogs for one email's attachments. Same kind, same timed.
  'msgvault.export-attachments': { kind: 'read', timed: true },
  'msgvault.stats': { kind: 'read', timed: true },
  // `notifiesOthers: false`, stated rather than left absent: it is the fact
  // that separates a draft from every other write in this table. Nothing
  // leaves, nobody is told, and the owner opens their mailbox to find it.
  //
  // Replying is the only draft verb there is — a Gmail source refuses
  // `draft-compose` with `draft_disabled`, so muxpad never offers it.
  //
  // `timed: true` on all four, which `msgvault.draft-reply` did not have.
  // The owner's call: "drop the requirement to reapprove drafts. CRUD for
  // drafts should fall under the blanket msgvault approval, these are just
  // drafts they are not sent automatically." It rests on a fact checked in
  // the broker and still true — there is no send verb at this grant — so a
  // duration buys drafts in the mailbox, never mail on its way out.
  'msgvault.draft-reply': { kind: 'write', timed: true, timedWrite: true, notifiesOthers: false },
  // A NEW email, to somebody there may be no thread with. Still a draft:
  // `notifiesOthers: false` because nothing leaves until the owner sends it.
  // A live calendar event, with no guests and no reminders — the broker
  // refuses both flags, so nothing is sent to anybody and this stays
  // draft-shaped. Inviting people remains the owner's own act.
  // Two READS of the owner's own calendar, passed `--read-only` at the tool
  // as well: "is that slot free" is half of what makes creating an event
  // usable, and the half that otherwise comes back as another admin install.
  // The argv path: a write by definition (what it does depends on the args)
  // and never timed — the command is approved once, as read.
  'msgvault.run': { kind: 'write', timed: false, notifiesOthers: false },
  'msgvault.calendar-freebusy': { kind: 'read', timed: true, notifiesOthers: false },
  'msgvault.calendar-conflicts': { kind: 'read', timed: true, notifiesOthers: false },
  // …and fixing or removing one afterwards. Same guest rule as create: the
  // broker refuses every flag that would email somebody.
  'msgvault.calendar-update': {
    kind: 'write',
    timed: true,
    timedWrite: true,
    notifiesOthers: false,
  },
  'msgvault.calendar-delete': {
    kind: 'write',
    timed: true,
    timedWrite: true,
    notifiesOthers: false,
  },
  'msgvault.calendar-create': {
    kind: 'write',
    timed: true,
    timedWrite: true,
    notifiesOthers: false,
  },
  'msgvault.draft-compose': {
    kind: 'write',
    timed: true,
    timedWrite: true,
    notifiesOthers: false,
  },
  'msgvault.draft-get': { kind: 'write', timed: true, timedWrite: true, notifiesOthers: false },
  'msgvault.draft-edit': { kind: 'write', timed: true, timedWrite: true, notifiesOthers: false },
  'msgvault.draft-delete': {
    kind: 'write',
    timed: true,
    timedWrite: true,
    notifiesOthers: false,
  },
};

export const VERBS: Record<string, VerbRule> = { ...SLACK, ...MSGVAULT };

export interface Classification {
  ok: boolean;
  kind?: VerbKind;
  /** May it run on an existing grant? False for every write, and for a
   *  refusal, so a caller that ignores `ok` still cannot auto-dispatch. */
  timed: boolean;
  notifiesOthers?: boolean;
  reason?: string;
}

/**
 * Classify a verb, failing closed.
 *
 * Note `timed: false` on every refusal path. A caller that checks only
 * `classify(...).timed` before reusing a grant is wrong, but it is wrong in
 * the safe direction — which is the one property worth having in a function
 * whose answers decide whether something runs without asking.
 */
export function classify(verb: string): Classification {
  const rule = Object.hasOwn(VERBS, verb) ? VERBS[verb] : undefined;
  if (!rule)
    return {
      ok: false,
      timed: false,
      reason: `muxpad does not know the verb ${verb}, so it cannot say what approving it would allow`,
    };
  if (rule.refuse) return { ok: false, kind: rule.kind, timed: false, reason: rule.refuse };
  return {
    ok: true,
    kind: rule.kind,
    // Belt and braces: a write is never timed even if the table says so —
    // UNLESS it names itself `timedWrite`. The blanket rule exists so that a
    // stray `timed: true` on a Slack post can never hand out a standing
    // permission to speak as the owner; the exception exists because the
    // owner decided msgvault's drafts may ride one, on the stated ground
    // that nothing at that grant can send. An exception that has to be
    // written per verb is the kind this guard can live with.
    timed: rule.timed === true && (rule.kind === 'read' || rule.timedWrite === true),
    // ALWAYS present for a verb that will run. "Does this reach other
    // people?" is a question that must not be answered by a missing field:
    // absent reads as false at a call site that forgot to think about it, and
    // reads as "nobody asked" at one that did. It is a boolean now.
    notifiesOthers: rule.notifiesOthers === true,
  };
}

/** Every verb muxpad knows, for generating the broker's allowlist and for
 *  showing a reader what a connector can do at all. */
export function verbsOf(connector: string): string[] {
  const prefix = `${connector}.`;
  return Object.keys(VERBS)
    .filter((v) => v.startsWith(prefix))
    .sort();
}

/**
 * ── WHAT USED TO BE HERE, AND WHY IT IS NOT ──────────────────────────────
 * `FORBIDDEN_FLAGS` and `REFUSED_COMMANDS`: the flags and subcommands the
 * argv pass-through had to strip — `--agent-url`, `--home`, `query`,
 * `export-*`, `export-token` and the rest.
 *
 * They are gone because the thing they protected is gone. The agent no longer
 * writes argv at all: it sends an action and a payload, and the broker
 * composes the command line from a fixed template (broker/capabilities.mjs,
 * broker/msgvault.mjs). A filter has to enumerate what is dangerous and a
 * reviewer broke this one in a single line — `--log-file search query
 * \'SELECT …\'` ran arbitrary SQL approved as a search, because a
 * value-taking flag swallowed the subcommand. A template has no slot to
 * smuggle a flag through, so the class of attack is absent rather than
 * defended against.
 *
 * Do not bring them back without bringing back argv forwarding, which is the
 * only thing they were ever for.
 */
