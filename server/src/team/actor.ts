import { AsyncLocalStorage } from 'node:async_hooks';
import type { Principal } from './identity.js';

/**
 * WHO IS DOING THIS, without threading it through every function.
 *
 * The middleware runs each request inside `runAs(principal)`, and the cron
 * scheduler runs each fire as the cron's owner. Store `create` methods read
 * {@link actorUserId} to stamp `owner_id`, so a tab created four calls deep
 * inside `agent-launch` is owned by whoever launched it — and so is a tab a
 * cron creates at 3 a.m.
 */
interface Ctx {
  p: Principal | null;
  /** New tabs created in this context start private (a private cron's fire). */
  privateByDefault?: boolean;
}
const als = new AsyncLocalStorage<Ctx>();

export function runAs<T>(
  p: Principal | null,
  fn: () => T,
  opts: { privateByDefault?: boolean } = {},
): T {
  return als.run({ p, ...opts }, fn);
}

export function currentPrincipal(): Principal | null {
  return als.getStore()?.p ?? null;
}

export function privateByDefault(): boolean {
  return als.getStore()?.privateByDefault === true;
}

/** The person the current work is for, or null (system / unknown / no request). */
export function actorUserId(): string | null {
  const p = currentPrincipal();
  if (!p) return null;
  if (p.kind === 'user') return p.user.id;
  if (p.kind === 'pane') return p.user?.id ?? null;
  return null;
}
