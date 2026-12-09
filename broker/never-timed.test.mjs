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

/**
 * ── THE FRONT DOOR, WHICH THE ARGV FIX LEFT OPEN ────────────────────────
 *
 * The tests above cover `msgvault.run`, where a calendar deletion is reached
 * by ARGV. `msgvault.calendar-delete` reaches the same place with no argv at
 * all, and it was still timed: with no `timedGrants` in the config the timed
 * scope is the full scope, so approving one SEARCH for an hour authorised
 * deleting an event from the owner's real calendar for the life of the grant.
 *
 * These need no msgvault binary — a calendar verb's payload is validated by
 * shape, not by asking the installed tool what flags it takes — so unlike
 * their neighbours they run everywhere, CI included.
 */
for (const verb of ['calendar-create', 'calendar-update', 'calendar-delete']) {
  test(`a timed grant cannot spend msgvault.${verb}`, async () => {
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
    assert.ok(
      !broker.listGrants()[0].actions.includes(`msgvault.${verb}`),
      'the grant advertises a calendar write',
    );
    const write = await broker.create({
      action: `msgvault.${verb}`,
      origin: 'local',
      payload: {
        // NAMED BY THE CALLER, which is the point: an agent does not need a
        // `defaultCalendar` to be configured — `resolveCalendarAccount`
        // accepts an account the payload supplies, and the owner's address
        // is not a secret from his own agents.
        account: 'owner@example.com',
        calendar: 'primary',
        event: 'evt-1',
        summary: 's',
        start: '2026-01-01T10:00:00Z',
        end: '2026-01-01T11:00:00Z',
        tz: 'America/Los_Angeles',
      },
    });
    assert.equal(write.state, 'pending', 'dispatched with no dialog');
    assert.deepEqual(
      executed.map((e) => e.a),
      ['msgvault.search'],
    );
  });
}

test('…but the calendar READS keep their duration', async () => {
  // Asking what is in the calendar is the thing a standing approval is for.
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
  const read = await broker.create({
    action: 'msgvault.calendar-freebusy',
    origin: 'local',
    payload: {
      account: 'owner@example.com',
      start: '2026-01-01T10:00:00Z',
      end: '2026-01-01T11:00:00Z',
      tz: 'America/Los_Angeles',
    },
  });
  assert.equal(read.state, 'complete', 'a calendar read should ride the grant');
  assert.deepEqual(
    executed.map((e) => e.a),
    ['msgvault.search', 'msgvault.calendar-freebusy'],
  );
});
