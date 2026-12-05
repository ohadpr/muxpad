import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ArchiveDb } from '../archive/ArchiveDb.js';
import { EventBus } from '../events.js';
import { PtydCache } from '../ptyd-cache.js';
import type { PtydClient } from '../ptyd-client/PtydClient.js';
import { createApp } from '../server.js';
import { PaneStore } from '../store/PaneStore.js';
import { TabStore } from '../store/TabStore.js';
import { WorkspaceStore } from '../store/WorkspaceStore.js';
import { openDb } from '../store/db.js';
import { UserStore } from './UserStore.js';
import { installPaneOwnerResolver } from './access.js';
import { runAs } from './actor.js';
import { setPaneUserResolver } from './identity.js';
import { TEST_PROXY_SECRET, asPerson } from './test-support.js';

/**
 * Review R2 (fix-bypass F8): rows a teammate may not read must not crowd the
 * rows they may out of a page — the scope is applied while scanning, not
 * after a global LIMIT.
 */
afterEach(() => {
  vi.unstubAllEnvs();
  setPaneUserResolver(null);
});

function world() {
  vi.stubEnv('MUXPAD_AUTH_MODE', 'proxy');
  vi.stubEnv('MUXPAD_AUTH_PROXY_SECRET', TEST_PROXY_SECRET);
  vi.stubEnv('MUXPAD_AUTH_ALLOWED_DOMAIN', 'trayo.ai');
  const db = openDb(':memory:');
  installPaneOwnerResolver();
  const users = new UserStore(db);
  const ana = users.upsertSeen('ana@trayo.ai');
  users.upsertSeen('bo@trayo.ai');
  const dataDir = mkdtempSync(join(tmpdir(), 'muxpad-archive-r2-'));
  const archive = new ArchiveDb(join(dataDir, 'archive.sqlite'));
  const app = createApp({
    db,
    ptyd: {} as unknown as PtydClient,
    cache: new PtydCache(),
    dataDir,
    events: new EventBus(),
    archive,
  } as never);
  const { openPane, secretPane, secret } = runAs({ kind: 'user', user: ana }, () => {
    const ws = new WorkspaceStore(db).create({ name: 'Shared' });
    const open = new TabStore(db).create({ name: 'open', layout: 'x', workspace_id: ws.id });
    const s = new TabStore(db).create({ name: 'secret', layout: 'x', workspace_id: ws.id });
    return {
      openPane: new PaneStore(db).create({ tab_id: open.id, face: 'chat' }),
      secretPane: new PaneStore(db).create({ tab_id: s.id, face: 'chat' }),
      secret: s,
    };
  });
  db.prepare("UPDATE tabs SET visibility = 'private' WHERE id = ?").run(secret.id);
  const get = async (path: string, who: string) =>
    (await app.request(path, { headers: asPerson(who) })).json() as Promise<
      Record<string, { sid: string }[]>
    >;
  return { archive, openPane, secretPane, get };
}

const session = (archive: ArchiveDb, sid: string, paneId: string, ts: number) =>
  archive.upsertSession({
    sid,
    assistant: 'claude',
    cwd: '/x',
    pane_id: paneId,
    project_dir: null,
    first_ts: ts,
    last_ts: ts,
  });

describe('F8: hidden rows do not displace visible ones', () => {
  it('the archive list still shows an older visible session behind 1,001 newer private ones', async () => {
    const { archive, openPane, secretPane, get } = world();
    session(archive, 'sid-open', openPane.id, 1);
    for (let i = 0; i < 1001; i++) session(archive, `sid-secret-${i}`, secretPane.id, 10 + i);
    const sids = (await get('/api/archive/sessions?limit=5', 'bo@trayo.ai')).sessions?.map(
      (s) => s.sid,
    );
    expect(sids).toEqual(['sid-open']);
  });

  it('search still finds a visible match ranked behind 201 private ones', async () => {
    const { archive, openPane, secretPane, get } = world();
    session(archive, 'sid-open', openPane.id, 1);
    archive.insertMessages([
      { sid: 'sid-open', ts: 1, role: 'user', text: 'quokka and a lot of other words here' },
    ]);
    session(archive, 'sid-secret', secretPane.id, 2);
    archive.insertMessages(
      Array.from({ length: 201 }, (_, i) => ({
        sid: 'sid-secret',
        ts: 2 + i,
        role: 'user',
        text: 'quokka quokka quokka',
      })),
    );
    const hits = (await get('/api/search?q=quokka&limit=5', 'bo@trayo.ai')).hits?.map((h) => h.sid);
    expect(hits).toEqual(['sid-open']);
  });
});
