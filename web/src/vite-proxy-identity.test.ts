// @vitest-environment node
import { type Server, createServer as createHttp } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * Review #4 follow-up: the vite dev proxy is a second hop in front of the
 * server. A team server in MUXPAD_AUTH_MODE=tailscale trusts
 * `tailscale-user-login` because only `tailscale serve` reaches its loopback
 * port — so vite (run with --host, allowedHosts .ts.net) must not carry a
 * forged one through. Measured against the REAL vite config and a backend
 * that echoes what it received.
 */
describe('the vite dev proxy strips tailscale identity headers', () => {
  let backend: Server;
  let seen: Record<string, string | string[] | undefined>[] = [];
  // Vite's httpServer is Server | Http2SecureServer | null, so a hand-written
  // `Server | null` is narrower than what createServer actually returns and
  // fails the web typecheck. Only close() and the address are used here.
  let vite: {
    close(): Promise<void>;
    httpServer: { address(): string | AddressInfo | null } | null;
  } | null = null;
  let base = '';

  beforeAll(async () => {
    backend = createHttp((req, res) => {
      seen.push(req.headers);
      res.end('{}');
    });
    backend.on('upgrade', (req, socket) => {
      seen.push(req.headers);
      socket.destroy();
    });
    await new Promise<void>((r) => backend.listen(0, '127.0.0.1', r));
    process.env.MUXPAD_PORT = String((backend.address() as AddressInfo).port);
    const { createServer } = await import('vite');
    const server = await createServer({
      configFile: new URL('../vite.config.ts', import.meta.url).pathname,
      logLevel: 'silent',
      server: { port: 0, host: '127.0.0.1', strictPort: false },
    });
    await server.listen();
    vite = server;
    base = `http://127.0.0.1:${(server.httpServer?.address() as AddressInfo).port}`;
  }, 30_000);
  afterAll(async () => {
    await vite?.close();
    await new Promise<void>((r) => backend.close(() => r()));
  });

  it('a forged login never reaches the server; other headers do', async () => {
    seen = [];
    await fetch(`${base}/api/me`, {
      headers: {
        'tailscale-user-login': 'boss@trayo.ai',
        'tailscale-user-name': 'Boss',
        'tailscale-user-profile-pic': 'https://x',
        'tailscale-headers-info': 'https://tailscale.com/s/serve-headers',
        'x-muxpad-probe': 'kept',
      },
    });
    expect(seen).toHaveLength(1);
    const h = seen[0] ?? {};
    expect(h['x-muxpad-probe']).toBe('kept');
    expect(h['tailscale-user-login']).toBeUndefined();
    expect(h['tailscale-user-name']).toBeUndefined();
    expect(h['tailscale-user-profile-pic']).toBeUndefined();
    expect(h['tailscale-headers-info']).toBeUndefined();
  });

  it('…and not on a WebSocket upgrade either', async () => {
    seen = [];
    const { request } = await import('node:http');
    await new Promise<void>((resolve) => {
      const req = request(`${base}/ws/events`, {
        headers: {
          connection: 'Upgrade',
          upgrade: 'websocket',
          'sec-websocket-version': '13',
          'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
          'tailscale-user-login': 'boss@trayo.ai',
          'x-muxpad-probe': 'kept',
        },
      });
      req.on('upgrade', (_res, socket) => {
        socket.destroy();
        resolve();
      });
      req.on('response', () => resolve());
      req.on('error', () => resolve());
      req.end();
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.['x-muxpad-probe']).toBe('kept');
    expect(seen[0]?.['tailscale-user-login']).toBeUndefined();
  });
});
