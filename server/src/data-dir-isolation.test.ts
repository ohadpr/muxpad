import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { startNodeAgent } from './node-agent/index.js';
import { readOriginIdentity } from './node-agent/origin-identity.js';

/**
 * ── ISOLATED RUNS NEVER REACH ~/.muxpad ───────────────────────────────────
 *
 * `MUXPAD_DATA_DIR` (and `opts.dataDir`) is the boundary that keeps dev runs
 * and tests off the owner's live install at `~/.muxpad`. Each test below pins
 * a path that silently ignored that boundary and fell straight back to the
 * live socket, cookie jar, origin key or diagnostics directory.
 */

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');

let tmp: string | null = null;
afterEach(() => {
  if (tmp) rmSync(tmp, { recursive: true, force: true });
  tmp = null;
});

describe('MUXPAD_DATA_DIR / dataDir isolation from live ~/.muxpad', () => {
  it('startNodeAgent derives ptydSocket from opts.dataDir instead of live ~/.muxpad/ptyd.sock', async () => {
    tmp = mkdtempSync(join(tmpdir(), 'muxpad-iso-node-'));
    const sockPath = join(tmp, 'ptyd.sock');
    let hitIsolatedPtyd = false;

    const ptydHttp = createServer();
    const ptydWss = new WebSocketServer({ server: ptydHttp });
    ptydWss.on('connection', (ws) => {
      hitIsolatedPtyd = true;
      ws.send('hello-isolated-ptyd');
    });
    await new Promise<void>((r) => ptydHttp.listen(sockPath, r));

    const token = 'b'.repeat(64);
    const port = 7941;
    const prevPtydEnv = process.env.MUXPAD_PTYD_SOCKET;
    Reflect.deleteProperty(process.env, 'MUXPAD_PTYD_SOCKET');
    const agent = await startNodeAgent({
      port,
      host: '127.0.0.1',
      token,
      dataDir: tmp,
      archive: false,
      log: () => {},
    });
    try {
      const received = await new Promise<string | null>((resolveMsg) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/control`, {
          headers: { 'x-muxpad-node-token': token },
        });
        const timer = setTimeout(() => {
          ws.close();
          resolveMsg(null);
        }, 1500);
        ws.on('message', (d) => {
          clearTimeout(timer);
          ws.close();
          resolveMsg(d.toString());
        });
        ws.on('close', () => {
          clearTimeout(timer);
          resolveMsg(null);
        });
        ws.on('error', () => {
          clearTimeout(timer);
          resolveMsg(null);
        });
      });
      expect(hitIsolatedPtyd).toBe(true);
      expect(received).toBe('hello-isolated-ptyd');
    } finally {
      agent.close();
      ptydWss.close();
      ptydHttp.close();
      if (prevPtydEnv !== undefined) process.env.MUXPAD_PTYD_SOCKET = prevPtydEnv;
    }
  });

  it('readOriginIdentity default honors MUXPAD_DATA_DIR instead of ~/.muxpad', () => {
    const prev = process.env.MUXPAD_DATA_DIR;
    process.env.MUXPAD_DATA_DIR = '/tmp/isolated-origin-dir';
    const seen: string[] = [];
    try {
      readOriginIdentity(undefined, {
        statSync: ((p: string) => {
          seen.push(p);
          throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        }) as never,
        readFileSync: (() => '') as never,
      });
    } finally {
      if (prev === undefined) Reflect.deleteProperty(process.env, 'MUXPAD_DATA_DIR');
      else process.env.MUXPAD_DATA_DIR = prev;
    }
    expect(seen).toEqual(['/tmp/isolated-origin-dir/origin-key']);
  });

  it('ptyd/index.ts honors MUXPAD_DATA_DIR before falling back to ~/.muxpad/ptyd.sock', async () => {
    const mod = (await import('./ptyd/index.js')) as {
      resolvePtydSocketPath?: (env?: NodeJS.ProcessEnv) => string;
    };
    expect(typeof mod.resolvePtydSocketPath).toBe('function');
    expect(mod.resolvePtydSocketPath!({ MUXPAD_DATA_DIR: '/tmp/dev-ptyd' })).toBe(
      '/tmp/dev-ptyd/ptyd.sock',
    );
    expect(
      mod.resolvePtydSocketPath!({
        MUXPAD_DATA_DIR: '/tmp/dev-ptyd',
        MUXPAD_PTYD_SOCKET: '/tmp/explicit.sock',
      }),
    ).toBe('/tmp/explicit.sock');
  });

  it('browser/host/mcp.ts default cookie jar honors MUXPAD_DATA_DIR before ~/.muxpad', async () => {
    const mod = (await import('./browser/host/mcp.js')) as {
      defaultJarPath?: (env?: NodeJS.ProcessEnv) => string;
    };
    expect(typeof mod.defaultJarPath).toBe('function');
    expect(mod.defaultJarPath!({ MUXPAD_DATA_DIR: '/tmp/dev-mcp' })).toBe(
      '/tmp/dev-mcp/browser-profiles/default.cookies.json',
    );
    const src = readFileSync(join(REPO_ROOT, 'server/src/browser/host/mcp.ts'), 'utf8');
    expect(src).not.toContain('${process.env.HOME}/.muxpad/browser-profiles/default.cookies.json');
  });

  it('scripts/quota-probe.mjs honors MUXPAD_DATA_DIR for auth-diagnostics', () => {
    const src = readFileSync(join(REPO_ROOT, 'scripts/quota-probe.mjs'), 'utf8');
    expect(src).not.toContain("join(homedir(), '.muxpad', 'auth-diagnostics')");
    expect(src).toContain('MUXPAD_DATA_DIR');
  });
});
