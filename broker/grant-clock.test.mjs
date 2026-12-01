import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { Broker } from './core.mjs';

/**
 * A GRANT MUST NOT DIE BECAUSE THE WALL CLOCK WAS CORRECTED.
 *
 * "when i approve and say '1hr' i dont want to see any more approval
 * requests." It kept asking, and this is one reason why.
 *
 * `now()` wrapped BOTH clocks in a tamper guard: if either the wall clock or
 * the monotonic counter appeared to step backwards, every grant in the map was
 * cleared and the epoch bumped. The intent is right — a grant must not be
 * extended by winding the clock back — but for the WALL clock it is protecting
 * something that is already protected, and the protection is not free.
 *
 * Every grant carries two deadlines, and `activeGrants` enforces BOTH:
 *
 *     grant.expires       <= now()        -> dead   (wall)
 *     grant.elapsedExpires <= elapsed()   -> dead   (monotonic)
 *
 * `elapsed` is `process.hrtime.bigint()`, which cannot go backwards. So
 * winding the wall clock back cannot buy a single extra second of a grant —
 * the monotonic deadline still ends it on time. The wholesale clear bought no
 * safety and cost every standing approval on the machine, on any backwards
 * step at all: an NTP slew, a sleep/wake, a manual time change. One backwards
 * millisecond, and "approve for 1 hour" was over.
 *
 * The monotonic half is kept. A counter that cannot go backwards going
 * backwards is genuinely anomalous, and there is no second deadline guarding
 * that direction.
 */
const base = {
  hostPolicy: () => ({ enforce: false, allow: {} }),
  config: {
    origin: 'https://broker.test',
    rpID: 'broker.test',
    bootstrapHash: createHash('sha256').update('s'.repeat(40)).digest('base64url'),
  },
  state: {},
  save: () => {},
  slack: async () => ({}),
};

/** A grant shaped like the real ones, parked straight in the map. */
const park = (broker, id = 'g1') =>
  broker.grants.set(
    id,
    Object.freeze({ id, scope: 's', owner: 'o', expires: 1e15, elapsedExpires: 1e15 }),
  );

test('an hour stays an hour when the wall clock steps BACKWARDS', () => {
  let wall = 1_000_000;
  let mono = 1000;
  const broker = new Broker({ ...base, now: () => wall, elapsed: () => mono });
  park(broker);

  // NTP nudges the clock back a millisecond. Nothing about the grant changed.
  wall -= 1;
  mono += 5;
  broker.now();

  assert.equal(broker.grants.size, 1, 'the grant survived an ordinary clock correction');
  assert.equal(broker.grantEpoch, 0, 'and nothing was invalidated');
});

test('…even for a big backwards jump, because the monotonic deadline still holds', () => {
  let wall = 1_000_000;
  let mono = 1000;
  const broker = new Broker({ ...base, now: () => wall, elapsed: () => mono });
  park(broker);

  wall -= 86_400_000; // a day backwards
  mono += 10;
  broker.now();

  assert.equal(broker.grants.size, 1);
});

test('but a backwards MONOTONIC counter still clears everything', () => {
  // hrtime cannot go backwards. If it appears to, something is wrong in a way
  // no second deadline covers — and unlike the wall clock, this direction has
  // no other guard.
  let wall = 1_000_000;
  let mono = 1000;
  const broker = new Broker({ ...base, now: () => wall, elapsed: () => mono });
  park(broker);

  wall += 10;
  mono -= 1;
  broker.now();

  assert.equal(broker.grants.size, 0, 'cleared');
  assert.equal(broker.grantEpoch, 1, 'and the epoch moved so anything holding one re-checks');
});

test('a grant still dies on time by the monotonic deadline', () => {
  let wall = 1_000_000;
  let mono = 1000;
  const broker = new Broker({ ...base, now: () => wall, elapsed: () => mono });
  broker.grants.set(
    'g',
    Object.freeze({ id: 'g', scope: 's', owner: 'o', expires: 1e15, elapsedExpires: mono + 100 }),
  );
  // Wind the WALL clock back a year; the grant must still expire on schedule.
  wall -= 365 * 86_400_000;
  mono += 101;
  assert.equal(
    broker.activeGrants().length,
    0,
    'expired by elapsed, not rescued by the wall clock',
  );
});
