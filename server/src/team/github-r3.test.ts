import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __resetPaneKeys, initPaneKeys, paneKeyFor } from '../pane-key.js';
import { PaneStore } from '../store/PaneStore.js';
import { TabStore } from '../store/TabStore.js';
import { WorkspaceStore } from '../store/WorkspaceStore.js';
import { openDb } from '../store/db.js';
import { UserStore } from './UserStore.js';
import { installPaneOwnerResolver } from './access.js';
import { runAs } from './actor.js';
import { githubRoutes } from './connectors/github-app.js';
import { setPaneUserResolver, teamAuth } from './identity.js';
import { TEST_PROXY_SECRET } from './test-support.js';

/**
 * Review R3 (fix-bypass F4): the git credential names a repository by
 * OWNER and name. R2 forwarded only the name to the mint, so `evil/fixture`
 * got a token for the installation's own `fixture` while the audit recorded
 * `evil/fixture`. The repository is now resolved against the installation and
 * the token minted by its immutable id; the answer is withheld if the pane's
 * owner lost access while the mint was in flight.
 */
beforeEach(() => {
  initPaneKeys(mkdtempSync(join(tmpdir(), 'muxpad-gh-r3-')));
  installPaneOwnerResolver();
  vi.stubEnv('MUXPAD_AUTH_MODE', 'proxy');
  vi.stubEnv('MUXPAD_AUTH_PROXY_SECRET', TEST_PROXY_SECRET);
  vi.stubEnv('MUXPAD_AUTH_ALLOWED_DOMAIN', 'trayo.ai');
});
afterEach(() => {
  vi.unstubAllEnvs();
  __resetPaneKeys();
  setPaneUserResolver(null);
});

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
const config = () => ({ appId: '1', installationId: '2', privateKey: pem });

function world(opts: { holdMint?: Promise<void> } = {}) {
  const db = openDb(':memory:');
  const ana = new UserStore(db).upsertSeen('ana@trayo.ai');
  const paneId = runAs({ kind: 'user', user: ana }, () => {
    const w = new WorkspaceStore(db).create({ name: 'w' });
    const t = new TabStore(db).create({ name: 't', layout: 'x', workspace_id: w.id });
    return new PaneStore(db).create({ tab_id: t.id, face: 'chat' }).id;
  });
  const mints: any[] = [];
  let n = 0;
  const f = (async (url: string, init: RequestInit) => {
    const body = init.body ? JSON.parse(String(init.body)) : null;
    if (String(url).includes('/access_tokens')) {
      if (body && opts.holdMint) await opts.holdMint;
      mints.push(body);
      n++;
      return new Response(
        JSON.stringify({
          token: body ? `ghs_push${n}` : `ghs_full${n}`,
          expires_at: new Date(Date.now() + 3.6e6).toISOString(),
        }),
        { status: 201 },
      );
    }
    // The installation's inventory: trayoai/fixture only.
    if (/\/repos\/trayoai\/fixture$/i.test(String(url)))
      return new Response(
        JSON.stringify({ id: 4242, full_name: 'trayoai/fixture', default_branch: 'main' }),
      );
    return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
  }) as never;
  const app = new Hono();
  app.use('*', teamAuth({ db }));
  app.route('/api/github', githubRoutes({ db, config, fetch: f }));
  const fromPane = { 'x-muxpad-pane': paneId, 'x-muxpad-pane-key': paneKeyFor(paneId) as string };
  const audit = () =>
    db
      .prepare("SELECT target, outcome, detail FROM audit_log WHERE verb = 'github.credential'")
      .all() as {
      target: string;
      outcome: string;
      detail: string | null;
    }[];
  return { db, app, ana, fromPane, mints, audit };
}

describe('F4: the credential is for the repository named, owner included', () => {
  it('another owner’s repository of the same name is refused before any push token is minted', async () => {
    const { app, fromPane, mints } = world();
    const r = await app.request('/api/github/credential?repo=evil/fixture', { headers: fromPane });
    expect(r.status).toBe(403);
    expect(mints.filter((m) => m !== null)).toEqual([]);
  });

  it('the real one is minted by repository id, contents only, and audited by its canonical name', async () => {
    const { app, fromPane, mints, audit } = world();
    const r = await app.request('/api/github/credential?repo=TrayoAI/Fixture', {
      headers: fromPane,
    });
    expect(r.status).toBe(200);
    const push = mints.filter((m) => m !== null);
    expect(push).toEqual([
      { repository_ids: [4242], permissions: { contents: 'write', metadata: 'read' } },
    ]);
    expect(((await r.json()) as { password: string }).password).toMatch(/^ghs_push/);
    const row = audit().find((a) => a.outcome !== 'refused');
    expect(row?.target).toBe('trayoai/fixture');
    expect(JSON.parse(row?.detail ?? '{}').repository_id).toBe(4242);
  });

  it('a token minted while the owner was disabled is not handed over', async () => {
    let release = () => {};
    const holdMint = new Promise<void>((r) => {
      release = r;
    });
    const { db, app, ana, fromPane } = world({ holdMint });
    const pending = app.request('/api/github/credential?repo=trayoai/fixture', {
      headers: fromPane,
    });
    await new Promise((r) => setTimeout(r, 30));
    new UserStore(db).setDisabled(ana.id, Date.now());
    release();
    const r = await pending;
    expect(r.status).toBe(403);
    expect(await r.text()).not.toContain('ghs_push');
  });
});
