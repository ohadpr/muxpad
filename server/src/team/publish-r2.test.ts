import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ArchiveDb } from '../archive/ArchiveDb.js';
import { EventBus } from '../events.js';
import { localFunnel } from '../funnel.js';
import { PtydCache } from '../ptyd-cache.js';
import { createApp } from '../server.js';
import { openDb } from '../store/db.js';
import { UserStore } from './UserStore.js';
import { installPaneOwnerResolver } from './access.js';
import { setPaneUserResolver } from './identity.js';
import { artifactsDirFor } from './publish-sources.js';
import { TEST_PROXY_SECRET, asPerson } from './test-support.js';

/**
 * Review R2 (critical, two reviewers): in team mode a publish source must be
 * the caller's own — never a server file. Ported from the reviewer's
 * abuse-r2.test.ts and extended to symlinks and parent directories.
 */
afterEach(() => {
  vi.unstubAllEnvs();
  setPaneUserResolver(null);
});

function world() {
  vi.stubEnv('MUXPAD_AUTH_MODE', 'proxy');
  vi.stubEnv('MUXPAD_AUTH_PROXY_SECRET', TEST_PROXY_SECRET);
  vi.stubEnv('MUXPAD_AUTH_ALLOWED_DOMAIN', 'trayo.ai');
  vi.stubEnv('MUXPAD_ADMINS', 'boss@trayo.ai');
  vi.stubEnv('MUXPAD_PUBLIC_BASE_URL', 'https://pub.trayo.ai');
  const db = openDb(':memory:');
  installPaneOwnerResolver();
  const users = new UserStore(db);
  users.upsertSeen('ana@trayo.ai');
  const bo = users.upsertSeen('bo@trayo.ai');
  users.upsertSeen('boss@trayo.ai', { admin: true });
  const dataDir = mkdtempSync(join(tmpdir(), 'muxpad-pub-r2-'));
  const app = createApp({
    db,
    ptyd: {} as never,
    cache: new PtydCache(),
    dataDir,
    events: new EventBus(),
    archive: new ArchiveDb(join(dataDir, 'archive.sqlite')),
    publish: {
      funnel: localFunnel(7999, 'test'),
      publicBaseUrl: 'https://pub.trayo.ai',
      baseProbe: async () => ({ alive: true }) as never,
    },
  } as never);
  return { db, app, dataDir, bo };
}

const publish = (app: ReturnType<typeof world>['app'], who: string, path: string) =>
  app.request('/api/publish', {
    method: 'POST',
    headers: { ...asPerson(who), 'content-type': 'application/json' },
    body: JSON.stringify({ path, audience: 'public' }),
  });

function leaked(dataDir: string, marker: string): boolean {
  const pub = join(dataDir, 'public');
  return (
    existsSync(pub) &&
    (readdirSync(pub, { recursive: true }) as string[]).some((f) => {
      try {
        return readFileSync(join(pub, String(f)), 'utf8').includes(marker);
      } catch {
        return false;
      }
    })
  );
}

function secretFile() {
  const cfg = mkdtempSync(join(tmpdir(), 'muxpad-cfg-'));
  const envFile = join(cfg, 'env');
  writeFileSync(envFile, 'MUXPAD_SLACK_BOT_TOKEN=xoxb-SECRET\n');
  return { cfg, envFile };
}

describe('R2: publish sources in team mode', () => {
  it('a signed-in teammate cannot publish a server-side secret file (reviewer’s test)', async () => {
    const { app, dataDir } = world();
    const { envFile } = secretFile();
    const res = await publish(app, 'bo@trayo.ai', envFile);
    expect({ status: res.status, leaked: leaked(dataDir, 'xoxb-SECRET') }).toEqual({
      status: 403,
      leaked: false,
    });
  });

  it('nor an admin, nor through the parent directory', async () => {
    const { app, dataDir } = world();
    const { cfg, envFile } = secretFile();
    expect((await publish(app, 'boss@trayo.ai', envFile)).status).toBe(403);
    expect((await publish(app, 'bo@trayo.ai', cfg)).status).toBe(403);
    expect(leaked(dataDir, 'xoxb-SECRET')).toBe(false);
  });

  it('the server’s own data dir is never a source', async () => {
    const { app, dataDir } = world();
    writeFileSync(join(dataDir, 'api-secret'), 'INSTALLKEY-MARKER\n');
    expect((await publish(app, 'bo@trayo.ai', join(dataDir, 'api-secret'))).status).toBe(403);
    // (400: upstream already refuses an ancestor of the public dir.)
    expect([400, 403]).toContain((await publish(app, 'bo@trayo.ai', dataDir)).status);
  });

  it('a symlink inside an allowed directory cannot reach out', async () => {
    const { app, dataDir, bo } = world();
    const { envFile } = secretFile();
    const site = join(artifactsDirFor(bo.id), `site-${Date.now()}`);
    mkdirSync(site, { recursive: true });
    writeFileSync(join(site, 'index.html'), '<p>hi</p>');
    symlinkSync(envFile, join(site, 'env'));
    expect((await publish(app, 'bo@trayo.ai', site)).status).toBe(403);
    expect((await publish(app, 'bo@trayo.ai', join(site, 'env'))).status).toBe(403);
    expect(leaked(dataDir, 'xoxb-SECRET')).toBe(false);
  });

  it('a file holding a credential is refused even inside the caller’s roots', async () => {
    const { app, bo } = world();
    const dir = artifactsDirFor(bo.id);
    mkdirSync(dir, { recursive: true });
    const f = join(dir, `notes-${Date.now()}.txt`);
    writeFileSync(f, 'token: ghs_abcdefghijklmnopqrstuvwxyz0123\n');
    expect((await publish(app, 'bo@trayo.ai', f)).status).toBe(403);
  });

  it('control: the caller’s own artifact publishes', async () => {
    const { app, bo } = world();
    const dir = artifactsDirFor(bo.id);
    mkdirSync(dir, { recursive: true });
    const f = join(dir, `report-${Date.now()}.html`);
    writeFileSync(f, '<h1>report</h1>');
    const r = await publish(app, 'bo@trayo.ai', f);
    expect(r.status, await r.clone().text()).toBe(201);
  });

  it('another person’s artifacts dir is not the caller’s', async () => {
    const { app, db } = world();
    const ana = new UserStore(db).byEmail('ana@trayo.ai');
    const dir = artifactsDirFor(ana?.id as string);
    mkdirSync(dir, { recursive: true });
    const f = join(dir, `private-${Date.now()}.html`);
    writeFileSync(f, '<h1>ana only</h1>');
    expect((await publish(app, 'bo@trayo.ai', f)).status).toBe(403);
  });

  it('an artifact with no publisher on record (in flight, legacy, restored DB) is an admin’s', async () => {
    const { app, db, bo, dataDir } = world();
    const dir = artifactsDirFor(bo.id);
    mkdirSync(dir, { recursive: true });
    const f = join(dir, `keep-${Date.now()}.html`);
    writeFileSync(f, '<h1>BO-BYTES</h1>');
    const r = await publish(app, 'bo@trayo.ai', f);
    const { slug } = (await r.json()) as { slug: string };
    // The window between the tree going live and attribution being written,
    // or a DB restored from before it, looks exactly like this:
    db.prepare('DELETE FROM publishes').run();
    const del = (who: string) =>
      app.request(`/api/publish/${slug}`, { method: 'DELETE', headers: asPerson(who) });
    expect((await del('ana@trayo.ai')).status).toBe(403);
    expect(leaked(dataDir, 'BO-BYTES')).toBe(true);
    expect((await del('boss@trayo.ai')).status).toBeLessThan(300);
  });
});
