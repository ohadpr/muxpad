import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';

// `muxpad agent fork` against a fake curl: every request is logged as one TSV
// line and answered from a canned table by URL. No listener.
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'muxpad-fork-cli-'));
  writeFileSync(
    join(dir, 'curl'),
    `#!/bin/bash
method=GET; body=''; out=/dev/stdout
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    -X) method="$2"; shift 2 ;;
    --data) body="$2"; shift 2 ;;
    -w|-H) shift 2 ;;
    -*) shift ;;
    *) url="$1"; shift ;;
  esac
done
printf '%s\\t%s\\t%s\\n' "$method" "$url" "$body" >> "${dir}/log"
case "$url" in
  */api/workspaces*)
    printf '[{"id":"ws1","slug":"main"}]' > "$out"; printf 200 ;;
  *)
    printf '{"id":"t1","slug":"try-b","name":"try B","workspace_id":"ws1","panes":[{"id":"p9"}]}' > "$out"; printf 201 ;;
esac
`,
    { mode: 0o755 },
  );
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function run(args: string[], env: Record<string, string> = {}): string {
  return execFileSync(resolve('..', 'scripts/muxpad'), args, {
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${dir}:${process.env.PATH}`,
      MUXPAD_API_URL: 'http://127.0.0.1:1',
      MUXPAD_PANE_ID: '',
      NO_COLOR: '1',
      ...env,
    },
  });
}

const requests = () =>
  readFileSync(join(dir, 'log'), 'utf8')
    .trim()
    .split('\n')
    .map((l) => {
      const [method, url, body] = l.split('\t');
      return { method, url, body: body ? JSON.parse(body) : null };
    });

it('forks the whole current chat, optionally with a custom name', () => {
  const out = JSON.parse(
    run(['--json', 'agent', 'fork', '--name=try B'], { MUXPAD_PANE_ID: 'p1' }),
  );
  expect(out).toMatchObject({ tab_id: 't1', pane_id: 'p9' });
  const post = requests().find((r) => r.method === 'POST');
  expect(post?.url).toMatch(/\/api\/agent-sessions\/p1\/fork$/);
  expect(post?.body).toEqual({ name: 'try B' });
});

it('sends an empty body when no name is given', () => {
  run(['--json', 'agent', 'fork', 'p2']);
  const post = requests().find((r) => r.method === 'POST');
  expect(post?.url).toMatch(/\/api\/agent-sessions\/p2\/fork$/);
  expect(post?.body).toEqual({});
});

it('answers --help without calling the server', () => {
  expect(run(['agent', 'fork', '--help'])).toMatch(/usage: muxpad agent fork/);
});
