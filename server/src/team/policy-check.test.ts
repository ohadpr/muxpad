import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Review R1, L4: the merge gate checks the whole tree — a cleanly merged new
 * file in a new path, or a new sentence in an untouched help topic, fails it.
 */
const SCRIPT = resolve('..', 'scripts/team-policy-check.mjs');

function gate(root?: string): { code: number; out: string } {
  try {
    const out = execFileSync('node', [SCRIPT, ...(root ? ['--root', root] : [])], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { code: 0, out };
  } catch (e) {
    const err = e as { status?: number; stderr?: string };
    return { code: err.status ?? 1, out: err.stderr ?? '' };
  }
}

function fixture(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'muxpad-policy-'));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

describe('team policy check', () => {
  it('this tree is clean', () => {
    expect(gate()).toMatchObject({ code: 0 });
  });

  // ── WHAT THIS GATE STOPPED CHECKING, AND WHY ──────────────────────────
  //
  // It used to fail on a file under `broker/` or a `cmd_msgvault` verb: the
  // fork's rule was that the personal features stay DELETED. One codebase
  // keeps them and gates them, so that rule would now fail forever and teach
  // people to pass --no-verify. The replacement is below — the personal
  // routes have exactly one mount site — plus a typed check that the TEAM
  // selection of the instructions carries no personal voice
  // (team/instructions.test.ts), which a text scan cannot do now that one
  // file holds both.

  it('a SECOND mount of a personal namespace fails, wherever it hides', () => {
    const r = gate(
      fixture({
        'server/src/routes/extra.ts': "app.route('/api/slack', somethingElse());\n",
      }),
    );
    expect(r.code).toBe(1);
    expect(r.out).toContain('outside server/src/personal-features.ts');
  });

  it('the seam itself may mount them — it is the door', () => {
    const r = gate(
      fixture({
        'server/src/personal-features.ts': "app.route('/api/slack', connectors.slack);\n",
      }),
    );
    expect(r).toMatchObject({ code: 0 });
  });

  it('a TEST that mentions the mount is not a violation', () => {
    // Otherwise every route test that asserts the path becomes a gate
    // failure, which is how a gate gets switched off.
    const r = gate(
      fixture({ 'server/src/routes/x.test.ts': "app.route('/api/msgvault', y());\n" }),
    );
    expect(r).toMatchObject({ code: 0 });
  });
});
