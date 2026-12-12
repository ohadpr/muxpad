/**
 * A QUESTION CARD LEAVES THE SCREEN WHEN THE SERVER SAYS IT IS SETTLED — NOT
 * WHEN IT IS CLICKED.
 *
 * The first version removed a card the moment you pressed Dismiss. Against a
 * runner on an older build — one that does not know the `dismiss` frame, and
 * there is one in every pane until it is respawned — that hid the card while
 * the worker stayed blocked on it: a silently stuck worker, the exact failure
 * the routing exists to remove, created by the fix for it.
 *
 * So a click only marks the card SENDING (controls disabled, the button says
 * so) and the card goes on `question-done` / `worker-question-done`, which the
 * server only broadcasts once the runner has really resolved the call. If no
 * confirmation comes, the card stays — un-dismissed, which is TRUE — and after
 * {@link SENDING_TIMEOUT_MS} its controls come back with a note saying the
 * agent did not confirm, so the user can answer instead. Recoverable, and
 * never hidden.
 */

export const SENDING_TIMEOUT_MS = 10_000;

export type SendKind = 'answer' | 'dismiss';

export interface Sending {
  kind: SendKind;
  at: number;
}

/** Key of one card: the asking pane (a sub-chat's) or `self`, plus its qid. */
export const cardKey = (qid: string, pane?: string): string => `${pane ?? 'self'}:${qid}`;

export type SendingState = {
  /** Cards awaiting the server's confirmation. */
  sending: Record<string, Sending>;
  /** Cards whose last send went unconfirmed — the note shown on them. */
  unconfirmed: Record<string, SendKind>;
};

export const emptySending = (): SendingState => ({ sending: {}, unconfirmed: {} });

export function markSending(
  s: SendingState,
  key: string,
  kind: SendKind,
  now: number,
): SendingState {
  const { [key]: _gone, ...unconfirmed } = s.unconfirmed;
  return { sending: { ...s.sending, [key]: { kind, at: now } }, unconfirmed };
}

/** The server confirmed (the card is gone): forget everything about it. */
export function settled(s: SendingState, key: string): SendingState {
  if (!(key in s.sending) && !(key in s.unconfirmed)) return s;
  const { [key]: _a, ...sending } = s.sending;
  const { [key]: _b, ...unconfirmed } = s.unconfirmed;
  return { sending, unconfirmed };
}

/** Give back the controls of any send that went unconfirmed for too long. */
export function expire(s: SendingState, now: number): SendingState {
  let changed = false;
  const sending: Record<string, Sending> = {};
  const unconfirmed = { ...s.unconfirmed };
  for (const [key, v] of Object.entries(s.sending)) {
    if (now - v.at >= SENDING_TIMEOUT_MS) {
      unconfirmed[key] = v.kind;
      changed = true;
    } else sending[key] = v;
  }
  return changed ? { sending, unconfirmed } : s;
}

/** Keep only cards still listed in a fresh `session` snapshot, preserving
 *  in-flight sending locks and unconfirmed warnings on cards still open. */
export function pruneSending(s: SendingState, activeKeys: ReadonlySet<string>): SendingState {
  let changed = false;
  const sending: Record<string, Sending> = {};
  for (const [k, v] of Object.entries(s.sending)) {
    if (activeKeys.has(k)) sending[k] = v;
    else changed = true;
  }
  const unconfirmed: Record<string, SendKind> = {};
  for (const [k, v] of Object.entries(s.unconfirmed)) {
    if (activeKeys.has(k)) unconfirmed[k] = v;
    else changed = true;
  }
  return changed ? { sending, unconfirmed } : s;
}

/** What the card shows when its send went unconfirmed. */
export function unconfirmedNote(kind: SendKind): string {
  return kind === 'dismiss'
    ? 'The agent didn’t confirm the dismissal — it may be on an older build and still waiting. Answer it instead.'
    : 'The agent didn’t confirm your answer — it may still be waiting. Try again.';
}
