import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';
import { PasskeyApproval, inlineMode } from './passkey-approval.mjs';
import { safeSlackErrorCode } from './slack.mjs';

const digest = (s) => createHash('sha256').update(s).digest('base64url');
const equal = (a, b) =>
  typeof a === 'string' &&
  typeof b === 'string' &&
  Buffer.byteLength(a) === Buffer.byteLength(b) &&
  timingSafeEqual(Buffer.from(a), Buffer.from(b));
import { CAPABILITIES, capabilityOf } from './capabilities.mjs';
import {
  describeMsgvault,
  explainMsgvaultError,
  msgvaultArgv,
  validateMsgvault,
} from './msgvault.mjs';
import { Origins } from './origins.mjs';
import { loadPolicy, policyAllows, timedOriginTrusted } from './policy.mjs';

const TEAM_SCOPE = 'slack-team-all-v2';
/**
 * WHAT A TIMED GRANT MAY COVER — reads, and nothing else.
 *
 * `slack-team-all-v2` covered all eleven actions for up to a day, so
 * "approve Slack for ten minutes" also approved posting, DMing, editing and
 * deleting for ten minutes. The payload is the thing a human consents to, and
 * a grant issued before the payload existed cannot have consented to it.
 *
 * So a timed approval now covers the read verbs only. A write is `once` or it
 * does not happen: you see the message, and then it is sent.
 */
const READ_ACTIONS = Object.freeze([
  'slack.read',
  'slack.search',
  'slack.channels',
  'slack.users',
  'slack.thread',
]);
const READ_SCOPE = 'slack-team-read-v1';
const TEAM_ACTIONS = Object.freeze([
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
]);
/**
 * How long an approval lasts.
 *
 * `until-revoked` is Infinity on purpose, and the TIMED durations below are
 * clamped at every arithmetic site: one of those can never outlive the owner
 * session that minted it (`Math.min(approvedAt + DURATIONS[duration],
 * owner.expires)`), and it does not survive a restart, because `grants` is
 * memory.
 *
 * ── EXCEPT `until-revoked`, WHICH NOW MEANS IT ──────────────────────────
 *
 * It used to mean the same as the rest and die with the process, so the
 * dialog had to say "until you revoke it (or the broker restarts)" — and
 * every deploy, every `muxpad restart`, silently took the answer back. The
 * owner, after one deploy too many: "it's annoying that the broker loses the
 * approval every time it restarts… when I mark forever I would really like
 * for it to just be forever until I disconnect it from the settings."
 *
 * So a grant minted with this duration is DURABLE: written to the
 * root-owned state file, restored on boot, and bound to the enrolled
 * passkey CREDENTIAL rather than to a session token — because the session is
 * the thing that cannot survive, and the credential is the thing that
 * identifies the person who said yes.
 *
 * WHAT THAT COSTS, PLAINLY. A passkey ceremony proves a human is present at
 * the moment of authorisation; a durable grant turns that into "a human was
 * present once". For the window it covers, any agent on the scoped origin
 * acts with no dialog, across reboots, until somebody revokes it. That is
 * the thing being asked for, and it is only defensible because it stays
 * VISIBLE: it is listed in Settings with the date it was given, and one
 * click ends it. Everything else still holds — the origin scope, the
 * capability's action list, and `neverTimed`, which no duration can buy.
 */
const DURATIONS = Object.freeze({
  once: 0,
  '10m': 600_000,
  '1h': 3_600_000,
  '1d': 86_400_000,
  'until-revoked': Number.POSITIVE_INFINITY,
});
const fail = (message) => {
  throw new Error(message);
};
export class Broker {
  constructor({
    config,
    state,
    save,
    slack,
    /** The msgvault executor. Absent on an install with no archive declared:
     *  a request then fails at dispatch rather than at boot, which is the
     *  same shape as every other policy recheck. */
    msgvault = async () => fail('msgvault is not configured on this broker'),
    /** How the host policy is read. Injected by tests; the real one is the
     *  root-owned file every machine shares. Read PER CALL, so a policy
     *  edited on disk takes effect at the next request rather than the next
     *  restart — at a human-paced rate, which this is. */
    hostPolicy = () => loadPolicy(),
    /** Verifies that a remote origin really is that machine. One instance,
     *  because the replay memory is the point: a proof is good once. */
    origins = null,
    now = Date.now,
    elapsed = () => Number(process.hrtime.bigint() / 1_000_000n),
    sessionLive = (s) => !!s && s.expires > now(),
    ownerAuthorized = (s) => sessionLive(s),
    webauthn = {
      generateAuthenticationOptions,
      generateRegistrationOptions,
      verifyAuthenticationResponse,
      verifyRegistrationResponse,
    },
  }) {
    this.sessionLive = sessionLive;
    this.ownerAuthorized = ownerAuthorized;
    this.config = config;
    this.state = state;
    this.save = save;
    this.slack = slack;
    this.msgvault = msgvault;
    this.hostPolicy = hostPolicy;
    this.origins = origins ?? new Origins({ now: () => this.now() });
    this.elapsed = elapsed;
    this.lastElapsed = elapsed();
    this.lastClock = now();
    this.now = () => {
      const value = now();
      const elapsedValue = elapsed();
      // ── ONLY THE MONOTONIC CLOCK MAY CONDEMN EVERY GRANT ──────────────
      //
      // This read `value < this.lastClock || elapsedValue < this.lastElapsed`,
      // so an ordinary backwards step of the WALL clock — an NTP slew, a
      // sleep/wake, a manual time change — cleared every grant on the machine.
      // Reported as: "when i approve and say '1hr' i dont want to see any more
      // approval requests."
      //
      // The intent is right and the wall-clock half of it was redundant. Every
      // grant carries TWO deadlines and `activeGrants` enforces both:
      // `expires` against this clock and `elapsedExpires` against `elapsed`,
      // which is `process.hrtime.bigint()` and cannot go backwards. So winding
      // the wall clock back cannot buy a grant one extra second — the
      // monotonic deadline still ends it on time. The clear bought no safety
      // and cost every standing approval, for one backwards millisecond.
      //
      // The monotonic half stays: a counter that cannot go backwards going
      // backwards is genuinely anomalous, and nothing else guards it.
      if (elapsedValue < this.lastElapsed) {
        // A backwards MONOTONIC counter is the one anomaly nothing else
        // guards, so everything goes — including the durable ones, and from
        // the file too, or they would come back on the next restart having
        // survived the event that was supposed to end them.
        this.grants.clear();
        this.grantEpoch++;
        this.persistGrants();
      }
      this.lastClock = value;
      this.lastElapsed = elapsedValue;
      return value;
    };
    this.webauthn = webauthn;
    this.requests = new Map();
    this.uploads = new Map();
    this.grants = new Map();
    this.grantEpoch = 0;
    this.enrollment = null;
    this.enrolling = false;
    this.restoreGrants();
    if (inlineMode(config)) {
      this.passkeys = new PasskeyApproval({
        config,
        state,
        save,
        webauthn,
        now: this.now,
        elapsed,
        get: (id) => this.get(id),
        fingerprint: (r) => this.fingerprint(r),
        view: (id) => this.view(id),
        complete: (...args) => this.#decideAuthorized(...args),
        grantEpoch: () => this.grantEpoch,
        revokeGrants: () => this.revokeGrants('all'),
        // Per-capability, from the one place that knows: a constant here is
        // exactly what made every timed archive approval fail in this mode.
        timedScope: (r) => this.timedScope(this.capabilityOfRequest(r)),
        timedOriginTrusted: (origin, verified) => timedOriginTrusted(origin, verified),
        invalidate: () => {
          this.grants.clear();
          this.grantEpoch++;
          this.persistGrants();
        },
      });
      this.sessionLive = (s) => this.passkeys.isLive(s);
    }
  }
  ownerSessions() {
    return inlineMode(this.config)
      ? [...this.passkeys.owners.values()]
      : this.state.humanSessions || [];
  }
  async registerOptions(secret) {
    if (inlineMode(this.config)) fail('Use Settings passkey enrollment');
    if (this.config.approvalMode === 'session') fail('Use human device pairing');
    if (this.state.credential || !equal(digest(secret || ''), this.config.bootstrapHash))
      fail('Enrollment unavailable');
    const options = await this.webauthn.generateRegistrationOptions({
      rpName: 'muxpad protected approvals',
      rpID: this.config.rpID,
      userName: 'owner',
      attestationType: 'none',
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
    });
    this.enrollment = { challenge: options.challenge, expires: this.now() + 120_000 };
    return options;
  }
  async register(secret, response) {
    if (inlineMode(this.config)) fail('Use Settings passkey enrollment');
    if (this.config.approvalMode === 'session') fail('Use human device pairing');
    if (
      this.enrolling ||
      this.state.credential ||
      !equal(digest(secret || ''), this.config.bootstrapHash)
    )
      fail('Enrollment unavailable');
    const enrollment = this.enrollment;
    this.enrollment = null;
    if (!enrollment || enrollment.expires < this.now()) fail('Enrollment expired');
    this.enrolling = true;
    try {
      const result = await this.webauthn.verifyRegistrationResponse({
        response,
        expectedChallenge: enrollment.challenge,
        expectedOrigin: this.config.origin,
        expectedRPID: this.config.rpID,
        requireUserVerification: true,
      });
      if (!result.verified || !result.registrationInfo) fail('Passkey verification failed');
      const c = result.registrationInfo.credential;
      this.state.credential = {
        id: c.id,
        publicKey: Buffer.from(c.publicKey).toString('base64url'),
        counter: c.counter,
      };
      this.save(this.state);
      return { registered: true };
    } finally {
      this.enrolling = false;
    }
  }
  async create(input) {
    if (inlineMode(this.config)) this.passkeys.enabled();
    if (
      inlineMode(this.config)
        ? !this.passkeys.credential()
        : this.config.approvalMode === 'session'
          ? this.config.authMode !== 'tailnet-peer' && !this.state.humanPaired
          : !this.state.credential
    )
      fail(
        inlineMode(this.config)
          ? 'Set up the Slack passkey in muxpad Settings'
          : 'Pair the human device or enroll the owner passkey first',
      );
    this.prune();
    if (this.requests.size >= 100) fail('Too many requests; wait for expiry');
    const action = input.action;
    // WHICH CAPABILITY IS BEING ASKED FOR. The prefix is the answer and the
    // only answer: an action nobody registered is refused here, before any
    // payload is looked at, so an unknown capability can never reach a
    // validator or an executor.
    const cap = capabilityOf(action);
    if (!cap || !cap.actions.includes(action)) fail('Unsupported action');
    /**
     * WHICH MACHINE'S CHAT ASKED.
     *
     * A LABEL, and the broker says so rather than pretending otherwise: every
     * request reaches it from the hosting machine, so this is muxpad's claim
     * about itself, not something the broker can verify. What it buys is real
     * anyway — it is shown to the human before they approve, and a timed grant
     * is BOUND to it, so "approve for a day" cannot be spent by a chat on a
     * different machine than the one you were looking at when you approved.
     *
     * An absent origin is `unknown` and never matches a grant minted for a
     * named one, which is the fail-closed direction: an older muxpad gets
     * per-request approval and no timed dispatch.
     */
    const origin =
      typeof input.origin === 'string' && /^[a-z0-9][a-z0-9_-]{0,31}$/.test(input.origin)
        ? input.origin
        : 'unknown';
    /**
     * …AND WHETHER THAT LABEL IS EVIDENCE.
     *
     * The paragraph above was the whole story until now: a label, believed
     * for `local` because believing it added nothing. A remote host can hold
     * a key this broker also has, and sign the request it is asking for —
     * which the hosting machine cannot forge, because the key is not on it.
     *
     * Verified here, ONCE, at the moment the request is minted, so the rest
     * of the broker reads a boolean rather than re-checking a proof whose
     * nonce has already been spent. An absent or bad proof is not a refusal:
     * it is the old behaviour, approve-once, with the dialog saying why.
     */
    const originVerified = this.origins.verify({
      origin,
      action,
      payload: input.payload ?? {},
      proof: input.proof,
    });
    // ── THE HOST POLICY, CHECKED HERE TOO ─────────────────────────────────
    // muxpad checks it before sending; so does the broker, because `/requests`
    // is reachable without going through muxpad at all and the broker is the
    // component that is supposed to hold against agents. A policy it cannot
    // read refuses everything rather than reading as "no policy".
    //
    // It is checked against a SELF-ASSERTED origin, which stops a misrouted
    // chat and not a liar — see policy.mjs. The part that must not rest on a
    // label is the timed grant, and that is handled separately.
    const verdict = policyAllows(this.hostPolicy(), cap.id, origin);
    if (!verdict.ok) fail(verdict.reason);

    const p = input.payload || {};
    let payload, upload;
    if (cap.id === 'msgvault') {
      // Composed, never forwarded — see msgvault.mjs. What comes back is a
      // fresh object built from checked fields, so nothing caller-owned
      // survives into the pending request.
      payload = validateMsgvault(action, p);
    } else if (action === 'slack.channels') payload = {};
    else if (action === 'slack.users') {
      if (typeof p.name !== 'string' || !/^[a-zA-Z0-9._-]{1,80}$/.test(p.name))
        fail('Use an exact Slack username or user ID');
      payload = { name: p.name };
    } else if (action === 'slack.dm') {
      if (this.config.channels?.length) fail('DM opening disabled with a channel allowlist');
      if (typeof p.user !== 'string' || !/^[UW][A-Z0-9]+$/.test(p.user))
        fail('Use an exact Slack user ID');
      payload = { user: p.user };
    } else if (action === 'slack.search') {
      // Slack search can span channels; disallow when a channel policy is present.
      if (this.config.channels?.length) fail('Search disabled with a channel allowlist');
      if (typeof p.query !== 'string' || !p.query || p.query.length > 1000) fail('Invalid query');
      payload = { query: p.query, limit: Math.min(100, Math.max(1, Number(p.limit) || 20)) };
    } else {
      if (typeof p.ref !== 'string' || !/^[CDG][A-Z0-9]+$/.test(p.ref))
        fail('Use an exact Slack conversation ID');
      if (this.config.channels?.length && !this.config.channels.includes(p.ref))
        fail('Channel outside protected policy');
      payload = { channel: p.ref };
      if (
        action === 'slack.edit' &&
        !(this.state.agentMessages || []).some((m) => m.channel === p.ref && m.ts === p.ts)
      )
        fail('Only messages sent by muxpad can be edited');
      if (action === 'slack.post' || action === 'slack.edit') {
        if (typeof p.text !== 'string' || !p.text.trim() || p.text.length > 35000)
          fail('Invalid message');
        payload.text = p.text.startsWith('🤖') ? p.text : `🤖 ${p.text}`;
      }
      if (['slack.unpost', 'slack.edit', 'slack.thread', 'slack.react'].includes(action)) {
        if (typeof p.ts !== 'string' || !/^\d+\.\d+$/.test(p.ts)) fail('Invalid message timestamp');
        payload.ts = p.ts;
      }
      if (action === 'slack.post' && p.thread_ts !== undefined) {
        if (typeof p.thread_ts !== 'string' || !/^\d+\.\d+$/.test(p.thread_ts))
          fail('Invalid thread timestamp');
        payload.thread_ts = p.thread_ts;
      }
      if (action === 'slack.react') {
        if (
          typeof p.name !== 'string' ||
          !/^[a-z0-9_+\-]{1,100}(?:::skin-tone-[2-6])?$/.test(p.name) ||
          !['add', 'remove'].includes(p.operation)
        )
          fail('Invalid reaction');
        payload.name = p.name;
        payload.operation = p.operation;
      }
      if (action === 'slack.upload') {
        if (
          typeof p.filename !== 'string' ||
          !/^[^/\\\x00-\x1f\x7f]{1,200}$/.test(p.filename) ||
          ['.', '..'].includes(p.filename)
        )
          fail('Invalid filename');
        if (
          typeof p.content !== 'string' ||
          p.content.length > 13981016 ||
          /[^A-Za-z0-9+/=]/.test(p.content)
        )
          fail('Invalid upload data');
        upload = Buffer.from(p.content, 'base64');
        if (
          !upload.length ||
          upload.length > 10 * 1024 * 1024 ||
          upload.toString('base64') !== p.content
        )
          fail('File must be between 1 byte and 10 MiB');
        if (
          [...this.uploads.values()].reduce((n, b) => n + b.length, 0) + upload.length >
          20 * 1024 * 1024
        )
          fail('Pending upload limit reached');
        payload.text = '🤖 Shared by muxpad';
        payload.filename = p.filename;
        payload.bytes = upload.length;
        payload.sha256 = createHash('sha256').update(upload).digest('hex');
        if (p.text !== undefined) {
          if (typeof p.text !== 'string' || p.text.length > 35000) fail('Invalid file message');
          if (p.text.trim()) payload.text = p.text.startsWith('🤖') ? p.text : `🤖 ${p.text}`;
        }
        if (p.thread_ts !== undefined) {
          if (typeof p.thread_ts !== 'string' || !/^\d+\.\d+$/.test(p.thread_ts))
            fail('Invalid thread timestamp');
          payload.thread_ts = p.thread_ts;
        }
      }
      if (action === 'slack.thread' && p.cursor !== undefined) {
        if (typeof p.cursor !== 'string' || p.cursor.length > 2000) fail('Invalid thread cursor');
        payload.cursor = p.cursor;
      }
      if (action === 'slack.read' || action === 'slack.thread') {
        payload.limit = Math.min(100, Math.max(1, Number(p.limit) || 50));
        if (p.oldest !== undefined) {
          if (!Number.isFinite(Number(p.oldest)) || Number(p.oldest) < 0) fail('Invalid oldest');
          payload.oldest = Number(p.oldest);
        }
      }
    }
    // Copy only validated fields. No caller-owned object survives into the pending request.
    const request = {
      id: randomUUID(),
      action,
      origin,
      payload: Object.freeze(payload),
      state: 'pending',
      expires: this.now() + 300_000,
      nonce: randomBytes(32).toString('base64url'),
    };
    Object.defineProperty(request, 'teamID', { value: this.config.teamID, enumerable: true });
    // NOT enumerable: the view below decides what a caller sees, and a raw
    // boolean named "verified" on the request object is exactly the field
    // something downstream would one day trust without asking how it got set.
    Object.defineProperty(request, 'originVerified', { value: originVerified });
    if (inlineMode(this.config))
      Object.defineProperty(request, 'elapsedExpires', { value: this.elapsed() + 300000 });
    this.requests.set(request.id, request);
    if (upload) this.uploads.set(request.id, upload);
    /**
     * ── A GRANT IS SPENT ON THE SAME TERMS IT WAS MINTED ──────────────────
     *
     * The scope below binds a grant to an origin, and for a long time that
     * was a LABEL on both sides — minted against "trayo", matched against
     * "trayo", with nothing checking either. Making the minting side require
     * a proof is not enough on its own, and a test caught it: without this
     * line a request that merely CLAIMS the name still matched the grant a
     * proven machine had earned, and ran with no dialog. The hole would have
     * been in the one direction that matters, and it would have been opened
     * by the change meant to close it.
     *
     * So the spend is gated by the same rule as the offer: `local`, or a
     * machine that proved this request.
     *
     * ── AND A `timedReadOnly` WRITE IS REFUSED TWICE ──────────────────────
     *
     * `grantScope` is built from `timedScope`, which for a `timedReadOnly`
     * capability is ALWAYS the read scope. So a draft's scope string is
     * byte-identical to the scope of a read grant, and scope equality — the
     * thing this block leans on everywhere else — does not separate them.
     * What separates them today is one list: a read grant carries
     * `readActions`, which has no draft in it.
     *
     * That is true and it is one edit away from not being true, in the
     * direction where the failure is silent: a write dispatched against a
     * grant somebody approved for reading. So the rule is also stated here,
     * about the ACTION rather than about the list that happens to hold it. A
     * capability that declares `timedReadOnly` has no standing permission for
     * anything outside its read set, whatever a grant says it covers.
     */
    const spendable = (g) => this.grantCovers(g, request);
    const grant = timedOriginTrusted(origin, originVerified)
      ? this.activeGrants().find(spendable)
      : undefined;
    if (grant) {
      // Consume before audit or asynchronous identity checks: manual approval
      // must never race this automatic dispatch.
      if (this.config.authMode === 'tailnet-peer' || inlineMode(this.config))
        request.state = 'verifying';
      try {
        this.recordAuthorization({
          id: request.id,
          hash: this.fingerprint(request),
          decision: 'approve',
          at: this.now(),
          mode: 'timed-grant',
          grantID: grant.id,
        });
        // State persistence can take time; check expiry again at dispatch.
        if (request.expires > this.now() && this.activeGrants().some((g) => g.id === grant.id)) {
          request.grantID = grant.id;
          const owner = this.ownerSessions().find((s) => s.tokenHash === grant.owner);
          if (
            (this.config.authMode === 'tailnet-peer' && !(await this.ownerAuthorized(owner))) ||
            !this.activeGrants().some((g) => g.id === grant.id) ||
            request.expires <= this.now()
          )
            fail('Permission owner is no longer authorized');
          await this.execute(request);
        } else if (this.config.authMode === 'tailnet-peer' || inlineMode(this.config))
          fail('Permission expired before dispatch');
      } catch {
        request.state = 'failed';
        request.error = 'Authorization could not be recorded; nothing sent';
      }
    } else if (
      !inlineMode(this.config) &&
      this.config.autoRead === true &&
      ['slack.read', 'slack.search', 'slack.channels'].includes(action)
    )
      await this.execute(request);
    return this.view(request.id);
  }
  prune() {
    for (const [id, r] of this.requests) {
      if (r.expires + 300_000 < this.now()) this.requests.delete(id);
      else if (
        r.state === 'pending' &&
        (r.expires <= this.now() || (inlineMode(this.config) && r.elapsedExpires <= this.elapsed()))
      )
        r.state = 'expired';
      if (!['pending', 'verifying', 'executing'].includes(r.state) || !this.requests.has(id))
        this.uploads.delete(id);
    }
  }
  get(id) {
    this.prune();
    return this.requests.get(id) || fail('Unknown request');
  }
  view(id) {
    const r = this.get(id);
    return {
      id: r.id,
      action: r.action,
      teamID: r.teamID,
      // Shown to the human: WHICH MACHINE'S CHAT asked. A label muxpad
      // asserts — see `create` — but one the human sees before approving, and
      // one a timed grant is bound to.
      origin: r.origin ?? 'unknown',
      // What a timed approval of THIS request would actually cover, so the
      // page can describe the promise it is about to make rather than reciting
      // one that was true in an earlier release.
      // THE REQUEST'S OWN SCOPE, not Slack's. This line sat one above
      // `timedAllowed`, which was made capability-aware while this was left
      // alone — so an archive request advertised `slack-team-all-v2`, the
      // page offered "full Slack access" for a mail read, and the duration
      // came back as a scope `decideSession` then refused. Fail-closed, and
      // wrong in the one place a human is reading.
      timedScope: this.timedScope(this.capabilityOfRequest(r)),
      // A DURATION IS ONLY OFFERED WHERE IT CAN REST ON SOMETHING CHECKED.
      // `origin` is chosen by the caller on an endpoint with no caller
      // authentication, so a grant bound to a remote machine is spendable by
      // anything on this one willing to claim that name. `local` is believed
      // only because believing it adds nothing — the request did come from
      // here. Everything else is approve-once. See policy.mjs.
      timedAllowed: this.#timedAllowed(r),
      /**
       * Why a duration is not on offer, for the dialog to say out loud.
       *
       * TWO RULES CAN REFUSE, and they are not the same sentence. This used
       * to answer only the origin one, so the first write capability made the
       * dialog say "the broker cannot verify which machine asked" about a
       * draft from THIS machine — a true sentence about the wrong rule, which
       * is worse than silence in the one place a person is deciding.
       */
      timedRefusedReason: this.#timedAllowed(r)
        ? undefined
        : !timedOriginTrusted(r.origin, r.originVerified)
          ? `approve-once only: this request says it is from "${r.origin ?? 'unknown'}" and did not prove it, so a lasting permission would rest on a claim anything on this machine could make`
          : `approve-once only: ${r.action} writes, and a duration covers reading only — a standing permission to write would be approved without the thing being written in front of you`,
      payload: r.payload,
      state: r.state,
      expires: r.expires,
      fingerprint: this.fingerprint(r),
      approval_url:
        this.config.approvalMode === 'session'
          ? `${this.config.origin}/review`
          : `${this.config.origin}/approve/${r.id}`,
      ...(r.result !== undefined ? { result: r.result } : {}),
      ...(r.error ? { error: r.error } : {}),
      ...(r.grantID ? { grantID: r.grantID } : {}),
      ...(r.grantWarning ? { grantWarning: r.grantWarning } : {}),
    };
  }
  fingerprint(r) {
    return digest(
      JSON.stringify({
        id: r.id,
        action: r.action,
        teamID: r.teamID,
        // IN THE FINGERPRINT, not merely in the view. The fingerprint is what
        // the decision is taken against, so an origin that was displayed and
        // then swapped would otherwise be approved as something else — and the
        // grant it mints is scoped by exactly this field.
        origin: r.origin ?? 'unknown',
        payload: r.payload,
        expires: r.expires,
        nonce: r.nonce,
      }),
    );
  }
  pending() {
    this.prune();
    return [...this.requests.values()]
      .filter((r) => r.state === 'pending')
      .map((r) => this.view(r.id));
  }
  recordAuthorization(entry) {
    const next = {
      ...this.state,
      lastDecision: entry,
      approvalHistory: [...(this.state.approvalHistory || []).slice(-199), entry],
    };
    try {
      this.save(next);
    } catch (error) {
      if (inlineMode(this.config)) {
        this.passkeys.storageFault = true;
        this.passkeys.invalidateAuthority();
      }
      throw error;
    }
    Object.assign(this.state, next);
  }
  /**
   * WHAT A TIMED APPROVAL IS ALLOWED TO COVER on this install.
   *
   * `read` is the one worth having: a timed grant covers the five read verbs
   * and a write is `once` or it does not happen. `all` is what shipped —
   * eleven verbs for up to a day — and it stays the DEFAULT on purpose, so
   * installing a broker with this code changes nothing until the owner turns
   * it on in the protected config. A security change that arrives silently is
   * one nobody reviewed.
   */
  timedScope(capability = CAPABILITIES.slack) {
    // A capability with no write set has nothing to hold back, so its read
    // scope IS its full scope and the owner's `timedGrants` switch does not
    // apply to it — there is no wider thing it could accidentally mean.
    if (capability.readScope === capability.fullScope) return capability.readScope;
    // ── SOME WRITES ARE NEVER STANDING PERMISSIONS ──────────────────────
    //
    // The owner's `timedGrants` switch chooses how wide a DURATION may be,
    // and for Slack "full access for an hour" is a thing they may reasonably
    // want. Drafting is not the same bargain: a standing grant to put text
    // into their mailbox, under their name, unattended, is precisely the
    // thing the dialog exists to prevent — and it would be bought with one
    // click on a read.
    //
    // So a capability may declare that its timed scope is the READ scope
    // whatever the switch says. The existing rule in `#decideAuthorized` then
    // does the rest: a verb outside the read set cannot be approved for a
    // duration at all, so every draft is approve-once with its text in front
    // of the person approving it.
    if (capability.timedReadOnly) return capability.readScope;
    return this.config.timedGrants === 'read' ? capability.readScope : capability.fullScope;
  }
  /** May THIS request be approved for a duration at all? The offer and the
   *  reason beside it must come from one answer, or they disagree. */
  #timedAllowed(r) {
    const cap = this.capabilityOfRequest(r);
    if (!timedOriginTrusted(r.origin, r.originVerified)) return false;
    // Never OFFER a duration for an act whose effect is not known until the
    // payload exists; the dialog and the gate have to agree.
    if ((cap.neverTimed ?? []).includes(r.action)) return false;
    return this.timedScope(cap) !== cap.readScope || cap.readActions.includes(r.action);
  }
  /** The capability a pending request belongs to. */
  capabilityOfRequest(r) {
    return capabilityOf(r.action) ?? CAPABILITIES.slack;
  }
  /**
   * Does THIS grant authorise THIS request? Extracted from `create`, where it
   * was a closure, so that {@link sweepPending} can ask the identical
   * question — a sweep with its own near-copy of this rule is a second
   * authorisation path, and the one that drifts is the one that says yes.
   */
  grantCovers(g, request) {
    const cap = this.capabilityOfRequest(request);
    // ── A READ-SCOPED GRANT NEVER AUTHORISES A WRITE ──────────────────
    //
    // This used to read `cap.timedReadOnly && …`, which made it dead the
    // moment msgvault stopped being read-only for durations (the owner's
    // call: drafts ride the blanket approval, because nothing here can
    // send). The property worth keeping is not about the capability at
    // all — it is about THIS grant: whatever its action list says, a grant
    // somebody approved for READING must not dispatch a write.
    //
    // Stated about the scope the owner actually agreed to, so it survives
    // the `timedGrants` switch, a wider capability, and an action list
    // that is one edit away from being wrong in the silent direction.
    // Read the grant's OWN permissionScope out of its scope JSON
    // ({teamID, origin, permissionScope}). Comparing `g.scope` to a bare
    // `cap.readScope` never matched — different shapes — and the guard was
    // dead; comparing it to `grantScope(a read)` matched everything,
    // because that function keys on the capability and not on the action.
    // The field is the only thing that actually says what was agreed to.
    let agreed = null;
    try {
      agreed = JSON.parse(g.scope)?.permissionScope ?? null;
    } catch {
      agreed = null;
    }
    if (agreed === cap.readScope && !cap.readActions.includes(request.action)) return false;
    // APPROVED ONCE, whatever this grant says — see `neverTimed` in
    // capabilities.mjs. This is the SPEND; the offer and the decision refuse
    // it too, because one of the three being edited away must not re-open it.
    if ((cap.neverTimed ?? []).includes(request.action)) return false;
    return (
      g.teamID === request.teamID &&
      g.actions.includes(request.action) &&
      equal(g.scope, this.grantScope(request))
    );
  }

  /**
   * ── THE REQUESTS THAT WERE ALREADY WAITING WHEN THE GRANT ARRIVED ──────
   *
   * A grant is consulted in `create`, ONCE, as the request is minted. Nothing
   * looked at it again — so a request that existed a moment before the grant
   * did kept its dialog for ever, and the grant it is covered by sat there
   * unused.
   *
   * That is not an edge case, it is the common one: an agent fires several
   * Slack calls in a turn, each mints a request, none of them finds a grant.
   * The owner approves the first with "until I revoke it" and the rest are
   * STILL pending, each demanding its own approval. Reported as, simply, "why
   * does it keep asking me?" — with the grant already on screen saying all
   * agents could do this until revoked.
   *
   * Dispatching them is what the grant already means: each would have gone
   * through without a dialog had it arrived a second later, and the rule
   * applied is the same `grantCovers` the mint path uses. The ORIGIN test
   * lives in there too, so a pending request from a machine that never proved
   * it asked is not swept in on a grant another machine earned.
   *
   * Failures are contained per request: one that cannot be dispatched must
   * not stop the next being swept, and must not take the approval that minted
   * the grant down with it.
   */
  async sweepPending(grant) {
    const waiting = [...this.requests.values()].filter(
      (r) =>
        r.state === 'pending' &&
        r.expires > this.now() &&
        !(inlineMode(this.config) && r.elapsedExpires <= this.elapsed()) &&
        timedOriginTrusted(r.origin, r.originVerified) &&
        // ── READS ONLY, AND THIS IS THE WHOLE RULE ────────────────────────
        //
        // The rule the rest of this file already states: what you consent to
        // for a WRITE is the PAYLOAD, and a grant issued before the payload
        // existed cannot have covered it. It is enforced for `timedGrants:
        // 'read'` in #decideAuthorized; the sweep has to apply it at every
        // setting, because the sweep reaches BACKWARDS.
        //
        // Without this, a read approved in one chat dispatched a write queued
        // in another: a `slack.post` the owner had seen and deliberately left
        // to expire, or an `msgvault.run`, sent the moment they approved
        // `slack.channels` somewhere else. Four pre-existing tests asserted
        // "never sweeps queued requests" and I read them as pinning the
        // implementation. They were pinning this, and an adversarial review
        // put the scenario in front of me.
        //
        // A queued READ is different in the way that matters: its payload is
        // a question, the grant says questions of this kind may be asked
        // until revoked, and asking it a second later would have needed no
        // dialog at all.
        (this.capabilityOfRequest(r).readActions ?? []).includes(r.action) &&
        this.grantCovers(grant, r),
    );
    for (const r of waiting) {
      // Re-check per request: the grant can be revoked, or expire, while an
      // earlier one in this loop is still executing.
      if (!this.activeGrants().some((g) => g.id === grant.id)) return;
      if (r.state !== 'pending' || r.expires <= this.now()) continue;
      // ── CONSUME FIRST. THE ORDER HERE IS THE WHOLE GUARANTEE ───────────
      //
      // `verifying` is set BEFORE any await, exactly as the mint path does,
      // so a human decision arriving mid-flight cannot race this automatic
      // dispatch. This was written the other way round — the peer check was
      // awaited first, leaving the request `pending` for the duration — and
      // an adversarial review reproduced the consequence: while the sweep was
      // suspended on `ownerAuthorized`, a human REJECTED the request, the
      // reject succeeded and set `rejected`, and then this line overwrote it
      // and sent the thing anyway. A second, contradicting `approve` was
      // written to the audit beside the reject.
      //
      // The comment claiming this was already true sat two lines BELOW the
      // await that broke it.
      r.state = 'verifying';
      // THE LIVE PEER CHECK, as every other dispatch path does it. A grant
      // surviving in memory is a local answer; `ownerAuthorized` asks
      // tailscaled whether the device is STILL authorized and invalidates the
      // session when it is not. The sweep runs a Slack call per request, so a
      // peer revoked while the second one is in flight would otherwise have
      // the rest dispatched on its behalf.
      if (this.config.authMode === 'tailnet-peer') {
        const owner = this.ownerSessions().find((s) => s.tokenHash === grant.owner);
        if (!owner || !(await this.ownerAuthorized(owner))) {
          // Nothing was sent, so hand it back rather than swallowing it: it
          // returns to the queue and the human can still decide it.
          r.state = 'pending';
          return;
        }
      }
      try {
        this.recordAuthorization({
          id: r.id,
          hash: this.fingerprint(r),
          decision: 'approve',
          at: this.now(),
          mode: 'timed-grant',
          grantID: grant.id,
        });
        r.grantID = grant.id;
        await this.execute(r);
      } catch {
        r.state = 'failed';
        r.error = 'Authorization could not be recorded; nothing sent';
      }
    }
  }

  grantScope(request) {
    // Versioned explicit action scope; never authorizes future Slack APIs.
    //
    // The ORIGIN is part of the scope, which is what makes a timed grant
    // spendable only by the machine it was approved for: matching is
    // `equal(g.scope, grantScope(request))`, so a request from elsewhere
    // simply does not find it and goes to the human instead.
    return JSON.stringify({
      teamID: request.teamID,
      origin: request.origin ?? 'unknown',
      permissionScope: this.timedScope(this.capabilityOfRequest(request)),
    });
  }
  activeGrants() {
    let dropped = false;
    for (const [id, grant] of this.grants) {
      // ── A DURABLE GRANT OUTLIVES THE SESSION ON PURPOSE ────────────────
      //
      // Every other grant dies when the session that minted it does, which
      // is right: it was bounded by a human being signed in. "Until I revoke
      // it" is the one that is not, so it answers to the CREDENTIAL instead
      // — the enrolled passkey — and to nothing that a restart resets.
      //
      // It still dies on: a different team, a different (or absent)
      // credential, and an explicit revoke. Those are the three ways the
      // person who granted it stops being the person it answers to.
      if (grant.durable) {
        if (grant.teamID !== this.config.teamID || grant.credential !== this.credentialId()) {
          this.grants.delete(id);
          dropped = true;
        }
        continue;
      }
      const owner = this.ownerSessions().find(
        (s) => s.tokenHash === grant.owner && s.expires > this.now() && this.sessionLive(s),
      );
      if (
        grant.teamID !== this.config.teamID ||
        !owner ||
        grant.expires <= this.now() ||
        grant.elapsedExpires <= this.elapsed()
      )
        this.grants.delete(id);
    }
    if (dropped) this.persistGrants();
    return [...this.grants.values()];
  }
  listGrants() {
    // `credential` goes the way of `owner`: it identifies WHICH passkey the
    // grant answers to, which the page has no use for and no business
    // echoing back to a browser.
    return this.activeGrants().map(({ owner, elapsedExpires, credential, ...grant }) => grant);
  }
  /** The enrolled passkey this install belongs to. A durable grant is tied to
   *  it, so removing the credential (or enrolling another) ends every one. */
  credentialId() {
    const c = this.state.credential;
    return (typeof c === 'object' && c && (c.id ?? c.credentialID)) || null;
  }

  /** Durable grants, written to the root-owned state file. Called after every
   *  change to the map that could add or remove one. */
  persistGrants({ strict = false } = {}) {
    const durable = [...this.grants.values()].filter((g) => g.durable);
    try {
      this.save({ ...this.state, grants: durable });
      this.state.grants = durable;
    } catch (e) {
      // ── A FAILED GRANT IS FORGIVEABLE; A FAILED REVOKE IS NOT ──────────
      //
      // Granting: the value is live in memory for this process anyway, and
      // failing the approval because the disk is full would be the worse
      // answer — the next restart simply asks again, which is the behaviour
      // everyone had before any of this.
      //
      // REVOKING is the opposite. Clearing memory and not the file is a
      // revoke that comes BACK on the next restart, and the person who
      // pressed the button has been told the permission is gone. That one
      // has to be loud.
      if (strict) throw e;
    }
  }

  /**
   * Durable grants from the last run, restored at boot.
   *
   * REFUSED IF THE CREDENTIAL HAS CHANGED, because a grant is the authority
   * of one enrolled person: re-enrolling a passkey is a new person as far as
   * this is concerned, and inheriting the old one's standing permissions is
   * precisely what nobody would expect.
   */
  restoreGrants() {
    const credential = this.credentialId();
    for (const g of this.state.grants || []) {
      if (!g || typeof g !== 'object' || !g.durable || !g.id) continue;
      if (g.teamID !== this.config.teamID) continue;
      if (!credential || g.credential !== credential) continue;
      this.grants.set(
        g.id,
        Object.freeze({
          ...g,
          expires: Number.POSITIVE_INFINITY,
          elapsedExpires: Number.POSITIVE_INFINITY,
        }),
      );
    }
  }

  revokeGrants(id) {
    // Called only behind the human-session + Origin + CSRF HTTP boundary.
    this.grantEpoch++;
    if (id === 'all') this.grants.clear();
    else if (typeof id === 'string') this.grants.delete(id);
    else fail('Invalid grant ID');
    // Revoking is the ONLY way a durable grant ends, so it has to reach the
    // disk — a revoke that only cleared memory would come back on restart.
    this.persistGrants({ strict: true });
    return { grants: this.listGrants() };
  }
  async decideSession(id, fingerprint, decision, { duration = 'once', scope, session } = {}) {
    if (this.config.approvalMode !== 'session') fail('Session approval is disabled');
    return this.#decideAuthorized(id, fingerprint, decision, { duration, scope, session });
  }
  async #decideAuthorized(
    id,
    fingerprint,
    decision,
    { duration = 'once', scope, session, reserved = false } = {},
  ) {
    if (
      typeof duration !== 'string' ||
      !Object.hasOwn(DURATIONS, duration) ||
      (decision !== 'approve' && duration !== 'once')
    )
      fail('Invalid approval duration');
    // Old cached clients disclosed a narrower grant. Never silently upgrade it.
    // Whichever scope this install uses, the client has to name it: the string
    // it sent is the promise it DISPLAYED, so accepting a different one would
    // approve something other than what the human read.
    const decideCap = capabilityOf(this.get(id)?.action) ?? CAPABILITIES.slack;
    const timedScope = this.timedScope(decideCap);
    if (duration === 'once' ? scope !== undefined : scope !== timedScope)
      fail(
        timedScope === decideCap.readScope
          ? // The wording is Slack's and stays Slack's: an older cached client
            // matches on this string, and the dialog already names the
            // capability, so there is nothing for a capability name to add
            // here except a broken contract.
            'Timed approval covers reading only; re-open muxpad to get the current prompt'
          : 'Explicit full Slack access scope required for timed approval',
      );
    const owner =
      session &&
      this.ownerSessions().find(
        (s) => s.tokenHash === session.tokenHash && s.expires > this.now() && this.sessionLive(s),
      );
    if (
      (duration !== 'once' || this.config.authMode === 'tailnet-peer' || inlineMode(this.config)) &&
      !owner
    )
      fail('Live human session required');
    if (duration !== 'once' && this.activeGrants().length >= 100)
      fail('Too many timed permissions; revoke existing permissions first');
    const r = this.get(id);
    // A WRITE IS `once` OR IT DOES NOT HAPPEN — under `timedGrants: 'read'`.
    // The thing you consent to is the payload, and a grant issued before the
    // payload existed cannot have covered it.
    const rCap = this.capabilityOfRequest(r);
    // THE SAME RULE AT THE DECISION, not only in the offer. The view is a
    // hint to a UI; this is the gate.
    if (duration !== 'once' && !timedOriginTrusted(r.origin, r.originVerified))
      fail(
        `${r.action} can only be approved once from "${r.origin ?? 'unknown'}" — that machine did not prove it asked, so a timed permission would be spendable by anything on this one`,
      );
    if (duration !== 'once' && (rCap.neverTimed ?? []).includes(r.action))
      fail(
        `${r.action} is approved once, with its exact command in front of you — it cannot ride a duration`,
      );
    if (
      duration !== 'once' &&
      this.timedScope(rCap) === rCap.readScope &&
      !rCap.readActions.includes(r.action)
    )
      fail(`${r.action} cannot be approved for a duration — only reading can`);
    if (
      r.teamID !== this.config.teamID ||
      r.state !== (reserved ? 'verifying' : 'pending') ||
      r.expires <= this.now() ||
      (inlineMode(this.config) && r.elapsedExpires <= this.elapsed()) ||
      !['approve', 'reject'].includes(decision) ||
      !equal(this.fingerprint(r), fingerprint)
    )
      fail('Request changed, expired or already consumed');
    // The HTTP boundary has authenticated the human-only cookie + CSRF token.
    // Consume synchronously, before any await, so concurrent decisions cannot race.
    r.state = 'verifying';
    const approvedAt = this.now();
    const approvedElapsed = this.elapsed();
    const elapsedDeadline =
      approvedElapsed + Math.min(DURATIONS[duration], owner ? owner.expires - approvedAt : 0);
    const grantEpoch = this.grantEpoch;
    try {
      this.recordAuthorization({
        id,
        hash: fingerprint,
        decision,
        at: this.now(),
        mode: 'session',
        duration,
        permissionScope: duration === 'once' ? 'exact-request' : this.timedScope(rCap),
        teamID: r.teamID,
      });
      if (decision === 'reject') r.state = 'rejected';
      else {
        const dispatchAt = this.now();
        if (r.expires <= dispatchAt || grantEpoch !== this.grantEpoch)
          fail('Approval expired before dispatch');
        if (
          session &&
          !this.ownerSessions().some(
            (s) =>
              s.tokenHash === session.tokenHash && s.expires > dispatchAt && this.sessionLive(s),
          )
        )
          fail('Human session expired before dispatch');
        if (
          this.config.authMode === 'tailnet-peer' &&
          session &&
          !(await this.ownerAuthorized(owner))
        )
          fail('Permission owner unavailable');
        if (
          r.expires <= this.now() ||
          grantEpoch !== this.grantEpoch ||
          (session && !this.sessionLive(owner))
        )
          fail('Permission changed before dispatch');
        await this.execute(r);
        // ── A DURATION THE OWNER CHOSE AND DID NOT GET ────────────────────
        //
        // A failed first operation never creates a reusable grant, and that
        // is right: a standing permission minted off an operation nobody has
        // seen work is a permission to do something unknown. What was wrong
        // is that it happened SILENTLY.
        //
        // Measured: every msgvault attachment call was failing (a misnamed
        // header, fixed elsewhere) and every calendar call was failing
        // (missing Google scopes). The owner picked "until I revoke" each
        // time, the operation failed, no grant was minted, and nothing said
        // so — so the next identical call asked again. The report was "it
        // keeps asking for permissions even though I pick approved until I
        // revoke", which is exactly what it looked like from outside: a
        // broken dialog rather than a refused operation.
        //
        // The inner `else` below covers the OTHER way a grant can fail to
        // appear (session, expiry, grant limit). This covers the common one.
        if (duration !== 'once' && r.state !== 'complete') {
          r.grantWarning = `The ${duration} permission was NOT created: ${r.action} itself did not succeed, and a lasting permission is only minted off an operation that worked. Fix the error above and choose the duration again.`;
        }
        // Re-check owner lifetime after asynchronous Slack execution: logout
        // or expiry while it was in flight must prevent permission activation.
        if (r.state === 'complete' && duration !== 'once') {
          const authorized =
            this.config.authMode !== 'tailnet-peer' || (await this.ownerAuthorized(owner));
          const liveOwner = this.ownerSessions().find(
            (s) => s.tokenHash === owner.tokenHash && s.expires > this.now(),
          );
          if (
            liveOwner &&
            authorized &&
            this.sessionLive(liveOwner) &&
            r.teamID === this.config.teamID &&
            grantEpoch === this.grantEpoch &&
            approvedAt + DURATIONS[duration] > this.now() &&
            elapsedDeadline > this.elapsed() &&
            this.activeGrants().length < 100
          ) {
            const durable = duration === 'until-revoked';
            const grant = {
              id: randomUUID(),
              scope: this.grantScope(r),
              action:
                this.timedScope(rCap) === rCap.readScope ? `${rCap.id}.read-all` : `${rCap.id}.all`,
              // The never-timed verbs are stripped from the list a grant
              // advertises, so the dialog cannot promise what the gate refuses.
              actions: (this.timedScope(rCap) === rCap.readScope
                ? rCap.readActions
                : rCap.actions
              ).filter((a) => !(rCap.neverTimed ?? []).includes(a)),
              permissionScope: this.timedScope(rCap),
              origin: r.origin ?? 'unknown',
              teamID: r.teamID,
              // A DURABLE GRANT IS NOT CLAMPED TO THE SESSION, because the
              // session is exactly what a restart ends. It keeps the
              // credential instead — see `activeGrants`.
              expires: durable
                ? Number.POSITIVE_INFINITY
                : Math.min(approvedAt + DURATIONS[duration], liveOwner.expires),
              owner: liveOwner.tokenHash,
              elapsedExpires: durable ? Number.POSITIVE_INFINITY : elapsedDeadline,
              ...(durable ? { durable: true, credential: this.credentialId(), approvedAt } : {}),
            };
            // Volatile: restart, logout, expiry or explicit revocation ends it.
            for (const g of this.activeGrants())
              if (g.scope === grant.scope && g.owner === grant.owner) this.grants.delete(g.id);
            this.grants.set(grant.id, Object.freeze(grant));
            if (durable) this.persistGrants();
            r.grantID = grant.id;
            // AND THE ONES ALREADY WAITING. See sweepPending: without this a
            // request minted a moment before the grant keeps its dialog for
            // ever, which is what "why does it keep asking me?" was.
            await this.sweepPending(grant);
          } else
            r.grantWarning =
              'Action completed; no timed permission was created because the session, permission state, expiry or grant limit changed';
        }
      }
    } catch {
      r.state = 'failed';
      r.error = 'Approval failed; no automatic retry';
    }
    return this.view(id);
  }
  async options(id, decision) {
    if (inlineMode(this.config)) fail('Use in-chat passkey approval');
    if (this.config.approvalMode === 'session')
      fail('Passkey approval is disabled in session mode');
    const r = this.get(id);
    if (r.state !== 'pending' || !['approve', 'reject'].includes(decision))
      fail('Request is not pending');
    const challenge = digest(
      JSON.stringify({
        id,
        action: r.action,
        teamID: r.teamID,
        payload: r.payload,
        nonce: r.nonce,
        expires: r.expires,
        decision,
      }),
    );
    // Decision is part of the signed challenge. Asking for another option invalidates the first.
    r.challenge = challenge;
    r.decision = decision;
    return this.webauthn.generateAuthenticationOptions({
      rpID: this.config.rpID,
      challenge: Buffer.from(challenge, 'base64url'),
      allowCredentials: [{ id: this.state.credential.id }],
      userVerification: 'required',
    });
  }
  async decide(id, response) {
    if (inlineMode(this.config)) fail('Use in-chat passkey approval');
    if (this.config.approvalMode === 'session')
      fail('Passkey approval is disabled in session mode');
    const r = this.get(id);
    if (r.state !== 'pending' || !r.challenge) fail('Request is not pending');
    const challenge = r.challenge;
    const decision = r.decision;
    r.state = 'verifying';
    try {
      const c = this.state.credential;
      if (response?.id !== c.id) fail('Unknown passkey');
      const verified = await this.webauthn.verifyAuthenticationResponse({
        response,
        expectedChallenge: challenge,
        expectedOrigin: this.config.origin,
        expectedRPID: this.config.rpID,
        credential: { ...c, publicKey: Buffer.from(c.publicKey, 'base64url') },
        requireUserVerification: true,
      });
      if (!verified.verified || r.expires <= this.now()) fail('Verification failed or expired');
      c.counter = verified.authenticationInfo.newCounter;
      // Persist the authenticator counter and consumed action BEFORE making an external call.
      this.state.lastDecision = { id, hash: challenge, decision, at: this.now() };
      this.save(this.state);
      if (decision === 'reject') r.state = 'rejected';
      else await this.execute(r);
    } catch {
      // No retries after an uncertain write, and invalid assertions cannot execute.
      r.state = 'failed';
      r.error = 'Approval failed; no automatic retry';
    }
    return this.view(id);
  }
  async execute(r) {
    if (r.dispatchStarted || !['pending', 'verifying'].includes(r.state))
      fail('Request dispatch already consumed');
    Object.defineProperty(r, 'dispatchStarted', { value: true });
    r.state = 'executing';
    try {
      // Recheck protected policy at dispatch, after any asynchronous audit work.
      if (
        r.teamID !== this.config.teamID ||
        !(capabilityOf(r.action)?.actions ?? []).includes(r.action) ||
        (inlineMode(this.config) && r.elapsedExpires <= this.elapsed())
      )
        fail('Team/action policy changed');
      if (
        this.config.channels?.length &&
        capabilityOf(r.action)?.id === 'slack' &&
        (['slack.search', 'slack.dm'].includes(r.action) ||
          (r.payload.channel && !this.config.channels.includes(r.payload.channel)))
      )
        fail('Channel policy changed');
      if (
        r.action === 'slack.edit' &&
        !(this.state.agentMessages || []).some(
          (m) => m.channel === r.payload.channel && m.ts === r.payload.ts,
        )
      )
        fail('Message outside muxpad edit policy');
      r.result =
        capabilityOf(r.action)?.id === 'msgvault'
          ? await this.msgvault(r.action, r.payload)
          : await this.slack(r.action, r.payload, this.uploads.get(r.id));
      if (
        r.action === 'slack.post' &&
        typeof r.result?.channel === 'string' &&
        typeof r.result?.ts === 'string'
      ) {
        const next = {
          ...this.state,
          agentMessages: [
            ...(this.state.agentMessages || []).slice(-499),
            { channel: r.result.channel, ts: r.result.ts },
          ],
        };
        this.save(next);
        Object.assign(this.state, next);
      }
      r.state = 'complete';
    } catch (error) {
      r.state = 'failed';
      // NAME THE SYSTEM THAT FAILED. This said "Slack request failed;
      // inspect Slack before retrying" for an archive read — which sends
      // somebody to look at the wrong thing, and hid the real cause behind
      // a sanitiser built for Slack's error codes.
      const cap = capabilityOf(r.action);
      if (cap && cap.id !== 'slack') {
        // Not run through the Slack sanitiser: these messages are msgvault's
        // own refusals and a local path at worst. The grant is never in them
        // — it is passed as a file.
        // …AND SAY WHAT ITS ONE-WORD REFUSALS MEAN. `draft_disabled` on its own
        // sent two people looking in the wrong place; see
        // explainMsgvaultError. 400, because the sentence is the useful part
        // and truncating it mid-explanation is how it stopped being useful.
        const raw = String(error?.message ?? error);
        const said = cap.id === 'msgvault' ? explainMsgvaultError(r.action, raw) : raw;
        r.error = `${cap.label} request failed: ${said.slice(0, 400)}`;
      } else {
        const code = safeSlackErrorCode(error);
        r.error = code
          ? `Slack request failed (${code}); inspect Slack before retrying`
          : // NOT "inspect Slack": the two ways to land here are a code muxpad
            // does not pass through, and muxpad rejecting the shape of Slack's
            // reply — and in the second there is nothing in Slack to find. The
            // code itself is in the broker's log, which the owner can read and
            // an agent cannot.
            'Slack request failed for a reason muxpad does not pass through; the code is in the broker log. Do not retry blindly.';
      }
    } finally {
      this.uploads.delete(r.id);
    }
  }
}
