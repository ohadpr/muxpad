import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

/**
 * `muxpad agent new --name=X` asks the server to reuse a live same-named
 * child (`reuse_named`); `--new` does not. When the server answers
 * `reused: true` the brief goes to that child's pane and the CLI says so.
 */

let dir: string;
function fakeCurl(reused: boolean) {
  const created = reused
    ? '{"id":"t1","slug":"s1","workspace_id":"w1","reused":true}'
    : '{"id":"t1","slug":"s1","workspace_id":"w1"}';
  writeFileSync(
    join(dir, 'curl'),
    `#!/bin/bash
out=/dev/stdout; body=''; url=''
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    --data) body="$2"; shift 2 ;;
    -w|-X|-H|--max-time) shift 2 ;;
    http*) url="$1"; shift ;;
    *) shift ;;
  esac
done
case "$url" in
  */api/tabs) printf '%s' "$body" > "${dir}/tabs-body.json"
    printf '%s' '${created}' > "$out"; printf 201 ;;
  */api/tabs/t1) printf '%s' '{"panes":[{"id":"p1"}]}' > "$out"; printf 200 ;;
  */send) printf '%s' "$body" >> "${dir}/sends"; echo >> "${dir}/sends"; printf '{}' > "$out"; printf 202 ;;
  *) printf '[]' > "$out"; printf 200 ;;
esac
`,
    { mode: 0o755 },
  );
}
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'muxpad-agent-reuse-cli-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function run(args: string[], json = true): { status: number; out: string } {
  try {
    const out = execFileSync(
      resolve('..', 'scripts/muxpad'),
      [...(json ? ['--json'] : []), 'agent', 'new', ...args],
      {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          PATH: `${dir}:${process.env.PATH}`,
          MUXPAD_API_URL: 'http://127.0.0.1:1',
          MUXPAD_TAB_ID: 'tab',
          MUXPAD_PANE_ID: 'caller',
          MUXPAD_WORKSPACE_ID: '',
          NO_COLOR: '1',
        },
      },
    );
    return { status: 0, out };
  } catch (e) {
    const err = e as { status?: number; stdout?: string; stderr?: string };
    return { status: err.status ?? 1, out: `${err.stdout ?? ''}${err.stderr ?? ''}` };
  }
}
const sent = () => JSON.parse(readFileSync(join(dir, 'tabs-body.json'), 'utf8'));
const sends = () =>
  readFileSync(join(dir, 'sends'), 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));

describe('muxpad agent new --name reuse', () => {
  it('--name asks for reuse; --new and an unnamed spawn do not', () => {
    fakeCurl(false);
    expect(run(['--name=audit billing', 'go']).status).toBe(0);
    expect(sent()).toMatchObject({ name: 'audit billing', reuse_named: true });
    expect(run(['--new', '--name=audit billing', 'go']).status).toBe(0);
    expect(sent()).not.toHaveProperty('reuse_named');
    expect(run(['go']).status).toBe(0);
    expect(sent()).not.toHaveProperty('reuse_named');
  });

  it('a reused child gets the brief and the CLI says it was reused', () => {
    fakeCurl(true);
    const r = run(['--name=audit billing', 'the brief']);
    expect(r.status, r.out).toBe(0);
    expect(JSON.parse(r.out)).toEqual({ tab_id: 't1', pane_id: 'p1', reused: true });
    expect(sends()).toEqual([{ text: 'the brief', from_pane: 'caller' }]);
    const human = run(['--name=audit billing', 'again'], false);
    expect(human.status, human.out).toBe(0);
    expect(human.out).toContain('reused live sub-agent "audit billing"');
    expect(human.out).toContain('p1');
  });
});
