import { useEffect, useId, useRef, useState } from 'react';
import { describeRequest, marksFor } from '../lib/approval-request';
import { passkeyAPI, passkeyCeremony } from '../lib/slack-passkey';
import { SlackLogo } from './SlackLogo';
import { SourceMarks } from './SourceMarks';
import './SlackPasskeyApproval.css';
type RequestView = {
  id: string;
  fingerprint: string;
  action: string;
  teamID: string;
  payload: Record<string, unknown>;
  expires: number;
  state: string;
  /** What a timed approval of THIS request would cover. The broker computes
   *  it per capability; sending a hardcoded one approved the wrong thing. */
  timedScope?: string;
  timedAllowed?: boolean;
  /** Which machine the asking side SAYS it is. A label, not a fact — shown
   *  because a human approving a duration should see what it is bound to. */
  origin?: string;
  timedRefusedReason?: string;
  grantWarning?: string;
  error?: string;
};
/**
 * WHAT A REQUEST SAYS IT IS — one description, in `approval-request.ts`.
 *
 * This file used to carry a `labels` map whose only consumer was a line
 * inside a collapsed <details>. The card now leads with that description
 * instead of burying it, and the verb's object, its limits and which of your
 * data it reaches come from the same table, so they cannot drift apart.
 */

/** Which system a request belongs to, from the action's own prefix — so what
 *  the card says can never disagree with what is about to run. */
const SLACK = { id: 'slack', name: 'Slack' } as const;
/* `your archive` was muxpad's word for the component, and it told a reader
   nothing about what was being touched. It is mail. */
const CONNECTORS = [SLACK, { id: 'msgvault', name: 'your mail' } as const];
const connectorOf = (action: string | undefined) =>
  CONNECTORS.find((c) => c.id === String(action ?? '').split('.')[0]) ?? SLACK;
/** Which connector a live grant belongs to. A grant names its own actions, so
 *  the first of them answers it — and an "already active" note must only
 *  appear for the capability being asked about. */
const connectorOfGrant = (g: { action?: string; actions?: string[] }) =>
  connectorOf(g.actions?.[0] ?? g.action);
/**
 * WHAT A CHOICE OF DURATION ACTUALLY BUYS — all three answers, always.
 *
 * Kept as data rather than inline conditionals because the dialog renders
 * every one of them on every open (see the scope slot below): the slot is
 * sized by the browser to the tallest, so picking a duration cannot move the
 * buttons. A variant that is only ever constructed when it is shown cannot do
 * that, which is how the jump got in.
 */
const SCOPE_VARIANTS = ['once', 'timed', 'until-revoked'] as const;
type ScopeVariant = (typeof SCOPE_VARIANTS)[number];
const scopeVariant = (duration: string): ScopeVariant =>
  duration === 'once' ? 'once' : duration === 'until-revoked' ? 'until-revoked' : 'timed';
const scopeCopy = (variant: ScopeVariant, slack: boolean): string => {
  // THE `once` LINE IS NOT FILLER. The slot has to hold something at this
  // size anyway, and "nothing is remembered" is the fact a person most wants
  // confirmed before approving a one-off — it used to be implied by an empty
  // space, which is not the same as being said.
  if (variant === 'once')
    return 'This call only. Nothing is remembered, and the next request asks again.';
  const covers = slack
    ? 'All agents can read, search, send, edit, delete, react, open DMs and upload files in this Slack workspace.'
    : // ── THIS SAID THE OPPOSITE, AND IT WAS A DIALOG SAYING IT ──────────
      //
      // "Drafting is never covered by a duration — each draft is approved on
      // its own, with its text in front of you." Neither half was true of the
      // running broker: `timedReadOnly` is false for msgvault and the owner's
      // `timedGrants` switch is unset, so `timedScope` returns the FULL scope
      // and a duration covers the draft verbs along with the reads.
      //
      // The behaviour is what the owner asked for — "CRUD for drafts should
      // fall under the blanket msgvault approval, these are just drafts they
      // are not sent automatically" — so the copy is what was wrong. A
      // sentence on an approval dialog that overstates what you are NOT
      // agreeing to is worse than a blunt one: it is the sentence someone
      // reads instead of thinking about it.
      // ── ONE LINE, BECAUSE A WALL OF IT WAS THE COMPLAINT ──────────────
      // "tons of text on what it's going to do, no clarity, I just want to
      // know it's email". Same facts, shortest true form.
      'Agents can read your mail and write drafts without asking. Nothing can be sent.';
  const ends =
    variant === 'until-revoked'
      ? // THE RESTART CAVEAT IS GONE BECAUSE THE BEHAVIOUR IS. A grant with
        // this duration is written to the broker's root-owned state and
        // restored on boot, so the sentence no longer has to apologise for
        // every deploy taking the answer back. Settings is where it ends.
        ' Until you revoke it in Settings.'
      : ' Ends after the selected time.';
  return `${covers} ${ends}`;
};
/**
 * WHAT WENT WRONG, in a sentence a person can act on.
 *
 * A cancelled or timed-out passkey prompt throws a `NotAllowedError` whose
 * message is written for implementers — "The operation either timed out or
 * was not allowed. See: https://www.w3.org/TR/webauthn-2/#sctn-privacy-
 * considerations-client." That landed verbatim in the dialog and in the bar
 * above the composer, where it reads as a system fault rather than as "you
 * dismissed the Touch ID prompt", which is what it usually is.
 *
 * Everything else is passed through unchanged: a message nobody wrote for a
 * human is still better than a reassuring one that hides the cause.
 */
const humanError = (e: unknown): string => {
  const name = (e as { name?: unknown })?.name;
  const message = e instanceof Error ? e.message : '';
  if (name === 'NotAllowedError' || /timed out or was not allowed/i.test(message))
    return 'The passkey prompt was cancelled or timed out. Nothing was approved — Approve to try again, or Dismiss to leave the request alone.';
  return message || 'Approval unavailable. No automatic retry.';
};

/**
 * ── THE DURATION SURVIVES THE TRIP TO THE SECURE ADDRESS ─────────────────
 * Approve on an http address navigates to muxpad's https one, where the
 * passkey works. The page reloads there, and the browser needs a fresh tap
 * before it will show a passkey prompt — so the dialog comes back. It came
 * back on "This request", having dropped the owner's "Until I revoke it":
 * "clicked forever then approve then it just refreshed the page and showed
 * me the dialog again". The choice rides in the URL, keyed to the request.
 */
const CARRY = 'muxpad-approve';
const DURATIONS = new Set(['once', '10m', '1h', '1d', 'until-revoked']);
const withCarried = (url: string, requestID: string, duration: string): string => {
  const u = new URL(url);
  u.searchParams.set(CARRY, `${requestID}:${duration}`);
  return u.href;
};
/** The duration carried for THIS request, if any — read once, then removed
 *  from the address bar so a later request does not inherit it. */
const takeCarried = (requestID: string): string | null => {
  if (typeof window === 'undefined') return null;
  const u = new URL(window.location.href);
  const raw = u.searchParams.get(CARRY);
  if (!raw) return null;
  const cut = raw.lastIndexOf(':');
  const [id, duration] = [raw.slice(0, cut), raw.slice(cut + 1)];
  if (id !== requestID || !DURATIONS.has(duration)) return null;
  u.searchParams.delete(CARRY);
  window.history.replaceState(window.history.state, '', u.href);
  return duration;
};

export function SlackPasskeyApproval({
  paneId,
  diagnosticID,
}: { paneId: string; diagnosticID?: string }) {
  const titleID = useId();
  const [request, setRequest] = useState<RequestView | null>(null);
  const [duration, setDuration] = useState('once');
  const [hint, setHint] = useState('');
  // The catch below runs in a closure that may predate the last pick.
  const durationRef = useRef(duration);
  durationRef.current = duration;
  const [busy, setBusy] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  /**
   * ── THE GAP BETWEEN APPROVE AND THE PASSKEY PROMPT ──────────────────────
   *
   * Reported as: "i click approve i think i'm done and then the passkey thing
   * opens, it's a bit disorienting."
   *
   * The dialog closing first is NOT the bug and must not be undone — see the
   * note on the close below: an extension password manager draws as ordinary
   * DOM, lands under the dialog's backdrop and cannot be clicked. What was
   * missing is that between the dialog going and the platform sheet arriving
   * the screen said NOTHING, so Approve looked like the end of the
   * transaction rather than the middle of it.
   *
   * Two halves: the button now says what pressing it starts, and this holds a
   * line on screen while the ceremony runs. It renders as the same inline
   * strip the outcome uses — deliberately NOT a dialog, because a second top
   * layer is the thing that hid the password manager in the first place.
   */
  const [awaitingPasskey, setAwaitingPasskey] = useState(false);
  /** Lets the dialog's Cancel stop a ceremony that is already on screen. */
  const ceremonyAbort = useRef<AbortController | null>(null);
  const [error, setError] = useState('');
  const [secureURL, setSecureURL] = useState('');
  const [outcome, setOutcome] = useState('');
  const [status, setStatus] = useState<{
    serverNow: number;
    sessionExpires: number | null;
    // Shaped, not `unknown[]`: the "already active" note must only appear
    // for the capability being asked about, and that needs the grant's own
    // actions. Both fields optional — an older broker sends one or neither.
    grants?: Array<{ action?: string; actions?: string[] }>;
  } | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const busyRef = useRef(false);
  const alive = useRef(true);
  const current = useRef<RequestView | null>(null);
  const generation = useRef(0);
  const blocked = useRef(false);
  const finished = useRef(new Set<string>());
  /**
   * Requests the human has waved away WITHOUT deciding them.
   *
   * Distinct from `finished`, which means the broker gave a terminal answer.
   * This one means "stop showing me this": the request is still pending over
   * there and expires on its own. Kept so the poll below does not put the
   * same card back a second later — which is what made the bar impossible to
   * dismiss, since every dismissal was undone by the next tick.
   */
  const hidden = useRef(new Set<string>());
  const refresh = async () => {
    const result = await passkeyAPI(
      diagnosticID
        ? `../setup/test/${encodeURIComponent(diagnosticID)}/pending`
        : `pending?pane=${encodeURIComponent(paneId)}`,
    );
    if (
      result.pane !== paneId ||
      !Array.isArray(result.requests) ||
      typeof result.more !== 'boolean'
    )
      throw Error('Invalid pending status');
    return result;
  };
  /* A RESET for a new pane or diagnostic, not a subscription to `refresh`.
     `refresh` is redefined every render, so including it would tear down and
     rebuild the poll continuously; paneId/diagnosticID are exactly the pair
     that should trigger a reset. */
  // biome-ignore lint/correctness/useExhaustiveDependencies: deliberate — see above
  useEffect(() => {
    generation.current++;
    finished.current.clear();
    hidden.current.clear();
    blocked.current = false;
    busyRef.current = false;
    setBusy(false);
    current.current = null;
    setRequest(null);
    setDuration('once');
    setHint('');
    setDismissed(false);
    setAwaitingPasskey(false);
    setError('');
    setSecureURL('');
    setOutcome('');
    dialog.current?.close();
    alive.current = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let active = true;
    const isVisible = () =>
      typeof document === 'undefined' || document.visibilityState !== 'hidden';
    const clearTimer = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    };
    const poll = async () => {
      clearTimer();
      try {
        if (!busyRef.current) {
          const pollEpoch = generation.current;
          const r = await refresh();
          if (active && !busyRef.current && generation.current === pollEpoch) {
            setStatus(r.status);
            const waiting = r.requests.filter(
              (item: RequestView) => !finished.current.has(item.id) && !hidden.current.has(item.id),
            );
            const stillCurrent = current.current
              ? (waiting.find((item: RequestView) => item.id === current.current?.id) as
                  | RequestView
                  | undefined)
              : undefined;
            const next = (stillCurrent ?? waiting[0]) as RequestView | undefined;
            if (current.current && !stillCurrent && !r.more) {
              // The request we were holding (or blocked on after a failed or
              // cancelled ceremony) is no longer pending at the broker. Clear
              // the block even when another request is already waiting behind
              // it: gating only on `!next` left `blocked` latched whenever a
              // second request was queued, wedging the dialog on the vanished
              // request (or closed after a cancelled Deny) forever.
              blocked.current = false;
              if (next) {
                current.current = next;
                setRequest(next);
                const carried = takeCarried(next.id);
                setDuration(carried ?? 'once');
                setError('');
                setHint(carried ? 'Tap Approve to confirm with your passkey.' : '');
              } else {
                current.current = null;
                setRequest(null);
                setError('');
                dialog.current?.close();
              }
            } else if (!blocked.current && next && next.id !== current.current?.id) {
              current.current = next;
              setRequest(next);
              const carried = takeCarried(next.id);
              setDuration(carried ?? 'once');
              setError('');
              setHint(carried ? 'Tap Approve to confirm with your passkey.' : '');
            } else if (current.current && current.current.expires <= Date.now()) {
              setError('This request expired. Nothing was approved.');
            }
          }
        }
      } catch {
        /* No unrelated outage notice and no automatic approval retry. */
      } finally {
        if (active && isVisible()) timer = setTimeout(() => void poll(), 2000);
      }
    };
    const onVisibility = () => {
      if (!active) return;
      if (isVisible()) {
        void poll();
      } else {
        clearTimer();
      }
    };
    if (isVisible()) void poll();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      active = false;
      alive.current = false;
      generation.current++;
      clearTimer();
      document.removeEventListener('visibilitychange', onVisibility);
      dialog.current?.close();
    };
  }, [paneId, diagnosticID]);
  /* Keyed on the request's IDENTITY on purpose: `request` is a fresh object
     on every poll of the pending list, so depending on it would re-run this —
     and call showModal() — several times a second. Only a genuinely different
     request should reopen the dialog. */
  // biome-ignore lint/correctness/useExhaustiveDependencies: deliberate — see above
  useEffect(() => {
    if (request) {
      setDismissed(false);
      if (!dialog.current?.open) dialog.current?.showModal();
    }
  }, [request?.id]);
  const [outcomeConnector, setOutcomeConnector] = useState<(typeof CONNECTORS)[number]>(SLACK);
  const decide = async (decision: 'approve' | 'reject') => {
    if (!request || busyRef.current) return;
    /**
     * ── DO NOT SPEND A PASSKEY ON A DEAD REQUEST ──────────────────────────
     *
     * A broker request lives five minutes. The dialog stayed fully live past
     * that: Approve still started a WebAuthn ceremony, the broker refused the
     * stale intent, and on a phone the whole thing surfaced as the system's
     * own "Unable to use passkey — This passkey could not be used to sign
     * in." Reported exactly that way, by somebody who then reasonably
     * concluded their passkey was broken — it was not; the request had
     * expired four minutes earlier.
     *
     * Checked HERE rather than only on the poll tick, because the poll is
     * what writes the message and the button is what the person presses: a
     * tap arriving between ticks must not get as far as the platform prompt.
     */
    if (request.expires <= Date.now()) {
      setError('This request expired before it was approved. Nothing happened — ask again.');
      blocked.current = true;
      return;
    }
    const epoch = ++generation.current;
    const selected = request;
    const live = () => alive.current && generation.current === epoch;
    const intentLive = () => live() && current.current === selected;
    busyRef.current = true;
    setBusy(true);
    setError('');
    setSecureURL('');
    if (decision === 'reject') {
      dialog.current?.close();
      setDismissed(true);
    }
    try {
      // `once` whenever a duration would be refused at the decision — belt to
      // the UI's braces, and forced HERE rather than via setDuration, which
      // would not have landed before this line runs.
      const chosen =
        decision === 'reject' || diagnosticID || request.timedAllowed === false ? 'once' : duration;
      const ceremony = await passkeyAPI('options', {
        id: request.id,
        fingerprint: request.fingerprint,
        decision,
        duration: chosen,
        // THE REQUEST'S OWN SCOPE. Hardcoding Slack's meant a timed approval
        // of an archive read asked for `slack-team-all-v2` — the broker then
        // refused it, and had it not, the human would have granted something
        // other than what the card described.
        ...(chosen === 'once' ? {} : { scope: request.timedScope ?? 'slack-team-all-v2' }),
      });
      if (!intentLive()) return;
      /**
       * ── LEAVE THE TOP LAYER BEFORE THE NATIVE PROMPT ──────────────────
       *
       * `showModal()` puts this dialog in the TOP LAYER, which paints above
       * every element on the page — and a password manager's passkey picker
       * (1Password, Dashlane) is an ordinary injected DOM overlay, not an OS
       * sheet. So it appeared UNDER the darkened backdrop, visible and
       * unclickable: "the 1password one somehow pops up before the modal and
       * shows underneath the darkened view area so i can't click it".
       *
       * Nothing about z-index can fix that — the top layer is above any
       * stacking context — so the dialog closes for the duration of the
       * ceremony and comes back if it fails. The invariant that mattered
       * when this close lived AFTER the ceremony still holds: closing is
       * never evidence of approval, and the decision is submitted below on
       * the strength of the signed response alone.
       */
      // ── THE SAME CARD STAYS ON SCREEN, OUT OF THE TOP LAYER ─────────
      //
      // It cannot stay a MODAL dialog: `showModal()` puts it in the top
      // layer, which paints above a password manager's injected overlay —
      // that is the bug where 1Password's picker was visible and
      // unclickable. But `show()` is the same element in ordinary flow, so
      // the card the person was reading is still there, under the picker
      // rather than over it.
      //
      // The earlier attempt closed it and drew a small "Confirm with your
      // passkey" panel instead. The owner, correctly: "i don't want that i
      // want the original modal to remain, for the buttons to become
      // disabled or something while the passkey is being engaged except for
      // an ability to close that modal and cancel the operation."
      dialog.current?.close();
      if (decision === 'approve') {
        setAwaitingPasskey(true);
        dialog.current?.show();
      }
      let response: Awaited<ReturnType<typeof passkeyCeremony>>;
      try {
        ceremonyAbort.current = new AbortController();
        response = await passkeyCeremony(
          ceremony,
          false,
          {
            purpose: 'slack-decision',
            requestID: request.id,
            fingerprint: request.fingerprint,
            action: request.action,
            teamID: request.teamID,
            payload: request.payload,
            decision,
            duration: chosen,
            scope: chosen === 'once' ? null : (request.timedScope ?? 'slack-team-all-v2'),
          },
          ceremonyAbort.current.signal,
        );
      } catch (e) {
        setAwaitingPasskey(false);
        ceremonyAbort.current = null;
        // Cancelled, or no passkey offered.
        //
        // APPROVE brings the card back, because before this change the dialog
        // stayed open through the ceremony and a cancelled approval left it
        // on screen. Closing early must not also delete the thing the person
        // was deciding about.
        //
        // DENY does not, and that is deliberate and older than this change:
        // `Deny closes before authentication and stays closed when
        // authentication is cancelled`. A denied request that keeps
        // reappearing is nagging about an answer already given.
        if (decision === 'approve' && intentLive() && !dialog.current?.open)
          dialog.current?.showModal();
        throw e;
      }
      // THE WAIT IS OVER THE MOMENT THE CEREMONY RETURNS, not when the
      // decision lands. The line says "waiting for your passkey"; the passkey
      // is done. What follows is the signed submission, and a test pins that
      // nothing stays pinned above the composer while THAT finishes — rightly,
      // because a strip that outlives its own sentence is just furniture.
      setAwaitingPasskey(false);
      ceremonyAbort.current = null;
      // …and the card goes with it. It was kept open (non-modally) only to
      // hold the person's place DURING the ceremony; the signed submission
      // that follows is muxpad's work, not theirs, and a card that outlives
      // its own question is furniture.
      dialog.current?.close();
      if (!intentLive()) return;
      // The native confirmation is finished. Return to chat while the single
      // signed submission completes; closing is never evidence of approval.
      setDismissed(true);
      // Signed decisions are submitted ONCE. Lost/uncertain responses are never retried.
      const result = await passkeyAPI('decision', { ceremonyID: ceremony.ceremonyID, response });
      if (!live()) return;
      if (result.id !== request.id || result.fingerprint !== request.fingerprint)
        throw Error('Mismatched decision result. Check status before continuing.');
      if (!['complete', 'rejected', 'failed', 'expired'].includes(result.state))
        throw Error('Approval status is uncertain. Check the request before trying again.');
      finished.current.add(selected.id);
      // A confirmed terminal result clears any `blocked` latch from an earlier
      // cancelled attempt on this same request: once `current.current` is
      // nulled below, poll() can no longer enter its cleanup arm, so leaving
      // `blocked` true silently suppressed every subsequent approval request
      // in this chat.
      blocked.current = false;
      // A confirmed terminal result is finished even when Slack itself failed.
      // Close immediately: a later pending-status outage must not trap the modal.
      current.current = null;
      setRequest(null);
      dialog.current?.close();
      // `request` was nulled two lines up when the dialog closed; `selected`
      // is the one this result belongs to.
      setOutcomeConnector(connectorOf(selected.action));
      // ── ONLY WHAT THE CARD CANNOT SAY ─────────────────────────────────
      //
      // This used to announce every terminal state. Each act already lands a
      // card in the chat that carries its own outcome — that is the card's
      // entire reason to exist — and the card is injected at the BOTTOM of
      // the log, which is the few pixels directly above this banner. So a
      // failure was being told twice, in two different wordings, a
      // centimetre apart:
      //
      //   card:   Tried to download an email attachment · failed
      //           The mail archive refused the attachment — 401 Invalid or
      //           missing API key
      //   banner: your mail request failed. Nothing was retried.   [Dismiss]
      //
      // The banner is the worse of the two — it names no action, gives no
      // reason, and has to be dismissed by hand — and it was read as a
      // separate problem: "visually I don't know if these are real errors".
      // `expired` is the same story; the card's detail says "The request
      // expired".
      //
      // …AND THE GRANT WARNING NOW GOES WHERE THE REST OF THEM GO. It used to
      // be the one exception that kept this banner alive, because nothing
      // wrote it to the card. `detailFor` does now (slack-actions.ts), so the
      // card says "the duration you chose did not take, so this will ask
      // again" and the composer keeps its space. Reported as "too many boxes
      // talking about approvals, no need for the thing above the composer".
      const snapshot = await refresh();
      if (!live()) return;
      setStatus(snapshot.status);
      const next = snapshot.requests.find(
        (item: RequestView) => !finished.current.has(item.id) && !hidden.current.has(item.id),
      );
      if (next) {
        current.current = next;
        setRequest(next);
        setDuration('once');
      }
    } catch (e) {
      if (live()) {
        if (current.current) {
          blocked.current = true;
          setError(humanError(e));
          const target = (e as { secureURL?: unknown })?.secureURL;
          // ── NOT AN ERROR TO READ: AN ADDRESS TO GO TO ─────────────────
          // A passkey only works on muxpad's https address. This used to
          // print "Open this chat at its secure muxpad address to use
          // 1Password" in the dialog AND in a bar above the composer, and
          // leave the person to work out what to do. Approve now just goes
          // there — same chat, same request — and asks again on arrival.
          if (typeof target === 'string' && target.startsWith('https://')) {
            setError('Opening the secure muxpad address to approve…');
            const go = current.current
              ? withCarried(target, current.current.id, durationRef.current)
              : target;
            setSecureURL(go);
            window.location.assign(go);
          }
          // A failure after signing closed the dialog; bring it back to say
          // so, since there is no bar above the composer any more.
          // A Deny that was cancelled stays closed, as it always has.
          else if (decision === 'approve' && !dialog.current?.open) dialog.current?.showModal();
        }
      }
    } finally {
      if (live()) {
        busyRef.current = false;
        setBusy(false);
      }
      // Unconditionally, unlike the two above: a superseded generation must
      // not leave a "waiting for your passkey" line on screen for a ceremony
      // nobody is in any more.
      setAwaitingPasskey(false);
    }
  };
  /** One description of the live request — heading, qualifier, the field the
   *  decision turns on, and everything else that will be sent. */
  const described = request
    ? describeRequest(request.action, request.payload)
    : { title: '', rest: [] as Array<[string, string]> };
  /** A request the broker will no longer honour. Recomputed every render —
   *  the poll ticks at 2s, which is finer than this needs to be. */
  const expired = !!request && request.expires <= Date.now();
  const close = () => {
    // Closing decides nothing — the request stays pending at the broker and
    // expires on its own. It is just not shown again here.
    if (current.current) hidden.current.add(current.current.id);
    current.current = null;
    setRequest(null);
    setError('');
    dialog.current?.close();
    setDismissed(false);
    blocked.current = false;
  };
  return (
    <>
      {outcome && (
        <output className="slack-passkey-inline">
          {/* NO SLACK MARK ON A NON-SLACK RESULT. A Slack logo over "request
              failed" for an archive read is a claim about which system was
              touched, on a machine where Slack is not meant to be reachable
              at all — which is exactly how it was read when it happened. */}
          {outcomeConnector === SLACK ? <SlackLogo /> : <span aria-hidden="true">📥</span>}
          <span>{outcome}</span>
          <button type="button" aria-label="Dismiss status" onClick={() => setOutcome('')}>
            Dismiss
          </button>
        </output>
      )}
      {/* ── NO BAR ABOVE THE COMPOSER ───────────────────────────────────
          A closed dialog used to leave a "Review / Dismiss" bar pinned over
          the composer, often carrying a passkey error. The owner: "these
          bars above compose — never show them". Closing the dialog now
          puts the request down (it expires at the broker on its own), and
          the chat card reports how the call ended. */}
      <dialog
        className="slack-passkey-dialog"
        ref={dialog}
        onCancel={(e) => {
          e.preventDefault();
          if (!busyRef.current) close();
        }}
        aria-labelledby={titleID}
      >
        {request && (
          <>
            {/* ── THE ASK IS THE HEADLINE ──────────────────────────────────
                The mark says which system and which of YOUR DATA this
                reaches; the heading is the verb with its object. Neither
                repeats the other, and between them the old brand line
                ("muxpad ↔ your archive") and the old generic heading
                ("muxpad wants to access your archive") say nothing that is
                not already on screen, so both are gone. */}
            <div className="slack-passkey-head">
              <SourceMarks marks={marksFor(request.action)} />
              <div className="slack-passkey-headtext">
                <h2 id={titleID}>{described.title}</h2>
                {described.qualifier && (
                  <p className="slack-passkey-qualifier">{described.qualifier}</p>
                )}
              </div>
            </div>
            {/* THE THING YOU ARE ACTUALLY DECIDING, at the size that implies.
                It used to be the smallest text in the box, behind a
                disclosure triangle, under two lines that named the capability
                twice. */}
            {described.primary && (
              <p className="slack-passkey-payload">{described.primary.value}</p>
            )}
            {/* …AND THE REST OF THE PAYLOAD, VISIBLE. Not a <details>: a
                security prompt that hides part of what it is about is asking
                for approval of something it did not show. */}
            {(() => {
              const fields =
                connectorOf(request.action) === SLACK
                  ? [...described.rest, ['workspace', request.teamID] as [string, string]]
                  : described.rest;
              return fields.length > 0 ? (
                <dl className="slack-passkey-rest">
                  {fields.map(([key, value]) => (
                    <div key={key}>
                      <dt>{key}</dt>
                      <dd>{value}</dd>
                    </div>
                  ))}
                </dl>
              ) : null;
            })()}
            {/* WHO ASKED, AND FOR HOW LONG — one row, because they are one
                question: this machine, this once. */}
            <div className="slack-passkey-foot">
              {/* THE MACHINE THAT ASKED. The broker's whole justification for
                  carrying `origin` is "it is shown to the human before they
                  approve", and in this mode it never was. It is a LABEL the
                  asking side asserts — said plainly, because a duration is now
                  refused for any origin the broker cannot attribute. */}
              {/* "asked by local" is every request on this machine — it
                  said nothing, so only a REMOTE asker is named. */}
              {request.origin !== 'local' && (
                <p className="slack-passkey-note">
                  asked by <strong>{request.origin ?? 'unknown'}</strong>
                  {/* The workspace id used to sit here, between the machine
                    name and the verdict — three facts of different weight in
                    one 0.75rem line, which then wrapped and shoved the
                    duration picker onto a row of its own. It is a DETAIL, so
                    it sits with the details below; still Slack-only, because
                    it means nothing on an archive read. */}
                  {/* ── WHETHER THAT NAME IS EVIDENCE ──────────────────────
                    This said "unverified, so approve-once only" for ANY
                    remote origin, which was true when no remote machine could
                    prove anything. It is not any more, and the first proven
                    request showed the contradiction immediately: a full
                    duration menu under a line insisting the opposite. A
                    dialog that argues with itself is worse than one that says
                    nothing at all.

                    The broker is the only thing that knows — it holds the key
                    — so the answer comes from `timedAllowed`, its verdict on
                    THIS request, rather than from a guess about what the
                    origin's name implies. */}
                  {request.origin === 'local'
                    ? ''
                    : request.timedAllowed === false
                      ? ' — unverified, so approve-once only'
                      : ' — verified'}
                </p>
              )}
              {/* ── ONLY OFFER WHAT THE BROKER WOULD ACCEPT ──────────────────
                  `timedAllowed: false` means a duration will be REFUSED at the
                  decision: the broker cannot attribute this request's origin,
                  so a lasting permission would rest on a claim anything on this
                  machine could make. Offering 10m/1h/1d anyway invited the one
                  failure that teaches people to distrust a dialog — pick an
                  option, sign the ceremony, watch it fail.
                  The reason is shown rather than the control being silently
                  missing: "unavailable" with no explanation is its own puzzle. */}
              {request.timedAllowed === false ? (
                <p className="slack-passkey-note">
                  This request can only be approved <strong>once</strong>.{' '}
                  {request.timedRefusedReason ??
                    'The broker cannot verify which machine asked, so a lasting permission is not offered.'}
                </p>
              ) : (
                <label className="slack-passkey-duration">
                  Allow for
                  <select
                    aria-label="Approval duration"
                    disabled={busy || !!diagnosticID}
                    value={duration}
                    onChange={(e) => setDuration(e.target.value)}
                  >
                    <option value="once">This request</option>
                    <option value="10m">10 minutes</option>
                    <option value="1h">1 hour</option>
                    <option value="1d">1 day</option>
                    {/* NOT "forever", which this cannot be and must not
                        claim. Broker grants live in memory and cannot outlive
                        the session that minted them, so the honest name is
                        the one the scope line below then spells out. */}
                    <option value="until-revoked">Until I revoke it</option>
                  </select>
                </label>
              )}
            </div>
            {/* WHAT A DURATION ACTUALLY COVERS, for THIS capability. It said
                "read, search, send, edit, delete, react, open DMs and upload
                files in this Slack workspace" above an archive read — a
                description of a grant that was not being made.
                ── AND THE SLOT DOES NOT RESIZE ──────────────────────────────
                This used to render only for a duration, so choosing one made
                four lines appear and shoved Deny and Approve down the dialog
                — under a cursor already on its way to a button. A dialog that
                moves its buttons while you are deciding is a dialog that can
                collect a click you did not mean.
                So every variant is always in the DOM, stacked in one grid
                cell; the inactive ones are `visibility: hidden` and hidden
                from assistive tech. The cell is therefore as tall as the
                LONGEST copy at this width, measured by the browser rather
                than guessed at with a min-height, and nothing moves — not on
                first choice, and not between `1 day` and the longer
                `until I revoke it` sentence either. */}
            <div className="slack-passkey-scope-slot">
              {SCOPE_VARIANTS.map((key) => (
                <p
                  key={key}
                  className="slack-passkey-scope"
                  aria-hidden={key !== scopeVariant(duration)}
                  data-shown={key === scopeVariant(duration)}
                >
                  {scopeCopy(key, connectorOf(request.action) === SLACK)}
                </p>
              ))}
            </div>
            {/* …and only for the SAME capability. "Timed Slack access is
                already active" appeared whenever any grant existed, archive
                grants included. */}
            {!!status?.grants?.some((g) => connectorOfGrant(g) === connectorOf(request.action)) && (
              <p className="slack-passkey-note">
                Timed {connectorOf(request.action).name} access is already active. Manage it in
                Settings.
              </p>
            )}
            {hint && !error && <p className="slack-passkey-note">{hint}</p>}
            {error && <output className="slack-passkey-error">{error}</output>}
            {secureURL && (
              <p>
                <a href={secureURL}>Open secure muxpad</a>
              </p>
            )}
            <div className="slack-passkey-actions">
              <button type="button" disabled={busy} onClick={() => void decide('reject')}>
                Deny
              </button>
              {/* An expired request cannot be approved by anyone, so the
                  control says that instead of looking ready. The poll's own
                  message explains it; this is the half that stops a tap. */}
              <button
                type="button"
                className="slack-passkey-approve"
                disabled={busy || expired}
                onClick={() => void decide('approve')}
              >
                {busy ? 'Confirming…' : expired ? 'Expired' : 'Approve with passkey'}
              </button>
            </div>
            {/* ── THE WAY OUT, INCLUDING MID-CEREMONY ────────────────────
                While the passkey is being engaged both decision buttons are
                disabled (`busy`), which is what the owner asked for — "the
                buttons become disabled or something" — but a disabled card
                with no exit is a trap if the picker never appears or is
                dismissed behind something. So Cancel stays live and ABORTS
                the ceremony, which rejects `credentials.get` and dismisses
                the platform UI with it. */}
            {(error || awaitingPasskey) && (
              <button
                type="button"
                className="slack-passkey-close"
                onClick={() => {
                  if (awaitingPasskey) {
                    ceremonyAbort.current?.abort();
                    ceremonyAbort.current = null;
                    return;
                  }
                  close();
                }}
              >
                {awaitingPasskey ? 'Cancel' : 'Close'}
              </button>
            )}
          </>
        )}
      </dialog>
    </>
  );
}
