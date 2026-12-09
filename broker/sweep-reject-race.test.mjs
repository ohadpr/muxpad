import assert from 'node:assert/strict';
import test from 'node:test';
import { Broker } from './core.mjs';
import { reviewArgv } from './msgvault-argv.mjs';

const ALLOW_ALL_POLICY = () => ({ enforce: false, allow: Object.create(null) });

function makeSessionBroker({
  now = () => 1_700_000_000_000,
  elapsed = () => 10_000,
  config = {},
  state = {},
  slack = async (action, payload) => ({ ok: true, action, payload }),
  msgvault = async (action, payload) => ({ ok: true, action, payload }),
  ownerAuthorized,
} = {}) {
  const session = {
    tokenHash: 'owner-hash-1',
    csrf: 'csrf-1',
    expires: now() + 3_600_000,
  };
  const st = {
    humanPaired: true,
    humanSessions: [session],
    ...state,
  };
  const broker = new Broker({
    config: {
      teamID: 'T123',
      approvalMode: 'session',
      origin: 'https://approve.example.com',
      ...config,
    },
    state: st,
    save: () => {},
    slack,
    msgvault,
    hostPolicy: ALLOW_ALL_POLICY,
    now,
    elapsed,
    ...(ownerAuthorized ? { ownerAuthorized } : {}),
  });
  return { broker, session, state: st };
}

/**
 * ── THE SWEEP AND A HUMAN DECIDING AT THE SAME MOMENT ─────────────────────
 *
 * `sweepPending` dispatches the pending requests a new grant covers. It must
 * CONSUME each one before any await, exactly as the mint path does, or a human
 * decision arriving mid-flight races it.
 *
 * It was written the other way round: the tailnet-peer check was awaited
 * first, leaving the request `pending` throughout. An adversarial review
 * reproduced the consequence — while the sweep was suspended on
 * `ownerAuthorized`, a human REJECTED the request; the reject succeeded and
 * set `rejected`; then the sweep overwrote it and sent the thing anyway,
 * writing a second, contradicting `approve` into the audit beside the reject.
 *
 * The comment claiming this could not happen sat two lines below the await
 * that made it happen.
 */
test('a human reject during the sweep cannot be overwritten and sent', async () => {
  const executed = [];
  let authCalls = 0;
  let release;
  let paused;
  const pausedPromise = new Promise((r) => {
    paused = r;
  });
  const { broker, session } = makeSessionBroker({
    config: { authMode: 'tailnet-peer' },
    slack: async (action, payload) => {
      executed.push({ action, payload });
      return { ok: true };
    },
    ownerAuthorized: async () => {
      authCalls++;
      // 1 and 2 belong to r1's own approval; 3 is the sweep reaching r2.
      if (authCalls === 3) {
        paused();
        return await new Promise((r) => {
          release = r;
        });
      }
      return true;
    },
  });

  const r1 = await broker.create({ action: 'slack.channels', origin: 'local', payload: {} });
  const r2 = await broker.create({
    action: 'slack.read',
    origin: 'local',
    payload: { ref: 'C12345' },
  });
  const approving = broker.decideSession(r1.id, r1.fingerprint, 'approve', {
    duration: '1h',
    scope: r1.timedScope,
    session,
  });
  await pausedPromise;

  // THE SWEEP GOT THERE FIRST, so the human's decision is REFUSED rather than
  // silently overwritten. Losing a race cleanly is the point: the request was
  // already consumed under a grant this same human had just minted.
  await assert.rejects(
    broker.decideSession(r2.id, r2.fingerprint, 'reject', { session }),
    /already consumed|changed/,
  );
  release(true);
  await approving;

  const after = broker.view(r2.id);
  assert.notEqual(after.state, 'rejected', 'must not report rejected AND have executed');
  assert.equal(after.state, 'complete');
  // One decision for r2, never a reject and an approve for the same request.
  assert.equal(executed.filter((e) => e.action === 'slack.read').length, 1);
});

test('…and a reject that lands BEFORE the sweep reaches it is honoured', async () => {
  // The other side of the same ordering: nothing here consumed r2, so the
  // human's decision stands and the sweep must skip it (`state !== pending`).
  const executed = [];
  const { broker, session } = makeSessionBroker({
    slack: async (action, payload) => {
      executed.push({ action, payload });
      return { ok: true };
    },
  });
  const r1 = await broker.create({ action: 'slack.channels', origin: 'local', payload: {} });
  const r2 = await broker.create({
    action: 'slack.read',
    origin: 'local',
    payload: { ref: 'C12345' },
  });
  assert.equal(
    (await broker.decideSession(r2.id, r2.fingerprint, 'reject', { session })).state,
    'rejected',
  );
  await broker.decideSession(r1.id, r1.fingerprint, 'approve', {
    duration: '1h',
    scope: r1.timedScope,
    session,
  });
  assert.equal(broker.view(r2.id).state, 'rejected');
  assert.equal(executed.filter((e) => e.action === 'slack.read').length, 0);
});
