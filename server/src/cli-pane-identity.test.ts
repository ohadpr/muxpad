import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

/**
 * Review R1, I4: inside a pane the CLI always NAMES its pane, so that with
 * team sign-in on a missing or wrong pane key is a refusal (identity.ts) —
 * never the install key's rights because the key file happened to be readable.
 * Also accepts MUXPAD_PANE_PROOF, the spelling some launchers pass.
 */
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'muxpad-cli-id-'));
  writeFileSync(join(dir, 'api-secret'), 'installkey\n');
  // Record every header the wrapper adds; answer 200 with an empty list.
  writeFileSync(
    join(dir, 'curl'),
    `#!/bin/bash
out=/dev/null
while [ "$#" -gt 0 ]; do
  case "$1" in
    -H) printf '%s\\n' "$2" >> "${dir}/headers"; shift 2 ;;
    -o) out="$2"; shift 2 ;;
    *) shift ;;
  esac
done
printf '[]' > "$out"
printf 200
`,
    { mode: 0o755 },
  );
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function headers(env: Record<string, string>): string[] {
  try {
    execFileSync(resolve('..', 'scripts/muxpad'), ['--json', 'workspace', 'list'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        PATH: `${dir}:${process.env.PATH}`,
        MUXPAD_API_URL: 'http://127.0.0.1:1',
        MUXPAD_DATA_DIR: dir,
        MUXPAD_PANE_ID: '',
        MUXPAD_PANE_KEY: '',
        MUXPAD_PANE_PROOF: '',
        ...env,
      },
    });
  } catch {
    /* the verb's own output does not matter here */
  }
  try {
    return readFileSync(join(dir, 'headers'), 'utf8').trim().split('\n');
  } catch {
    return [];
  }
}

describe('CLI identity inside a pane', () => {
  it('names the pane even when it has no key', () => {
    const h = headers({ MUXPAD_PANE_ID: '01P' });
    expect(h).toContain('x-muxpad-pane: 01P');
    expect(h.some((l) => l.startsWith('x-muxpad-pane-key'))).toBe(false);
  });

  it('falls back to MUXPAD_PANE_PROOF for the key', () => {
    const h = headers({ MUXPAD_PANE_ID: '01P', MUXPAD_PANE_PROOF: 'abc123' });
    expect(h).toContain('x-muxpad-pane-key: abc123');
  });

  it('outside a pane, it is the install', () => {
    const h = headers({});
    expect(h).toContain('x-muxpad-key: installkey');
    expect(h.some((l) => l.startsWith('x-muxpad-pane'))).toBe(false);
  });
});
