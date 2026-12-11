import { afterEach, describe, expect, it, vi } from 'vitest';
import { sanitizeEnv } from '../runtime/PaneRuntime.js';
import { githubConfig } from './connectors/github-app.js';
import { slackToken } from './connectors/slack-bot.js';
import { teamAuthConfig } from './identity.js';
import {
  SERVICE_SECRET_VARS,
  __resetServiceSecretsForTest,
  captureServiceSecrets,
  dropServiceSecrets,
} from './service-secrets.js';

/**
 * Review R1, C1/L1 (critical): connector and proxy secrets must not reach a
 * pane's environment — a pane's output streams to every browser watching it.
 */
afterEach(() => {
  vi.unstubAllEnvs();
  __resetServiceSecretsForTest();
});

const fake = {
  MUXPAD_SLACK_BOT_TOKEN: 'xoxb-fake-slack',
  MUXPAD_GITHUB_APP_PRIVATE_KEY: '-----BEGIN RSA PRIVATE KEY-----fake',
  MUXPAD_GITHUB_APP_PRIVATE_KEY_FILE: '/srv/muxpad/gh.pem',
  MUXPAD_AUTH_PROXY_SECRET: 'proxy-secret-0123456789',
};

describe('service secrets', () => {
  it('the pane spawn env drops every one, and keeps ordinary settings', () => {
    const env = sanitizeEnv({ ...fake, PATH: '/bin', MUXPAD_AUTH_MODE: 'proxy', HOME: '/h' });
    for (const k of SERVICE_SECRET_VARS) expect(env, k).not.toHaveProperty(k);
    expect(env).toMatchObject({ PATH: '/bin', MUXPAD_AUTH_MODE: 'proxy', HOME: '/h' });
  });

  it('boot moves them out of process.env, and the connectors still read them', () => {
    const { MUXPAD_GITHUB_APP_PRIVATE_KEY_FILE: _file, ...inline } = fake;
    for (const [k, v] of Object.entries(inline)) vi.stubEnv(k, v);
    vi.stubEnv('MUXPAD_GITHUB_APP_ID', '1');
    vi.stubEnv('MUXPAD_GITHUB_APP_INSTALLATION_ID', '2');
    captureServiceSecrets();
    for (const k of SERVICE_SECRET_VARS) expect(process.env[k], k).toBeUndefined();
    expect(slackToken()).toBe('xoxb-fake-slack');
    expect(teamAuthConfig().proxySecret).toBe('proxy-secret-0123456789');
    expect(githubConfig()?.privateKey).toContain('fake');
  });

  it('ptyd drops them without keeping them', () => {
    for (const [k, v] of Object.entries(fake)) vi.stubEnv(k, v);
    dropServiceSecrets();
    for (const k of SERVICE_SECRET_VARS) expect(process.env[k], k).toBeUndefined();
    expect(slackToken()).toBeNull();
  });
});
