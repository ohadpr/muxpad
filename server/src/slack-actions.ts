import type { ChatActionState } from '@muxpad/shared';
import type Database from 'better-sqlite3';
import { ChatActionStore } from './store/ChatActionStore.js';

/**
 * SLACK, AS A CHAT ACTION — the first producer of the generic card.
 *
 * Everything Slack-shaped lives here and nothing Slack-shaped lives in the
 * store, the route or the card: this file turns a broker action into the five
 * fields every outbound act has (see shared/src/chat-actions.ts), and the next
 * integration writes one of these rather than touching any of them.
 *
 * ── WHY IT IS BEST-EFFORT ────────────────────────────────────────────────
 * A card is a record of a send, not a precondition for one. If writing it
 * fails — a locked database, a table an older build has not migrated yet —
 * the message must still go. So every function here swallows its own errors:
 * the alternative is a Slack integration that breaks when a cosmetic table
 * does.
 */

/** The verbs worth a card, and what each one's line says. */
const TITLES: Record<string, (p: Payload) => string> = {
  // A DM IS NOT A CHANNEL, and `slack post @someone` is TWO broker calls:
  // `slack.dm` opens the conversation, `slack.post` sends into it. That
  // produced two cards for one act — "Sent a DM to Slack" followed by
  // "Posted to a channel (D0AFB3DGGF5)" — the second naming the DM by an
  // opaque id and calling it a channel. Reported as "why do we have two
  // cards in the chat for this".
  //
  // So the POST says what actually happened, reading the ref: Slack's `D`
  // prefix is a direct message, `C`/`G` are channels.
  'slack.post': (p) => (isDM(p) ? 'Sent a DM' : `Posted to ${channel(p)}`),
  'slack.edit': (p) => `Edited a message in ${channel(p)}`,
  'slack.upload': (p) => `Uploaded a file to ${channel(p)}`,
  'slack.react': (p) => `Reacted in ${channel(p)}`,
  // NO `slack.dm` ENTRY, deliberately: opening a DM conversation delivers
  // nothing and is always followed by the `slack.post` that does. A card is
  // "a record of a send", and this is an address lookup wearing a write's
  // permissions. `recordSlackAction` skips any action with no title here.
  'slack.unpost': (p) => `Deleted a message in ${channel(p)}`,
  // ── SAY WHAT IT IS, NOT WHAT WE CALL IT ───────────────────────────────
  //
  // These read "Searched the archive", "Read archived message 150889", "Read
  // archive totals". `archive` is muxpad's own word for the component — it is
  // what the store is called in this codebase — and it tells a reader nothing
  // about what was touched. Asked directly: "what does the word archive mean
  // here? we need something more fitting."
  //
  // What was touched is MAIL. The vault holds other sources too, which is
  // exactly why `stats` names all three rather than claiming to have read
  // messages: it counts, across everything.
  //
  // Each still says WHAT WAS READ — a card that says "search" is a card that
  // tells you nothing about what left the machine.
  'msgvault.search': (p) => `Searched your mail for ${JSON.stringify(p.query ?? '')}`,
  'msgvault.show-message': (p) => `Read one email (${String(p.id ?? '')})`,
  'msgvault.show-thread': (p) => `Read an email thread (${String(p.id ?? '')})`,
  // NO HASH IN THE HEADLINE. It read `Downloaded an email attachment
  // (3f9c1d7e5b20)` — twelve characters of hex that identify the file to
  // nobody, in the one line of the card a person actually reads. The hash is
  // in the folded body, where a handle belongs.
  'msgvault.export-attachment': () => 'Downloaded an email attachment',
  'msgvault.export-attachments': (p) =>
    `Downloaded every attachment on message ${String(p.id ?? '')}`,
  'msgvault.stats': () => 'Counted your mail, calendar and contacts',
  // The WRITE says what it is about: a card reading "drafted a reply" is a
  // card you would have to open your mailbox to understand.
  'msgvault.draft-reply': (p) => `Drafted a reply to message ${String(p.id ?? '')}`,
  'msgvault.draft-compose': (p) =>
    `Drafted a new email to ${(Array.isArray(p.to) ? p.to : [p.to]).map(String).join(', ')} — ${JSON.stringify(String(p.subject ?? ''))}`,
  'msgvault.run': (p) =>
    `Ran msgvault ${(Array.isArray(p.args) ? p.args : []).map(String).join(' ')}`,
  'msgvault.calendar-freebusy': (p) =>
    `Checked the calendar for free time (${String(p.start ?? '')})`,
  'msgvault.calendar-conflicts': (p) => `Looked for calendar conflicts (${String(p.start ?? '')})`,
  'msgvault.calendar-update': (p) => `Changed calendar event ${String(p.event ?? '')}`,
  'msgvault.calendar-delete': (p) => `Deleted calendar event ${String(p.event ?? '')}`,
  'msgvault.calendar-create': (p) =>
    `Added ${JSON.stringify(String(p.summary ?? ''))} to the calendar (${String(p.start ?? '')})`,
  'msgvault.draft-get': (p) => `Read draft ${String(p.id ?? '')}`,
  'msgvault.draft-edit': (p) => `Rewrote draft ${String(p.id ?? '')}`,
  'msgvault.draft-delete': (p) => `Deleted draft ${String(p.id ?? '')}`,
};

interface Payload {
  ref?: unknown;
  channel?: unknown;
  text?: unknown;
  emoji?: unknown;
  filename?: unknown;
  /** slack.users: the username that was looked up, on a refused card. */
  name?: unknown;
  /** msgvault reads: the message id, or the query that was run. */
  id?: unknown;
  query?: unknown;
  /** msgvault attachment: the content hash that was fetched. */
  hash?: unknown;
  /** msgvault compose: who a NEW email was drafted to, and its subject. */
  to?: unknown;
  subject?: unknown;
  /** msgvault calendar: the event's title and when it starts. */
  summary?: unknown;
  start?: unknown;
  /** msgvault calendar: which event an update or delete acts on. */
  event?: unknown;
  /** msgvault run: the argv the agent asked for, reviewed by the broker. */
  args?: unknown;
}

/**
 * A channel as a person says it.
 *
 * The broker takes a `ref` that may be a channel name, a channel id or a user
 * — `#general`, `C01234`, `@ohad`. A raw id is unreadable in a card, so an id
 * is named as a channel and anything else is shown as given; this is a LABEL,
 * and resolving ids would mean a Slack call per card.
 */
/** Slack ids are prefixed: `D` a direct message, `C`/`G` a channel. */
function isDM(p: Payload): boolean {
  const raw = typeof p.ref === 'string' ? p.ref : typeof p.channel === 'string' ? p.channel : '';
  return /^D[A-Z0-9]{6,}$/.test(raw) || raw.startsWith('@');
}

function channel(p: Payload): string {
  const raw = typeof p.ref === 'string' ? p.ref : typeof p.channel === 'string' ? p.channel : '';
  if (!raw) return 'Slack';
  if (/^D[A-Z0-9]{6,}$/.test(raw)) return 'a DM';
  if (/^[CG][A-Z0-9]{6,}$/.test(raw)) return `a channel (${raw})`;
  return raw.startsWith('#') || raw.startsWith('@') ? raw : `#${raw}`;
}

/** What a broker result's `state` means for a card. Unknown → still open:
 *  asserting an outcome muxpad has not been told is the one wrong answer. */
export function stateFromBroker(state: unknown): ChatActionState {
  switch (String(state)) {
    case 'complete':
      return 'sent';
    case 'rejected':
      return 'declined';
    case 'failed':
    case 'expired':
      return 'failed';
    default:
      // pending / verifying / executing — all of them "not finished".
      return 'pending';
  }
}

/**
 * A FAILURE A PERSON CAN READ, out of one a machine wrote.
 *
 * What the card showed, wrapped across four lines and cut mid-token:
 *
 *   your mail request failed: msgvault refused the attachment —
 *   /api/v1/attachments/3f9c1d7e5b204a86c1f0e9d83b7a4652c08f1e94d7b25a63f8c09
 *   5634b469cd/content → 401 {"error":"unauthorized","message":"Invalid or
 *   missing API key"}; /a
 *
 * Three quarters of that is a url nobody reads, a 64-character hash already
 * in the body, and a JSON envelope around the only six words that matter —
 * and the part that got truncated was the second route's result, i.e. the
 * half that would have told you whether it was systematic.
 *
 * So: drop the wrapper muxpad added, drop the paths, lift the status and the
 * provider's own `message` out of the JSON, and end on a word boundary.
 * Nothing is invented — every piece of the output was in the input — and an
 * error that matches none of these shapes is passed through trimmed rather
 * than mangled into a guess.
 */
export function readable(raw: string): string {
  // muxpad's own framing, which the card's title already says.
  const t = raw
    .trim()
    .replace(/^[a-z ]*request failed:\s*/i, '')
    .replace(/^Error:\s*/i, '');
  const message = /"message"\s*:\s*"([^"]+)"/.exec(t)?.[1]?.trim();
  // ── WITHOUT A PROVIDER MESSAGE, SAY WHAT IT SAID ──────────────────────
  //
  // This used to strip urls and paths from EVERY error and hunt for a status
  // anywhere in the text. Both were wrong when the machine-looking part was
  // the actual reason:
  //
  //   "could not reach the archive at /usr/local/var/msgvault"
  //        → "could not reach the archive at"      (the reason deleted)
  //   "fetching https://api.example/v404/thing failed"
  //        → "fetching"                            (and 404 read as a status)
  //
  // So the rewrite only happens when there IS something better to put in its
  // place. Otherwise the error is returned as the system wrote it.
  if (!message) return cut(t);
  const head = t.slice(0, t.indexOf('{'));
  // The prose ENDS at the first machine token — a path, a url, or the arrow
  // muxpad joins an attempt to its result with. Deleting those in place left
  // their punctuation stranded ("refused the attachment —  → 401 — …"); what
  // is wanted is the sentence before them.
  const machine = head.search(/[/\u2192]|https?:/);
  const prose = (machine > 0 ? head.slice(0, machine) : head)
    .replace(/[\u2014\u2192>;:,\s-]+$/, '')
    .trim();
  // The LAST status before the JSON, not the first anywhere: a url can carry
  // digits that look like one (`/v404/`), and the status that matters is the
  // one next to the body it belongs to.
  const statuses = [...head.matchAll(/\b([45]\d{2})\b/g)].map((m) => m[1]);
  const status = statuses.at(-1);
  // Never twice: a message already naming "(403)" does not need "— 403".
  const outcome = [status && !prose.includes(status) ? status : '', message]
    .filter(Boolean)
    .join(' ');
  // THE TOOL'S NAME IS NOT THE THING — this file's own lesson, applied to the
  // one string that still leaked the component's internal name.
  return cut(
    [prose, outcome]
      .filter(Boolean)
      .join(' — ')
      .replace(/^msgvault\b/, 'The mail archive') || t,
  );
}

/** End on a word, never mid-token — the cut is what made `; /a` of a url. */
function cut(t: string, max = 160): string {
  if (t.length <= max) return t;
  // `max` is the WHOLE string, ellipsis included. It used to slice to `max`
  // and then append, returning 161 characters from a function whose contract
  // was "no longer than max".
  const head = t.slice(0, max - 1);
  const space = head.lastIndexOf(' ');
  return `${(space > max * 0.6 ? head.slice(0, space) : head).trimEnd()}…`;
}

/**
 * The line under the title, for a state that needs explaining.
 *
 * The fallback used to say "Slack refused it" whatever had been asked, so a
 * mail draft that failed without an error string told you Slack had refused
 * it. This file stopped being Slack-only when the archive arrived; the card
 * is a permanent record, and a record that names the wrong system is worse
 * than one that names none.
 */
function detailFor(
  state: ChatActionState,
  result: Record<string, unknown>,
  action?: string,
): string | null {
  if (state === 'declined') return 'You declined it';
  if (state === 'sent') {
    // ── THE ONE THING THE CARD DID NOT SAY ────────────────────────────────
    //
    // A `grantWarning` means the act went through but the DURATION you chose
    // did not take, so the next request asks again. Nothing wrote it here, so
    // the approval UI kept a dismissible banner above the composer alive for
    // this single case — reported as "too many boxes talking about approvals,
    // no need for the thing above the composer".
    //
    // It belongs on the card with every other outcome. Appended rather than
    // replacing `savedIn`: where a draft landed is still the more useful half
    // when both are known.
    const where = savedIn(result);
    const warn = typeof result.grantWarning === 'string' && result.grantWarning.trim();
    if (!warn) return where;
    const note = 'the duration you chose did not take, so this will ask again';
    return where ? `${where} — ${note}` : `Done, but ${note}`;
  }
  if (state === 'failed') {
    const why = typeof result.error === 'string' ? readable(result.error) : null;
    if (why) return why;
    if (String(result.state) === 'expired') return 'The request expired';
    return refusedBy(action ?? (typeof result.action === 'string' ? result.action : undefined));
  }
  return null;
}

/**
 * WHERE A DRAFT ACTUALLY WENT, once it exists.
 *
 * The approval could only state the rule — naming the address before the act
 * would let any agent ask which account holds any message. After approval the
 * broker reads the draft back and reports the identity it was saved under
 * (`mailbox`), so the card says in one glance what an evening was once spent
 * finding out by hand. Absent, it says nothing rather than guessing.
 */
function savedIn(result: Record<string, unknown>): string | null {
  const outer = result.result as Record<string, unknown> | undefined;
  const receipt = outer?.result as Record<string, unknown> | undefined;
  const mailbox = receipt?.mailbox as { from?: unknown; source_id?: unknown } | undefined;
  if (typeof mailbox?.from !== 'string' || !mailbox.from) return null;
  const source = Number.isSafeInteger(mailbox.source_id)
    ? ` (archive source ${mailbox.source_id})`
    : '';
  return `Saved in ${mailbox.from}${source}`;
}

/** Who refused, named only when the action says so. */
function refusedBy(action: string | undefined): string {
  const connector = String(action ?? '').split('.')[0];
  if (connector === 'slack') return 'Slack refused it';
  if (connector === 'msgvault') return 'The mail archive refused it';
  return 'It was refused';
}

/**
 * Record one Slack act as a card in the chat that made it.
 *
 * Silent when the verb is not one we draw (a read is not an act) or when the
 * broker gave back no request id — without one the act cannot be resolved
 * later, and a card stuck on "waiting" forever is worse than no card.
 */
/**
 * A SEND MUXPAD ITSELF REFUSED — recorded as a declined card, like one the
 * human declined.
 *
 * The broker never saw it, so there is no request id to key on and
 * {@link recordSlackAction} would drop it. But a refusal is exactly the thing
 * you want a record of: "I asked and nothing happened" is the state this whole
 * mechanism exists to make visible, and an agent's own account of being
 * refused is not a record. `declined` rather than `failed` for the usual
 * reason — a rule said no, nothing broke.
 */
/**
 * What a REFUSAL of an untitled verb says.
 *
 * A read is not an act and gets no card, but a read muxpad REFUSED is exactly
 * the thing worth a record — so {@link recordSlackRefusal} draws one for every
 * verb, titled or not. Its fallback was the action id, which put rows reading
 * literally `slack.thread` and `slack.channels` in the log: a machine
 * identifier in the one line a person reads. `slack.dm` joined them the moment
 * it stopped being an act of its own.
 *
 * So the refused verbs say what was asked for, in prose. The last-resort case
 * is for a verb this build has never heard of — an older client against a
 * newer broker — and names the system at least.
 */
const REFUSED: Record<string, (p: Payload) => string> = {
  'slack.read': (p) => `Tried to read ${channel(p)}`,
  'slack.thread': (p) => `Tried to read a thread in ${channel(p)}`,
  'slack.search': (p) => `Tried to search Slack for ${JSON.stringify(p.query ?? '')}`,
  'slack.channels': () => 'Tried to list the Slack channels',
  'slack.users': (p) => `Tried to look up ${p.name ? `@${String(p.name)}` : 'a Slack user'}`,
  'slack.dm': () => 'Tried to open a DM',
};

/** The title a refusal card carries: its own, the act's, or the system's. */
function refusedTitle(action: string, p: Payload): string {
  const own = REFUSED[action];
  if (own) return own(p);
  const act = TITLES[action];
  if (act) return act(p);
  // `slack.x` → "A Slack action muxpad does not know (x)". Never the bare id.
  const [system, verb] = [
    action.slice(0, action.indexOf('.')),
    action.slice(action.indexOf('.') + 1),
  ];
  return system ? `An unknown ${system} action (${verb})` : action;
}

export function recordSlackRefusal(
  db: Database.Database,
  input: { action: string; payload: unknown; pane: string; why: string },
): void {
  try {
    new ChatActionStore(db).record({
      pane_id: input.pane,
      kind: input.action,
      title: refusedTitle(input.action, (input.payload ?? {}) as Payload),
      state: 'declined',
      body: bodyOf(input.action, (input.payload ?? {}) as Payload),
      detail: input.why,
      ref: null,
    });
  } catch {
    /* a card is a record of a refusal, never a precondition for one */
  }
}

export function recordSlackAction(
  db: Database.Database,
  input: { action: string; payload: unknown; pane: string; result: Record<string, unknown> },
): void {
  try {
    const title = TITLES[input.action];
    if (!title) return;
    const ref = typeof input.result.id === 'string' ? input.result.id : null;
    if (!ref) return;
    const p = (input.payload ?? {}) as Payload;
    const state = stateFromBroker(input.result.state);
    new ChatActionStore(db).record({
      pane_id: input.pane,
      kind: input.action,
      title: title(p),
      state,
      body: bodyOf(input.action, p),
      detail: detailFor(state, input.result, input.action),
      url: typeof input.result.permalink === 'string' ? input.result.permalink : null,
      ref,
    });
  } catch {
    /* a card is a record of a send, never a precondition for one */
  }
}

/** What was actually sent, for the card's folded body. */
function bodyOf(action: string, p: Payload): string | null {
  if (action === 'slack.react') return typeof p.emoji === 'string' ? `:${p.emoji}:` : null;
  if (action === 'slack.upload') return typeof p.filename === 'string' ? p.filename : null;
  // The one handle an attachment card has. Out of the title (see above) and
  // into the fold, so a failed download can still be retried by hand.
  if (action === 'msgvault.export-attachment')
    return typeof p.hash === 'string' ? `content_hash ${p.hash}` : null;
  return typeof p.text === 'string' ? p.text : null;
}

/**
 * Teach a card how its act ended, from any broker status.
 *
 * Called on every result muxpad sees — the action's own reply, the approvals
 * poll, a passkey ceremony — so a card resolves whichever path reported first
 * and `resolveByRef` makes a second report a no-op.
 */
export function resolveSlackAction(db: Database.Database, result: Record<string, unknown>): void {
  try {
    const ref = typeof result.id === 'string' ? result.id : null;
    if (!ref) return;
    const state = stateFromBroker(result.state);
    // Nothing to say yet. Writing `pending` over `pending` would churn the
    // row (and its event) on every poll of every outstanding approval.
    if (state === 'pending') return;
    new ChatActionStore(db).resolveByRef(ref, {
      state,
      url: typeof result.permalink === 'string' ? result.permalink : null,
      detail: detailFor(state, result),
    });
  } catch {
    /* see recordSlackAction */
  }
}
