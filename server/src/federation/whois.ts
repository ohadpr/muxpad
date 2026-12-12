import { execFile } from 'node:child_process';
import { request } from 'node:http';
import { tailscaleBins } from '../tailscale-bin.js';

/**
 * WHO IS ON THE OTHER END OF A DIRECT TAILNET CONNECTION.
 *
 * The federation listener (listener.ts) accepts connections straight from the
 * tailnet, not through `tailscale serve`, so there are no `tailscale-user-*`
 * headers worth anything on it — and it never reads them. Instead it asks
 * tailscaled: "this socket came from 100.x.y.z:port, whose is that?". tailscaled
 * answers from its own peer map, derived from WireGuard keys, so the peer
 * cannot choose the answer. docs/team/TAILSCALE-AUTH.md, "Federation".
 *
 * Two routes to the same daemon, in order:
 *   1. LocalAPI on tailscaled's unix socket (`/localapi/v0/whois`), no exec.
 *   2. `tailscale whois --json <addr>`, when the socket is not where we looked
 *      (a non-default install). Same daemon, same answer.
 * Any other failure — the daemon says "peer not found", times out, or answers
 * something unparseable — is a refusal, never a fallback to anything weaker.
 */

export type WhoisAnswer = { ok: true; login: string } | { ok: false; why: string };

/** Resolves `ip:port` to the person behind it. Injected for tests. */
export type Whois = (addr: string) => Promise<WhoisAnswer>;

/** tailscaled's LocalAPI socket on Linux (the team VM). */
export const DEFAULT_TAILSCALED_SOCKET = '/var/run/tailscale/tailscaled.sock';

/**
 * Turn tailscaled's whois JSON into a person, or a reason there is none.
 *
 * A TAGGED node is nobody: Tailscale owns it on behalf of the tag, and reports
 * the placeholder login `tagged-devices`. Serve sends no user headers for one
 * either (TAILSCALE-AUTH.md, "Tagged devices"); this is the same rule.
 */
export function parseWhois(raw: unknown): WhoisAnswer {
  if (!raw || typeof raw !== 'object') return { ok: false, why: 'whois answered nothing' };
  const r = raw as {
    Node?: { Tags?: unknown };
    UserProfile?: { LoginName?: unknown };
  };
  const tags = r.Node?.Tags;
  if (Array.isArray(tags) && tags.length > 0)
    return { ok: false, why: 'the connection is from a tagged device, which names no person' };
  const login = r.UserProfile?.LoginName;
  if (typeof login !== 'string' || !login.trim())
    return { ok: false, why: 'whois named no login for this peer' };
  if (login.trim().toLowerCase() === 'tagged-devices')
    return { ok: false, why: 'the connection is from a tagged device, which names no person' };
  return { ok: true, login };
}

class SocketMissing extends Error {}

function viaLocalApi(addr: string, socketPath: string, timeoutMs: number): Promise<WhoisAnswer> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (answer: WhoisAnswer) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      resolve(answer);
    };
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      reject(err);
    };
    const req = request(
      {
        socketPath,
        method: 'GET',
        path: `/localapi/v0/whois?addr=${encodeURIComponent(addr)}`,
        // tailscaled refuses a LocalAPI request whose Host is not its own name
        // (DNS-rebinding guard), so this is the literal it expects.
        headers: { Host: 'local-tailscaled.sock' },
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (d: string) => {
          if (body.length < 1_000_000) body += d;
        });
        res.on('error', (e: Error) => {
          finish({ ok: false, why: `tailscaled whois failed: ${e.message}` });
        });
        res.on('close', () => {
          if (!res.complete) finish({ ok: false, why: 'tailscaled whois closed before finishing' });
        });
        res.on('end', () => {
          if (res.statusCode !== 200) {
            finish({
              ok: false,
              why: `tailscaled whois refused: ${res.statusCode} ${body.trim().slice(0, 200)}`,
            });
            return;
          }
          try {
            finish(parseWhois(JSON.parse(body)));
          } catch {
            finish({ ok: false, why: 'tailscaled whois answered something unparseable' });
          }
        });
      },
    );
    const deadline = setTimeout(() => {
      req.destroy(new Error('tailscaled whois timed out'));
    }, timeoutMs);
    deadline.unref?.();
    req.on('error', (e: NodeJS.ErrnoException) => {
      if (e.code === 'ENOENT' || e.code === 'ECONNREFUSED') fail(new SocketMissing(e.message));
      else finish({ ok: false, why: `tailscaled whois failed: ${e.message}` });
    });
    req.end();
  });
}

function viaCli(addr: string, timeoutMs: number): Promise<WhoisAnswer> {
  const bins = tailscaleBins();
  const attempt = (i: number): Promise<WhoisAnswer> =>
    new Promise((resolve) => {
      const bin = bins[i];
      if (!bin) {
        resolve({ ok: false, why: 'no tailscaled socket and no tailscale CLI to ask' });
        return;
      }
      execFile(
        bin,
        ['whois', '--json', addr],
        { timeout: timeoutMs, maxBuffer: 1_000_000 },
        (err, stdout, stderr) => {
          if (err && (err as NodeJS.ErrnoException).code === 'ENOENT') {
            resolve(attempt(i + 1));
            return;
          }
          if (err) {
            resolve({
              ok: false,
              why: `tailscale whois failed: ${String(stderr || err.message)
                .trim()
                .slice(0, 200)}`,
            });
            return;
          }
          try {
            resolve(parseWhois(JSON.parse(stdout)));
          } catch {
            resolve({ ok: false, why: 'tailscale whois answered something unparseable' });
          }
        },
      );
    });
  return attempt(0);
}

/** The production whois: LocalAPI socket, then the CLI if the socket is absent. */
export function tailscaledWhois(opts: { socketPath?: string; timeoutMs?: number } = {}): Whois {
  const socketPath =
    opts.socketPath ?? process.env.MUXPAD_TAILSCALED_SOCKET ?? DEFAULT_TAILSCALED_SOCKET;
  const timeoutMs = opts.timeoutMs ?? 3000;
  return async (addr) => {
    try {
      return await viaLocalApi(addr, socketPath, timeoutMs);
    } catch (e) {
      if (e instanceof SocketMissing) return viaCli(addr, timeoutMs);
      return { ok: false, why: `tailscaled whois failed: ${String(e)}` };
    }
  };
}
