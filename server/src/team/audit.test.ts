import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventBus } from '../events.js';
import { localFunnel } from '../funnel.js';
import { PtydCache } from '../ptyd-cache.js';
import type { PtydClient } from '../ptyd-client/PtydClient.js';
import { createApp } from '../server.js';
import { TabStore } from '../store/TabStore.js';
import { WorkspaceStore } from '../store/WorkspaceStore.js';
import { openDb } from '../store/db.js';
import { UserStore } from './UserStore.js';
import { runAs } from './actor.js';
import { auditRuleFor } from './audit-hooks.js';
import { listAudit } from './audit.js';
import { TEST_PROXY_SECRET, asPerson } from './test-support.js';

afterEach(() => vi.unstubAllEnvs());

/** M6: the audit log through the real app, and who-published-what. */
function world() {
  vi.stubEnv('MUXPAD_AUTH_MODE', 'proxy');
  vi.stubEnv('MUXPAD_AUTH_PROXY_SECRET', TEST_PROXY_SECRET);
  vi.stubEnv('MUXPAD_AUTH_ALLOWED_DOMAIN', 'trayo.ai');
  // These fixtures publish from scratch dirs: an admin-configured root (R2).
  vi.stubEnv('MUXPAD_PUBLISH_ROOTS', tmpdir());
  vi.stubEnv('MUXPAD_ADMINS', 'boss@trayo.ai');
  vi.stubEnv('MUXPAD_PUBLIC_BASE_URL', 'https://pub.trayo.ai');
  const db = openDb(':memory:');
  const users = new UserStore(db);
  const ana = users.upsertSeen('ana@trayo.ai');
  users.upsertSeen('bo@trayo.ai');
  users.upsertSeen('boss@trayo.ai', { admin: true });
  const dataDir = mkdtempSync(join(tmpdir(), 'muxpad-audit-'));
  const app = createApp({
    db,
    ptyd: {} as unknown as PtydClient,
    cache: new PtydCache(),
    dataDir,
    events: new EventBus(),
    publish: {
      funnel: localFunnel(7999, 'test'),
      publicBaseUrl: 'https://pub.trayo.ai',
      baseProbe: async () => ({ alive: true }) as never,
    },
  });
  const tab = runAs({ kind: 'user', user: ana }, () => {
    const w = new WorkspaceStore(db).create({ name: 'Ana' });
    return new TabStore(db).create({ name: 'chat', layout: 'x', workspace_id: w.id });
  });
  const as = (email: string, json = false) => ({
    ...asPerson(email),
    ...(json ? { 'content-type': 'application/json' } : {}),
  });
  return { db, app, ana, tab, as, dataDir };
}

describe('audit rules', () => {
  it('names the verb and the target from the path', () => {
    expect(auditRuleFor('DELETE', '/api/tabs/01ABC')).toEqual({
      verb: 'tab.delete',
      target: '01ABC',
    });
    expect(auditRuleFor('POST', '/api/panes/p1/send')?.verb).toBe('pane.send');
    expect(auditRuleFor('POST', '/api/crons')?.verb).toBe('cron.create');
    expect(auditRuleFor('POST', '/api/tabs/t1/seen')).toBeNull();
    expect(auditRuleFor('GET', '/api/tabs/t1')).toBeNull();
  });
});

describe('the audit log', () => {
  it('records acts and refusals, and only admins can read it', async () => {
    const { db, app, tab, as } = world();
    const vis = await app.request(`/api/tabs/${tab.id}/visibility`, {
      method: 'PUT',
      headers: as('ana@trayo.ai', true),
      body: JSON.stringify({ visibility: 'private' }),
    });
    expect(vis.status).toBe(200);
    // Bo cannot even see it now; his attempt is on record as refused.
    const del = await app.request(`/api/tabs/${tab.id}`, {
      method: 'DELETE',
      headers: as('bo@trayo.ai'),
    });
    expect(del.status).toBe(404);
    const rows = listAudit(db, {});
    expect(rows.map((r) => [r.verb, r.user_email, r.outcome])).toEqual([
      ['tab.delete', 'bo@trayo.ai', 'refused'],
      ['tab.visibility', 'ana@trayo.ai', 'ok'],
    ]);
    // The body is fingerprinted, never stored.
    const detail = JSON.parse(rows[1]?.detail ?? '{}');
    expect(detail.body.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(rows[1]?.detail).not.toContain('private');

    expect((await app.request('/api/audit', { headers: as('bo@trayo.ai') })).status).toBe(403);
    const r = await app.request('/api/audit?user=bo@trayo.ai', { headers: as('boss@trayo.ai') });
    expect(r.status).toBe(200);
    const body = (await r.json()) as { entries: { verb: string }[] };
    expect(body.entries.map((e) => e.verb)).toEqual(['tab.delete']);
  });
});

describe('publish attribution', () => {
  it('records the publisher, lists it, and lets only them or an admin take it down', async () => {
    const { app, as, dataDir } = world();
    const src = join(mkdtempSync(join(tmpdir(), 'pub-src-')), 'src');
    mkdirSync(src);
    writeFileSync(join(src, 'index.html'), '<h1>hi</h1>');
    const pub = await app.request('/api/publish', {
      method: 'POST',
      headers: as('ana@trayo.ai', true),
      body: JSON.stringify({ path: src, name: 'report' }),
    });
    expect(pub.status).toBe(201);
    const made = (await pub.json()) as { slug: string; url: string };
    expect(made.url.startsWith('https://pub.trayo.ai/')).toBe(true);

    const list = (await (
      await app.request('/api/publish', { headers: as('bo@trayo.ai') })
    ).json()) as { publishes: { slug: string; publisher: string | null }[] };
    expect(list.publishes.find((p) => p.slug === made.slug)?.publisher).toBe('ana@trayo.ai');

    const bo = await app.request(`/api/publish/${made.slug}`, {
      method: 'DELETE',
      headers: as('bo@trayo.ai'),
    });
    expect(bo.status).toBe(403);
    // Either half of the name, like the CLI.
    const boShort = await app.request('/api/publish/report', {
      method: 'DELETE',
      headers: as('bo@trayo.ai'),
    });
    expect(boShort.status).toBe(403);
    const base = await app.request('/api/publish/base', {
      method: 'PUT',
      headers: as('ana@trayo.ai', true),
      body: JSON.stringify({ url: 'https://evil.example' }),
    });
    expect(base.status).toBe(403);
    const ana = await app.request(`/api/publish/${made.slug}`, {
      method: 'DELETE',
      headers: as('ana@trayo.ai'),
    });
    expect(ana.status).toBe(204);
  });
});
