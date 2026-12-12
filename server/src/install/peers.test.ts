import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { type Server, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { peerUrlProblem, readPeers } from '../federation/peers.js';
import {
  checkPeer,
  normalizePeerInput,
  peerIdFor,
  readPeerSettings,
  removePeer,
  savePeer,
} from './peers.js';

const dir = (peers?: unknown) => {
  const d = mkdtempSync(join(tmpdir(), 'muxpad-peer-settings-'));
  if (peers !== undefined) writeFileSync(join(d, 'peers.json'), JSON.stringify(peers));
  return d;
};
const TEAM = { label: 'Team', url: 'http://100.64.0.10:7830', webUrl: null };

describe('the url rule says WHY', () => {
  it('names the problem for every refusal', () => {
    expect(peerUrlProblem('http://example.com:7830')).toMatch(
      /not on the tailnet.*tailscale ip -4/,
    );
    expect(peerUrlProblem('http://u:p@100.64.0.1')).toMatch(/user or password/);
    expect(peerUrlProblem('ftp://100.64.0.1')).toMatch(/http/);
    expect(peerUrlProblem('nonsense')).toMatch(/not a url/);
    expect(peerUrlProblem('http://box.tail1.ts.net:7830')).toBeNull();
  });

  it('normalizePeerInput refuses with the reason, and wants a name', () => {
    expect(normalizePeerInput({ label: 'T', url: 'http://10.0.0.1:7830' })).toMatchObject({
      ok: false,
      why: expect.stringMatching(/refused: 10\.0\.0\.1 is not on the tailnet/),
    });
    expect(normalizePeerInput({ label: ' ', url: TEAM.url })).toMatchObject({ ok: false });
    expect(
      normalizePeerInput({ label: 'T', url: TEAM.url, webUrl: 'https://u:p@x.ts.net' }),
    ).toMatchObject({ ok: false, why: expect.stringMatching(/web url/) });
    expect(normalizePeerInput({ label: ' Team ', url: `${TEAM.url}/`, webUrl: '' })).toEqual({
      ok: true,
      peer: TEAM,
    });
  });
});

describe('peers.json from Settings', () => {
  it('adds, edits and removes; the rail reads the result', () => {
    const d = dir();
    expect(readPeerSettings(d).file).toBe('absent');
    const add = savePeer(d, null, TEAM);
    expect(add).toEqual({ ok: true, id: 'team' });
    expect(readPeers(d)).toEqual([{ id: 'team', ...TEAM }]);
    // A second "Team" does not collide.
    expect(savePeer(d, null, TEAM)).toEqual({ ok: true, id: 'team-2' });
    // Edit keeps the id (it is in /peer/<id>/… links).
    savePeer(d, 'team', { ...TEAM, label: 'Trayo team', webUrl: 'https://m.x.ts.net/' });
    expect(readPeers(d)[0]).toEqual({
      id: 'team',
      label: 'Trayo team',
      url: TEAM.url,
      webUrl: 'https://m.x.ts.net/',
    });
    expect(removePeer(d, 'team-2')).toBe(true);
    expect(removePeer(d, 'team-2')).toBe(false);
    expect(removePeer(d, 'team')).toBe(true);
    // The last one gone is solo again.
    expect(readPeers(d)).toEqual([]);
    expect(savePeer(d, 'gone', TEAM)).toMatchObject({ ok: false, notFound: true });
  });

  it('keeps hand-written entries it ignores, and says why they are ignored', () => {
    const d = dir({
      peers: [
        { id: 'old', label: 'Old', url: 'http://example.com', note: 'keep me' },
        { id: 'team', label: 'Team', url: TEAM.url, extra: 1 },
      ],
    });
    const v = readPeerSettings(d);
    expect(v.peers.map((p) => p.id)).toEqual(['team']);
    expect(v.ignored).toEqual([{ id: 'old', why: expect.stringMatching(/not on the tailnet/) }]);
    savePeer(d, 'team', { ...TEAM, label: 'T2' });
    const raw = JSON.parse(readFileSync(join(d, 'peers.json'), 'utf8'));
    expect(raw.peers[0]).toMatchObject({ id: 'old', note: 'keep me' });
    expect(raw.peers[1]).toMatchObject({ id: 'team', label: 'T2', extra: 1 });
  });

  it('refuses to overwrite a file it cannot read', () => {
    const d = dir();
    writeFileSync(join(d, 'peers.json'), '{ not json');
    expect(readPeerSettings(d)).toMatchObject({ file: 'unreadable', problem: /JSON/ });
    expect(savePeer(d, null, TEAM)).toMatchObject({ ok: false, why: /fix or delete it/ });
    expect(readFileSync(join(d, 'peers.json'), 'utf8')).toBe('{ not json');
  });

  it('makes ids that fit the id rule', () => {
    expect(peerIdFor('Trayo Team!', [])).toBe('trayo-team');
    expect(peerIdFor('😀', [])).toBe('peer');
    expect(peerIdFor('Team', ['team', 'team-2'])).toBe('team-3');
  });
});

// ── The live check, against real sockets ───────────────────────────────────

let servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.map((s) => new Promise((r) => s.close(() => r(null)))));
  servers = [];
});

function listen(handler: Parameters<typeof createServer>[1]): Promise<string> {
  const s = createServer(handler);
  servers.push(s);
  return new Promise((r) =>
    s.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${(s.address() as AddressInfo).port}`)),
  );
}

const json = (res: import('node:http').ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

describe('checkPeer dials and says what happened', () => {
  it('reachable: who it says you are, and how many workspaces/chats', async () => {
    const seen: string[] = [];
    const url = await listen((req, res) => {
      seen.push(`${req.url} auth=${req.headers.authorization ?? ''}`);
      if (req.url === '/federation/v1/whoami')
        return json(res, 200, { login: 'ohad@example.com', role: 'admin' });
      if (req.url === '/federation/v1/rail')
        return json(res, 200, {
          me: 'u1',
          workspaces: [{ id: 'w1', name: 'Shared' }],
          tabs: { w1: [{ id: 'a' }, { id: 'b' }] },
          users: [],
        });
      json(res, 404, {});
    });
    const r = await checkPeer(url, null);
    expect(r.identity).toEqual({ login: 'ohad@example.com', role: 'admin' });
    expect(r.checks.map((c) => [c.id, c.state])).toEqual([
      ['reach', 'ok'],
      ['chats', 'ok'],
      ['web', 'warn'],
    ]);
    expect(r.checks[0]?.found).toMatch(/knows you as ohad@example\.com \(admin there\)/);
    expect(r.checks[1]?.found).toMatch(/1 workspace, 2 chats/);
    // No credential goes out.
    expect(seen.every((s) => s.endsWith('auth='))).toBe(true);
  });

  it('refused: nothing listening on the port', async () => {
    const url = await listen(() => {});
    const port = new URL(url).port;
    await new Promise((r) => servers.pop()?.close(() => r(null)));
    const r = await checkPeer(`http://127.0.0.1:${port}`, null);
    expect(r.identity).toBeNull();
    expect(r.checks).toHaveLength(1);
    expect(r.checks[0]).toMatchObject({
      state: 'blocked',
      found: expect.stringMatching(/REFUSED/),
    });
    expect(r.checks[0]?.remedy).toMatch(/MUXPAD_FEDERATION_HOST/);
  });

  it('no answer: a timeout, not a refusal', async () => {
    const url = await listen(() => {
      /* never answers */
    });
    const r = await checkPeer(url, null, { timeoutMs: 200 });
    expect(r.checks[0]).toMatchObject({
      state: 'blocked',
      found: expect.stringMatching(/did not answer within 0\.2s/),
    });
    expect(r.checks[0]?.remedy).toMatch(/ACL/);
  });

  it("the peer's WEB port: something answers, but not a federation listener", async () => {
    const url = await listen((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<!doctype html><div id=root></div>');
    });
    const r = await checkPeer(url, null);
    expect(r.checks[0]).toMatchObject({
      state: 'blocked',
      found: expect.stringMatching(/not a muxpad federation listener/),
    });
  });

  it('401, 403 not_tailnet, and 403 refusal are told apart, with the peer’s own words', async () => {
    let status = 401;
    let code = 'unidentified';
    const url = await listen((_req, res) =>
      json(res, status, { error: { code, message: 'tagged device' } }),
    );
    let r = await checkPeer(url, null);
    expect(r.checks[0]).toMatchObject({
      state: 'blocked',
      found: expect.stringMatching(/could not tell who you are: tagged device/),
    });
    status = 403;
    code = 'not_tailnet';
    r = await checkPeer(url, null);
    expect(r.checks[0]?.found).toMatch(/non-tailnet/);
    code = 'not_admitted';
    r = await checkPeer(url, null);
    expect(r.checks[0]?.found).toMatch(/will not let you in/);
  });

  it('checks the web address too, as a warning only', async () => {
    const fed = await listen((req, res) =>
      req.url?.startsWith('/federation/v1/whoami')
        ? json(res, 200, { login: 'a@b.c', role: 'member' })
        : json(res, 200, { me: 'u1', workspaces: [], tabs: {}, users: [] }),
    );
    const web = await listen((_req, res) => {
      res.writeHead(302, { location: '/login' });
      res.end();
    });
    const r = await checkPeer(fed, `${web}/`);
    expect(r.checks.find((c) => c.id === 'chats')?.found).toMatch(/no workspaces there yet/);
    expect(r.checks.find((c) => c.id === 'web')).toMatchObject({ state: 'ok' });
  });
});
