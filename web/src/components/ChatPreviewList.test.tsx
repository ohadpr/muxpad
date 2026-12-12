import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act } from 'react';
import { type Root, createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SearchableTab } from '../lib/nav-search';

/**
 * THE SECOND LINE, AND WHAT IT COSTS TO KEEP IT TRUE.
 *
 * Every row shows its chat's last message, fetched for the rows on screen. The
 * list this feeds hardest is Activity — the whole corpus, by recency — and the
 * effect was keyed on every row's `lastActivityAt`, so ONE chat saying
 * anything re-fetched the previews of ALL of them. On a phone watching a
 * working agent that is a request for ~18 chats every few seconds, for rows
 * already on screen of which one has new words. Reported as "clicking activity
 * in unread can take multiple seconds until it responds, at least on mobile".
 *
 * This had no tests at all, which is why the policy could be that wrong
 * quietly.
 */
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const asked: string[][] = [];
vi.mock('../api', () => ({
  api: {
    tabPreviews: (ids: readonly string[]) => {
      asked.push([...ids]);
      return Promise.resolve({
        previews: Object.fromEntries(ids.map((id) => [id, { text: `last in ${id}`, by: 'user' }])),
      });
    },
  },
}));
vi.mock('@tanstack/react-router', () => ({
  // `to` and `params` are kept on the element so a test can assert WHERE a row
  // goes — a peer's chat must not be routed as if its slug were local.
  Link: ({
    children,
    className,
    to,
    params,
  }: {
    children?: unknown;
    className?: string;
    to?: string;
    params?: Record<string, string>;
  }) => (
    <span className={className} data-to={to} data-params={JSON.stringify(params ?? {})}>
      {children as never}
    </span>
  ),
}));

const { PreviewList, freezeOrder, plainPreview, previewLine, resetPreviewCache } = await import(
  './ChatPreviewList'
);

const row = (id: string, at: number): SearchableTab =>
  ({
    tabId: id,
    tabSlug: id,
    tabName: id,
    workspaceId: 'w1',
    workspaceSlug: 'w1',
    workspaceName: 'W',
    paneIds: [],
    headline: `about ${id}`,
    lastActivityAt: at,
  }) as SearchableTab;

describe('previews are asked for what moved', () => {
  let host: HTMLDivElement;
  let root: Root;

  const draw = (rows: SearchableTab[]) =>
    act(() => {
      root.render(<PreviewList rows={rows} active={true} empty={<p>none</p>} />);
    });
  const settle = async () => {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
  };

  beforeEach(() => {
    vi.useFakeTimers();
    asked.length = 0;
    // The cache is module-level on purpose — shared by the sibling lists that
    // unmount each other — so a test must start from nothing.
    resetPreviewCache();
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.useRealTimers();
  });

  it('asks once for the rows it is given', async () => {
    draw([row('a', 1), row('b', 1)]);
    await settle();
    expect(asked).toEqual([['a', 'b']]);
  });

  it('asks for ONE row when one row moves, not for the whole list', async () => {
    draw([row('a', 1), row('b', 1), row('c', 1)]);
    await settle();
    asked.length = 0;
    draw([row('a', 2), row('b', 1), row('c', 1)]);
    await settle();
    expect(asked).toEqual([['a']]);
  });

  it('turns a burst of pushes into one request', async () => {
    draw([row('a', 1), row('b', 1)]);
    await settle();
    asked.length = 0;
    for (let i = 2; i < 8; i++) {
      draw([row('a', i), row('b', 1)]);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(40);
      });
    }
    await settle();
    expect(asked).toEqual([['a']]);
  });

  it('asks for nothing when nothing has moved', async () => {
    const rows = [row('a', 1), row('b', 1)];
    draw(rows);
    await settle();
    asked.length = 0;
    draw([row('a', 1), row('b', 1)]); // same activity, new objects
    await settle();
    expect(asked).toEqual([]);
  });

  it('asks for a row that has just joined the list', async () => {
    draw([row('a', 1)]);
    await settle();
    asked.length = 0;
    draw([row('a', 1), row('new', 5)]);
    await settle();
    expect(asked).toEqual([['new']]);
  });

  it('draws the row before its preview lands — the headline holds the line', () => {
    draw([row('a', 1)]);
    // No timers advanced: nothing fetched yet, and the row is still readable.
    expect(asked).toEqual([]);
    expect(host.querySelectorAll('.mcl-row')).toHaveLength(1);
    expect(host.textContent).toContain('about a');
  });

  it('spends nothing while the list is not showing', async () => {
    act(() => {
      root.render(<PreviewList rows={[row('a', 1)]} active={false} empty={<p>none</p>} />);
    });
    await settle();
    expect(asked).toEqual([]);
  });
});

/**
 * A SCREENFUL FIRST. "It still takes between 500 and 900 ms."
 *
 * Measured at 10× CPU throttling: switching into the 17-row Activity list
 * cost 124–168 ms, and the reveal MECHANISM barely mattered (visibility
 * instead of display saved a quarter). What costs is laying out and painting
 * every row, and ten of them fit a 390×844 screen. With a screenful first the
 * same switch measures 21–26 ms, and the rest of the list arrives on the next
 * idle callback.
 */
describe('the first paint carries a screenful', () => {
  let host: HTMLDivElement;
  let root: Root;
  const many = (n: number) => Array.from({ length: n }, (_, i) => row(`t${i}`, 1));
  const draw = (rows: SearchableTab[], active = true) =>
    act(() => {
      root.render(<PreviewList rows={rows} active={active} empty={<p>none</p>} />);
    });
  const idle = async () => {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
  };
  const painted = () => host.querySelectorAll('.mcl-row').length;

  beforeEach(() => {
    vi.useFakeTimers();
    asked.length = 0;
    // The cache is module-level on purpose — shared by the sibling lists that
    // unmount each other — so a test must start from nothing.
    resetPreviewCache();
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.useRealTimers();
  });

  it('paints ten rows, then the whole list', async () => {
    draw(many(17));
    expect(painted()).toBe(10);
    await idle();
    expect(painted()).toBe(17);
  });

  it('is NOT windowing — every row is in the DOM a moment later', async () => {
    draw(many(40));
    await idle();
    expect(painted()).toBe(40);
    // So find-in-page, the scroll height and a screen reader see all of it.
    expect([...host.querySelectorAll('.mcl-row-name')].at(-1)?.textContent).toBe('t39');
  });

  it('pays a screenful again on the next switch in, not the whole list', async () => {
    draw(many(17));
    await idle();
    expect(painted()).toBe(17);
    draw(many(17), false); // switched away
    await idle();
    draw(many(17), true); // and back
    expect(painted()).toBe(10);
  });

  it('does not cap a list that already fits', async () => {
    draw(many(4));
    expect(painted()).toBe(4);
  });
});

/**
 * THE ROW IS ITS FINAL HEIGHT FROM ITS FIRST PAINT.
 *
 * The second line arrives after the row does — the list paints with each
 * chat's headline and the real last message replaces it when the previews
 * request lands, 200–500 ms later. Sized by its content, every row grew when
 * that happened: measured on the desktop Activity page with the response
 * delayed, rows went 64px → 83px and cumulative layout shift was 0.094.
 * With the clamp's height reserved, the rows do not move and CLS is 0.004.
 */
describe('the second line has its room before it arrives', () => {
  const css = readFileSync(join(__dirname, 'MobileNav.css'), 'utf8').replace(
    /\/\*[\s\S]*?\*\//g,
    '',
  );
  const rule = /\.mcl-row-preview\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';

  it('reserves exactly what the clamp can use', () => {
    const clamp = Number(/-webkit-line-clamp:\s*(\d+)/.exec(rule)?.[1]);
    const line = Number(/line-height:\s*([\d.]+)/.exec(rule)?.[1]);
    expect(clamp).toBe(2);
    // The reservation has to be the clamp's own height, or the row either
    // still grows (too little) or carries dead space (too much).
    const reserved = /min-height:\s*calc\((\d+)\s*\*\s*([\d.]+)em\)/.exec(rule);
    expect(reserved, `min-height in: ${rule.trim()}`).toBeTruthy();
    expect(Number(reserved?.[1])).toBe(clamp);
    expect(Number(reserved?.[2])).toBe(line);
  });

  it('is the same rule the desktop re-scales, not a second copy', () => {
    // ActivityView.css re-sizes these rows for a pointer; if it set its own
    // line-height without the matching reservation the desktop would jump
    // while the phone did not.
    const desktop = readFileSync(join(__dirname, '..', 'pages', 'ActivityView.css'), 'utf8');
    expect(desktop).not.toMatch(/\.mcl-row-preview[^}]*line-height/);
  });
});

/**
 * ONE ROW, THREE SURFACES — "unread and activity chat lists should look the
 * same structure / layout wise".
 *
 * They do read from one component, and Unread and Activity never differed
 * from each other. What differed was WHERE those rows were drawn: the phone's
 * list, the desktop rail's, and the destination page's each re-scale them,
 * and the rail had quietly kept the phone's numbers. Measured: its text
 * column starts at 38px while its separators started at 54 — the phone's
 * figure — so the line began sixteen pixels inside the text it was
 * separating, and the rail's list read as a different object from the page's.
 *
 * So this asserts the RELATIONSHIPS rather than the numbers, for every
 * surface at once. A fourth one added later is one line here.
 */
describe('every surface draws the same row', () => {
  const read = (...rel: string[]) =>
    readFileSync(join(__dirname, ...rel), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const PHONE = read('MobileNav.css');
  const SURFACES = [
    { name: 'phone (the list it was drawn for)', css: PHONE, at: '' },
    { name: 'desktop rail', css: read('RailViews.css'), at: '.rail-view-list ' },
    {
      name: 'destination page',
      css: read('..', 'pages', 'ActivityView.css'),
      at: '.activity-view ',
    },
  ];
  /** The last declaration of `prop` for `sel`, as the browser would take it. */
  const decl = (css: string, sel: string, prop: string): string | undefined =>
    [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
      .filter((m) => (m[1] as string).split(',').some((x) => x.trim().replace(/\s+/g, ' ') === sel))
      .flatMap((m) => [...(m[2] as string).matchAll(/([\w-]+)\s*:\s*([^;]+);/g)])
      .filter((d) => d[1] === prop)
      .map((d) => (d[2] as string).trim())
      .pop();
  const px = (v: string | undefined) => Number(/(-?[\d.]+)px/.exec(v ?? '')?.[1]);

  it.each(SURFACES)('$name: the separator starts at the text column', ({ css, at }) => {
    // padding-left + the emoji gutter + the gap. Below that the line crosses
    // the emoji; above it, it starts inside the words.
    const pad = px(
      (decl(css, `${at}.mcl-row`, 'padding') ?? decl(PHONE, '.mcl-row', 'padding'))
        ?.split(/\s+/)
        .pop(),
    );
    const gap = px(decl(css, `${at}.mcl-row`, 'gap') ?? decl(PHONE, '.mcl-row', 'gap'));
    // The gutter is `flex-basis` where a surface re-scales it and the `flex`
    // shorthand where the phone declares it.
    const basis = (sheet: string, sel: string) =>
      decl(sheet, sel, 'flex-basis') ?? decl(sheet, sel, 'flex')?.split(/\s+/).pop();
    const emoji = px(basis(css, `${at}.mcl-row-emoji`) ?? basis(PHONE, '.mcl-row-emoji'));
    const divider = px(
      decl(css, `${at}.mcl-row + .mcl-row::before`, 'inset-inline-start') ??
        decl(PHONE, '.mcl-row + .mcl-row::before', 'inset-inline-start'),
    );
    expect(
      [pad, gap, emoji, divider].every(Number.isFinite),
      `${at}: ${[pad, gap, emoji, divider]}`,
    ).toBe(true);
    expect(divider).toBe(pad + emoji + gap);
  });

  it.each(SURFACES)('$name: reserves exactly the lines it clamps', ({ css, at }) => {
    // A surface may re-scale the preview; if it changes the line-height it
    // owes a matching reservation, or its rows jump when the text lands while
    // another surface's do not.
    const line = Number(decl(css, `${at}.mcl-row-preview`, 'line-height'));
    if (!Number.isFinite(line)) return; // this surface keeps the phone's
    const reserved = /calc\((\d+)\s*\*\s*([\d.]+)em\)/.exec(
      decl(css, `${at}.mcl-row-preview`, 'min-height') ??
        (decl(PHONE, '.mcl-row-preview', 'min-height') as string),
    );
    expect(Number(reserved?.[2]), `${at} line-height ${line}`).toBe(line);
  });

  it.each(SURFACES)(
    '$name: the elsewhere line keeps the box and the readable ink',
    ({ css, at }) => {
      const rule = `${at}.mcl-row-preview[data-elsewhere="true"]`;
      const display = decl(css, rule, 'display');
      // `display: flex` replaces the clamp box, and with it the reserved height.
      expect(display === undefined || display === 'block', `${at} display: ${display}`).toBe(true);
      expect(decl(css, rule, 'color') ?? 'var(--fg-dim)').not.toBe('var(--fg-faint)');
    },
  );
});

/**
 * WHAT AGENTS SAY IS MARKDOWN, AND A ROW IS NOT A DOCUMENT.
 *
 * The list was showing the syntax: `**SimonMed** gives back the $300`,
 * "``` Value Day Indices", `**$50,700** is correct`. Rendering it instead
 * would be worse — bold and code spans fighting the row's own type scale in a
 * line that is already clamped to two.
 */
describe('a last message, as one line of prose', () => {
  it('keeps the words and drops the syntax', () => {
    expect(plainPreview('**SimonMed** gives back the $300')).toBe('SimonMed gives back the $300');
    expect(plainPreview('**$50,700** is correct')).toBe('$50,700 is correct');
    expect(plainPreview('run `pnpm test` first')).toBe('run pnpm test first');
    expect(plainPreview('see [the report](https://example.com/x)')).toBe('see the report');
    expect(plainPreview('# Heading\nthen the body')).toBe('Heading then the body');
    expect(plainPreview('- one\n- two')).toBe('one two');
    expect(plainPreview('> quoted thing')).toBe('quoted thing');
    expect(plainPreview('_quietly_ emphatic')).toBe('quietly emphatic');
  });

  it('survives a fence with no end, which a truncated tail usually is', () => {
    // The measured case: "``` Value Day Indices $2.05M …" with no closer.
    expect(plainPreview('``` Value Day Indices $2.05M')).toBe('Value Day Indices $2.05M');
    expect(plainPreview('before ```const x = 1``` after')).toBe('before after');
  });

  it('collapses the newlines a clamped line cannot use', () => {
    expect(plainPreview('one\n\n   two\tthree')).toBe('one two three');
  });

  it('leaves prose that merely contains punctuation alone', () => {
    expect(plainPreview('2 * 3 = 6 and a_b_c stays')).toBe('2 * 3 = 6 and a_b_c stays');
    expect(plainPreview('the file is /tmp/a.ts, line 3')).toBe('the file is /tmp/a.ts, line 3');
  });

  it('is applied to the message, under the "You:" the row adds', () => {
    expect(previewLine({ text: '**done**', by: 'user' }, undefined, false)).toEqual({
      kind: 'message',
      text: 'You: done',
    });
    expect(previewLine({ text: '`ok`', by: 'assistant' }, undefined, false)).toEqual({
      kind: 'message',
      text: 'ok',
    });
  });

  it('does not touch the headline fallback, which is already prose', () => {
    expect(previewLine(null, 'the portfolio and its theses', false)).toEqual({
      kind: 'fallback',
      text: 'the portfolio and its theses',
    });
  });
});

/**
 * "Text underline for everything on hover sucks." The row is an <a>, so the
 * sheet's `a:hover { text-decoration: underline }` reached the name, the meta
 * and both lines of the preview at once — three underlined paragraphs in a
 * box. A row says "this one" by lighting up.
 */
describe('hovering a row', () => {
  const css = readFileSync(join(__dirname, 'MobileNav.css'), 'utf8').replace(
    /\/\*[\s\S]*?\*\//g,
    '',
  );
  const sheet = readFileSync(join(__dirname, '..', 'styles.css'), 'utf8');

  it('lights the surface and underlines nothing', () => {
    // The global rule this has to beat is still there — if it ever goes, this
    // assertion should be read again rather than deleted.
    expect(sheet).toMatch(/a:hover\s*\{\s*text-decoration:\s*underline/);
    const hover = /\.mcl-row:hover,\s*\.mcl-row:focus-visible\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(hover).toMatch(/text-decoration:\s*none/);
    expect(hover).toMatch(/background:\s*var\(--bg-hover\)/);
  });

  it('clears the separators that would cross the lit row', () => {
    expect(css).toMatch(/\.mcl-row:hover::before,\s*\.mcl-row:hover \+ \.mcl-row::before/);
  });
});

/**
 * THE ROW YOU TAP IS THE ROW YOU SAW.
 *
 * Measured with real touch events against the running app: tapping the third
 * row 160 ms after arriving at Activity opened one chat, and the same tap
 * 240 ms after arriving opened a different one. The tap was never lost — the
 * corpus landed and the list re-sorted by recency under the finger.
 */
describe('the order holds still while you are looking at it', () => {
  it('keeps rows where they are when the order changes beneath them', () => {
    const held = ['a', 'b', 'c'];
    const resorted = [row('c', 9), row('a', 1), row('b', 1)];
    expect(freezeOrder(held, resorted).map((r) => r.tabId)).toEqual(['a', 'b', 'c']);
  });

  it('takes the incoming order when it is holding none — a fresh arrival', () => {
    expect(freezeOrder([], [row('c', 9), row('a', 1)]).map((r) => r.tabId)).toEqual(['c', 'a']);
  });

  it('lets news ARRIVE, at the end, rather than shoving the list down', () => {
    const out = freezeOrder(['a', 'b'], [row('new', 9), row('a', 1), row('b', 1)]);
    expect(out.map((r) => r.tabId)).toEqual(['a', 'b', 'new']);
  });

  it('drops a row that has gone', () => {
    expect(freezeOrder(['a', 'b', 'c'], [row('a', 1), row('c', 1)]).map((r) => r.tabId)).toEqual([
      'a',
      'c',
    ]);
  });
});

describe('tapping the third row twice, 80ms apart', () => {
  let host: HTMLDivElement;
  let root: Root;
  /** What Activity shows on arrival, and what it would re-sort to. */
  const arrival = [row('watchlist', 5), row('main', 4), row('investing', 3), row('backups', 2)];
  const resorted = [
    row('erdos', 9),
    row('watchlist', 5),
    row('main', 4),
    row('investing', 3),
    row('backups', 2),
  ];
  const nameAt = (i: number) => host.querySelectorAll('.mcl-row-name')[i]?.textContent ?? null;

  beforeEach(() => {
    vi.useFakeTimers();
    asked.length = 0;
    resetPreviewCache();
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.useRealTimers();
  });

  it('opens the same chat both times', async () => {
    act(() => {
      root.render(<PreviewList rows={arrival} active={true} empty={<p>none</p>} />);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(160);
    });
    const at160 = nameAt(2);

    // The corpus lands: a chat that just spoke would sort to the top.
    act(() => {
      root.render(<PreviewList rows={resorted} active={true} empty={<p>none</p>} />);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(80);
    });
    const at240 = nameAt(2);

    expect(at160).toBe('investing');
    // The whole point. Before this, the third row was a different chat.
    expect(at240).toBe(at160);
    // And the newcomer did arrive — just not under the thumb.
    expect([...host.querySelectorAll('.mcl-row-name')].map((e) => e.textContent)).toContain(
      'erdos',
    );
  });

  it('takes the fresh order on the NEXT arrival', async () => {
    act(() => {
      root.render(<PreviewList rows={arrival} active={true} empty={<p>none</p>} />);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    // Switch away and back: a new showing, so the list is current again.
    act(() => {
      root.render(<PreviewList rows={resorted} active={false} empty={<p>none</p>} />);
    });
    act(() => {
      root.render(<PreviewList rows={resorted} active={true} empty={<p>none</p>} />);
    });
    expect(nameAt(0)).toBe('erdos');
  });
});

describe('pinned rows — the phone’s unread, atop Activity', () => {
  let host: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    resetPreviewCache();
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });
  const names = (sel: string) =>
    [...host.querySelectorAll(`${sel} .mcl-row-name`)].map((e) => e.textContent);

  it('draws them first, in their own counted block, and each chat once', () => {
    act(() => {
      root.render(
        <PreviewList
          rows={[row('a', 3), row('u1', 2), row('b', 1)]}
          pinned={[row('u1', 2), row('u2', 0)]}
          active={true}
          empty={<p>none</p>}
        />,
      );
    });
    expect(names('.mcl-pinned')).toEqual(['u1', 'u2']);
    expect(names('.mcl-scroll')).toEqual(['u1', 'u2', 'a', 'b']);
    const heads = [...host.querySelectorAll('.mcl-group-head')].map((h) => h.textContent);
    expect(heads).toEqual(['Unread 2', 'Recent']);
  });

  it('nothing unread: no block and no headings, the list as it was', () => {
    act(() => {
      root.render(
        <PreviewList rows={[row('a', 1)]} pinned={[]} active={true} empty={<p>none</p>} />,
      );
    });
    expect(host.querySelector('.mcl-pinned')).toBeNull();
    expect(host.querySelector('.mcl-group-head')).toBeNull();
  });
});

describe('a chat on another muxpad', () => {
  let host: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    asked.length = 0;
    resetPreviewCache();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });

  const peerRow = (): SearchableTab =>
    ({
      ...row('t-peer', 1_000),
      workspaceName: 'Shared',
      peerId: 'team',
      peerLabel: 'Trayo',
    }) as SearchableTab;

  it('goes to the federation route, not to a local slug that means nothing here', async () => {
    await act(async () =>
      root.render(<PreviewList rows={[peerRow()]} active={true} empty={null} />),
    );
    const link = host.querySelector('.mcl-row') as HTMLElement;
    expect(link.dataset.to).toBe('/peer/$peerId/$tabId');
    expect(JSON.parse(link.dataset.params ?? '{}')).toEqual({ peerId: 'team', tabId: 't-peer' });
  });

  it('is never asked of this server’s preview route, which knows nothing about it', async () => {
    await act(async () =>
      root.render(
        <PreviewList rows={[peerRow(), row('t-local', 1_000)]} active={true} empty={null} />,
      ),
    );
    await act(async () => {
      await new Promise((r) => setTimeout(r, 320));
    });
    expect(asked.flat()).toEqual(['t-local']);
  });

  it('names the instance it lives on, ahead of the workspace', async () => {
    await act(async () =>
      root.render(<PreviewList rows={[peerRow()]} active={true} empty={null} />),
    );
    expect(host.querySelector('.mcl-row-meta')?.textContent).toContain('Trayo · Shared');
  });
});
