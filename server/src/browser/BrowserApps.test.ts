import type Database from 'better-sqlite3';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AppStore } from '../store/AppStore.js';
import { browserTestDb } from '../test-helpers/browserTestDb.js';
import {
  browserHostCommand,
  cdpPortFromViewerUrl,
  ensureBrowserApp,
  listBrowserApps,
  takenBrowserPorts,
} from './BrowserApps.js';
import { BROWSER_PORT_RANGE } from './BrowserProfile.js';

/**
 * One profile, one app row, one owner.
 *
 * This is where the September bug is actually prevented. Everything upstream
 * makes the slug a pure function of the profile name; this is the thing that
 * refuses to create a second row when asked twice.
 */

let db: Database.Database;
let registry: { start: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn> };

function deps(overrides: Partial<Parameters<typeof ensureBrowserApp>[1]> = {}) {
  return {
    db,
    dataDir: '/data',
    chromePath: '/bin/chrome',
    hostEntry: '/opt/muxpad/dist/browser/host/cli.js',
    registry,
    cwd: '/home/me',
    log: () => {},
    // ALIVE BY DEFAULT, so every test that is not about liveness keeps saying
    // what it said. Without this the default probe reaches a port nothing is
    // listening on, every enabled row looks dead, and "asking twice" would
    // relaunch instead of being idempotent.
    reachable: async () => true,
    ...overrides,
  };
}

beforeEach(() => {
  // The REAL schema — see test-helpers/browserTestDb.
  db = browserTestDb();
  // The real AppRegistry.start ENABLES the row and stop disables it. A fake
  // that does neither makes every row look permanently stopped, which silently
  // skips the branches keyed on it — the command-drift restart, for one.
  registry = {
    start: vi.fn(async (id: string) => {
      db.prepare('UPDATE apps SET enabled = 1 WHERE id = ?').run(id);
    }),
    stop: vi.fn(async (id: string) => {
      db.prepare('UPDATE apps SET enabled = 0 WHERE id = ?').run(id);
    }),
  };
});

describe('registering', () => {
  it('creates one row named after the profile and starts it', async () => {
    const state = await ensureBrowserApp('Shopping', deps());
    expect(state.slug).toBe('browser-shopping');
    expect(state.state).toBe('started');
    expect(registry.start).toHaveBeenCalledOnce();
    expect(new AppStore(db).getBySlug('browser-shopping')).not.toBeNull();
  });

  it('is idempotent — asking twice cannot make two owners', async () => {
    // The whole subsystem exists because ~20 processes opened one profile
    // directory. If this ever creates a second row, that is back.
    await ensureBrowserApp('shopping', deps());
    await ensureBrowserApp('shopping', deps());
    expect(new AppStore(db).list().filter((a) => a.slug === 'browser-shopping')).toHaveLength(1);
  });

  it('treats two spellings of a profile as the same owner', async () => {
    await ensureBrowserApp('Shopping', deps());
    await ensureBrowserApp('  shopping  ', deps());
    expect(new AppStore(db).list()).toHaveLength(1);
  });

  it('can register without opening a browser', async () => {
    const state = await ensureBrowserApp('shopping', deps({ start: false }));
    expect(state.state).toBe('registered');
    expect(registry.start).not.toHaveBeenCalled();
  });

  it('starts the browser when a launch request overlaps registration', async () => {
    const registering = ensureBrowserApp('shopping', deps({ start: false }));
    const starting = ensureBrowserApp('shopping', deps());
    expect((await registering).state).toBe('registered');
    expect((await starting).state).toBe('started');
    expect(registry.start).toHaveBeenCalledOnce();
    expect(new AppStore(db).list()).toHaveLength(1);
  });

  it('stores the VIEWER url, because that is what a person opens', async () => {
    const state = await ensureBrowserApp('shopping', deps());
    const row = new AppStore(db).getBySlug('browser-shopping');
    expect(row?.url).toBe(state.viewerUrl);
    expect(state.viewerUrl).not.toBe(state.cdpUrl);
  });
});

describe('ports', () => {
  it('gives two profiles different CDP ports', async () => {
    await ensureBrowserApp('shopping', deps());
    await ensureBrowserApp('research', deps());
    const ports = [...takenBrowserPorts(db)];
    expect(new Set(ports).size).toBe(2);
  });

  it('never hands a second profile a port already registered', async () => {
    // Two owners on one debugging port is the same collision as two owners on
    // one profile directory — just later, and much harder to see.
    for (const name of ['a', 'b', 'c', 'd', 'e', 'f']) await ensureBrowserApp(name, deps());
    const ports = [...takenBrowserPorts(db)];
    expect(new Set(ports).size).toBe(ports.length);
  });

  it('keeps every CDP port inside the reserved range', async () => {
    const [lo, hi] = BROWSER_PORT_RANGE;
    for (const name of ['a', 'b', 'c']) await ensureBrowserApp(name, deps());
    for (const port of takenBrowserPorts(db)) {
      expect(port).toBeGreaterThanOrEqual(lo);
      expect(port).toBeLessThanOrEqual(hi);
    }
  });

  it('recovers the CDP port from a stored viewer url', () => {
    expect(cdpPortFromViewerUrl('http://127.0.0.1:9510')).toBe(9410);
    expect(cdpPortFromViewerUrl('http://127.0.0.1:80')).toBeNull();
    expect(cdpPortFromViewerUrl('nonsense')).toBeNull();
  });
});

describe('the command', () => {
  it('quotes paths, so a data dir with a space does not split', () => {
    const cmd = browserHostCommand({
      hostEntry: '/opt/my apps/cli.js',
      profile: 'shopping',
      port: 9410,
      dataDir: '/Users/me/Library/Application Support/muxpad',
      chromePath: '/opt/browsers/Chrome for Testing/chrome',
    });
    expect(cmd).toContain('"/opt/my apps/cli.js"');
    expect(cmd).toContain('"/Users/me/Library/Application Support/muxpad"');
    expect(cmd).toContain('"/opt/browsers/Chrome for Testing/chrome"');
    expect(cmd).toContain('--profile=shopping');
    expect(cmd).toContain('--port=9410');
  });

  it('refuses a profile name that is not a bare slug', () => {
    expect(() =>
      browserHostCommand({
        hostEntry: '/x.js',
        profile: '../../etc',
        port: 9410,
        dataDir: '/d',
        chromePath: '/c',
      }),
    ).toThrow(/profile name/i);
  });
});

describe('listing', () => {
  it('reports only browser rows, never somebody else’s app', async () => {
    await ensureBrowserApp('shopping', deps());
    new AppStore(db).create({
      slug: 'tunnel',
      name: 'cloudflare tunnel',
      cwd: '/',
      command: 'muxpad tunnel',
      url: 'http://127.0.0.1:8080',
    });
    const listed = listBrowserApps(db);
    expect(listed).toHaveLength(1);
    expect(listed[0]?.profile).toBe('shopping');
  });
});

describe('command drift', () => {
  it('repairs a row whose command is out of date, and restarts it', async () => {
    // The command is baked into the row at creation and into the PANE at
    // materialise time. Adding a flag to browserHostCommand therefore does
    // nothing for a browser registered before it existed — it keeps running the
    // old line forever, and the feature silently never arrives. Observed: the
    // cookie jar flag landed and no jar was ever written.
    await ensureBrowserApp('shopping', deps());
    const store = new AppStore(db);
    const row = store.getBySlug('browser-shopping');
    store.update(row?.id as string, { command: 'node /old/cli.js --profile=shopping' });
    registry.start.mockClear();

    await ensureBrowserApp('shopping', deps());

    const after = store.getBySlug('browser-shopping');
    expect(after?.command).toContain('--jar=');
    expect(registry.stop).toHaveBeenCalled();
    expect(registry.start).toHaveBeenCalled();
  });

  it('leaves a row whose command already matches alone', async () => {
    await ensureBrowserApp('shopping', deps());
    registry.start.mockClear();
    registry.stop.mockClear();
    await ensureBrowserApp('shopping', deps());
    expect(registry.stop).not.toHaveBeenCalled();
  });
});

/**
 * ── A ROW THAT CLAIMS `running` WITH NOTHING BEHIND IT ──────────────────
 *
 * Measured 2026-12-10: a browser host orphaned five days earlier by a dead
 * server instance in another worktree still held the port and still answered
 * its own health check, so the row stayed enabled. `ensureBrowserApp`
 * returned it as live, the CDP route proxied into the void, and the caller
 * got a silent 504 thirty seconds later. The browser was dead for two hours
 * while the tunnel, the provider and the credential all checked out.
 */
describe('an enabled row is checked, not believed', () => {
  it('relaunches when the viewer does not answer', async () => {
    const first = await ensureBrowserApp('ghost', deps());
    expect(first.state).toBe('started');
    const id = new AppStore(db).getBySlug('browser-ghost')?.id;
    new AppStore(db).update(id as string, { enabled: true });
    registry.start.mockClear();
    registry.stop.mockClear();

    const again = await ensureBrowserApp('ghost', deps({ reachable: async () => false }));

    expect(again.state).toBe('started');
    // STOP THEN START. Start alone leaves the registry believing it is up, and
    // that belief is the thing that has to be cleared.
    expect(registry.stop).toHaveBeenCalledOnce();
    expect(registry.start).toHaveBeenCalledOnce();
  });

  it('leaves a healthy browser alone — no relaunch, no flap', async () => {
    await ensureBrowserApp('healthy', deps());
    const id = new AppStore(db).getBySlug('browser-healthy')?.id;
    new AppStore(db).update(id as string, { enabled: true });
    registry.start.mockClear();
    registry.stop.mockClear();

    const again = await ensureBrowserApp('healthy', deps({ reachable: async () => true }));

    expect(again.state).toBe('running');
    expect(registry.start).not.toHaveBeenCalled();
    expect(registry.stop).not.toHaveBeenCalled();
  });

  it('does not probe at all when asked only to register', async () => {
    // `start: false` registers a row without opening a browser. Probing there
    // would be a network call to answer a question nobody asked.
    await ensureBrowserApp('dormant', deps());
    const id = new AppStore(db).getBySlug('browser-dormant')?.id;
    new AppStore(db).update(id as string, { enabled: true });
    let probed = false;
    await ensureBrowserApp(
      'dormant',
      deps({
        start: false,
        reachable: async () => {
          probed = true;
          return false;
        },
      }),
    );
    expect(probed).toBe(false);
  });
});
