// THE PROVISION-FAILURE REGISTRY, alone in a file.
//
// Split from pane-provision.ts for ONE reason: `decoratePane` (ptyd-cache.ts)
// has to read it, and the provisioner has to call `decoratePane` to announce a
// failure. Keeping the map here is what stops that from being an import cycle.
//
// The WHY of the registry — what it is for, why it is in memory rather than in
// SQLite, and what the retry ladder around it does — is in pane-provision.ts,
// which is the file to read.
const failures = new Map<string, string>();
const active = new Map<string, symbol>();

/** The reason this pane has no pty, or null if none was recorded. */
export function provisionError(paneId: string): string | null {
  return failures.get(paneId) ?? null;
}

/** Record a pane as out of attempts. */
export function setProvisionError(paneId: string, error: string): void {
  failures.set(paneId, error);
}

/** Start a ladder, superseding any earlier one. Only active ladders are stored. */
export function beginProvision(paneId: string): symbol {
  const token = Symbol(paneId);
  active.set(paneId, token);
  return token;
}

export function isCurrentProvision(paneId: string, token: symbol): boolean {
  return active.get(paneId) === token;
}

export function endProvision(paneId: string, token: symbol): void {
  if (isCurrentProvision(paneId, token)) active.delete(paneId);
}

/**
 * Forget a recorded failure; true iff there was one.
 *
 * Called by anything that starts the pane by another route — the respawn route
 * behind "Start agent", a runner hello, a delete — so the complaint can never
 * outlive the problem it describes.
 */
export function clearProvisionError(paneId: string): boolean {
  active.delete(paneId);
  return failures.delete(paneId);
}
