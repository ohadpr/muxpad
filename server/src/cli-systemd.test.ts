import { execFile } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);
const MUXPAD_BIN = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  'scripts',
  'muxpad',
);

/**
 * team-muxpad runs on a Linux VM under two systemd USER units. These tests run
 * the real CLI on whatever host CI is, with `uname` and `systemctl` stubbed on
 * PATH, so the Linux branch is exercised even on a Mac. What they cannot prove
 * is that systemd accepts the units — that is docs/team/LINUX.md's job.
 */
function linuxHost(opts: { mainPid?: string } = {}): {
  env: NodeJS.ProcessEnv;
  home: string;
  calls: string;
} {
  const root = mkdtempSync(join(tmpdir(), 'muxpad-systemd-'));
  const bin = join(root, 'bin');
  mkdirSync(bin, { recursive: true });
  const calls = join(root, 'systemctl.calls');
  writeFileSync(join(bin, 'uname'), '#!/bin/sh\necho Linux\n');
  // `show -p LoadState --value` → loaded; `show -p MainPID --value` → the pid.
  writeFileSync(
    join(bin, 'systemctl'),
    `#!/bin/sh
echo "$@" >> "${calls}"
case "$*" in
  *LoadState*) echo loaded ;;
  *MainPID*) echo "${opts.mainPid ?? '4242'}" ;;
esac
exit 0
`,
  );
  chmodSync(join(bin, 'uname'), 0o755);
  chmodSync(join(bin, 'systemctl'), 0o755);
  return {
    home: root,
    calls,
    env: {
      ...process.env,
      HOME: root,
      PATH: `${bin}:${process.env.PATH ?? ''}`,
      MUXPAD_PTYD_SOCKET: join(root, 'ptyd.sock'),
      MUXPAD_DATA_DIR: '',
    },
  };
}

const run = async (env: NodeJS.ProcessEnv, args: string[]) =>
  (await execFileAsync(MUXPAD_BIN, args, { env })).stdout;

describe('scripts/muxpad on a Linux host', () => {
  it('asks systemd about the default install', async () => {
    const { env, calls } = linuxHost();
    const out = await run(env, ['status']);
    expect(out).toContain('owner: systemd (muxpad.service, --user)');
    expect(out).toContain('4242');
    expect(readFileSync(calls, 'utf8')).toContain('--user show -p MainPID --value muxpad.service');
  });

  it('never asks systemd about an isolated instance', async () => {
    const { env, home } = linuxHost();
    const out = await run({ ...env, MUXPAD_DATA_DIR: join(home, 'dev') }, ['status']);
    expect(out).not.toContain('owner: systemd');
    expect(out).not.toContain('4242');
  });

  it('routes restart of the server through systemctl and leaves ptyd alone', async () => {
    const { env, calls } = linuxHost();
    await run(env, ['restart']);
    const log = readFileSync(calls, 'utf8');
    expect(log).toContain('--user restart muxpad.service');
    expect(log).not.toContain('restart muxpad-ptyd.service');
  });

  it('refuses to install units for an isolated instance', async () => {
    const { env, home } = linuxHost();
    await expect(
      execFileAsync(MUXPAD_BIN, ['service', 'install'], {
        env: { ...env, MUXPAD_DATA_DIR: join(home, 'dev') },
      }),
    ).rejects.toMatchObject({ stderr: expect.stringContaining('isolated instance') });
  });
});

describe('muxpad service print', () => {
  it('renders a ptyd unit and a server unit that only Wants= it', async () => {
    const { env, home } = linuxHost();
    const out = await run(env, ['service', 'print']);
    const [ptyd, server] = out.split('\n\n# Generated');
    expect(ptyd).toContain('Description=team-muxpad ptyd');
    expect(ptyd).toContain('ExecStart=');
    expect(ptyd).toContain('/server/dist/ptyd/index.js');
    expect(ptyd).toContain(`Environment=MUXPAD_DATA_DIR=${join(home, '.muxpad')}`);
    expect(ptyd).toContain(`EnvironmentFile=-${join(home, '.config/muxpad/env')}`);
    expect(server).toContain('Wants=muxpad-ptyd.service');
    // Requires= would stop/restart the server with ptyd and vice versa.
    expect(server).not.toContain('Requires=');
    expect(server).toContain('/server/dist/index.js');
    expect(server).toContain('Environment=MUXPAD_HOST=127.0.0.1');
    expect(server).toContain('KillMode=process');
  });

  it('defaults the team server to proxy sign-in (review R1, L3)', async () => {
    const { env } = linuxHost();
    const [, server] = (await run(env, ['service', 'print'])).split('\n\n# Generated');
    expect(server).toContain('Environment=MUXPAD_AUTH_MODE=proxy');
  });

  it('…AND PTYD, because the agents are its children', async () => {
    // An agent runner reads the mode from its OWN environment to choose which
    // standing rules to inject, and a pane's environment is ptyd's. The
    // server unit defaulted to proxy and this one defaulted to nothing, so a
    // team install that relied on the default served team pages to agents who
    // had been handed the PERSONAL rules — a broker, a passkey and a mail
    // archive that are not on that machine. Both halves behaving as
    // configured, nothing in any log.
    const { env } = linuxHost();
    const [ptyd, server] = (await run(env, ['service', 'print'])).split('\n\n# Generated');
    expect(ptyd).toContain('Environment=MUXPAD_AUTH_MODE=proxy');
    // The pair, stated as a pair: whatever the default is, it is one default.
    const mode = (u: string) => (u.match(/^Environment=MUXPAD_AUTH_MODE=(.*)$/m) ?? [])[1];
    expect(mode(ptyd ?? '')).toBe(mode(server ?? ''));
  });

  it('both units create files 0600/0700 (review R3, live #10)', async () => {
    const { env } = linuxHost();
    const [ptyd, server] = (await run(env, ['service', 'print'])).split('\n\n# Generated');
    expect(ptyd).toContain('UMask=0077');
    expect(server).toContain('UMask=0077');
  });

  it('cleans and waits for the socket the service actually binds (review R1, L6)', async () => {
    const { env } = linuxHost();
    const [ptyd] = (await run(env, ['service', 'print'])).split('\n\n# Generated');
    const exec = (ptyd ?? '').split('\n').filter((l) => /^ExecStart(Pre|Post)=/.test(l));
    expect(exec).toHaveLength(2);
    for (const line of exec) {
      expect(line).toContain('$$MUXPAD_PTYD_SOCKET');
      expect(line).not.toContain(env.MUXPAD_PTYD_SOCKET as string);
    }
  });
});

describe('service install and the env file (review R1, L7)', () => {
  function installHost(linger: { state?: string; enableOk?: boolean } = {}) {
    const h = linuxHost();
    const bin = join(h.home, 'bin');
    writeFileSync(
      join(bin, 'loginctl'),
      `#!/bin/sh
case "$1" in
  enable-linger) exit ${linger.enableOk === false ? 1 : 0} ;;
  show-user) echo ${linger.state ?? 'yes'} ;;
esac
exit 0
`,
    );
    chmodSync(join(bin, 'loginctl'), 0o755);
    const envfile = join(h.home, '.config', 'muxpad', 'env');
    mkdirSync(dirname(envfile), { recursive: true });
    return { ...h, envfile };
  }
  const install = (env: NodeJS.ProcessEnv) =>
    execFileAsync(MUXPAD_BIN, ['service', 'install'], { env }).then(
      (r) => ({ code: 0, err: r.stderr }),
      (e: { code?: number; stderr?: string }) => ({ code: e.code ?? 1, err: e.stderr ?? '' }),
    );

  it('tightens an existing world-readable env file without touching its bytes', async () => {
    const h = installHost();
    writeFileSync(h.envfile, 'MUXPAD_SLACK_BOT_TOKEN=xoxb-fake\n', { mode: 0o644 });
    chmodSync(h.envfile, 0o644);
    const r = await install(h.env);
    expect(r.code, r.err).toBe(0);
    expect(statSync(h.envfile).mode & 0o777).toBe(0o600);
    expect(readFileSync(h.envfile, 'utf8')).toBe('MUXPAD_SLACK_BOT_TOKEN=xoxb-fake\n');
  });

  it('creates a fresh one as 600 even under umask 022', async () => {
    const h = installHost();
    const r = await install(h.env);
    expect(r.code, r.err).toBe(0);
    expect(statSync(h.envfile).mode & 0o777).toBe(0o600);
  });

  it('a refused linger leaves a non-zero, actionable status (review R1, L9)', async () => {
    const h = installHost({ state: 'no', enableOk: false });
    const r = await install(h.env);
    expect(r.code).toBe(3);
    expect(r.err).toMatch(/enable-linger/);
  });

  it('linger already on succeeds even when the redundant request is refused', async () => {
    const h = installHost({ state: 'yes', enableOk: false });
    const r = await install(h.env);
    expect(r.code, r.err).toBe(0);
  });

  it('refuses a symlinked env file before enabling anything', async () => {
    const h = installHost();
    writeFileSync(join(h.home, 'elsewhere'), 'X=1\n');
    symlinkSync(join(h.home, 'elsewhere'), h.envfile);
    const r = await install(h.env);
    expect(r.code).not.toBe(0);
    expect(r.err).toMatch(/symlink/);
    let calls = '';
    try {
      calls = readFileSync(h.calls, 'utf8');
    } catch {
      /* systemd never asked */
    }
    expect(calls).not.toMatch(/enable|start/);
  });
});
