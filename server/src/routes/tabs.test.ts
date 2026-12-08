import type { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type MuxpadEvent, ONE_THING_PER_TAB } from '@muxpad/shared';
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EventBus } from '../events.js';
import { TabStore } from '../store/TabStore.js';
import { openDb } from '../store/db.js';
import { TabActivity } from '../tab-activity.js';
import { type TestApp, createTestApp } from '../test-helpers/createTestApp.js';

describe('tabs routes', () => {
  let test: TestApp;
  let tmp: string;
  let workspaceId: string;
  let db: Database.Database;

  beforeEach(async () => {
    tmp = mkdtempSync(join(tmpdir(), 'muxpad-tabs-'));
    db = openDb(':memory:');
    test = await createTestApp({ db, dataDir: tmp });
    // Every tab needs a parent workspace. Spin one up fresh for each test.
    const wsRes = await test.app.request('/api/workspaces', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Test' }),
    });
    const ws = (await wsRes.json()) as { id: string };
    workspaceId = ws.id;
  });

  afterEach(async () => {
    await test.cleanup();
    rmSync(tmp, { recursive: true, force: true });
  });

  const postTab = (body: object) =>
    test.app.request('/api/tabs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspace_id: workspaceId, ...body }),
    });

  /**
   * ADOPTION — the HTTP half of `muxpad agent adopt`.
   *
   * One PATCH moves a chat into another chat's work drawer, turns its
   * reporting off and pins it, because those three are one act: adopting a
   * STANDING worker without the other two is the configuration that breaks —
   * it floods the parent at every turn and is then retired out from under
   * whatever is routing to it.
   */
  describe('moving a chat into another chat', () => {
    const patch = (id: string, body: object) =>
      test.app.request(`/api/tabs/${id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    const newTab = async (name: string) => {
      const res = await postTab({ name });
      return ((await res.json()) as { id: string }).id;
    };

    it('adopts, silences and pins in one request', async () => {
      const parent = await newTab('Watchlist');
      const child = await newTab('alert triage');
      const res = await patch(child, {
        spawned_by: parent,
        spawn_deliver: 'none',
        pinned: true,
      });
      expect(res.status).toBe(200);
      const tabs = new TabStore(db);
      expect(tabs.getById(child)?.spawned_by).toBe(parent);
      expect(tabs.spawnDeliver(child)).toBe('none');
      expect(tabs.getById(child)?.pinned).toBe(true);
    });

    it('refuses a cycle and writes NOTHING when it does', async () => {
      const a = await newTab('A');
      const b = await newTab('B');
      await patch(b, { spawned_by: a });
      // Making A a child of B would leave neither with a top-level row. The
      // name in the same request must not survive the refusal.
      const res = await patch(a, { spawned_by: b, name: 'renamed anyway' });
      expect(res.status).toBe(409);
      const tabs = new TabStore(db);
      expect(tabs.getById(a)?.spawned_by).toBeUndefined();
      expect(tabs.getById(a)?.name).toBe('A');
    });

    it('refuses to adopt itself, and a parent that does not exist', async () => {
      const a = await newTab('A');
      expect((await patch(a, { spawned_by: a })).status).toBe(409);
      expect((await patch(a, { spawned_by: '01NOPE' })).status).toBe(404);
    });

    it('promotes a sub-chat back to the rail with null', async () => {
      const parent = await newTab('Watchlist');
      const child = await newTab('triage');
      await patch(child, { spawned_by: parent });
      expect((await patch(child, { spawned_by: null })).status).toBe(200);
      expect(new TabStore(db).getById(child)?.spawned_by).toBeUndefined();
    });

    it('rejects a delivery mode it has never heard of', async () => {
      const a = await newTab('A');
      expect((await patch(a, { spawn_deliver: 'nonce' })).status).toBe(400);
    });
  });

  it('creates a tab', async () => {
    const res = await postTab({ name: 'Dev' });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { id: string; slug: string };
    expect(body.id).toBeTruthy();
    expect(body.slug).toMatch(/^[A-Za-z2-9]{8}$/);
  });

  it('lists tabs scoped to a workspace', async () => {
    await postTab({ name: 'A' });
    await postTab({ name: 'B' });
    const res = await test.app.request(`/api/tabs?workspaceId=${workspaceId}`);
    const list = (await res.json()) as Array<{ name: string }>;
    expect(list.map((t) => t.name).sort()).toEqual(['A', 'B']);
  });

  it('400s when listing without workspaceId', async () => {
    const res = await test.app.request('/api/tabs');
    expect(res.status).toBe(400);
  });

  it('gets a tab including its panes', async () => {
    const t = (await (await postTab({ name: 'Dev' })).json()) as { id: string };
    await test.app.request(`/api/tabs/${t.id}/panes`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    const res = await test.app.request(`/api/tabs/${t.id}`);
    const body = (await res.json()) as { panes: unknown[] };
    expect(body.panes).toHaveLength(1);
  });

  it('GET /tabs/:id decorates each pane with its current attention flag', async () => {
    // Locks in the route → cache wiring for per-pane attention. We forge
    // a paneAttention event onto the underlying PtydClient (mirroring
    // ptyd's normal push path; see ptyd-cache.test.ts) and confirm the
    // GET endpoint surfaces the flag on the matching pane row.
    const t = (await (await postTab({ name: 'A' })).json()) as { id: string };
    const p1 = (await (
      await test.app.request(`/api/tabs/${t.id}/panes`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      })
    ).json()) as { id: string };
    const p2 = (await (
      await test.app.request(`/api/tabs/${t.id}/panes`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      })
    ).json()) as { id: string };

    (test.ptyd.client as unknown as EventEmitter).emit('paneAttention', {
      id: p1.id,
      attention: true,
    });

    const detail = (await (await test.app.request(`/api/tabs/${t.id}`)).json()) as {
      panes: Array<{ id: string; attention?: boolean }>;
    };
    const got1 = detail.panes.find((p) => p.id === p1.id);
    const got2 = detail.panes.find((p) => p.id === p2.id);
    expect(got1?.attention).toBe(true);
    expect(got2?.attention).toBe(false);
  });

  it('updates a tab layout to the one thing it holds', async () => {
    const created = (await (await postTab({ name: 'Dev' })).json()) as { id: string };
    const res = await test.app.request(`/api/tabs/${created.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ layout: 'a' }),
    });
    expect(res.status).toBe(200);
  });

  it('refuses a SPLIT layout, on create and on PATCH, and applies nothing else', async () => {
    // The web's split was a plain layout PATCH; this is where it stops.
    const split = { direction: 'row', first: 'a', second: 'b' };
    const born = await postTab({ name: 'Split', layout: split });
    expect(born.status).toBe(409);
    expect(((await born.json()) as { error: { code: string } }).error.code).toBe('conflict');

    const created = (await (await postTab({ name: 'Dev' })).json()) as { id: string };
    const res = await test.app.request(`/api/tabs/${created.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Renamed', layout: split }),
    });
    expect(res.status).toBe(409);
    const { error } = (await res.json()) as { error: { code: string; message: string } };
    expect(error.code).toBe('conflict');
    expect(error.message).toBe(ONE_THING_PER_TAB);
    // Refused before the transaction: the rename beside it did not land.
    const after = (await (await test.app.request(`/api/tabs/${created.id}`)).json()) as {
      name: string;
    };
    expect(after.name).toBe('Dev');
  });

  it('refuses a MERGE that would leave two things in one tab', async () => {
    const term = async (name: string) =>
      (await (await postTab({ name, bootstrap: 'shell' })).json()) as {
        id: string;
        layout: string;
      };
    const a = await term('A');
    const b = await term('B');
    const res = await test.app.request(`/api/tabs/${a.id}/merge`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ into_tab_id: b.id }),
    });
    expect(res.status).toBe(409);
    const { error } = (await res.json()) as { error: { code: string; message: string } };
    expect(error.code).toBe('conflict');
    expect(error.message).toBe(ONE_THING_PER_TAB);
    // Both tabs are exactly as they were.
    for (const t of [a, b]) {
      const got = (await (await test.app.request(`/api/tabs/${t.id}`)).json()) as {
        layout: unknown;
        panes: { id: string }[];
      };
      expect(got.layout).toBe(t.layout);
      expect(got.panes.map((p) => p.id)).toEqual([t.layout]);
    }
  });

  it('still merges ONE thing into an EMPTY tab', async () => {
    const a = (await (await postTab({ name: 'A', bootstrap: 'shell' })).json()) as {
      id: string;
      layout: string;
    };
    const empty = (await (await postTab({ name: 'E' })).json()) as { id: string };
    const res = await test.app.request(`/api/tabs/${a.id}/merge`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ into_tab_id: empty.id }),
    });
    expect(res.status).toBe(200);
    const got = (await (await test.app.request(`/api/tabs/${empty.id}`)).json()) as {
      layout: unknown;
    };
    expect(got.layout).toBe(a.layout);
  });

  it('persists view_mode via PATCH and rejects junk values', async () => {
    const created = (await (await postTab({ name: 'Dev' })).json()) as {
      id: string;
      view_mode?: string;
    };
    expect(created.view_mode).toBe('tabbed'); // tabbed-first default for new tabs
    const res = await test.app.request(`/api/tabs/${created.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ view_mode: 'split' }),
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { view_mode?: string }).view_mode).toBe('split');
    const got = (await (await test.app.request(`/api/tabs/${created.id}`)).json()) as {
      view_mode?: string;
    };
    expect(got.view_mode).toBe('split');
    // zod enum: anything but split|tabbed is rejected — an error status, no write.
    const bad = await test.app.request(`/api/tabs/${created.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ view_mode: 'mosaic' }),
    });
    expect(bad.status).toBeGreaterThanOrEqual(400);
  });

  it('a PATCH that fails mid-way rolls the pin back, and 400s a junk body', async () => {
    // `{pinned:true, slug:'<taken>'}` used to persist the pin AND the position
    // change, then report 404 from a bare catch around tabs.update — a caller
    // told "no such tab" about a tab that had just been half-edited.
    const a = (await (await postTab({ name: 'A' })).json()) as { id: string; slug: string };
    const b = (await (await postTab({ name: 'B' })).json()) as { id: string; pinned?: boolean };
    const res = await test.app.request(`/api/tabs/${b.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pinned: true, slug: a.slug }),
    });
    expect(res.status).toBe(409); // not the old misleading 404
    const after = (await (await test.app.request(`/api/tabs/${b.id}`)).json()) as {
      pinned?: boolean;
      slug: string;
    };
    expect(after.pinned).toBeFalsy();
    expect(after.slug).not.toBe(a.slug);

    // A malformed body is the caller's fault: 400, not a 500 from an uncaught
    // ZodError (the handler used to call `.parse`).
    const junk = await test.app.request(`/api/tabs/${b.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pinned: 'yes-please' }),
    });
    expect(junk.status).toBe(400);
  });

  it('deletes a tab', async () => {
    const created = (await (await postTab({ name: 'Dev' })).json()) as { id: string };
    const res = await test.app.request(`/api/tabs/${created.id}`, { method: 'DELETE' });
    expect(res.status).toBe(204);
  });

  it('returns 404 for missing tab', async () => {
    const res = await test.app.request('/api/tabs/does-not-exist');
    expect(res.status).toBe(404);
  });

  it('POST/PATCH/DELETE /tabs emit tab.added, tab.updated, tab.removed', async () => {
    // Single combined test exercises the full tab CRUD → bus path so the
    // route layer can't silently drop one of the three verbs.
    const events = new EventBus();
    const local = await createTestApp({ db: openDb(':memory:'), dataDir: tmp, events });
    try {
      const ws = (await (
        await local.app.request('/api/workspaces', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'W' }),
        })
      ).json()) as { id: string };

      const received: MuxpadEvent[] = [];
      events.subscribe((e) => received.push(e));

      const created = (await (
        await local.app.request('/api/tabs', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'T', workspace_id: ws.id }),
        })
      ).json()) as { id: string };
      await local.app.request(`/api/tabs/${created.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'T2' }),
      });
      await local.app.request(`/api/tabs/${created.id}`, { method: 'DELETE' });

      const added = received.find((e) => e.type === 'tab.added');
      const updated = received.find((e) => e.type === 'tab.updated');
      const removed = received.find((e) => e.type === 'tab.removed');
      expect(added).toBeDefined();
      expect(updated).toBeDefined();
      expect(removed).toBeDefined();
      if (added?.type === 'tab.added') {
        expect(added.workspace_id).toBe(ws.id);
        expect(added.tab.id).toBe(created.id);
        expect(added.tab.corpus_live).toBe(true);
      }
      expect(updated).toMatchObject({
        workspace_id: ws.id,
        tab: { id: created.id, corpus_live: true },
      });
      if (removed?.type === 'tab.removed') {
        expect(removed.workspace_id).toBe(ws.id);
        expect(removed.tab_id).toBe(created.id);
      }
    } finally {
      await local.cleanup();
    }
  });

  /**
   * DELETING A CHAT SAYS ITS PANES ARE GONE.
   *
   * This path emitted only `tab.removed`, because clients infer the pane
   * removals from it. The SERVER-SIDE subscribers do not infer: voice keys on
   * `pane.removed` to hang up, and a voice call is billed by the wall clock —
   * so a call on a chat you deleted kept running on the daily cap until its
   * own TTL. (push's `lastAttention` and cron's `inflight` leaked their entries
   * the same way, more cheaply.)
   */
  it('DELETE /tabs emits pane.removed for each pane, before tab.removed', async () => {
    const events = new EventBus();
    const local = await createTestApp({ db: openDb(':memory:'), dataDir: tmp, events });
    try {
      const ws = (await (
        await local.app.request('/api/workspaces', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'W' }),
        })
      ).json()) as { id: string };
      const created = (await (
        await local.app.request('/api/tabs', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'T', workspace_id: ws.id }),
        })
      ).json()) as { id: string };
      const paneId = (await (
        await local.app.request(`/api/tabs/${created.id}/panes`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ kind: 'url', url: 'https://x.example.com' }),
        })
      ).json()) as { id: string };
      expect(paneId.id, 'the fixture needs a pane to lose').toBeTruthy();

      const received: MuxpadEvent[] = [];
      events.subscribe((e) => received.push(e));
      await local.app.request(`/api/tabs/${created.id}`, { method: 'DELETE' });

      const kinds = received.map((e) => e.type);
      const gone = received.find((e) => e.type === 'pane.removed');
      expect(gone, 'the pane said it was gone').toBeDefined();
      if (gone?.type === 'pane.removed') {
        expect(gone.pane_id).toBe(paneId.id);
        expect(gone.tab_id).toBe(created.id);
      }
      // Order matters for a subscriber that drops a tab's whole bookkeeping on
      // `tab.removed`: the pane fact has to land while the tab is still known.
      expect(kinds.indexOf('pane.removed')).toBeLessThan(kinds.indexOf('tab.removed'));
    } finally {
      await local.cleanup();
    }
  });

  // ── tab → workspace move (POST /api/tabs/:id/move) ────────────────────

  const mkWorkspace = async (name: string): Promise<string> =>
    (
      (await (
        await test.app.request('/api/workspaces', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name }),
        })
      ).json()) as { id: string }
    ).id;

  it('moves a tab to another workspace', async () => {
    const tab = (await (await postTab({ name: 'Mover' })).json()) as { id: string };
    const dest = await mkWorkspace('Dest');
    const res = await test.app.request(`/api/tabs/${tab.id}/move`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspace_id: dest }),
    });
    expect(res.status).toBe(200);
    // Gone from the source workspace, present in the destination.
    const srcList = (await (
      await test.app.request(`/api/tabs?workspaceId=${workspaceId}`)
    ).json()) as { id: string }[];
    const destList = (await (await test.app.request(`/api/tabs?workspaceId=${dest}`)).json()) as {
      id: string;
    }[];
    expect(srcList.some((t) => t.id === tab.id)).toBe(false);
    expect(destList.some((t) => t.id === tab.id)).toBe(true);
  });

  it('rejects a move to a non-existent workspace (FK)', async () => {
    const tab = (await (await postTab({ name: 'X' })).json()) as { id: string };
    const res = await test.app.request(`/api/tabs/${tab.id}/move`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspace_id: 'does-not-exist' }),
    });
    expect(res.status).toBe(400);
  });

  it('tab→workspace move emits tab.removed (old) + tab.added (new)', async () => {
    const events = new EventBus();
    const local = await createTestApp({ db: openDb(':memory:'), dataDir: tmp, events });
    try {
      const mkWs = async (name: string) =>
        (
          (await (
            await local.app.request('/api/workspaces', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ name }),
            })
          ).json()) as { id: string }
        ).id;
      const from = await mkWs('From');
      const to = await mkWs('To');
      const tab = (await (
        await local.app.request('/api/tabs', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'T', workspace_id: from }),
        })
      ).json()) as { id: string };

      const received: MuxpadEvent[] = [];
      events.subscribe((e) => received.push(e));
      await local.app.request(`/api/tabs/${tab.id}/move`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ workspace_id: to }),
      });

      const removed = received.find((e) => e.type === 'tab.removed');
      const added = received.find((e) => e.type === 'tab.added');
      expect(removed?.type === 'tab.removed' && removed.workspace_id).toBe(from);
      expect(added?.type === 'tab.added' && added.workspace_id).toBe(to);
    } finally {
      await local.cleanup();
    }
  });
  it('PATCHing an icon marks it sticky, permanently and one-way', async () => {
    // The generator's hard stop. Setting an icon by hand through the picker is
    // the ONLY way a human puts a glyph on a row, and this route is where it
    // lands — so this is the only place the flag has to be set, and the only
    // place it can be missed. Asserted through the HTTP surface rather than on
    // the store, because a store method nobody calls would satisfy a unit test
    // and still leave the picker writing an icon the model then overwrote.
    const created = await postTab({ name: 'A' });
    const tab = (await created.json()) as { id: string };
    const tabs = new TabStore(db);
    expect(tabs.isIconSticky(tab.id)).toBe(false);

    const patch = (body: object) =>
      test.app.request(`/api/tabs/${tab.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });

    expect((await patch({ icon: '🚀' })).status).toBe(200);
    expect(tabs.isIconSticky(tab.id)).toBe(true);
    expect(tabs.getById(tab.id)?.icon).toBe('🚀');

    // One-way: nothing later un-sticks it. Re-picking, renaming, pinning —
    // none of them hands the glyph back to the machine.
    await patch({ icon: '🐛' });
    await patch({ name: 'renamed' });
    await patch({ pinned: true });
    expect(tabs.isIconSticky(tab.id)).toBe(true);
    expect(tabs.getById(tab.id)?.icon).toBe('🐛');
  });

  it('a PATCH that does not mention the icon leaves it un-sticky', async () => {
    // Otherwise every rename, pin and layout change would quietly freeze the
    // glyph, and the generator would never write one on any tab the user had
    // ever touched.
    const created = await postTab({ name: 'A' });
    const tab = (await created.json()) as { id: string };
    await test.app.request(`/api/tabs/${tab.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'B', pinned: true }),
    });
    expect(new TabStore(db).isIconSticky(tab.id)).toBe(false);
  });

  it('a new tab is born with NO icon, so the generator may give it one', async () => {
    // Tabs used to get a random emoji here. That was not merely meaningless —
    // a non-null icon is the generator's own hands-off signal, so the random
    // default silently disabled content-derived icons for every tab ever made.
    const created = await postTab({ name: 'A' });
    const tab = (await created.json()) as { id: string; icon?: string };
    expect(tab.icon).toBeUndefined();
    expect(new TabStore(db).getById(tab.id)?.icon).toBeUndefined();
  });
  it('an EMPTY icon releases the row completely — glyph, clock AND sticky', async () => {
    // The only way back. Stickiness is one-way against the MACHINE, not
    // against the person who set it. Before this, `{icon: ''}` on an
    // already-sticky row — which is every row anyone would want to clear,
    // since picking an icon is what makes a row sticky — left `icon NULL,
    // icon_sticky 1`: frozen forever, every generated write refused, the row
    // pinned to its fallback glyph with no way back from any surface. That was
    // the exact stranding the carve-out had been added to prevent.
    const created = await postTab({ name: 'A' });
    const tab = (await created.json()) as { id: string };
    const tabs = new TabStore(db);
    const patch = (body: object) =>
      test.app.request(`/api/tabs/${tab.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });

    await patch({ icon: '🚀' });
    expect(tabs.isIconSticky(tab.id)).toBe(true);
    tabs.setIcon(tab.id, '⏰');
    // (sticky, so that write is refused — proving the row really is locked)
    expect(tabs.getById(tab.id)?.icon).toBe('🚀');

    const res = await patch({ icon: '' });
    expect(res.status).toBe(200);
    expect(tabs.getById(tab.id)?.icon).toBeUndefined();
    expect(tabs.isIconSticky(tab.id)).toBe(false);
    expect(tabs.iconAt(tab.id)).toBeNull();
    // …and the generator can write again, immediately — no stability window
    // left over from a glyph that is gone.
    expect(tabs.setIcon(tab.id, '⏰', 9_000)).toBe(true);
    expect(tabs.getById(tab.id)?.icon).toBe('⏰');
  });

  it('the response body reports the released icon as absent', async () => {
    // `tabs.update` writes the empty string before the release runs, so a
    // response built from its return value would tell the client the row wears
    // an empty-string icon.
    const tab = (await (await postTab({ name: 'A' })).json()) as { id: string };
    const res = await test.app.request(`/api/tabs/${tab.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ icon: '' }),
    });
    expect(((await res.json()) as { icon?: string }).icon).toBeUndefined();
  });

  it('an agent tab is created with NO icon, so its first glyph is free', async () => {
    // Agent tabs used to be born wearing `✳`. That was the worst of both
    // worlds: every one of them drew the same glyph, so the rail was already
    // the uniform column a per-tab icon exists to avoid — and a STORED glyph
    // costs the tab its one free icon write, so a tab whose first generation
    // answered "ICON: KEEP" wore `✳` until its subject changed.
    const res = await postTab({ name: 'A', bootstrap: 'agent' });
    const tab = (await res.json()) as { id: string; icon?: string };
    expect(tab.icon).toBeUndefined();
    expect(new TabStore(db).getById(tab.id)?.icon).toBeUndefined();
  });

  it('the create answers with its bootstrapped pane, as the detail GET would', async () => {
    // The web app opens the new chat from this answer instead of waiting for
    // GET /api/tabs/:id — see web/src/lib/tab-detail-prime.ts.
    const res = await postTab({ name: 'A', bootstrap: 'agent' });
    const tab = (await res.json()) as { id: string; layout: string; panes: { id: string }[] };
    expect(tab.panes).toHaveLength(1);
    expect(tab.panes[0]?.id).toBe(tab.layout);
    const detail = (await (await test.app.request(`/api/tabs/${tab.id}`)).json()) as {
      panes: { id: string; face: string; startup_cmd: string }[];
    };
    expect(tab.panes).toEqual(detail.panes);
  });

  it('a create with no bootstrap answers with no panes', async () => {
    const res = await postTab({ name: 'B' });
    expect(((await res.json()) as { panes: unknown[] }).panes).toEqual([]);
  });

  // ── event coverage: the manual unread mark, and the mutating GET ─────────

  describe('read-state marks announce themselves', () => {
    let events: EventBus;
    let local: TestApp;
    let localWs: string;
    let received: MuxpadEvent[];

    beforeEach(async () => {
      events = new EventBus();
      local = await createTestApp({ db: openDb(':memory:'), dataDir: tmp, events });
      localWs = (
        (await (
          await local.app.request('/api/workspaces', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ name: 'W' }),
          })
        ).json()) as { id: string }
      ).id;
      received = [];
    });

    afterEach(async () => {
      await local.cleanup();
    });

    const mkTab = async (): Promise<string> =>
      (
        (await (
          await local.app.request('/api/tabs', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ name: 'T', workspace_id: localWs }),
          })
        ).json()) as { id: string }
      ).id;

    it('POST /tabs/:id/unread emits a decorated tab.updated', async () => {
      // C3: "other clients pick it up on the next poll" was the route's own
      // concession, and the poll is stopped for a hidden document / a collapsed
      // workspace. Four rendered fields move on this write — the tab's bold
      // name, its status rail (a manual mark rolls up as `ready`), and the
      // workspace row's bold + rollup dot — and the bus said nothing.
      const id = await mkTab();
      events.subscribe((e) => received.push(e));

      expect((await local.app.request(`/api/tabs/${id}/unread`, { method: 'POST' })).status).toBe(
        204,
      );

      const updated = received.find((e) => e.type === 'tab.updated');
      expect(updated).toBeDefined();
      if (updated?.type === 'tab.updated') {
        expect(updated.tab.id).toBe(id);
        expect(updated.tab.unread).toBe(true);
        expect(updated.tab.status).toBe('ready');
      }
    });

    it('POST /tabs/:id/seen emits tab.updated for the tab’s OWN mark', async () => {
      // The per-pane emits in this handler only fire for panes that were
      // unread. A tab marked unread by hand with no unread panes — which is
      // every tab the ⋯ menu's "Mark as unread" touches — cleared silently.
      const id = await mkTab();
      await local.app.request(`/api/tabs/${id}/unread`, { method: 'POST' });
      events.subscribe((e) => received.push(e));

      expect((await local.app.request(`/api/tabs/${id}/seen`, { method: 'POST' })).status).toBe(
        204,
      );

      const updated = received.find((e) => e.type === 'tab.updated');
      expect(updated).toBeDefined();
      if (updated?.type === 'tab.updated') {
        expect(updated.tab.id).toBe(id);
        expect(updated.tab.unread).toBe(false);
        expect(updated.tab.status).not.toBe('ready');
      }
    });

    it('POST /tabs/:id/seen STAMPS RECENCY — reading a chat is touching it', async () => {
      // THE REPORT: "when I touch a chat, it doesn't go to the top of the list".
      // It did not, and the list was not stale — `last_activity_at`, the column
      // the sidebar sorts on, was moved by typing, by pty output and by a turn
      // finishing, and by nothing else. Opening a chat and READING it wrote
      // nothing, so the row you were sitting in went on getting older under you.
      //
      // Measured in the browser before the fix, against a two-hour-cold chat:
      // opened it, waited past the 5s poll, and the stamp had not moved a
      // millisecond (6679s → 6689s of age; index 8 → index 8).
      const activity = new TabActivity(db, { startedAt: 0 });
      const app = await createTestApp({ db, dataDir: tmp, events, tabActivity: activity });
      try {
        const wsRes = await app.app.request('/api/workspaces', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'Recency' }),
        });
        const ws = (await wsRes.json()) as { id: string };
        const res = await app.app.request('/api/tabs', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ workspace_id: ws.id, name: 'cold', layout: '' }),
        });
        const { id } = (await res.json()) as { id: string };
        const tabs = new TabStore(db);
        // Two hours cold, which is the case the report was about.
        const cold = Date.now() - 2 * 60 * 60 * 1000;
        db.prepare('UPDATE tabs SET last_activity_at = ? WHERE id = ?').run(cold, id);

        await app.app.request(`/api/tabs/${id}/seen`, { method: 'POST' });

        const after = tabs.getById(id)?.last_activity_at ?? 0;
        expect(after).toBeGreaterThan(cold);
        // AND the column the sidebar sorts on. Stamping only `last_activity_at`
        // made this fix invisible the moment the order moved to `userTouchAt`:
        // machine output writes that column too, which is the bug that moved it.
        const touched = tabs.getById(id)?.last_user_at ?? 0;
        expect(touched).toBeGreaterThan(cold);
        // And it is NOW, not some throttled approximation — the view is a
        // discrete user moment, so it is a forced write.
        expect(Date.now() - after).toBeLessThan(5_000);
      } finally {
        await app.cleanup();
      }
    });

    it('POST /tabs/:id/seen stays quiet when there was no mark to clear', async () => {
      // The emit is gated on the mark actually having been set, so an ordinary
      // navigation (which POSTs /seen on every tab switch) does not push a
      // no-op row to every connected client.
      const id = await mkTab();
      events.subscribe((e) => received.push(e));
      await local.app.request(`/api/tabs/${id}/seen`, { method: 'POST' });
      expect(received.filter((e) => e.type === 'tab.updated')).toEqual([]);
    });

    it('GET /tabs/:id announces the layout it silently repaired', async () => {
      // C6: a GET that WRITES. The prune drops leaves with no pane row; the
      // caller reads the repair back in the same response, but nobody else ever
      // heard — and GET /api/tabs (the list) does no prune of its own, so every
      // other client kept being served the ghost.
      const id = await mkTab();
      await local.app.request(`/api/tabs/${id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ layout: 'no-such-pane' }),
      });
      events.subscribe((e) => received.push(e));

      const body = (await (await local.app.request(`/api/tabs/${id}`)).json()) as {
        layout: unknown;
      };
      expect(body.layout).toBe('');

      const updated = received.find((e) => e.type === 'tab.updated');
      expect(updated).toBeDefined();
      if (updated?.type === 'tab.updated') expect(updated.tab.layout).toBe('');

      // Idempotent: a second read finds the layouts equal and emits nothing, so
      // a polling client can't turn this into an event loop.
      received.length = 0;
      await local.app.request(`/api/tabs/${id}`);
      expect(received).toEqual([]);
    });
  });

  describe('a chat carries its own theme', () => {
    /**
     * The theme has been a device setting since there was one. On the row it
     * becomes a fact about the CHAT: open the same conversation from a phone
     * and it looks the same.
     */
    const patch = (id: string, body: object) =>
      test.app.request(`/api/tabs/${id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });

    it('is born with no opinion, takes one, and gives it back with null', async () => {
      const made = (await (await postTab({ name: 'T' })).json()) as { id: string };
      // NOT a copy of whichever device created it: that setting is per-device,
      // and this row is shared.
      const tabs = new TabStore(db);
      expect(tabs.getById(made.id)?.theme).toBeNull();

      const set = await patch(made.id, { theme: 'memphis' });
      expect(set.status).toBe(200);
      expect(((await set.json()) as { theme: string }).theme).toBe('memphis');
      expect(tabs.getById(made.id)?.theme).toBe('memphis');

      // NULL is a value, not "unchanged" — it is the only way back to the
      // device default, and a nullish coalesce in the store swallows it.
      expect((await patch(made.id, { theme: null })).status).toBe(200);
      expect(tabs.getById(made.id)?.theme).toBeNull();
    });

    it('leaves the theme alone when the patch is about something else', async () => {
      const made = (await (await postTab({ name: 'T' })).json()) as { id: string };
      await patch(made.id, { theme: 'riso' });
      await patch(made.id, { name: 'renamed' });
      expect(new TabStore(db).getById(made.id)?.theme).toBe('riso');
    });

    it('accepts a theme name it has never heard of', async () => {
      // A client may be newer than the server. Refusing an unknown name would
      // make a new theme unselectable until both sides ship; the CLIENT
      // resolves one it does not know to its own default.
      const made = (await (await postTab({ name: 'T' })).json()) as { id: string };
      expect((await patch(made.id, { theme: 'theme-from-the-future' })).status).toBe(200);
      expect(new TabStore(db).getById(made.id)?.theme).toBe('theme-from-the-future');
    });
  });
});
