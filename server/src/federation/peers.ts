import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isTailscaleAddress } from '../tailnet-hostname.js';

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

const PEER_ID = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/**
 * The federation url must stay on the tailnet: a literal tailnet IPv4 or a
 * MagicDNS `*.ts.net` name. Anything else would send the request somewhere
 * whois means nothing — and since the request carries no credential, the
 * failure mode is "talks to a stranger", which is still worth refusing.
 */
export function peerUrlOk(raw: string): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  if (u.username || u.password) return false;
  const host = u.hostname.toLowerCase();
  return isTailscaleAddress(host) || (host.endsWith('.ts.net') && host.length > '.ts.net'.length);
}

export function peersPath(dataDir: string): string {
  return join(dataDir, 'peers.json');
}

/** Configured peers; invalid entries are dropped with a warning, never guessed at. */
export function readPeers(dataDir: string): PeerConfig[] {
  let raw: string;
  try {
    raw = readFileSync(peersPath(dataDir), 'utf8');
  } catch {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    console.warn(`[federation] ${peersPath(dataDir)} is not JSON; no peers`);
    return [];
  }
  const list = (parsed as { peers?: unknown })?.peers;
  if (!Array.isArray(list)) return [];
  const out: PeerConfig[] = [];
  for (const p of list) {
    const o = (p ?? {}) as Record<string, unknown>;
    const id = typeof o.id === 'string' ? o.id : '';
    const url = typeof o.url === 'string' ? o.url : '';
    if (!PEER_ID.test(id) || !peerUrlOk(url) || out.some((x) => x.id === id)) {
      console.warn(`[federation] ignoring peer ${JSON.stringify(id)}: bad id or non-tailnet url`);
      continue;
    }
    const label = typeof o.label === 'string' && o.label.trim() ? o.label.trim() : id;
    const webUrl = typeof o.webUrl === 'string' && /^https?:\/\//.test(o.webUrl) ? o.webUrl : null;
    out.push({ id, label: label.slice(0, 40), url: url.replace(/\/+$/, ''), webUrl });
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
  const f = opts.fetch ?? fetch;
  try {
    const res = await f(`${peer.url}${path}`, {
      method: 'GET',
      // No credentials of any kind: the peer identifies us by whois.
      headers: { accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(opts.timeoutMs ?? 8000),
    });
    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    if (res.ok) return { ok: true, status: res.status, body };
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
