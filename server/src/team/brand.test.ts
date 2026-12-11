import { afterEach, describe, expect, it, vi } from 'vitest';
import { teamManifest, teamName, teamShell } from './brand.js';

const SHELL = `<!doctype html>
<html lang="en">
  <head>
    <title>muxpad</title>
    <link rel="icon" type="image/svg+xml" href="/favicon.svg" />
    <meta name="apple-mobile-web-app-title" content="muxpad" />
  </head>
</html>`;

afterEach(() => vi.unstubAllEnvs());

describe('identity batch: a team server is branded as one', () => {
  it('team mode: "muxpad team", the team favicon, and the mark the web reads', () => {
    vi.stubEnv('MUXPAD_AUTH_MODE', 'proxy');
    vi.stubEnv('MUXPAD_TEAM_NAME', 'Acme "Co"');
    const html = teamShell(SHELL);
    expect(html).toContain('<html lang="en" data-team="1" data-team-name="Acme &quot;Co&quot;">');
    expect(html).toContain('<title>muxpad team</title>');
    expect(html).toContain('href="/favicon-team.svg"');
    expect(html).toContain('content="muxpad team"');
    expect(teamManifest({ name: 'muxpad' }).name).toBe('muxpad team');
  });

  it('single-user mode is byte-for-byte unchanged', () => {
    vi.stubEnv('MUXPAD_AUTH_MODE', 'off');
    expect(teamShell(SHELL)).toBe(SHELL);
    expect(teamManifest({ name: 'muxpad' }).name).toBe('muxpad');
  });

  it('the pill names Trayo unless told otherwise', () => {
    expect(teamName({})).toBe('Trayo');
    expect(teamName({ MUXPAD_TEAM_NAME: ' Ops ' })).toBe('Ops');
  });
});
