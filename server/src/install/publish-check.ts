import { createHash } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { type PeerCertificate, checkServerIdentity, connect as tlsConnect } from 'node:tls';
import { baseDurability, durabilityNote, normalizeBaseUrl } from '../public-base.js';
import { SANDBOX } from '../public-server.js';
import { type InstallCheck, errText } from './check.js';

/**
 * CHECK AN ARTIFACT DOMAIN LIVE — before and after it is saved.
 *
 * A base url is a promise that a link built from it opens, for somebody who is
 * not on this machine. Every way that promise has been broken here was a value
 * that LOOKED right: a quick-tunnel name that had already been reassigned, a
 * :8443 funnel that answered for the publisher and hung for the recipient, a
 * hand-pinned name nineteen days dead while every surface showed it as the
 * base (public-base.ts tells all three). So this asks the questions in the
 * order they fail — is it well-formed, does it resolve, is the certificate
 * right, is it MUXPAD that answers, and does it serve the same bytes — and
 * stops pretending at the one thing no server-side probe can see.
 *
 * "IS IT MUXPAD" needs no artifact and no special endpoint: the public server
 * answers its root with a 404 that carries the artifact sandbox CSP
 * (public-server.ts), on every response. Something else answering — a parked
 * domain, another app behind the same tunnel — does not send that header.
 */

export interface TlsFacts {
  authorized: boolean;
  authorizationError: string | null;
  subject: string | null;
  altNames: string | null;
  issuer: string | null;
  validTo: string | null;
  /** checkServerIdentity's verdict, or null when it matched. */
  identityError: string | null;
}

export interface PublishCheckDeps {
  lookup?: (host: string) => Promise<string[]>;
  tls?: (host: string, port: number) => Promise<TlsFacts>;
  fetchImpl?: typeof fetch;
  /** `<dataDir>/public`, to find something already published to compare. */
  publicDir?: string;
  /** The local public listener, `http://127.0.0.1:<publicPort>`. */
  localOrigin?: string;
  now?: () => number;
  timeoutMs?: number;
}

const TAILNET_V4 = (ip: string) => {
  const m = /^100\.(\d+)\./.exec(ip);
  return !!m && Number(m[1]) >= 64 && Number(m[1]) <= 127;
};

async function realLookup(host: string): Promise<string[]> {
  return (await dnsLookup(host, { all: true })).map((a) => a.address);
}

const one = (v: string | string[] | undefined): string | null =>
  v === undefined ? null : Array.isArray(v) ? (v[0] ?? null) : v;

function realTls(host: string, port: number, timeoutMs: number): Promise<TlsFacts> {
  return new Promise((resolve, reject) => {
    const sock = tlsConnect({ host, port, servername: host, rejectUnauthorized: false });
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error(`no TLS handshake within ${timeoutMs / 1000}s`));
    }, timeoutMs);
    sock.once('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    sock.once('secureConnect', () => {
      clearTimeout(timer);
      const cert = sock.getPeerCertificate() as PeerCertificate;
      const idErr = cert && Object.keys(cert).length ? checkServerIdentity(host, cert) : null;
      resolve({
        authorized: sock.authorized,
        authorizationError: sock.authorizationError ? String(sock.authorizationError) : null,
        subject: one(cert?.subject?.CN),
        altNames: cert?.subjectaltname ?? null,
        issuer: one(cert?.issuer?.O) ?? one(cert?.issuer?.CN),
        validTo: cert?.valid_to ?? null,
        identityError: idErr ? idErr.message : null,
      });
      sock.end();
    });
  });
}

/** The newest slug in the public dir — the thing most worth comparing. */
function newestSlug(publicDir: string | undefined): string | null {
  if (!publicDir) return null;
  try {
    let best: { name: string; at: number } | null = null;
    for (const name of readdirSync(publicDir)) {
      if (name.startsWith('.') || name.startsWith('_')) continue;
      const st = statSync(join(publicDir, name));
      if (!st.isDirectory()) continue;
      if (!best || st.mtimeMs > best.at) best = { name, at: st.mtimeMs };
    }
    return best?.name ?? null;
  } catch {
    return null;
  }
}

const sha = (b: ArrayBuffer) => createHash('sha256').update(Buffer.from(b)).digest('hex');

export async function checkPublicBase(
  raw: string,
  deps: PublishCheckDeps = {},
): Promise<{ url: string | null; checks: InstallCheck[] }> {
  const checks: InstallCheck[] = [];
  const timeoutMs = deps.timeoutMs ?? 6000;
  const doFetch = deps.fetchImpl ?? fetch;
  const url = normalizeBaseUrl(raw.trim());
  if (!url) {
    checks.push({
      id: 'format',
      question: 'Is it a usable address?',
      state: 'blocked',
      found: `"${raw}" is not an https origin`,
      remedy:
        'Give just the scheme and host, e.g. https://artifacts.example.com — no path, query or #. Plain http is only accepted for loopback, because a public http link leaks the artifact in transit.',
    });
    return { url: null, checks };
  }
  const u = new URL(url);
  const host = u.hostname;
  const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));

  // ── 1. WHAT KIND OF ADDRESS — a fact about the name, before any network ──
  const durability = baseDurability(url, 'pinned');
  checks.push(
    durability === 'permanent'
      ? {
          id: 'format',
          question: 'Will links built from it last?',
          state: 'ok',
          found: 'a real domain — it outlives restarts',
        }
      : durability === 'local'
        ? {
            id: 'format',
            question: 'Will links built from it last?',
            state: 'blocked',
            found: 'a loopback address — nobody else can open it',
            remedy: 'Use a domain or tunnel that reaches this machine’s public port from outside.',
          }
        : {
            id: 'format',
            question: 'Will links built from it last?',
            state: 'warn',
            found:
              durability === 'tailnet'
                ? 'a tailnet name — permanent, but only devices on your tailnet can open it; anyone else gets a connection that hangs'
                : (durabilityNote(durability, 'public') ?? `a ${durability} address`),
            remedy:
              durability === 'ephemeral'
                ? 'For links that keep working, put a named tunnel or a real domain in front of the public port.'
                : 'Fine for your own devices. For links you send to people, use a public domain.',
          },
  );
  if (port !== 443 && u.protocol === 'https:')
    checks.push({
      id: 'port',
      question: 'Is it on the standard HTTPS port?',
      state: 'warn',
      found: `port ${port} — many corporate, mobile and guest networks block outbound HTTPS on non-standard ports, so the link can work for you and hang for the person you send it to`,
      remedy:
        'Serve it on :443 if you can. This check runs from this machine and cannot see a block on someone else’s network.',
    });

  // ── 2. DOES IT RESOLVE ───────────────────────────────────────────────────
  let addrs: string[];
  try {
    addrs = await (deps.lookup ?? realLookup)(host);
  } catch (e) {
    checks.push({
      id: 'dns',
      question: 'Does the name resolve?',
      state: 'blocked',
      found: `${host} does not resolve: ${errText(e)}`,
      remedy:
        durability === 'ephemeral'
          ? 'A quick-tunnel name that stops resolving has been reassigned and is gone for good. Start the tunnel and use the new name, or set a permanent domain.'
          : 'Check the DNS record for this name, and that whatever serves it (the tunnel, the proxy) is running.',
    });
    return { url, checks };
  }
  const tailnetOnly = addrs.length > 0 && addrs.every(TAILNET_V4);
  checks.push({
    id: 'dns',
    question: 'Does the name resolve?',
    state: tailnetOnly ? 'warn' : 'ok',
    found: `${host} → ${addrs.slice(0, 4).join(', ')}${tailnetOnly ? ' — tailnet addresses, reachable only from devices on your tailnet' : ''}`,
  });

  // ── 3. IS THE CERTIFICATE RIGHT ──────────────────────────────────────────
  if (u.protocol === 'https:') {
    try {
      const t = await (deps.tls ?? ((h, p) => realTls(h, p, timeoutMs)))(host, port);
      const days = t.validTo
        ? Math.floor((Date.parse(t.validTo) - (deps.now ?? Date.now)()) / 86_400_000)
        : null;
      const who = `issued by ${t.issuer ?? 'an unknown issuer'} for ${t.subject ?? '?'}${t.validTo ? `, valid to ${t.validTo}` : ''}`;
      if (t.identityError)
        checks.push({
          id: 'tls',
          question: 'Is the certificate for this name?',
          state: 'blocked',
          found: `${t.identityError} (${who}; names: ${t.altNames ?? 'none'})`,
          remedy:
            'The name points at a server holding someone else’s certificate. Fix the DNS record, or issue a certificate that covers this name.',
        });
      else if (!t.authorized)
        checks.push({
          id: 'tls',
          question: 'Is the certificate trusted?',
          state: 'blocked',
          found: `${t.authorizationError ?? 'not trusted'} (${who})`,
          remedy:
            'Browsers will refuse this. Use a certificate from a public CA — a tunnel provider or Let’s Encrypt issues one automatically.',
        });
      else if (days !== null && days < 14)
        checks.push({
          id: 'tls',
          question: 'Is the certificate valid?',
          state: 'warn',
          found: `expires in ${days} day${days === 1 ? '' : 's'} (${who})`,
          remedy: 'Renew it — or check that automatic renewal is running.',
        });
      else
        checks.push({ id: 'tls', question: 'Is the certificate valid?', state: 'ok', found: who });
    } catch (e) {
      checks.push({
        id: 'tls',
        question: 'Is the certificate valid?',
        state: 'blocked',
        found: `no TLS connection to ${host}:${port}: ${errText(e)}`,
        remedy: tailnetOnly
          ? 'Tailscale Funnel or Serve may not be mapped to this port. `tailscale serve status` shows what is.'
          : 'Nothing is serving HTTPS there. Check the tunnel or proxy in front of the public port.',
      });
      return { url, checks };
    }
  }

  // A browser refuses a bad certificate, so nothing past it would be seen.
  if (checks.at(-1)?.id === 'tls' && checks.at(-1)?.state === 'blocked') return { url, checks };

  // ── 4. IS IT MUXPAD THAT ANSWERS ─────────────────────────────────────────
  try {
    const res = await doFetch(`${url}/`, {
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
      headers: { 'user-agent': 'muxpad-settings-check', 'cache-control': 'no-cache' },
    });
    await res.body?.cancel().catch(() => undefined);
    const csp = res.headers.get('content-security-policy') ?? '';
    if ([502, 503, 504, 521, 522, 523, 524, 530].includes(res.status))
      checks.push({
        id: 'serves',
        question: 'Does muxpad’s public server answer there?',
        state: 'blocked',
        found: `the proxy answered ${res.status} — it is up, and the thing behind it is not`,
        remedy:
          'Point the tunnel/proxy at http://127.0.0.1:<public port> (MUXPAD_PUBLIC_PORT, 7778 by default) and check muxpad’s public listener is running.',
      });
    else if (csp === SANDBOX)
      checks.push({
        id: 'serves',
        question: 'Does muxpad’s public server answer there?',
        state: 'ok',
        found: `yes — its root answered ${res.status} with the artifact sandbox, which only muxpad’s public server sends`,
      });
    else
      checks.push({
        id: 'serves',
        question: 'Does muxpad’s public server answer there?',
        state: 'blocked',
        found: `something answered ${res.status}, but not muxpad’s public server (no artifact sandbox header)`,
        remedy:
          'The name reaches a different server. Point it at muxpad’s public port, not the main UI port and not another app.',
      });
  } catch (e) {
    checks.push({
      id: 'serves',
      question: 'Does muxpad’s public server answer there?',
      state: 'blocked',
      found: `no answer from ${url}: ${errText(e)}`,
      remedy: 'Check the tunnel or proxy is running and points at muxpad’s public port.',
    });
    return { url, checks };
  }

  // Comparing bytes with something that is not muxpad says nothing new.
  if (checks.at(-1)?.state === 'blocked') return { url, checks };

  // ── 5. THE SAME BYTES AS HERE ────────────────────────────────────────────
  const slug = newestSlug(deps.publicDir);
  if (!slug || !deps.localOrigin) {
    checks.push({
      id: 'artifact',
      question: 'Does it serve what is published here?',
      state: 'unknown',
      found: 'nothing is published yet, so there is nothing to compare',
      remedy: 'Publish something (`muxpad publish <file>`) and check again.',
    });
  } else {
    try {
      const path = `/${encodeURIComponent(slug)}/`;
      const local = await doFetch(`${deps.localOrigin}${path}`, {
        signal: AbortSignal.timeout(timeoutMs),
      });
      const remote = await doFetch(`${url}${path}`, {
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
        headers: { 'cache-control': 'no-cache' },
      });
      const [lb, rb] = await Promise.all([local.arrayBuffer(), remote.arrayBuffer()]);
      if (!local.ok)
        checks.push({
          id: 'artifact',
          question: 'Does it serve what is published here?',
          state: 'unknown',
          found: `the newest artifact (${slug}) does not answer locally either (${local.status}) — it may have expired`,
        });
      else if (remote.status !== local.status || sha(lb) !== sha(rb))
        checks.push({
          id: 'artifact',
          question: 'Does it serve what is published here?',
          state: 'blocked',
          found: `${slug}: here ${local.status}, there ${remote.status}${remote.status === local.status ? ', different bytes' : ''}`,
          remedy:
            'The name reaches a muxpad public server, but not THIS one — another machine, or a stale copy. Point it at this machine.',
        });
      else
        checks.push({
          id: 'artifact',
          question: 'Does it serve what is published here?',
          state: 'ok',
          found: `${url}${path} serves the same ${lb.byteLength} bytes as this machine`,
        });
    } catch (e) {
      checks.push({
        id: 'artifact',
        question: 'Does it serve what is published here?',
        state: 'blocked',
        found: `fetching ${slug} failed: ${errText(e)}`,
      });
    }
  }
  return { url, checks };
}
