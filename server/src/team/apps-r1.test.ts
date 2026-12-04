import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAppRegistry } from '../apps/AppRegistry.js';
import { appsRoutes } from '../routes/apps.js';
import { AppStore } from '../store/AppStore.js';
import { TabStore } from '../store/TabStore.js';
import { WorkspaceStore } from '../store/WorkspaceStore.js';
import { openDb } from '../store/db.js';
import { UserStore } from './UserStore.js';
import { runAs } from './actor.js';

/** Review R1, V11 — an app's runtime belongs to the app's owner. */
afterEach(() => vi.unstubAllEnvs());

function world() {
  const db = openDb(':memory:');
  const users = new UserStore(db);
  const ana = users.upsertSeen('ana@trayo.ai');
  const boss = users.upsertSeen('boss@trayo.ai', { admin: true });
  const app = runAs({ kind: 'user', user: ana }, () =>
    new AppStore(db).create({
      slug: 'ana-app',
      name: 'Ana app',
      cwd: '/tmp',
      command: 'true',
      url: 'http://127.0.0.1:9/',
    }),
  );
  const registry = createAppRegistry({
    db,
    ptyd: { ensurePane: async () => undefined, killPane: async () => undefined },
    log: () => {},
  });
  return { db, ana, boss, app, registry };
}

const runtimeOwner = (db: ReturnType<typeof openDb>, appId: string) =>
  db
    .prepare(
      'SELECT t.owner_id FROM apps a JOIN panes p ON p.id = a.pane_id JOIN tabs t ON t.id = p.tab_id WHERE a.id = ?',
    )
    .get(appId) as { owner_id: string | null } | undefined;

describe('V11: the runtime tab is the app owner’s', () => {
  it('when an admin starts it', async () => {
    const { db, ana, boss, app, registry } = world();
    await runAs({ kind: 'user', user: boss }, () => registry.materialize(app.id));
    expect(runtimeOwner(db, app.id)?.owner_id).toBe(ana.id);
  });

  it('when a background repair (no principal) rebuilds it', async () => {
    const { db, ana, app, registry } = world();
    await registry.materialize(app.id);
    expect(runtimeOwner(db, app.id)?.owner_id).toBe(ana.id);
  });

  it('an app made from a private chat does not name it to others', async () => {
    const { db, ana, app } = world();
    const t = runAs({ kind: 'user', user: ana }, () => {
      const w = new WorkspaceStore(db).create({ name: 'W' });
      return new TabStore(db).create({ name: 'secret', layout: 'x', workspace_id: w.id });
    });
    db.prepare("UPDATE tabs SET visibility = 'private' WHERE id = ?").run(t.id);
    db.prepare('UPDATE apps SET origin_tab = ? WHERE id = ?').run(t.id, app.id);
    const r = appsRoutes({ db } as never);
    const bo = new UserStore(db).upsertSeen('bo@trayo.ai');
    const list = async (u: typeof bo) =>
      (await runAs({ kind: 'user', user: u }, async () => (await r.request('/')).json())) as {
        apps: { origin_tab: string | null }[];
      };
    expect((await list(bo)).apps[0]?.origin_tab).toBeNull();
    expect((await list(ana)).apps[0]?.origin_tab).toBe(t.id);
  });
});
