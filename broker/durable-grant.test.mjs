import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { Broker } from './core.mjs';
import { HumanSessions, SESSION_COOKIE } from './human-session.mjs';

/**
 * ── "UNTIL I REVOKE IT" HAS TO SURVIVE A RESTART ────────────────────────
 *
 * Every grant used to live in memory and die with the process, so the dialog
 * promised "until you revoke it (or the broker restarts)" — and every deploy
 * quietly took the answer back. Reported after one deploy too many: "it's
 * annoying that the broker loses the approval every time it restarts… when I
 * mark forever I would really like for it to just be forever until I
 * disconnect it from the settings."
 *
 * A broker RESTART is modelled here the way it happens: a second `Broker`
 * built over the same state object, which is what the root-owned file
 * becomes on boot. Everything else — the timed durations, the session
 * binding, `neverTimed` — must behave exactly as before.
 */
const secret = 'bootstrap-secret';
const CREDENTIAL = { id: 'cred-abc', publicKey: 'x', counter: 0 };

function world({ credential = CREDENTIAL } = {}) {
  const now = 1000;
  const state = { credential };
  const saved = [];
  // The file: `save` replaces what a restart would read back.
  const save = (next) => {
    saved.push(next);
    state.grants = next.grants;
  };
  const config = {
    origin: 'https://approve.example.test',
    rpID: 'approve.example.test',
    teamID: 'T123',
    muxpadURL: 'https://muxpad.example.test/',
    approvalMode: 'session',
    bootstrapHash: createHash('sha256').update(secret).digest('base64url'),
  };
  const build = () => {
    const sessions = new HumanSessions({ config, state, save, now: () => now });
    const broker = new Broker({
      hostPolicy: () => ({ enforce: false, allow: {} }),
      config,
      state,
      save,
      now: () => now,
      elapsed: () => 0,
      slack: async () => ({ channel: 'C123', ts: '1.2' }),
      msgvault: async () => ({ ok: true }),
    });
    const pair = () => {
      const r = sessions.pair(secret);
      sessions.authenticate(`${SESSION_COOKIE}=${r.token}`);
      return state.humanSessions.at(-1);
    };
    return { broker, pair };
  };
  return { build, state, config, saved };
}

const ask = (broker, action = 'slack.post') =>
  broker.create({ action, payload: { ref: 'C123', text: 'hi' }, origin: 'local' });

test('a grant marked “until I revoke it” is still there after a restart', async () => {
  const w = world();
  const first = w.build();
  const session = first.pair();
  const r = await ask(first.broker);
  const out = await first.broker.decideSession(r.id, r.fingerprint, 'approve', {
    duration: 'until-revoked',
    scope: r.timedScope,
    session,
  });
  assert.equal(out.state, 'complete');
  assert.equal(first.broker.listGrants().length, 1);
  assert.ok(w.state.grants?.length, 'the grant never reached the file');

  // The restart. New Broker, same file, and NO live session — which is the
  // whole point: a session cannot survive the process that held it.
  const second = w.build();
  const grants = second.broker.listGrants();
  assert.equal(grants.length, 1, 'the grant did not survive the restart');
  assert.equal(grants[0].action, 'slack.all');

  // And it is SPENDABLE, not merely listed: the next request goes straight
  // through instead of raising a dialog.
  const after = await ask(second.broker);
  assert.equal(after.state, 'complete', 'the restored grant did not authorise anything');
});

test('a TIMED grant still dies with the process, exactly as before', async () => {
  const w = world();
  const first = w.build();
  const session = first.pair();
  const r = await ask(first.broker);
  await first.broker.decideSession(r.id, r.fingerprint, 'approve', {
    duration: '1h',
    scope: r.timedScope,
    session,
  });
  assert.equal(first.broker.listGrants().length, 1);
  assert.ok(!w.state.grants?.length, 'a timed grant must not be written to the file');
  const second = w.build();
  assert.equal(second.broker.listGrants().length, 0);
  const after = await ask(second.broker);
  assert.equal(after.state, 'pending', 'an hour-long grant outlived its process');
});

test('revoking reaches the disk, so it does not come back', async () => {
  const w = world();
  const first = w.build();
  const session = first.pair();
  const r = await ask(first.broker);
  await first.broker.decideSession(r.id, r.fingerprint, 'approve', {
    duration: 'until-revoked',
    scope: r.timedScope,
    session,
  });
  const [g] = first.broker.listGrants();
  first.broker.revokeGrants(g.id);
  assert.ok(!w.state.grants?.length, 'the revoke only cleared memory');
  const second = w.build();
  assert.equal(second.broker.listGrants().length, 0, 'a revoked grant came back');
  const after = await ask(second.broker);
  assert.equal(after.state, 'pending');
});

test('a different passkey does not inherit the last one’s standing permission', async () => {
  // Re-enrolling is a new person as far as this is concerned.
  const w = world();
  const first = w.build();
  const session = first.pair();
  const r = await ask(first.broker);
  await first.broker.decideSession(r.id, r.fingerprint, 'approve', {
    duration: 'until-revoked',
    scope: r.timedScope,
    session,
  });
  assert.equal(w.state.grants.length, 1);
  w.state.credential = { id: 'cred-someone-else', publicKey: 'y', counter: 0 };
  const second = w.build();
  assert.equal(second.broker.listGrants().length, 0, 'the new credential inherited a grant');
  const after = await ask(second.broker);
  assert.equal(after.state, 'pending');
});

test('and no duration buys a never-timed verb, durable or not', async () => {
  // The guarantee that must not have been widened by any of this.
  const w = world();
  const first = w.build();
  const session = first.pair();
  const r = await first.broker.create({
    action: 'msgvault.search',
    payload: { query: 'x' },
    origin: 'local',
  });
  await first.broker.decideSession(r.id, r.fingerprint, 'approve', {
    duration: 'until-revoked',
    scope: r.timedScope,
    session,
  });
  const second = w.build();
  const [g] = second.broker.listGrants();
  assert.ok(g, 'the msgvault grant did not survive');
  for (const verb of ['msgvault.run', 'msgvault.calendar-delete'])
    assert.ok(!g.actions.includes(verb), `${verb} rode a durable grant`);
});
