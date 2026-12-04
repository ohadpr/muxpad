import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ArchiveDb } from '../archive/ArchiveDb.js';
import { EventBus } from '../events.js';
import { localFunnel } from '../funnel.js';
import { PtydCache } from '../ptyd-cache.js';
import type { PtydClient } from '../ptyd-client/PtydClient.js';
import { recentFolders } from '../routes/agent-launch.js';
import { createApp } from '../server.js';
import { PaneStore } from '../store/PaneStore.js';
import { TabStore } from '../store/TabStore.js';
import { WorkspaceStore } from '../store/WorkspaceStore.js';
import { openDb } from '../store/db.js';
import { UserStore } from './UserStore.js';
import { installPaneOwnerResolver } from './access.js';
import { runAs } from './actor.js';
import { setPaneUserResolver } from './identity.js';
import { sessionAccessFilter } from './session-access.js';
import { TEST_PROXY_SECRET, asPerson } from './test-support.js';

/**
 * Review R1 — what a teammate must not read: search and archive (V4),
 * activity and boot (V5), usage (A6), and publishing (A1–A3/V13). Plus the
 * deletion tombstones and the append-only audit trigger (A12).
 */
afterEach(() => {
  vi.unstubAllEnvs();
  setPaneUserResolver(null);
});

function world() {
  vi.stubEnv('MUXPAD_AUTH_MODE', 'proxy');
  vi.stubEnv('MUXPAD_AUTH_PROXY_SECRET', TEST_PROXY_SECRET);
  vi.stubEnv('MUXPAD_AUTH_ALLOWED_DOMAIN', 'trayo.ai');
  // These fixtures publish from scratch dirs: an admin-configured root (R2).
  vi.stubEnv('MUXPAD_PUBLISH_ROOTS', tmpdir());
  vi.stubEnv('MUXPAD_ADMINS', 'boss@trayo.ai');
  vi.stubEnv('MUXPAD_PUBLIC_BASE_URL', 'https://pub.trayo.ai');
  const db = openDb(':memory:');
  installPaneOwnerResolver();
  const users = new UserStore(db);
  const ana = users.upsertSeen('ana@trayo.ai');
  const bo = users.upsertSeen('bo@trayo.ai');
  users.upsertSeen('boss@trayo.ai', { admin: true });
  const dataDir = mkdtempSync(join(tmpdir(), 'muxpad-leaks-r1-'));
  const archive = new ArchiveDb(join(dataDir, 'archive.sqlite'));
  const app = createApp({
    db,
    ptyd: {} as unknown as PtydClient,
    cache: new PtydCache(),
    dataDir,
    events: new EventBus(),
    archive,
    publish: {
      funnel: localFunnel(7999, 'test'),
      publicBaseUrl: 'https://pub.trayo.ai',
      baseProbe: async () => ({ alive: true }) as never,
    },
  } as never);
  const made = runAs({ kind: 'user', user: ana }, () => {
    const ws = new WorkspaceStore(db).create({ name: 'Shared' });
    const open = new TabStore(db).create({ name: 'open', layout: 'x', workspace_id: ws.id });
    const secret = new TabStore(db).create({ name: 'secret', layout: 'x', workspace_id: ws.id });
    const openPane = new PaneStore(db).create({ tab_id: open.id, face: 'chat' });
    const secretPane = new PaneStore(db).create({ tab_id: secret.id, face: 'chat' });
    return { ws, open, secret, openPane, secretPane };
  });
  db.prepare("UPDATE tabs SET visibility = 'private' WHERE id = ?").run(made.secret.id);
  const get = async (path: string, who: string) =>
    (await app.request(path, { headers: asPerson(who) })).json() as Promise<
      Record<string, unknown>
    >;
  return { db, app, archive, dataDir, ana, bo, get, ...made };
}

function index(archive: ArchiveDb, sid: string, paneId: string | null, text: string) {
  archive.upsertSession({
    sid,
    assistant: 'claude',
    cwd: '/x',
    pane_id: paneId,
    project_dir: null,
    first_ts: 1,
    last_ts: 2,
  });
  archive.insertMessages([{ sid, ts: Date.now(), role: 'user', text }]);
}

describe('V4: search and archive', () => {
  it('a private chat’s text never reaches a teammate — before or after deletion', async () => {
    const { db, archive, get, openPane, secretPane, secret } = world();
    index(archive, 'sid-open', openPane.id, 'zebracorn public');
    index(archive, 'sid-secret', secretPane.id, 'zebracorn classified');
    index(archive, 'sid-orphan', null, 'zebracorn orphan');
    const hits = async (who: string) =>
      ((await get('/api/search?q=zebracorn', who)).hits as { sid: string }[]).map((h) => h.sid);
    expect((await hits('bo@trayo.ai')).sort()).toEqual(['sid-open']);
    expect((await hits('ana@trayo.ai')).sort()).toEqual(['sid-open', 'sid-secret']);
    expect((await hits('boss@trayo.ai')).sort()).toEqual(['sid-open', 'sid-orphan', 'sid-secret']);
    const sessions = async (who: string) =>
      ((await get('/api/archive/sessions', who)).sessions as { sid: string }[]).map((s) => s.sid);
    expect((await sessions('bo@trayo.ai')).sort()).toEqual(['sid-open']);

    // Delete the private chat: its pane row is gone, its privacy is not.
    db.prepare('DELETE FROM tabs WHERE id = ?').run(secret.id);
    expect(await hits('bo@trayo.ai')).toEqual(['sid-open']);
    expect((await hits('ana@trayo.ai')).sort()).toEqual(['sid-open', 'sid-secret']);
    expect(await sessions('bo@trayo.ai')).toEqual(['sid-open']);
  });

  it('a deleted TEAM chat stays readable by the team', () => {
    const { db, bo, openPane, open } = world();
    db.prepare('DELETE FROM tabs WHERE id = ?').run(open.id);
    const may = sessionAccessFilter(db, { kind: 'user', user: bo });
    expect(may(openPane.id)).toBe(true);
  });

  it('a workspace deletion cascades the tombstones too', () => {
    const { db, bo, ana, ws, secretPane, openPane } = world();
    db.prepare('DELETE FROM workspaces WHERE id = ?').run(ws.id);
    const bob = sessionAccessFilter(db, { kind: 'user', user: bo });
    const anaF = sessionAccessFilter(db, { kind: 'user', user: ana });
    expect(bob(secretPane.id)).toBe(false);
    expect(bob(openPane.id)).toBe(true);
    expect(anaF(secretPane.id)).toBe(true);
  });
});

describe('V5: activity, rounds, envelopes, boot, folders', () => {
  it('previews are not read for a private chat', async () => {
    const { get, secret, open } = world();
    const body = await get(`/api/tabs/previews?ids=${secret.id},${open.id}`, 'bo@trayo.ai');
    expect(Object.keys(body.previews as object)).not.toContain(secret.id);
  });

  it('a private child’s rounds stay out of a team parent’s log', async () => {
    const { db, ana, ws, open, get } = world();
    const child = runAs({ kind: 'user', user: ana }, () =>
      new TabStore(db).create({ name: 'w', layout: 'x', workspace_id: ws.id, spawned_by: open.id }),
    );
    db.prepare("UPDATE tabs SET visibility = 'private' WHERE id = ?").run(child.id);
    const body = await get(`/api/tabs/${open.id}/spawn-rounds`, 'bo@trayo.ai');
    expect(JSON.stringify(body)).not.toContain(child.id);
    const owner = await get(`/api/tabs/${open.id}/spawn-rounds`, 'ana@trayo.ai');
    expect(JSON.stringify(owner)).toContain(child.id);
  });

  it('grouped envelopes and boot selection do not name a private workspace', async () => {
    const { db, ana, get } = world();
    const hidden = runAs({ kind: 'user', user: ana }, () =>
      new WorkspaceStore(db).create({ name: 'Hidden Plans' }),
    );
    db.prepare("UPDATE workspaces SET visibility = 'private' WHERE id = ?").run(hidden.id);
    const lookup = await get('/api/tabs/lookup?q=x', 'bo@trayo.ai');
    expect(JSON.stringify(lookup)).not.toContain('Hidden Plans');
    const boot = await get(`/api/boot?w=${hidden.slug}`, 'bo@trayo.ai');
    expect(boot.workspaceId).toBeNull();
    expect(JSON.stringify(boot)).not.toContain(hidden.id);
    const own = await get(`/api/boot?w=${hidden.slug}`, 'ana@trayo.ai');
    expect(own.workspaceId).toBe(hidden.id);
  });

  it('the folder picker does not suggest a private chat’s directory', () => {
    const { db, bo, secretPane, openPane } = world();
    const d1 = mkdtempSync(join(tmpdir(), 'pub-dir-'));
    const d2 = mkdtempSync(join(tmpdir(), 'secret-dir-'));
    db.prepare("UPDATE panes SET cwd = ?, kind = 'shell' WHERE id = ?").run(d1, openPane.id);
    db.prepare("UPDATE panes SET cwd = ?, kind = 'shell' WHERE id = ?").run(d2, secretPane.id);
    const may = sessionAccessFilter(db, { kind: 'user', user: bo });
    const names = recentFolders(db, 50, may).map((f) => f.name);
    expect(names.some((n) => d2.endsWith(n))).toBe(false);
    expect(names.some((n) => d1.endsWith(n))).toBe(true);
  });
});

describe('A6: usage lists only chats you can see', () => {
  it('a private chat’s spend row is absent for a teammate, present for owner and admin', async () => {
    const { db, get, secret, ana } = world();
    db.prepare(
      'INSERT INTO usage_events (at, owner_id, tab_id, pane_id, cost_usd) VALUES (?, ?, ?, ?, ?)',
    ).run(Date.now(), ana.id, secret.id, null, 1.5);
    const rows = async (who: string) =>
      ((await get('/api/team/usage', who)).agents as { tab_id: string }[]).map((a) => a.tab_id);
    expect(await rows('bo@trayo.ai')).toEqual([]);
    expect(await rows('ana@trayo.ai')).toEqual([secret.id]);
    expect(await rows('boss@trayo.ai')).toEqual([secret.id]);
  });
});

describe('A1–A3/V13: publishing', () => {
  async function published() {
    const w = world();
    const src = join(mkdtempSync(join(tmpdir(), 'pub-src-')), 'src');
    mkdirSync(src);
    writeFileSync(join(src, 'index.html'), '<h1>ana</h1>');
    const post = (who: string, body: unknown) =>
      w.app.request('/api/publish', {
        method: 'POST',
        headers: { ...asPerson(who), 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    const made = (await (await post('ana@trayo.ai', { path: src, name: 'report' })).json()) as {
      slug: string;
    };
    return { ...w, src, post, made };
  }

  it('a teammate cannot republish over someone else’s name (implicit or --update)', async () => {
    const { post, made, dataDir } = await published();
    const evil = join(mkdtempSync(join(tmpdir(), 'pub-src-')), 'evil');
    mkdirSync(evil);
    writeFileSync(join(evil, 'index.html'), '<h1>bo</h1>');
    expect((await post('bo@trayo.ai', { path: evil, name: 'report' })).status).toBe(403);
    expect((await post('bo@trayo.ai', { path: evil, name: made.slug, update: true })).status).toBe(
      403,
    );
    const live = readFileSync(join(dataDir, 'public', made.slug, 'index.html'), 'utf8');
    expect(live).toBe('<h1>ana</h1>');
    expect((await post('ana@trayo.ai', { path: evil, name: 'report' })).status).toBe(201);
  });

  it('delete by short name acts on — and checks — the exact same artifact', async () => {
    const { app, post, made, dataDir } = await published();
    const other = join(mkdtempSync(join(tmpdir(), 'pub-src-')), 'draft');
    mkdirSync(other);
    writeFileSync(join(other, 'index.html'), 'draft');
    await new Promise((r) => setTimeout(r, 5));
    expect((await post('bo@trayo.ai', { path: other, name: 'report-draft' })).status).toBe(201);
    const del = await app.request('/api/publish/report', {
      method: 'DELETE',
      headers: asPerson('bo@trayo.ai'),
    });
    expect(del.status).toBe(403);
    expect(readFileSync(join(dataDir, 'public', made.slug, 'index.html'), 'utf8')).toContain('ana');
  });

  it('a publish card cannot be dropped into someone else’s chat; origins are redacted', async () => {
    const { post, src, openPane, db, get, secret, secretPane } = await published();
    expect((await post('bo@trayo.ai', { path: src, pane: openPane.id })).status).toBe(403);
    // Ana publishes from her private chat; Bo sees the artifact, not the chat.
    const ok = await post('ana@trayo.ai', { path: src, name: 'mine', pane: secretPane.id });
    expect(ok.status).toBe(201);
    const list = JSON.stringify(await get('/api/publish', 'bo@trayo.ai'));
    expect(list).not.toContain(secret.id);
  });
});

describe('A12: the audit log is append-only even against INSERT OR REPLACE', () => {
  it('refuses a replacement that reuses an id', () => {
    const { db } = world();
    db.prepare(
      "INSERT INTO audit_log (at, actor_kind, verb, outcome) VALUES (1, 'system', 'x', 'ok')",
    ).run();
    const id = (db.prepare('SELECT id FROM audit_log').get() as { id: number }).id;
    expect(() =>
      db
        .prepare(
          "INSERT OR REPLACE INTO audit_log (id, at, actor_kind, verb, outcome) VALUES (?, 2, 'system', 'forged', 'ok')",
        )
        .run(id),
    ).toThrow(/append-only/);
    expect(
      (db.prepare('SELECT verb FROM audit_log WHERE id = ?').get(id) as { verb: string }).verb,
    ).toBe('x');
  });
});
