import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
// The broker's own pickers: the server's mirror must agree with them exactly.
// @ts-expect-error — plain .mjs, no types
import { pickDraftAccount, pickDraftSourceId } from '../../../broker/msgvault.mjs';
import { SANDBOX } from '../public-server.js';
import { overall } from './check.js';
import {
  DRAFT_ACCOUNT_PLACEHOLDER,
  draftChecks,
  draftDestination,
  proposeIntegrations,
} from './integrations.js';
import { type TlsFacts, checkPublicBase } from './publish-check.js';
import { checkRemoteProvider, classifyBrowser, redactUrl } from './remote-browser.js';

const goodTls: TlsFacts = {
  authorized: true,
  authorizationError: null,
  subject: 'art.example.com',
  altNames: 'DNS:art.example.com',
  issuer: "Let's Encrypt",
  validTo: 'Jan  1 00:00:00 2099 GMT',
  identityError: null,
};

function fakeFetch(routes: Record<string, () => Response>): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = String(input);
    const hit = routes[url];
    if (!hit) throw new Error(`fetch failed (unrouted ${url})`);
    return hit();
  }) as typeof fetch;
}
const muxpadRoot = () =>
  new Response('not found', { status: 404, headers: { 'content-security-policy': SANDBOX } });

describe('artifact domain check', () => {
  it('a junk value stops at the format check', async () => {
    const r = await checkPublicBase('art.example.com/path');
    expect(r.url).toBeNull();
    expect(r.checks[0]).toMatchObject({ id: 'format', state: 'blocked' });
  });

  it('a real domain that resolves, has a good cert, is muxpad and serves the same bytes is all ok', async () => {
    const pub = mkdtempSync(join(tmpdir(), 'mx-pub-'));
    mkdirSync(join(pub, 'hello'));
    writeFileSync(join(pub, 'hello', 'index.html'), 'hi');
    const r = await checkPublicBase('https://art.example.com', {
      lookup: async () => ['203.0.113.5'],
      tls: async () => goodTls,
      publicDir: pub,
      localOrigin: 'http://127.0.0.1:7778',
      fetchImpl: fakeFetch({
        'https://art.example.com/': muxpadRoot,
        'http://127.0.0.1:7778/hello/': () => new Response('hi'),
        'https://art.example.com/hello/': () => new Response('hi'),
      }),
    });
    expect(r.checks.map((c) => [c.id, c.state])).toEqual([
      ['format', 'ok'],
      ['dns', 'ok'],
      ['tls', 'ok'],
      ['serves', 'ok'],
      ['artifact', 'ok'],
    ]);
  });

  it('a name that does not resolve says so and stops', async () => {
    const r = await checkPublicBase('https://gone-name-here.trycloudflare.com', {
      lookup: async () => {
        throw Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' });
      },
    });
    expect(r.checks.find((c) => c.id === 'format')?.state).toBe('warn'); // ephemeral
    expect(r.checks.at(-1)).toMatchObject({ id: 'dns', state: 'blocked' });
    expect(r.checks.at(-1)?.remedy).toMatch(/reassigned/);
  });

  it('a certificate for another name is blocked, naming the names', async () => {
    const r = await checkPublicBase('https://art.example.com', {
      lookup: async () => ['203.0.113.5'],
      tls: async () => ({
        ...goodTls,
        identityError: "Hostname/IP does not match certificate's altnames",
        altNames: 'DNS:other.example.net',
      }),
      fetchImpl: fakeFetch({ 'https://art.example.com/': muxpadRoot }),
    });
    const tls = r.checks.find((c) => c.id === 'tls');
    expect(tls?.state).toBe('blocked');
    expect(tls?.found).toContain('other.example.net');
  });

  it('a certificate about to expire is a warning', async () => {
    const r = await checkPublicBase('https://art.example.com', {
      lookup: async () => ['203.0.113.5'],
      tls: async () => ({ ...goodTls, validTo: 'Jan  5 00:00:00 2030 GMT' }),
      now: () => Date.parse('Jan  1 00:00:00 2030 GMT'),
      fetchImpl: fakeFetch({ 'https://art.example.com/': muxpadRoot }),
    });
    expect(r.checks.find((c) => c.id === 'tls')).toMatchObject({ state: 'warn' });
  });

  it('something answering that is NOT muxpad is blocked', async () => {
    const r = await checkPublicBase('https://art.example.com', {
      lookup: async () => ['203.0.113.5'],
      tls: async () => goodTls,
      fetchImpl: fakeFetch({
        'https://art.example.com/': () => new Response('parked', { status: 200 }),
      }),
    });
    expect(r.checks.find((c) => c.id === 'serves')?.state).toBe('blocked');
    // …and does not go on to blame "another muxpad" for different bytes.
    expect(r.checks.find((c) => c.id === 'artifact')).toBeUndefined();
  });

  it('an untrusted certificate stops there — a browser would never get further', async () => {
    const r = await checkPublicBase('https://art.example.com', {
      lookup: async () => ['203.0.113.5'],
      tls: async () => ({ ...goodTls, authorized: false, authorizationError: 'CERT_HAS_EXPIRED' }),
      fetchImpl: fakeFetch({}),
    });
    expect(r.checks.at(-1)).toMatchObject({ id: 'tls', state: 'blocked' });
    expect(r.checks.at(-1)?.found).toContain('CERT_HAS_EXPIRED');
  });

  it('a Cloudflare 530 reads as the origin being down, not as alive', async () => {
    const r = await checkPublicBase('https://art.example.com', {
      lookup: async () => ['203.0.113.5'],
      tls: async () => goodTls,
      fetchImpl: fakeFetch({ 'https://art.example.com/': () => new Response('', { status: 530 }) }),
    });
    expect(r.checks.find((c) => c.id === 'serves')?.found).toMatch(/530/);
  });

  it('a tailnet-only name and a non-standard port are warnings, not passes', async () => {
    const r = await checkPublicBase('https://box.tail1234.ts.net:8443', {
      lookup: async () => ['100.101.1.2'],
      tls: async () => ({ ...goodTls, subject: 'box.tail1234.ts.net' }),
      fetchImpl: fakeFetch({ 'https://box.tail1234.ts.net:8443/': muxpadRoot }),
    });
    expect(r.checks.find((c) => c.id === 'port')?.state).toBe('warn');
    expect(r.checks.find((c) => c.id === 'dns')?.state).toBe('warn');
    expect(overall(r.checks)).toBe('warn');
  });
});

describe('remote browser check', () => {
  const provider = 'http://vm.example:19333';
  it('a provider that hands out a real Chrome is ok, and the browser is released', async () => {
    const calls: string[] = [];
    const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push(`${init?.method ?? 'GET'} ${url}`);
      if (url.endsWith('/browsers/muxpad-settings-check') && init?.method === 'POST')
        return Response.json({ cdp: 'http://vm.example:9222' });
      if (url === 'http://vm.example:9222/json/version')
        return Response.json({
          Browser: 'Chrome/131.0.6778.85',
          'User-Agent': 'Mozilla/5.0 Chrome/131',
        });
      return new Response(null, { status: 204 });
    }) as typeof fetch;
    const r = await checkRemoteProvider(provider, { fetchImpl: f });
    expect(r.identity?.kind).toBe('real-chrome');
    expect(r.checks.map((c) => c.state)).toEqual(['ok', 'ok']);
    expect(calls).toContain('DELETE http://vm.example:19333/browsers/muxpad-settings-check');
  });

  it('a headless shell is a WARNING — it works, and it is not what the provider is for', () => {
    expect(classifyBrowser({ Browser: 'HeadlessChrome/131.0' }).kind).toBe('headless');
    expect(classifyBrowser({ Browser: 'Chrome/131.0', 'User-Agent': 'HeadlessChrome' }).kind).toBe(
      'headless',
    );
  });

  it('a dead provider is blocked and says the browser is falling back', async () => {
    const r = await checkRemoteProvider(provider, {
      fetchImpl: (async () => {
        throw new TypeError('fetch failed');
      }) as typeof fetch,
      timeoutMs: 100,
    });
    expect(r.checks[0]).toMatchObject({ id: 'provider', state: 'blocked' });
    expect(r.checks[0]?.remedy).toMatch(/local headless shell/);
  });

  it('a provider naming a CDP this machine cannot reach is blocked at that step', async () => {
    const r = await checkRemoteProvider(provider, {
      fetchImpl: fakeFetch({
        [`${provider}/browsers/muxpad-settings-check`]: () =>
          Response.json({ cdp: 'http://10.0.0.9:9222' }),
      }),
    });
    expect(r.checks.map((c) => [c.id, c.state])).toEqual([
      ['provider', 'ok'],
      ['cdp', 'blocked'],
    ]);
  });

  it('redacts credentials', () => {
    expect(redactUrl('https://u:p@h.example/x')).toBe('https://***:***@h.example/x');
    expect(redactUrl('http://h.example:1')).toBe('http://h.example:1');
  });
});

describe('msgvault draft config', () => {
  it('agrees with the broker’s own pickers on every shape', () => {
    const cases: Record<string, unknown>[] = [
      {},
      { draftSourceId: 3 },
      { draftSourceId: '3' },
      { draftSourceId: 0 },
      { draftSourceId: 1.5 },
      { draftSourceId: 1e6 },
      { draftAccount: 'me@corp.example' },
      { draftAccount: 'not an address' },
      { draftAccount: 'a@b.example', draftSourceId: 7 },
    ];
    for (const c of cases) {
      const ours = draftDestination(c);
      const sid = pickDraftSourceId(c);
      if (sid) expect(ours).toEqual({ kind: 'source', sourceId: sid });
      else {
        expect(ours.kind).toBe('account');
        expect(ours.kind === 'account' && ours.account).toBe(pickDraftAccount(c));
      }
    }
  });

  it('nothing configured warns that new drafts go to the placeholder', () => {
    const d = draftChecks({ home: '/h', binary: '/b', account: '_mv' });
    expect(d.find((c) => c.id === 'draft-destination')).toMatchObject({ state: 'warn' });
    expect(d.find((c) => c.id === 'draft-destination')?.found).toContain(DRAFT_ACCOUNT_PLACEHOLDER);
  });

  it('a source id as a STRING is blocked — the broker silently ignores it', () => {
    const d = draftChecks({ draftSourceId: '1' });
    expect(d.find((c) => c.id === 'draft-source-id')?.state).toBe('blocked');
  });

  it('the source-id/grant agreement is UNKNOWN with the command that answers it, never ok', () => {
    const d = draftChecks({
      home: '/h',
      binary: '/b',
      account: '_mv',
      draftSourceId: 1,
      draftAccount: 'x@y.example',
    });
    const g = d.find((c) => c.id === 'draft-grant');
    expect(g?.state).toBe('unknown');
    expect(g?.remedy).toContain('source_id = 1');
    expect(g?.remedy).toContain('sudo -u _mv');
    expect(d.find((c) => c.id === 'draft-destination')?.found).toMatch(
      /draftAccount .* is ignored/,
    );
  });

  it('a proposal keeps every other field and builds a quoted-heredoc root command', () => {
    const current = JSON.stringify({
      other: { keep: true },
      msgvault: { home: '/h', binary: '/bin/sh', account: '_mv', tokenFile: '/t' },
    });
    const p = proposeIntegrations(
      current,
      { draftSourceId: '4', defaultCalendar: 'me@x.example/cal' },
      '/L/i.json',
    );
    expect(p.ok).toBe(true);
    if (!p.ok) return;
    const next = JSON.parse(p.text);
    expect(next.other).toEqual({ keep: true });
    expect(next.msgvault).toMatchObject({
      tokenFile: '/t',
      draftSourceId: 4,
      defaultCalendar: 'me@x.example/cal',
    });
    expect(p.command).toContain("<<'MUXPAD_JSON'");
    expect(p.command).toContain('sudo chown root:wheel /L/i.json');
  });

  it('a proposal with a bad value is refused with the reason', () => {
    expect(proposeIntegrations(null, { draftSourceId: 'abc' })).toMatchObject({ ok: false });
    expect(proposeIntegrations(null, { draftAccount: 'nope' })).toMatchObject({ ok: false });
    expect(proposeIntegrations(null, { binary: 'relative/path' })).toMatchObject({ ok: false });
  });

  it('an empty string removes a field', () => {
    const p = proposeIntegrations(JSON.stringify({ msgvault: { draftAccount: 'a@b.example' } }), {
      draftAccount: '',
    });
    expect(p.ok && JSON.parse(p.text).msgvault.draftAccount).toBeUndefined();
  });
});
