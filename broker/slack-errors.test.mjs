import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { Broker } from './core.mjs';
import { safeSlackErrorCode, slackClient } from './slack.mjs';
const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});
const secret = 'DO-NOT-DISCLOSE-xoxb-private';
const allowed = [
  'missing_scope',
  'invalid_auth',
  'token_revoked',
  'not_authed',
  'ratelimited',
  'channel_not_found',
  'not_in_channel',
  'invalid_arguments',
];
function fixture(response) {
  let calls = 0;
  globalThis.fetch = async (_url, options) => {
    calls++;
    assert.equal(options.method, 'GET');
    assert.equal(options.body, undefined);
    assert.deepEqual(
      [...new URL(_url).searchParams],
      [
        ['query', 'Alona'],
        ['count', '5'],
        ['team_id', 'T1'],
      ],
    );
    if (response instanceof Error) throw response;
    return response;
  };
  const client = slackClient(secret, 'T1');
  const broker = new Broker({
    // UNSCOPED, INJECTED. The broker reads the host policy itself now, and a
    // test that fell through to the real /Library/muxpad/connectors.json would
    // pass or fail on the state of the machine it runs on.
    hostPolicy: () => ({ enforce: false, allow: {} }),
    config: { teamID: 'T1', channels: [] },
    state: {},
    save: () => {},
    slack: client.run,
  });
  const request = {
    id: 'request',
    teamID: 'T1',
    action: 'slack.search',
    state: 'pending',
    payload: { query: 'Alona', limit: 5 },
  };
  return { broker, request, calls: () => calls };
}
for (const code of allowed)
  test('safe Slack code ' +
    code +
    ' reaches failed execution without body/secrets/retry', async () => {
    const f = fixture({
      ok: true,
      status: 200,
      json: async () => ({
        ok: false,
        error: code,
        message: secret,
        needed: secret,
        provided: secret,
        headers: { authorization: secret },
      }),
    });
    await f.broker.execute(f.request);
    assert.equal(f.request.state, 'failed');
    assert.equal(f.request.error, `Slack request failed (${code}); inspect Slack before retrying`);
    assert.equal(JSON.stringify(f.request).includes(secret), false);
    assert.equal(f.calls(), 1);
    await assert.rejects(f.broker.execute(f.request), /consumed/);
    assert.equal(f.calls(), 1);
  });
test('HTTP429 maps to ratelimited without reading body/headers or retrying', async () => {
  let body = 0;
  const f = fixture({
    ok: false,
    status: 429,
    json: async () => {
      body++;
      throw Error(secret);
    },
    get headers() {
      throw Error('headers must not be read ' + secret);
    },
  });
  await f.broker.execute(f.request);
  assert.ok(f.request.error.includes('(ratelimited)'));
  assert.equal(body, 0);
  assert.equal(f.calls(), 1);
});
for (const [label, response] of [
  [
    'unknown code',
    {
      ok: true,
      status: 200,
      json: async () => ({ ok: false, error: 'unknown_' + secret, message: secret }),
    },
  ],
  [
    'code suffix injection',
    { ok: true, status: 200, json: async () => ({ ok: false, error: 'missing_scope\n' + secret }) },
  ],
  [
    'malformed JSON',
    {
      ok: false,
      status: 502,
      json: async () => {
        throw Error(secret);
      },
    },
  ],
  ['null result', { ok: true, status: 200, json: async () => null }],
  ['network failure', Error(secret)],
])
  test(label + ' stays generic and never retries', async () => {
    const f = fixture(response);
    await f.broker.execute(f.request);
    assert.equal(
      f.request.error,
      'Slack request failed for a reason muxpad does not pass through; the code is in the broker log. Do not retry blindly.',
    );
    assert.equal(f.calls(), 1);
    assert.equal(JSON.stringify(f.request).includes(secret), false);
  });
test('direct client errors also suppress raw fetch/JSON errors and unrelated forged codes', async () => {
  const f = fixture(Error(secret));
  await assert.rejects(
    slackClient(secret, 'T1').run('slack.search', { query: 'Alona', limit: 5 }),
    (error) => error.message === 'Slack request failed' && !JSON.stringify(error).includes(secret),
  );
  assert.equal(f.calls(), 1);
  assert.equal(
    safeSlackErrorCode(Object.assign(Error(secret), { code: 'missing_scope' })),
    undefined,
  );
});

/**
 * The reason now reaches the broker's LOG, so the suppression has a second
 * surface that has to be checked: a log that leaked the Slack body, or a
 * token, would be a worse leak than the message ever was — the broker's log
 * outlives the request.
 */
test('the broker log carries the code and never the secret or the body', async () => {
  const lines = [];
  const real = console.error;
  console.error = (line) => lines.push(String(line));
  try {
    // An UNLISTED code: the agent is told nothing, the log must say which.
    const f = fixture({
      ok: false,
      status: 200,
      json: async () => ({ ok: false, error: 'thread_not_found', secret_field: secret }),
    });
    await f.broker.execute(f.request);
    assert.match(f.request.error, /does not pass through/);
    assert.equal(
      lines.some((l) => l.includes('thread_not_found') && l.includes('withheld from the agent')),
      true,
      'the unlisted code never reached the log',
    );
  } finally {
    console.error = real;
  }
  assert.equal(
    lines.some((l) => l.includes(secret)),
    false,
    'the secret reached the broker log',
  );
});

test('a code Slack did not send at all is not invented in the log', async () => {
  // `undefined` is muxpad rejecting the reply's SHAPE, which is not a Slack
  // error and must not be logged as one — that was the misdirection being
  // fixed, and it would be silly to reintroduce it one layer down.
  const lines = [];
  const real = console.error;
  console.error = (line) => lines.push(String(line));
  try {
    const f = fixture({ ok: true, status: 200, json: async () => null });
    await f.broker.execute(f.request);
  } finally {
    console.error = real;
  }
  assert.equal(
    lines.some((l) => l.includes('rejected the shape of the reply')),
    true,
  );
});
