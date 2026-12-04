/**
 * Test fixtures for team mode. The proxy secret is MANDATORY in proxy mode
 * (review R1), so every test person carries it, exactly as oauth2-proxy
 * injects it in production.
 */
export const TEST_PROXY_SECRET = 'test-proxy-secret-0123456789abcdef';

export function asPerson(email: string, extra: Record<string, string> = {}) {
  return { 'x-forwarded-email': email, 'x-muxpad-proxy-secret': TEST_PROXY_SECRET, ...extra };
}

/** A real pane row (a pane key only names a pane that exists, in team mode). */
export async function seedPane(db: import('better-sqlite3').Database): Promise<string> {
  const { WorkspaceStore } = await import('../store/WorkspaceStore.js');
  const { TabStore } = await import('../store/TabStore.js');
  const { PaneStore } = await import('../store/PaneStore.js');
  const w = new WorkspaceStore(db).create({ name: 'seed' });
  const t = new TabStore(db).create({ name: 'seed', layout: 'x', workspace_id: w.id });
  return new PaneStore(db).create({ tab_id: t.id, face: 'chat' }).id;
}
