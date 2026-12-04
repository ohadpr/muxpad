// The sidebar at the HTTP seam: GET /api/tabs ordering (pinned block first in
// its manual order, then the rest in their stored position — nothing ranks on
// status, attention or recency any more; see shared/tab-order), PATCH pinned,
// and the fields the client needs to draw the divider.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MuxpadEventSchema, type Tab, sortSidebarTabs } from '@muxpad/shared';
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDb } from '../store/db.js';
import { TabActivity } from '../tab-activity.js';
import { type TestApp, createTestApp } from '../test-helpers/createTestApp.js';

describe('living sidebar — tab ordering + pinning', () => {
  let test: TestApp;
  let db: Database.Database;
  let wsId: string;
  let tmp: string;

  beforeEach(async () => {
    tmp = mkdtempSync(join(tmpdir(), 'muxpad-sidebar-'));
    db = openDb(':memory:');
    test = await createTestApp({ db, dataDir: tmp });
    const ws = (await (
      await test.app.request('/api/workspaces', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'W' }),
      })
    ).json()) as { id: string };
    wsId = ws.id;
  });

  afterEach(async () => {
    await test.cleanup();
    rmSync(tmp, { recursive: true, force: true });
  });

  const json = (body: unknown) => ({
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

  async function makeTab(name: string): Promise<Tab> {
    return (await (
      await test.app.request('/api/tabs', { method: 'POST', ...json({ workspace_id: wsId, name }) })
    ).json()) as Tab;
  }
  const list = async () =>
    (await (await test.app.request(`/api/tabs?workspaceId=${wsId}`)).json()) as Tab[];
  const names = async () => (await list()).map((t) => t.name);
  /**
   * Write the ordering input directly.
   *
   * BOTH COLUMNS. The sort reads `userTouchAt` — `last_user_at`, falling back to
   * `last_activity_at` only for a row an older server published. These fixtures
   * used to set `last_activity_at` alone, which stopped expressing "this tab is
   * more recent" the moment the sort started asking when the USER last touched
   * a chat rather than when something last printed in it: every tab here is
   * created in the same millisecond, so they all shared one `last_user_at` and
   * the order collapsed onto the id tiebreak.
   *
   * That column swap is the fix for a chat four days untouched and
   * near archival — outranking one used that morning, because an agent
   * had emitted a line in it nine minutes earlier.
   */
  const setActivity = (id: string, at: number | null) =>
    db
      .prepare('UPDATE tabs SET last_activity_at = ?, last_user_at = ? WHERE id = ?')
      .run(at, at, id);

  it('exposes pinned + last_activity_at on every listed tab', async () => {
    const t = await makeTab('A');
    const [row] = await list();
    expect(row?.pinned).toBe(false);
    // A brand-new tab is stamped: it IS the most recent thing you did.
    expect(typeof row?.last_activity_at).toBe('number');
    expect(row?.id).toBe(t.id);
  });

  it('a pushed row leaves the published order exactly as GET gave it', async () => {
    // The client splices a `tab.updated` into the list it holds rather than
    // refetching, so its result has to equal the server's. This used to be a
    // test of the TIE-BREAK — both sides had to agree on an id-based fallback
    // when two rows matched on attention and recency. There is no comparator
    // to agree with now: the server publishes a stored order and the client
    // preserves it. What is still worth pinning is that a row whose activity
    // has changed does not move on either side.
    const a = await makeTab('A');
    const b = await makeTab('B');
    // A stored order deliberately opposite to the id order, so a server-side
    // drift back to ranking (or to an id tiebreak) separates the two.
    const byId = [a, b].sort((x, y) => (x.id < y.id ? -1 : 1));
    await test.app.request('/api/tabs/reorder', {
      method: 'POST',
      ...json({ ids: byId.map((t) => t.id).reverse() }),
    });
    const cached = await list();
    expect(cached.map((t) => t.id)).toEqual(byId.map((t) => t.id).reverse());

    // Make the SECOND row by far the most recently touched — the change that
    // would have promoted it.
    setActivity(cached[1]!.id, 9_999);
    const authoritative = await list();
    expect(authoritative.map((t) => t.id)).toEqual(cached.map((t) => t.id));

    let client = cached;
    for (const row of authoritative) {
      const event = MuxpadEventSchema.parse({ type: 'tab.updated', tab: row });
      if (event.type !== 'tab.updated') throw new Error('wrong event');
      client = sortSidebarTabs(client.map((t) => (t.id === event.tab.id ? event.tab : t)));
    }
    expect(client).toEqual(authoritative);
  });

  it('lists the unpinned block in its stored order, not by recency', async () => {
    // It used to answer ['A','C','B'] here — most recently touched first. The
    // order is now the stored one, and a NEW chat is created at the top of
    // the unpinned block (TabStore.create), so three chats nobody has dragged
    // read newest-first. Recency itself moved to ⌘K with an empty query
    // (web/src/lib/nav-search `recentTabs`).
    //
    // The activity writes are here to prove they change nothing.
    const a = await makeTab('A');
    const b = await makeTab('B');
    const c = await makeTab('C');
    setActivity(a.id, 300);
    setActivity(b.id, 100);
    setActivity(c.id, 200);
    expect(await names()).toEqual(['C', 'B', 'A']);
  });

  it('puts a NEWLY created chat at the top, where you just pressed +', async () => {
    // Creation used to append, which was invisible under a recency sort and
    // put the new chat at the BOTTOM once the order held still.
    await makeTab('old');
    await makeTab('newer');
    expect(await names()).toEqual(['newer', 'old']);
    await makeTab('newest');
    expect(await names()).toEqual(['newest', 'newer', 'old']);
  });

  it('a drag through /reorder is what DOES change it', async () => {
    // The order being manual is only meaningful if something can set it.
    const a = await makeTab('A');
    const b = await makeTab('B');
    const c = await makeTab('C');
    await test.app.request('/api/tabs/reorder', {
      method: 'POST',
      ...json({ ids: [c.id, a.id, b.id] }),
    });
    expect(await names()).toEqual(['C', 'A', 'B']);
  });

  it('a working tab does NOT jump the queue — it lights its status mark instead', async () => {
    // Busy is no longer a sort key. It was the same signal encoded twice (glyph
    // AND position), so a tab that went to work shuffled up the list under your
    // cursor and dropped back when it went quiet. This asserts the LIVE wiring
    // of the replacement: the order holds, and the row reports `working` +
    // its subagent count so the rail can say it in place.
    // B is created SECOND, so it is above A in the stored order — the fact
    // under test is that going to work does not change that either way.
    const a = await makeTab('A'); // much more recent, idle
    const b = await makeTab('B'); // ancient, and about to start working
    setActivity(a.id, 9999);
    setActivity(b.id, 1);
    const bp = (
      (await (
        await test.app.request(`/api/tabs/${b.id}/panes`, { method: 'POST', ...json({}) })
      ).json()) as { id: string }
    ).id;
    // B second, so B is on top: new chats are created at the top of the
    // unpinned block. The fact under test is that this does not MOVE.
    const before = await names();
    expect(before).toEqual(['B', 'A']);

    test.cache.setAgentBusy(bp, true);
    expect(await names()).toEqual(before); // order unchanged — this is the fix
    const rows = (await (await test.app.request(`/api/tabs?workspaceId=${wsId}`)).json()) as Array<{
      name: string;
      status?: string;
      agents?: number;
    }>;
    const bRow = rows.find((t) => t.name === 'B');
    expect(bRow).toMatchObject({ status: 'working', agents: 0 });
    // The `busy` alias is gone: one state, one name.
    expect('busy' in (bRow as object)).toBe(false);

    // A background subagent keeps the tab working past turn-done, with a count.
    test.cache.setAgentBusy(bp, false);
    test.cache.setSubagentCount(bp, 2);
    const rows2 = (await (
      await test.app.request(`/api/tabs?workspaceId=${wsId}`)
    ).json()) as Array<{ name: string; status?: string; agents?: number }>;
    expect(rows2.find((t) => t.name === 'B')).toMatchObject({ status: 'working', agents: 2 });

    test.cache.setSubagentCount(bp, 0);
    expect(await names()).toEqual(before); // and back to quiet, still unmoved
  });

  /**
   * A CHAT SPEAKS FOR THE WORK IT STARTED.
   *
   * Sub-chats are not rows on the rail — they live in the parent's drawer —
   * so a parent whose own pane is idle while its workers grind had no
   * indication anywhere on screen. Reported as "the main chat shows no
   * activity but it has two active sub-chats".
   */
  describe('a parent carries its live sub-chats', () => {
    const paneOf = async (tabId: string) =>
      (
        (await (
          await test.app.request(`/api/tabs/${tabId}/panes`, { method: 'POST', ...json({}) })
        ).json()) as { id: string }
      ).id;
    const spawn = (childId: string, parentId: string) =>
      db.prepare('UPDATE tabs SET spawned_by = ? WHERE id = ?').run(parentId, childId);
    /** A closed round for this child, undelivered or delivered. A worker that
     *  stopped to ask has one; whether it is DELIVERED is what decides
     *  whether its `awaiting` still counts (see ptyd-cache). */
    const round = (childId: string, opts: { delivered: boolean }) =>
      db
        .prepare(
          `INSERT INTO spawn_rounds (id, tab_id, started_at, ended_at, delivered_at)
           VALUES (?, ?, 1, 2, ?)`,
        )
        .run(`r-${childId}-${opts.delivered ? 'd' : 'u'}`, childId, opts.delivered ? 3 : null);
    /** THE WORKER HAS RETURNED. Retirement is what the clock reads, and since
     *  the owner's rule — "busy … when any of its sub-chats have not returned
     *  yet" — a scenario that says a child is finished has to say it the way
     *  the server decides it, not by poking a pane flag. */
    const returned = (childId: string) =>
      db
        .prepare("UPDATE tabs SET retired_at = ?, retired_reason = 'delivered' WHERE id = ?")
        .run(Date.now(), childId);
    const rowFor = async (name: string) =>
      (await list()).find((t) => t.name === name) as Tab & { status?: string; agents?: number };

    it('shows working while a sub-chat works, and stops when it stops', async () => {
      const parent = await makeTab('P');
      const child = await makeTab('C');
      await paneOf(parent.id);
      const cp = await paneOf(child.id);
      spawn(child.id, parent.id);
      // A child that has not returned is already enough — see ptyd-cache. The
      // pane state only ever raises it further.
      expect((await rowFor('P')).status).toBe('working');

      test.cache.setAgentBusy(cp, true);
      expect(await rowFor('P')).toMatchObject({ status: 'working', agents: 1 });
      // …and the parent's own pane never started a turn.
      test.cache.setAgentBusy(cp, false);
      expect((await rowFor('P')).status).toBe('working');
      // It stops when the WORKER stops, which is when it reports.
      returned(child.id);
      expect((await rowFor('P')).status).toBe('idle');
    });

    it('a sub-chat that wants a human outranks everything on the parent', async () => {
      // `blocked` has no other way to reach the glance: the child is not a row.
      const parent = await makeTab('P');
      const child = await makeTab('C');
      const pp = await paneOf(parent.id);
      const cp = await paneOf(child.id);
      spawn(child.id, parent.id);
      test.cache.setAgentBusy(pp, true);
      test.cache.setBlocked(cp, true);
      expect((await rowFor('P')).status).toBe('blocked');
    });

    it('a FINISHED sub-chat does not mark the parent', async () => {
      // A child's result comes back as a message, which already marks the
      // chat unread. A ✓ that outlives the reading of that message is a mark
      // nobody can clear.
      const parent = await makeTab('P');
      const child = await makeTab('C');
      await paneOf(parent.id);
      const cp = await paneOf(child.id);
      spawn(child.id, parent.id);
      db.prepare('UPDATE panes SET unread = 1 WHERE id = ?').run(cp);
      returned(child.id);
      expect((await rowFor('P')).status).toBe('idle');
    });

    it('a sub-chat that stopped to ask something says so on the parent', async () => {
      // The worker ENDED its turn to ask, so its pane is idle and nothing
      // about its state says it is stuck — the fact lives on the tab. Without
      // this it reaches only the drawer, which you have to open to read.
      const parent = await makeTab('P');
      const child = await makeTab('C');
      await paneOf(parent.id);
      await paneOf(child.id);
      spawn(child.id, parent.id);
      db.prepare("UPDATE tabs SET spawn_report_state = 'awaiting' WHERE id = ?").run(child.id);
      // UNDELIVERED: nobody has been told, so the question is still owed to a
      // person and the parent's row says so. `blocked` OUTRANKS the plain
      // "a child is live" floor, which is the distinction being pinned here.
      round(child.id, { delivered: false });
      expect((await rowFor('P')).status).toBe('blocked');
      // A worker that reported normally says nothing of its own…
      db.prepare("UPDATE tabs SET spawn_report_state = 'ok' WHERE id = ?").run(child.id);
      expect((await rowFor('P')).status).toBe('working'); // …but it is still live
      returned(child.id);
      expect((await rowFor('P')).status).toBe('idle');
    });

    it('stops saying so once the report has been DELIVERED', async () => {
      // THE BUG, as it was measured. `awaiting` is detected by reading the
      // worker's last message, and that happens up to thirty seconds AFTER
      // the turn-end that retires the worker — so a sub-chat retires
      // `delivered`, is then flagged `awaiting`, and nothing revisits it:
      // `clearSpawnReport` runs when work RESUMES and a finished worker never
      // resumes. Four of them were on the live cockpit, one eight hours old,
      // each pinning `blocked` to its parent's row for a job that had landed.
      //
      // Delivery is the moment the claim expires: the question has a reader.
      const parent = await makeTab('P');
      const child = await makeTab('C');
      await paneOf(parent.id);
      await paneOf(child.id);
      spawn(child.id, parent.id);
      db.prepare("UPDATE tabs SET spawn_report_state = 'awaiting' WHERE id = ?").run(child.id);
      round(child.id, { delivered: true });
      returned(child.id);
      expect((await rowFor('P')).status).toBe('idle');
    });

    it('a second, still-undelivered round brings the claim back', async () => {
      // The expiry is about THIS round being settled, not about the worker
      // having ever delivered anything. A worker sent back, which asks again,
      // is waiting again.
      const parent = await makeTab('P');
      const child = await makeTab('C');
      await paneOf(parent.id);
      await paneOf(child.id);
      spawn(child.id, parent.id);
      db.prepare("UPDATE tabs SET spawn_report_state = 'awaiting' WHERE id = ?").run(child.id);
      round(child.id, { delivered: true });
      returned(child.id);
      expect((await rowFor('P')).status).toBe('idle');
      // Sent back: a new round nobody has been told about, on a worker that is
      // live again. The ASK is what this pins, not the liveness.
      db.prepare('UPDATE tabs SET retired_at = NULL, retired_reason = NULL WHERE id = ?').run(
        child.id,
      );
      round(child.id, { delivered: false });
      expect((await rowFor('P')).status).toBe('blocked');
    });

    it('a sub-chat whose agent GAVE UP says so on the parent', async () => {
      /**
       * The case this app used to be silent about. A worker's runner dies, the
       * respawn budget is spent ("agent process died — restarting (attempt
       * 3/3)"), and that child will never answer and never report.
       *
       * The parent's row showed NOTHING. Not a mark, not a colour — a chat
       * with work quietly dead underneath it looked like a chat with nothing
       * going on, and the only way to find out was to open the drawer.
       *
       * It contradicted this app's own precedence table: STATUS_ORDER puts
       * `dead` above `ready` precisely so "it finished" cannot mask "it
       * crashed", and then the child rollup dropped `dead` on the floor.
       */
      const parent = await makeTab('P');
      const child = await makeTab('C');
      await paneOf(parent.id);
      const cp = await paneOf(child.id);
      spawn(child.id, parent.id);
      // Live but quiet: the floor already says working. What this pins is the
      // ESCALATION to blocked when that worker dies.
      expect((await rowFor('P')).status).toBe('working');

      test.cache.setDead(cp, true);
      // BLOCKED, not `dead`: the parent's own agent is fine, and `dead` on its
      // row would say otherwise. What is true is that something under this
      // chat has stopped for good and wants a human.
      expect((await rowFor('P')).status).toBe('blocked');

      // …and the child's own row still tells the truth about itself.
      expect((await rowFor('C')).status).toBe('dead');
    });

    it('a retired sub-chat stops counting for anything', async () => {
      const parent = await makeTab('P');
      const child = await makeTab('C');
      await paneOf(parent.id);
      const cp = await paneOf(child.id);
      spawn(child.id, parent.id);
      test.cache.setAgentBusy(cp, true);
      expect((await rowFor('P')).status).toBe('working');
      db.prepare('UPDATE tabs SET retired_at = ? WHERE id = ?').run(Date.now(), child.id);
      expect(await rowFor('P')).toMatchObject({ status: 'idle', agents: 0 });
    });

    it('the child still speaks for itself', async () => {
      // Rolling up must not swallow the child's own row wherever it IS shown.
      const parent = await makeTab('P');
      const child = await makeTab('C');
      await paneOf(parent.id);
      const cp = await paneOf(child.id);
      spawn(child.id, parent.id);
      test.cache.setAgentBusy(cp, true);
      expect((await rowFor('C')).status).toBe('working');
    });
  });

  it('a row with no activity at all still holds its place', async () => {
    // This asserted the opposite: a null timestamp sank below every known one,
    // because the order read activity and had to put the unknowns somewhere.
    // Nothing reads it now, so a migrated row is just a row.
    const a = await makeTab('A');
    const b = await makeTab('B');
    setActivity(a.id, null);
    setActivity(b.id, 1);
    expect(await names()).toEqual(['B', 'A']); // creation order, newest first
  });

  it('the order is stable across repeated identical reads (no sidebar jitter)', async () => {
    const a = await makeTab('A');
    const b = await makeTab('B');
    const c = await makeTab('C');
    // Deliberately IDENTICAL on every signal — the tiebreak must be total.
    for (const t of [a, b, c]) setActivity(t.id, 500);
    const first = await names();
    for (let i = 0; i < 5; i++) expect(await names()).toEqual(first);
  });

  it('pinned tabs lead, in their manual order, ahead of a more recent unpinned one', async () => {
    const a = await makeTab('A');
    const b = await makeTab('B');
    const c = await makeTab('C');
    setActivity(a.id, 1);
    setActivity(b.id, 2);
    setActivity(c.id, 9999); // by recency C would lead
    await test.app.request(`/api/tabs/${b.id}`, { method: 'PATCH', ...json({ pinned: true }) });
    await test.app.request(`/api/tabs/${a.id}`, { method: 'PATCH', ...json({ pinned: true }) });
    // B was pinned first → it holds the first pinned slot (append semantics).
    expect(await names()).toEqual(['B', 'A', 'C']);
  });

  it('reorder rewrites the pinned block’s manual order', async () => {
    const a = await makeTab('A');
    const b = await makeTab('B');
    for (const t of [a, b]) {
      await test.app.request(`/api/tabs/${t.id}`, { method: 'PATCH', ...json({ pinned: true }) });
    }
    expect(await names()).toEqual(['A', 'B']);
    await test.app.request('/api/tabs/reorder', {
      method: 'POST',
      ...json({ ids: [b.id, a.id] }),
    });
    expect(await names()).toEqual(['B', 'A']);
  });

  it('a pinned tab is NOT re-sorted by attention/status/recency', async () => {
    const a = await makeTab('A');
    const b = await makeTab('B');
    await test.app.request(`/api/tabs/${a.id}`, { method: 'PATCH', ...json({ pinned: true }) });
    setActivity(a.id, 1); // ancient
    setActivity(b.id, 9999); // fresh
    expect(await names()).toEqual(['A', 'B']);
  });

  it('unpinning puts the tab back where its stored position says', async () => {
    // It used to fall back into the auto-sorted block and be re-ranked there.
    // Now it lands at its `position` — a PLACE rather than a ranking, so
    // unpinning twice puts it in the same spot both times.
    //
    // PINNING REWRITES THE POSITION to the end of the pinned block, which for
    // the first pin in a workspace is 0 — and new chats are created at
    // negative positions now (see TabStore.create), so A comes back BELOW the
    // newer B rather than above it. That is the honest consequence of pinning
    // being an explicit placement: it moved the row, and unpinning does not
    // un-move it.
    const a = await makeTab('A');
    const b = await makeTab('B');
    setActivity(a.id, 1);
    setActivity(b.id, 9_999); // by the old order this would have led
    await test.app.request(`/api/tabs/${a.id}`, { method: 'PATCH', ...json({ pinned: true }) });
    expect(await names()).toEqual(['A', 'B']);
    await test.app.request(`/api/tabs/${a.id}`, { method: 'PATCH', ...json({ pinned: false }) });
    const after = await names();
    expect(after).toEqual(['B', 'A']);
    // The same place both times, which is the actual claim.
    await test.app.request(`/api/tabs/${a.id}`, { method: 'PATCH', ...json({ pinned: true }) });
    await test.app.request(`/api/tabs/${a.id}`, { method: 'PATCH', ...json({ pinned: false }) });
    expect(await names()).toEqual(after);
  });

  it('PATCH pinned returns the fresh tab and 404s on an unknown id', async () => {
    const a = await makeTab('A');
    const res = await test.app.request(`/api/tabs/${a.id}`, {
      method: 'PATCH',
      ...json({ pinned: true }),
    });
    expect(res.status).toBe(200);
    expect((await res.json()) as Tab).toMatchObject({ id: a.id, pinned: true });
    const missing = await test.app.request('/api/tabs/nope', {
      method: 'PATCH',
      ...json({ pinned: true }),
    });
    expect(missing.status).toBe(404);
  });

  it('pinning alongside a rename in one PATCH applies both', async () => {
    const a = await makeTab('A');
    const res = await test.app.request(`/api/tabs/${a.id}`, {
      method: 'PATCH',
      ...json({ pinned: true, name: 'Renamed' }),
    });
    expect((await res.json()) as Tab).toMatchObject({ name: 'Renamed', pinned: true });
  });

  it('deleting a tab drops its activity memo (the recorder is actually wired)', async () => {
    // Regression: TabActivity.forget existed but had no call site, so the
    // throttle map grew one permanent entry per tab ever touched. Assert the
    // wiring rather than the map: after a delete, a fresh tab reusing the
    // recorder must not be silently throttled by a stale entry.
    const forgotten: string[] = [];
    const db2 = openDb(':memory:');
    const recorder = new TabActivity(db2);
    const realForget = recorder.forget.bind(recorder);
    recorder.forget = (id: string) => {
      forgotten.push(id);
      realForget(id);
    };
    const t2 = await createTestApp({ db: db2, dataDir: tmp, tabActivity: recorder });
    try {
      const ws2 = (await (
        await t2.app.request('/api/workspaces', { method: 'POST', ...json({ name: 'W' }) })
      ).json()) as { id: string };
      const tab = (await (
        await t2.app.request('/api/tabs', {
          method: 'POST',
          ...json({ workspace_id: ws2.id, name: 'Doomed' }),
        })
      ).json()) as Tab;
      const res = await t2.app.request(`/api/tabs/${tab.id}`, { method: 'DELETE' });
      expect(res.status).toBe(204);
      expect(forgotten).toContain(tab.id);
    } finally {
      await t2.cleanup();
    }
  });

  it('pinning does not disturb the OTHER workspace’s ordering', async () => {
    const other = (await (
      await test.app.request('/api/workspaces', { method: 'POST', ...json({ name: 'W2' }) })
    ).json()) as { id: string };
    const x = (await (
      await test.app.request('/api/tabs', {
        method: 'POST',
        ...json({ workspace_id: other.id, name: 'X' }),
      })
    ).json()) as Tab;
    const a = await makeTab('A');
    await test.app.request(`/api/tabs/${a.id}`, { method: 'PATCH', ...json({ pinned: true }) });
    const otherList = (await (
      await test.app.request(`/api/tabs?workspaceId=${other.id}`)
    ).json()) as Tab[];
    expect(otherList.map((t) => t.id)).toEqual([x.id]);
    expect(otherList[0]?.pinned).toBe(false);
  });
});
