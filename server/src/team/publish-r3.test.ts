import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ArchiveDb } from '../archive/ArchiveDb.js';
import { EventBus } from '../events.js';
import { localFunnel } from '../funnel.js';
import { __resetPaneKeys, initPaneKeys, paneKeyFor } from '../pane-key.js';
import { PtydCache } from '../ptyd-cache.js';
import { createApp } from '../server.js';
import { PaneStore } from '../store/PaneStore.js';
import { TabStore } from '../store/TabStore.js';
import { WorkspaceStore } from '../store/WorkspaceStore.js';
import { openDb } from '../store/db.js';
import { UserStore } from './UserStore.js';
import { installPaneOwnerResolver } from './access.js';
import { runAs } from './actor.js';
import { setPaneUserResolver } from './identity.js';
import { artifactsDirFor } from './publish-sources.js';
import { TEST_PROXY_SECRET, asPerson } from './test-support.js';

/**
 * Review R3 — what the server reads on someone's behalf (live #2, #3, #7;
 * fix-bypass F1, F2, F3). Roots are folders the server assigned (the
 * caller's artifacts dir) or an admin allowlist — never a working directory
 * the caller chose; the bytes promoted are the bytes inspected, and anything
 * that cannot be fully inspected is refused.
 */
const keys = mkdtempSync(join(tmpdir(), 'muxpad-pub-r3-keys-'));
beforeAll(() => initPaneKeys(keys));
afterAll(() => __resetPaneKeys());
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
  const ana = users.upsertSeen('ana@trayo.ai');
  const bo = users.upsertSeen('bo@trayo.ai');
  const dataDir = mkdtempSync(join(tmpdir(), 'muxpad-pub-r3-'));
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
  const chat = (user: typeof ana, cwd: string) =>
    runAs({ kind: 'user', user }, () => {
      const w = new WorkspaceStore(db).create({ name: user.email });
      const t = new TabStore(db).create({ name: 'c', layout: 'x', workspace_id: w.id });
      return new PaneStore(db).create({ tab_id: t.id, face: 'chat', cwd });
    });
  // Ana's private worktree with a confidential file.
  const anaWork = mkdtempSync(join(tmpdir(), 'muxpad-ana-work-'));
  writeFileSync(join(anaWork, 'plan.txt'), 'ANA-CONFIDENTIAL\n');
  chat(ana, anaWork);
  const boArt = artifactsDirFor(bo.id);
  mkdirSync(boArt, { recursive: true });
  return { db, app, dataDir, ana, bo, chat, anaWork, boArt };
}

const post = (
  app: ReturnType<typeof world>['app'],
  headers: Record<string, string>,
  path: string,
) =>
  app.request('/api/publish', {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({ path, audience: 'public' }),
  });
const byPath = (
  app: ReturnType<typeof world>['app'],
  paneId: string,
  headers: Record<string, string>,
  path: string,
) =>
  app.request(`/api/panes/${paneId}/attachments/by-path`, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({ path }),
  });
const asPane = (id: string) => ({
  'x-muxpad-pane': id,
  'x-muxpad-pane-key': paneKeyFor(id) as string,
});
function leaked(dataDir: string, marker: string): boolean {
  for (const sub of ['public', 'attachments']) {
    const d = join(dataDir, sub);
    if (!existsSync(d)) continue;
    for (const f of readdirSync(d, { recursive: true }) as string[]) {
      try {
        if (readFileSync(join(d, String(f)), 'latin1').includes(marker)) return true;
      } catch {
        /* a directory */
      }
    }
  }
  return false;
}

describe('live #3 / F1: a working directory you chose is not a publish root', () => {
  it('a shell chat opened in a teammate’s worktree does not let you publish from it', async () => {
    const { app, dataDir, bo, chat, anaWork } = world();
    chat(bo, anaWork);
    const r = await post(app, asPerson('bo@trayo.ai'), join(anaWork, 'plan.txt'));
    expect(r.status).toBe(403);
    expect(leaked(dataDir, 'ANA-CONFIDENTIAL')).toBe(false);
  });

  it('nor your own chat’s folder: only your artifacts dir and admin roots', async () => {
    const { app, bo, chat } = world();
    const mine = mkdtempSync(join(tmpdir(), 'muxpad-bo-work-'));
    writeFileSync(join(mine, 'x.html'), '<p>hi</p>');
    chat(bo, mine);
    expect((await post(app, asPerson('bo@trayo.ai'), join(mine, 'x.html'))).status).toBe(403);
    vi.stubEnv('MUXPAD_PUBLISH_ROOTS', mine);
    expect((await post(app, asPerson('bo@trayo.ai'), join(mine, 'x.html'))).status).toBe(201);
  });

  it('control: the artifacts dir publishes', async () => {
    const { app, boArt } = world();
    writeFileSync(join(boArt, 'ok.html'), '<p>ok</p>');
    expect((await post(app, asPerson('bo@trayo.ai'), join(boArt, 'ok.html'))).status).toBe(201);
  });
});

describe('live #7: no existence oracle', () => {
  it('a missing path and an existing forbidden one get the same answer', async () => {
    const { app } = world();
    const a = await post(app, asPerson('bo@trayo.ai'), '/etc/hosts');
    const b = await post(app, asPerson('bo@trayo.ai'), '/etc/no-such-file-r3');
    expect(a.status).toBe(403);
    expect(b.status).toBe(403);
    expect(await a.json()).toEqual(await b.json());
  });
});

describe('live #2: attachments by path', () => {
  it('a signed-in person cannot use it at all', async () => {
    const { app, dataDir, bo, chat, boArt } = world();
    const p = chat(bo, boArt);
    writeFileSync(join(dataDir, 'vapid.json'), '{"privateKey":"VAPID-PRIVATE"}');
    const r = await byPath(app, p.id, asPerson('bo@trayo.ai'), join(dataDir, 'vapid.json'));
    expect(r.status).toBe(403);
    expect(leaked(dataDir, 'VAPID-PRIVATE')).toBe(false);
  });

  it('an agent gets the publish source policy; its own artifacts work', async () => {
    const { app, dataDir, bo, chat, boArt, anaWork } = world();
    const p = chat(bo, boArt);
    writeFileSync(join(dataDir, 'vapid.json'), '{"privateKey":"VAPID-PRIVATE"}');
    for (const bad of [join(dataDir, 'vapid.json'), join(anaWork, 'plan.txt'), '/nope/x.txt'])
      expect((await byPath(app, p.id, asPane(p.id), bad)).status).toBe(403);
    writeFileSync(join(boArt, 'shot.png'), 'PNG');
    expect((await byPath(app, p.id, asPane(p.id), join(boArt, 'shot.png'))).status).toBe(201);
  });
});

describe('F2: only fully inspected bytes are promoted', () => {
  const cases: [string, Buffer | string][] = [
    [
      'big.txt',
      Buffer.concat([Buffer.alloc(9 * 1024 * 1024, 0x61), Buffer.from('xoxb-1234567890-ABCDEFGH')]),
    ],
    ['bundle.zip', Buffer.from('PK\u0003\u0004 compressed bytes')],
    ['wide.txt', Buffer.from('xoxb-1234567890-ABCDEFGH', 'utf16le')],
    ['db.txt', 'DATABASE_URL=postgres://app:s3cretPass@db.internal:5432/x\n'],
    ['aws.txt', 'key AKIAABCDEFGHIJKLMNOP\n'],
    ['ant.txt', 'sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWX\n'],
    ['.env', 'HELLO=1\n'],
  ];
  for (const [name, body] of cases)
    it(`refuses ${name}`, async () => {
      const { app, boArt } = world();
      writeFileSync(join(boArt, name), body);
      expect((await post(app, asPerson('bo@trayo.ai'), join(boArt, name))).status).toBe(403);
    });

  it('a directory with one bad file is refused whole', async () => {
    const { app, dataDir, boArt } = world();
    const d = join(boArt, 'site');
    mkdirSync(d);
    writeFileSync(join(d, 'index.html'), 'SITE-MARKER');
    writeFileSync(join(d, 'config.txt'), 'x AKIAABCDEFGHIJKLMNOP');
    expect((await post(app, asPerson('bo@trayo.ai'), d)).status).toBe(403);
    expect(leaked(dataDir, 'SITE-MARKER')).toBe(false);
  });
});

describe('F3: a hard link is a second name for someone else’s file', () => {
  it('is refused', async () => {
    const { app, dataDir, boArt, anaWork } = world();
    linkSync(join(anaWork, 'plan.txt'), join(boArt, 'innocent.txt'));
    expect((await post(app, asPerson('bo@trayo.ai'), join(boArt, 'innocent.txt'))).status).toBe(
      403,
    );
    expect(leaked(dataDir, 'ANA-CONFIDENTIAL')).toBe(false);
  });
});
