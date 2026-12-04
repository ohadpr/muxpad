/**
 * Keep the previous value when a poll returns the same thing.
 *
 * For a state setter's updater: `setX((prev) => sameJson(prev, next))`. A poll
 * parses a fresh object every tick, and storing it unconditionally hands every
 * memo downstream a new identity — which, for anything feeding ChatPane's
 * transcript memo, rebuilds the whole conversation with nothing changed. JSON
 * is the right equality here because the value WAS JSON a moment ago; the
 * payloads are a few KB at most.
 */
export function sameJson<T>(prev: T, next: T): T {
  return JSON.stringify(prev) === JSON.stringify(next) ? prev : next;
}
