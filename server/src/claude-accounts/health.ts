/**
 * IS THIS ACCOUNT WELL, AND DOES ANYONE NEED TO DO ANYTHING ABOUT IT?
 *
 * An account drops out of the rotation three ways, and they are not the same:
 *
 *  - FULL (a usage window refused it). Normal and temporary; it ends by itself
 *    at a known time and the pool routes around it. Nobody is asked to do
 *    anything, and the person who contributed it is not told — that would be
 *    a nag about the system working.
 *  - SIGNED OUT (an auth failure benched it, CREDENTIAL_RETRY_MS). The login
 *    expired or was revoked. Only the person whose subscription it is can fix
 *    it, so this is the one that asks them.
 *  - NEVER CONNECTED. The person has not contributed one yet.
 *
 * `personClaudeState` is what a person is told about THEIR account — never
 * anybody else's. `accountHealth` is the admin's view of any account.
 */
import type { Account, AccountPool, QuotaUse } from './pool.js';

export type AccountHealth =
  | { state: 'ok' }
  | { state: 'full'; until: number; reason: string }
  | { state: 'signed_out'; since: number; retrying: boolean }
  | { state: 'disabled' };

export function accountHealth(pool: AccountPool | null, a: Account, now = Date.now()) {
  if (!a.enabled) return { state: 'disabled' } as AccountHealth;
  if (pool) {
    const cred = pool.credential(a.id);
    // A dead mark whose retry window has passed is still a login that last
    // FAILED. The pool will try it once more; the person is still the fix,
    // and "fine" would be a lie until a turn succeeds (which writes `ok` and
    // clears expiresAt).
    if (cred.state === 'dead' || cred.expiresAt > 0)
      return {
        state: 'signed_out',
        since: cred.updatedAt,
        retrying: cred.state === 'ok',
      } as AccountHealth;
    const block = pool.db
      .prepare(
        'SELECT until_ms, reason FROM cooldowns WHERE account = ? AND until_ms > ? ORDER BY until_ms DESC LIMIT 1',
      )
      .get(a.id, now) as { until_ms: number; reason: string } | undefined;
    if (block)
      return { state: 'full', until: block.until_ms, reason: block.reason } as AccountHealth;
  }
  return { state: 'ok' } as AccountHealth;
}

/**
 * The ONE thing a person is ever asked about: a subscription THEY connected
 * whose login has since failed. Not having connected one is not a problem —
 * contributing is optional, and somebody who skipped has nothing broken.
 */
export type PromptKind = 'signed_out';

export type OwnedAccount = {
  id: string;
  label: string;
  health: AccountHealth;
  usage: QuotaUse[];
};

export type PersonClaudeState = {
  /** Every account this person contributed — none, one, or several. */
  accounts: OwnedAccount[];
  /** What this person should be asked to do, if anything. */
  needs: PromptKind | null;
};

export function personClaudeState(
  accounts: Account[],
  pool: AccountPool | null,
  userId: string,
): PersonClaudeState {
  const mine = accounts
    .filter((a) => a.owner === userId)
    .sort((a, b) => a.priority - b.priority)
    .map((a) => ({
      id: a.id,
      label: a.label,
      health: accountHealth(pool, a),
      usage: pool?.usage(a.id) ?? [],
    }));
  return {
    accounts: mine,
    // Disabled by an admin is an admin's decision, not a thing to nag about.
    needs: mine.some((a) => a.health.state === 'signed_out') ? 'signed_out' : null,
  };
}
