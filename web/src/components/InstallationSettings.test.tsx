import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { InstallationSettings } from './InstallationSettings';

/**
 * The page shows checks as checks — a state, what was found, what to do —
 * and never a secret's value, whatever the server sends.
 */
const overview = {
  auth: {
    mode: 'tailscale',
    you: {
      kind: 'user',
      login: 'boss@example.com',
      role: 'admin',
      admin: true,
      configuredAdmin: true,
      how: 'Tailscale sign-in.',
    },
    admins: ['boss@example.com'],
    allowedDomains: [],
    allowedEmails: [],
    host: '127.0.0.1',
  },
  environment: [
    {
      name: 'MUXPAD_OPENAI_API_KEY',
      group: 'Voice',
      what: 'key',
      value: null,
      set: true,
      secret: true,
    },
    {
      name: 'MUXPAD_PORT',
      group: 'Network',
      what: 'port',
      value: null,
      set: false,
      secret: false,
      fallback: '7777',
    },
  ],
  data: { dataDir: '/d', defaultInstall: true, freeBytes: 5e9, totalBytes: 5e11, retention: [] },
  publish: { env: null, pinned: null, publicPort: 7778 },
  browser: {
    path: '/d/browser-remote.json',
    state: 'ignored',
    provider: 'ftp://x',
    problem: 'its "provider" is not an http(s) url',
  },
  integrations: {
    path: '/Library/muxpad/integrations.json',
    file: 'ok',
    msgvault: { home: '/h', account: '_mv', draftSourceId: 1 },
    checks: [
      {
        id: 'draft-grant',
        question: 'Does msgvault grant drafting on source 1?',
        state: 'unknown',
        found: 'muxpad cannot read msgvault’s config',
        remedy: 'sudo grep drafts',
      },
    ],
  },
};

let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (url === '/api/install') return Response.json(overview);
      if (url.startsWith('/api/publish/base'))
        return Response.json({
          url: 'https://box.ts.net:8443',
          source: 'tailnet',
          reachable: true,
          durability: 'tailnet',
        });
      return new Response('{}', { status: 404 });
    }),
  );
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it('shows the ignored browser file as ignored, with why, and checks with their remedy', async () => {
  await act(async () => root.render(<InstallationSettings active />));
  const text = host.textContent ?? '';
  expect(text).toContain('IGNORED');
  expect(text).toContain('is not an http(s) url');
  expect(text).toContain('Does msgvault grant drafting on source 1?');
  expect(text).toContain('sudo grep drafts');
  expect(host.querySelector('.install-check--unknown')).toBeTruthy();
  expect(text).toContain('boss@example.com');
  expect(text).toContain('https://box.ts.net:8443');
});

it('a set secret reads "set" and nothing else', async () => {
  await act(async () => root.render(<InstallationSettings active />));
  const row = [...host.querySelectorAll('tr')].find((r) =>
    r.textContent?.includes('MUXPAD_OPENAI_API_KEY'),
  );
  expect(row?.querySelectorAll('td')[1]?.textContent).toBe('set');
});
