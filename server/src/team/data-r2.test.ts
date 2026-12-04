import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { apiCredential, initApiAuth, rotateForTeamMode } from '../api-auth.js';

/**
 * Review R2 — upgrades and the data directory (data-upgrade D1 = fix-bypass F7).
 */
const home = mkdtempSync(join(tmpdir(), 'muxpad-data-r2-home-'));
afterAll(() => initApiAuth(home));

describe('D1/F7: a key from before the browser-issued marker existed dies on the first team boot', () => {
  it('an upstream-shaped data dir (key, no marker) is rotated once, then left alone', () => {
    const d = mkdtempSync(join(tmpdir(), 'muxpad-r2-rot-'));
    // Upstream handed this to a browser as a cookie and never wrote a marker.
    const legacy = 'a'.repeat(64);
    writeFileSync(join(d, 'api-secret'), `${legacy}\n`, { mode: 0o600 });
    initApiAuth(d);
    expect(apiCredential()).toBe(legacy);
    expect(rotateForTeamMode(d)).toBe(true);
    const fresh = apiCredential();
    expect(fresh).not.toBe(legacy);
    expect(readFileSync(join(d, 'api-secret'), 'utf8').trim()).toBe(fresh);
    // Second team boot: no needless rotation.
    initApiAuth(d);
    expect(rotateForTeamMode(d)).toBe(false);
    expect(apiCredential()).toBe(fresh);
  });

  it('a browser-issued marker after adoption (a stint back in solo mode) rotates again', () => {
    const d = mkdtempSync(join(tmpdir(), 'muxpad-r2-rot2-'));
    initApiAuth(d);
    expect(rotateForTeamMode(d)).toBe(true);
    const adopted = apiCredential();
    writeFileSync(join(d, 'api-secret.browser-issued'), '1\n');
    expect(rotateForTeamMode(d)).toBe(true);
    expect(apiCredential()).not.toBe(adopted);
    expect(existsSync(join(d, 'api-secret.browser-issued'))).toBe(false);
  });
});
