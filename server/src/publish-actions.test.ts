import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { recordPublishAction } from './publish-actions.js';
import { ChatActionStore } from './store/ChatActionStore.js';
import { PaneStore } from './store/PaneStore.js';
import { TabStore } from './store/TabStore.js';
import { WorkspaceStore } from './store/WorkspaceStore.js';
import { openDb } from './store/db.js';

/**
 * ── ONE PUBLISHED SLUG IS ONE CARD ──────────────────────────────────────
 *
 * Reported from a chat that published, screenshotted the public url, fixed
 * the page and republished — five times inside one turn. It left five
 * identical "Published maui-week · SENT · Open" cards, four of which were
 * already stale by the time the turn ended.
 */
let dir: string;
let db: ReturnType<typeof openDb>;

function seedPane(): string {
  const ws = new WorkspaceStore(db).create({ name: 'W' }).id;
  const tab = new TabStore(db).create({ name: 'T', layout: '', workspace_id: ws }).id;
  return new PaneStore(db).create({ tab_id: tab, shell: '/bin/zsh' }).id;
}
const published = (pane: string) =>
  new ChatActionStore(db).listForPane(pane).filter((c) => c.kind === 'publish.create');

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'muxpad-publish-actions-'));
  db = openDb(join(dir, 'db.sqlite'));
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('republishing the same slug', () => {
  it('refreshes the one card instead of stacking another, and shows the LATEST state', () => {
    const pane = seedPane();
    for (const files of [3, 7, 9])
      recordPublishAction(db, {
        pane,
        name: 'maui-week',
        slug: 'maui-week',
        url: 'https://example.test/maui-week/',
        files,
      });

    const cards = published(pane);
    expect(cards).toHaveLength(1);
    expect(cards[0]?.detail).toBe('9 files');
  });

  it('keeps the singular wording when the latest publish is one file', () => {
    const pane = seedPane();
    recordPublishAction(db, { pane, name: 'n', slug: 'n', url: 'https://x.test/', files: 4 });
    recordPublishAction(db, { pane, name: 'n', slug: 'n', url: 'https://x.test/', files: 1 });
    expect(published(pane)[0]?.detail).toBe('1 file');
  });

  it('a renamed publish updates the title rather than leaving the old name', () => {
    const pane = seedPane();
    recordPublishAction(db, { pane, name: 'Draft', slug: 'n', url: 'https://x.test/', files: 1 });
    recordPublishAction(db, { pane, name: 'Final', slug: 'n', url: 'https://x.test/', files: 1 });
    expect(published(pane)[0]?.title).toBe('Published Final');
  });

  it('a different slug is its own card', () => {
    const pane = seedPane();
    recordPublishAction(db, { pane, name: 'one', slug: 'one', url: 'https://x.test/1', files: 1 });
    recordPublishAction(db, { pane, name: 'two', slug: 'two', url: 'https://x.test/2', files: 1 });
    expect(published(pane)).toHaveLength(2);
  });

  it('another chat publishing the same slug keeps its own card', () => {
    // Each card is a record of what THAT conversation did; one chat's
    // republish must not quietly rewrite another's history.
    const a = seedPane();
    const b = seedPane();
    recordPublishAction(db, {
      pane: a,
      name: 'one',
      slug: 'one',
      url: 'https://x.test/1',
      files: 1,
    });
    recordPublishAction(db, {
      pane: b,
      name: 'one',
      slug: 'one',
      url: 'https://x.test/1',
      files: 2,
    });
    expect(published(a)).toHaveLength(1);
    expect(published(b)).toHaveLength(1);
    expect(published(a)[0]?.detail).toBe('1 file');
    expect(published(b)[0]?.detail).toBe('2 files');
  });
});
