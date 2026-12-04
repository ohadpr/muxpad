import { mkdirSync, mkdtempSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { lockDownDataDir } from './data-perms.js';

const mode = (p: string) => statSync(p).mode & 0o777;
const saved = process.umask();
afterEach(() => process.umask(saved));

describe('live #10: a team data dir is 0700/0600', () => {
  it('locks down what exists and what is created after', () => {
    const base = mkdtempSync(join(tmpdir(), 'muxpad-perms-'));
    const d = join(base, 'data');
    mkdirSync(join(d, 'agent-logs', 'x'), { recursive: true, mode: 0o755 });
    writeFileSync(join(d, 'db.sqlite'), 'x', { mode: 0o644 });
    writeFileSync(join(d, 'agent-logs', 'x', 'log.txt'), 'x', { mode: 0o644 });
    process.umask(0o022);
    lockDownDataDir(d);
    expect(mode(d)).toBe(0o700);
    expect(mode(join(d, 'db.sqlite'))).toBe(0o600);
    expect(mode(join(d, 'agent-logs'))).toBe(0o700);
    expect(mode(join(d, 'agent-logs', 'x', 'log.txt'))).toBe(0o600);
    writeFileSync(join(d, 'archive.sqlite'), 'x');
    mkdirSync(join(d, 'public'));
    expect(mode(join(d, 'archive.sqlite'))).toBe(0o600);
    expect(mode(join(d, 'public'))).toBe(0o700);
  });
});
