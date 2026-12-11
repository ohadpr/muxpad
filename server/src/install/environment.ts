import { statfsSync } from 'node:fs';
import { isDefaultInstall } from '../config.js';
import { DEFAULT_LIFESPAN_DAYS } from '../publish-expiry.js';
import { capConfig } from '../team/costs.js';
import {
  type Principal,
  isAdmin,
  isConfiguredAdmin,
  principalUser,
  teamAuthConfig,
} from '../team/identity.js';
import { SERVICE_SECRET_VARS, serviceSecret } from '../team/service-secrets.js';

/**
 * THE SERVICE ENVIRONMENT, SHOWN — and deliberately not edited.
 *
 * Most of muxpad's configuration is environment variables in the launchd
 * plist (or the systemd unit). They are read once at boot, so a value changed
 * from a web page would do nothing until a restart, and a restart kills every
 * running chat and terminal — which is the owner's call to time, never a
 * settings page's. Auth in particular: the mode and the admin list are the
 * server's whole idea of who may do anything (docs/team/TAILSCALE-AUTH.md), and
 * a page that could rewrite them would be the easiest way around all of it.
 *
 * So this is the table nobody had: every setting that changes behaviour, what
 * it is set to, what it would be if unset, and where to change it. A secret
 * says only whether it is set — never its value, its prefix or its length.
 */

export interface EnvRow {
  name: string;
  group: 'Auth' | 'Network' | 'Publishing' | 'Limits' | 'Data' | 'Voice' | 'Integrations';
  /** What it does, one line. */
  what: string;
  /** The value in force, or null when unset. ALWAYS null for a secret. */
  value: string | null;
  set: boolean;
  secret: boolean;
  /** What applies when it is unset. */
  fallback?: string;
  /** Only meaningful in team mode. */
  teamOnly?: boolean;
}

interface Spec {
  name: string;
  group: EnvRow['group'];
  what: string;
  fallback?: string;
  secret?: boolean;
  teamOnly?: boolean;
}

const SPECS: Spec[] = [
  {
    name: 'MUXPAD_AUTH_MODE',
    group: 'Auth',
    what: 'Who may use this server: off (one person), tailscale, or proxy',
    fallback: 'off',
  },
  {
    name: 'MUXPAD_ADMINS',
    group: 'Auth',
    what: 'Logins that are admins by configuration (re-promoted on every sign-in)',
    teamOnly: true,
  },
  {
    name: 'MUXPAD_AUTH_ALLOWED_DOMAIN',
    group: 'Auth',
    what: 'Only logins in these domains are admitted',
    teamOnly: true,
  },
  {
    name: 'MUXPAD_AUTH_ALLOWED_EMAILS',
    group: 'Auth',
    what: 'Only these logins are admitted (in addition to the domains)',
    teamOnly: true,
  },
  {
    name: 'MUXPAD_AUTH_PROXY_SECRET',
    group: 'Auth',
    what: 'Shared secret the sign-in proxy sends (proxy mode)',
    secret: true,
    teamOnly: true,
  },
  {
    name: 'MUXPAD_API_AUTH',
    group: 'Auth',
    what: 'Pane-key enforcement on the API: enforce, observe, or off',
    fallback: 'off',
  },
  { name: 'MUXPAD_HOST', group: 'Network', what: 'Address the UI binds', fallback: '127.0.0.1' },
  { name: 'MUXPAD_PORT', group: 'Network', what: 'Port the UI binds', fallback: '7777' },
  {
    name: 'MUXPAD_ALLOWED_ORIGINS',
    group: 'Network',
    what: 'Extra origins trusted for writes and WebSockets',
  },
  {
    name: 'MUXPAD_PUBLIC_BASE_URL',
    group: 'Publishing',
    what: 'Permanent artifact domain — outranks the one set on this page',
  },
  {
    name: 'MUXPAD_PUBLIC_PORT',
    group: 'Publishing',
    what: 'Port of the public artifact server',
    fallback: '7778',
  },
  {
    name: 'MUXPAD_NO_FUNNEL',
    group: 'Publishing',
    what: '1 = never run tailscale funnel on publish',
  },
  {
    name: 'MUXPAD_COST_CAP_USER_USD',
    group: 'Limits',
    what: 'Default per-person model spend cap, per 24h (each person can be overridden in Team)',
    teamOnly: true,
  },
  {
    name: 'MUXPAD_COST_CAP_AGENT_USD',
    group: 'Limits',
    what: 'Per-chat model spend cap, per 24h',
    teamOnly: true,
  },
  {
    name: 'MUXPAD_MAX_ACTIVE_TURNS_PER_USER',
    group: 'Limits',
    what: 'Turns one person may run at once',
    fallback: '8',
    teamOnly: true,
  },
  {
    name: 'MUXPAD_MAX_CRONS_PER_USER',
    group: 'Limits',
    what: 'Enabled schedules per person',
    fallback: '25',
    teamOnly: true,
  },
  {
    name: 'MUXPAD_CRON_MIN_INTERVAL_MIN',
    group: 'Limits',
    what: 'Fastest a person’s schedule may fire, in minutes',
    fallback: '5',
    teamOnly: true,
  },
  {
    name: 'MUXPAD_DATA_DIR',
    group: 'Data',
    what: 'Where the database, transcripts and artifacts live',
    fallback: '~/.muxpad',
  },
  {
    name: 'MUXPAD_USAGE_RETENTION_DAYS',
    group: 'Data',
    what: 'How long per-call usage rows are kept',
    fallback: '90',
  },
  {
    name: 'MUXPAD_OPENAI_API_KEY',
    group: 'Voice',
    what: 'OpenAI key for voice mode (falls back to OPENAI_API_KEY)',
    secret: true,
  },
  {
    name: 'MUXPAD_VOICE_DAILY_MINUTES',
    group: 'Voice',
    what: 'Daily voice minutes cap',
    fallback: '60',
  },
  {
    name: 'MUXPAD_SLACK_BOT_TOKEN',
    group: 'Integrations',
    what: 'Slack token (team mode)',
    secret: true,
    teamOnly: true,
  },
  {
    name: 'MUXPAD_GITHUB_APP_ID',
    group: 'Integrations',
    what: 'GitHub App id (team mode)',
    teamOnly: true,
  },
  {
    name: 'MUXPAD_GITHUB_APP_PRIVATE_KEY',
    group: 'Integrations',
    what: 'GitHub App private key (team mode)',
    secret: true,
    teamOnly: true,
  },
  {
    name: 'MUXPAD_TEAM_NAME',
    group: 'Integrations',
    what: 'The team’s name on the pill',
    fallback: 'Trayo',
    teamOnly: true,
  },
];

/** Every name above that holds a secret must be marked so — tested. */
export const ENV_SPECS: readonly Spec[] = SPECS;

export function environmentRows(env: NodeJS.ProcessEnv = process.env): EnvRow[] {
  const team = teamAuthConfig(env).mode !== 'off';
  return SPECS.filter((s) => team || !s.teamOnly).map((s) => {
    const raw =
      s.secret && (SERVICE_SECRET_VARS as readonly string[]).includes(s.name)
        ? serviceSecret(s.name as (typeof SERVICE_SECRET_VARS)[number], env)
        : s.name === 'MUXPAD_OPENAI_API_KEY'
          ? env.MUXPAD_OPENAI_API_KEY || env.OPENAI_API_KEY
          : env[s.name];
    const set = typeof raw === 'string' && raw.trim() !== '';
    return {
      name: s.name,
      group: s.group,
      what: s.what,
      value: s.secret || !set ? null : (raw as string),
      set,
      secret: !!s.secret,
      ...(s.fallback ? { fallback: s.fallback } : {}),
      ...(s.teamOnly ? { teamOnly: true } : {}),
    };
  });
}

export interface AuthView {
  mode: 'off' | 'proxy' | 'tailscale';
  /** Who the server thinks is asking — the one fact every other check rests on. */
  you: {
    kind: 'user' | 'pane' | 'system' | null;
    login: string | null;
    role: 'admin' | 'member' | null;
    admin: boolean;
    /** Admin because MUXPAD_ADMINS names the login (it cannot be demoted here). */
    configuredAdmin: boolean;
    /** How that identity was established, in a sentence. */
    how: string;
  };
  admins: string[];
  allowedDomains: string[];
  allowedEmails: string[];
  host: string;
}

export function authView(p: Principal | null, env: NodeJS.ProcessEnv = process.env): AuthView {
  const cfg = teamAuthConfig(env);
  const user = principalUser(p);
  const how =
    cfg.mode === 'off'
      ? `Single-user mode: there is no sign-in, and whoever reaches this server is the owner. What protects it is that it listens on ${cfg.host} only.`
      : cfg.mode === 'tailscale'
        ? 'Tailscale sign-in: `tailscale serve` told this server who you are (the tailscale-user-login header, from WhoIs on your connection). Your display name is not used — only the login.'
        : 'Sign-in proxy: the proxy vouched for your email with the shared secret on this request.';
  return {
    mode: cfg.mode,
    you: {
      kind: p?.kind ?? null,
      login: user?.email ?? null,
      role: user ? (user.role === 'admin' ? 'admin' : 'member') : null,
      admin: isAdmin(p),
      configuredAdmin: !!user && isConfiguredAdmin(user.email, cfg),
      how,
    },
    admins: cfg.admins,
    allowedDomains: cfg.allowedDomains,
    allowedEmails: cfg.allowedEmails,
    host: cfg.host,
  };
}

export interface DataView {
  dataDir: string;
  defaultInstall: boolean;
  /** Free space on the volume, or null if it could not be read. */
  freeBytes: number | null;
  totalBytes: number | null;
  /** Retention that is not an env var — fixed in code, stated so it is known. */
  retention: { what: string; value: string }[];
}

export function dataView(dataDir: string, env: NodeJS.ProcessEnv = process.env): DataView {
  let freeBytes: number | null = null;
  let totalBytes: number | null = null;
  try {
    const s = statfsSync(dataDir);
    freeBytes = s.bavail * s.bsize;
    totalBytes = s.blocks * s.bsize;
  } catch {
    /* unknown */
  }
  const usageDays = Number(env.MUXPAD_USAGE_RETENTION_DAYS);
  const caps = capConfig(env);
  return {
    dataDir,
    defaultInstall: isDefaultInstall(dataDir),
    freeBytes,
    totalBytes,
    retention: [
      {
        what: 'Published artifacts expire after',
        value: `${DEFAULT_LIFESPAN_DAYS} days by default; each artifact can be extended or kept from the Hosted view`,
      },
      {
        what: 'Usage rows are kept for',
        value: `${Number.isFinite(usageDays) && usageDays > 0 ? usageDays : 90} days`,
      },
      ...(teamAuthConfig(env).mode !== 'off'
        ? [
            {
              what: 'Default spend cap',
              value: `${caps.userUsd == null ? 'none' : `$${caps.userUsd}`} per person, ${caps.agentUsd == null ? 'none' : `$${caps.agentUsd}`} per chat, per 24h`,
            },
          ]
        : []),
    ],
  };
}
