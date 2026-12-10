import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { afterEach, test } from 'node:test';
import { Broker } from './core.mjs';
import { safeSlackErrorCode, slackClient } from './slack.mjs';
const realFetch = globalThis.fetch;
afterEach(() => (globalThis.fetch = realFetch));
function mock(results) {
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), options });
    const value = results.shift();
    if (value instanceof Error) throw value;
    return { ok: true, status: 200, json: async () => value };
  };
  return calls;
}
function broker(config = {}) {
  return new Broker({
    // UNSCOPED, INJECTED. The broker reads the host policy itself now, and a
    // test that fell through to the real /Library/muxpad/connectors.json would
    // pass or fail on the state of the machine it runs on.
    hostPolicy: () => ({ enforce: false, allow: {} }),
    config: { teamID: 'T123', ...config },
    state: { credential: { id: 'test' } },
    save: () => {},
    slack: async () => ({}),
  });
}
test('username lookup paginates exact names and does not expose profile emails', async () => {
  const calls = mock([
    {
      ok: true,
      members: [{ id: 'UOTHER', name: 'alona-other' }],
      response_metadata: { next_cursor: 'next+&' },
    },
    {
      ok: true,
      members: [
        { id: 'U123', name: 'alona', profile: { email: 'private', display_name: 'Alona' } },
      ],
    },
  ]);
  assert.deepEqual(await slackClient('secret', 'T123').run('slack.users', { name: 'alona' }), {
    user: { id: 'U123', name: 'alona', display_name: 'Alona' },
  });
  assert.equal(new URL(calls[1].url).searchParams.get('cursor'), 'next+&');
  assert.equal(calls[0].options.headers.authorization, 'Bearer secret');
  assert(!calls[0].url.includes('secret'));
});
test('ambiguous, missing and incomplete user listings never choose a person', async () => {
  for (const members of [
    [],
    [
      { id: 'U1', name: 'a' },
      { id: 'U2', name: 'a' },
    ],
  ]) {
    mock([{ ok: true, members }]);
    await assert.rejects(slackClient('s', 'T').run('slack.users', { name: 'a' }));
  }
  const calls = mock(
    Array.from({ length: 5 }, () => ({
      ok: true,
      members: [{ id: 'U1', name: 'a' }],
      response_metadata: { next_cursor: 'more' },
    })),
  );
  await assert.rejects(slackClient('s', 'T').run('slack.users', { name: 'a' }));
  assert.equal(calls.length, 5);
});
test('DM opening accepts only canonical direct conversation results', async () => {
  const calls = mock([{ ok: true, channel: { id: 'D123' } }]);
  assert.deepEqual(await slackClient('s', 'T').run('slack.dm', { user: 'U123' }), {
    channel: 'D123',
  });
  assert.deepEqual(JSON.parse(calls[0].options.body), { users: 'U123' });
  mock([{ ok: true, channel: { id: 'C123' } }]);
  await assert.rejects(slackClient('s', 'T').run('slack.dm', { user: 'U123' }));
});
test('threads and reply send exact parent timestamps; edits and reactions have one dispatch', async () => {
  const calls = mock([
    { ok: true, messages: [{ ts: '1.1', user: 'U1', text: 'parent' }], has_more: true },
    { ok: true, channel: 'C1', ts: '2.1' },
    { ok: true },
    { ok: true },
    { ok: true, channel: 'C1', ts: '2.1' },
  ]);
  const s = slackClient('s', 'T');
  assert.equal(
    (await s.run('slack.thread', { channel: 'C1', ts: '1.1', limit: 10 })).has_more,
    true,
  );
  await s.run('slack.post', { channel: 'C1', text: '🤖 reply', thread_ts: '1.1' });
  await s.run('slack.react', { channel: 'C1', ts: '2.1', name: 'eyes', operation: 'add' });
  await s.run('slack.react', { channel: 'C1', ts: '2.1', name: 'eyes', operation: 'remove' });
  await s.run('slack.edit', { channel: 'C1', ts: '2.1', text: '🤖 corrected' });
  assert.equal(new URL(calls[0].url).searchParams.get('ts'), '1.1');
  assert.equal(JSON.parse(calls[1].options.body).thread_ts, '1.1');
  assert.equal(JSON.parse(calls[2].options.body).timestamp, '2.1');
  assert(calls[3].url.endsWith('reactions.remove'));
  assert(calls[4].url.endsWith('chat.update'));
});
test('upload uses current three-step flow, hash bound bytes, no token on upload host', async () => {
  const bytes = Buffer.from('binary\u0000+&📎'),
    sha256 = createHash('sha256').update(bytes).digest('hex');
  const calls = mock([
    { ok: true, upload_url: 'https://files.slack.com/upload/v1/signed', file_id: 'F123' },
    {},
    { ok: true },
  ]);
  const result = await slackClient('secret', 'T').run(
    'slack.upload',
    {
      channel: 'C1',
      filename: 'x.txt',
      bytes: bytes.length,
      sha256,
      text: '🤖 file',
      thread_ts: '1.1',
    },
    bytes,
  );
  assert.equal(result.file, 'F123');
  assert.equal(calls.length, 3);
  assert.equal(calls[1].options.headers.authorization, undefined);
  assert.deepEqual(calls[1].options.body, bytes);
  assert.equal(calls[1].options.redirect, 'error');
  assert.equal(JSON.parse(calls[2].options.body).thread_ts, '1.1');
  mock([]);
  await assert.rejects(slackClient('s', 'T').run('slack.upload', { bytes: 1, sha256 }, bytes));
});
test('upload URL rejects arbitrary targets and redirects; uncertain upload is not retried/completed', async () => {
  for (const url of [
    'http://files.slack.com/upload/a',
    'https://evil.example/upload/a',
    'https://files.slack.com.evil/upload/a',
    'https://x@files.slack.com/upload/a',
    'https://files.slack.com/api/a',
  ]) {
    const calls = mock([{ ok: true, upload_url: url, file_id: 'F1' }]);
    const b = Buffer.from('a');
    await assert.rejects(
      slackClient('s', 'T').run(
        'slack.upload',
        { filename: 'a', bytes: 1, sha256: createHash('sha256').update(b).digest('hex') },
        b,
      ),
    );
    assert.equal(calls.length, 1);
  }
  const b = Buffer.from('a'),
    calls = mock([
      { ok: true, upload_url: 'https://files.slack.com/upload/a', file_id: 'F1' },
      new Error('secret'),
    ]);
  await assert.rejects(
    slackClient('s', 'T').run(
      'slack.upload',
      { filename: 'a', bytes: 1, sha256: createHash('sha256').update(b).digest('hex') },
      b,
    ),
  );
  assert.equal(calls.length, 2);
});
test('broker snapshots file bytes privately and binds filename/hash/length/destination, expiry frees budget', async () => {
  const b = broker(),
    r = await b.create({
      origin: 'local',
      action: 'slack.upload',
      payload: { ref: 'C1', filename: 'a.txt', content: Buffer.from('hello').toString('base64') },
    });
  assert.equal(r.payload.bytes, 5);
  assert.equal(r.payload.sha256, createHash('sha256').update('hello').digest('hex'));
  assert(!JSON.stringify(r).includes('aGVsbG8='));
  assert.equal(b.uploads.get(r.id).toString(), 'hello');
  b.requests.get(r.id).expires = 0;
  b.prune();
  assert.equal(b.uploads.size, 0);
});
test('invalid upload fields, unsafe channel, invalid threads/reactions, unrecorded edits rejected before dispatch', async () => {
  const b = broker();
  for (const payload of [
    { ref: 'C1', filename: '../a', content: 'YQ==' },
    { ref: 'C1', filename: 'a', content: 'YR==' },
    { ref: 'C1', filename: 'a', content: '' },
  ])
    await assert.rejects(b.create({ origin: 'local', action: 'slack.upload', payload }));
  await assert.rejects(
    b.create({
      origin: 'local',
      action: 'slack.edit',
      payload: { ref: 'C1', ts: '1.1', text: 'oops' },
    }),
    /Only messages/,
  );
  await assert.rejects(
    b.create({
      origin: 'local',
      action: 'slack.post',
      payload: { ref: 'C1', text: 'a', thread_ts: 'bad' },
    }),
  );
  await assert.rejects(
    b.create({
      origin: 'local',
      action: 'slack.react',
      payload: { ref: 'C1', ts: '1.1', name: 'eyes', operation: 'delete' },
    }),
  );
  await assert.rejects(
    broker({ channels: ['C1'] }).create({
      origin: 'local',
      action: 'slack.dm',
      payload: { user: 'U1' },
    }),
  );
});
test('recorded muxpad message can be edited; human messages cannot; post registry persists before completion', async () => {
  const b = broker();
  b.slack = async () => ({ channel: 'C1', ts: '1.1' });
  const r = await b.create({
    origin: 'local',
    action: 'slack.post',
    payload: { ref: 'C1', text: 'hello' },
  });
  await b.execute(b.get(r.id));
  const edit = await b.create({
    origin: 'local',
    action: 'slack.edit',
    payload: { ref: 'C1', ts: '1.1', text: 'updated' },
  });
  assert.equal(edit.payload.text, '🤖 updated');
  await assert.rejects(
    b.create({
      origin: 'local',
      action: 'slack.edit',
      payload: { ref: 'C1', ts: '2.1', text: 'human' },
    }),
  );
});
test('stale v1 timed decisions cannot grant expanded scope', async () => {
  const b = broker({ approvalMode: 'session' });
  b.state.humanPaired = true;
  const r = await b.create({ origin: 'local', action: 'slack.channels' });
  await assert.rejects(
    b.decideSession(r.id, r.fingerprint, 'approve', {
      duration: '10m',
      scope: 'slack-team-all-v1',
    }),
    /Explicit full Slack/,
  );
  assert.equal(b.listGrants().length, 0);
});

test('pending upload budget is bounded and consumed bytes are released on dispatch failure', async () => {
  const b = broker();
  b.uploads.set('other', Buffer.alloc(20 * 1024 * 1024));
  await assert.rejects(
    b.create({
      origin: 'local',
      action: 'slack.upload',
      payload: { ref: 'C1', filename: 'a', content: 'YQ==' },
    }),
    /limit/,
  );
  b.uploads.clear();
  const r = await b.create({
    origin: 'local',
    action: 'slack.upload',
    payload: { ref: 'C1', filename: 'a', content: 'YQ==' },
  });
  b.slack = async () => {
    throw Error('uncertain write');
  };
  await b.execute(b.get(r.id));
  assert.equal(b.view(r.id).state, 'failed');
  assert.equal(b.uploads.size, 0);
  await assert.rejects(b.execute(b.get(r.id)), /consumed/);
});

test('maximum-size 10 MiB upload validates without regex stack growth and exact bytes survive snapshot', async () => {
  const b = broker(),
    bytes = Buffer.alloc(10 * 1024 * 1024, 0xab);
  const r = await b.create({
    origin: 'local',
    action: 'slack.upload',
    payload: { ref: 'C1', filename: 'max.bin', content: bytes.toString('base64') },
  });
  assert.equal(r.payload.bytes, bytes.length);
  assert.equal(r.payload.sha256, createHash('sha256').update(bytes).digest('hex'));
  assert.deepEqual(b.uploads.get(r.id), bytes);
  await assert.rejects(
    b.create({
      origin: 'local',
      action: 'slack.upload',
      payload: {
        ref: 'C1',
        filename: 'too-big.bin',
        content: Buffer.alloc(bytes.length + 1).toString('base64'),
      },
    }),
  );
});

/**
 * ── `missing_scope` ALONE IS NOT ACTIONABLE ──────────────────────────────
 *
 * Reported from a chat that could not attach an image: "slack upload fails
 * with missing_scope, so images can only be linked". True — and with no way
 * to learn WHICH scope to add, short of reading Slack's API docs for whichever
 * method the broker happens to call.
 *
 * Slack says exactly which one it wanted, in `needed`. We were dropping it.
 */
test('a missing scope says WHICH scope', async () => {
  const client = slackClient('xoxp-test', 'T1');
  const prev = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ ok: false, error: 'missing_scope', needed: 'files:write' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  try {
    await client.run('slack.channels', {});
    assert.fail('expected the call to throw');
  } catch (error) {
    assert.equal(safeSlackErrorCode(error), 'missing_scope (needs files:write)');
  } finally {
    globalThis.fetch = prev;
  }
});

test('…but never which scopes the token already HAS', async () => {
  // `needed` is a fact about the METHOD and tells an agent nothing it could
  // not read in the docs. `provided` describes what this credential can do,
  // which is the owner's business.
  const client = slackClient('xoxp-test', 'T1');
  const prev = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({
        ok: false,
        error: 'missing_scope',
        needed: 'files:write',
        provided: 'chat:write,channels:read,groups:read,im:read,search:read',
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  try {
    await client.run('slack.channels', {});
    assert.fail('expected the call to throw');
  } catch (error) {
    const said = safeSlackErrorCode(error);
    assert.ok(!said.includes('chat:write'), said);
    assert.ok(!said.includes('search:read'), said);
  } finally {
    globalThis.fetch = prev;
  }
});

test('a junk `needed` is dropped rather than echoed', async () => {
  const client = slackClient('xoxp-test', 'T1');
  const prev = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({ ok: false, error: 'missing_scope', needed: 'look at https://evil/\n\n' }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  try {
    await client.run('slack.channels', {});
    assert.fail('expected the call to throw');
  } catch (error) {
    assert.equal(safeSlackErrorCode(error), 'missing_scope');
  } finally {
    globalThis.fetch = prev;
  }
});

/**
 * ── THE UPLOAD URL REQUEST IS FORM-ENCODED, NOT JSON ──────────────────────
 *
 * `files.getUploadURLExternal` does not accept a JSON body. Sent one it
 * answers `invalid_arguments`, which reads like a bad payload and is really a
 * bad content-type — so every upload failed pointing at the wrong thing. It
 * surfaced only once the missing scope was granted and a real attempt got far
 * enough to be refused for the next reason.
 */
test('files.getUploadURLExternal is sent form-encoded', async () => {
  const seen = [];
  const prev = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    seen.push({ url: String(url), type: init?.headers?.['content-type'], body: init?.body });
    if (String(url).includes('getUploadURLExternal'))
      return new Response(
        JSON.stringify({ ok: true, upload_url: 'https://files.slack.com/upload/x', file_id: 'F1' }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    if (String(url).startsWith('https://files.slack.com/'))
      return new Response('', { status: 200 });
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  try {
    const client = slackClient('xoxp-test', 'T1');
    const bytes = Buffer.from('PNGBYTES');
    await client.run(
      'slack.upload',
      {
        channel: 'C1',
        filename: 'shot.png',
        bytes: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
      },
      bytes,
    );
  } finally {
    globalThis.fetch = prev;
  }
  const urlReq = seen.find((r) => r.url.includes('getUploadURLExternal'));
  assert.ok(urlReq, 'never asked for an upload url');
  assert.equal(urlReq.type, 'application/x-www-form-urlencoded');
  assert.ok(!urlReq.url.includes('?'), 'the filename must not ride in the URL');
  assert.match(String(urlReq.body), /filename=shot\.png/);
  assert.match(String(urlReq.body), /length=8/);

  // …and the COMPLETE call still goes as JSON: it carries a `files` array,
  // which form encoding cannot express.
  const done = seen.find((r) => r.url.includes('completeUploadExternal'));
  assert.ok(done, 'never completed the upload');
  assert.equal(done.type, 'application/json');
  assert.match(String(done.body), /"files":\[/);
});

/**
 * ── A LISTING THAT STOPS AT PAGE ONE IS A LISTING THAT LIES ─────────────
 *
 * `conversations.list` paginates whatever `limit` you ask for, and this asked
 * once. A channel on page two was absent from `muxpad slack channels`, so
 * resolving `#war-room` by name failed with "Expected one exact match in
 * returned accessible listing" while `slack search` returned its messages —
 * reported from a chat that worked around it by taking the id out of an old
 * transcript.
 */
test('the channel listing follows the cursor to the end', async () => {
  const calls = mock([
    { ok: true, channels: [{ id: 'C1', name: 'general' }], response_metadata: { next_cursor: 'p2' } },
    { ok: true, channels: [{ id: 'C2', name: 'war-room' }], response_metadata: { next_cursor: '' } },
  ]);
  const out = await slackClient('secret', 'T123').run('slack.channels', {});
  assert.deepEqual(
    out.channels.map((c) => c.name),
    ['general', 'war-room'],
    'the second page is missing',
  );
  assert.equal(calls.length, 2, 'the cursor was not followed');
  // `conversations.list` is a JSON POST here, so the cursor rides the BODY —
  // unlike `users.list` two tests up, which the client sends as a query.
  assert.equal(
    JSON.parse(String(calls[1].options.body ?? '{}')).cursor,
    'p2',
    'the cursor was not carried',
  );
});
