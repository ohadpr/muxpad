import { existsSync, renameSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export interface Config {
  host: string;
  port: number;
  dataDir: string;
  /**
   * Unix-domain socket path where ptyd listens. The main server connects to
   * this via PtydClient; ptyd binds it on startup. Defaults to
   * `<dataDir>/ptyd.sock` so a custom data dir keeps the socket alongside
   * the database. Override via MUXPAD_PTYD_SOCKET for split deployments.
   */
  ptydSocketPath: string;
  /**
   * Second listener serving ONLY `<dataDir>/public/` — the internet-facing
   * artifact host behind Tailscale Funnel (see public-server.ts). Kept on a
   * dedicated port precisely so the funnel never touches the main
   * unauthenticated UI port.
   */
  publicPort: number;
  /**
   * Bind address for the public static server. 127.0.0.1 by default — the
   * funnel proxies to loopback, so nothing else needs to reach it directly.
   */
  publicHost: string;
  /**
   * MUXPAD_NO_FUNNEL=1 disables all tailscale exec on publish (isolated /
   * test instances). Publishes then return the local URL + a warning.
   */
  funnelEnabled: boolean;
  /**
   * MUXPAD_PUBLIC_BASE_URL — the origin published artifact links are built
   * from, overriding every discovered value. This is where a PERMANENT domain
   * belongs: Tailscale Funnel's :8443 is blocked outbound on many real
   * networks, so a discovered funnel url produces links that work for the
   * publisher and fail for the recipient. See public-base.ts for the full
   * precedence chain (and `muxpad publish --set-base` for an ephemeral tunnel,
   * which is a database pin rather than config).
   */
  publicBaseUrl?: string;
  /**
   * Voice mode's non-secret settings. The API KEY IS DELIBERATELY NOT HERE —
   * see {@link voiceApiKey}.
   */
  voice: VoiceSettings;
}

/** Everything about voice mode that is safe to hold in a plain object. */
export interface VoiceSettings {
  /** TTS voice name. MUXPAD_VOICE_NAME. */
  voice: string;
  /** Hard per-session wall-clock ceiling. MUXPAD_VOICE_SESSION_MINUTES. */
  sessionTtlMs: number;
  /** Daily minute ceiling. MUXPAD_VOICE_DAILY_MINUTES. */
  dailyCapMinutes: number;
}

/** A positive number from the environment, or the default. Rejects junk and
 *  zero/negative rather than silently disabling a cap. */
function positiveNumber(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function loadVoiceSettings(env: NodeJS.ProcessEnv = process.env): VoiceSettings {
  return {
    voice: env.MUXPAD_VOICE_NAME?.trim() || 'marin',
    sessionTtlMs: Math.round(positiveNumber(env.MUXPAD_VOICE_SESSION_MINUTES, 10) * 60_000),
    dailyCapMinutes: positiveNumber(env.MUXPAD_VOICE_DAILY_MINUTES, 60),
  };
}

/**
 * The OpenAI key for voice mode — muxpad's first real secret.
 *
 * A FUNCTION, not a field on {@link Config}, on purpose. Everything else in this
 * file is a plain value that any future `console.log(config)`, health endpoint,
 * crash dump or `muxpad doctor` could reasonably print. A key that lives only
 * inside a call, read at the one call site that builds the OpenAI transport
 * (voice/live.ts), cannot be printed by a line nobody thought about.
 *
 * MUXPAD_OPENAI_API_KEY first so a user who already exports OPENAI_API_KEY for
 * some other tool can point muxpad at a separate, budget-capped project key
 * without disturbing it.
 */
export function voiceApiKey(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const key = env.MUXPAD_OPENAI_API_KEY?.trim() || env.OPENAI_API_KEY?.trim();
  return key || undefined;
}

/**
 * Is this the machine's ONE real install, or a scratch instance?
 *
 * It decides who may claim machine-wide history. The archive mirrors every
 * transcript under `~/.claude/projects` so that search works across every
 * session ever run here — deliberate, and right for the install the person
 * actually uses. It is very wrong for the other kind: a throwaway instance on
 * a temp data dir ingested the lot and wrote 9.3 GB before anyone noticed,
 * three times in one afternoon, and filled the disk. Measured 2026-12-05;
 * the same instance pointed at an empty Claude tree came to 1.7 MB.
 *
 * The test is the DATA DIR, not a flag, because that is what actually makes
 * an instance separate and it cannot be forgotten at a call site.
 */
export function isDefaultInstall(dataDir: string, home = homedir()): boolean {
  return resolve(dataDir) === resolve(join(home, '.muxpad'));
}

export function loadConfig(): Config {
  // One-time migration from the pre-rename data dir. If ~/.webagents holds
  // a real DB and the user doesn't have a meaningful ~/.muxpad yet, rename
  // in place so existing workspaces + panes carry over without surprise
  // data loss. We treat ~/.muxpad as "doesn't count" if it has no db.sqlite
  // — this catches the case where a stale daemon (or this very startup
  // racing) created an empty new dir before the migration could run.
  const home = homedir();
  const newDir = join(home, '.muxpad');
  const legacyDir = join(home, '.webagents');
  const legacyHasDb = existsSync(join(legacyDir, 'db.sqlite'));
  const newHasDb = existsSync(join(newDir, 'db.sqlite'));
  if (!process.env.MUXPAD_DATA_DIR && legacyHasDb && !newHasDb) {
    try {
      // Drop an empty placeholder if it exists; otherwise rename will fail.
      if (existsSync(newDir)) rmSync(newDir, { recursive: true, force: true });
      renameSync(legacyDir, newDir);
    } catch {
      // ignore — startup will create the new dir below
    }
  }

  const dataDir = process.env.MUXPAD_DATA_DIR ?? newDir;
  return {
    // Default to localhost. Tailscale users should set MUXPAD_HOST to their
    // tailnet IP (e.g. `tailscale ip -4`); Tailscale-only is the v1 access
    // boundary and there is no auth. NEVER default to 0.0.0.0.
    host: process.env.MUXPAD_HOST ?? '127.0.0.1',
    port: Number(process.env.MUXPAD_PORT ?? 7777),
    dataDir,
    ptydSocketPath: process.env.MUXPAD_PTYD_SOCKET ?? join(dataDir, 'ptyd.sock'),
    publicPort: Number(process.env.MUXPAD_PUBLIC_PORT ?? 7778),
    publicHost: process.env.MUXPAD_PUBLIC_HOST ?? '127.0.0.1',
    funnelEnabled: process.env.MUXPAD_NO_FUNNEL !== '1',
    voice: loadVoiceSettings(),
    ...(process.env.MUXPAD_PUBLIC_BASE_URL
      ? { publicBaseUrl: process.env.MUXPAD_PUBLIC_BASE_URL }
      : {}),
  };
}
