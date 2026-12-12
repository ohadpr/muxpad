import { randomBytes } from 'node:crypto';
import { renameSync, writeFileSync } from 'node:fs';
import {
  PEER_ID,
  type PeerConfig,
  parsePeerEntry,
  peerUrlProblem,
  peersPath,
  readPeersFile,
  webUrlProblem,
} from '../federation/peers.js';
import { fetchFederation } from '../federation/transport.js';
import { type InstallCheck, errText } from './check.js';

/**
 * SETTINGS FOR `<dataDir>/peers.json` — the other muxpads this one reads from
 * (docs/team/FEDERATION.md) — and a check that DIALS the peer, rather than a
 * form that saves a string. Same shape as remote-browser.ts.
 *
 * WHY THE CHECK IS THE POINT. A peer is used rarely and fails quietly: the
 * rail says "unreachable" and nothing more, the day the owner actually wants
 * to read a team chat. So the check runs the exact requests the rail runs —
 * `whoami`, then the chat list — and turns each failure into the sentence that
 * says which side to fix: nothing listening (the peer's listener is off),
 * no answer (tailnet ACL, or the machine is down), something that is not a
 * federation listener (the wrong port), or a peer that answers but will not
 * name or admit you.
 *
 * NOTHING SECRET. A peer has no credential — the peer names the caller by
 * tailscaled whois — and the url may not carry one (peerUrlProblem refuses
 * it). There is nothing here to mask.
 *
 * WRITES PRESERVE WHAT THEY DO NOT UNDERSTAND. Editing one peer rewrites the
 * raw list with only that entry changed, so a hand-written entry this build
 * ignores (or a key a later build adds) survives a save from Settings.
 */

export interface PeerSettingsView {
  path: string;
  /** absent: no file — solo muxpad, the default. unreadable: present and ignored whole. */
  file: 'absent' | 'unreadable' | 'ok';
  problem?: string;
  peers: PeerConfig[];
  /** Entries in the file that the rail ignores, and why. */
  ignored: { id: string; why: string }[];
}

export function readPeerSettings(dataDir: string): PeerSettingsView {
  const path = peersPath(dataDir);
  const f = readPeersFile(dataDir);
  if (f.file === 'absent') return { path, file: 'absent', peers: [], ignored: [] };
  if (f.file === 'unreadable')
    return { path, file: 'unreadable', problem: f.problem, peers: [], ignored: [] };
  const peers: PeerConfig[] = [];
  const ignored: { id: string; why: string }[] = [];
  for (const p of f.list) {
    const r = parsePeerEntry(p);
    if (!r.ok) ignored.push({ id: r.id, why: r.why });
    else if (peers.some((x) => x.id === r.peer.id))
      ignored.push({ id: r.peer.id, why: 'another entry already has this id' });
    else peers.push(r.peer);
  }
  return { path, file: 'ok', peers, ignored };
}

export interface PeerInput {
  label: string;
  url: string;
  webUrl: string | null;
}

/** Validate what Settings sends, or say why not. */
export function normalizePeerInput(
  raw: unknown,
): { ok: true; peer: PeerInput } | { ok: false; why: string } {
  const o = (raw ?? {}) as Record<string, unknown>;
  const label = typeof o.label === 'string' ? o.label.trim() : '';
  if (!label) return { ok: false, why: 'give it a name — it is what the rail shows' };
  if (label.length > 40) return { ok: false, why: 'the name is at most 40 characters' };
  const url = typeof o.url === 'string' ? o.url.trim() : '';
  if (!url) return { ok: false, why: 'give the federation url, e.g. http://100.64.0.10:7830' };
  const problem = peerUrlProblem(url);
  if (problem) return { ok: false, why: `The url is refused: ${problem}.` };
  const webRaw = typeof o.webUrl === 'string' ? o.webUrl.trim() : '';
  if (webRaw) {
    const wp = webUrlProblem(webRaw);
    if (wp) return { ok: false, why: wp };
  }
  return {
    ok: true,
    peer: { label, url: new URL(url).origin, webUrl: webRaw || null },
  };
}

/** A stable id from a name: it appears in /peer/<id>/… links and is never changed by an edit. */
export function peerIdFor(label: string, taken: readonly string[]): string {
  const base =
    label
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 24) || 'peer';
  let id = PEER_ID.test(base) ? base : 'peer';
  for (let n = 2; taken.includes(id); n++) id = `${base.slice(0, 24)}-${n}`;
  return id;
}

function rawList(dataDir: string): unknown[] {
  const f = readPeersFile(dataDir);
  return f.file === 'ok' ? [...f.list] : [];
}

function writeList(dataDir: string, list: unknown[]): void {
  const path = peersPath(dataDir);
  const tmp = `${path}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  writeFileSync(tmp, `${JSON.stringify({ peers: list }, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}

const idOf = (p: unknown) => (p as { id?: unknown } | null)?.id;

/**
 * Add (id null) or replace one peer. An unreadable file is REFUSED rather than
 * overwritten: it is somebody's hand edit, and Settings cannot see what is in it.
 */
export function savePeer(
  dataDir: string,
  id: string | null,
  input: PeerInput,
): { ok: true; id: string } | { ok: false; why: string; notFound?: boolean } {
  const f = readPeersFile(dataDir);
  if (f.file === 'unreadable')
    return {
      ok: false,
      why: `${peersPath(dataDir)} is not usable (${f.problem}); fix or delete it by hand first`,
    };
  const list = f.file === 'ok' ? f.list : [];
  const entry = (pid: string) => ({
    id: pid,
    label: input.label,
    url: input.url,
    ...(input.webUrl ? { webUrl: input.webUrl } : {}),
  });
  if (id === null) {
    const newId = peerIdFor(
      input.label,
      list.map(idOf).filter((x): x is string => typeof x === 'string'),
    );
    list.push(entry(newId));
    writeList(dataDir, list);
    return { ok: true, id: newId };
  }
  const at = list.findIndex((p) => idOf(p) === id);
  if (at < 0) return { ok: false, why: `no peer "${id}"`, notFound: true };
  // Keep any key this build does not know about.
  const { webUrl: _drop, ...rest } = (list[at] ?? {}) as Record<string, unknown>;
  list[at] = { ...rest, ...entry(id) };
  writeList(dataDir, list);
  return { ok: true, id };
}

/** Remove one peer. Removing the last one leaves `{ "peers": [] }` — solo, as before. */
export function removePeer(dataDir: string, id: string): boolean {
  const list = rawList(dataDir);
  const next = list.filter((p) => idOf(p) !== id);
  if (next.length === list.length) return false;
  writeList(dataDir, next);
  return true;
}

// ── The live check ──────────────────────────────────────────────────────────

export interface PeerIdentity {
  login: string;
  role: string | null;
}

const LISTENER_HINT =
  'On the peer: MUXPAD_FEDERATION_HOST=$(tailscale ip -4) in its service environment, then restart its muxpad. See docs/team/FEDERATION.md.';

/** What a fetch failure means for a peer, in the owner's terms. */
function explainNetError(
  e: unknown,
  url: string,
  timeoutMs: number,
): { found: string; remedy: string } {
  const text = errText(e);
  if (/ECONNREFUSED/.test(text))
    return {
      found: `${url} REFUSED the connection — the machine is up, but nothing is listening on that port`,
      remedy: `Is the port right (the federation port, default 7830, not the web port)? Is the federation listener on? ${LISTENER_HINT}`,
    };
  if (/ENOTFOUND|EAI_AGAIN/.test(text))
    return {
      found: `${url} — the name does not resolve from this machine (${text})`,
      remedy: 'Check the *.ts.net name (`tailscale status` lists them), or use the tailnet IPv4.',
    };
  if (/TimeoutError|timed? ?out|aborted|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH/i.test(text))
    return {
      found: `${url} did not answer within ${timeoutMs / 1000}s (${text})`,
      remedy:
        'Is the peer machine on and is tailscale up here (`tailscale status`)? Do the tailnet ACLs let this machine reach that port?',
    };
  return {
    found: `${url} could not be reached: ${text}`,
    remedy: 'Check the address, and that tailscale is up on both machines.',
  };
}

async function getJson(
  doFetch: typeof fetchFederation,
  url: string,
  timeoutMs: number,
): Promise<{ status: number; body: unknown }> {
  // Exactly peerGet's request: no credentials, no redirects.
  const res = await doFetch(url, {
    method: 'GET',
    headers: { accept: 'application/json' },
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
  });
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  return { status: res.status, body };
}

const peerErrorCode = (body: unknown): string | null => {
  const c = (body as { error?: { code?: unknown } } | null)?.error?.code;
  return typeof c === 'string' ? c : null;
};

const peerMessage = (body: unknown): string | null => {
  const m = (body as { error?: { message?: unknown } } | null)?.error?.message;
  return typeof m === 'string' ? m : null;
};

/**
 * Dial the peer the way the rail does and say what happened at each step.
 * `url` is the federation url (already validated); `webUrl` optional.
 */
export async function checkPeer(
  url: string,
  webUrl: string | null,
  opts: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<{ checks: InstallCheck[]; identity: PeerIdentity | null }> {
  const doFetch = opts.fetchImpl ?? fetchFederation;
  const timeoutMs = opts.timeoutMs ?? 8000;
  const base = url.replace(/\/+$/, '');
  const checks: InstallCheck[] = [];

  // 1. Reachable, and is it a federation listener that names us?
  const Q1 = 'Does it answer, and who does it say you are?';
  let identity: PeerIdentity | null = null;
  const started = Date.now();
  let r: { status: number; body: unknown };
  try {
    r = await getJson(doFetch, `${base}/federation/v1/whoami`, timeoutMs);
  } catch (e) {
    checks.push({
      id: 'reach',
      question: Q1,
      state: 'blocked',
      ...explainNetError(e, base, timeoutMs),
    });
    return { checks, identity: null };
  }
  const ms = Date.now() - started;
  const body = r.body as { login?: unknown; role?: unknown } | null;
  if (r.status === 200 && typeof body?.login === 'string') {
    identity = { login: body.login, role: typeof body.role === 'string' ? body.role : null };
    checks.push({
      id: 'reach',
      question: Q1,
      state: 'ok',
      found: `reachable in ${ms} ms — it knows you as ${identity.login}${identity.role ? ` (${identity.role} there)` : ''}`,
    });
  } else if (r.status === 401) {
    checks.push({
      id: 'reach',
      question: Q1,
      state: 'blocked',
      found: `it answered, but could not tell who you are: ${peerMessage(r.body) ?? '401'}`,
      remedy:
        'The peer names you by tailscale whois of this machine. A TAGGED machine has no person behind it and is refused — run muxpad here on a machine logged in as you, not a tagged one.',
    });
  } else if (r.status === 403 && peerErrorCode(r.body) === 'not_tailnet') {
    checks.push({
      id: 'reach',
      question: Q1,
      state: 'blocked',
      found: `it refused the connection as non-tailnet: ${peerMessage(r.body) ?? '403'}`,
      remedy:
        'Ensure the peer address is its tailnet IPv4 or *.ts.net name and traffic arrives over tailscale without NAT.',
    });
  } else if (r.status === 403) {
    checks.push({
      id: 'reach',
      question: Q1,
      state: 'blocked',
      found: `it answered and named you, but will not let you in: ${peerMessage(r.body) ?? '403'}`,
      remedy:
        'An admin on that muxpad must admit your login (its allowlist) or re-enable your account.',
    });
  } else if (r.status === 404 || r.body === null) {
    checks.push({
      id: 'reach',
      question: Q1,
      state: 'blocked',
      found: `something answered (${r.status}), but it is not a muxpad federation listener`,
      remedy: `This is probably the peer’s WEB port. The federation listener has its own port (MUXPAD_FEDERATION_PORT, default 7830). ${LISTENER_HINT}`,
    });
  } else {
    checks.push({
      id: 'reach',
      question: Q1,
      state: 'blocked',
      found: `it answered ${r.status}: ${peerMessage(r.body) ?? 'no explanation'}`,
      remedy: 'Read the peer’s server log for [federation] lines.',
    });
  }
  if (!identity) return { checks, identity: null };

  // 2. The rail the sidebar actually fetches.
  const Q2 = 'Will it serve your rail?';
  try {
    const l = await getJson(doFetch, `${base}/federation/v1/rail`, timeoutMs);
    const rail = l.body as { workspaces?: unknown; tabs?: unknown } | null;
    if (
      l.status === 200 &&
      Array.isArray(rail?.workspaces) &&
      rail.tabs &&
      typeof rail.tabs === 'object'
    ) {
      const wsCount = rail.workspaces.length;
      const tabCount = Object.values(rail.tabs as Record<string, unknown>).reduce<number>(
        (sum, list) => sum + (Array.isArray(list) ? list.length : 0),
        0,
      );
      checks.push({
        id: 'chats',
        question: Q2,
        state: 'ok',
        found:
          wsCount === 0
            ? 'yes — you have no workspaces there yet, so the rail section will be empty'
            : `yes — ${wsCount} workspace${wsCount === 1 ? '' : 's'}, ${tabCount} chat${tabCount === 1 ? '' : 's'}`,
      });
    } else
      checks.push({
        id: 'chats',
        question: Q2,
        state: 'blocked',
        found: `it answered ${l.status}: ${peerMessage(l.body) ?? 'not a federation rail'}`,
        remedy: 'The peer may run an older build without federation rail support; update it.',
      });
  } catch (e) {
    checks.push({
      id: 'chats',
      question: Q2,
      state: 'blocked',
      ...explainNetError(e, base, timeoutMs),
    });
  }

  // 3. The framed web UI address. Asked from THIS machine, so a failure is only
  // a warning: the browser that opens the frame may reach what the server cannot.
  const Q3 = 'Does its web address answer?';
  if (!webUrl) {
    checks.push({
      id: 'web',
      question: Q3,
      state: 'warn',
      found: 'no web address saved',
      remedy: 'Without it, chats from this peer cannot open here. Add the url you open its UI at.',
    });
  } else {
    try {
      const res = await (opts.fetchImpl ?? fetch)(webUrl, {
        method: 'GET',
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
      await res.body?.cancel().catch(() => {});
      checks.push({
        id: 'web',
        question: Q3,
        state: res.status < 500 ? 'ok' : 'warn',
        found: `${webUrl} answered ${res.status}`,
        ...(res.status >= 500
          ? { remedy: 'It answered with a server error; open it in a browser.' }
          : {}),
      });
    } catch (e) {
      checks.push({
        id: 'web',
        question: Q3,
        state: 'warn',
        found: `${webUrl} did not answer from this machine: ${errText(e)}`,
        remedy:
          'Your browser may still reach it (it can be on a different network path). Open it once to be sure.',
      });
    }
  }
  return { checks, identity };
}
