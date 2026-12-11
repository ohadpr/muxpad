/**
 * One check on the Installation settings page, in the shape every section
 * shares — and the same vocabulary as connectors/preflight.ts, so a page that
 * shows both does not have two meanings for "blocked".
 *
 *   ok       verified good, from here, just now.
 *   warn     works, but somebody will be surprised by it (an address with a
 *            shelf life, a certificate about to expire, a value that is ignored).
 *   blocked  verified bad. `found` says what, `remedy` says what to do.
 *   unknown  not checkable from this machine. `remedy` says how to check it
 *            by hand. Never reported as fine: a check nobody could run is a
 *            check nobody ran.
 *
 * "SAVED" IS NOT ONE OF THE STATES. The point of this page is that the things
 * that break quietly when edited by hand get looked at; a save that was never
 * checked is reported as unchecked, not as good.
 */
export type InstallCheckState = 'ok' | 'warn' | 'blocked' | 'unknown';

export interface InstallCheck {
  id: string;
  /** The question, in the owner's terms. */
  question: string;
  state: InstallCheckState;
  /** What was found. Present whenever there is anything to say. */
  found?: string;
  /** What to do about it. Copy-pasteable where it is a command. */
  remedy?: string;
}

/** The worst state in a list, for a one-word summary at the top of a card. */
export function overall(checks: readonly InstallCheck[]): InstallCheckState {
  const rank: Record<InstallCheckState, number> = { ok: 0, unknown: 1, warn: 2, blocked: 3 };
  let worst: InstallCheckState = 'ok';
  for (const c of checks) if (rank[c.state] > rank[worst]) worst = c.state;
  return checks.length ? worst : 'unknown';
}

export const errText = (e: unknown): string => {
  if (e instanceof Error) {
    const code = (e as NodeJS.ErrnoException).code;
    const cause = (e as { cause?: unknown }).cause;
    const inner =
      cause instanceof Error ? ` (${(cause as NodeJS.ErrnoException).code ?? cause.message})` : '';
    return `${code && !e.message.includes(code) ? `${code}: ` : ''}${e.message}${inner}`;
  }
  return String(e);
};
