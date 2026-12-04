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

  it('a new file under broker/ fails, with no keyword in it', () => {
    const r = gate(fixture({ 'broker/mail.ts': 'export const x = 1;\n' }));
    expect(r.code).toBe(1);
    expect(r.out).toContain('broker/mail.ts');
  });

  it('a personal-identity instruction in an untouched topic fails', () => {
    const r = gate(
      fixture({
        'server/src/agent-instructions.ts': 'Send Slack messages under your own account.\n',
      }),
    );
    expect(r.code).toBe(1);
    expect(r.out).toContain('under your own account');
  });

  it('a msgvault CLI verb fails', () => {
    const r = gate(fixture({ 'scripts/muxpad': 'cmd_msgvault() {\n  :\n}\n' }));
    expect(r.code).toBe(1);
  });
});
