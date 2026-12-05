/**
 * Server-only secrets (review R1, C1/L1 critical).
 *
 * On Linux both services load the same EnvironmentFile, so the Slack bot
 * token, the GitHub App signing key and the auth-proxy secret used to sit in
 * the environment of ptyd — and so of EVERY pane it spawns. One `env` in a
 * terminal printed them into the pty stream, which reaches the browser of
 * anyone watching that terminal.
 *
 * Now: the server MOVES them out of `process.env` at boot into this module
 * (so no child of the server inherits them either), ptyd deletes them at
 * boot, and the pane spawn sanitizer drops them as a last line. Connectors
 * read them through `serviceSecret`.
 *
 * Accepted limit (DECISIONS.md, one shared UID): a same-user process can still
 * read the EnvironmentFile or /proc/<pid>/environ of the server. What this
 * closes is the BROWSER path and accidental inheritance.
 */
export const SERVICE_SECRET_VARS = [
  'MUXPAD_SLACK_BOT_TOKEN',
  'MUXPAD_GITHUB_APP_PRIVATE_KEY',
  'MUXPAD_GITHUB_APP_PRIVATE_KEY_FILE',
  'MUXPAD_AUTH_PROXY_SECRET',
] as const;

const held = new Map<string, string>();

/** Is this an environment variable no child process may inherit? */
export function isServiceSecretVar(name: string): boolean {
  return (SERVICE_SECRET_VARS as readonly string[]).includes(name);
}

/** Move every service secret out of `env` into this process's memory. */
export function captureServiceSecrets(env: NodeJS.ProcessEnv = process.env): void {
  for (const k of SERVICE_SECRET_VARS) {
    const v = env[k];
    if (v !== undefined) {
      held.set(k, v);
      delete env[k];
    }
  }
}

/** Drop them without keeping them (ptyd: it never needs them). */
export function dropServiceSecrets(env: NodeJS.ProcessEnv = process.env): void {
  for (const k of SERVICE_SECRET_VARS) delete env[k];
}

/**
 * Read a service secret. An explicitly passed env (tests, a caller with its
 * own map) wins; for the real process env, fall back to what boot captured.
 */
export function serviceSecret(
  name: (typeof SERVICE_SECRET_VARS)[number],
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  return env[name] ?? (env === process.env ? held.get(name) : undefined);
}

export function __resetServiceSecretsForTest(): void {
  held.clear();
}
