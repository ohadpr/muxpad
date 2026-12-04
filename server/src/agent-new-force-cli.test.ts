import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

/**
 * `muxpad agent new --force` and the fan-out cap's refusal (fanout-cap.ts):
 * the flag rides the POST as `force: true`, and without it a 429 from the
 * server prints its sentence and exits non-zero with no tab and no send.
 */

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'muxpad-agent-force-cli-'));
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
echo "$url" >> "${dir}/calls"
case "$url" in
  */api/tabs) printf '%s' "$body" > "${dir}/tabs-body.json"
    case "$body" in
      *'"force":true'*) printf '%s' '{"id":"t1","slug":"s1","workspace_id":"w1"}' > "$out"; printf 201 ;;
      *) printf '%s' '{"error":{"code":"fanout_cap","message":"this chat already has 8 sub-agents running — the cap is 8 per chat. Fan out in waves, or pass --force."}}' > "$out"; printf 429 ;;
    esac ;;
  */api/tabs/t1) printf '%s' '{"panes":[{"id":"p1"}]}' > "$out"; printf 200 ;;
  */send) printf '{}' > "$out"; printf 202 ;;
  *) printf '[]' > "$out"; printf 200 ;;
esac
`,
    { mode: 0o755 },
  );
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function run(args: string[]): { status: number; out: string } {
  try {
    const out = execFileSync(resolve('..', 'scripts/muxpad'), ['--json', 'agent', 'new', ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        PATH: `${dir}:${process.env.PATH}`,
        MUXPAD_API_URL: 'http://127.0.0.1:1',
        MUXPAD_TAB_ID: 'tab',
        MUXPAD_PANE_ID: 'caller',
        MUXPAD_WORKSPACE_ID: '',
      },
    });
    return { status: 0, out };
  } catch (e) {
    const err = e as { status?: number; stdout?: string; stderr?: string };
    return { status: err.status ?? 1, out: `${err.stdout ?? ''}${err.stderr ?? ''}` };
  }
}
const sent = () => JSON.parse(readFileSync(join(dir, 'tabs-body.json'), 'utf8'));
const calls = () => readFileSync(join(dir, 'calls'), 'utf8');

describe('muxpad agent new over the fan-out cap', () => {
  it('prints the server’s sentence and exits non-zero, sending nothing', () => {
    const r = run(['do the thing']);
    expect(r.status).not.toBe(0);
    expect(r.out).toMatch(/HTTP 429/);
    expect(r.out).toMatch(/Fan out in waves, or pass --force/);
    expect(sent().force).toBeUndefined();
    expect(calls()).not.toMatch(/\/send/);
  });

  it('--force asks the server to start it anyway, and the brief stays the brief', () => {
    const r = run(['--force', 'do the thing']);
    expect(r.status, r.out).toBe(0);
    expect(sent()).toMatchObject({ force: true, spawned_by_pane: 'caller' });
    expect(JSON.parse(r.out)).toMatchObject({ pane_id: 'p1' });
  });

  it('--new --force: no reuse, fresh worker even over the cap', () => {
    const r = run(['--new', '--force', '--name=audit billing', 'do the thing']);
    expect(r.status, r.out).toBe(0);
    expect(sent()).toMatchObject({ force: true, name: 'audit billing' });
    expect(sent().reuse_named).toBeUndefined();
  });

  it('--force alone with a --name still asks to reuse first', () => {
    const r = run(['--force', '--name=audit billing', 'do the thing']);
    expect(r.status, r.out).toBe(0);
    expect(sent()).toMatchObject({ force: true, reuse_named: true });
  });
});
