import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type MuxpadEvent, ONE_THING_PER_TAB, ROW_NOT_FOUND } from '@muxpad/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TaskStore } from '../chat/TaskStore.js';
import { EventBus } from '../events.js';
import { PaneStore } from '../store/PaneStore.js';
import { TabStore } from '../store/TabStore.js';
import { WorkspaceStore } from '../store/WorkspaceStore.js';
import { openDb } from '../store/db.js';
import { type TestApp, createTestApp } from '../test-helpers/createTestApp.js';

describe('panes routes', () => {
  let test: TestApp;
  let wsId: string;
  let tabId: string;
  let tmp: string;
  let db: ReturnType<typeof openDb>;

  beforeEach(async () => {
    tmp = mkdtempSync(join(tmpdir(), 'muxpad-panes-'));
    db = openDb(':memory:');
    test = await createTestApp({ db, dataDir: tmp });
    // Bootstrap a workspace + tab to scope panes under.
    const ws = (await (
      await test.app.request('/api/workspaces', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'W' }),
      })
    ).json()) as { id: string };
    wsId = ws.id;
    const t = (await (
      await test.app.request('/api/tabs', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'T', workspace_id: ws.id }),
      })
    ).json()) as { id: string };
    tabId = t.id;
  });

  afterEach(async () => {
    await test.cleanup();
    rmSync(tmp, { recursive: true, force: true });
  });

  it.each([{ kind: 'url', url: 'https://example.test' }, { shell: '/bin/cat' }])(
    'publishes membership when an off-layout pane is added or removed: %j',
    async (body) => {
      const localDb = openDb(':memory:');
      const events = new EventBus();
      const local = await createTestApp({ db: localDb, dataDir: tmp, events });
      try {
        const workspace = new WorkspaceStore(localDb).create({ name: 'W' });
        const tabs = new TabStore(localDb);
        const tab = tabs.create({ workspace_id: workspace.id, name: 'finished', layout: '' });
        tabs.retire(tab.id, 'delivered');
        const received: MuxpadEvent[] = [];
        events.subscribe((event) => received.push(event));
        const response = await local.app.request(`/api/tabs/${tab.id}/panes`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        expect(response.status).toBe(201);
        const pane = (await response.json()) as { id: string };
        expect(received).toContainEqual(
          expect.objectContaining({
            type: 'tab.updated',
            workspace_id: workspace.id,
            tab: expect.objectContaining({ id: tab.id, done: true, corpus_live: true }),
          }),
        );
        received.length = 0;
        expect(
          (await local.app.request(`/api/panes/${pane.id}`, { method: 'DELETE' })).status,
        ).toBe(204);
        expect(received).toContainEqual(
          expect.objectContaining({
            type: 'tab.updated',
            workspace_id: workspace.id,
            tab: expect.objectContaining({ id: tab.id, done: true, corpus_live: false }),
          }),
        );
      } finally {
        await local.cleanup();
      }
    },
  );

  it('creates a pane with defaults', async () => {
    const res = await test.app.request(`/api/tabs/${tabId}/panes`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(201);
    const p = (await res.json()) as { id: string; shell: string };
    expect(p.id).toBeTruthy();
    expect(p.shell).toMatch(/sh|zsh|bash/);
  });

  it('creates a pane with explicit shell + cmd', async () => {
    const res = await test.app.request(`/api/tabs/${tabId}/panes`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ shell: '/bin/sh', startup_cmd: 'echo hi', cwd: '/tmp' }),
    });
    const p = (await res.json()) as { startup_cmd: string };
    expect(p.startup_cmd).toBe('echo hi');
  });

  it('deletes a pane', async () => {
    const p = (await (
      await test.app.request(`/api/tabs/${tabId}/panes`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      })
    ).json()) as { id: string };
    const res = await test.app.request(`/api/panes/${p.id}`, { method: 'DELETE' });
    expect(res.status).toBe(204);
  });

  it('returns 404 creating pane in missing tab', async () => {
    const res = await test.app.request('/api/tabs/nope/panes', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(404);
  });

  it('a missing row answers in words a person uses, under the same code', async () => {
    // The web shows an error's MESSAGE as written and branches on its CODE.
    // So the sentence may change and the code may not: every route below
    // still says `not_found`, and none of them says "pane".
    const routes: Array<[string, string]> = [
      ['GET', '/api/panes/nope'],
      ['PATCH', '/api/panes/nope'],
      ['POST', '/api/panes/nope/respawn'],
      ['GET', '/api/panes/nope/url-health?url=http://127.0.0.1:1/'],
      ['POST', '/api/panes/nope/cwd'],
    ];
    for (const [method, path] of routes) {
      const res = await test.app.request(path, {
        method,
        headers: { 'content-type': 'application/json' },
        ...(method === 'GET' ? {} : { body: JSON.stringify({ cwd: '/tmp', name: 'x' }) }),
      });
      expect(res.status, `${method} ${path}`).toBe(404);
      const { error } = (await res.json()) as { error: { code: string; message: string } };
      expect(error.code, `${method} ${path}`).toBe('not_found');
      expect(error.message, `${method} ${path}`).toBe(ROW_NOT_FOUND);
      expect(error.message).not.toMatch(/\bpane\b/i);
    }
  });

  it('append_to_layout splices new pane at the layout root when no source', async () => {
    // Fresh tab — layout starts empty (or a single-pane string), append
    // sets the new pane as the root.
    const tab2 = (await (
      await test.app.request('/api/tabs', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'L', workspace_id: wsId }),
      })
    ).json()) as { id: string };
    const p1 = (await (
      await test.app.request(`/api/tabs/${tab2.id}/panes`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ append_to_layout: true }),
      })
    ).json()) as { id: string };
    const after = (await (await test.app.request(`/api/tabs/${tab2.id}`)).json()) as {
      layout: unknown;
    };
    expect(after.layout).toBe(p1.id);
  });

  /**
   * THE SPLIT IS GONE, AND THIS IS WHERE IT IS REFUSED.
   *
   * This test used to assert that a second pane split right of the first.
   * The primitive was removed because every "which pane is this tab's chat"
   * question had no answer and the code guessed the first one created — which
   * delivered a sub-chat's 77KB report into the left half of a split while
   * its owner read the right half, leaving a chat with no record of work it
   * had dispatched.
   */
  it('refuses a SECOND pane in a tab layout — one chat, one pane', async () => {
    const tab2 = (await (
      await test.app.request('/api/tabs', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'S', workspace_id: wsId }),
      })
    ).json()) as { id: string };
    const p1 = (await (
      await test.app.request(`/api/tabs/${tab2.id}/panes`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ append_to_layout: true }),
      })
    ).json()) as { id: string };

    for (const body of [
      { append_to_layout: true },
      { append_to_layout: true, split_from: p1.id },
    ]) {
      const res = await test.app.request(`/api/tabs/${tab2.id}/panes`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      expect(res.status, JSON.stringify(body)).toBe(409);
    }
    // …and the layout still names exactly the one pane that got there first.
    const after = (await (await test.app.request(`/api/tabs/${tab2.id}`)).json()) as {
      layout: unknown;
    };
    expect(after.layout).toBe(p1.id);
  });

  /**
   * THE HOLE: how a terminal tab was still split, and the two refusals that
   * close it.
   *
   * The web never asked the server to place a pane. Its `+` made one with a
   * plain create, then wrote `{first, second}` itself as an ordinary layout
   * PATCH — so the refusal above, which only looked at `append_to_layout`,
   * never saw it. Both halves of that gesture are refused now, each on its own.
   */
  it('refuses the web’s own split — a plain create, then a split layout PATCH', async () => {
    const tab2 = (await (
      await test.app.request('/api/tabs', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'term', workspace_id: wsId, bootstrap: 'shell' }),
      })
    ).json()) as { id: string; layout: string };
    const term = tab2.layout;
    expect(typeof term).toBe('string');

    // Half one: the create the web sent, which asked for no placement.
    const created = await test.app.request(`/api/tabs/${tab2.id}/panes`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ inherit_cwd_from: term }),
    });
    expect(created.status).toBe(409);
    const { error } = (await created.json()) as { error: { code: string; message: string } };
    expect(error.code).toBe('conflict');
    expect(error.message).toBe(ONE_THING_PER_TAB);

    // Half two: the layout write, naming a real pane from another tab.
    const other = (await (
      await test.app.request(`/api/tabs/${tabId}/panes`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ append_to_layout: true }),
      })
    ).json()) as { id: string };
    const split = await test.app.request(`/api/tabs/${tab2.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ layout: { direction: 'row', first: term, second: other.id } }),
    });
    expect(split.status).toBe(409);

    // Nothing moved: one row, one leaf.
    const after = (await (await test.app.request(`/api/tabs/${tab2.id}`)).json()) as {
      layout: unknown;
      panes: { id: string }[];
    };
    expect(after.layout).toBe(term);
    expect(after.panes.map((p) => p.id)).toEqual([term]);
  });

  it('still lets an EMPTY tab get its first thing, even from an old CLI', async () => {
    // The empty state's "Start a chat" is the one create a tab view still
    // sends, and it must land. `split_from` is old vocabulary: accepted,
    // ignored, because there is nothing to split.
    const empty = (await (
      await test.app.request('/api/tabs', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'E', workspace_id: wsId }),
      })
    ).json()) as { id: string };
    const res = await test.app.request(`/api/tabs/${empty.id}/panes`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ append_to_layout: true, split_from: 'an-old-cli-flag' }),
    });
    expect(res.status).toBe(201);
    const p = (await res.json()) as { id: string };
    const after = (await (await test.app.request(`/api/tabs/${empty.id}`)).json()) as {
      layout: unknown;
    };
    expect(after.layout).toBe(p.id);
  });

  it('a leaf naming a pane that is GONE does not lock a tab out of its first chat', async () => {
    const t = new TabStore(db).create({
      name: 'ghost',
      layout: 'deleted-pane',
      workspace_id: wsId,
    });
    const res = await test.app.request(`/api/tabs/${t.id}/panes`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ append_to_layout: true }),
    });
    expect(res.status).toBe(201);
  });

  it('still allows a pane that asks for NO layout placement — documents need it', async () => {
    // A document's backing tab holds one pane per agent block and NO layout:
    // it is never shown as a tab, so it is not two things on one screen.
    // Refusing those would break documents, so the rule reads the layout.
    const tab3 = (await (
      await test.app.request('/api/tabs', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'D', workspace_id: wsId }),
      })
    ).json()) as { id: string };
    for (let i = 0; i < 3; i++) {
      const res = await test.app.request(`/api/tabs/${tab3.id}/panes`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      expect(res.status).toBe(201);
    }
  });

  it('omitting append_to_layout leaves the tab layout untouched (UI behavior)', async () => {
    const before = (await (await test.app.request(`/api/tabs/${tabId}`)).json()) as {
      layout: unknown;
    };
    await test.app.request(`/api/tabs/${tabId}/panes`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    const after = (await (await test.app.request(`/api/tabs/${tabId}`)).json()) as {
      layout: unknown;
    };
    expect(after.layout).toEqual(before.layout);
  });

  it('creates a url pane with kind=url and url', async () => {
    const res = await test.app.request(`/api/tabs/${tabId}/panes`, {
      method: 'POST',
      body: JSON.stringify({ kind: 'url', url: 'https://example.com' }),
      headers: { 'content-type': 'application/json' },
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { kind: string; url: string; shell: string | null };
    expect(body.kind).toBe('url');
    expect(body.url).toBe('https://example.com');
    expect(body.shell).toBeNull();
  });

  it('rejects non-http(s) pane URLs (javascript:/data:/file:) on create and patch', async () => {
    // These schemes pass z.string().url() but land in an allow-scripts iframe —
    // the http(s) allowlist is what keeps a script/local-file payload out.
    for (const url of [
      'javascript:alert(1)',
      'data:text/html,<script>1</script>',
      'file:///etc/passwd',
    ]) {
      const res = await test.app.request(`/api/tabs/${tabId}/panes`, {
        method: 'POST',
        body: JSON.stringify({ kind: 'url', url }),
        headers: { 'content-type': 'application/json' },
      });
      expect(res.status, url).toBe(400);
    }
    // PATCH face_url is the same iframe sink — same gate, but '' still clears it.
    const shell = (await (
      await test.app.request(`/api/tabs/${tabId}/panes`, {
        method: 'POST',
        body: '{}',
        headers: { 'content-type': 'application/json' },
      })
    ).json()) as { id: string };
    const bad = await test.app.request(`/api/panes/${shell.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ face: 'web', face_url: 'javascript:alert(1)' }),
      headers: { 'content-type': 'application/json' },
    });
    expect(bad.status).toBe(400);
    const clear = await test.app.request(`/api/panes/${shell.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ face_url: '' }),
      headers: { 'content-type': 'application/json' },
    });
    expect(clear.status).toBe(200);
  });

  it('rejects kind=url without url', async () => {
    const res = await test.app.request(`/api/tabs/${tabId}/panes`, {
      method: 'POST',
      body: JSON.stringify({ kind: 'url' }),
      headers: { 'content-type': 'application/json' },
    });
    expect(res.status).toBe(400);
  });

  it('rejects shell/cwd/startup_cmd combined with kind=url', async () => {
    const res = await test.app.request(`/api/tabs/${tabId}/panes`, {
      method: 'POST',
      body: JSON.stringify({ kind: 'url', url: 'https://x.example.com', startup_cmd: 'vim' }),
      headers: { 'content-type': 'application/json' },
    });
    expect(res.status).toBe(400);
  });

  it('PATCH /panes/:id updates url for a url pane', async () => {
    const created = (await (
      await test.app.request(`/api/tabs/${tabId}/panes`, {
        method: 'POST',
        body: JSON.stringify({ kind: 'url', url: 'https://a.example.com' }),
        headers: { 'content-type': 'application/json' },
      })
    ).json()) as { id: string };
    const res = await test.app.request(`/api/panes/${created.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ url: 'https://b.example.com' }),
      headers: { 'content-type': 'application/json' },
    });
    expect(res.status).toBe(200);
    const updated = (await res.json()) as { url: string };
    expect(updated.url).toBe('https://b.example.com');
  });

  it('PATCH rejects url update on shell panes', async () => {
    const created = (await (
      await test.app.request(`/api/tabs/${tabId}/panes`, {
        method: 'POST',
        body: JSON.stringify({}),
        headers: { 'content-type': 'application/json' },
      })
    ).json()) as { id: string };
    const res = await test.app.request(`/api/panes/${created.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ url: 'https://x.example.com' }),
      headers: { 'content-type': 'application/json' },
    });
    expect(res.status).toBe(400);
  });

  it('chat face is agent-pane-only on both create and patch', async () => {
    // POST: plain shell pane asking for the chat face → rejected.
    const bad = await test.app.request(`/api/tabs/${tabId}/panes`, {
      method: 'POST',
      body: JSON.stringify({ face: 'chat' }),
      headers: { 'content-type': 'application/json' },
    });
    expect(bad.status).toBe(400);
    // POST: agent pane (startup_cmd marker) → allowed.
    const good = await test.app.request(`/api/tabs/${tabId}/panes`, {
      method: 'POST',
      body: JSON.stringify({ face: 'chat', startup_cmd: 'muxpad agent' }),
      headers: { 'content-type': 'application/json' },
    });
    expect(good.status).toBe(201);
    const agentPane = (await good.json()) as { id: string; face: string };
    expect(agentPane.face).toBe('chat');
    // PATCH: flipping a non-agent pane to chat → rejected; terminal/web fine.
    const shell = (await (
      await test.app.request(`/api/tabs/${tabId}/panes`, {
        method: 'POST',
        body: JSON.stringify({}),
        headers: { 'content-type': 'application/json' },
      })
    ).json()) as { id: string };
    const patchBad = await test.app.request(`/api/panes/${shell.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ face: 'chat' }),
      headers: { 'content-type': 'application/json' },
    });
    expect(patchBad.status).toBe(400);
    const patchOk = await test.app.request(`/api/panes/${shell.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ face: 'web', face_url: 'https://x.example.com' }),
      headers: { 'content-type': 'application/json' },
    });
    expect(patchOk.status).toBe(200);
  });

  it('a rejected PATCH commits NOTHING — not even the fields it liked', async () => {
    // `{name, mode}` against a non-agent pane used to persist the rename and
    // THEN 400 on the mode, so the caller saw a failure while half its patch
    // had landed and no pane.updated told anyone. A PATCH is one edit.
    const shell = (await (
      await test.app.request(`/api/tabs/${tabId}/panes`, {
        method: 'POST',
        body: JSON.stringify({}),
        headers: { 'content-type': 'application/json' },
      })
    ).json()) as { id: string; name: string | null };
    const res = await test.app.request(`/api/panes/${shell.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ name: 'renamed', mode: 'chat' }),
      headers: { 'content-type': 'application/json' },
    });
    expect(res.status).toBe(400);
    const after = (await (await test.app.request(`/api/panes/${shell.id}`)).json()) as {
      name: string | null;
    };
    expect(after.name).toBe(shell.name);
  });

  it('PATCH flips shell → url, killing the PTY and updating the row', async () => {
    const created = (await (
      await test.app.request(`/api/tabs/${tabId}/panes`, {
        method: 'POST',
        body: JSON.stringify({}),
        headers: { 'content-type': 'application/json' },
      })
    ).json()) as { id: string };
    const res = await test.app.request(`/api/panes/${created.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ kind: 'url' }),
      headers: { 'content-type': 'application/json' },
    });
    expect(res.status).toBe(200);
    const updated = (await res.json()) as {
      kind: string;
      url: string | null;
      shell: string | null;
      cwd: string | null;
    };
    expect(updated.kind).toBe('url');
    expect(updated.url).toBeNull();
    expect(updated.shell).toBeNull();
    expect(updated.cwd).toBeNull();
  });

  it('PATCH flips url → shell with default shell + cwd', async () => {
    const created = (await (
      await test.app.request(`/api/tabs/${tabId}/panes`, {
        method: 'POST',
        body: JSON.stringify({ kind: 'url', url: 'https://example.com' }),
        headers: { 'content-type': 'application/json' },
      })
    ).json()) as { id: string };
    const res = await test.app.request(`/api/panes/${created.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ kind: 'shell' }),
      headers: { 'content-type': 'application/json' },
    });
    expect(res.status).toBe(200);
    const updated = (await res.json()) as {
      kind: string;
      url: string | null;
      shell: string | null;
    };
    expect(updated.kind).toBe('shell');
    expect(updated.url).toBeNull();
    expect(updated.shell).toBeTruthy();
  });

  it('PATCH with same kind ignores the kind field', async () => {
    const created = (await (
      await test.app.request(`/api/tabs/${tabId}/panes`, {
        method: 'POST',
        body: JSON.stringify({}),
        headers: { 'content-type': 'application/json' },
      })
    ).json()) as { id: string; shell: string; cwd: string };
    const res = await test.app.request(`/api/panes/${created.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ kind: 'shell' }),
      headers: { 'content-type': 'application/json' },
    });
    expect(res.status).toBe(200);
    const after = (await res.json()) as { kind: string; shell: string; cwd: string };
    expect(after.kind).toBe('shell');
    // Row unchanged — same shell/cwd it was created with.
    expect(after.shell).toBe(created.shell);
    expect(after.cwd).toBe(created.cwd);
  });

  it('POST /panes emits pane.added on the event bus', async () => {
    // Locks in the route → EventBus wiring. We boot a *separate* app with
    // our own bus so we can subscribe before issuing the request and
    // assert on the broadcast payload end-to-end.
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
      const t = (await (
        await local.app.request('/api/tabs', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'T', workspace_id: ws.id }),
        })
      ).json()) as { id: string };

      const received: MuxpadEvent[] = [];
      events.subscribe((e) => received.push(e));

      const res = await local.app.request(`/api/tabs/${t.id}/panes`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kind: 'url', url: 'https://example.com' }),
      });
      const body = (await res.json()) as { id: string };

      const added = received.find((e) => e.type === 'pane.added');
      expect(added).toBeDefined();
      expect(added!.type).toBe('pane.added');
      if (added?.type === 'pane.added') {
        expect(added.tab_id).toBe(t.id);
        expect(added.pane.id).toBe(body.id);
        expect(added.pane.kind).toBe('url');
        expect(added.pane.url).toBe('https://example.com');
      }
    } finally {
      await local.cleanup();
    }
  });

  it('DELETE /panes emits pane.removed with tab_id captured before delete', async () => {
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
      const t = (await (
        await local.app.request('/api/tabs', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'T', workspace_id: ws.id }),
        })
      ).json()) as { id: string };
      const created = (await (
        await local.app.request(`/api/tabs/${t.id}/panes`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ kind: 'url', url: 'https://x.example.com' }),
        })
      ).json()) as { id: string };

      const received: MuxpadEvent[] = [];
      events.subscribe((e) => received.push(e));

      const res = await local.app.request(`/api/panes/${created.id}`, { method: 'DELETE' });
      expect(res.status).toBe(204);

      const removed = received.find((e) => e.type === 'pane.removed');
      expect(removed).toBeDefined();
      if (removed?.type === 'pane.removed') {
        expect(removed.tab_id).toBe(t.id);
        expect(removed.pane_id).toBe(created.id);
      }
    } finally {
      await local.cleanup();
    }
  });

  it('PATCH /panes emits a DECORATED pane.updated — a face switch mid-turn stays working', async () => {
    // D1: the PATCH route used to hand-build the event payload with only
    // attention + app_urls. `busy` came back undefined, which the sidebar reads
    // as "not working" — so face-switching a pane while its agent worked killed
    // the spinner until the next busy EDGE (i.e. turn-done).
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
      const t = (await (
        await local.app.request('/api/tabs', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'T', workspace_id: ws.id }),
        })
      ).json()) as { id: string };
      const created = (await (
        await local.app.request(`/api/tabs/${t.id}/panes`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ startup_cmd: 'muxpad agent', face: 'chat' }),
        })
      ).json()) as { id: string };

      // An agent turn is in flight on this pane.
      local.cache.setAgentBusy(created.id, true);

      const received: MuxpadEvent[] = [];
      events.subscribe((e) => received.push(e));

      // The single most common thing to do mid-turn: flip the pane's face.
      const res = await local.app.request(`/api/panes/${created.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ face: 'terminal' }),
      });
      expect(res.status).toBe(200);

      const updated = received.find((e) => e.type === 'pane.updated');
      expect(updated).toBeDefined();
      if (updated?.type === 'pane.updated') {
        expect(updated.pane.status).toBe('working');
        expect(updated.pane.face).toBe('terminal');
        // The rest of decoratePane's fields are present too (not undefined).
        expect(updated.pane.attention).toBe(false);
        expect(updated.pane.app_urls).toEqual([]);
      }
      // …and the response body agrees with the event.
      expect(((await res.json()) as { status?: string }).status).toBe('working');
    } finally {
      await local.cleanup();
    }
  });

  it("a per-pane seen clears the TAB's manual unread once nothing is unread (D12)", async () => {
    // `unread` was unclearable from mobile: mobile marks the ACTIVE PANE seen
    // (so its siblings keep flagging in the pane list), and that route never
    // touched the tab's own manual mark — so a "Mark as unread" from the sheet
    // ⋯ menu survived until you next opened the tab on a desktop.
    const a = (await (
      await test.app.request(`/api/tabs/${tabId}/panes`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      })
    ).json()) as { id: string };
    const b = (await (
      await test.app.request(`/api/tabs/${tabId}/panes`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      })
    ).json()) as { id: string };

    const tabUnread = async () =>
      (
        (await (await test.app.request(`/api/tabs?workspaceId=${wsId}`)).json()) as Array<{
          id: string;
          unread?: boolean;
        }>
      ).find((t) => t.id === tabId)?.unread;

    await test.app.request(`/api/tabs/${tabId}/unread`, { method: 'POST' });
    expect(await tabUnread()).toBe(true);

    // Seeing one pane is not enough while another pane is still unread…
    const panesStore = new PaneStore(db);
    panesStore.setUnread(b.id, true);
    await test.app.request(`/api/panes/${a.id}/seen`, { method: 'POST' });
    expect(await tabUnread()).toBe(true);

    // …seeing the last one clears the tab mark too.
    await test.app.request(`/api/panes/${b.id}/seen`, { method: 'POST' });
    expect(await tabUnread()).toBe(false);
  });

  // ── pane move (POST /api/panes/:id/move) ──────────────────────────────

  /** Make a pane in `tab`, returning its id. */
  const makePane = async (tab: string): Promise<string> => {
    const p = (await (
      await test.app.request(`/api/tabs/${tab}/panes`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      })
    ).json()) as { id: string };
    return p.id;
  };
  const getLayout = async (tab: string): Promise<unknown> =>
    ((await (await test.app.request(`/api/tabs/${tab}`)).json()) as { layout: unknown }).layout;
  const setLayout = (tab: string, layout: unknown) =>
    test.app.request(`/api/tabs/${tab}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ layout }),
    });
  /**
   * A tab holding TWO panes, the way only an old row can: the API refuses to
   * build one, so it is written to the store directly. The move routes must
   * still take such a tab apart cleanly — that is how a leftover split gets
   * undone.
   */
  const legacySplit = async (tab: string): Promise<[string, string]> => {
    const store = new PaneStore(db);
    const a = store.create({ tab_id: tab, shell: '/bin/sh', cwd: '/tmp' }).id;
    const b = store.create({ tab_id: tab, shell: '/bin/sh', cwd: '/tmp' }).id;
    new TabStore(db).update(tab, { layout: { direction: 'row', first: a, second: b } });
    return [a, b];
  };
  const move = (paneId: string, body: unknown) =>
    test.app.request(`/api/panes/${paneId}/move`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  const mkTab = async (name: string, workspace = wsId): Promise<string> =>
    (
      (await (
        await test.app.request('/api/tabs', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name, workspace_id: workspace }),
        })
      ).json()) as { id: string }
    ).id;

  it('refuses a move INTO a tab that already holds its thing — the split by another route', async () => {
    const [a, b] = await legacySplit(tabId);
    const dest = await mkTab('Dest');
    const d1 = await makePane(dest);
    await setLayout(dest, d1);

    const res = await move(a, { to_tab_id: dest });
    expect(res.status).toBe(409);
    const { error } = (await res.json()) as { error: { code: string; message: string } };
    expect(error.code).toBe('conflict');
    expect(error.message).toBe(ONE_THING_PER_TAB);
    // Nothing moved on either side.
    expect(await getLayout(dest)).toBe(d1);
    expect(await getLayout(tabId)).toMatchObject({ direction: 'row', first: a, second: b });
  });

  it('moves a pane into an EMPTY tab: source loses it, dest holds just it', async () => {
    const [a, b] = await legacySplit(tabId);
    const dest = await mkTab('Dest');

    const res = await move(a, { to_tab_id: dest });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { from_tab_removed: boolean; to_tab: { id: string } };
    expect(body.from_tab_removed).toBe(false);
    expect(body.to_tab.id).toBe(dest);
    expect(await getLayout(tabId)).toBe(b);
    expect(await getLayout(dest)).toBe(a);
    const detail = (await (await test.app.request(`/api/tabs/${dest}`)).json()) as {
      panes: { id: string }[];
    };
    expect(detail.panes.map((p) => p.id)).toEqual([a]);
  });

  it('moving the last pane out deletes the now-empty source tab', async () => {
    const only = await makePane(tabId);
    await setLayout(tabId, only);
    const dest = await mkTab('Dest');

    const res = await move(only, { to_tab_id: dest });
    const body = (await res.json()) as { from_tab_removed: boolean };
    expect(body.from_tab_removed).toBe(true);
    expect((await test.app.request(`/api/tabs/${tabId}`)).status).toBe(404);
  });

  it('extracts a pane into a fresh tab (new_tab)', async () => {
    const [a, b] = await legacySplit(tabId);

    const res = await move(a, { new_tab: true });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { to_tab: { id: string }; from_tab_removed: boolean };
    expect(body.from_tab_removed).toBe(false);
    // New tab holds exactly the extracted pane as its root.
    expect(await getLayout(body.to_tab.id)).toBe(a);
    // Source collapsed to b.
    expect(await getLayout(tabId)).toBe(b);
  });

  it('extracting the SOLE pane of a tab is a no-op (keeps the tab intact)', async () => {
    const only = await makePane(tabId);
    await setLayout(tabId, only);
    const res = await move(only, { new_tab: true });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { from_tab_id: string; to_tab: { id: string } };
    // Returns the SAME tab — no new tab created, source not deleted.
    expect(body.to_tab.id).toBe(tabId);
    expect(body.from_tab_id).toBe(tabId);
    expect((await test.app.request(`/api/tabs/${tabId}`)).status).toBe(200);
    expect(await getLayout(tabId)).toBe(only);
  });

  it('moves a pane to a tab in a different workspace (metadata-only re-home)', async () => {
    // Cross-workspace moves are allowed: ptys and agent runners key by pane
    // id, so nothing running notices, and the sidebar drop targets span
    // workspaces. The response names the SOURCE workspace so the caller can
    // refresh its tab cache.
    const a = await makePane(tabId);
    await setLayout(tabId, a);
    const otherWs = (await (
      await test.app.request('/api/workspaces', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Other' }),
      })
    ).json()) as { id: string };
    const foreignTab = await mkTab('Foreign', otherWs.id);
    const res = await move(a, { to_tab_id: foreignTab });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      to_tab: { id: string };
      from_workspace_id: string;
      from_tab_removed: boolean;
    };
    expect(body.to_tab.id).toBe(foreignTab);
    expect(body.from_workspace_id).toBe(wsId);
    expect(body.from_tab_removed).toBe(true); // `a` was the source's only pane
    expect(await getLayout(foreignTab)).toBe(a);
  });

  it('new_tab lands in to_workspace_id — the drag-a-pane-onto-a-workspace drop', async () => {
    const [a, b] = await legacySplit(tabId);
    const otherWs = (await (
      await test.app.request('/api/workspaces', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Elsewhere' }),
      })
    ).json()) as { id: string };

    const res = await move(a, { new_tab: true, to_workspace_id: otherWs.id });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      to_tab: { id: string };
      from_workspace_id: string;
      from_tab_removed: boolean;
    };
    expect(body.from_workspace_id).toBe(wsId);
    expect(body.from_tab_removed).toBe(false); // b is still there
    expect(await getLayout(body.to_tab.id)).toBe(a);
    expect(await getLayout(tabId)).toBe(b);
    // The new tab belongs to the DESTINATION workspace, and only to it.
    const there = (await (
      await test.app.request(`/api/tabs?workspaceId=${otherWs.id}`)
    ).json()) as { id: string }[];
    expect(there.map((t) => t.id)).toContain(body.to_tab.id);
    const here = (await (await test.app.request(`/api/tabs?workspaceId=${wsId}`)).json()) as {
      id: string;
    }[];
    expect(here.map((t) => t.id)).not.toContain(body.to_tab.id);
  });

  it('a SOLE pane may still be dropped on another workspace (not identity churn)', async () => {
    // Extracting a tab's only pane into a new tab in the SAME workspace is
    // refused as churn; sending it to another workspace is a real move, so
    // the source tab dissolves and the pane arrives with a tab of its own.
    const only = await makePane(tabId);
    await setLayout(tabId, only);
    const otherWs = (await (
      await test.app.request('/api/workspaces', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Elsewhere' }),
      })
    ).json()) as { id: string };

    const res = await move(only, { new_tab: true, to_workspace_id: otherWs.id });
    const body = (await res.json()) as { to_tab: { id: string }; from_tab_removed: boolean };
    expect(body.to_tab.id).not.toBe(tabId);
    expect(body.from_tab_removed).toBe(true);
    expect((await test.app.request(`/api/tabs/${tabId}`)).status).toBe(404);
    expect(await getLayout(body.to_tab.id)).toBe(only);
  });

  it('rejects new_tab into a workspace that does not exist', async () => {
    const [a, b] = await legacySplit(tabId);
    const res = await move(a, { new_tab: true, to_workspace_id: 'nope' });
    expect(res.status).toBe(404);
    // Nothing moved.
    expect(await getLayout(tabId)).toMatchObject({ direction: 'row', first: a, second: b });
  });

  it('move emits dest pane.added + source pane.removed', async () => {
    const events = new EventBus();
    const localDb = openDb(':memory:');
    const local = await createTestApp({ db: localDb, dataDir: tmp, events });
    try {
      const ws = (await (
        await local.app.request('/api/workspaces', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'W' }),
        })
      ).json()) as { id: string };
      const mk = async (name: string) =>
        (
          (await (
            await local.app.request('/api/tabs', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ name, workspace_id: ws.id }),
            })
          ).json()) as { id: string }
        ).id;
      const src = await mk('Src');
      const dst = await mk('Dst');
      const mkP = async (tab: string) =>
        (
          (await (
            await local.app.request(`/api/tabs/${tab}/panes`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: '{}',
            })
          ).json()) as { id: string }
        ).id;
      const keep = await mkP(src);
      const moving = await mkP(src);
      // An old split, written to the store: the API will not build one.
      new TabStore(localDb).update(src, {
        layout: { direction: 'row', first: keep, second: moving },
      });

      const received: MuxpadEvent[] = [];
      events.subscribe((e) => received.push(e));
      await local.app.request(`/api/panes/${moving}/move`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ to_tab_id: dst }),
      });

      const added = received.find((e) => e.type === 'pane.added');
      const removed = received.find((e) => e.type === 'pane.removed');
      expect(added?.type === 'pane.added' && added.tab_id).toBe(dst);
      expect(removed?.type === 'pane.removed' && removed.pane_id).toBe(moving);
    } finally {
      await local.cleanup();
    }
  });

  it('rejects respawn on a url pane with 400', async () => {
    // URL panes have no PTY — respawn is nonsensical and must be guarded
    // so ptyd never sees a null-shell spec.
    const { PaneStore } = await import('../store/PaneStore.js');
    const db = openDb(':memory:');
    const local = await createTestApp({ db, dataDir: tmp });
    try {
      const ws = (await (
        await local.app.request('/api/workspaces', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'W' }),
        })
      ).json()) as { id: string };
      const t = (await (
        await local.app.request('/api/tabs', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'T', workspace_id: ws.id }),
        })
      ).json()) as { id: string };
      const panes = new PaneStore(db);
      const urlPane = panes.create({ tab_id: t.id, kind: 'url', url: 'https://example.com' });

      const res = await local.app.request(`/api/panes/${urlPane.id}/respawn`, {
        method: 'POST',
      });
      expect(res.status).toBe(400);
      const { error } = (await res.json()) as { error: { code: string; message: string } };
      expect(error.code).toBe('bad_request');
      expect(error.message).toBe('a web view has nothing running to restart');
    } finally {
      await local.cleanup();
    }
  });

  it('as-terminal converts a --pick pane into a plain terminal', async () => {
    const p = (await (
      await test.app.request(`/api/tabs/${tabId}/panes`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ startup_cmd: 'muxpad agent --pick', face: 'chat' }),
      })
    ).json()) as { id: string; startup_cmd: string; face: string };
    expect(p.startup_cmd).toBe('muxpad agent --pick');
    expect(p.face).toBe('chat');

    const res = await test.app.request(`/api/panes/${p.id}/as-terminal`, { method: 'POST' });
    expect(res.status).toBe(204);

    const got = (await (await test.app.request(`/api/panes/${p.id}`)).json()) as {
      startup_cmd: string | null;
      face: string;
    };
    expect(got.startup_cmd).toBeNull();
    expect(got.face).toBe('terminal');
  });

  it('as-terminal rejects non-pick panes with 409', async () => {
    const p = (await (
      await test.app.request(`/api/tabs/${tabId}/panes`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      })
    ).json()) as { id: string };
    const res = await test.app.request(`/api/panes/${p.id}/as-terminal`, { method: 'POST' });
    expect(res.status).toBe(409);
  });

  it('as-web converts a --pick pane into a blank URL pane', async () => {
    const p = (await (
      await test.app.request(`/api/tabs/${tabId}/panes`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ startup_cmd: 'muxpad agent --pick', face: 'chat' }),
      })
    ).json()) as { id: string };

    const res = await test.app.request(`/api/panes/${p.id}/as-web`, { method: 'POST' });
    expect(res.status).toBe(204);

    const got = (await (await test.app.request(`/api/panes/${p.id}`)).json()) as {
      kind: string;
      url: string | null;
      startup_cmd: string | null;
    };
    expect(got.kind).toBe('url');
    expect(got.url).toBeNull();
    expect(got.startup_cmd).toBeNull();
  });

  it('as-web rejects non-pick panes with 409', async () => {
    const p = (await (
      await test.app.request(`/api/tabs/${tabId}/panes`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      })
    ).json()) as { id: string };
    const res = await test.app.request(`/api/panes/${p.id}/as-web`, { method: 'POST' });
    expect(res.status).toBe(409);
  });
});

/**
 * REBASING AN AGENT INTO A CHAT — the strong mode switch.
 *
 * PATCH /panes/:id {mode} deliberately does NOT respawn: that would kill the
 * conversation, background subagents and wakeups, "far too violent for a
 * toggle". So it persists the mode for the next boot and hands the live
 * session a one-off <muxpad-mode> note, which a long chat can drift from.
 *
 * A rebase IS that next boot. Doing both in one act is what makes the switch
 * land as a SYSTEM PROMPT instead of a note — and because a rebase keeps the
 * same PANE, the crons that target it, the tasks on its tab, its name and its
 * drawer all come with it. That is the whole reason this beats opening a new
 * chat in the other mode.
 */
describe('POST /api/panes/:id/rebase — agent_mode', () => {
  let test: TestApp;
  let db: ReturnType<typeof openDb>;
  let tmp: string;
  let paneId: string;

  const agentPane = (startup: string) => {
    const ws = new WorkspaceStore(db).create({ name: 'W' });
    const tab = new TabStore(db).create({ name: 'T', workspace_id: ws.id, layout: '' });
    return new PaneStore(db).create({ tab_id: tab.id, startup_cmd: startup, face: 'chat' }).id;
  };

  const rebase = (body: unknown) =>
    test.app.request(`/api/panes/${paneId}/rebase`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  beforeEach(async () => {
    tmp = mkdtempSync(join(tmpdir(), 'muxpad-rebase-mode-'));
    db = openDb(':memory:');
    // A bridge, because the route refuses before anything else without one.
    test = await createTestApp({
      db,
      dataDir: tmp,
      agentBridge: {
        submitSend: () => ({ status: 'sent' as const }),
        turnActive: () => false,
        backgroundLive: () => 0,
      } as never,
    });
    paneId = agentPane('muxpad agent --backend claude');
  });
  afterEach(() => {
    db.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  it('refuses a value that is not a mode', async () => {
    const r = await rebase({ agent_mode: 'deep' });
    expect(r.status).toBe(400);
    // Untouched: `agent` is what a pane with no recorded mode reads as.
    expect(new PaneStore(db).getById(paneId)?.mode).toBe('agent');
  });

  it('refuses Chat mode on a backend that has no overlay to carry', async () => {
    paneId = agentPane('muxpad agent --backend codex');
    const r = await rebase({ agent_mode: 'chat' });
    expect(r.status).toBe(400);
    expect((await r.json()).error.message).toMatch(/no Chat mode/);
  });

  it('switches the mode and rewrites the startup command on success', async () => {
    const r = await rebase({ agent_mode: 'chat' });
    expect(r.ok).toBe(true);
    const after = new PaneStore(db).getById(paneId);
    expect(after?.mode).toBe('chat');
    // The overlay has to be in the command, because that is what the respawn
    // reads — the row alone would not reach the new session.
    expect(after?.startup_cmd).toMatch(/--mode[= ]chat/);
  });

  it('leaves the mode ALONE when the rebase refuses', async () => {
    // A turn in flight is one of the ordinary refusals. The switch must not be
    // left behind: a mode persisted here would reach the pane on some later,
    // unrelated respawn, for a switch that visibly did not happen.
    test = await createTestApp({
      db,
      dataDir: tmp,
      agentBridge: {
        submitSend: () => ({ status: 'sent' as const }),
        turnActive: () => true,
        backgroundLive: () => 0,
      } as never,
    });
    const before = new PaneStore(db).getById(paneId);
    const r = await rebase({ agent_mode: 'chat' });
    expect(r.ok).toBe(false);
    const after = new PaneStore(db).getById(paneId);
    expect(after?.mode).toBe(before?.mode);
    expect(after?.startup_cmd).toBe(before?.startup_cmd);
  });

  /**
   * THE CLAIM THIS FEATURE IS SOLD ON, pinned.
   *
   * The reason rebasing beats opening a new chat in the other mode is that the
   * PANE is the same one — a rebase makes a new SESSION, not a new pane. So
   * everything keyed to the pane or its tab stays attached and there is
   * nothing to migrate by hand. For one chat here that is twelve live crons.
   *
   * If a future change ever made a rebase mint a new pane, every one of those
   * would silently point at a chat nobody reads, and the symptom would be
   * invisible until a cron fired into the dark. So it is asserted, not assumed.
   */
  it('keeps the pane, so its crons and its tab’s tasks stay attached', async () => {
    const before = new PaneStore(db).getById(paneId);
    const tabId = before?.tab_id ?? '';
    db.prepare(
      `INSERT INTO crons (id, name, schedule, tz, prompt, target_kind, target_pane,
         next_due_at, created_at) VALUES (?,?,?,?,?,?,?,?,?)`,
    ).run('c1', 'market-open', '0 7 * * 1-5', 'UTC', 'check', 'chat', paneId, 0, Date.now());
    const task = new TaskStore(db).create(tabId, { request: 'the standing order' });

    const r = await rebase({ agent_mode: 'chat' });
    expect(r.ok).toBe(true);

    const after = new PaneStore(db).getById(paneId);
    // Same pane, same tab — the identity everything else hangs off.
    expect(after?.id).toBe(before?.id);
    expect(after?.tab_id).toBe(tabId);
    // …so the cron still points at a chat that exists, and in the new mode.
    expect(db.prepare('SELECT target_pane FROM crons WHERE id = ?').get('c1')).toEqual({
      target_pane: paneId,
    });
    expect(after?.mode).toBe('chat');
    // …and the task is still the tab's.
    expect(new TaskStore(db).openFor(tabId)?.id).toBe(task.id);
  });

  it('is a no-op without agent_mode, so the button keeps its old behaviour', async () => {
    const before = new PaneStore(db).getById(paneId);
    await rebase({});
    const after = new PaneStore(db).getById(paneId);
    expect(after?.mode ?? null).toBe(before?.mode ?? null);
    expect(after?.startup_cmd).toBe(before?.startup_cmd);
  });
});

describe('flat pane enumeration (GET /api/panes)', () => {
  let test: TestApp;
  let tmp: string;

  beforeEach(async () => {
    tmp = mkdtempSync(join(tmpdir(), 'muxpad-panes-flat-'));
    test = await createTestApp({ db: openDb(':memory:'), dataDir: tmp });
  });

  afterEach(async () => {
    await test.cleanup();
    rmSync(tmp, { recursive: true, force: true });
  });

  const post = async (path: string, body: unknown) =>
    (await (
      await test.app.request(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
    ).json()) as { id: string };

  it('lists every pane across workspaces with tab/workspace joins', async () => {
    const wsA = await post('/api/workspaces', { name: 'Alpha' });
    const wsB = await post('/api/workspaces', { name: 'Beta' });
    const tabA = await post('/api/tabs', { name: 'ta', workspace_id: wsA.id });
    const tabB = await post('/api/tabs', { name: 'tb', workspace_id: wsB.id });
    const p1 = await post(`/api/tabs/${tabA.id}/panes`, { shell: '/bin/sh' });
    const p2 = await post(`/api/tabs/${tabB.id}/panes`, {
      kind: 'url',
      url: 'http://example.com',
    });

    const res = await test.app.request('/api/panes');
    expect(res.status).toBe(200);
    const list = (await res.json()) as Array<{
      id: string;
      tab_id: string;
      tab_name: string;
      workspace_id: string;
      workspace_name: string;
      isRunning: boolean;
      status: string;
      face: string;
    }>;
    expect(list.map((p) => p.id).sort()).toEqual([p1.id, p2.id].sort());
    const row1 = list.find((p) => p.id === p1.id);
    expect(row1?.workspace_name).toBe('Alpha');
    expect(row1?.tab_name).toBe('ta');
    expect(row1?.tab_id).toBe(tabA.id);
    expect(row1?.workspace_id).toBe(wsA.id);
    expect(typeof row1?.status).toBe('string');
    // Shell panes are eagerly spawned on create → running; url panes never.
    expect(row1?.isRunning).toBe(true);
    const row2 = list.find((p) => p.id === p2.id);
    expect(row2?.workspace_name).toBe('Beta');
    expect(row2?.isRunning).toBe(false);
  });

  it('returns an empty array with no panes', async () => {
    const res = await test.app.request('/api/panes');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([]);
  });

  // ── event coverage: the layout and the read-state marks ──────────────────

  it('DELETE /panes prunes the dead leaf out of the tab layout and announces it', async () => {
    // C1: the handler emitted `pane.removed` and nothing else, so the tab's
    // layout kept naming a pane that no longer existed. The desktop's own close
    // path PATCHes the layout itself (which is why this never showed there),
    // but the mobile sheet, the CLI and any API caller do not — and the only
    // repair on the server is the lazy prune in GET /api/tabs/:id, which the tab
    // LIST endpoint never runs. The result is a phantom mosaic tile / a header
    // that opens blank, until a remount or a socket reconnect.
    const events = new EventBus();
    const localDb = openDb(':memory:');
    const local = await createTestApp({ db: localDb, dataDir: tmp, events });
    try {
      const ws = (await (
        await local.app.request('/api/workspaces', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'W' }),
        })
      ).json()) as { id: string };
      const t = (await (
        await local.app.request('/api/tabs', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'T', workspace_id: ws.id }),
        })
      ).json()) as { id: string };
      const mkPane = async () =>
        (await (
          await local.app.request(`/api/tabs/${t.id}/panes`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ kind: 'url', url: 'https://x.example.com' }),
          })
        ).json()) as { id: string };
      const keep = await mkPane();
      const doomed = await mkPane();
      // A SPLIT LAYOUT, WRITTEN DIRECTLY — the API will not build one any
      // more (one pane per layout), but pruning still has to work for the
      // ones that already exist: migration 54 is rewriting two of them on
      // this machine, and any layout can come to name a pane that is gone.
      new TabStore(localDb).update(t.id, {
        layout: { direction: 'row', first: keep.id, second: doomed.id },
      });

      const received: MuxpadEvent[] = [];
      events.subscribe((e) => received.push(e));

      expect(
        (await local.app.request(`/api/panes/${doomed.id}`, { method: 'DELETE' })).status,
      ).toBe(204);

      // The LIST endpoint — the one with no lazy repair — must not serve the
      // ghost leaf any more.
      const list = (await (
        await local.app.request(`/api/tabs?workspaceId=${ws.id}`)
      ).json()) as Array<{ id: string; layout: unknown }>;
      const row = list.find((x) => x.id === t.id);
      expect(JSON.stringify(row?.layout)).not.toContain(doomed.id);
      expect(JSON.stringify(row?.layout)).toContain(keep.id);

      // …and a client already holding the tab has to be TOLD, because
      // `pane.removed` carries no layout and web/src/tabs.ts returns early on it.
      const updated = received.find((e) => e.type === 'tab.updated');
      expect(updated).toBeDefined();
      if (updated?.type === 'tab.updated') {
        expect(updated.tab.id).toBe(t.id);
        expect(JSON.stringify(updated.tab.layout)).not.toContain(doomed.id);
        // Decorated, like every other tab.updated emitter.
        expect(updated.tab.status).toBeDefined();
      }
    } finally {
      await local.cleanup();
    }
  });

  it('DELETE of the LAST pane empties the layout rather than leaving a dead root', async () => {
    const local = await createTestApp({ db: openDb(':memory:'), dataDir: tmp });
    try {
      const ws = (await (
        await local.app.request('/api/workspaces', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'W' }),
        })
      ).json()) as { id: string };
      const t = (await (
        await local.app.request('/api/tabs', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'T', workspace_id: ws.id }),
        })
      ).json()) as { id: string };
      const only = (await (
        await local.app.request(`/api/tabs/${t.id}/panes`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            kind: 'url',
            url: 'https://x.example.com',
            append_to_layout: true,
          }),
        })
      ).json()) as { id: string };
      await local.app.request(`/api/panes/${only.id}`, { method: 'DELETE' });
      const list = (await (
        await local.app.request(`/api/tabs?workspaceId=${ws.id}`)
      ).json()) as Array<{ id: string; layout: unknown }>;
      expect(list.find((x) => x.id === t.id)?.layout).toBe('');
    } finally {
      await local.cleanup();
    }
  });

  it('pane /seen announces clearing the TAB mark even when the pane was already read', async () => {
    // C3: mobile takes this surgical per-pane route. With the pane itself
    // already read the `if (pane.unread)` block above does not run, so the
    // handler cleared the tab's manual bold while emitting NOTHING — a tab
    // marked unread on the desktop and then opened on the phone stayed bold on
    // the desktop until its next 5s poll, which is stopped for a hidden
    // document / a collapsed workspace.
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
      const t = (await (
        await local.app.request('/api/tabs', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'T', workspace_id: ws.id }),
        })
      ).json()) as { id: string };
      const p = (await (
        await local.app.request(`/api/tabs/${t.id}/panes`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ kind: 'url', url: 'https://x.example.com' }),
        })
      ).json()) as { id: string };
      // Mark the TAB unread by hand; the pane is left read.
      await local.app.request(`/api/tabs/${t.id}/unread`, { method: 'POST' });

      const received: MuxpadEvent[] = [];
      events.subscribe((e) => received.push(e));

      expect((await local.app.request(`/api/panes/${p.id}/seen`, { method: 'POST' })).status).toBe(
        204,
      );

      const updated = received.find((e) => e.type === 'tab.updated');
      expect(updated).toBeDefined();
      if (updated?.type === 'tab.updated') {
        expect(updated.tab.id).toBe(t.id);
        expect(updated.tab.unread).toBe(false);
        // The rail moves with the bold: a manual mark rolls up as `ready`.
        expect(updated.tab.status).not.toBe('ready');
      }
    } finally {
      await local.cleanup();
    }
  });
});
