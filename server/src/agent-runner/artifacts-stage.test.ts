import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { stageForSharing } from './artifacts-stage.js';

describe('stageForSharing (review R3, live #2)', () => {
  const base = mkdtempSync(join(tmpdir(), 'muxpad-stage-'));
  const art = join(base, 'art');
  mkdirSync(art);
  const outside = join(base, 'report.pdf');
  writeFileSync(outside, 'PDF');

  it('copies a file from outside the artifacts dir into it, and cleans up after', () => {
    const s = stageForSharing(outside, art);
    expect(s.path.startsWith(art)).toBe(true);
    expect(readFileSync(s.path, 'utf8')).toBe('PDF');
    s.done();
    expect(existsSync(dirname(s.path))).toBe(false);
  });

  it('leaves a file already inside it, and solo mode, alone', () => {
    const inside = join(art, 'x.png');
    writeFileSync(inside, 'PNG');
    expect(stageForSharing(inside, art).path).toBe(inside);
    expect(stageForSharing(outside, undefined).path).toBe(outside);
  });
});
