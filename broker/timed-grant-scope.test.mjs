import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { Broker } from './core.mjs';
import { HumanSessions, SESSION_COOKIE } from './human-session.mjs';

/**
 * TWO THINGS A TIMED APPROVAL NOW CARRIES: a verb class, and an origin.
 *
 * What shipped: approving "Slack for a day" minted a grant over all eleven
 * actions for the whole team, recording nothing about who had asked. So the
 * owner's own worry — "I don't want to approve slack for a day and discover my
 * personal chats have been using slack" — was exactly right, and so was the
 * second half of it that nobody had said out loud: a day of READING also
 * bought a day of POSTING.
 *
 * `timedGrants: 'read'` fixes the first. The origin in the grant's scope fixes
 * the second, and it fixes it in BOTH modes, because matching is scope
 * equality — a request from another machine simply does not find the grant and
 * goes to the human instead.
 *
 * The mode DEFAULTS to what shipped. A security change that arrives silently
 * with an upgrade is one nobody reviewed.
 *
 * ── AND THE ORIGIN HALF IS WEAKER THAN IT READS ──────────────────────────
 * A review put it plainly: `origin` is a string the caller chooses, on an
 * endpoint with no caller authentication, and every request reaches the
 * broker from the same machine as the agents it restrains. So a grant bound
 * to `trayo` was spendable by anything on the mini willing to say `trayo`.
 *
 * The scope still carries the origin — that part is real and keeps one
 * machine's grant from being found by another's request. What changed is that
 * a DURATION is now only offered to an origin whose claim adds nothing
 * (`local`, where the request demonstrably came from). Everything else is
 * approve-once. Hence `local` throughout this file: these cases are about
 * what a scope COVERS, and a remote origin can no longer get one at all.
 */

const secret = 'a-long-random-test-only-pairing-secret-12345';

function fixture({ timedGrants } = {}) {
  const now = 1000;
  const elapsed = 0;
  const state = {};
  const calls = [];
  const config = {
    origin: 'https://approve.example.test',
    rpID: 'approve.example.test',
    teamID: 'T123',
    muxpadURL: 'https://muxpad.example.test/',
    approvalMode: 'session',
    bootstrapHash: createHash('sha256').update(secret).digest('base64url'),
    ...(timedGrants ? { timedGrants } : {}),
  };
  const save = () => {};
  const sessions = new HumanSessions({ config, state, save, now: () => now });
  const broker = new Broker({
    // UNSCOPED, INJECTED. The broker reads the host policy itself now, and a
    // test that fell through to the real /Library/muxpad/connectors.json would
    // pass or fail on the state of the machine it runs on.
    hostPolicy: () => ({ enforce: false, allow: {} }),
    config,
    state,
    save,
    now: () => now,
    elapsed: () => elapsed,
    slack: async (a, p) => {
      calls.push([a, p]);
      return { channel: 'C123', ts: '1.2' };
    },
  });
  const pair = () => {
    const result = sessions.pair(secret);
    const cookie = `${SESSION_COOKIE}=${result.token}`;
    sessions.authenticate(cookie);
    return state.humanSessions[0];
  };
  return { broker, state, calls, pair, config };
}

const ask = (f, action, origin) =>
  f.broker.create({
    action,
    payload: action === 'slack.post' ? { ref: 'C123', text: 'hi' } : { ref: 'C123' },
    ...(origin ? { origin } : {}),
  });

/** Approve `r` for a duration, naming the scope this install uses. */
const approveFor = (f, r, duration, session, scope) =>
  f.broker.decideSession(r.id, r.fingerprint, 'approve', { duration, scope, session });

test('by default nothing changes: a timed grant still covers every action', async () => {
  const f = fixture();
  const session = f.pair();
  const r = await ask(f, 'slack.post', 'local');
  const out = await approveFor(f, r, '10m', session, 'slack-team-all-v2');
  assert.equal(out.state, 'complete');
  assert.deepEqual(f.broker.listGrants()[0].permissionScope, 'slack-team-all-v2');
});

test('under timedGrants:read a WRITE cannot be approved for a duration at all', async () => {
  const f = fixture({ timedGrants: 'read' });
  const session = f.pair();
  const r = await ask(f, 'slack.post', 'local');
  await assert.rejects(
    approveFor(f, r, '1d', session, 'slack-team-read-v1'),
    /slack\.post cannot be approved for a duration/,
  );
  // …and it is still approvable once, which is the whole point: you see the
  // message, and then it is sent.
  assert.equal((await f.broker.decideSession(r.id, r.fingerprint, 'approve')).state, 'complete');
});

test('under timedGrants:read the grant covers the five read verbs and no others', async () => {
  const f = fixture({ timedGrants: 'read' });
  const session = f.pair();
  const r = await ask(f, 'slack.read', 'local');
  await approveFor(f, r, '1h', session, 'slack-team-read-v1');
  const grant = f.broker.listGrants()[0];
  // `slack.dm` is NOT here. It notifies nobody, which is why it was briefly
  // added — but a `D…` handle is unreachable any other way under a read
  // grant, so including it made `users` → `dm` → `read` an unattended path to
  // the owner's private one-to-one history. See capabilities.mjs.
  assert.deepEqual([...grant.actions].sort(), [
    'slack.channels',
    'slack.read',
    'slack.search',
    'slack.thread',
    'slack.users',
  ]);
  for (const write of ['slack.post', 'slack.dm', 'slack.react', 'slack.edit', 'slack.upload'])
    assert.ok(!grant.actions.includes(write), `${write} must not be in a timed grant`);
});

test('a client that names the OLD scope is refused, not quietly narrowed', async () => {
  // The string it sent is the promise it DISPLAYED. Accepting a different one
  // would approve something other than what the human read.
  const f = fixture({ timedGrants: 'read' });
  const session = f.pair();
  const r = await ask(f, 'slack.read', 'local');
  await assert.rejects(
    approveFor(f, r, '10m', session, 'slack-team-all-v2'),
    /Timed approval covers reading only/,
  );
});

test('a timed grant is spendable only by the machine it was approved for', async () => {
  const f = fixture({ timedGrants: 'read' });
  const session = f.pair();
  const approved = await ask(f, 'slack.read', 'local');
  await approveFor(f, approved, '1h', session, 'slack-team-read-v1');
  assert.equal(f.calls.length, 1);

  // Same machine: dispatched without asking again.
  const same = await ask(f, 'slack.read', 'local');
  assert.notEqual(f.broker.view(same.id).state, 'pending');
  assert.equal(f.calls.length, 2);

  // ANOTHER machine: the grant does not match, so it goes to the human. This
  // is the owner's exact worry — a day approved for the work VM must not be
  // spendable by a personal chat.
  // Minted by `local`, requested by another machine: the scope does not
  // match, so it goes to the human. That half of the binding is real — it is
  // scope equality, not a claim about who is calling.
  const elsewhere = await ask(f, 'slack.read', 'trayo');
  assert.equal(f.broker.view(elsewhere.id).state, 'pending');
  assert.equal(f.calls.length, 2);
});

test('a request with no origin never rides a grant minted for a named one', async () => {
  // Fail-closed for an older muxpad that does not send an origin: it gets
  // per-request approval rather than inheriting somebody else's day.
  const f = fixture({ timedGrants: 'read' });
  const session = f.pair();
  const approved = await ask(f, 'slack.read', 'local');
  await approveFor(f, approved, '1h', session, 'slack-team-read-v1');
  const anonymous = await ask(f, 'slack.read');
  assert.equal(f.broker.view(anonymous.id).state, 'pending');
});

test('the origin is recorded on the request, so the prompt can show it', async () => {
  const f = fixture();
  f.pair(); // a request needs a paired human before it can be created at all
  const r = await ask(f, 'slack.post', 'local');
  assert.equal(f.broker.view(r.id).origin, 'local');
  // A junk origin is not trusted into the record; it becomes `unknown`, which
  // matches no named grant.
  const bad = await ask(f, 'slack.post', '../../etc/passwd');
  assert.equal(f.broker.view(bad.id).origin, 'unknown');
});

test('origin binding holds in the DEFAULT mode too', async () => {
  // The narrowing is opt-in; the binding is not, because it costs nothing and
  // an install that has not flipped the switch still should not spend one
  // machine's day on another's request.
  const f = fixture();
  const session = f.pair();
  const approved = await ask(f, 'slack.read', 'local');
  await approveFor(f, approved, '1h', session, 'slack-team-all-v2');
  const elsewhere = await ask(f, 'slack.read', 'trayo');
  assert.equal(f.broker.view(elsewhere.id).state, 'pending');
});

test('the fingerprint moves with the origin, so a displayed one cannot be swapped', () => {
  // The decision is taken against the fingerprint. If the origin were only in
  // the VIEW, a relay could show you "trayo", collect the approval, and have
  // it apply to a request from somewhere else — and the grant it mints is
  // scoped by exactly this field.
  const f = fixture();
  const base = {
    id: 'same-id',
    action: 'slack.read',
    teamID: 'T123',
    payload: { ref: 'C123' },
    expires: 9_999,
    nonce: 'same-nonce',
  };
  const a = f.broker.fingerprint({ ...base, origin: 'local' });
  const b = f.broker.fingerprint({ ...base, origin: 'trayo' });
  assert.notEqual(a, b);
  // …and an absent origin is not the same as any named one.
  assert.notEqual(f.broker.fingerprint(base), a);
  // Identical inputs still agree, or nothing could be approved at all.
  assert.equal(a, f.broker.fingerprint({ ...base, origin: 'local' }));
});

test('a remote origin cannot hold a timed grant at all', async () => {
  // The binding was doing work the broker could not back. Rather than keep
  // describing it as a guarantee, the broker refuses the thing that depended
  // on it: a lasting permission for a machine it cannot identify.
  const f = fixture();
  const session = f.pair();
  const r = await ask(f, 'slack.read', 'trayo');
  assert.equal(r.timedAllowed, false);
  assert.match(r.timedRefusedReason, /approve-once only/);
  await assert.rejects(
    approveFor(f, r, '10m', session, 'slack-team-all-v2'),
    /can only be approved once from "trayo"/,
  );
  // …and it is still approvable ONCE, which is the whole point: you see the
  // action, and then it happens.
  assert.equal((await f.broker.decideSession(r.id, r.fingerprint, 'approve')).state, 'complete');
});

test('an unnamed origin is treated as unverifiable, not as local', async () => {
  const f = fixture();
  const session = f.pair();
  const r = await f.broker.create({ action: 'slack.read', payload: { ref: 'C123' } });
  assert.equal(r.timedAllowed, false);
  await assert.rejects(
    approveFor(f, r, '1h', session, 'slack-team-all-v2'),
    /can only be approved once from "unknown"/,
  );
});

/**
 * ── THE QUEUE A NEW GRANT CLEARS, AND THE ONE IT MUST NOT ─────────────────
 *
 * A grant used to be consulted exactly once per request, as it was minted. An
 * agent that fired several Slack calls in one turn therefore produced several
 * pending requests before any grant existed, and approving one left the rest
 * each demanding their own dialog — reported as "why does it keep asking me?"
 * with a permission on screen that said all agents could do this until
 * revoked.
 *
 * Sweeping them is what the grant already means: every one of them would have
 * dispatched without a dialog had it arrived a second later. What must NOT
 * widen is who the grant speaks for — so the sweep asks `grantCovers`, the
 * same predicate the mint path uses, and applies the same origin rule.
 */
test('a new grant dispatches the requests that were already waiting', async () => {
  const f = fixture();
  const session = f.pair();
  const queued = await ask(f, 'slack.read', 'local');
  const asked = await ask(f, 'slack.post', 'local');
  assert.equal(f.broker.get(queued.id).state, 'pending');
  assert.equal((await approveFor(f, asked, '1h', session, 'slack-team-all-v2')).state, 'complete');
  assert.equal(f.broker.get(queued.id).state, 'complete');
});

test('…but NOT one from a DIFFERENT machine: the scope binds the origin', async () => {
  // A grant's scope is {teamID, origin, permissionScope}, so a request from
  // another machine is not covered and the sweep cannot reach it. Stated as
  // what it is: this passes on scope equality, NOT on the origin-proof check
  // inside the sweep — removing that line leaves this test green, which is
  // how it was found to be claiming more than it proved. The proof check is
  // pinned by its own source test below, following the convention in
  // passkey-approval.test.mjs for exactly this reason.
  const f = fixture();
  const session = f.pair();
  const elsewhere = await ask(f, 'slack.read', 'trayo');
  const asked = await ask(f, 'slack.post', 'local');
  assert.equal((await approveFor(f, asked, '1h', session, 'slack-team-all-v2')).state, 'complete');
  assert.equal(f.broker.get(elsewhere.id).state, 'pending');
});

test('the sweep hands timedOriginTrusted the PROOF, not just the label', async () => {
  // A behavioural test cannot reach this: `originVerified` is stamped
  // non-configurable at creation, so a fixture cannot forge a verified remote
  // request. What CAN be pinned is the shape of the call, which is where this
  // family of bug has landed twice — `timedOriginTrusted(origin, proven)`
  // returns `proven === true` for anything non-local, so passing ONE argument
  // answers false for every remote host forever, and passing the label alone
  // would answer TRUE for a machine that merely claims a name.
  const src = await readFile(new URL('./core.mjs', import.meta.url), 'utf8');
  const sweep = src.slice(src.indexOf('async sweepPending('));
  const body = sweep.slice(0, sweep.indexOf('\n  }'));
  const calls = [...body.matchAll(/timedOriginTrusted\(([^)]*)\)/g)].map((m) => m[1].trim());
  assert.deepEqual(calls, ['r.origin, r.originVerified']);
});

test('a queued WRITE is NEVER swept, at any setting — the payload was never seen', async () => {
  // THE FINDING THAT NARROWED THIS. The default install does not set
  // `timedGrants: 'read'`, so the timed scope is the FULL scope and the sweep
  // covered writes: a `slack.post` the owner had seen and deliberately left to
  // expire was dispatched the moment they approved `slack.channels` in another
  // chat. What you consent to for a write is the PAYLOAD, and a grant issued
  // before the payload existed cannot have covered it.
  const f = fixture();
  const session = f.pair();
  const queuedWrite = await ask(f, 'slack.post', 'local');
  const read = await ask(f, 'slack.channels', 'local');
  assert.equal((await approveFor(f, read, '1h', session, 'slack-team-all-v2')).state, 'complete');
  assert.equal(f.broker.get(queuedWrite.id).state, 'pending');
});

test('…and opening a DM is not a read either, so it cannot be swept', async () => {
  // `slack.dm` was briefly in `readActions`, on the grounds that it notifies
  // nobody. A `D…` handle is not reachable any other way under a read grant,
  // so that turned `slack.users` → `slack.dm` → `slack.read` into an
  // unattended path to the owner's private one-to-one history.
  const f = fixture();
  const session = f.pair();
  const dm = await f.broker.create({
    origin: 'local',
    action: 'slack.dm',
    payload: { user: 'U01ABCDEF' },
  });
  const read = await ask(f, 'slack.read', 'local');
  assert.equal((await approveFor(f, read, '1h', session, 'slack-team-all-v2')).state, 'complete');
  assert.equal(f.broker.get(dm.id).state, 'pending');
});

test('under timedGrants:read a queued WRITE is not swept in by a read grant', async () => {
  // The read grant covers the read set and nothing else, at mint time and in
  // the sweep alike: a write dispatched off a permission somebody approved
  // for reading is the silent failure the whole scope split exists to stop.
  const f = fixture({ timedGrants: 'read' });
  const session = f.pair();
  const write = await ask(f, 'slack.post', 'local');
  const read = await ask(f, 'slack.read', 'local');
  assert.equal((await approveFor(f, read, '1h', session, 'slack-team-read-v1')).state, 'complete');
  assert.equal(f.broker.get(write.id).state, 'pending');
});
