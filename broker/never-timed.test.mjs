import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import test from 'node:test';
import { Broker } from './core.mjs';

/**
 * ── FREE-FORM ARGV IS APPROVED ONCE, AND SOMETHING ENFORCES IT NOW ────────
 *
 * `msgvault.run` takes an argv: what it does is not known until the payload
 * exists, so there is nothing an earlier approval could have covered. Three
 * comments said so. Nothing checked it.
 *
 * Reproduced by an adversarial review and confirmed here before the fix:
 * approve ONE `msgvault.search` for an hour, and the minted grant carried
 * `msgvault.run`, so `msgvault.run { args: ['calendar','delete',…] }`
 * dispatched with no dialog. `argvIsRead()` — the function that would have
 * decided it — had zero production callers.
 */
const policy = () => ({ enforce: false, allow: Object.create(null) });
/**
 * CREATING AN `msgvault.run` REQUEST NEEDS THE INSTALLED BINARY.
 *
 * Its payload IS the argv, and reviewing one means asking the real msgvault
 * what flags each command takes. With no msgvault on the machine every review
 * answers "msgvault has no command calendar" — correctly — and `create`
 * throws before this file's subject is reached. CI has no msgvault, so the
 * halves below that mint one are gated, exactly as msgvault.test.mjs and
 * msgvault-argv.test.mjs already gate theirs. The half that holds everywhere
 * — a grant must not ADVERTISE the verb — is asserted unconditionally.
 */
const ARGV_REVIEWABLE = existsSync('/usr/local/libexec/msgvault/msgvault');
const fixture = () => {
  const session = { tokenHash: 'h', csrf: 'c', expires: Date.now() + 3_600_000 };
  const executed = [];
  const broker = new Broker({
    config: { teamID: 'T1', approvalMode: 'session', origin: 'https://a.test' },
    state: { humanPaired: true, humanSessions: [session] },
    save: () => {},
    slack: async () => ({ ok: true }),
    msgvault: async (a, p) => {
      executed.push({ a, p });
      return { ok: true };
    },
    hostPolicy: policy,
  });
  return { broker, session, executed };
};

test('a timed grant does not carry msgvault.run, and cannot spend it', async (t) => {
  const { broker, session, executed } = fixture();
  const search = await broker.create({
    action: 'msgvault.search',
    origin: 'local',
    payload: { query: 'x' },
  });
  const out = await broker.decideSession(search.id, search.fingerprint, 'approve', {
    duration: '1h',
    scope: search.timedScope,
    session,
  });
  assert.equal(out.state, 'complete');
  assert.ok(!broker.listGrants()[0].actions.includes('msgvault.run'), 'grant advertises it');

  if (!ARGV_REVIEWABLE) {
    t.diagnostic('msgvault not installed: the SPEND half needs a reviewable argv');
    return;
  }
  const run = await broker.create({
    action: 'msgvault.run',
    origin: 'local',
    payload: { args: ['calendar', 'delete', 'primary', 'evt-1'] },
  });
  assert.equal(run.state, 'pending', 'dispatched without a dialog');
  assert.deepEqual(
    executed.map((e) => e.a),
    ['msgvault.search'],
  );
});

test('and it cannot be APPROVED for a duration either', async (t) => {
  // The offer and the gate have to agree, or the dialog promises something
  // the broker then refuses.
  if (!ARGV_REVIEWABLE) {
    t.diagnostic('msgvault not installed: minting an msgvault.run needs a reviewable argv');
    return;
  }
  const { broker, session } = fixture();
  const run = await broker.create({
    action: 'msgvault.run',
    origin: 'local',
    payload: { args: ['search', '--', 'q'] },
  });
  assert.equal(broker.view(run.id).timedAllowed, false, 'dialog still offers a duration');
  await assert.rejects(
    broker.decideSession(run.id, run.fingerprint, 'approve', {
      duration: '1h',
      scope: run.timedScope,
      session,
    }),
    /approved once|cannot ride a duration|duration/,
  );
});

test('…while the curated verbs are unaffected', async () => {
  // The point is not "msgvault is approve-once": a described verb whose
  // effect is fixed still rides a grant.
  const { broker, session, executed } = fixture();
  const first = await broker.create({
    action: 'msgvault.search',
    origin: 'local',
    payload: { query: 'a' },
  });
  await broker.decideSession(first.id, first.fingerprint, 'approve', {
    duration: '1h',
    scope: first.timedScope,
    session,
  });
  const second = await broker.create({
    action: 'msgvault.show-message',
    origin: 'local',
    payload: { id: '123' },
  });
  assert.equal(second.state, 'complete');
  assert.equal(executed.length, 2);
});
