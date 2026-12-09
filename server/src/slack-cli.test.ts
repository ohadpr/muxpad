import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const MUXPAD = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts', 'muxpad');
const SRC = readFileSync(MUXPAD, 'utf8');
/** Code only. Half of this file's job is proving an absence, and a comment
 *  explaining why something is absent names the thing — which is how an
 *  earlier version of these assertions failed against a correct script. */
const CODE = SRC.split('\n')
  .filter((l) => !l.trim().startsWith('#'))
  .join('\n');

/**
 * THE CLI HOLDS NO CREDENTIAL, AND MAKES NO CLAIM ABOUT WHO IT IS.
 *
 * It used to do both, and both were the same mistake — trusting the caller:
 *
 *   · it SOURCED ~/.claude/secrets/slack.env. A chat that was refused could
 *     read the token out of that file and curl Slack directly, so the
 *     workspace check only ever stopped an agent that wanted to be stopped;
 *   · it identified itself with $MUXPAD_PANE_ID, which the caller sets.
 *     `MUXPAD_PANE_ID=<a work pane> muxpad slack post …` from a personal chat
 *     went straight through. The test suite at the time asserted that
 *     $MUXPAD_WORKSPACE_ID could not be spoofed — the variable that was no
 *     longer being read — and said nothing about the one that was.
 *
 * These assertions are about ABSENCE for that reason. A behavioural test
 * passes just as happily with a token-reading fallback sitting unused beside
 * the new path, and an unused fallback is one bug away from being used.
 */
describe('the Slack CLI reads no credential', () => {
  it('names no Slack token variable at all', () => {
    expect(CODE).not.toMatch(/SLACK_USER_TOKEN|SLACK_BOT_TOKEN/);
  });

  it('names no secrets file', () => {
    expect(CODE).not.toMatch(/SLACK_SECRETS|secrets\/slack\.env/);
  });

  it('never sources anything', () => {
    // `set -a; . "$FILE"` was the mechanism. Nothing in this script should
    // dot-source a file now, Slack or otherwise.
    expect(CODE).not.toMatch(/^\s*\.\s+["$]/m);
  });

  it('never talks to slack.com', () => {
    expect(CODE).not.toContain('slack.com/api');
  });
});

describe('the Slack CLI cannot simply assert which pane it is', () => {
  it('presents the key beside the id, never the id alone', () => {
    // The id is a value any caller can set — that was the hole. The key is
    // one the server minted for THIS pane and put in its spawn environment.
    for (const verb of ['read', 'search', 'post', 'unpost', 'channels']) {
      const body = CODE.slice(CODE.indexOf(`cmd_slack_${verb}() {`));
      const fn = body.slice(0, body.indexOf('\n}\n'));
      expect(fn, verb).toContain('MUXPAD_PANE_KEY');
    }
  });

  it('fails closed, with instructions, when the pane has no key', () => {
    // Panes older than the feature have none and cannot be given one while
    // running. "Restart this pane" is the only useful thing to say.
    const body = CODE.slice(CODE.indexOf('slack_ident() {'));
    const fn = body.slice(0, body.indexOf('\n}\n'));
    expect(fn).toContain('MUXPAD_PANE_KEY');
    expect(fn).toMatch(/exit 1/);
    expect(SRC).toMatch(/Restart this\s+chat, or open a new/);
  });

  it('uses the server-issued alias when the shell filters KEY names, still failing closed without proof', () => {
    const start = SRC.indexOf('slack_ident() {');
    const fn = SRC.slice(start, SRC.indexOf('\n}\n', start) + 3);
    const run = (proof: string) =>
      spawnSync(
        'bash',
        [
          '-c',
          `${fn}\nunset MUXPAD_PANE_KEY\nMUXPAD_PANE_ID=pane\nMUXPAD_PANE_PROOF="$1"\nslack_ident\n[ "$MUXPAD_PANE_KEY" = "$1" ]`,
          'test',
          proof,
        ],
        { encoding: 'utf8' },
      );
    expect(run('fake-pane-proof').status).toBe(0);
    expect(run('').status).toBe(1);
  });

  it('never sends the workspace id — that is the caller grading its own paper', () => {
    const section = CODE.slice(CODE.indexOf('slack_ident()'), CODE.indexOf('cmd_slack() {'));
    expect(section).not.toContain('MUXPAD_WORKSPACE_ID');
  });
});

describe('one identity, and the disclosure is not ours to forget', () => {
  it('offers no way to ask for a bot', () => {
    expect(SRC).not.toContain('--as-bot');
  });

  it('does not add the robot prefix here', () => {
    // The server does it. This script is no longer the only thing that can
    // post, so a prefix applied by each caller is a prefix that will be
    // missing from whichever caller is written next.
    const post = CODE.slice(CODE.indexOf('cmd_slack_post() {'));
    expect(post.slice(0, post.indexOf('\n}\n'))).not.toContain('🤖');
  });

  it('keeps the ts, because it is the only undo handle', () => {
    const post = CODE.slice(CODE.indexOf('cmd_slack_post() {'));
    expect(post).toContain('muxpad slack unpost');
  });
});

describe('broker CLI outcomes', () => {
  const slice = (name: string) => {
    const at = SRC.indexOf(`${name}() {`);
    return SRC.slice(at, SRC.indexOf('\n}\n', at) + 3);
  };
  // The REAL helper, not a stub: `slack_call` declares what each call is for
  // so a remote host can refuse to sign an action its caller did not ask for,
  // and a harness that stubbed that out would stop testing the funnel it is
  // here to test.
  const fn = `${slice('connector_action')}\n${slice('slack_call')}`;
  const invoke = (outcome: string) =>
    spawnSync(
      'bash',
      [
        '-c',
        `
    require_jq() { :; }
    sleep() { :; }
    curl() {
      local target='' item previous=''
      for item in "$@"; do
        [ "$previous" = '-o' ] && target="$item"
        previous="$item"
      done
      if [[ "$*" == *'/api/slack/requests/'* ]]; then
        printf '%s' '{"id":"request","state":"${outcome}","result":{"channel":"C123","ts":"123.45"}}' > "$target"
        printf 200
      else
        printf '%s' '{"id":"request","state":"pending","approval_url":"https://broker.test/approve/request"}' > "$target"
        printf 202
      fi
    }
    MUXPAD_API_URL=http://example.invalid MUXPAD_PANE_ID=pane MUXPAD_PANE_KEY=test
    ${fn}
    slack_call POST /api/slack/post '{}'
  `,
      ],
      { encoding: 'utf8' },
    );

  it('waits silently for approval and returns only the completed result', () => {
    const result = invoke('complete');
    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stderr).not.toContain('https://broker.test/approve/request');
    expect(JSON.parse(result.stdout)).toEqual({ channel: 'C123', ts: '123.45' });
  });

  for (const outcome of ['rejected', 'expired', 'failed']) {
    it(`does not report success for ${outcome}`, () => {
      const result = invoke(outcome);
      expect(result.status).toBe(1);
      expect(result.stdout).toBe('');
      expect(result.stderr).toContain(outcome);
    });
  }
});

describe('approval-controlled exact channel-name resolution', () => {
  const extract = (name: string) => {
    const start = SRC.indexOf(`${name}() {`);
    return SRC.slice(start, SRC.indexOf('\n}\n', start) + 3);
  };
  const invokeName = (ref: string, listing: string, lookupExit = 0) =>
    spawnSync('/bin/bash', ['-s', '--', ref], {
      input: `set -euo pipefail
MUXPAD_PANE_ID=pane-test
MUXPAD_PANE_KEY=key-test
slack_require_pane() { :; }
reset_flags() { :; }
parse_flags() { :; }
slack_call() {
 if [[ "$2" == /api/slack/channels* ]]; then
  printf 'LOOKUP %s\\n' "$2" >&2
  printf '%s' "$LISTING"
  return "$LOOKUP_EXIT"
 fi
 printf 'POST %s\\n' "$3" >&2
 printf '%s' '{"channel":"C123","ts":"1.2"}'
}
${extract('slack_resolve_ref')}
${extract('cmd_slack_post')}
cmd_slack_post "$1" 'literal message $() <script>'
`,
      env: { ...process.env, LISTING: listing, LOOKUP_EXIT: String(lookupExit) },
      encoding: 'utf8',
    });
  it('resolves one exact name through authenticated broker listing before posting the canonical ID', () => {
    const r = invokeName(
      '#test-ohad',
      JSON.stringify({
        channels: [
          { id: 'C123', name: 'test-ohad' },
          { id: 'C999', name: 'test-ohad-other' },
        ],
      }),
    );
    expect(r.status).toBe(0);
    expect(r.stderr).toContain('LOOKUP /api/slack/channels?pane=pane-test&key=key-test');
    const body = JSON.parse(r.stderr.split('POST ')[1]!.trim());
    expect(body).toEqual({
      pane: 'pane-test',
      key: 'key-test',
      ref: 'C123',
      text: 'literal message $() <script>',
    });
    expect(r.stderr.match(/LOOKUP /g)).toHaveLength(1);
    expect(r.stderr.match(/POST /g)).toHaveLength(1);
  });
  it('accepts a bare exact channel name using the same approved lookup', () => {
    const r = invokeName('test-ohad', '{"channels":[{"id":"C123","name":"test-ohad"}]}');
    expect(r.status).toBe(0);
    expect(r.stderr.match(/LOOKUP /g)).toHaveLength(1);
    expect(JSON.parse(r.stderr.split('POST ')[1]!.trim()).ref).toBe('C123');
  });
  it('keeps direct IDs on the existing no-lookup path', () => {
    const r = invokeName('C123', 'invalid');
    expect(r.status).toBe(0);
    expect(r.stderr).not.toContain('LOOKUP');
    expect(r.stderr).toContain('POST');
  });
  it.each([
    ['missing', '#test-ohad', '{"channels":[]}'],
    [
      'ambiguous',
      '#test-ohad',
      '{"channels":[{"id":"C123","name":"test-ohad"},{"id":"C456","name":"test-ohad"}]}',
    ],
    ['invalid canonical ID', '#test-ohad', '{"channels":[{"id":"#other","name":"test-ohad"}]}'],
    ['malformed listing', '#test-ohad', '{"channels":null}'],
    ['unsupported user', '@someone', '{"channels":[]}'],
  ])('submits no post for %s', (_label, ref, listing) => {
    const r = invokeName(ref, listing);
    expect(r.status).not.toBe(0);
    expect(r.stderr).not.toContain('POST ');
    expect((r.stderr.match(/LOOKUP /g) ?? []).length).toBeLessThanOrEqual(1);
  });
  it.each(['#TEST-ohad', '#test-OHAD'])(
    'rejects noncanonical name case %s before lookup or action',
    (ref) => {
      const r = invokeName(ref, '{"channels":[{"id":"C123","name":"test-ohad"}]}');
      expect(r.status).not.toBe(0);
      expect(r.stderr).not.toContain('LOOKUP ');
      expect(r.stderr).not.toContain('POST ');
    },
  );
  it('does not case-fold a returned name into an exact-match destination', () => {
    const r = invokeName('#test-ohad', '{"channels":[{"id":"C123","name":"TEST-OHAD"}]}');
    expect(r.status).not.toBe(0);
    expect(r.stderr.match(/LOOKUP /g)).toHaveLength(1);
    expect(r.stderr).not.toContain('POST ');
  });
  it('does not use a plausible response or retry after failed/uncertain lookup', () => {
    const r = invokeName('#test-ohad', '{"channels":[{"id":"C123","name":"test-ohad"}]}', 1);
    expect(r.status).not.toBe(0);
    expect(r.stderr).not.toContain('POST ');
    expect(r.stderr.match(/LOOKUP /g)).toHaveLength(1);
  });
});

describe('composed approved listing then canonical action', () => {
  const extract = (name: string) => {
    const start = SRC.indexOf(`${name}() {`);
    return SRC.slice(start, SRC.indexOf('\n}\n', start) + 3);
  };
  const run = (verb: 'post' | 'read', decision: 'complete' | 'rejected') =>
    spawnSync('/bin/bash', ['-s', '--', verb], {
      input: `set -euo pipefail
MUXPAD_API_URL=http://mock.invalid
MUXPAD_PANE_ID=pane-test
MUXPAD_PANE_KEY=key-test
require_jq() { :; }
slack_require_pane() { :; }
reset_flags() { :; }
parse_flags() { :; }
sleep() { :; }
curl() {
 local out='' url=''
 while [[ $# -gt 0 ]]; do
  case "$1" in
   -o) out="$2"; shift 2 ;;
   -w|-X|-H|--data) shift 2 ;;
   http*) url="$1"; shift ;;
   *) shift ;;
  esac
 done
 printf 'CALL %s\\n' "$url" >&2
 case "$url" in
  */channels?*) printf '%s' '{"id":"11111111-1111-4111-8111-111111111111","state":"pending","approval_url":"https://broker.test/review"}' > "$out"; printf 202 ;;
  */requests/*)
   if [[ "$DECISION" == complete ]]; then printf '%s' '{"state":"complete","result":{"channels":[{"id":"C123","name":"test-ohad"}]}}' > "$out"
   else printf '%s' '{"state":"rejected"}' > "$out"; fi
   printf 200 ;;
  */post) printf '%s' '{"id":"22222222-2222-4222-8222-222222222222","state":"complete","result":{"channel":"C123","ts":"1.2"}}' > "$out"; printf 202 ;;
  */read?*) printf '%s' '{"id":"22222222-2222-4222-8222-222222222222","state":"complete","result":{"messages":[]}}' > "$out"; printf 202 ;;
  *) return 9 ;;
 esac
}
${extract('connector_action')}
${extract('slack_call')}
${extract('slack_resolve_ref')}
${extract('cmd_slack_post')}
${extract('cmd_slack_read')}
if [[ "$1" == post ]]; then cmd_slack_post '#test-ohad' 'literal message'; else cmd_slack_read '#test-ohad'; fi
`,
      env: { ...process.env, DECISION: decision },
      encoding: 'utf8',
    });
  it.each(['post', 'read'] as const)(
    'waits for successful listing approval before %s and uses canonical ID',
    (verb) => {
      const r = run(verb, 'complete');
      expect(r.status).toBe(0);
      const calls = r.stderr.split('\n').filter((l) => l.startsWith('CALL '));
      expect(calls).toHaveLength(3);
      expect(calls[0]).toContain('/channels?pane=pane-test&key=key-test');
      expect(calls[1]).toContain('/requests/11111111-1111-4111-8111-111111111111');
      expect(calls[2]).toContain(`/api/slack/${verb}`);
      if (verb === 'read') expect(calls[2]).toContain('ref=C123');
    },
  );
  it.each(['post', 'read'] as const)(
    'never submits %s after rejected listing and does not retry',
    (verb) => {
      const r = run(verb, 'rejected');
      expect(r.status).not.toBe(0);
      const calls = r.stderr.split('\n').filter((l) => l.startsWith('CALL '));
      expect(calls).toHaveLength(2);
      expect(calls.some((l) => l.includes(`/api/slack/${verb}`))).toBe(false);
    },
  );
});

describe('expanded Slack commands use protected requests', () => {
  const extract = (name: string) => {
    const start = SRC.indexOf(`${name}() {`);
    return SRC.slice(start, SRC.indexOf('\n}\n', start) + 3);
  };
  it('resolves @username then opens only the returned DM ID, with no post after lookup rejection', () => {
    const run = (reject: boolean) =>
      spawnSync('/bin/bash', ['-s'], {
        encoding: 'utf8',
        input: `set -euo pipefail
MUXPAD_PANE_ID=pane
MUXPAD_PANE_KEY=proof
slack_call() {
 printf 'CALL %s\\n' "$2" >&2
 case "$2" in
 /api/slack/users*) ${reject ? 'return 1' : `printf '%s' '{"user":{"id":"U123"}}'`} ;;
 /api/slack/dm) printf '%s' '{"channel":"D123"}'; printf '%s\\n' "$3" >&2 ;;
 *) return 9 ;;
 esac
}
${extract('slack_resolve_ref')}
slack_resolve_ref '@alona'
`,
      });
    const good = run(false);
    expect(good.status).toBe(0);
    expect(good.stdout.trim()).toBe('D123');
    expect(good.stderr).toContain('"user":"U123"');
    const bad = run(true);
    expect(bad.status).not.toBe(0);
    expect(bad.stderr).not.toContain('/api/slack/dm');
  });
  it.each([
    ['cmd_slack_thread', ['C123', '1.2'], '/api/slack/thread?', undefined],
    [
      'cmd_slack_react',
      ['C123', '1.2', ':eyes:', '--remove'],
      '/api/slack/react',
      { name: 'eyes', operation: 'remove', ts: '1.2', ref: 'C123' },
    ],
    [
      'cmd_slack_edit',
      ['C123', '1.2', 'literal $() & "hello"'],
      '/api/slack/edit',
      { text: 'literal $() & "hello"', ts: '1.2', ref: 'C123' },
    ],
    [
      'cmd_slack_post',
      ['C123', 'reply', '--thread=1.2'],
      '/api/slack/post',
      { text: 'reply', thread_ts: '1.2', ref: 'C123' },
    ],
  ] as const)('%s sends exact arguments', (name, args, path, fields) => {
    const result = spawnSync('/bin/bash', ['-s', '--', ...args], {
      encoding: 'utf8',
      input: `set -euo pipefail
MUXPAD_PANE_ID=pane
MUXPAD_PANE_KEY=proof
slack_require_pane() { :; }
reset_flags() { :; }
parse_flags() { for arg in "$@"; do case "$arg" in --thread=*) FLAG_thread="\${arg#--thread=}";; esac; done; }
slack_resolve_ref() { printf '%s' "$1"; }
slack_call() { printf '%s\\n' "$2" >&2; printf '%s\\n' "\${3:-}" >&2; printf '%s' '{"channel":"C123","ts":"1.2"}'; }
${extract(name)}
${name} "$@"
`,
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain(path);
    if (fields)
      expect(JSON.parse(result.stderr.split('\n')[1]!)).toMatchObject({
        pane: 'pane',
        key: 'proof',
        ...fields,
      });
  });
});

/**
 * `muxpad msgvault` — THE SAME DOOR, NOT A SECOND ONE.
 *
 * It was a pass-through for about an hour: the agent's argv handed to the real
 * binary with a read-only grant it could read. The owner named the hole —
 * "what's the benefit if the user doesn't approve?" — and he was right. The
 * threat model behind that version was wrong: approval here is about
 * CONFIDENTIALITY, not side effects, and a grant any agent can pick up
 * unattended is an agent that can read years of somebody's mail.
 *
 * So these assertions are mostly about ABSENCE, like Slack's above: no
 * credential, no path, no argv, no escape hatch.
 */
describe('msgvault goes through the broker, holding nothing', () => {
  const body = (() => {
    const fn = CODE.slice(CODE.indexOf('cmd_msgvault() {'));
    return fn.slice(0, fn.indexOf('\n}\n'));
  })();

  it('holds no credential and names no path to one', () => {
    // The grant is 0600 and owned by the broker's account; this process could
    // not read it if it tried. What matters here is that it does not try.
    expect(body).not.toMatch(/msgvault-agent-token/);
    expect(body).not.toMatch(/integrations\.json/);
    expect(body).not.toMatch(/\/usr\/local\//);
    expect(body).not.toMatch(/agent-token-file|agent-url|agent-allow-insecure/);
    expect(CODE).not.toMatch(/MSGVAULT_DECL/);
  });

  it('never execs the binary — every call is a request to the server', () => {
    expect(body).not.toMatch(/exec "/);
    expect(body).not.toMatch(/\$bin/);
    expect(body).toMatch(/slack_call GET "\/api\/msgvault\//);
    // …through the one function that waits for the approval to resolve.
    expect(CODE).toMatch(/slack_call\(\) \{/);
  });

  it('identifies the caller the same way Slack does, and cannot assert it', () => {
    // $MUXPAD_PANE_ID alone was the old hole: a value any caller can set. The
    // server-minted key beside it is what makes the id believable.
    expect(body).toMatch(/slack_require_pane/);
    expect(body).toMatch(/pane=\$MUXPAD_PANE_ID&key=\$MUXPAD_PANE_KEY/);
  });

  it('forwards argv ONLY through `run`, never from a named verb', () => {
    // This used to say "no escape to arbitrary arguments" and forbade `"$@"`
    // outright. There is an escape now, deliberately: the owner asked for an
    // argv path — "the agent produces a list of args and u just review them"
    // — and the review is in the broker, against msgvault's own `--help`
    // (broker/msgvault-argv.mjs).
    //
    // The property that still matters is narrower: a NAMED verb must keep
    // composing its own payload, so nobody can inject a flag into `search`
    // by trailing it with words.
    //
    // Since #53 the draft writes, and any read given a flag its typed route
    // does not carry, forward argv too — but ONLY into `msgvault_run_argv`,
    // which posts to the same reviewed `/run` endpoint. So the property is:
    // every forward lands at `/run`, and a typed route never carries one.
    const verbs = ['search', 'show-message', 'show-thread', 'attachment', 'stats'];
    for (const v of verbs) expect(body, v).toContain(v);
    const lines = body.split('\n').filter((l) => l.includes('"$@"'));
    expect(lines.length).toBeGreaterThan(0);
    for (const l of lines) {
      if (l.includes('for a in "$@"')) continue; // reading, not forwarding
      expect(l, l).toMatch(/msgvault_run_argv |slack_call POST \/api\/msgvault\/run /);
    }
    const helper = CODE.slice(CODE.indexOf('msgvault_run_argv() {'));
    const helperBody = helper.slice(0, helper.indexOf('\n}\n'));
    expect([...helperBody.matchAll(/\/api\/msgvault\/([a-z-]+)/g)].map((m) => m[1])).toEqual([
      'run',
    ]);
  });

  it('calls exactly these endpoints — the reads and the draft lifecycle', () => {
    // Asserted as a SET rather than by searching for forbidden words, because
    // `senders` contains "send" and a test that fails on a reading verb is a
    // test somebody edits away.
    const called = new Set([...body.matchAll(/\/api\/msgvault\/([a-z-]+)/g)].map((m) => m[1]));
    // `senders`, `meetings` and `person` were advertised and cannot work
    // against agent-delegated msgvault — verified against the real binary:
    // delegated mode refuses `list-senders` and `person get`, and the
    // agent-token permission set has no contacts scope at all. A verb the CLI
    // offers and the tool refuses is a dialog asking for something that
    // cannot happen.
    // `draft-compose` IS here now, and it has its own endpoint rather than
    // riding `run`. It cannot work through the argv path and never could:
    // msgvault refuses a compose with no destination, and the argv gate
    // refuses `--account`/`--from`/`--source-id` from an agent on purpose —
    // so every spelling was refused by one side or the other and came back
    // as a bare `invalid_args`. The typed route lets the broker fill the
    // mailbox in from config. Whether the SOURCE then honours it is a
    // separate matter: a Gmail source answers `draft_disabled`, and that
    // refusal is passed back verbatim.
    // The draft verbs are five now — compose, reply, read, update, delete —
    // and they ride the same msgvault approval as the reads, because none of
    // them can send.
    expect([...called].sort()).toEqual([
      'attachment',
      // Every attachment on one message, in one approval. A content hash is
      // learnable only from an approved read, so the per-file verb alone
      // meant two dialogs and an agent copying hex between them.
      'attachments',
      'calendar-conflicts',
      'calendar-create',
      'calendar-delete',
      'calendar-freebusy',
      'calendar-update',
      'draft-compose',
      // draft-edit/-delete go through `run` (msgvault_run_argv).
      'draft-get',
      'draft-reply',
      'message',
      'run',
      'search',
      'stats',
      'thread',
    ]);
    // AND THE THING THAT MUST STAY TRUE: nothing here sends. A draft lands in
    // the owner's own mailbox; the grant carries draft permissions and no
    // send permission, and muxpad asks for no send verb.
    expect([...called].filter((v) => /^(send|post|invite)/.test(v as string))).toEqual([]);
  });

  /**
   * THE CONFIGURED CALENDAR HAS TO BE REACHABLE, or it is not a default.
   *
   * The broker falls back to `msgvault.defaultCalendar` when no account is
   * given — and an agent CANNOT give one, because the accounts listing is
   * refused to delegated callers. A review found all three layers demanding
   * the thing only the owner knows: this CLI refused before making a request,
   * the route's schema required it, and so the broker's fallback had never
   * once executed. That is the shape of "there is always something else that
   * prevents it from working", and it is why this test goes through the CLI
   * rather than calling the resolver directly.
   */
  it('lets the calendar verbs go out with no --account, so the configured one is used', () => {
    const run = (verb: string, args: string) =>
      spawnSync(
        'bash',
        [
          '-c',
          `
      require_jq() { :; }
      # The funnel's far end: print the body instead of making the request.
      slack_call() { printf '%s' "$3"; }
      MUXPAD_PANE_ID=pane MUXPAD_PANE_KEY=key
      ${SRC.slice(SRC.indexOf('cmd_msgvault() {'), SRC.indexOf('\n}\n', SRC.indexOf('cmd_msgvault() {')) + 3)}
      cmd_msgvault ${verb} ${args}
    `,
        ],
        { encoding: 'utf8' },
      );

    const window = '--start=2026-11-26T09:00 --end=2026-11-26T18:00 --tz=America/Los_Angeles';
    for (const [verb, args] of [
      ['calendar-freebusy', window],
      ['calendar-conflicts', window],
      ['calendar-create', `--summary=Lunch ${window}`],
      ['calendar-delete', '--event=abc'],
      ['calendar-update', '--event=abc --summary=Moved'],
    ] as const) {
      const r = run(verb, args);
      expect(r.stderr).not.toMatch(/needs --account/);
      expect(r.status).toBe(0);
      // Absent, not invented, and not sent blank: the key is omitted, which
      // is the absence the broker's fallback looks for. What must never
      // happen is this CLI choosing an account on the owner's behalf.
      expect(JSON.parse(r.stdout)).not.toHaveProperty('account');
    }

    // Given one, it travels.
    const named = run('calendar-delete', '--event=abc --account=owner@example.com');
    expect(JSON.parse(named.stdout).account).toBe('owner@example.com');

    // And it is still refused where a value IS required.
    expect(run('calendar-freebusy', '--tz=America/Los_Angeles').stderr).toMatch(/needs --start/);
    expect(run('calendar-delete', '').stderr).toMatch(/needs --event/);
  });

  it('says in its own help that each call is approved', () => {
    const usage = CODE.slice(CODE.indexOf('msgvault_usage() {'));
    expect(usage.slice(0, usage.indexOf('\n}\n'))).toMatch(/approve/i);
  });

  it('labels its own errors, rather than calling itself Slack', () => {
    // `slack_call` is the generic approval wait loop; only the word was
    // Slack's. An archive refusal that printed "muxpad: slack:" would be the
    // prompt naming the wrong system, one layer down.
    expect(body).toMatch(/BROKER_LABEL=msgvault/);
    expect(CODE).toMatch(/BROKER_LABEL=slack/);
    expect(CODE).not.toMatch(/printf 'muxpad: slack: %s/);
  });
});

describe('a connector names itself', () => {
  it('sets its label before any check can speak for it', () => {
    // `slack_require_pane` and `slack_ident` report in $BROKER_LABEL, and
    // cmd_msgvault set the label AFTER calling them — so an archive call that
    // could not identify its pane answered "muxpad: slack: works only from
    // inside a muxpad pane". The prompt naming the wrong system, one layer
    // further down than the dialog that did it last time.
    const fn = CODE.slice(CODE.indexOf('cmd_msgvault() {'));
    const body = fn.slice(0, fn.indexOf('\n}\n'));
    const label = body.indexOf('BROKER_LABEL=msgvault');
    expect(label).toBeGreaterThan(-1);
    for (const call of ['require_jq', 'slack_require_pane'])
      expect(label, `${call} runs before the label is set`).toBeLessThan(body.indexOf(call));
    // …and neither of those two hardcodes a connector name any more.
    expect(CODE).not.toMatch(/muxpad: slack: works only from inside/);
    expect(CODE).not.toMatch(/muxpad: slack: this pane cannot prove/);
  });
});

describe('a failure always says why', () => {
  it('never prints a bare label — the VM printed exactly "muxpad: slack:"', () => {
    // `jq -r '.error.message // "x"'` falls back only when the FIELD is null.
    // When the body is not JSON at all, jq fails, `2>/dev/null` eats the
    // complaint, and the substitution is EMPTY. That is what the Trayo VM
    // saw, twice: a label, a colon, and nothing — the body was a node-link
    // 404, which is not JSON.
    const call = CODE.slice(CODE.indexOf('slack_call() {'));
    const branch = call.slice(0, call.indexOf('\n}\n'));
    // Three sources, in order, and the last cannot be empty.
    expect(branch).toMatch(/\.error\.message \/\/ empty/);
    expect(branch).toMatch(/head -c 200 \| head -1/);
    expect(branch).toMatch(/why="HTTP \$status"/);
    // The old form, which could produce nothing at all, is gone.
    expect(branch).not.toMatch(/\.error\.message \/\/ "request failed"/);
  });

  it('names the URL only when the body did not explain itself', () => {
    // A node-link 404 and a server 404 read identically otherwise, and the
    // path is what tells them apart — but repeating it after a real refusal
    // is noise.
    const call = CODE.slice(CODE.indexOf('slack_call() {'));
    const branch = call.slice(0, call.indexOf('\n}\n'));
    expect(branch).toMatch(/\[ -n "\$structured" \] \|\| printf ' {2}while calling/);
  });
});

/**
 * ── EVERY ENDPOINT THE CLI CALLS MUST EXIST ──────────────────────────────
 *
 * `/api/msgvault/run` shipped with a CLI verb, a broker action, a registry
 * entry, a label, instructions and a pinned endpoint list — and no route.
 * The edit that was meant to add it anchored on text that was not there and
 * silently did nothing. 3,808 tests passed; the first real call answered
 * `route not found`.
 *
 * Each half was tested against itself and nothing tested the seam. This is
 * the seam.
 */
describe('the CLI and the server agree on what exists', () => {
  const routes = readFileSync(
    resolve(dirname(fileURLToPath(import.meta.url)), 'routes/slack.ts'),
    'utf8',
  );
  // The msgvault half of the CLI, sliced the same way its own suite does.
  const cliBody = (() => {
    const fn = CODE.slice(CODE.indexOf('cmd_msgvault() {'));
    return fn.slice(0, fn.indexOf('\n}\n'));
  })();
  it('serves every /api/msgvault path the CLI can call', () => {
    const cli = new Set(
      [...cliBody.matchAll(/\/api\/msgvault\/([a-z-]+)/g)].map((m) => m[1] as string),
    );
    // Routes are registered as `archive.post('/x'`, `archive.get('/x'` or
    // from a table of `['/x', 'msgvault.x']` pairs — all three spellings.
    const served = new Set(
      [...routes.matchAll(/archive\.(?:post|get)\('\/([a-z-]+)'/g)]
        .map((m) => m[1] as string)
        .concat([...routes.matchAll(/\['\/([a-z-]+)',\s*'msgvault\./g)].map((m) => m[1] as string)),
    );
    const missing = [...cli].filter((p) => !served.has(p)).sort();
    expect(missing, 'the CLI calls these and the server does not serve them').toEqual([]);
  });
});

/**
 * ── ONE VERB, TWO PRODUCTS, AND THE MERGE THAT KEPT ONLY ONE ────────────
 *
 * Personal Slack posts as the owner through the broker and waits for his
 * passkey. Team Slack posts as a workspace bot and waits for nobody. When the
 * two codebases became one, `cmd_slack` was a conflict resolved by taking the
 * team side — and every personal `cmd_slack_*` function survived BELOW it,
 * complete, unreachable, with nothing failing. `muxpad slack post` on this
 * machine would have gone out as a bot, unapproved, under no name.
 *
 * Nothing caught it: the credential assertions above still passed (the text
 * they check is about absence), and no test asked whether the function that
 * dispatches reaches the functions that exist. So this does, structurally —
 * an orphaned implementation is the failure mode here, and it is invisible to
 * any test that only exercises the path it can still reach.
 */
describe('the slack verb dispatches on the INSTALL, not on a guess', () => {
  const body = (name: string) => {
    const start = SRC.indexOf(`\n${name}() {`);
    expect(start, `${name} is not defined`).toBeGreaterThan(-1);
    const end = SRC.indexOf('\n}\n', start);
    return SRC.slice(start, end);
  };

  it('asks the server which install it is, and has both arms', () => {
    const dispatch = body('cmd_slack');
    expect(dispatch).toContain('muxpad_server_mode');
    expect(dispatch).toContain('cmd_slack_team');
    expect(dispatch).toContain('cmd_slack_personal');
  });

  it('falls back to PERSONAL when the server cannot be reached', () => {
    // The safe direction, and only in this direction: the personal path
    // cannot send anything without the broker and a human's passkey, so a
    // wrong guess refuses. Guessing TEAM would post, as a bot, unapproved.
    expect(body('muxpad_server_mode')).toMatch(/personal/);
    expect(body('muxpad_server_mode')).not.toMatch(/\bteam\b/);
  });

  it('leaves no cmd_slack_* function orphaned', () => {
    const defined = [...SRC.matchAll(/^(cmd_slack_[a-z_]+)\(\) \{/gm)].map((m) => m[1] as string);
    expect(defined.length).toBeGreaterThan(8);
    const reachable = `${body('cmd_slack_personal')}\n${body('cmd_slack_team')}`;
    const arms = new Set(['cmd_slack_personal', 'cmd_slack_team']);
    expect(defined.filter((n) => !arms.has(n) && !reachable.includes(n))).toEqual([]);
  });
});

/**
 * ── A VERB THAT ONLY ONE INSTALL HAS ────────────────────────────────────
 *
 * `muxpad github` is the TEAM App: `/api/github` is mounted only by
 * `mountTeamConnectors`. On a personal install every subcommand is a 404
 * waiting to happen — except `setup-git`, which talks to no server at all and
 * rewrote the CHECKOUT'S credential helper to point at that missing endpoint,
 * then printed a success line. The next `git push` asked muxpad for a
 * credential and muxpad had nowhere to ask.
 */
describe('the github verb knows which install it is on', () => {
  const body = (name: string) => {
    const start = SRC.indexOf(`\n${name}() {`);
    expect(start, `${name} is not defined`).toBeGreaterThan(-1);
    return SRC.slice(start, SRC.indexOf('\n}\n', start));
  };

  it('refuses before it reaches any subcommand, setup-git included', () => {
    const fn = body('cmd_github');
    const guard = fn.indexOf('muxpad_server_mode');
    const firstSub = fn.indexOf('case "$sub" in');
    expect(guard, 'no mode check at all').toBeGreaterThan(-1);
    expect(guard, 'the check must come BEFORE the dispatch').toBeLessThan(firstSub);
  });

  it('and setup-git is still in there — the point is the guard, not removal', () => {
    expect(body('cmd_github')).toContain('setup-git');
  });
});
