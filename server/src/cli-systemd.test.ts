import { execFile } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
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
});
