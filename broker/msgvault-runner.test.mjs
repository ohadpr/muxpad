import assert from 'node:assert/strict';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { explainRefusal, msgvaultRunner } from './msgvault-runner.mjs';

const DECL = JSON.stringify({
  msgvault: {
    binary: '/usr/local/libexec/msgvault/msgvault',
    agentUrl: 'http://127.0.0.1:8787',
    tokenFile: '/Library/muxpad-broker/msgvault-agent-token',
  },
});

function harness({ decl = DECL, protect = () => {}, cb } = {}) {
  const ran = [];
  const runner = msgvaultRunner({
    io: { readFileSync: () => decl, assertProtectedPath: protect },
    run: (binary, args, opts, done) => {
      ran.push({ binary, args, opts });
      (cb ?? ((d) => d(null, '{"ok":true}', '')))(done);
    },
  });
  return { runner, ran };
}

test('runs the declared binary with the grant as a PATH', async () => {
  const h = harness();
  const out = await h.runner('msgvault.stats', {});
  assert.deepEqual(out, { action: 'msgvault.stats', result: { ok: true } });
  const { binary, args, opts } = h.ran[0];
  assert.equal(binary, '/usr/local/libexec/msgvault/msgvault');
  assert.ok(args.includes('--agent-token-file'));
  assert.ok(args.includes('/Library/muxpad-broker/msgvault-agent-token'));
  // No shell: there is no string for a query to be re-split inside.
  assert.equal(opts.shell, false);
  // An empty environment — MSGVAULT_HOME inherited from the broker would be a
  // second way to re-point the tool that nobody approved.
  assert.deepEqual(opts.env, {});
  assert.ok(opts.timeout > 0 && opts.maxBuffer > 0);
});

test('refuses a declaration that is not protected', async () => {
  const h = harness({
    protect: (p) => {
      throw new Error(`unprotected: ${p}`);
    },
  });
  await assert.rejects(h.runner('msgvault.stats', {}), /unprotected/);
  assert.equal(h.ran.length, 0); // nothing ran
});

test('checks the BINARY too, not only the file that names it', async () => {
  const seen = [];
  const h = harness({
    protect: (p) => {
      seen.push(p);
    },
  });
  await h.runner('msgvault.stats', {});
  assert.deepEqual(seen, [
    '/Library/muxpad/integrations.json',
    '/usr/local/libexec/msgvault/msgvault',
  ]);
});

test('refuses a declaration that points the grant off this machine', async () => {
  for (const agentUrl of [
    'http://10.0.0.5:8787',
    'https://evil.test',
    'http://127.0.0.1.evil.test',
  ]) {
    const h = harness({
      decl: JSON.stringify({ msgvault: { binary: '/b', agentUrl, tokenFile: '/t' } }),
    });
    await assert.rejects(h.runner('msgvault.stats', {}), /loopback/, agentUrl);
    assert.equal(h.ran.length, 0);
  }
});

test('an absent declaration refuses rather than guessing', async () => {
  const h = harness({ decl: '{}' });
  await assert.rejects(h.runner('msgvault.stats', {}), /not declared/);
});

test("passes msgvault's own refusal back, and never the grant", async () => {
  const h = harness({
    cb: (done) =>
      done(new Error('exit 1'), '', 'Error: query is not available in agent-delegated mode\nmore'),
  });
  await assert.rejects(h.runner('msgvault.stats', {}), (e) => {
    assert.match(e.message, /not available in agent-delegated mode/);
    assert.ok(!e.message.includes('\n'));
    return true;
  });
});

test('non-JSON output comes back as text rather than throwing', async () => {
  const h = harness({ cb: (done) => done(null, 'Messages: 338,818\n', '') });
  const out = await h.runner('msgvault.stats', {});
  assert.match(out.text, /338,818/);
});

/**
 * …AND IT MUST CALL THAT GUARD CORRECTLY.
 *
 * Every test above injects `assertProtectedPath`, which is right for checking
 * WHEN it is called — and is exactly why they all passed while the real call
 * was wrong. `mode` is an EXACT expected mode, not a mask; `{ mode: 0o022 }`
 * asserted "this file is ----w--w-", which no readable file is, so every
 * request failed with 'Incorrect protected file mode' before msgvault ran.
 *
 * A mocked seam cannot catch a misused API. These two use the real one.
 */
import { assertProtectedPath } from './protected-path.mjs';

test('the real guard accepts the files this actually runs against', () => {
  // The declaration is root-owned 0644; the installed binary root-owned 0755.
  // Both are "protected" in the sense that matters — no group or other write,
  // all the way up — and neither has a single exact mode this could pin.
  for (const path of ['/Library/muxpad/integrations.json'])
    if (existsSync(path)) assertProtectedPath(path, [0]);
});

test('passing a mode makes it reject the very files it guards', () => {
  const path = '/Library/muxpad/integrations.json';
  if (!existsSync(path)) return;
  assert.throws(
    () => assertProtectedPath(path, [0], { mode: 0o022 }),
    /Incorrect protected file mode/,
  );
  assert.doesNotThrow(() => assertProtectedPath(path, [0]));
});

test('the runner pins no mode — except 0600 on the token, which is its real mode', () => {
  const src = readFileSync(new URL('./msgvault-runner.mjs', import.meta.url), 'utf8');
  const calls = src.split('\n').filter((l) => l.includes('io.assertProtectedPath('));
  for (const l of calls)
    if (/mode:/.test(l)) assert.match(l, /declared\.tokenFile.*mode: 0o600 \}/, l);
});

test('the real guard accepts the real token at 0600, owned by the broker', () => {
  // lstat needs no read permission, so this checks the INSTALLED layout from
  // an unprivileged test: the file's owner (the broker's account), its exact
  // mode, and every ancestor root-owned with no group/other write.
  const path = '/Library/muxpad-broker/msgvault-agent-token';
  if (!existsSync(path)) return;
  const owner = lstatSync(path).uid;
  assert.notEqual(owner, 0, 'the token is the broker account’s, not root’s');
  assert.throws(() => assertProtectedPath(path, [0]), /Unprotected/);
  assert.doesNotThrow(() => assertProtectedPath(path, [0, owner], { mode: 0o600 }));
});

test('a non-attachment action keeps the small execFile buffer', async () => {
  // The attachment half of this test is gone with the argv path it measured:
  // an attachment is fetched over HTTP now, so there is no child process and
  // no maxBuffer. Its cap is asserted below, on the bytes themselves.
  const h = harness();
  await h.runner('msgvault.stats', {});
  assert.equal(h.ran[0].opts.maxBuffer, 4 * 1024 * 1024);
});

/**
 * ── ATTACHMENTS DO NOT GO THROUGH THE BINARY ──────────────────────────────
 *
 * msgvault's CLI refuses every export verb in agent-delegated mode, and it
 * refuses CLIENT-SIDE — before the daemon is contacted — so the argv path
 * could never deliver an attachment however the broker was updated. So the
 * runner calls the daemon.
 *
 * WHICH route, though, was the bug: `/api/v1/cli/attachment` answered every
 * real attachment `401 Invalid or missing API key` — the OWNER key's
 * refusal, the same wall as `agent-token list`. The plain
 * `/api/v1/attachments/{hash}/content` matches the `attachment.read`
 * permission a grant can actually hold, so it is tried first and the
 * owner-only route stays as a fallback. The grant file is readable only by
 * the broker's own account, so neither could be proven from the dev side —
 * hence both, and hence a test for each outcome.
 */
const HASH = 'a'.repeat(64);

function httpHarness({
  status = 200,
  body = Buffer.from('%PDF-1.4 hello'),
  headers = {},
  // Per-url override: `(url) => ({status, body, headers})`, for the fallback
  // and the message-wide cases where each request answers differently.
  respond = null,
  // What the binary says when the runner execs it (export-attachments does a
  // show-message of its own).
  stdout = '{}',
} = {}) {
  const calls = [];
  const ran = [];
  const runner = msgvaultRunner({
    io: {
      readFileSync: (p) => (String(p).includes('token') ? 'SECRET-KEY\n' : DECL),
      assertProtectedPath: () => {},
    },
    run: (binary, args, opts, done) => {
      ran.push({ binary, args });
      done(null, typeof stdout === 'function' ? stdout(args) : stdout, '');
    },
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      const r = respond?.(url) ?? {};
      const st = r.status ?? status;
      const bd = r.body ?? body;
      const hd = r.headers ?? headers;
      return {
        ok: st >= 200 && st < 300,
        status: st,
        headers: { get: (k) => hd[k.toLowerCase()] ?? null },
        arrayBuffer: async () => bd.buffer.slice(bd.byteOffset, bd.byteOffset + bd.byteLength),
        text: async () => r.text ?? 'refused',
      };
    },
  });
  return { runner, calls, ran };
}

test('an attachment is fetched from the daemon, never shelled through the CLI', async () => {
  const h = httpHarness({
    headers: {
      'content-disposition': 'attachment; filename="2026-11-04_tax.pdf"',
      'content-type': 'application/pdf; charset=binary',
    },
  });
  const out = await h.runner('msgvault.export-attachment', { hash: HASH });
  assert.equal(h.ran.length, 0, 'the binary must not be run for an attachment');
  assert.equal(h.calls.length, 1, 'the route that works is tried first, not after a failure');
  assert.equal(h.calls[0].url, `http://127.0.0.1:8787/api/v1/attachments/${HASH}/content`);
  // The grant is a header here rather than a path, because there is no argv —
  // and it goes under the GRANT's header name. `X-Api-Key` is the owner
  // key's, and msgvault answers a request carrying one of those "Invalid or
  // missing API key": measured 401 on both routes, which is what read as a
  // permissions decision for a day.
  assert.equal(h.calls[0].init.headers['X-Msgvault-Agent-Token'], 'SECRET-KEY');
  assert.equal(h.calls[0].init.headers['X-Api-Key'], undefined);
  assert.equal(out.result.content_hash, HASH);
  assert.equal(Buffer.from(out.result.data_base64, 'base64').toString(), '%PDF-1.4 hello');
  assert.equal(out.result.filename, '2026-11-04_tax.pdf');
  assert.equal(out.result.mime_type, 'application/pdf');
  assert.equal(out.result.size, 14);
});

test('a 401 on the api route falls back to the owner-only cli route', async () => {
  // THE REPORTED BUG. The agent route is tried first; when a daemon refuses
  // it, the bytes must still arrive rather than the whole verb dying.
  const h = httpHarness({
    respond: (url) => (url.includes('/cli/attachment') ? {} : { status: 401 }),
  });
  const out = await h.runner('msgvault.export-attachment', { hash: HASH });
  assert.equal(h.calls.length, 2);
  assert.match(h.calls[0].url, /\/api\/v1\/attachments\//);
  assert.match(h.calls[1].url, /\/cli\/attachment\?content_hash=/);
  assert.equal(Buffer.from(out.result.data_base64, 'base64').toString(), '%PDF-1.4 hello');
});

test('both routes refusing is reported with BOTH statuses, not one of them', async () => {
  // A 401 everywhere means the grant is not accepted for attachments at all
  // — a msgvault-side decision the agent must be told plainly, and the
  // message has to say which routes were tried or the next person repeats
  // this whole investigation.
  const h = httpHarness({
    status: 401,
    text: 'unauthorized',
    respond: () => ({ status: 401, text: '{"error":"unauthorized"}' }),
  });
  await assert.rejects(
    () => h.runner('msgvault.export-attachment', { hash: HASH }),
    (e) =>
      /401/.test(e.message) &&
      /\/api\/v1\/attachments\//.test(e.message) &&
      /\/cli\/attachment/.test(e.message),
  );
  assert.equal(h.calls.length, 2, 'both routes are tried before giving up');
});

test('the route that answered is remembered, so a second fetch costs one request', async () => {
  const h = httpHarness({
    respond: (url) => (url.includes('/cli/attachment') ? {} : { status: 401 }),
  });
  await h.runner('msgvault.export-attachment', { hash: HASH });
  assert.equal(h.calls.length, 2);
  await h.runner('msgvault.export-attachment', { hash: 'b'.repeat(64) });
  assert.equal(h.calls.length, 3, 'the known-good route is tried first the second time');
  assert.match(h.calls[2].url, /\/cli\/attachment/);
});

test('an attachment larger than the cap is refused, not silently truncated', async () => {
  const h = httpHarness({ body: Buffer.alloc(40 * 1024 * 1024, 1) });
  await assert.rejects(() => h.runner('msgvault.export-attachment', { hash: HASH }), /cap/);
});

test('an agentUrl that only LOOKS like loopback is refused', async () => {
  // `http://127.0.0.1:@evil.example` — everything before the `@` is userinfo
  // and the host is evil.example. The old check was a regex anchored on the
  // literal text, so it passed, and the grant header would have left the
  // machine. Reaching it needs write access to the root-owned declaration,
  // but this check exists so it does not rest on that file's author.
  for (const agentUrl of [
    'http://127.0.0.1:@evil.example',
    'http://evil.example',
    'https://127.0.0.1.evil.example',
    'ftp://127.0.0.1',
    'not a url',
  ]) {
    const runner = msgvaultRunner({
      io: {
        readFileSync: () =>
          JSON.stringify({ msgvault: { binary: '/b', agentUrl, tokenFile: '/t' } }),
        assertProtectedPath: () => {},
      },
      run: () => assert.fail('must not run'),
      fetchImpl: async () => assert.fail('must not fetch'),
    });
    await assert.rejects(
      () => runner('msgvault.export-attachment', { hash: HASH }),
      /loopback/,
      agentUrl,
    );
  }
});

test('the loopback forms that are real still work', async () => {
  for (const agentUrl of ['http://127.0.0.1:8787', 'http://localhost:8787', 'http://[::1]:8787']) {
    const calls = [];
    const runner = msgvaultRunner({
      io: {
        readFileSync: (p) =>
          String(p).includes('token')
            ? 'K'
            : JSON.stringify({ msgvault: { binary: '/b', agentUrl, tokenFile: '/t' } }),
        assertProtectedPath: () => {},
      },
      run: (_b, _a, _o, done) => done(null, '{}', ''),
      fetchImpl: async (url) => {
        calls.push(url);
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          arrayBuffer: async () => new TextEncoder().encode('x').buffer,
          text: async () => '',
        };
      },
    });
    await runner('msgvault.export-attachment', { hash: HASH });
    assert.ok(calls[0].startsWith(agentUrl), `${agentUrl} → ${calls[0]}`);
  }
});

test('a bad hash never reaches the network', async () => {
  const h = httpHarness();
  await assert.rejects(() => h.runner('msgvault.export-attachment', { hash: 'nope' }), /64-hex/);
  assert.equal(h.calls.length, 0);
});

/**
 * ── EVERY ATTACHMENT ON ONE MESSAGE, IN ONE APPROVAL ──────────────────────
 *
 * The single-hash verb can only be reached with a `content_hash`, which is
 * learnable only from an approved `show-message` — so "save the attachments
 * on this email" cost two approvals and an agent copying hex between them.
 * This verb does the read itself. The hashes come from the archive's own
 * listing, never from the agent, so it reaches nothing the single verb did
 * not already allow.
 */
const msg = (attachments) => JSON.stringify({ id: 339110, attachments });

test('every attachment on a message is fetched from the archive own listing', async () => {
  const bytes = { aa: Buffer.from('scan one'), bb: Buffer.from('scan two!') };
  const h = httpHarness({
    stdout: msg([
      { content_hash: 'a'.repeat(64), filename: 'VPM scan 1.pdf' },
      { content_hash: 'b'.repeat(64), filename: 'VPM scan 2.pdf' },
    ]),
    respond: (url) => ({
      body: url.includes('a'.repeat(64)) ? bytes.aa : bytes.bb,
      // A Content-Disposition the archive's own listing should OUTRANK: both
      // are sender-chosen, and the listing is the one the approval named.
      headers: { 'content-disposition': 'attachment; filename="whatever.bin"' },
    }),
  });
  const out = await h.runner('msgvault.export-attachments', { id: '339110' });
  assert.ok(h.ran[0].args.includes('show-message'), 'the broker does the read itself');
  assert.equal(h.ran.length, 1, 'one read, not one per attachment');
  assert.equal(h.calls.length, 2);
  assert.equal(out.result.message_id, 339110);
  assert.equal(out.result.count, 2);
  assert.equal(out.result.not_retrievable, undefined);
  assert.deepEqual(
    out.result.attachments.map((a) => a.filename),
    ['VPM scan 1.pdf', 'VPM scan 2.pdf'],
  );
  assert.equal(Buffer.from(out.result.attachments[0].data_base64, 'base64').toString(), 'scan one');
  assert.equal(out.result.attachments[1].size, 9);
});

test('one content hash is fetched once, however often the message lists it', async () => {
  const h = httpHarness({
    stdout: msg([
      { content_hash: 'a'.repeat(64), filename: 'logo.png' },
      { content_hash: 'a'.repeat(64), filename: 'logo.png' },
    ]),
  });
  const out = await h.runner('msgvault.export-attachments', { id: '339110' });
  assert.equal(h.calls.length, 1, 'the same bytes are not fetched twice');
  assert.equal(out.result.count, 1);
  // AND IT IS NOT REPORTED AS MISSING. This asserted `not_retrievable: 1`,
  // which locked in a real bug: a duplicate is the same bytes, already handed
  // over, and calling it unretrievable sends an agent looking for a file that
  // does not exist. The field means "the archive lists it and cannot hand it
  // over" — a duplicate is neither.
  assert.equal(out.result.not_retrievable, undefined);
});

test('a listed attachment with no usable hash is counted, not silently dropped', async () => {
  const h = httpHarness({
    stdout: msg([{ content_hash: 'a'.repeat(64), filename: 'ok.pdf' }, { filename: 'inline.gif' }]),
  });
  const out = await h.runner('msgvault.export-attachments', { id: '339110' });
  assert.equal(out.result.count, 1);
  assert.equal(out.result.not_retrievable, 1);
});

test('a route that THROWS falls back instead of killing the download', async () => {
  // `fetch` throws on ECONNREFUSED and AbortSignal.timeout throws
  // TimeoutError. Both escaped the route loop, so one blip on the first route
  // ended the whole verb with a stack rather than trying the second.
  let first = true;
  const h = httpHarness({
    respond: () => ({}),
  });
  const runner = msgvaultRunner({
    io: {
      readFileSync: (p) => (String(p).includes('token') ? 'SECRET-KEY\n' : DECL),
      assertProtectedPath: () => {},
    },
    run: (_b, _a, _o, done) => done(null, '{}', ''),
    fetchImpl: async (url) => {
      if (first) {
        first = false;
        throw new Error('ECONNREFUSED');
      }
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        arrayBuffer: async () => new TextEncoder().encode('bytes').buffer,
        text: async () => '',
      };
    },
  });
  const out = await runner('msgvault.export-attachment', { hash: HASH });
  assert.equal(Buffer.from(out.result.data_base64, 'base64').toString(), 'bytes');
  void h;
});

test('a transient failure does not pin the process to the worse route', async () => {
  // A 503 during a daemon restart used to move the preference permanently.
  // The cli route keeps working, so it never switched back, and every later
  // attachment reported application/octet-stream instead of its real type.
  let fail503 = true;
  const h = httpHarness({
    respond: (url) => {
      if (url.includes('/api/v1/attachments/') && fail503) {
        fail503 = false;
        return { status: 503 };
      }
      return {
        headers: url.includes('/api/v1/attachments/')
          ? { 'content-type': 'application/pdf' }
          : { 'content-type': 'application/octet-stream' },
      };
    },
  });
  const first = await h.runner('msgvault.export-attachment', { hash: HASH });
  assert.equal(first.result.mime_type, 'application/octet-stream', 'fell back, as it should');
  // The NEXT one must try the good route again rather than stay on the
  // fallback for the life of the process.
  const second = await h.runner('msgvault.export-attachment', { hash: 'b'.repeat(64) });
  assert.equal(second.result.mime_type, 'application/pdf');
});

test('a message whose attachments exceed the cap is refused, not half-delivered', async () => {
  const h = httpHarness({
    stdout: msg([
      { content_hash: 'a'.repeat(64) },
      { content_hash: 'b'.repeat(64) },
      { content_hash: 'c'.repeat(64) },
    ]),
    body: Buffer.alloc(13 * 1024 * 1024, 1),
  });
  await assert.rejects(() => h.runner('msgvault.export-attachments', { id: '339110' }), /cap/);
});

test('a message with no attachments never touches the grant file', async () => {
  const read = [];
  const runner = msgvaultRunner({
    io: {
      readFileSync: (p) => {
        read.push(String(p));
        return String(p).includes('token') ? 'SECRET-KEY\n' : DECL;
      },
      assertProtectedPath: () => {},
    },
    run: (binary, args, opts, done) => done(null, msg([]), ''),
    fetchImpl: async () => assert.fail('nothing should be fetched'),
  });
  const out = await runner('msgvault.export-attachments', { id: '339110' });
  assert.deepEqual(out.result.attachments, []);
  assert.equal(out.result.count, 0);
  assert.ok(
    !read.some((p) => p.includes('token')),
    'the grant is read only when there is something to fetch',
  );
});

/**
 * A DRAFT'S LIFECYCLE IS CHECKED, NOT REMEMBERED.
 *
 * draft-get said `lifecycle: active` for a draft Gmail had dropped hours
 * earlier, with `provider_observation: not_checked`. The archive's own copy
 * of the draft's message carries `deleted_from_source_at` once a sync sees it
 * go (measured on 339084), so the runner reads that and says what it found.
 */
function draftHarness(message) {
  const draft = {
    status: 'ok',
    draft_id: 'd9',
    revision: 2,
    lifecycle: 'active',
    message_id: 339084,
    source_id: 1,
    provider_observation: { state: 'not_checked', code: 'not_checked' },
  };
  return harness({
    cb: (done) => {
      // The first call is the draft-get, the second the show-message.
      draftHarness.calls = (draftHarness.calls ?? 0) + 1;
      if (draftHarness.calls === 1) return done(null, JSON.stringify(draft), '');
      if (message instanceof Error) return done(message, '', message.message);
      return done(null, JSON.stringify(message), '');
    },
  });
}

test('draft-get reports a draft Gmail dropped as gone, not active', async () => {
  draftHarness.calls = 0;
  const h = draftHarness({
    id: 339084,
    labels: ['DRAFT'],
    deleted_from_source_at: '2026-11-13T17:20:00Z',
  });
  const { result } = await h.runner('msgvault.draft-get', { id: 'd9' });
  assert.equal(result.lifecycle, 'gone_from_provider');
  assert.equal(result.lifecycle_recorded, 'active');
  assert.equal(result.lifecycle_check.verdict, 'gone_from_provider');
  assert.equal(result.lifecycle_check.deleted_from_source_at, '2026-11-13T17:20:00Z');
  // The check read the draft's OWN message, through the same composed argv.
  assert.deepEqual(h.ran[1].args.slice(6), ['show-message', '--json', '--', '339084']);
});

test('draft-get on a draft the archive still holds says how far that goes', async () => {
  draftHarness.calls = 0;
  const h = draftHarness({ id: 339084, labels: ['DRAFT'] });
  const { result } = await h.runner('msgvault.draft-get', { id: 'd9' });
  assert.equal(result.lifecycle, 'active');
  assert.equal(result.lifecycle_check.verdict, 'not_marked_deleted_as_of_last_sync');
  assert.match(result.lifecycle_check.note, /last sync/);
});

test('draft-get that cannot be checked says unverified instead of active', async () => {
  draftHarness.calls = 0;
  const failed = draftHarness(new Error('not_permitted'));
  const a = (await failed.runner('msgvault.draft-get', { id: 'd9' })).result;
  assert.equal(a.lifecycle, 'unverified');
  assert.equal(a.lifecycle_recorded, 'active');
  assert.equal(a.lifecycle_check.verdict, 'unverified');
  // An answer about some other message is not an answer about this draft.
  draftHarness.calls = 0;
  const other = draftHarness({ id: 1, deleted_from_source_at: null });
  assert.equal(
    (await other.runner('msgvault.draft-get', { id: 'd9' })).result.lifecycle,
    'unverified',
  );
});

test('only draft-get pays for the extra read', async () => {
  const h = harness();
  await h.runner('msgvault.stats', {});
  assert.equal(h.ran.length, 1);
});

test('a created draft says which mailbox it was saved in', async () => {
  for (const action of ['msgvault.draft-reply', 'msgvault.draft-compose']) {
    let calls = 0;
    const h = harness({
      cb: (done) => {
        calls++;
        if (calls === 1)
          return done(
            null,
            JSON.stringify({
              status: 'created',
              draft_id: 'draft-1',
              message_id: 338938,
              source_id: 1,
            }),
            '',
          );
        return done(
          null,
          JSON.stringify({ id: 338938, from: [{ email: 'me@example.com', name: 'Owner' }] }),
          '',
        );
      },
    });
    const payload =
      action === 'msgvault.draft-reply'
        ? { id: '339078', body: 'b', all: false }
        : { to: ['a@b.com'], subject: 's', body: 'b', account: 'me@example.com' };
    const { result } = await h.runner(action, payload);
    assert.deepEqual(result.mailbox, { source_id: 1, from: 'me@example.com' }, action);
    assert.deepEqual(h.ran[1].args.slice(6), ['show-message', '--json', '--', '338938']);
  }
});

test('a mailbox that cannot be read back leaves the receipt untouched', async () => {
  let calls = 0;
  const h = harness({
    cb: (done) => {
      calls++;
      if (calls === 1)
        return done(null, JSON.stringify({ status: 'created', message_id: 5, source_id: 1 }), '');
      return done(new Error('boom'), '', 'boom');
    },
  });
  const { result } = await h.runner('msgvault.draft-reply', { id: '1', body: 'b', all: false });
  assert.deepEqual(result, { status: 'created', message_id: 5, source_id: 1 });
});

/**
 * ── THE TOKEN IS THE BROKER'S, NOT ROOT'S ──────────────────────────────────
 *
 * Every attachment test above injects an `assertProtectedPath` that passes
 * everything, and that is how this shipped dead: the runner demanded the
 * token file be ROOT-owned, while the installed file is 0600 and owned by
 * the broker's own account — the only account that can read it, which is
 * the point. Live, every `muxpad msgvault attachment` answered "Unprotected
 * file or ancestor" before a byte was fetched.
 *
 * So this harness enforces OWNERSHIP the way the real check does, with the
 * real layout: root owns the declaration and the binary, the broker owns the
 * token.
 */
test('an attachment works when the token is owned by the broker itself', async () => {
  const BROKER = process.getuid();
  const owner = (p) => (String(p).includes('agent-token') ? BROKER : 0);
  const checked = [];
  const runner = msgvaultRunner({
    io: {
      readFileSync: (p) => (String(p).includes('token') ? 'K\n' : DECL),
      assertProtectedPath: (path, owners, opts) => {
        checked.push({ path, owners, opts });
        if (!owners.includes(owner(path))) throw new Error('Unprotected file or ancestor');
      },
    },
    run: () => assert.fail('the binary must not be run for an attachment'),
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
      text: async () => '',
    }),
  });
  const out = await runner('msgvault.export-attachment', { hash: HASH });
  assert.equal(out.result.size, 3);
  // And it is still a TIGHT check: only root or this process, and 0600.
  const token = checked.find((c) => String(c.path).includes('agent-token'));
  assert.deepEqual(token.owners, [0, BROKER]);
  assert.equal(token.opts?.mode, 0o600);
  // The declaration and the binary stay root-only.
  for (const c of checked.filter((c) => !String(c.path).includes('agent-token')))
    assert.deepEqual(c.owners, [0], c.path);
});

/**
 * THE REFUSAL THAT COST THE MOST TIME.
 *
 * `draft_disabled` was handed back verbatim, and agents filled the silence
 * themselves: "the mail tool keeps rejecting new drafts with draft_disabled;
 * only you can re-enable drafts." Four separate sessions in the archive end
 * that way, and the owner was repeatedly asked to flip something nobody had
 * located.
 *
 * THE EXPLANATION ITSELF WAS WRONG ONCE, so this test now pins the part that
 * was checked against the binary rather than the part that sounded right.
 * v1 said the only fix was an IMAP source added with an app password — which
 * was the COMPOSE failure generalised to every draft verb, never verified.
 * msgvault 0.22.0 carries a Gmail-API draft subsystem and names IMAP only for
 * compose and forward, so the text must NOT send the owner after a password.
 */
test('draft_disabled is explained, not just repeated', () => {
  const out = explainRefusal('msgvault.draft-compose', 'draft_disabled');
  // The ground truth survives: this is still what the tool said.
  assert.match(out, /draft_disabled/);
  // …and what it MEANS is attached to it.
  assert.match(out, /config\.toml/);
  assert.match(out, /source_id and enabled=true/);
  // The sentence that stops the next agent wasting his time.
  assert.match(out, /no "drafts" switch/);
  assert.match(out, /DO NOT ask the owner to/);
  // The grant is explicitly cleared: he granted drafts, and this is not that.
  assert.match(out, /not the grant/);
  // THE CORRECTION, pinned: no agent may send him after an app password again,
  // and compose-vs-reply is kept straight.
  assert.doesNotMatch(out, /app password/i);
  assert.match(out, /draft-compose needs IMAP/);
  assert.match(out, /draft-reply is the one worth retrying/);
});

test('a refusal that already says what to do is left alone', () => {
  // msgvault's other refusals are the useful half of this interface; dressing
  // them up would be the same mistake in the other direction.
  const same = 'query is not available in agent-delegated mode';
  assert.equal(explainRefusal('msgvault.search', same), same);
  assert.equal(explainRefusal('msgvault.run', 'search has no --deep'), 'search has no --deep');
});

test('it does NOT claim replies still work — measured, they do not', () => {
  // The claim this replaces came from a 2026-11-10 measurement and was still
  // in our source on 11-27, when a real draft-reply through the broker
  // answered `draft_disabled` like everything else. An inherited measurement
  // that nobody re-ran is how the owner spent sessions being told to retry.
  const out = explainRefusal('msgvault.draft-reply', 'draft_disabled');
  assert.match(out, /draft-REPLY/);
  assert.doesNotMatch(out, /unaffected/);
  assert.match(out, /paste/);
});
