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
 * Review R3 (fix-bypass F7): hidden rows are removed IN THE DATABASE, before
 * the scan budget and page boundaries — locally and on a remote node, which
 * now receives the caller's scope instead of returning a globally limited
 * page for the primary to filter afterwards.
 */
afterEach(() => {
  vi.unstubAllEnvs();
  setPaneUserResolver(null);
});

function world(remote?: (q: string, o: any) => any) {
  vi.stubEnv('MUXPAD_AUTH_MODE', 'proxy');
  vi.stubEnv('MUXPAD_AUTH_PROXY_SECRET', TEST_PROXY_SECRET);
  vi.stubEnv('MUXPAD_AUTH_ALLOWED_DOMAIN', 'trayo.ai');
  const db = openDb(':memory:');
  installPaneOwnerResolver();
  const users = new UserStore(db);
  const ana = users.upsertSeen('ana@trayo.ai');
  users.upsertSeen('bo@trayo.ai');
  const dataDir = mkdtempSync(join(tmpdir(), 'muxpad-archive-r3-'));
  const archive = new ArchiveDb(join(dataDir, 'archive.sqlite'));
  const searchCalls: any[] = [];
  const app = createApp({
    db,
    ptyd: {} as unknown as PtydClient,
    cache: new PtydCache(),
    dataDir,
    events: new EventBus(),
    archive,
    ...(remote
      ? {
          searchHosts: async (q: string, o: any) => {
            searchCalls.push(o);
            return [{ nodeId: 'n1', name: 'vm', ...remote(q, o) }];
          },
        }
      : {}),
  } as never);
  const { openPane, secretPane } = runAs({ kind: 'user', user: ana }, () => {
    const ws = new WorkspaceStore(db).create({ name: 'Shared' });
    const open = new TabStore(db).create({ name: 'open', layout: 'x', workspace_id: ws.id });
    const s = new TabStore(db).create({ name: 'secret', layout: 'x', workspace_id: ws.id });
    db.prepare("UPDATE tabs SET visibility = 'private' WHERE id = ?").run(s.id);
    return {
      openPane: new PaneStore(db).create({ tab_id: open.id, face: 'chat' }),
      secretPane: new PaneStore(db).create({ tab_id: s.id, face: 'chat' }),
    };
  });
  db.prepare("UPDATE panes SET node_id = 'n1' WHERE id IN (?, ?)").run(openPane.id, secretPane.id);
  const get = async (path: string) =>
    (await app.request(path, { headers: asPerson('bo@trayo.ai') })).json() as Promise<
      Record<string, { sid: string }[]>
    >;
  return { archive, openPane, secretPane, get, searchCalls };
}

describe('F7: the scan budget is spent on rows the caller may read', () => {
  it('100,000 newer private sessions do not empty a visible browse page', async () => {
    const { archive, openPane, secretPane, get } = world();
    archive.upsertSession({
      sid: 'sid-open',
      assistant: 'claude',
      cwd: '/x',
      pane_id: openPane.id,
      project_dir: null,
      first_ts: 1,
      last_ts: 1,
    });
    const ins = (archive as any).db.prepare(
      'INSERT INTO archive_sessions (sid, assistant, cwd, pane_id, project_dir, first_ts, last_ts) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
    (archive as any).db.transaction(() => {
      for (let i = 0; i < 100_001; i++)
        ins.run(`sid-s-${i}`, 'claude', '/x', secretPane.id, null, 10 + i, 10 + i);
    })();
    const sids = (await get('/api/archive/sessions?limit=1')).sessions?.map((s) => s.sid);
    expect(sids).toEqual(['sid-open']);
  }, 30_000);

  it('a remote node is asked with the caller’s scope, so a page of one is the visible hit', async () => {
    const { openPane, secretPane, get, searchCalls } = world((_q, o) => {
      // A node honouring the scope drops the hidden pane's hit in SQL.
      const all = [
        { sid: 'r-secret', ts: 9, role: 'user', snippet: 'x', session: { pane_id: secretPane.id } },
        { sid: 'r-open', ts: 8, role: 'user', snippet: 'x', session: { pane_id: openPane.id } },
      ];
      const hide: string[] = o.scope?.hidePanes ?? [];
      return {
        hits: all.filter((h) => !hide.includes(h.session.pane_id)).slice(0, o.limit),
        fallback: false,
      };
    });
    const hits = (await get('/api/search?q=x&limit=1&hosts=1')).hits?.map((h) => h.sid);
    expect(searchCalls[0]?.scope?.hidePanes).toContain(secretPane.id);
    expect(searchCalls[0]?.scope?.hidePanes).not.toContain(openPane.id);
    expect(hits).toEqual(['r-open']);
  });
});

describe('F7: a node filters in its own SQL', () => {
  it('drops hidden panes and, for a scoped caller, sessions with no pane — before the limit', () => {
    const archive = new ArchiveDb(
      join(mkdtempSync(join(tmpdir(), 'muxpad-arch-node-')), 'a.sqlite'),
    );
    const s = (sid: string, pane: string | null) =>
      archive.upsertSession({
        sid,
        assistant: 'claude',
        cwd: '/x',
        pane_id: pane,
        project_dir: null,
        first_ts: 1,
        last_ts: 1,
      });
    s('hid', 'P-hidden');
    s('orphan', null);
    s('ok', 'P-open');
    archive.insertMessages(
      ['hid', 'hid', 'orphan', 'orphan', 'ok'].map((sid, i) => ({
        sid,
        ts: i,
        role: 'user',
        text: sid === 'ok' ? 'wombat' : 'wombat wombat wombat',
      })),
    );
    const { hits } = archive.search('wombat', {
      limit: 1,
      scope: { hidePanes: ['P-hidden'], requirePane: true },
    });
    expect(hits.map((h) => h.sid)).toEqual(['ok']);
  });
});
