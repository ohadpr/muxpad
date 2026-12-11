import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const TSX = readFileSync(join(import.meta.dirname, 'NavTree.tsx'), 'utf8');
const body = TSX.slice(TSX.indexOf('function RowMark('), TSX.indexOf('const MARK_TITLES'));

/**
 * ── UNREAD NEEDS A CHANNEL THAT IS NOT WEIGHT ───────────────────────────
 *
 * "Visual treatment like bold of unread chats sucks, I can't tell the
 * difference", with a screenshot of the rail: fourteen white names on
 * saturated blue, three unread, and nothing but font-weight separating them.
 *
 * Weight was the ONLY channel because colour had been taken away from it on
 * purpose — dimming read names measured under AA on four themes and came
 * back as a contrast bug. So the fix cannot dim anything; it has to be a
 * mark that is either there or not.
 */
describe('the rail says unread with a dot, not only with weight', () => {
  it('an unread row with nothing running draws the ready disc', () => {
    // `ready` and `unread` are different fields and the same NEWS: one is "a
    // turn finished here", the other is that OR you marked it by hand. One
    // mark, one question — is there anything here for me.
    expect(body).toMatch(/unread \? 'ready' : 'idle'/);
  });

  it('a real status still wins — working and blocked say more than unread', () => {
    // A working row is already bold; overwriting its spinner with a dot
    // would trade a live signal for a duller one.
    expect(body).toMatch(/status && status !== 'idle' \? status :/);
  });

  it('both rail rows pass it — the sheet and the desktop', () => {
    // Two call sites, and the sheet is the one in the report. A fix that
    // reaches one of them is the bug on the other.
    const calls = [...TSX.matchAll(/<RowMark[^/]*\/>/g)].map((m) => m[0]);
    const tabRows = calls.filter((c) => c.includes('tab.status'));
    expect(tabRows).toHaveLength(2);
    for (const c of tabRows) expect(c).toContain('unread={tab.unread === true}');
  });

  it('the workspace row does NOT, which is the existing no-double-signal rule', () => {
    // A collapsed workspace already speaks for the chats it hides; an
    // expanded one has nothing to add over the rows visible below it.
    const ws = [...TSX.matchAll(/<RowMark[^/]*\/>/g)]
      .map((m) => m[0])
      .filter((c) => c.includes('workspace.status'));
    // Two headings draw one: a local workspace's and a REMOTE instance's
    // (WorkspaceNode's `remote` branch). The rule holds for both.
    expect(ws).toHaveLength(2);
    for (const c of ws) expect(c).not.toContain('unread=');
  });
});
