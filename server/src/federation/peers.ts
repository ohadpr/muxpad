import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isTailscaleAddress } from '../tailnet-hostname.js';
import { fetchFederation } from './transport.js';

/**
 * THE OTHER muxpad INSTANCES THIS ONE READS FROM — the personal side of
 * federation.
 *
 * A peer is a whole second muxpad server (the team VM) with its own database,
 * users and chats. It is not a node: nothing here creates a row in this
 * machine's database for a peer's chat. This machine only DIALS OUT and shows
 * what the peer returns — matching the one-way tailnet (NodeLinks.ts: the Mac
 * dials, nothing dials in).
 *
 * The request carries NO identity. The peer names the caller from tailscaled
 * whois on the connection (listener.ts), so there is nothing here to forge and
 * nothing to leak: no token, no key, no header.
 *
 * Configured in `<dataDir>/peers.json`, read on every call (like node tokens)
 * so adding a peer needs no restart:
 *
 *   { "peers": [ { "id": "team", "label": "Team",
 *                  "url": "http://100.64.0.10:7830",
 *                  "webUrl": "https://muxpad.example.ts.net/" } ] }
 *
 * No file, or an empty list, is solo muxpad exactly as before.
 */

export interface PeerConfig {
  id: string;
  label: string;
  /** The peer's federation listener. Tailnet only. */
  url: string;
  /** Where a person opens the peer's own UI (to write there). Optional. */
  webUrl: string | null;
}

export const PEER_ID = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/**
 * The federation url must stay on the tailnet: a literal tailnet IPv4 or a
 * MagicDNS `*.ts.net` name. Anything else would send the request somewhere
 * whois means nothing — and since the request carries no credential, the
 * failure mode is "talks to a stranger", which is still worth refusing.
 *
 * Returns WHY a url is refused, in words a person can act on, or null when it
 * is fine. Settings shows the sentence; readPeers logs it.
 */
const TS_NET_HOST = /^[a-z0-9-]+(\.[a-z0-9-]+)*\.ts\.net$/;

export function peerUrlProblem(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return 'it is not a url — it needs to look like http://100.x.y.z:7830';
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:')
    return `it must be http:// or https://, not ${u.protocol}//`;
  if (u.username || u.password)
    return 'it must not carry a user or password — the peer identifies you by tailscale, not by anything in the url';
  if (u.search || u.hash || (u.pathname && u.pathname !== '/'))
    return 'it must be an origin only (no path, query or fragment) — e.g. http://100.x.y.z:7830';
  const host = u.hostname.toLowerCase();
  if (isTailscaleAddress(host)) return null;
  if (TS_NET_HOST.test(host)) return null;
  return `${host} is not on the tailnet. Use the peer's tailnet IPv4 (100.64.0.0/10 — run \`tailscale ip -4\` there) or its *.ts.net name; the peer only knows who you are when the request arrives over tailscale`;
}

/** A web url (the peer's own UI): http(s), no credentials, origin only. Null when fine. */
export function webUrlProblem(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return 'the web url is not a url';
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:')
    return 'the web url must be http:// or https://';
  if (u.username || u.password) return 'the web url must not carry a user or password';
  if (u.search || u.hash || (u.pathname && u.pathname !== '/'))
    return 'the web url must be the root address (no path, query or fragment)';
  return null;
}

export function peersPath(dataDir: string): string {
  return join(dataDir, 'peers.json');
}

/** One raw entry, judged the way readPeers judges it. */
export function parsePeerEntry(
  p: unknown,
): { ok: true; peer: PeerConfig } | { ok: false; id: string; why: string } {
  const o = (p ?? {}) as Record<string, unknown>;
  const id = typeof o.id === 'string' ? o.id : '';
  const url = typeof o.url === 'string' ? o.url : '';
  if (!PEER_ID.test(id))
    return {
      ok: false,
      id,
      why: 'its "id" must be lowercase letters, digits, - or _ (at most 32)',
    };
  const problem = url ? peerUrlProblem(url) : 'it has no "url"';
  if (problem) return { ok: false, id, why: problem };
  const label = typeof o.label === 'string' && o.label.trim() ? o.label.trim() : id;
  const webUrl = typeof o.webUrl === 'string' && !webUrlProblem(o.webUrl) ? o.webUrl : null;
  return {
    ok: true,
    peer: { id, label: label.slice(0, 40), url: new URL(url).origin, webUrl },
  };
}

/** The raw `peers` array, or why there is none. Entries are NOT validated. */
export function readPeersFile(
  dataDir: string,
): { file: 'absent' } | { file: 'unreadable'; problem: string } | { file: 'ok'; list: unknown[] } {
  let raw: string;
  try {
    raw = readFileSync(peersPath(dataDir), 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { file: 'absent' };
    return { file: 'unreadable', problem: `cannot read it: ${String(e)}` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { file: 'unreadable', problem: 'it is not JSON' };
  }
  const list = (parsed as { peers?: unknown })?.peers;
  if (!Array.isArray(list)) return { file: 'unreadable', problem: 'it has no "peers" list' };
  return { file: 'ok', list };
}

/** Configured peers; invalid entries are dropped with a warning, never guessed at. */
export function readPeers(dataDir: string): PeerConfig[] {
  const f = readPeersFile(dataDir);
  if (f.file === 'absent') return [];
  if (f.file === 'unreadable') {
    console.warn(`[federation] ${peersPath(dataDir)}: ${f.problem}; no peers`);
    return [];
  }
  const out: PeerConfig[] = [];
  for (const p of f.list) {
    const r = parsePeerEntry(p);
    if (!r.ok || out.some((x) => x.id === r.peer.id)) {
      console.warn(
        `[federation] ignoring peer ${JSON.stringify(r.ok ? r.peer.id : r.id)}: ${r.ok ? 'duplicate id' : r.why}`,
      );
      continue;
    }
    out.push(r.peer);
  }
  return out;
}

export type PeerResult =
  | { ok: true; status: number; body: unknown }
  | { ok: false; status: number; code: string; message: string };

/**
 * GET a federation path on a peer. Network failures and timeouts become a
 * `peer_unreachable` answer, never a throw and never an empty list: "I cannot
 * reach the team instance" must not look like "you have no team chats".
 */
export async function peerGet(
  peer: PeerConfig,
  path: string,
  opts: { fetch?: typeof fetch; timeoutMs?: number } = {},
): Promise<PeerResult> {
  return peerCall(peer, 'GET', path, undefined, opts);
}

/**
 * POST to a federation path on a peer — used to create a chat in one of the
 * peer's workspaces (writes.ts). Same transport as peerGet: no credentials,
 * no redirects, whois on the peer names the person.
 */
export async function peerPost(
  peer: PeerConfig,
  path: string,
  body: unknown,
  opts: { fetch?: typeof fetch; timeoutMs?: number } = {},
): Promise<PeerResult> {
  return peerCall(peer, 'POST', path, body, opts);
}

async function peerCall(
  peer: PeerConfig,
  method: 'GET' | 'POST',
  path: string,
  json: unknown,
  opts: { fetch?: typeof fetch; timeoutMs?: number },
): Promise<PeerResult> {
  const f = opts.fetch ?? fetchFederation;
  try {
    const res = await f(`${peer.url}${path}`, {
      method,
      // No credentials of any kind: the peer identifies us by whois.
      headers:
        method === 'POST'
          ? { accept: 'application/json', 'content-type': 'application/json' }
          : { accept: 'application/json' },
      ...(method === 'POST' ? { body: JSON.stringify(json) } : {}),
      redirect: 'error',
      signal: AbortSignal.timeout(opts.timeoutMs ?? 8000),
    });
    let body: unknown = null;
    let parsedJson = false;
    try {
      body = await res.json();
      parsedJson = true;
    } catch {
      body = null;
    }
    if (res.ok) {
      if (!parsedJson || body === null)
        return {
          ok: false,
          status: 502,
          code: 'invalid_peer_response',
          message: `${peer.label} did not return JSON (wrong port?)`,
        };
      return { ok: true, status: res.status, body };
    }
    const err = (body as { error?: { code?: string; message?: string } } | null)?.error;
    return {
      ok: false,
      status: res.status,
      code: err?.code ?? 'peer_error',
      message: err?.message ?? `${peer.label} answered ${res.status}`,
    };
  } catch (e) {
    return {
      ok: false,
      status: 502,
      code: 'peer_unreachable',
      message: `${peer.label} could not be reached: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
}
