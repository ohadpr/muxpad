/**
 * msgvault, from the broker's side of the wall.
 *
 * The agent never holds the grant, never names the binary and never writes a
 * flag. It sends an action and a payload; this module validates the payload,
 * composes the whole command line itself, and runs it as the broker's own
 * account with the grant file the agent cannot open.
 *
 * ── EVERY ARGUMENT IS COMPOSED, NEVER FORWARDED ──────────────────────────
 * See capabilities.mjs for why. The short version: a filter must enumerate
 * what is dangerous and one was broken in a single line during review, while
 * a template has no slot for a flag at all. `spec` below is that template —
 * the verb is a constant, and every value that varies is checked against a
 * shape before it is placed.
 *
 * ── AND THE DAEMON STILL REFUSES INDEPENDENTLY ───────────────────────────
 * Measured through this grant: `query` (arbitrary SQL), `export-messages`,
 * `export-token`, `list-accounts` and `draft-compose` are refused by
 * msgvault's own delegated mode. So the list below is not the only thing
 * standing between an agent and the archive — it is the part that decides
 * what the human is asked to approve.
 */

/**
 * NO LEADING `-`, ANYWHERE A VALUE IS FREE TEXT.
 *
 * A review disproved this file's own claim. msgvault is cobra/pflag, so a
 * positional beginning with `-` IS parsed as a flag at the binary, whatever
 * the argv array looks like from here: `search '--local'` came back with
 * "provide a search query", i.e. the query had been eaten. The argv-array
 * assertion in the tests was true and irrelevant.
 *
 * Two defences, both applied, because they fail differently:
 *   · reject a leading `-` here, so the DIALOG and the command agree — a
 *     query the human reads as text must not run as a flag;
 *   · pass `--` before the positional (see the templates), so even a value
 *     that gets past this cannot be read as one.
 *
 * Verified against msgvault 0.22.0 offline: `search --json -- '--account=x'`
 * reaches the daemon with the string intact, while `search '--account=x'`
 * does not.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { reviewArgv } from './msgvault-argv.mjs';

const str = (v, max) =>
  typeof v === 'string' && v.length > 0 && v.length <= max && !v.startsWith('-');
/** An id as msgvault prints it. Deliberately narrow: ids come back from a
 *  previous approved read, so anything outside this is not an id the agent
 *  could have learned legitimately — and it may not begin with `-`. */
const ID = /^(?!-)[A-Za-z0-9_.:@+-]{1,128}$/;

/**
 * ── THE OWNER'S DEFAULT IDENTITY: WHERE A NEW EMAIL IS DRAFTED ──────────
 *
 * The owner's rule, verbatim: "new emails - default to me@example.com that's
 * it". So a compose names this mailbox explicitly instead of leaving msgvault
 * to choose — and the dialog shows it, so a draft headed for the wrong
 * mailbox is visible before it is written rather than discovered afterwards.
 *
 * It is passed as `--account`, which msgvault matches against a source's
 * identifier (the address `list-accounts` prints). To change the default,
 * change this one line and reinstall the broker; nothing else spells it.
 *
 * An agent cannot override it: the account, from and source-id flags are not
 * an agent's to set (the argv gate refuses them for the same reason), and the
 * typed verbs below never read one from the payload.
 */
const OWNER_DRAFT_ACCOUNT_FALLBACK = 'me@example.com';

/**
 * WHICH MAILBOX A DRAFT IS WRITTEN INTO — from CONFIG, not from this file.
 *
 * It used to be a constant here, and that one decision is why msgvault has
 * felt permanently broken. The repo is PUBLIC, so the constant had to be a
 * placeholder; the installed copy was hand-edited to the real address. Which
 * means the two can never be the same file — and `install.sh` copies the repo
 * over the install, so reinstalling would point every draft at
 * `me@example.com`. Nobody reinstalls something that breaks drafts, so the
 * broker sat at its 14 November copy while every fix since landed in git and
 * changed nothing on the machine. Measured 2026-11-27: thirteen days stale,
 * including the calendar fix written specifically to unbreak calendars.
 *
 * The address is not a secret, but it IS the owner's, and owner-specific
 * values in shipped source are what create this trap. It reads from the same
 * place `defaultCalendar` already does, so the repo is now installable
 * verbatim and the owner's mailbox lives in config where it belongs.
 */
/**
 * ── ONE READER FOR THE OWNER'S CONFIG, AND PURE PICKERS OVER IT ─────────
 *
 * The path was spelled out in four places, each with its own try/catch, and
 * every value it yields was therefore UNTESTABLE: the file is root-owned, so
 * a test can only exercise these by having the real machine's config happen
 * to say the right thing. That is how `draftSourceId` would have shipped
 * unverified, and it is the same shape of gap that let compose aim at the
 * wrong mailbox in the first place.
 *
 * So reading is one function, and every decision made from what it read is a
 * pure function of a plain object. No env override: this process runs as
 * root, and a variable that re-points its config is not a test seam worth
 * having.
 */
const INTEGRATIONS = '/Library/muxpad/integrations.json';
function integrations() {
  try {
    return JSON.parse(readFileSync(INTEGRATIONS, 'utf8'))?.msgvault ?? null;
  } catch {
    return null;
  }
}

/** The mailbox a NEW email is composed into, named by address. */
export function pickDraftAccount(cfg) {
  const v = cfg?.draftAccount;
  return typeof v === 'string' && CAL_ACCOUNT.test(v) ? v : OWNER_DRAFT_ACCOUNT_FALLBACK;
}

/** The mail source a NEW email is composed into, named by the id the
 *  `[[gmail.drafts]]` grant is keyed by. `null` means none is configured. */
export function pickDraftSourceId(cfg) {
  const v = cfg?.draftSourceId;
  return Number.isInteger(v) && v > 0 && v < 1e6 ? v : null;
}

export function ownerDraftAccount() {
  return pickDraftAccount(integrations());
}

/** @deprecated Read {@link ownerDraftAccount} instead; kept so an older
 *  caller cannot silently compose into the placeholder. */
export const OWNER_DRAFT_ACCOUNT = OWNER_DRAFT_ACCOUNT_FALLBACK;

/**
 * ── THE SOURCE ID, WHICH IS THE THING THE GRANT IS ACTUALLY KEYED BY ────
 *
 * This exists because naming the mailbox by ADDRESS could not be made to
 * work, and the failure was silent in the one way that matters.
 *
 * msgvault gates draft creation per source, in config, as
 * `[[gmail.drafts]]` with `source_id = N` and `enabled = true`. The grant is
 * a NUMBER. Compose named the mailbox by address instead, so the two halves
 * of one decision were written in two different vocabularies, in two files,
 * by two people (the owner edits the toml; the broker is installed from
 * here) — and nothing anywhere checked that they referred to the same
 * mailbox. When they did not, msgvault answered `draft_disabled`, which
 * reads as "drafting is off" and is indistinguishable from the grant never
 * having been added. Observed: the grant was enabled on `source_id = 1`
 * while the installed broker composed into a hardcoded address, and compose
 * failed for days while `draft-reply` worked — because a reply passes NO
 * destination and inherits the parent message's source, so it rode the
 * grant that existed.
 *
 * ── AND THAT IS NOT WHY COMPOSE FAILS. READ THIS BEFORE ACTING ON THE ────
 *
 * The paragraph above is a real defect and a real fix, and it is NOT the
 * cause of compose failing on this archive. It reads like one, and that cost
 * a night: it was taken as the explanation, the owner was told the limit had
 * been misdiagnosed, and the measurement that settles it was already written
 * down one screen away (see `msgvault.draft-compose` in SPEC).
 *
 * Re-run by the owner 2026-12-04, locally as the service account, with the
 * grant present and the destination named by the id the grant is keyed by —
 * i.e. with every confusion in this note removed:
 *
 *   [[gmail.drafts]] source_id = 1, enabled = true
 *   draft-compose --source-id 1 …  →  Error: draft_disabled
 *
 * A GMAIL SOURCE CANNOT COMPOSE. It can only draft a REPLY. Fixing the
 * vocabulary was worth doing and changes nothing about that; compose starts
 * working when an IMAP source with `[[imap.drafts]]` exists, and not before.
 *
 * So the destination is now the same integer the grant is, when config says
 * one. `--source-id` is exact; `--account` is a match against a display
 * string. The address path stays as the fallback so an install that only
 * sets `draftAccount` keeps working.
 *
 * NEITHER IS AN AGENT'S TO SET. Both come from root-owned config, and the
 * argv gate refuses `--source-id`, `--account` and `--from` from a caller
 * for the same reason it always did.
 */
export function ownerDraftSourceId() {
  return pickDraftSourceId(integrations());
}

/**
 * A DELIBERATE REFUSAL, tagged so it can be repeated to the caller.
 *
 * The broker's HTTP layer answers every exception with a fixed `Request
 * refused or invalid`, which is right for an unexpected fault — a stack or a
 * path must never cross that wall — and wrong for these: "search has no
 * --deep" and "add-account administers the archive itself" are the whole
 * value of the review, and the only thing that tells an agent how to fix its
 * call. Without them every refusal reads as "msgvault is broken", which is a
 * complaint this repo has actually received.
 *
 * So these say they are safe to repeat; nothing else does.
 */
const fail = (m) => {
  throw Object.assign(new Error(m), { refusal: true });
};

/**
 * Each action: how to validate the payload, and the exact argv to run.
 * `describe` is the one line the human reads in the dialog — it must name the
 * thing being asked for, because approving "search" without its query is
 * approving nothing.
 */
/**
 * ── WHAT IS NOT HERE, AND WHY ────────────────────────────────────────────
 * `list-senders`, `meetings` and `person` were advertised and CANNOT WORK
 * against msgvault 0.22.0. Verified offline against the real binary with a
 * dummy token and a dead agent-url, so the refusal comes from msgvault's own
 * argument handling rather than from any daemon:
 *
 *   list-senders  → "list-senders is not available in agent-delegated mode"
 *   meetings      → a parent command (actions|context|metrics); `meetings
 *                   --json` is "unknown flag", `meetings foo` is "unknown
 *                   command", and every subcommand is refused in delegated
 *                   mode too
 *   person        → a parent command tree (get|list|identities|…); `person
 *                   'Alice' --json` is "unknown flag" and takes the name as a
 *                   subcommand. The documented read-only lookup is a SQL
 *                   `query`, which delegated mode refuses by design.
 *
 * A review found two of these; the third turned up when every verb was run.
 * They are removed rather than repaired because repairing them means either
 * a verb that needs an id the agent has no way to get, or re-enabling a path
 * the archive deliberately closes. Four verbs that work beat seven that are
 * three-sevenths fiction.
 */

/** RFC3339, or a local `YYYY-MM-DDTHH:MM` paired with a zone. */
const CAL_WHEN = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2})?([.+-][\d:.]+|Z)?)?$/;
/**
 * The account + calendar every calendar verb needs, validated once.
 *
 * ── AN EMAIL, OR A SOURCE IDENTIFIER, WHICH IS NOT THE SAME SHAPE ────────
 *
 * This was `/^[^\s@]+@[^\s@]+$/` — one address, one `@` — and that regex
 * cannot express what msgvault calls a calendar source. `list-accounts`
 * prints them as ACCOUNT SLASH CALENDAR:
 *
 *   me@example.com/me@example.com
 *   me@example.com/work@example.com
 *   me@example.com/c_family@group.calendar.google.com
 *
 * Two `@`, so every one of them was refused here — before the request
 * reached msgvault at all — with "Give the calendar account (an email
 * address)". Meanwhile the bare `me@example.com` that this DID accept resolves
 * to the Gmail source, which is not a calendar, and msgvault answered every
 * call `403 calendar operation denied: enabled calendar source is
 * required`. The one string that could name a calendar was the one string
 * muxpad would not send.
 *
 * `--account` is msgvault's own documented input ("configured calendar
 * source name or OAuth account"), so both forms are accepted now. This is
 * NOT the draft-side `--account` refusal being loosened: that one is about
 * an agent choosing which identity SENDS MAIL, and it stays exactly as it
 * is. Here the account only selects which calendar is being asked about,
 * the verb is passed `--read-only` for the two queries, and a name the
 * archive does not hold is refused by msgvault rather than by a guess here.
 */
/**
 * THE CONFIGURED CALENDAR, so an agent does not have to know one.
 *
 * -- THE CONTRACT THAT KEPT FAILING ---------------------------------------
 * Calendar verbs require a SOURCE identifier
 * (`me@example.com/c_x@group.calendar.google.com`), and the only verb that
 * enumerates them is refused to a delegated agent by msgvault itself. So
 * every calendar call asked the agent for a string it was structurally
 * forbidden from discovering, and a wrong guess came back `403 calendar
 * operation denied: enabled calendar source is required`, which reads like a
 * permissions failure and is not one. The owner hit this trying to create an
 * event; the agent had passed a Gmail address, because a Gmail address is the
 * only identifier it had any way to know.
 *
 * That is the mistake Slack does NOT make. There the broker owns the identity
 * and the agent only names the intent -- it cannot pick who sends, so it
 * cannot pick wrong. Calendar had it inverted.
 *
 * So the binding lives HERE, beside the binary declaration the runner already
 * reads from the same file. An agent that names no account gets the
 * configured one; an agent that names one is still obeyed, because a person
 * with two calendars has to be able to say which.
 *
 * With nothing configured the refusal says what to DO about it rather than
 * repeating the demand that caused the problem: the agent cannot look this
 * up, so the only correct next move is to ask the owner.
 */
function configuredCalendar() {
  const v = integrations()?.defaultCalendar;
  return typeof v === 'string' && CAL_ACCOUNT.test(v) ? v : null;
}

/** `local@host`, optionally followed by `/<calendar-id>` -- no whitespace in
 *  either half, so it stays one argv word and cannot smuggle a flag. */
const CAL_ACCOUNT = /^[^\s@/]+@[^\s@/]+(\/[^\s]+)?$/;

/**
 * WHICH CALENDAR, given what the agent asked for and what is configured.
 *
 * Pure, exported and tested directly, because the fallback is the whole
 * point and it cannot be exercised through `calendarAccount` on a machine
 * with nothing configured -- removing the fallback there changed no test,
 * which is how an untested fallback stays untested.
 *
 * ABSENT IS NOT THE SAME AS INVALID. `str()` refuses a leading `-` (the argv
 * note above), so reading "str() said no" as "the agent gave nothing" would
 * hand `--from=2026-01-01` the CONFIGURED calendar instead of refusing it --
 * a flag smuggled into a value, silently accepted.
 */
export function resolveCalendarAccount(given, configured) {
  const present = given !== undefined && given !== null && given !== '';
  if (present) {
    const v = String(given);
    return CAL_ACCOUNT.test(v) && v.length <= 256 && !v.startsWith('-')
      ? { account: v }
      : { error: 'invalid' };
  }
  return configured ? { account: configured } : { error: 'unconfigured' };
}

function calendarAccount(p) {
  const r = resolveCalendarAccount(p.account, configuredCalendar());
  if (r.error === 'invalid')
    fail(
      'Give the calendar account - an email address, or the account/calendar-id that the accounts listing prints',
    );
  if (r.error === 'unconfigured')
    fail(
      'No calendar is configured for muxpad, and an agent cannot discover one: ' +
        'the accounts listing is refused to delegated callers. Ask the owner to set ' +
        'msgvault.defaultCalendar in /Library/muxpad/integrations.json to an ' +
        'account/calendar-id.',
    );
  return { account: r.account, calendar: str(p.calendar, 256) ? p.calendar : 'primary' };
}
/** …plus a time window, for the two reads. */
function calendarWindow(p) {
  const base = calendarAccount(p);
  if (!CAL_WHEN.test(String(p.start ?? ''))) fail('Give a start time (YYYY-MM-DDTHH:MM)');
  if (!CAL_WHEN.test(String(p.end ?? ''))) fail('Give an end time (YYYY-MM-DDTHH:MM)');
  if (!str(p.tz, 64)) fail('Give an IANA time zone, e.g. America/Los_Angeles');
  return { ...base, start: p.start, end: p.end, tz: p.tz };
}
function calendarRangeArgv(sub, p) {
  return [
    'calendar',
    sub,
    p.calendar,
    '--json',
    '--read-only',
    '--account',
    p.account,
    '--from',
    p.start,
    '--to',
    p.end,
    '--tz',
    p.tz,
  ];
}
/** Guests are the line between "your calendar changed" and "people were
 *  emailed". An agent never crosses it — refused, never dropped. */
function refuseGuests(p) {
  if (p.attendees !== undefined || p.addAttendee !== undefined)
    fail('Guests are not something an agent adds — invite people yourself');
  if (p.reminder !== undefined) fail('Reminders are not something an agent sets');
  if (p.sendUpdates !== undefined) fail('Guest notifications are not an agent’s to send');
}

/** The draft revision msgvault requires for an edit or delete — the one
 *  `draft-get` printed. A positive integer, as msgvault itself insists. */
function draftRevision(p) {
  const r =
    typeof p.revision === 'string' && /^\d{1,15}$/.test(p.revision)
      ? Number(p.revision)
      : p.revision;
  if (!Number.isSafeInteger(r) || r < 1)
    fail('Give the draft’s current revision (a positive integer — draft-get prints it)');
  return r;
}

const SPEC = {
  'msgvault.search': {
    validate: (p) => {
      if (!str(p.query, 512)) fail('Give a msgvault search query');
      const limit = p.limit === undefined ? 50 : p.limit;
      if (!Number.isInteger(limit) || limit < 1 || limit > 200) fail('limit must be 1..200');
      return { query: p.query, limit };
    },
    argv: (p) => ['search', '--limit', String(p.limit), '--json', '--', p.query],
    describe: (p) => `search the archive for ${JSON.stringify(p.query)}`,
  },
  'msgvault.show-message': {
    validate: (p) => (ID.test(String(p.id ?? '')) ? { id: p.id } : fail('Give a message id')),
    argv: (p) => ['show-message', '--json', '--', p.id],
    describe: (p) => `read message ${p.id}`,
  },
  'msgvault.show-thread': {
    validate: (p) => (ID.test(String(p.id ?? '')) ? { id: p.id } : fail('Give a message id')),
    argv: (p) => ['show-thread', '--json', '--', p.id],
    describe: (p) => `read the thread around message ${p.id}`,
  },
  /**
   * ── ATTACHMENTS, BY CONTENT HASH ──────────────────────────────────────
   *
   * `show-message` lists a message's attachments with a `content_hash`; this
   * fetches one. The hash is the only input, and it is checked as exactly 64
   * hex characters — it is learnable only from an approved read, like an id.
   *
   * `--json`, never `-o`. `-o` writes a file AS THE BROKER'S ACCOUNT, which
   * is a write primitive the agent would be choosing the path of; `--json`
   * puts `data_base64` on stdout and the CLI writes the file as the caller.
   * The sender-chosen filename never reaches a path on this side either.
   *
   * A READ, and in the read scope: it is the body of a message the owner
   * already lets an agent read, delivered as bytes instead of text.
   */
  'msgvault.export-attachment': {
    validate: (p) =>
      /^[a-f0-9]{64}$/.test(String(p.hash ?? ''))
        ? { hash: p.hash }
        : fail('Give an attachment content_hash (64 hex characters, from show-message)'),
    argv: (p) => ['export-attachment', '--json', '--', p.hash],
    describe: (p) => `download one attachment (${p.hash.slice(0, 12)}…)`,
  },
  /**
   * ── AND THE WHOLE MESSAGE'S WORTH, IN ONE DIALOG ──────────────────────
   *
   * Takes a MESSAGE id, not a hash: the broker does the `show-message`
   * itself and fetches every `content_hash` the archive lists. The hashes
   * therefore never pass through the agent, and the approval names the
   * message rather than a row of hex nobody can read.
   *
   * `argv` is kept for shape, and is unreachable: msgvault's CLI refuses
   * `export-attachments` in agent-delegated mode before it contacts the
   * daemon, so the runner intercepts this action and goes over HTTP. See the
   * long note in msgvault-runner.mjs.
   */
  'msgvault.export-attachments': {
    validate: (p) => (ID.test(String(p.id ?? '')) ? { id: p.id } : fail('Give a message id')),
    argv: (p) => ['export-attachments', '--json', '--', p.id],
    describe: (p) => `download every attachment on message ${p.id}`,
  },
  'msgvault.stats': {
    validate: () => ({}),
    argv: () => ['stats'],
    describe: () => 'count your mail, calendar and contacts (no message content)',
  },
  /**
   * ── THE ONE WRITE ─────────────────────────────────────────────────────
   *
   * A draft puts text an agent wrote into the owner's mailbox, under their
   * name, where it sits next to things they wrote themselves. That is worth
   * ── AND A DURATION DOES COVER THEM, WHICH THIS USED TO DENY ──────────
   *
   * It said: "a dialog of its own every time, and it gets one — `writeActions`
   * is not in `readScope`, and core.mjs offers a duration only for the read
   * scope." Read the code it names: `timedScope` returns `readScope` only when
   * `timedReadOnly` is set or the owner's `timedGrants` switch says `read`.
   * msgvault's capability has `timedReadOnly: false` and the installed config
   * sets no `timedGrants`, so a duration grants the FULL scope — the draft
   * verbs included.
   *
   * That is the behaviour the owner asked for: "CRUD for drafts should fall
   * under the blanket msgvault approval, these are just drafts they are not
   * sent automatically." The bug was two comments and an approval dialog
   * telling him the opposite, which is the worst place to be wrong.
   *
   * IT CANNOT SEND. muxpad asks for no send verb and the grant carries no
   * send permission — the agent-token permissions are search.read,
   * message.read, attachment.read, stats.read, draft.create/edit/delete and
   * the calendar set. "It can never send" is a property of the grant, not a
   * promise this file makes.
   *
   * THERE IS NO COMPOSE VERB, and that is msgvault's limit rather than a
   * choice made here: a Gmail source refuses `draft-compose` outright with
   * `draft_disabled`, while `draft-reply` creates a real Gmail draft in the
   * thread. Measured 2026-11-10 against msgvault 0.22.0, both run locally as
   * `_msgvault` so the agent layer was not in the way. A compose verb would
   * only ever raise a dialog for an action the archive then refuses, so there
   * is none. `[[imap.drafts]]` grants exist for IMAP sources; this archive has
   * no IMAP source, so nothing here depends on them.
   *
   * `--json`, so the result is a draft id the owner can open rather than
   * prose about having done it.
   *
   * ── WHICH MAILBOX: THE ONE THE MESSAGE CAME IN TO, AND NO FLAG SAYS SO ──
   *
   * The owner's rule: "replies - obviously go on the thread/account the
   * email we are replying to came in to." msgvault already does exactly that
   * and permits nothing else, so this passes no destination flag:
   *
   *   · with no `--account`/`--source-id`, the destination IS the parent
   *     message's own source (`resolveDraftTarget`: `source = parentSource`);
   *   · for a Gmail parent, any other destination is refused outright —
   *     "gmail draft replies must use the parent source" (that string is in
   *     the installed 0.22.0 binary).
   *
   * Restating it explicitly would need the parent's source from a read, and
   * there is none to read: `show-message --json` carries NO source or account
   * field (checked on a real message 2026-11-13 — its keys are attachments,
   * bcc, cc, conversation_id, from, has_attachments, id, labels,
   * rfc822_message_id, sent_at, size_estimate, snippet, source_conversation_id,
   * source_message_id, subject, to, web_url; `show-thread` and `search` rows
   * have none either), and `list-accounts` is refused to a delegated agent.
   * Guessing it from the To: header would be the guess this exists to remove.
   * So the dialog states the rule msgvault enforces, and the result's
   * `source_id` says where the draft actually landed.
   */
  // NO `--` BEFORE A DRAFT ID. msgvault's daemon parses draft verbs itself
  // and reads `--` as an unknown flag: every draft-reply/get/edit/delete
  // answered `invalid_args` (measured 2026-12-04 on v0.26). The id cannot
  // start with `-` (see ID), so there is nothing for `--` to protect.
  'msgvault.draft-reply': {
    validate: (p) => {
      if (!ID.test(String(p.id ?? '')))
        fail(
          'Give the message id to reply to - the `id` on a row that a search, show-thread or show-message returned',
        );
      if (!str(p.body, 20000)) fail('Give a body');
      // `--all` is reply-to-everyone. Opt IN, because the difference between
      // answering one person and answering a thread of nine is exactly the
      // kind of thing a person must approve knowingly — and the dialog says
      // which it is.
      return { id: p.id, body: p.body, all: p.all === true };
    },
    argv: (p) => ['draft-reply', '--json', '--body', p.body, ...(p.all ? ['--all'] : []), p.id],
    describe: (p) =>
      `draft a reply ${p.all ? 'to everyone on' : 'to the sender of'} message ${p.id}, in the mailbox message ${p.id} came in to`,
  },
  /**
   * ── AND THE REST OF THE DRAFT LIFECYCLE ───────────────────────────────
   *
   * Read, replace, delete — the three that make a draft something an agent
   * can work ON rather than only produce. Asked for directly: "CRUD for
   * drafts should fall under the blanket msgvault approval, these are just
   * drafts they are not sent automatically."
   *
   * `draft-compose` is still absent and still not an oversight: a Gmail
   * source answers it `draft_disabled` whoever asks, so offering it would
   * raise a dialog for something the archive then refuses. Create is
   * `draft-reply`; there is no other create.
   *
   * `--revision` IS REQUIRED, and forwarded. This said the opposite — that a
   * wrong guess would clobber the owner's own edit, so it was left out and
   * "the tool applies its own rule". Both halves were wrong: msgvault refuses
   * an edit or delete without it ("draft-edit requires --revision and
   * --body"), so the typed verbs never worked; and it is optimistic
   * concurrency, so a STALE revision is refused, never applied. Passing the
   * revision `draft-get` returned is what protects an edit made in between.
   */
  /**
   * ── A NEW EMAIL, AND WHY IT IS HERE AFTER ALL ─────────────────────────
   *
   * This verb was deliberately absent: measured 2026-11-10 against msgvault
   * 0.22, a Gmail source answered `draft-compose` with `draft_disabled`, and
   * a verb that raises a dialog and then fails is worse than no verb.
   *
   * The owner asked for it anyway, after a chat could not write to someone
   * there was no prior thread with — which is the case reply-only cannot
   * serve at all, and the one people actually hit. So it is offered, and the
   * refusal (if the source still refuses) is passed back verbatim rather
   * than dressed up: msgvault's `draft_disabled` is a better answer than
   * muxpad pretending the capability does not exist.
   *
   * STILL NO SEND. This creates a draft in the mailbox exactly like
   * `draft-reply`; nothing at this grant can put it on the wire.
   *
   * `--account` IS PASSED, BY THE BROKER: {@link ownerDraftAccount}, which
   * reads it from config rather than from this file — see that function for
   * why a constant here is what kept the installed broker thirteen days
   * stale. The
   * old note here said msgvault picks the source itself when it is not told;
   * it does not — a compose with no destination is refused, "--account or
   * --source-id is required". `--from` and `--source-id` stay unset, and none
   * of the three is ever taken from an agent: which identity a mail appears
   * to come from is the owner's choice.
   *
   * WHICH MAILBOX, EXACTLY: see {@link ownerDraftSourceId}. Preferring the
   * source ID over the address is not a style choice — the `[[gmail.drafts]]`
   * grant is keyed by that integer, and naming the mailbox any other way is
   * how this verb came to answer `draft_disabled` while `draft-reply`, which
   * names no destination at all, wrote real drafts into the same archive.
   *
   * ── AND IT STILL CANNOT WORK, ON THIS ARCHIVE, FOR A FLAT REASON ─────
   *
   * MEASURED 2026-12-03 against msgvault v0.23.0, run directly as the
   * service account with the agent layer out of the way:
   *
   *   [[gmail.drafts]] source_id=1 enabled=true
   *   source 1 = owner@example.com, type gmail, 326,067 messages
   *   draft-compose --source-id 1 …  →  Error: draft_disabled
   *
   * So the grant is present, enabled, and on the right source, and compose is
   * refused anyway. The binary's own strings say why: "draft-compose requires
   * an IMAP source", beside "gmail draft replies must use the parent source".
   * A Gmail source can write a draft only as a REPLY; a new message needs an
   * IMAP source, and this archive has none. `draft_disabled` is the API code
   * that refusal arrives as.
   *
   * This verb therefore raises a dialog and then fails, today. It stays
   * anyway, because the refusal is now msgvault's own words rather than an
   * argument error from three layers up, and because the capability appears
   * the moment the same mailbox is added over IMAP with an `[[imap.drafts]]`
   * grant — at which point {@link ownerDraftSourceId} is what tells the two
   * `owner@example.com` sources apart, since `--account` could not.
   */
  /**
   * ── A CALENDAR EVENT, AND THE ONE LINE THAT KEEPS IT A DRAFT-SHAPED ACT ─
   *
   * msgvault can write live Google Calendar events; muxpad never offered it,
   * so a chat asked to put a birthday party in the calendar could only hand
   * back an .ics file — and muxpad then refused to display that too.
   *
   * NO GUESTS AND NO REMINDERS FROM AN AGENT. `--attendees` is the flag that
   * turns this from "something appeared in your calendar" into "nine people
   * got an invitation from you", and that is a different act with a
   * different blast radius; `--reminder` likewise reaches your devices
   * later. Neither is accepted here, so an event created this way notifies
   * nobody — which is what lets it ride the same approval as a draft.
   * Inviting people stays a thing the owner does themselves.
   *
   * The ACCOUNT is required by msgvault and is not guessed: it is the source
   * that owns the calendar, and picking one for the owner is the same class
   * of decision as picking which identity a mail comes from.
   */
  'msgvault.calendar-create': {
    validate: (p) => {
      // THROUGH `calendarAccount`, NOT A SECOND COPY OF THE RULE. This verb
      // had its own inlined regex, so widening the account form fixed
      // freebusy, conflicts, update and delete and left CREATE refusing the
      // only string that can name a calendar source. One rule, one place.
      const base = calendarAccount(p);
      if (!str(p.summary, 500)) fail('Give the event a title');
      // RFC3339, or a local `YYYY-MM-DDTHH:MM` paired with a zone.
      const when = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2})?([.+-][\d:.]+|Z)?)?$/;
      if (!when.test(String(p.start ?? ''))) fail('Give a start time (YYYY-MM-DDTHH:MM)');
      if (!when.test(String(p.end ?? ''))) fail('Give an end time (YYYY-MM-DDTHH:MM)');
      if (!str(p.tz, 64)) fail('Give an IANA time zone, e.g. America/Los_Angeles');
      refuseGuests(p);
      return {
        ...base,
        summary: p.summary,
        start: p.start,
        end: p.end,
        tz: p.tz,
        ...(str(p.location, 500) ? { location: p.location } : {}),
        ...(str(p.description, 5000) ? { description: p.description } : {}),
      };
    },
    argv: (p) => [
      'calendar',
      'create',
      p.calendar,
      '--json',
      '--account',
      p.account,
      '--summary',
      p.summary,
      '--from',
      p.start,
      '--to',
      p.end,
      '--tz',
      p.tz,
      ...(p.location ? ['--location', p.location] : []),
      ...(p.description ? ['--description', p.description] : []),
    ],
    describe: (p) =>
      `put "${p.summary}" in the ${p.calendar} calendar of ${p.account}, ${p.start} to ${p.end} (${p.tz}) — no guests, no reminders`,
  },
  /**
   * ── THE READS THAT MAKE THE CALENDAR USABLE ───────────────────────────
   *
   * Creating an event without being able to ask "is that slot free" is half
   * a capability, and the half that comes back for another admin install.
   * Both are reads of the owner's own calendar; `--read-only` is passed so
   * the tool itself forbids a mutation even if something later changes.
   */
  /**
   * THE ARGV PATH. No flags of our own, no shape to keep in step with
   * msgvault's: what the agent sends is what runs, if the review lets it.
   */
  'msgvault.run': {
    validate: (p) => {
      const args = Array.isArray(p.args) ? p.args.map(String) : [];
      const verdict = reviewArgv(args, msgvaultHelp);
      if (!verdict.ok) fail(verdict.why);
      return { args };
    },
    argv: (p) => p.args,
    describe: (p) => `run msgvault ${p.args.join(' ')}`,
  },
  'msgvault.calendar-freebusy': {
    validate: (p) => calendarWindow(p),
    argv: (p) => calendarRangeArgv('freebusy', p),
    describe: (p) => `check busy times in ${p.calendar} for ${p.account}, ${p.start} to ${p.end}`,
  },
  'msgvault.calendar-conflicts': {
    validate: (p) => calendarWindow(p),
    argv: (p) => calendarRangeArgv('conflicts', p),
    describe: (p) =>
      `find overlapping events in ${p.calendar} for ${p.account}, ${p.start} to ${p.end}`,
  },
  /**
   * ── AND FIXING ONE AFTER THE FACT ─────────────────────────────────────
   *
   * Same guest rule as create, and for the same reason: `--attendees` and
   * `--add-attendee` turn a calendar edit into mail somebody else receives.
   * `--send-updates` defaults to none and is never raised from here.
   */
  'msgvault.calendar-update': {
    validate: (p) => {
      const base = calendarAccount(p);
      if (!str(p.event, 256))
        fail('Give the event id to update - the id a calendar read returns for that event');
      refuseGuests(p);
      const when = CAL_WHEN;
      if (p.start !== undefined && !when.test(String(p.start))) fail('Bad start time');
      if (p.end !== undefined && !when.test(String(p.end))) fail('Bad end time');
      if (p.start !== undefined && !str(p.tz, 64)) fail('A new time needs its IANA zone');
      return {
        ...base,
        event: p.event,
        ...(p.summary !== undefined ? { summary: p.summary } : {}),
        ...(p.start !== undefined ? { start: p.start } : {}),
        ...(p.end !== undefined ? { end: p.end } : {}),
        ...(p.tz !== undefined ? { tz: p.tz } : {}),
        ...(p.location !== undefined ? { location: p.location } : {}),
      };
    },
    argv: (p) => [
      'calendar',
      'update',
      p.calendar,
      p.event,
      '--json',
      '--account',
      p.account,
      ...(p.summary ? ['--summary', p.summary] : []),
      ...(p.start ? ['--from', p.start] : []),
      ...(p.end ? ['--to', p.end] : []),
      ...(p.tz ? ['--tz', p.tz] : []),
      ...(p.location ? ['--location', p.location] : []),
    ],
    describe: (p) => `change event ${p.event} in ${p.calendar} (${p.account}) — no guest changes`,
  },
  'msgvault.calendar-delete': {
    validate: (p) => {
      const base = calendarAccount(p);
      if (!str(p.event, 256))
        fail('Give the event id to delete - the id a calendar read returns for that event');
      return { ...base, event: p.event };
    },
    argv: (p) => [
      'calendar',
      'delete',
      p.calendar,
      p.event,
      '--json',
      '--account',
      p.account,
      // A recurring series is never removed wholesale by an agent: one
      // occurrence is recoverable by hand, a year of them is not.
      '--scope',
      'single',
    ],
    describe: (p) =>
      `delete event ${p.event} from ${p.calendar} (${p.account}) — this occurrence only`,
  },
  'msgvault.draft-compose': {
    validate: (p, cfg) => {
      const to = Array.isArray(p.to) ? p.to : p.to ? [p.to] : [];
      if (!to.length) fail('Give at least one recipient');
      if (to.length > 20) fail('Too many recipients for one draft');
      for (const a of to)
        if (!/^[^\s@]{1,128}@[^\s@]{1,128}$/.test(String(a))) fail(`Not an address: ${a}`);
      if (!str(p.subject, 500)) fail('Give a subject');
      if (!str(p.body, 20000)) fail('Give a body');
      // The mailbox is the BROKER's, never the payload's: an `account` an
      // agent sent is not read. It rides in the payload only so the dialog
      // shows it and the fingerprint binds it.
      // THE CONFIG IS AN ARGUMENT, not a file read from in here. Both forms
      // of the destination are legitimate — `--source-id` when the owner's
      // `[[gmail.drafts]]` grant is keyed by one, `--account` otherwise — and
      // which one this machine uses decided whether three tests passed. They
      // asserted the `--account` form, so they were green on a machine
      // configured by address and red on the machine that needs a source id,
      // which is a suite reporting on the host rather than on the code. The
      // same file already learned this once, for `--source-id` two tests
      // below; this is the rest of that lesson.
      const sourceId = pickDraftSourceId(cfg);
      return {
        to: to.map(String),
        subject: p.subject,
        body: p.body,
        sourceId,
        account: sourceId ? null : pickDraftAccount(cfg),
      };
    },
    argv: (p) => [
      'draft-compose',
      '--json',
      ...(p.sourceId ? ['--source-id', String(p.sourceId)] : ['--account', p.account]),
      '--subject',
      p.subject,
      '--body',
      p.body,
      ...p.to.flatMap((a) => ['--to', a]),
    ],
    describe: (p) =>
      `draft a NEW email to ${p.to.join(', ')} — "${p.subject}" — in ${
        p.sourceId ? `mail source ${p.sourceId}` : `the ${p.account} mailbox`
      }`,
  },
  'msgvault.draft-get': {
    validate: (p) =>
      ID.test(String(p.id ?? ''))
        ? { id: p.id }
        : fail('Give the draft id to read - draft-reply returns it when it creates one'),
    argv: (p) => ['draft-get', '--json', p.id],
    describe: (p) => `read draft ${p.id}`,
  },
  'msgvault.draft-edit': {
    validate: (p) => {
      if (!ID.test(String(p.id ?? '')))
        fail('Give the draft id to edit - draft-reply returns it when it creates one');
      if (!str(p.body, 20000)) fail('Give a body');
      return { id: p.id, body: p.body, revision: draftRevision(p) };
    },
    argv: (p) => ['draft-edit', '--json', '--revision', String(p.revision), '--body', p.body, p.id],
    describe: (p) => `replace the body of draft ${p.id} (revision ${p.revision})`,
  },
  'msgvault.draft-delete': {
    validate: (p) => {
      if (!ID.test(String(p.id ?? '')))
        fail('Give the draft id to delete - draft-reply returns it when it creates one');
      return { id: p.id, revision: draftRevision(p) };
    },
    argv: (p) => ['draft-delete', '--json', '--revision', String(p.revision), p.id],
    describe: (p) => `delete draft ${p.id} (revision ${p.revision})`,
  },
};

/**
 * ── THE ARGV PATH ────────────────────────────────────────────────────────
 *
 * One action instead of a verb per capability: the agent sends the arguments
 * it wants msgvault to run, and {@link reviewArgv} decides whether they may.
 * See msgvault-argv.mjs for the three gates and why only one of them is
 * written by hand.
 *
 * The help text comes from the binary named in the same declaration the
 * runner validates, and is cached per command: a review that shelled out on
 * every keystroke would be a new cost on a path whose whole point is to be
 * cheap to extend.
 */
const helpCache = new Map();
function declaredBinary() {
  const v = integrations()?.binary;
  return typeof v === 'string' ? v : null;
}
export function msgvaultHelp(command) {
  if (helpCache.has(command)) return helpCache.get(command);
  const binary = declaredBinary();
  let help = null;
  if (binary) {
    try {
      help = execFileSync(binary, [...command.split(' '), '--help'], {
        encoding: 'utf8',
        timeout: 15_000,
        stdio: 'pipe',
        env: {},
      });
    } catch (e) {
      // A command that does not exist exits non-zero with its usage on
      // stderr; that output is still the answer to "what flags has it".
      const out = String(e.stdout || e.stderr || '');
      help = /unknown command|unknown shorthand/i.test(out) ? null : out || null;
    }
  }
  helpCache.set(command, help);
  return help;
}

export function validateMsgvault(action, raw, cfg = integrations()) {
  const spec = SPEC[action];
  if (!spec) fail('Unsupported action');
  return spec.validate(raw && typeof raw === 'object' ? raw : {}, cfg);
}

export function describeMsgvault(action, payload) {
  const spec = SPEC[action];
  return spec ? spec.describe(payload) : action;
}

/**
 * The full command line, including the three flags that say who is asking.
 *
 * `--agent-allow-insecure` is honest only because `agentUrl` is pinned to
 * loopback by the declaration's own parser: the transport never leaves this
 * machine. The grant is passed as a PATH — the broker hands msgvault the file
 * and does not read it, so there is no step at which it could be logged.
 */
export function msgvaultArgv(action, payload, install) {
  const spec = SPEC[action];
  if (!spec) fail('Unsupported action');
  if (!install || !install.binary || !install.agentUrl || !install.tokenFile)
    fail('msgvault is not declared on this machine');
  return {
    binary: install.binary,
    args: [
      '--agent-url',
      install.agentUrl,
      '--agent-token-file',
      install.tokenFile,
      '--agent-allow-insecure',
      '--no-log-file',
      ...spec.argv(payload),
    ],
  };
}

/**
 * WHAT MSGVAULT'S ONE-WORD REFUSALS MEAN, FOR THE PERSON WHO HAS TO ACT.
 *
 * The daemon answers an agent with a code and nothing else, and the broker
 * used to pass it through verbatim:
 *
 *   muxpad: msgvault: your mail request failed: Error: draft_disabled
 *
 * Which sent the owner looking in the wrong place twice, and sent me looking
 * in the wrong place twice — the second time while he was telling me, correctly,
 * that drafting works for HIM. It does: `draft-reply` creates a real Gmail
 * draft on the thread. `draft-compose` is a different verb against a different
 * capability, and no amount of permission fixes it, because the source itself
 * cannot do it.
 *
 * Measured through the live grant on 2026-12-04 against this archive (14
 * sources): `draft-compose --account <gmail address>` answers `draft_disabled`,
 * and with no account named at all it answers `invalid_args`. msgvault's own
 * help says which is which — `draft-reply` is "an IMAP or Gmail reply draft",
 * `draft-compose` is "an email, native Beeper, or local chat draft" — i.e.
 * composing a NEW email needs an IMAP source with an `[[imap.drafts]]` grant,
 * and a Gmail source only ever replies.
 *
 * So the code is kept (it is the archive's own word, and searchable) and a
 * sentence is added that says what it is about and what would change it. A
 * refusal nobody can act on gets escalated to the owner as a bug; a refusal
 * that explains itself gets fixed or accepted in one step.
 */
export function explainMsgvaultError(action, message) {
  const text = String(message ?? '');
  const bare = text.replace(/^Error:\s*/, '').trim();
  if (action === 'msgvault.draft-compose') {
    if (bare === 'draft_disabled')
      return `${bare} — that mailbox is a GMAIL source, and a Gmail source can only draft REPLIES (draft-reply, which works). Composing a NEW email needs an IMAP source with an [[imap.drafts]] grant; this archive has none, so no permission change will make this verb work.`;
    if (bare === 'invalid_args')
      return `${bare} — no destination mailbox was resolved. draft-compose must name a source, and ${OWNER_DRAFT_ACCOUNT} did not match one in this archive.`;
  }
  if (bare.endsWith('is not available in agent-delegated mode'))
    return `${bare} — this verb exists but msgvault refuses it for an agent grant whatever it is allowed; it has to be run by the owner.`;
  return text;
}
