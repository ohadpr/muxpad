import Database from 'better-sqlite3';
import { beforeEach, describe, expect, it } from 'vitest';
import { SpawnRoundStore } from './SpawnRoundStore.js';
import { TabStore } from './TabStore.js';
import { WorkspaceStore } from './WorkspaceStore.js';
import { runMigrations } from './migrations.js';

describe('TabStore', () => {
  let store: TabStore;
  let db: Database.Database;
  let workspaceId: string;

  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db);
    store = new TabStore(db);
    const workspaces = new WorkspaceStore(db);
    workspaceId = workspaces.create({ name: 'W' }).id;
  });

  it('creates and retrieves a workspace', () => {
    const w = store.create({ name: 'Dev', layout: 'pane-1', workspace_id: workspaceId });
    expect(w.slug).toMatch(/^[A-Za-z2-9]{8}$/);
    expect(store.getById(w.id)).toEqual(w);
    expect(store.getBySlug(w.slug)).toEqual(w);
  });

  it('generates unique slugs across many workspaces', () => {
    const slugs = new Set<string>();
    for (let i = 0; i < 50; i++) {
      const w = store.create({ name: `n${i}`, layout: 'p', workspace_id: workspaceId });
      slugs.add(w.slug);
    }
    expect(slugs.size).toBe(50);
  });

  it('lists NEWEST FIRST, because a new chat goes to the top', () => {
    // (The name said "workspaces" — this is TabStore and these are tabs.)
    //
    // Creation used to append (`MAX(position) + 1`), which was invisible while
    // the sidebar re-sorted unpinned rows by recency: a chat made a second ago
    // was the most recent thing and went to the top anyway. The order is the
    // stored one now, so append put the chat you just made at the BOTTOM —
    // measured live, fifteen rows below the "+" that made it, under one from
    // May. Creation takes `MIN(position) - 1` instead.
    const a = store.create({ name: 'A', layout: 'pa', workspace_id: workspaceId });
    const b = store.create({ name: 'B', layout: 'pb', workspace_id: workspaceId });
    expect(store.list().map((w) => w.id)).toEqual([b.id, a.id]);
  });

  it('keeps putting each new chat above the last', () => {
    const a = store.create({ name: 'A', layout: 'pa', workspace_id: workspaceId });
    const b = store.create({ name: 'B', layout: 'pb', workspace_id: workspaceId });
    const c = store.create({ name: 'C', layout: 'pc', workspace_id: workspaceId });
    expect(store.list().map((w) => w.id)).toEqual([c.id, b.id, a.id]);
  });

  it('counts RETIRED rows out of the calculation, by not counting at all', () => {
    // `MAX(position)` was computed over every tab in the workspace, retired
    // ones included — about a thousand rows the sidebar does not show. A
    // minimum has the same property and the opposite effect: a new chat is
    // above them whatever they are.
    const old = store.create({ name: 'old', layout: 'p1', workspace_id: workspaceId });
    store.retire(old.id, 'archived');
    const fresh = store.create({ name: 'fresh', layout: 'p2', workspace_id: workspaceId });
    expect(store.list().map((w) => w.id)).toEqual([fresh.id, old.id]);
  });

  it('reorders workspaces', () => {
    const a = store.create({ name: 'A', layout: 'pa', workspace_id: workspaceId });
    const b = store.create({ name: 'B', layout: 'pb', workspace_id: workspaceId });
    const c = store.create({ name: 'C', layout: 'pc', workspace_id: workspaceId });
    store.reorder([c.id, a.id, b.id]);
    expect(store.list().map((w) => w.id)).toEqual([c.id, a.id, b.id]);
  });

  it('updates layout and bumps updated_at', async () => {
    const w = store.create({ name: 'Dev', layout: 'pane-1', workspace_id: workspaceId });
    await new Promise((r) => setTimeout(r, 5));
    const updated = store.update(w.id, {
      layout: { direction: 'row', first: 'a', second: 'b' },
    });
    expect(updated.updated_at).toBeGreaterThan(w.updated_at);
    expect(updated.layout).toEqual({ direction: 'row', first: 'a', second: 'b' });
  });

  it('rejects update for missing workspace', () => {
    expect(() => store.update('nope', { name: 'x' })).toThrow();
  });

  it('deletes a workspace', () => {
    const w = store.create({ name: 'Dev', layout: 'pane-1', workspace_id: workspaceId });
    store.delete(w.id);
    expect(store.getById(w.id)).toBeNull();
  });

  it('returns workspace_id for a known tab', () => {
    const w = store.create({ name: 'X', layout: 'p', workspace_id: workspaceId });
    expect(store.getWorkspaceId(w.id)).toBe(workspaceId);
  });

  it('returns undefined for an unknown tab id', () => {
    expect(store.getWorkspaceId('does-not-exist')).toBeUndefined();
  });

  it('defaults view_mode to tabbed and persists a split flip without touching layout', () => {
    // New tabs are tabbed-first (one full-size pane; bsplit is the opt-in).
    const w = store.create({ name: 'Dev', layout: 'pane-1', workspace_id: workspaceId });
    expect(w.view_mode).toBe('tabbed');
    expect(store.getById(w.id)?.view_mode).toBe('tabbed');
    const flipped = store.update(w.id, { view_mode: 'split' });
    expect(flipped.view_mode).toBe('split');
    expect(store.getById(w.id)?.view_mode).toBe('split');
    // The split tree must survive the flip so switching back restores it.
    expect(store.getById(w.id)?.layout).toEqual('pane-1');
    // Unrelated updates don't reset the mode.
    store.update(w.id, { name: 'Dev2' });
    expect(store.getById(w.id)?.view_mode).toBe('split');
  });

  it('round-trips deeply nested layout JSON', () => {
    const layout = {
      direction: 'row' as const,
      splitPercentage: 40,
      first: { direction: 'column' as const, first: 'a', second: 'b' },
      second: 'c',
    };
    const w = store.create({ name: 'X', layout, workspace_id: workspaceId });
    expect(store.getById(w.id)?.layout).toEqual(layout);
  });

  it('is born with a full clock and no parent', () => {
    const before = Date.now();
    const w = store.create({ name: 'Dev', layout: 'p', workspace_id: workspaceId });
    const row = store.clockRows().find((r) => r.id === w.id);
    expect(row?.clock_started_at).toBeGreaterThanOrEqual(before);
    expect(row?.spawned_by).toBeNull();
    // Absent, not null, on the wire — a chat with no parent should not widen
    // every payload (nor the client's change-dedup signature).
    expect('spawned_by' in (store.getById(w.id) as object)).toBe(false);
  });

  it('records and surfaces the chat it was spawned from', () => {
    const parent = store.create({ name: 'P', layout: 'p', workspace_id: workspaceId });
    const child = store.create({
      name: 'C',
      layout: 'c',
      workspace_id: workspaceId,
      spawned_by: parent.id,
    });
    expect(child.spawned_by).toBe(parent.id);
    expect(store.getById(child.id)?.spawned_by).toBe(parent.id);
    expect(store.clockRows().find((r) => r.id === child.id)?.spawned_by).toBe(parent.id);
  });

  it('a child is stamped with its own clock too, as an orphan fallback', () => {
    // It is ignored while the parent exists (the resolver reads the root's),
    // but a parent deleted later must leave a real timestamp behind rather
    // than a null nothing can interpret.
    const parent = store.create({ name: 'P', layout: 'p', workspace_id: workspaceId });
    const child = store.create({
      name: 'C',
      layout: 'c',
      workspace_id: workspaceId,
      spawned_by: parent.id,
    });
    expect(store.clockRows().find((r) => r.id === child.id)?.clock_started_at).toBeGreaterThan(0);
  });

  /**
   * DELETING THE ASKER UNASKS THE QUESTION.
   *
   * A spawn round is "what did this worker produce for the chat that asked?".
   * Nothing closes a round but the sub-chat lifecycle, and a promoted orphan
   * is not a sub-chat any more — so no turn of its will ever reach that code
   * again and the round stayed open for ever, with the row reading `working`.
   * One on this machine had been open for 945 hours.
   */
  it('closes a promoted orphan’s open round, instead of leaving it for ever', () => {
    const parent = store.create({ name: 'P', layout: 'p', workspace_id: workspaceId });
    const child = store.create({
      name: 'C',
      layout: 'c',
      workspace_id: workspaceId,
      spawned_by: parent.id,
    });
    const rounds = new SpawnRoundStore(db);
    rounds.open(child.id, 100);

    store.delete(parent.id, 5_000);

    expect(rounds.openRound(child.id)).toBeNull();
    const only = rounds.listByTab(child.id)[0];
    expect(only?.ended_at).toBe(5_000);
    // Marked delivered too: there is nobody left to deliver to, and an
    // undelivered round is what the delivery sweep looks for every minute.
    expect(only?.delivered_at).toBe(5_000);
  });

  it('leaves a round that already reported exactly as it was', () => {
    const parent = store.create({ name: 'P', layout: 'p', workspace_id: workspaceId });
    const child = store.create({
      name: 'C',
      layout: 'c',
      workspace_id: workspaceId,
      spawned_by: parent.id,
    });
    const rounds = new SpawnRoundStore(db);
    rounds.open(child.id, 100);
    rounds.close(child.id, 200, { report: 'did the thing', state: 'ok' });

    store.delete(parent.id, 5_000);

    const only = rounds.listByTab(child.id)[0];
    expect(only?.ended_at).toBe(200);
    expect(only?.report).toBe('did the thing');
  });

  it('resetClock moves the clock without bumping updated_at', () => {
    // `updated_at` tracks structural edits and clients key cache invalidation
    // off it — same contract as touchActivity.
    const w = store.create({ name: 'Dev', layout: 'p', workspace_id: workspaceId });
    const at = Date.now() + 10_000;
    store.resetClock(w.id, at);
    expect(store.clockRows().find((r) => r.id === w.id)?.clock_started_at).toBe(at);
    expect(store.getById(w.id)?.updated_at).toBe(w.updated_at);
  });

  it('clockRows reports pinning as a boolean', () => {
    const w = store.create({ name: 'Dev', layout: 'p', workspace_id: workspaceId });
    expect(store.clockRows().find((r) => r.id === w.id)?.pinned).toBe(false);
    store.setPinned(w.id, true);
    expect(store.clockRows().find((r) => r.id === w.id)?.pinned).toBe(true);
  });
  it('setSpawnReport publishes the report on the row, without a structural edit', () => {
    // Same split as setHeadline: `updated_at` is what clients key cache
    // invalidation off, and a report landing is not an edit to the tab.
    const w = store.create({ name: 'Work review', layout: 'p', workspace_id: workspaceId });
    store.setSpawnReport(w.id, { report: 'Counted 41 todos across 6 files.', state: 'ok' }, 5_000);
    const row = store.getById(w.id);
    expect(row?.spawn_report).toBe('Counted 41 todos across 6 files.');
    expect(row?.spawn_report_state).toBe('ok');
    expect(row?.spawn_report_at).toBe(5_000);
    expect(row?.updated_at).toBe(w.updated_at);
  });

  it('carries a stateful report with NO text — "nothing to report" is an answer', () => {
    // The state and the text are independent: `none` and `crashed` are both
    // meaningful with a NULL body, and conflating them with "we failed to
    // summarise" (state NULL) is the thing the column exists to prevent.
    const w = store.create({ name: 'Work review', layout: 'p', workspace_id: workspaceId });
    store.setSpawnReport(w.id, { report: null, state: 'none' }, 5_000);
    const row = store.getById(w.id);
    expect(row?.spawn_report ?? null).toBeNull();
    expect(row?.spawn_report_state).toBe('none');
  });

  it('touchSpawnReportAt advances the attempt clock and writes nothing else', () => {
    // A FAILURE IS AN ATTEMPT — headline.ts's hardest-won rule. Without this a
    // broken install (no login, an SDK import error) spawns a subprocess per
    // retirement forever.
    const w = store.create({ name: 'Work review', layout: 'p', workspace_id: workspaceId });
    expect(store.spawnReportAt(w.id)).toBeNull();
    store.touchSpawnReportAt(w.id, 9_000);
    expect(store.spawnReportAt(w.id)).toBe(9_000);
    expect(store.getById(w.id)?.spawn_report ?? null).toBeNull();
    expect(store.getById(w.id)?.spawn_report_state).toBeUndefined();
  });

  it('omits the report fields entirely from a row that has none', () => {
    // Absent, not null: every tab in the sidebar carries this row on every
    // poll, and three null fields per row is three fields of payload — and
    // three more inputs to the client's change-dedup signature — for a state
    // that is permanent for every chat nobody spawned.
    const w = store.create({ name: 'Dev', layout: 'p', workspace_id: workspaceId });
    const row = store.getById(w.id) as Record<string, unknown>;
    expect('spawn_report' in row).toBe(false);
    expect('spawn_report_at' in row).toBe(false);
    expect('spawn_report_state' in row).toBe(false);
  });

  /**
   * RE-PARENTING AND A DELIVERY MODE OF `none` — a chat moved into another
   * chat's work drawer, keeping its id, and running there without reporting.
   */
  describe('adopting a chat into another chat', () => {
    const tab = (name: string) => store.create({ name, layout: 'p', workspace_id: workspaceId }).id;

    it('moves it under a new parent without touching anything else', () => {
      const parent = tab('Watchlist');
      const child = tab('alert triage');
      const before = store.getById(child);
      store.setSpawnedBy(child, parent);
      const after = store.getById(child);
      expect(after?.spawned_by).toBe(parent);
      // The ID IS THE CONTRACT: a watcher outside muxpad routes to the pane by
      // an id written in a file, so re-creating the chat was never an option.
      expect(after?.id).toBe(before?.id);
      expect(after?.slug).toBe(before?.slug);
      expect(after?.name).toBe(before?.name);
    });

    it('promotes it back to a top-level chat with null', () => {
      const parent = tab('Watchlist');
      const child = tab('alert triage');
      store.setSpawnedBy(child, parent);
      store.setSpawnedBy(child, null);
      expect(store.getById(child)?.spawned_by).toBeUndefined();
    });

    it('refuses a loop before it is written — directly, and at a distance', () => {
      const a = tab('A');
      const b = tab('B');
      const c = tab('C');
      store.setSpawnedBy(b, a);
      store.setSpawnedBy(c, b);
      // A chat cannot be its own parent, nor its grandchild's child: either
      // leaves it with no top-level row for the rail to draw it under.
      expect(store.wouldCycle(a, a)).toBe(true);
      expect(store.wouldCycle(a, c)).toBe(true);
      // …and the legitimate move is still allowed.
      expect(store.wouldCycle(c, a)).toBe(false);
    });

    it('stores none, and still drops a mode it has never heard of', () => {
      const t = tab('triage');
      expect(store.spawnDeliver(t)).toBe('instant');
      store.setSpawnDeliver(t, 'none');
      expect(store.spawnDeliver(t)).toBe('none');
      // A typo at the CLI must not invent a mode the barrier falls through on.
      store.setSpawnDeliver(t, 'nonce');
      expect(store.spawnDeliver(t)).toBe('none');
    });
  });
});
