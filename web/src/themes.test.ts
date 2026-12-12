import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { THEMES } from './settings';

/**
 * A THEME IS REGISTERED IN FOUR PLACES, AND THREE OF THEM FAIL SILENTLY.
 *
 * The picker reads `THEMES`. The palette lives in styles.css. The terminal
 * keeps its own map in XtermPane, because xterm.js is configured in JS and
 * cannot read a CSS variable. Miss any of the last three and the theme still
 * APPEARS in the list — it just paints the previous theme's app, or a black
 * terminal inside a cream one, and nothing anywhere says so.
 *
 * The existing sweeps (ChatChip, NavSearch, NavTree) all discover themes by
 * scraping the STYLESHEET, so a theme that is in the list and nowhere else is
 * invisible to every one of them. This file starts from the list instead.
 */
const HERE = dirname(fileURLToPath(import.meta.url));
const STYLES = readFileSync(join(HERE, 'styles.css'), 'utf8');
const XTERM = readFileSync(join(HERE, 'components', 'XtermPane.tsx'), 'utf8');
const SETTINGS_TSX = readFileSync(join(HERE, 'components', 'SettingsMenu.tsx'), 'utf8');
/** Comments stripped: prose ABOUT a declaration is not one, and both checks
 *  below are about what the sheet does rather than what it says. */
const SETTINGS_CSS = readFileSync(join(HERE, 'components', 'SettingsMenu.css'), 'utf8').replace(
  /\/\*[\s\S]*?\*\//g,
  '',
);

/** The token block for one theme — the `[data-theme="x"] { … }` rule. */
const block = (name: string): string =>
  STYLES.match(new RegExp(`\\[data-theme="${name}"\\]\\s*\\{([^}]*)\\}`))?.[1] ?? '';

/** Everything a theme must colour. A missing one inherits the theme the user
 *  was on BEFORE, which is the worst possible failure: it looks deliberate. */
const REQUIRED = [
  '--bg',
  '--bg-elev',
  '--bg-hover',
  '--bg-chrome',
  '--bg-tabbar',
  '--fg',
  '--fg-dim',
  '--fg-faint',
  '--border',
  '--border-strong',
  '--accent',
  '--accent-fg',
  '--danger',
  '--rail-surface',
  '--rail-ink',
  '--rail-ink-dim',
  '--rail-ink-faint',
  '--rail-hover',
  '--rail-border',
  '--rail-accent',
  '--rail-status-ready',
  '--rail-status-working',
  '--xterm-bg',
  '--xterm-fg',
  '--clock-base',
  '--hit-bg',
  '--hit-ink',
  '--hit-rule',
];

describe('every theme the picker offers', () => {
  it('finds the themes at all, so the sweep cannot pass vacuously', () => {
    expect(THEMES.length).toBeGreaterThanOrEqual(9);
  });

  it.each(THEMES.map((t) => t.value))('%s has a block in the stylesheet', (name) => {
    expect(block(name), `no [data-theme="${name}"] rule`).not.toBe('');
  });

  it.each(THEMES.map((t) => t.value))('%s colours everything the app reads', (name) => {
    const body = block(name);
    const missing = REQUIRED.filter((t) => !new RegExp(`${t}:`).test(body));
    expect(missing, `${name} leaves these to whatever was painted before`).toEqual([]);
  });

  it.each(THEMES.map((t) => t.value))('%s has a terminal palette', (name) => {
    // Record<Theme, …> catches this at build time; asserted anyway because a
    // palette can be present and still point at the wrong surface.
    expect(XTERM).toMatch(new RegExp(`'?${name}'?:\\s*\\{`));
  });

  it.each(THEMES.map((t) => t.value))('%s paints its terminal on its own ground', (name) => {
    // The failure this catches is a copy-pasted palette: a light theme with a
    // dark theme's background is a black hole in the middle of a cream app,
    // and nothing in the type system notices.
    const palette = XTERM.match(new RegExp(`'?${name}'?:\\s*\\{([^}]*)\\}`))?.[1] ?? '';
    const bg = palette.match(/background:\s*'(#[0-9a-f]{6})'/i)?.[1];
    expect(bg?.toLowerCase()).toBe(block(name).match(/--xterm-bg:\s*(#[0-9a-f]{6})/i)?.[1]);
  });
});

/**
 * THE PICKER SHOWS THE THEME RATHER THAN NAMING IT, and the only reason it can
 * is that the theme blocks are ATTRIBUTE selectors. A refactor to
 * `:root[data-theme=…]` would leave every tile painting the app's own colours
 * and still pass every test above.
 */
describe('the theme picker previews the real tokens', () => {
  it('the tiles carry data-theme, which is where the palette comes from', () => {
    expect(SETTINGS_TSX).toMatch(/data-theme=\{theme\}/);
  });

  it('no theme block is scoped to :root, or a tile paints the wrong palette', () => {
    for (const t of THEMES)
      expect(STYLES, `${t.value} is :root-scoped`).not.toMatch(
        new RegExp(`:root\\[data-theme="${t.value}"\\]`),
      );
  });

  it('the miniature reads the tokens, never a hex of its own', () => {
    // A hardcoded colour here is a SECOND copy of the palette, and a copy that
    // nothing updates when a theme changes.
    const mock = SETTINGS_CSS.slice(
      SETTINGS_CSS.indexOf('.theme-mock {'),
      SETTINGS_CSS.indexOf('.settings-push-actions'),
    );
    expect(mock).not.toMatch(/#[0-9a-f]{3,8}/i);
    expect(mock).toMatch(/var\(--rail-surface\)/);
    expect(mock).toMatch(/var\(--ui-font\)/);
  });

  it('is a radiogroup, not a row of buttons — arrow keys are the point', () => {
    expect(SETTINGS_TSX).toMatch(/type="radio"/);
    // The group NAME is a prop now, because the picker is mounted twice — the
    // settings dialog and the rail's switch — and two radio groups sharing one
    // name are ONE group to the browser: the checked radios fight and arrow
    // keys walk between surfaces. Default `theme`, the rail passes its own.
    expect(SETTINGS_TSX).toMatch(/name=\{group\}/);
    expect(SETTINGS_TSX).toMatch(/group = 'theme'/);
    // display:none would drop the inputs out of the group and take the arrow
    // keys with them; the hidden style must be the clip-path kind.
    const tile = SETTINGS_CSS.slice(
      SETTINGS_CSS.indexOf('.theme-tile input {'),
      SETTINGS_CSS.indexOf('.theme-tile:hover'),
    );
    expect(tile).toMatch(/clip-path/);
    expect(tile).not.toMatch(/display:\s*none/);
  });
});

/**
 * A RULE THAT MATCHES NOTHING LOOKS EXACTLY LIKE A RULE THAT WORKS.
 *
 * Three themes styled `.navtree-ws-label` — uppercase, tracking, and in one
 * case a whole rubber stamp. There is no such element: the workspace name is
 * `.navtree-ws-name > .navtree-name-text`. Nothing failed, nothing warned, and
 * the two earlier themes had shipped with the dead rule for as long as they
 * existed, because the only way to notice is to render the theme and look for
 * a thing you only half expected to see.
 *
 * So: every class a theme block names must exist in the markup.
 */
describe('theme rules point at elements that exist', () => {
  const COMPONENTS = (() => {
    const out: string[] = [];
    const walk = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.tsx?$/.test(e.name) && !/\.test\./.test(e.name))
          out.push(readFileSync(p, 'utf8'));
      }
    };
    walk(HERE);
    return out.join('\n');
  })();

  /** Every `.class` named inside a `[data-theme=…] …` selector. */
  const themed = (): { theme: string; cls: string }[] => {
    const out: { theme: string; cls: string }[] = [];
    for (const m of STYLES.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(
      /\[data-theme="([\w-]+)"\]([^{,]*)[,{]/g,
    )) {
      const [, theme, rest] = m;
      for (const c of (rest ?? '').matchAll(/\.([\w-]+)/g))
        out.push({ theme: theme as string, cls: c[1] as string });
    }
    return out;
  };

  it('finds the themed rules at all', () => {
    expect(themed().length).toBeGreaterThan(20);
  });

  it('names no class the app never renders', () => {
    const dead = [
      ...new Set(
        themed()
          .filter(({ cls }) => !COMPONENTS.includes(cls))
          .map(({ theme, cls }) => `${theme}: .${cls}`),
      ),
    ];
    expect(dead, 'these theme rules match nothing').toEqual([]);
  });
});

/**
 * THE SELECTED ROW IS THE PANE'S SURFACE, REACHING INTO THE RAIL.
 *
 * Not a highlight. `.navtree-tab-row[data-active]` takes `--bg-pane-face` and
 * `.navtree-tab-funnel` draws the two concave fillets that flare one into the
 * other, which is why the row and the pane read as one shape rather than as a
 * list item that happens to be lit.
 *
 * Two themes broke it the same way — riso with a flat pink, memphis with a
 * flat yellow — and the symptom is not the colour, it is the JOIN: the funnel
 * goes on flaring the pane's surface into a row that is no longer that
 * surface, so the edge is abrupt. Reported as "the yellow here or red in
 * another theme look good but the cut is abrupt… theoretically the active
 * colour should be the bg colour of the main view".
 *
 * A theme may paint an IMAGE over the selected row — demoscene's copper bar
 * does, and the face still shows beneath it. It may not replace the colour.
 */
describe('no theme replaces the selected row’s fill', () => {
  const bare = STYLES.replace(/\/\*[\s\S]*?\*\//g, '');
  const activeRules = [...bare.matchAll(/([^{}]*)\{([^{}]*)\}/g)]
    .map((m) => ({ sel: (m[1] ?? '').trim().replace(/\s+/g, ' '), body: m[2] ?? '' }))
    .filter(
      (r) =>
        r.sel.includes('[data-theme=') &&
        /\.navtree-tab-row\[data-active="true"\]\s*$/.test(r.sel) &&
        // The PHONE's selected row is not the pane's surface: there is no pane
        // beside the full-screen list and no funnel, so its fill is a plain
        // selection and a theme may tune it (wokintosh inverts it). The join
        // this guards exists on the desktop rail only.
        !r.sel.includes('[data-variant="sheet"]'),
    );

  it('finds the rules at all, so this cannot pass vacuously', () => {
    expect(activeRules.length).toBeGreaterThan(0);
  });

  it.each(activeRules.map((r) => [r.sel, r] as const))('%s sets no background-color', (_s, r) => {
    expect(r.body).not.toMatch(/(?:^|;)\s*background-color\s*:/);
    // `background:` shorthand sets the colour too, and resets it to
    // `transparent` even when only an image is given.
    expect(r.body).not.toMatch(/(?:^|;)\s*background\s*:/);
  });
});

/**
 * NOTHING IS PAINTED WHERE THE PANE JOINS THE RAIL.
 *
 * The selected row is the chat pane's own surface continuing into the rail,
 * with `.navtree-tab-funnel` drawing the fillets that flare one into the
 * other. A border on `.sidenav`'s right edge sits outside the padding box of
 * all of it and rules a line straight through that join.
 *
 * Two themes did it — demoscene's box-drawing wall, blueprint's drafting rule
 * — and it is structural rather than a matter of taste: the rail's right edge
 * is WHERE THE PANE JOINS IT. Reported as "remove vertical border line it
 * blocks nice flow of selected tab bg".
 */
describe('no theme walls off the rail', () => {
  const bare = STYLES.replace(/\/\*[\s\S]*?\*\//g, '');
  const railRules = [...bare.matchAll(/([^{}]*)\{([^{}]*)\}/g)]
    .map((m) => ({ sel: (m[1] ?? '').trim().replace(/\s+/g, ' '), body: m[2] ?? '' }))
    .filter((r) => r.sel.includes('[data-theme=') && /\.sidenav\s*$/.test(r.sel));

  it('no [data-theme] rule gives .sidenav a right border at all', () => {
    const offenders = railRules
      .filter((r) => /border-right\s*:|border-image\s*:|(?:^|;)\s*border\s*:/.test(r.body))
      .map((r) => r.sel);
    expect(offenders, 'these rule a line through the selection’s join').toEqual([]);
  });
});

/**
 * THE RAIL AND THE PANE ARE TWO SURFACES, AND THE EYE MUST BE ABLE TO SAY SO.
 *
 * muxpad's selected row is the pane's surface continuing into the rail. That
 * only reads as continuity if there is something to continue FROM: when the
 * rail and the pane are the same dark, the funnel bridges two halves of one
 * unbroken field and the join is invisible.
 *
 * demoscene measured 1.09:1 — effectively one surface — and was reported as
 * "not good connection of content bg to active chat bg… in general we could
 * use some bg color for content or sidebar". Both halves of that sentence are
 * this number.
 *
 * The floor is 1.25. Every theme that ships clears it with margin (the next
 * lowest is tokyo-night at 1.39), so this fails a NEW theme that forgets,
 * which is the only way it can be forgotten.
 */
describe('every theme separates the rail from the pane', () => {
  const srgb = (hex: string) => {
    const h = hex.replace('#', '');
    return [0, 2, 4].map((i) => Number.parseInt(h.slice(i, i + 2), 16));
  };
  const lum = (c: number[]) =>
    c
      .map((v) => {
        const s = v / 255;
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      })
      .reduce((a, v, i) => a + v * [0.2126, 0.7152, 0.0722][i]!, 0);
  const ratio = (a: string, b: string) => {
    const [la, lb] = [lum(srgb(a)), lum(srgb(b))];
    return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
  };

  it.each(THEMES.map((t) => t.value))('%s', (name) => {
    const body = block(name);
    const rail = /--rail-surface:\s*(#[0-9a-f]{6})/i.exec(body)?.[1];
    const pane = /--bg:\s*(#[0-9a-f]{6})/i.exec(body)?.[1];
    expect(rail, `${name} has no --rail-surface`).toBeTruthy();
    expect(pane, `${name} has no --bg`).toBeTruthy();
    expect(ratio(rail as string, pane as string)).toBeGreaterThanOrEqual(1.25);
  });
});

/**
 * A LIGHT TERMINAL NEEDS ITS OWN SIXTEEN COLOURS.
 *
 * xterm.js ships ANSI defaults tuned for a black terminal. Five light themes
 * shipped without their own and rendered those defaults on paper: yellow at
 * ~2:1 and white at ~1.1:1, so a test runner's "2 files changed" or a dimmed
 * hint was effectively invisible. Each light theme now carries a full set
 * drawn from its own palette; this holds every slot to text contrast against
 * the terminal's ground, so a new light theme cannot ship the defaults again.
 * Dark themes are exempt: the defaults were made for them.
 */
describe('every light terminal sets a legible ANSI palette', () => {
  const ANSI = [
    'black',
    'red',
    'green',
    'yellow',
    'blue',
    'magenta',
    'cyan',
    'white',
    'brightBlack',
    'brightRed',
    'brightGreen',
    'brightYellow',
    'brightBlue',
    'brightMagenta',
    'brightCyan',
    'brightWhite',
  ];
  const lum = (hex: string) =>
    [1, 3, 5]
      .map((i) => Number.parseInt(hex.slice(i, i + 2), 16) / 255)
      .map((s) => (s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4))
      .reduce((a, v, i) => a + v * [0.2126, 0.7152, 0.0722][i]!, 0);
  const ratio = (a: string, b: string) => {
    const [la, lb] = [lum(a), lum(b)];
    return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
  };
  const light = THEMES.map((t) => t.value).flatMap((name) => {
    const palette = XTERM.match(new RegExp(`'?${name}'?:\\s*\\{([^}]*)\\}`))?.[1] ?? '';
    const bg = palette.match(/background:\s*'(#[0-9a-f]{6})'/i)?.[1];
    return bg && lum(bg) > 0.5 ? [[name, palette, bg] as const] : [];
  });

  it('finds the light themes at all, so this cannot pass vacuously', () => {
    expect(light.length).toBeGreaterThanOrEqual(6);
  });

  it.each(light)('%s', (_name, palette, bg) => {
    const weak = ANSI.flatMap((k) => {
      const c = palette.match(new RegExp(`\\b${k}:\\s*'(#[0-9a-f]{6})'`, 'i'))?.[1];
      if (!c) return [`${k}: missing`];
      const r = ratio(c, bg);
      return r < 4.5 ? [`${k} ${c} ${r.toFixed(2)}:1`] : [];
    });
    expect(weak, 'these ANSI colours fall back to dark defaults or fail 4.5:1').toEqual([]);
  });
});

/**
 * THE TREE IS READ, NOT GLANCED AT — EVERY ROLE IN IT CLEARS ITS BAR, ON BOTH
 * SURFACES, IN EVERY THEME.
 *
 * "For this tree view esp on mobile but likely always give me better contrast
 * in all themes", with Slack's mobile list as the reference: names in
 * near-black at weight, section headers as black and as bold, separators doing
 * the grouping. Measured before the fix, the list leaned on --fg-dim and
 * --fg-faint for most of what it said, and four roles were under the bar
 * outright: "+ New workspace" at 1.94–3.83:1 in ten themes (accent at 70%
 * opacity, 12px), the section chevron at 2.62–2.97:1 on the phone in four,
 * and the count chip at 4.36 and 4.45:1.
 *
 * One NavTree draws two surfaces with different inks. The desktop rail is an
 * ISLAND: `.navtree[data-variant="sidebar"]` rebinds --fg/--fg-dim/--accent to
 * the theme's --rail-* values on --rail-surface. The phone list keeps the
 * app's own inks on --nt-surface. A role that reads on a deep rail can wash
 * out on the phone's flat ground and vice versa, so both are resolved here
 * from the same declarations the browser uses, and both are held.
 *
 * The bar is WCAG's: 4.5:1 for text — none of these is large text, bold
 * included, since WCAG's bold exemption starts at 14pt (18.66px) — and 3:1
 * for a glyph that carries meaning (the chevron, the status marks). The one
 * DELIBERATELY quiet role is the older-chats row: retired chats sit one rung
 * down on --fg-dim, still held to 4.5. Quiet is a rung, not a fade.
 */
describe('every theme’s tree reads, rail and phone', () => {
  const NAV = readFileSync(join(HERE, 'components', 'NavTree.css'), 'utf8').replace(
    /\/\*[\s\S]*?\*\//g,
    '',
  );
  const SHEET = STYLES.replace(/\/\*[\s\S]*?\*\//g, '');
  const MOBILE = readFileSync(join(HERE, 'components', 'MobileNav.css'), 'utf8').replace(
    /\/\*[\s\S]*?\*\//g,
    '',
  );
  // The desktop's destination rail (Home · Unread · Activity · Artifacts ·
  // Apps) sits on the rail's surface lifted by its own ink — its labels are
  // held to the same bar on THAT ground.
  const DEST = readFileSync(join(HERE, 'components', 'DestinationRail.css'), 'utf8').replace(
    /\/\*[\s\S]*?\*\//g,
    '',
  );
  // THE PAGE SURFACE: the destinations that are routes, not rail entries.
  // They sit on the PANE's ground in the pane's own ink — a third surface the
  // sweep did not have, which is how two information roles came to be inked in
  // --fg-faint (2.76–4.69:1 here) with nothing to catch it.
  const CARDS = readFileSync(join(HERE, 'pages', 'CardsView.css'), 'utf8').replace(
    /\/\*[\s\S]*?\*\//g,
    '',
  );
  const ACTIVITY = readFileSync(join(HERE, 'pages', 'ActivityView.css'), 'utf8').replace(
    /\/\*[\s\S]*?\*\//g,
    '',
  );
  const sheetOf = (css: 'mobile' | 'dest' | 'cards' | 'activity' | undefined) =>
    css === 'mobile'
      ? MOBILE
      : css === 'dest'
        ? DEST
        : css === 'cards'
          ? CARDS
          : css === 'activity'
            ? ACTIVITY
            : NAV;
  type RGBA = [number, number, number, number];
  type Ctx = Record<string, string>;

  /** Declarations of the rule whose selector LIST contains `sel` exactly. */
  const rulesFor = (css: string, sel: string): Ctx[] =>
    [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
      .filter((m) => (m[1] ?? '').split(',').some((s) => s.trim().replace(/\s+/g, ' ') === sel))
      .map((m) => {
        const out: Ctx = {};
        for (const d of (m[2] ?? '').matchAll(/([\w-]+)\s*:\s*([^;]+);/g))
          out[d[1] as string] = (d[2] as string).trim();
        return out;
      });
  const decl = (css: string, sel: string, prop: string): string | undefined =>
    rulesFor(css, sel)
      .map((r) => r[prop])
      .filter(Boolean)
      .pop();

  /** EVERY declaration of `prop` for `sel`, in source order. `decl` keeps only
   *  the last, which hides the case where a rule is deliberately overridden
   *  later — e.g. a base value plus a `display-mode: standalone` floor. */
  const occurrences = (css: string, sel: string, prop: string): string[] =>
    rulesFor(css, sel)
      .map((r) => r[prop])
      .filter((v): v is string => !!v);

  const tokens = (body: string): Ctx => {
    const out: Ctx = {};
    for (const d of body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g))
      out[d[1] as string] = (d[2] as string).trim();
    return out;
  };
  const ROOT = tokens(SHEET.match(/:root\s*\{([\s\S]*?)\n\}/)?.[1] ?? '');
  const NAVROOT = rulesFor(NAV, '.navtree').reduce((a, r) => Object.assign(a, r), {} as Ctx);

  const hex = (h: string): RGBA => {
    const x = h.slice(1);
    const f = x.length <= 4 ? [...x].map((c) => c + c).join('') : x;
    const n = (i: number) => Number.parseInt(f.slice(i, i + 2), 16);
    return [n(0), n(2), n(4), f.length === 8 ? n(6) / 255 : 1];
  };
  /** Split on top-level commas. */
  const args = (s: string) => {
    const out: string[] = [];
    let depth = 0;
    let cur = '';
    for (const c of s) {
      if (c === '(') depth++;
      if (c === ')') depth--;
      if (c === ',' && depth === 0) {
        out.push(cur.trim());
        cur = '';
      } else cur += c;
    }
    out.push(cur.trim());
    return out;
  };
  const resolve = (expr: string, ctx: Ctx, depth = 0): RGBA => {
    const e = expr.trim();
    if (depth > 30) throw new Error(`cycle at ${e}`);
    if (e === 'transparent') return [0, 0, 0, 0];
    if (e.startsWith('#')) return hex(e);
    const v = /^var\((--[\w-]+)\s*(?:,\s*(.+))?\)$/.exec(e);
    if (v) {
      const val = ctx[v[1] as string];
      if (val !== undefined) return resolve(val, ctx, depth + 1);
      if (v[2]) return resolve(v[2], ctx, depth + 1);
      throw new Error(`unset ${v[1]}`);
    }
    const m = /^color-mix\(in srgb,\s*(.+)\)$/.exec(e);
    if (m) {
      const [a, b] = args(m[1] as string).map((p) => {
        const pm = /^(.*?)\s+([\d.]+)%$/.exec(p);
        return pm ? { c: pm[1] as string, p: Number(pm[2]) / 100 } : { c: p, p: Number.NaN };
      }) as [{ c: string; p: number }, { c: string; p: number }];
      const pa = Number.isNaN(a.p) ? 1 - b.p : a.p;
      const ca = resolve(a.c, ctx, depth + 1);
      const cb = resolve(b.c, ctx, depth + 1);
      // Premultiplied, as the spec mixes.
      const al = ca[3] * pa + cb[3] * (1 - pa);
      if (al === 0) return [0, 0, 0, 0];
      const ch = (i: number) => (ca[i]! * ca[3] * pa + cb[i]! * cb[3] * (1 - pa)) / al;
      return [ch(0), ch(1), ch(2), al];
    }
    throw new Error(`cannot resolve ${e}`);
  };
  const over = (t: RGBA, u: RGBA): RGBA => [
    t[0] * t[3] + u[0] * (1 - t[3]),
    t[1] * t[3] + u[1] * (1 - t[3]),
    t[2] * t[3] + u[2] * (1 - t[3]),
    1,
  ];
  const lum = (c: RGBA) =>
    c
      .slice(0, 3)
      .map((x) => x / 255)
      .map((s) => (s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4))
      .reduce((a, x, i) => a + x * [0.2126, 0.7152, 0.0722][i]!, 0);
  const ratio = (a: RGBA, b: RGBA) => {
    const [x, y] = [lum(a), lum(b)];
    return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
  };

  const lit = (c: RGBA) =>
    `#${c
      .slice(0, 3)
      .map((n) => Math.round(n).toString(16).padStart(2, '0'))
      .join('')}${Math.round(c[3] * 255)
      .toString(16)
      .padStart(2, '0')}`;

  /** The two surfaces, as the browser builds them. */
  const surfaces = (theme: string) => {
    // Every token on <html> is substituted THERE: `--pane-ink: var(--fg)`
    // means the page's --fg even inside an island that rebinds --fg. So the
    // page's colour tokens are frozen to literals before any island sees them.
    const raw: Ctx = { ...ROOT, ...tokens(block(theme)) };
    const pane: Ctx = {};
    for (const [k, v] of Object.entries(raw)) {
      try {
        pane[k] = lit(resolve(v, raw));
      } catch {
        pane[k] = v;
      }
    }
    // The rail island: its rebinds resolve against the PANE's values (that is
    // where a custom property is substituted), then the tree's own tokens
    // resolve lazily against the island.
    const islandOf = (css: string, sel: string): Ctx => {
      const out: Ctx = { ...pane };
      for (const r of rulesFor(css, sel))
        for (const [k, v] of Object.entries(r))
          if (k.startsWith('--')) out[k] = lit(resolve(v, pane));
      return out;
    };
    const rail = islandOf(NAV, '.navtree[data-variant="sidebar"]');
    // The phone's list is the rail in another container (MobileNav.css): the
    // island is `.mobile-chat-list`, and the ground is whatever the sheet's
    // sticky surface resolves to INSIDE it.
    const phone = islandOf(MOBILE, '.mobile-chat-list');
    const sheetSurface = decl(NAV, '.navtree[data-variant="sheet"]', '--nt-surface') ?? 'var(--bg)';
    return [
      { name: 'rail', ctx: { ...rail, ...NAVROOT }, ground: resolve('var(--rail-surface)', pane) },
      { name: 'phone', ctx: { ...phone, ...NAVROOT }, ground: resolve(sheetSurface, phone) },
      // No island and no rebinds: a page is the pane, in the pane's ink.
      { name: 'page', ctx: pane, ground: resolve('var(--bg)', pane) },
    ] as const;
  };

  /** Each role: where its ink is declared (most specific last), its fill, its
   *  bar. `phone` lists the sheet-only rule that overrides the base there. */
  const ROLES: {
    role: string;
    base: string;
    phone?: string;
    fill?: string;
    /** Where the `fill` is declared, when that is not the role's own
     *  selector — a glyph inked on a pill its PARENT paints. */
    fillSel?: string;
    /** A rule whose custom properties re-point tokens for this role, and
     *  whose background-color is laid over the ground. */
    scope?: string;
    only?: 'rail' | 'phone' | 'page';
    /** Which stylesheet declares it — NavTree.css unless said. */
    css?: 'mobile' | 'dest' | 'cards' | 'activity';
    bar: number;
  }[] = [
    { role: 'section header', base: '.navtree-ws-row .navtree-name-text', bar: 4.5 },
    // A FOLDED workspace that holds the chat you are on names itself in the
    // ACCENT — on the rail that is --rail-accent, which no other text role
    // read, so nothing held it: riso's pink on ultramarine measured 2.96:1,
    // demoscene's magenta 3.82, alucard's violet 4.25.
    {
      role: 'section header (folded, holds the open chat)',
      base: '.navtree-group:not([data-expanded="true"]) > .navtree-ws-row[data-active="true"] .navtree-name-text',
      bar: 4.5,
    },
    {
      role: 'chat name (read)',
      base: '.navtree-tab-row',
      phone: '.navtree[data-variant="sheet"] .navtree-tab-row',
      bar: 4.5,
    },
    {
      role: 'chat name (unread)',
      base: '.navtree-tab-row[data-unread="true"] .navtree-name-text',
      bar: 4.5,
    },
    {
      role: 'older chat (quiet)',
      base: '.navtree-done-head ~ .navtree-tab-row:not([data-active="true"]) .navtree-name-text',
      // On the phone every row is wrapped in a swipe shell, so the older rows
      // are matched through it — and that rule is the one that inks them.
      phone: '.navtree[data-variant="sheet"] .navtree-done-head ~ .swiperow .navtree-name-text',
      bar: 4.5,
    },
    { role: 'older chats disclosure', base: '.navtree-done-head', bar: 4.5 },
    { role: 'count chip', base: '.navtree-ws-count', fill: 'background', bar: 4.5 },
    { role: 'Artifacts / Apps', base: '.navtree-foot-link', bar: 4.5 },
    { role: '+ New workspace', base: '.navtree-add', bar: 4.5 },
    { role: 'section chevron', base: '.navtree-disclosure', bar: 3 },
    { role: 'mark: ready', base: '.navtree-mark[data-state="ready"]', bar: 3 },
    { role: 'mark: blocked', base: '.navtree-mark[data-state="blocked"]', bar: 3 },
    { role: 'mark: dead', base: '.navtree-mark[data-state="dead"]', bar: 3 },
    {
      role: 'chat name (selected)',
      base: '.navtree[data-variant="sheet"] .navtree-tab-row[data-active="true"] .navtree-name-text',
      scope: '.navtree[data-variant="sheet"] .navtree-tab-row[data-active="true"]',
      only: 'phone',
      bar: 4.5,
    },
    // The phone list's own chrome, on the same island (MobileNav.css).
    // The tab bar has its own raised ground and a theme may make it an island
    // of its own (wokintosh's menu bar), so its labels are measured THERE.
    {
      role: 'tab bar label',
      base: '.mcl-tab',
      css: 'mobile',
      scope: '.mcl-tabs',
      only: 'phone',
      bar: 4.5,
    },
    {
      role: 'tab bar label (current)',
      base: '.mcl-tab[aria-current="page"]',
      css: 'mobile',
      scope: '.mcl-tabs',
      only: 'phone',
      bar: 4.5,
    },
    // THE CURRENT TAB'S GLYPH, ON THE ACCENT PILL THAT MARKS IT — "the active
    // indicator on that icon is really too subtle, we need some color there".
    // The pill is a 30% tint of the accent over the bar's own ground, which
    // is what lets the glyph keep the ink every theme already guarantees: a
    // FILLED accent pill has no ink that works everywhere (--accent-fg pairs
    // with the PAGE accent and fails in six themes; the bar's ground punched
    // out fails in riso and wokintosh, whose rail accents are pale). This is
    // the assertion that stops the tint being turned up past what the ink can
    // take — at 40% wokintosh measures 2.77:1. A meaningful glyph owes 3:1.
    {
      role: 'tab bar glyph (current)',
      base: '.mcl-tab-glyph',
      css: 'mobile',
      scope: '.mcl-tabs',
      fill: 'background',
      fillSel: '.mcl-tab[aria-current="page"] .mcl-tab-icon',
      only: 'phone',
      bar: 3,
    },
    // The header too may be its own island (wokintosh's title bar: pane ink
    // on grey), so it is measured on its own ground.
    {
      role: 'header title',
      base: '.mcl-head',
      css: 'mobile',
      scope: '.mcl-head',
      only: 'phone',
      bar: 4.5,
    },
    {
      role: 'header icons',
      base: '.mcl-head .icon-btn',
      css: 'mobile',
      scope: '.mcl-head',
      only: 'phone',
      bar: 3,
    },
    // A chat's top bar on the phone wears the list's chrome (see the island
    // test below), so its title and back arrow are measured on that ground.
    {
      role: 'chat header title',
      base: '.mobile-chat-title',
      css: 'mobile',
      scope: '.ws-tabbar:has(.mobile-chat-head)',
      only: 'phone',
      bar: 4.5,
    },
    {
      role: 'chat header back',
      base: '.mobile-chat-back',
      css: 'mobile',
      scope: '.ws-tabbar:has(.mobile-chat-head)',
      only: 'phone',
      bar: 3,
    },
    { role: 'activity: preview', base: '.mcl-row-preview', css: 'mobile', only: 'phone', bar: 4.5 },
    { role: 'activity: time', base: '.mcl-row-meta', css: 'mobile', only: 'phone', bar: 4.5 },
    {
      role: 'destination label',
      base: '.dest-rail-item',
      css: 'dest',
      scope: '.dest-rail',
      only: 'rail',
      bar: 4.5,
    },
    // ── THE DESTINATION PAGES ────────────────────────────────────────────
    // Each of these is the ONLY thing its row says about a chat, or the
    // column the page exists to be read down. Both were --fg-faint.
    {
      role: 'cards: the clock',
      base: '.cards-tile-age',
      css: 'cards',
      only: 'page',
      bar: 4.5,
    },
    {
      role: 'cards: the workspace',
      base: '.cards-tile-ws',
      css: 'cards',
      only: 'page',
      bar: 4.5,
    },
    {
      role: 'cards: the card’s own name',
      base: '.cards-tile-name',
      css: 'cards',
      only: 'page',
      bar: 4.5,
    },
    {
      role: 'activity: runs on another machine',
      base: '.activity-view .mcl-row-preview[data-elsewhere="true"]',
      css: 'activity',
      only: 'page',
      bar: 4.5,
    },
    {
      role: 'destination label (current)',
      base: '.dest-rail-item[data-current="true"]',
      css: 'dest',
      scope: '.dest-rail',
      only: 'rail',
      bar: 4.5,
    },
  ];

  /** A theme may restate a role's ink (memphis and wokintosh set the section
   *  name to --fg); the theme's rule wins over the base, as in the browser. */
  const THEME_ALIASES: Record<string, string[]> = {
    'section header': ['.navtree-ws-name .navtree-name-text', '.navtree-ws-row .navtree-name-text'],
  };
  const themed = (theme: string, role: string, base: string) => {
    for (const sel of [...(THEME_ALIASES[role] ?? []), base]) {
      const c = decl(SHEET, `[data-theme="${theme}"] ${sel}`, 'color');
      if (c) return c;
    }
    return undefined;
  };

  const cases = THEMES.flatMap((t) =>
    ROLES.flatMap((r) =>
      surfaces(t.value)
        // The PAGE is opt-in, both ways: the tree's roles need the island's
        // tokens and mean nothing on the pane, and a page role has no rail or
        // phone to be measured on. The two default surfaces are unchanged.
        .filter((s) =>
          s.name === 'page'
            ? r.only === 'page'
            : r.only !== 'page' && (!r.only || r.only === s.name),
        )
        .map((s) => [`${t.value} · ${s.name} · ${r.role}`, t.value, r, s] as const),
    ),
  );

  it('covers every theme, every surface a role belongs to, every role', () => {
    // A role with no `only` is measured on all three grounds; a scoped one
    // exactly once. Stated as arithmetic so adding a surface cannot silently
    // leave the existing roles unmeasured on it.
    const everywhere = ROLES.filter((r) => !r.only).length;
    const scoped = ROLES.length - everywhere;
    expect(cases.length).toBe(THEMES.length * (everywhere * 2 + scoped));
    // And the page surface is genuinely populated — an empty third surface
    // would satisfy the arithmetic above and measure nothing new.
    expect(ROLES.filter((r) => r.only === 'page').length).toBeGreaterThanOrEqual(4);
  });

  it.each(cases)('%s', (_n, theme, r, s) => {
    const src = sheetOf(r.css);
    const ink =
      themed(theme, r.role, r.base) ??
      (s.name === 'phone' && r.phone ? decl(NAV, r.phone, 'color') : undefined) ??
      decl(src, r.base, 'color');
    expect(ink, `${r.base} declares no colour`).toBeTruthy();
    let ctx: Ctx = s.ctx;
    let ground: RGBA = s.ground;
    if (r.scope) {
      const scoped = [
        ...rulesFor(sheetOf(r.css), r.scope),
        ...rulesFor(SHEET, `[data-theme="${theme}"] ${r.scope}`),
      ].reduce((a, x) => Object.assign(a, x), {} as Ctx);
      ctx = { ...s.ctx };
      for (const [k, v] of Object.entries(scoped))
        if (k.startsWith('--')) {
          // Only colours: a scope may also carry lengths (the tab bar's inset).
          try {
            ctx[k] = lit(resolve(v, s.ctx));
          } catch {
            ctx[k] = v;
          }
        }
      // A theme may repaint the selection (wokintosh inverts it); its rule wins.
      const wash =
        decl(SHEET, `[data-theme="${theme}"] ${r.scope}`, 'background-color') ??
        scoped['background-color'] ??
        scoped.background;
      if (wash) ground = over(resolve(wash, ctx), ground);
    }
    const fillExpr = r.fill ? decl(src, r.fillSel ?? r.base, r.fill) : undefined;
    if (fillExpr) ground = over(resolve(fillExpr, ctx), ground);
    const opacity = Number(decl(src, r.base, 'opacity') ?? 1);
    const fg = resolve(ink as string, ctx);
    const seen = over([fg[0], fg[1], fg[2], fg[3] * opacity], ground);
    const h = (c: RGBA) =>
      `#${c
        .slice(0, 3)
        .map((n) => Math.round(n).toString(16).padStart(2, '0'))
        .join('')}`;
    expect(ratio(seen, ground), `${ink} → ${h(seen)} on ${h(ground)}`).toBeGreaterThanOrEqual(
      r.bar,
    );
  });

  it('the phone’s list is the rail: same island as .sidenav, on the rail’s ground', () => {
    // "The chat list view in mobile doesn't use the green background in
    // wokintosh." It was a second island that did not exist — the list sat on
    // --bg-chrome in the pane's ink. These pin it to the rail's, rebind for
    // rebind, so a token added to one island cannot be missed in the other.
    const rebinds = (css: string, sel: string) =>
      Object.fromEntries(
        Object.entries(rulesFor(css, sel).reduce((a, r) => Object.assign(a, r), {} as Ctx)).filter(
          ([k]) => k.startsWith('--'),
        ),
      );
    const sidenav = rebinds(NAV, '.sidenav');
    expect(Object.keys(sidenav).length).toBeGreaterThanOrEqual(10);
    expect(rebinds(MOBILE, '.mobile-chat-list')).toEqual(sidenav);
    // A chat's top bar is the same chrome: "the two views feel like they use
    // completely separate palettes".
    expect(rebinds(MOBILE, '.ws-tabbar:has(.mobile-chat-head)')).toEqual(sidenav);
    expect(decl(MOBILE, '.ws-tabbar:has(.mobile-chat-head)', 'background')).toBe(
      'var(--rail-surface)',
    );
    expect(decl(MOBILE, '.mobile-chat-list', 'background')).toBe('var(--rail-surface)');
    // The phone's list DESTINATIONS (Cards, Artifacts, Apps) are lists too:
    // "show cards with sidebar colours". Same island, same ground — and the
    // page's own scroller must not paint --bg back over it.
    expect(rebinds(MOBILE, '.mobile-rail-ground')).toEqual(sidenav);
    expect(decl(MOBILE, '.mobile-rail-ground', 'background')).toBe('var(--rail-surface)');
    expect(decl(MOBILE, '.mobile-rail-ground > .hosted', 'background')).toBe('transparent');
    // …but the OBJECTS on that ground keep the page's colours, with the same
    // "leave the island" set the rail's own overlays use (.navtree-menu). A
    // card is somebody's HTML written against the page palette, and the
    // buttons in a row pair --accent-fg/--danger/--bg with the PAGE's accent
    // and surfaces: rail-recoloured, --accent-fg on --rail-accent measured
    // 1.15:1 (wokintosh) and --danger on --rail-surface 1.06:1. The rail has
    // no danger or accent-fg of its own to rebind them to.
    const menu = rebinds(NAV, '.navtree-menu');
    const paneSet = Object.fromEntries(
      Object.entries(menu).filter(([k]) => !k.startsWith('--nt-')),
    );
    expect(Object.keys(paneSet).length).toBeGreaterThanOrEqual(12);
    for (const obj of [
      '.cards-tile',
      '.cards-undo',
      '.cards-notice',
      '.hosted-row',
      '.hosted-btn',
      '.hosted-base-bad',
      '.hosted-error',
    ])
      expect(rebinds(MOBILE, `.mobile-rail-ground ${obj}`), obj).toEqual(paneSet);
    // The tab bar is the rail's RAISED surface — same family, lifted off the
    // list it sits over ("it blends with the list too much").
    expect(decl(MOBILE, '.mcl-tabs', 'background')).toBe('var(--bg-elev)');
    // The ground runs under the home indicator; the CONTENT clears the pill,
    // not the whole strip. Clearing the full ~34px inset left the labels in
    // the top half of the bar on a real phone — "bottom bar icons too high".
    // Headless browsers report an inset of 0, so only this can see it.
    expect(decl(MOBILE, '.mcl-tabs', '--mcl-inset')).toBe('env(safe-area-inset-bottom, 0px)');
    // TWO RULES NOW, and the second is the one a phone needs. Removing
    // `viewport-fit=cover` (index.html, the other half of the iOS 26 Liquid
    // Glass fix) made the insets report 0 — measured on his phone, a web view
    // 812 tall inside an 874 screen, 62px taken at the TOP and nothing at the
    // bottom — so the base formula yields 0 and the bar sits flush against an
    // edge the home indicator still crosses: "bottom bar still too clipped".
    //
    // The standalone floor was 14px — what the base formula produces at the
    // 34px inset it was tuned against — and that made the bar 68px on the
    // phone with 20px of its own ground under the labels: "the bottom bar has
    // too much of a margin at the bottom. It's too tall." It went to 8px, and
    // then to 6px with the bar's own padding made symmetric ("centre the
    // content vertically… and make it a bit less tall overall"). 6px is the
    // floor: the home-indicator pill the system draws sits about 8px up from
    // the edge, and below 6px the labels start crossing it. A browser tab
    // keeps 0 — there the page is under nothing.
    // BOTH ARMS SUBTRACT THE SAME NUMBER, and that is the assertion. `- 20`
    // was picked to yield 14px at a 34px inset and the floor was set to 14 to
    // match; the floor was then trimmed 14 → 8 → 6 and the subtraction was
    // left behind, so a phone reporting a real inset spent 14px where a phone
    // that lies spent 6. 34 - 28 = 6 puts them back in step. If a future trim
    // moves the floor, it moves this subtraction with it — which is what this
    // pair of strings is here to force.
    expect(occurrences(MOBILE, '.mcl-tabs', 'padding-bottom')).toEqual([
      'max(0px, calc(var(--mcl-inset) - 28px))',
      'max(6px, calc(var(--mcl-inset) - 28px))',
    ]);
    // AND THE TAP TARGET SURVIVED THE TRIM. Apple's floor is 44pt and the
    // bar's height came out of the tab's own padding as well as the floor, so
    // this is the assertion that stops the next trim going too far.
    const tab = rulesFor(MOBILE, '.mcl-tab').reduce((a, r) => Object.assign(a, r), {} as Ctx);
    // `Npx 0 Mpx` or the SYMMETRIC `Npx 0` — the block is centred in the tab's
    // own box now ("center content vertically"), which is the two-value form.
    const pad = /^(\d+)px 0(?: (\d+)px)?$/.exec(tab.padding ?? '');
    expect(pad, `.mcl-tab padding: ${tab.padding}`).toBeTruthy();
    const top = Number(pad?.[1]);
    const bottom = pad?.[2] === undefined ? top : Number(pad[2]);
    // 24px glyph + 2px gap + a ~14px label line, plus the padding.
    expect(top + bottom + 40).toBeGreaterThanOrEqual(44);
    expect(MOBILE).toMatch(/@media \(display-mode: standalone\)\s*\{\s*\.mcl-tabs/);
    expect(decl(NAV, '.navtree[data-variant="sheet"]', '--nt-surface')).toBe('var(--rail-surface)');
    // And the selected row turns back to the rail: the base active rule hands
    // every token to the PANE (on the desktop the row IS the pane), which on
    // the sheet's rail-coloured wash is the same mistake in reverse.
    expect(
      rebinds(NAV, '.navtree[data-variant="sheet"] .navtree-tab-row[data-active="true"]'),
    ).toEqual(sidenav);
  });

  it('read and unread are told apart by WEIGHT, not by fading the read row', () => {
    // Same ink on both — the step is 450/400 → 600. A regression that dims the
    // read row again passes the ratios above and fails here.
    expect(decl(NAV, '.navtree', '--nt-ink-read')).toBe('var(--fg)');
    expect(Number(decl(NAV, '.navtree-tab-row', 'font-weight'))).toBeLessThanOrEqual(450);
    expect(
      Number(decl(NAV, '.navtree-tab-row[data-unread="true"] .navtree-name-text', 'font-weight')),
    ).toBe(600);
  });
});

/**
 * THE SEMANTIC INKS READ ON THE SURFACES THEY ARE PAINTED ON.
 *
 * The tree sweep above resolves real rules; this one holds the TOKEN PAIRS
 * every other stylesheet leans on without saying so. `color: var(--danger)` is
 * the upload-failed line, the doc error, the red menu item; `color:
 * var(--accent)` is a link, the hosted chip, the host segment. None of those
 * components chose a background — they sit on --bg, a card on --bg-elev, a
 * hovered row on --bg-hover — so a theme that picks its danger or accent
 * against nothing ships a sub-AA error message in every one of them at once.
 * Measured before this existed: acme's danger 4.18:1 on its own cream and its
 * accent 4.42, riso's pink 4.41, acme-dark's secondary ink 4.45 on a hovered
 * row and tokyo-night's rail secondary 4.36 on the rail's hover.
 *
 * --fg-faint is deliberately ABSENT: it is the decorative rung (rules, glyphs
 * held to 3:1), and its text uses are a separate audit, not a token pair.
 */
describe('every theme’s semantic inks clear AA where they are painted', () => {
  const bare = STYLES.replace(/\/\*[\s\S]*?\*\//g, '');
  const vars = (body: string) => {
    const out: Record<string, string> = {};
    for (const d of body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g))
      out[d[1] as string] = (d[2] as string).trim();
    return out;
  };
  const ROOT = vars(bare.match(/:root\s*\{([\s\S]*?)\n\}/)?.[1] ?? '');
  const value = (tok: string, ctx: Record<string, string>, depth = 0): string => {
    const v = ctx[tok];
    if (!v || depth > 20) throw new Error(`unset ${tok}`);
    const ref = /^var\((--[\w-]+)\)$/.exec(v);
    return ref ? value(ref[1] as string, ctx, depth + 1) : v;
  };
  const lum = (hex: string) =>
    [1, 3, 5]
      .map((i) => Number.parseInt(hex.slice(i, i + 2), 16) / 255)
      .map((s) => (s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4))
      .reduce((a, v, i) => a + v * [0.2126, 0.7152, 0.0722][i]!, 0);
  const ratio = (a: string, b: string) => {
    const [x, y] = [lum(a), lum(b)];
    return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
  };

  const DANGER_HOVER_WASH =
    Number(
      /\.navtree-menu-item\.-danger:hover\s*\{[^}]*color-mix\(in srgb, var\(--danger\) ([\d.]+)%, transparent\)/.exec(
        readFileSync(join(HERE, 'components', 'NavTree.css'), 'utf8'),
      )?.[1] ?? Number.NaN,
    ) / 100;
  it('reads the red menu item’s hover wash from NavTree.css', () => {
    expect(DANGER_HOVER_WASH).toBeGreaterThan(0);
  });

  /** [ink, ground, bar, wash?]. Text is 4.5; a status mark is a glyph, 3.
   *  `wash` lays the ink itself over the ground at that strength first. */
  const PAIRS: [string, string, number, number?][] = [
    ['--fg', '--bg', 4.5],
    ['--fg-dim', '--bg', 4.5],
    ['--fg-dim', '--bg-elev', 4.5],
    ['--fg-dim', '--bg-hover', 4.5],
    ['--fg-dim', '--bg-chrome', 4.5],
    ['--fg-dim', '--bg-tabbar', 4.5],
    ['--accent', '--bg', 4.5],
    ['--accent', '--bg-pane-face', 4.5],
    ['--accent', '--bg-elev', 4.5],
    ['--accent-fg', '--accent', 4.5],
    ['--accent-fg', '--danger', 4.5],
    ['--accent-fg', '--status-working', 4.5],
    ['--danger', '--bg', 4.5],
    ['--danger', '--bg-pane-face', 4.5],
    ['--danger', '--bg-elev', 4.5],
    // The red menu item's hover is NOT --bg-hover: it washes its own ink at
    // 8% over the menu's card (NavTree.css, .navtree-menu-item.-danger:hover)
    // — a ground that moves with the very colour being measured.
    ['--danger', '--bg-elev', 4.5, DANGER_HOVER_WASH],
    ['--hit-ink', '--hit-bg', 4.5],
    ['--rail-ink-dim', '--rail-surface', 4.5],
    ['--rail-ink-dim', '--rail-hover', 4.5],
    ['--rail-accent', '--rail-surface', 4.5],
    // Hovering a folded active workspace header or "+ New workspace" paints
    // --nt-hover (6% --rail-ink over --rail-surface), which is --rail-elev.
    ['--rail-accent', '--rail-elev', 4.5],
    ['--status-ready', '--bg', 3],
    ['--status-working', '--bg', 3],
    ['--status-blocked', '--bg', 3],
    ['--status-dead', '--bg', 3],
    ['--rail-status-ready', '--rail-surface', 3],
    ['--rail-status-working', '--rail-surface', 3],
    ['--rail-status-blocked', '--rail-surface', 3],
    ['--rail-status-dead', '--rail-surface', 3],
  ];

  const mix = (a: string, b: string, p: number) =>
    `#${[1, 3, 5]
      .map((i) =>
        Math.round(
          Number.parseInt(a.slice(i, i + 2), 16) * p +
            Number.parseInt(b.slice(i, i + 2), 16) * (1 - p),
        )
          .toString(16)
          .padStart(2, '0'),
      )
      .join('')}`;

  const resolveToken = (tok: string, ctx: Record<string, string>, depth = 0): string => {
    const v = value(tok, ctx, depth);
    const cm = /^color-mix\(in srgb,\s*var\((--[\w-]+)\)\s*([\d.]+)%,\s*var\((--[\w-]+)\)\)$/.exec(
      v,
    );
    if (cm) {
      return mix(
        resolveToken(cm[1] as string, ctx, depth + 1),
        resolveToken(cm[3] as string, ctx, depth + 1),
        Number(cm[2]) / 100,
      );
    }
    return v;
  };

  const cases = THEMES.flatMap((t) =>
    PAIRS.map(
      ([ink, ground, bar, wash]) =>
        [
          `${t.value} · ${ink} on ${wash ? `${ink} ${wash * 100}% over ` : ''}${ground}`,
          t.value,
          ink,
          ground,
          bar,
          wash,
        ] as const,
    ),
  );

  it('covers every theme and every pair', () => {
    expect(cases.length).toBe(THEMES.length * PAIRS.length);
  });

  it.each(cases)('%s', (_n, theme, ink, ground, bar, wash) => {
    const ctx = { ...ROOT, ...vars(block(theme)) };
    const i = resolveToken(ink, ctx);
    let g = resolveToken(ground, ctx);
    expect(i, `${ink} is not a literal hex`).toMatch(/^#[0-9a-f]{6}$/i);
    expect(g, `${ground} is not a literal hex`).toMatch(/^#[0-9a-f]{6}$/i);
    if (wash) g = mix(i, g, wash);
    expect(ratio(i, g), `${i} on ${g}`).toBeGreaterThanOrEqual(bar);
  });
});

/**
 * THE WEIGHT LADDER BELONGS TO NavTree.css, AND NO THEME RESTATES IT.
 *
 * The rail's ladder is read < selected < unread (450 · 550 · 600), and a row
 * that is BOTH selected and unread takes the unread weight — on the rail by
 * source order (the unread rule sits below the selected one at equal
 * specificity), on the sheet by an explicit arm. A theme rule on
 * `[data-theme] .navtree-tab-row[data-active] .navtree-name-text` is one
 * attribute MORE specific than both, so whatever weight it names wins over
 * unread outright.
 *
 * riso was caught hardcoding 700 there and was "fixed" to 550 — which still
 * beat the unread arm, so a selected unread chat in riso stayed at 550 while
 * every other theme showed 600. memphis and wokintosh hardcoded 700 and were
 * never touched: in both, the chat you are on outweighed the chats that have
 * something for you. A theme may restyle the lettering; the ladder is not
 * lettering.
 */
describe('no theme restates the tree’s weight ladder', () => {
  const rules = [...STYLES.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]*)\{([^{}]*)\}/g)].map(
    (m) => ({ sel: (m[1] ?? '').trim().replace(/\s+/g, ' '), body: m[2] ?? '' }),
  );

  it('finds themed tree-row rules at all', () => {
    expect(
      rules.filter((r) => /\[data-theme=.*\.navtree-tab-row/.test(r.sel)).length,
    ).toBeGreaterThan(0);
  });

  it('no [data-theme] rule sets the weight or ink of a chat row’s name', () => {
    const offenders = rules
      .filter((r) =>
        r.sel
          .split(',')
          .some(
            (s) => /\[data-theme=/.test(s) && /\.navtree-tab-row.*\.navtree-name-text\s*$/.test(s),
          ),
      )
      .filter((r) => /(?:^|;|\s)(?:font-weight|color)\s*:/.test(r.body))
      .map((r) => r.sel);
    expect(offenders, 'these outrank the unread arm').toEqual([]);
  });
});

/**
 * NO TWO STATES ARE TOLD APART BY HUE ALONE.
 *
 * StatusMark.css's rule: the status family differs by FORM (filled · ring ·
 * glyph), and the hue is the second channel. ⌘K's result rows drew status as a
 * bare 6px dot whose only per-state declaration was its background, so
 * `ready` (green) and `blocked` (red) — the classic pair — were the same disc
 * in two colours: identical to anyone who cannot see red against green, and in
 * every theme. Each state now has its own shape there, matching the rail's
 * language: ready filled, working a ring, blocked a square, dead a bar.
 */
describe('state marks differ by more than hue', () => {
  const SEARCH = readFileSync(join(HERE, 'components', 'NavSearch.css'), 'utf8').replace(
    /\/\*[\s\S]*?\*\//g,
    '',
  );
  /** Every declaration that applies to `sel`, merged in source order. */
  const merged = (css: string, sel: string) => {
    const out: Record<string, string> = {};
    for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g))
      if ((m[1] ?? '').split(',').some((s) => s.trim() === sel))
        for (const d of (m[2] ?? '').matchAll(/([\w-]+)\s*:\s*([^;]+);/g))
          out[d[1] as string] = (d[2] as string).trim();
    return out;
  };
  /** The declarations left once every colour channel is removed. */
  const form = (decls: Record<string, string>) =>
    JSON.stringify(
      Object.entries(decls)
        .filter(
          ([k]) => !/^(color|background(-color)?|border-color|fill|stroke|animation)$/.test(k),
        )
        .map(([k, v]) => [
          k,
          v.replace(/var\(--(?:status|chat|fg)[\w-]*(?:,\s*[^)]+)?\)|currentColor/g, 'HUE'),
        ])
        .sort(),
    );

  const STATES = ['working', 'ready', 'blocked', 'dead'];
  const base = '.navsearch-row-state';

  it.each(STATES.flatMap((a, i) => STATES.slice(i + 1).map((b) => [a, b] as const)))(
    '⌘K result dot: %s vs %s',
    (a, b) => {
      const at = (s: string) =>
        form({ ...merged(SEARCH, base), ...merged(SEARCH, `${base}[data-state="${s}"]`) });
      expect(at(a), `${a} and ${b} share a shape`).not.toBe(at(b));
    },
  );

  const MACHINE_STATES = ['unknown', 'up', 'down', 'unauthorized'] as const;
  it.each(
    MACHINE_STATES.flatMap((a, i) => MACHINE_STATES.slice(i + 1).map((b) => [a, b] as const)),
  )('Settings machine dot: %s vs %s', (a, b) => {
    const at = (s: string) =>
      form({
        ...merged(SETTINGS_CSS, '.machine-dot'),
        ...(s === 'unknown'
          ? {}
          : merged(SETTINGS_CSS, `.machine[data-state="${s}"] .machine-dot`)),
      });
    expect(at(a), `${a} and ${b} share a shape`).not.toBe(at(b));
  });

  const VOICE_CSS = readFileSync(join(HERE, 'components', 'VoiceControl.css'), 'utf8').replace(
    /\/\*[\s\S]*?\*\//g,
    '',
  );
  const VOICE_STATES = ['connecting', 'listening', 'thinking', 'speaking'] as const;
  it.each(VOICE_STATES.flatMap((a, i) => VOICE_STATES.slice(i + 1).map((b) => [a, b] as const)))(
    'Voice bar dot (still / reduced motion): %s vs %s',
    (a, b) => {
      const at = (s: string) =>
        form({
          ...merged(VOICE_CSS, '.voice-dot'),
          ...merged(VOICE_CSS, `.voice-bar.-${s} .voice-dot`),
        });
      expect(at(a), `${a} and ${b} share a shape`).not.toBe(at(b));
    },
  );

  it('NavTree fallback working mark under reduced motion stays a hollow ring, not a filled disc like ready', () => {
    // Once `ready` changed from ✓ to a 10px filled disc, filling the unthemed
    // reduced-motion `working` mark turned both into identical 10px solid
    // circles distinguishable only by hue.
    const navCss = readFileSync(join(HERE, 'components', 'NavTree.css'), 'utf8').replace(
      /\/\*[\s\S]*?\*\//g,
      '',
    );
    const rmStart = navCss.indexOf('@media (prefers-reduced-motion: reduce)');
    expect(rmStart).toBeGreaterThan(-1);
    const open = navCss.indexOf('{', rmStart);
    let depth = 0;
    let end = open;
    for (let i = open; i < navCss.length; i++) {
      if (navCss[i] === '{') depth += 1;
      else if (navCss[i] === '}') {
        depth -= 1;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    const rmBody = navCss.slice(open + 1, end);
    const workingDecls = merged(rmBody, '.navtree-mark[data-state="working"]');
    expect(workingDecls.background).toBe('transparent');
  });
});

/**
 * THE --fg-faint AUDIT: DECORATION ONLY, NEVER TEXT OR FOCUS RINGS.
 *
 * --fg-faint measures 2.51–4.69:1 across the eleven themes — under WCAG AA
 * (4.5:1) for text in ten of eleven, and under WCAG 1.4.11 (3:1) for UI
 * controls and focus rings on dark themes (tokyo-night 2.51, acme-dark 2.62).
 * Raising --fg-faint itself would brighten decorative scrollbars, tracks and
 * borders; instead, every text, placeholder, interactive icon and focus-ring
 * role moved off --fg-faint, and only the audited decorative sites remain.
 */
describe('no text, placeholder, or focus ring leans on --fg-faint', () => {
  const walkCss = (dir: string, out: string[] = []): string[] => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walkCss(p, out);
      else if (e.name.endsWith('.css')) out.push(p);
    }
    return out;
  };

  // Every remaining non-rebind use of --fg-faint / --chat-faint / --d-faint /
  // --rail-ink-faint outside styles.css, explicitly justified as decoration or
  // legacy chrome. Any new CSS rule using a faint token fails here until audited.
  const DECORATIVE_ALLOWLIST = new Set([
    // Decorative empty progress-bar track (filled portion is --accent).
    'components/ChatPane.css :: .chat-session-bar :: background',
    // Decorative search loupe beside a labelled input.
    'components/CommandPalette.css :: .cmdk-field-icon :: color',
    // Achromatic worker-card dot/ring hue (its text ink is --state-ink using --chat-dim + --chat-fg).
    'components/ChatMentionPicker.css :: .chat-mention-card-state[data-state="started"] :: --state-hue',
    'components/ChatMentionPicker.css :: .chat-mention-card-state[data-state="done"] :: --state-hue',
    // Subtle border accent on hover (button already shifts background or text).
    'components/ExternalOpenToasts.css :: .external-open-toast-action:hover :: border-color',
    'components/MoveUndoToast.css :: .move-undo-toast-action:hover :: border-color',
    'components/NavSearch.css :: .navsearch-row-copy:hover :: border-color',
    // Rail island scrollbars matching the rail palette (replaces pane's inherited scrollbar-color).
    'components/NavTree.css :: .navtree[data-variant="sidebar"] :: scrollbar-color',
    'components/NavTree.css :: .sidenav :: scrollbar-color',
    'components/MobileNav.css :: .mobile-chat-list, .mobile-rail-ground :: scrollbar-color',
    'components/MobileNav.css :: .ws-tabbar:has(.mobile-chat-head) :: scrollbar-color',
    // Legacy mosaic/desktop-tab rules in pages/tab.css (left for owner cleanup).
    'pages/tab.css :: .workspace-body .mosaic-window:not([data-focused="true"]) .mosaic-window-toolbar :: color',
    'pages/tab.css :: .desktop-tab-kind :: color',
    'pages/tab.css :: .desktop-tab-close :: color',
    'pages/tab.css :: .pane-surface-trigger :: color',
    'pages/tab.css :: .pane-chrome-btn :: color',
    'pages/tab.css :: .desktop-tab .pane-web-switch-main :: color',
  ]);

  it('only explicitly audited decorative sites use any faint token', () => {
    const faintRe = /--(fg|chat|d|rail-ink|pane-ink)-faint\b/;
    const unexpected: string[] = [];
    for (const file of walkCss(HERE).sort()) {
      const rel = file.slice(HERE.length + 1).replace(/\\/g, '/');
      if (rel === 'styles.css') continue;
      const css = readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
      for (const m of css.matchAll(/([^{}@]+)\{([^{}]*)\}/g)) {
        const sel = (m[1] ?? '').trim().replace(/\s+/g, ' ');
        const body = (m[2] ?? '').trim();
        if (!faintRe.test(body)) continue;
        for (const d of body.matchAll(/([\w-]+)\s*:\s*([^;]+);/g)) {
          const prop = (d[1] ?? '').trim();
          const val = (d[2] ?? '').trim();
          if (!faintRe.test(val)) continue;
          if (/^--(fg|chat|d|rail-ink|pane-ink)-faint$/.test(prop)) continue;
          const key = `${rel} :: ${sel} :: ${prop}`;
          if (!DECORATIVE_ALLOWLIST.has(key)) unexpected.push(`${key}: ${val}`);
        }
      }
    }
    expect(unexpected, 'unaudited faint-token call sites').toEqual([]);
  });

  it('rail islands declare scrollbar-color so they do not inherit the pane’s --fg-faint', () => {
    const nav = readFileSync(join(HERE, 'components', 'NavTree.css'), 'utf8');
    const mob = readFileSync(join(HERE, 'components', 'MobileNav.css'), 'utf8');
    expect(nav).toMatch(/\.sidenav\s*\{[^}]*scrollbar-color:\s*var\(--rail-ink-faint\)/);
    expect(nav).toMatch(
      /\.navtree\[data-variant="sidebar"\]\s*\{[^}]*scrollbar-color:\s*var\(--rail-ink-faint\)/,
    );
    expect(mob).toMatch(
      /\.mobile-chat-list,\s*\.mobile-rail-ground\s*\{[^}]*scrollbar-color:\s*var\(--rail-ink-faint\)/,
    );
  });
});

/**
 * COMPONENT SURFACES, DIFFS, WASHES, FOCUS RINGS AND BADGES CLEAR AA ON EVERY THEME.
 *
 * Catches the classes of theme defect a token-pair sweep cannot see:
 *   - undefined custom properties (`--chat-fg-dim`, `--status-warn`, `--pane-bg`,
 *     `--bg-active`) falling back to dark/light-breaking literals;
 *   - hardcoded dark-only diff colours (`#7ee787`, `#ffa198`, `#3fb950`) and
 *     hardcoded `#fff` text on bright dark-theme `--accent`/`--danger` buttons;
 *   - same-hue background washes (`12–26%`) lowering contrast under their own ink;
 *   - focus rings painted in `--fg-faint` (< 3:1 on dark themes);
 *   - placeholders and audited text roles reading under 4.5:1 on their real surface.
 */
describe('component surfaces, diffs, washes, focus rings and badges clear AA on every theme', () => {
  type RGBA = [number, number, number, number];
  type Ctx = Record<string, string>;
  const SHEET = STYLES.replace(/\/\*[\s\S]*?\*\//g, '');
  const readCss = (rel: string) =>
    readFileSync(join(HERE, rel), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const declsOf = (css: string, sel: string): Ctx => {
    const out: Ctx = {};
    for (const m of css.matchAll(/([^{}@]+)\{([^{}]*)\}/g)) {
      if ((m[1] ?? '').split(',').some((s) => s.trim().replace(/\s+/g, ' ') === sel)) {
        for (const d of (m[2] ?? '').matchAll(/([\w-]+)\s*:\s*([^;]+);/g))
          out[d[1] as string] = (d[2] as string).trim();
      }
    }
    return out;
  };
  const tokens = (body: string): Ctx => {
    const out: Ctx = {};
    for (const d of body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g))
      out[d[1] as string] = (d[2] as string).trim();
    return out;
  };
  const ROOT = tokens(SHEET.match(/:root\s*\{([\s\S]*?)\n\}/)?.[1] ?? '');
  const CHAT_VARS = tokens(
    readCss('components/ChatPane.css').match(/\.chat-pane\s*\{([\s\S]*?)\n\}/)?.[1] ?? '',
  );
  const DRAWER_VARS = tokens(
    readCss('components/ChatDrawer.css').match(
      /\.chat-drawer,\s*\n?\.chat-drawer-open\s*\{([\s\S]*?)\n\}/,
    )?.[1] ?? '',
  );
  const hex = (h: string): RGBA => {
    const x = h.slice(1);
    const f = x.length <= 4 ? [...x].map((c) => c + c).join('') : x;
    const n = (i: number) => Number.parseInt(f.slice(i, i + 2), 16);
    return [n(0), n(2), n(4), f.length === 8 ? n(6) / 255 : 1];
  };
  const splitArgs = (s: string) => {
    const out: string[] = [];
    let depth = 0;
    let cur = '';
    for (const c of s) {
      if (c === '(') depth++;
      if (c === ')') depth--;
      if (c === ',' && depth === 0) {
        out.push(cur.trim());
        cur = '';
      } else cur += c;
    }
    out.push(cur.trim());
    return out;
  };
  const resolve = (expr: string, ctx: Ctx, depth = 0): RGBA => {
    const e = expr.trim();
    if (depth > 30) throw new Error(`cycle at ${e}`);
    if (e === 'transparent') return [0, 0, 0, 0];
    if (e.startsWith('#')) return hex(e);
    const rgbaM =
      /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:\s*[,/]\s*([\d.]+))?\s*\)$/.exec(e);
    if (rgbaM)
      return [
        Number(rgbaM[1]),
        Number(rgbaM[2]),
        Number(rgbaM[3]),
        rgbaM[4] !== undefined ? Number(rgbaM[4]) : 1,
      ];
    const v = /^var\((--[\w-]+)\s*(?:,\s*(.+))?\)$/.exec(e);
    if (v) {
      const val = ctx[v[1] as string];
      if (val !== undefined) return resolve(val, ctx, depth + 1);
      if (v[2]) return resolve(v[2], ctx, depth + 1);
      throw new Error(`unset ${v[1]}`);
    }
    const m = /^color-mix\(in srgb,\s*(.+)\)$/.exec(e);
    if (m) {
      const [a, b] = splitArgs(m[1] as string).map((p) => {
        const pm = /^(.*?)\s+([\d.]+)%$/.exec(p);
        if (pm) return { c: pm[1] as string, p: Number(pm[2]) / 100 };
        const vm = /^(.*?)\s+(var\([^)]+\))$/.exec(p);
        if (vm) {
          const pctStr =
            ctx[/^var\((--[\w-]+)/.exec(vm[2] as string)?.[1] ?? ''] ??
            /,\s*([\d.]+%)\)$/.exec(vm[2] as string)?.[1];
          return { c: vm[1] as string, p: Number.parseFloat(pctStr ?? '50') / 100 };
        }
        return { c: p, p: Number.NaN };
      }) as [{ c: string; p: number }, { c: string; p: number }];
      const pa = Number.isNaN(a.p) ? 1 - b.p : a.p;
      const ca = resolve(a.c, ctx, depth + 1);
      const cb = resolve(b.c, ctx, depth + 1);
      const al = ca[3] * pa + cb[3] * (1 - pa);
      if (al === 0) return [0, 0, 0, 0];
      const ch = (i: number) => (ca[i]! * ca[3] * pa + cb[i]! * cb[3] * (1 - pa)) / al;
      return [ch(0), ch(1), ch(2), al];
    }
    throw new Error(`cannot resolve ${e}`);
  };
  const over = (t: RGBA, u: RGBA): RGBA => [
    t[0] * t[3] + u[0] * (1 - t[3]),
    t[1] * t[3] + u[1] * (1 - t[3]),
    t[2] * t[3] + u[2] * (1 - t[3]),
    1,
  ];
  const lum = (c: RGBA) =>
    c
      .slice(0, 3)
      .map((x) => x / 255)
      .map((s) => (s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4))
      .reduce((a, x, i) => a + x * [0.2126, 0.7152, 0.0722][i]!, 0);
  const ratio = (a: RGBA, b: RGBA) => {
    const [x, y] = [lum(a), lum(b)];
    return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
  };
  const ctxOf = (theme: string): Ctx => ({
    ...ROOT,
    ...tokens(block(theme)),
    ...CHAT_VARS,
    ...DRAWER_VARS,
  });

  it('uses no undefined surface or ink custom properties in ActionCard, ChatDrawer, ShellPaneBody or UrlPane', () => {
    expect(readCss('components/ActionCard.css')).not.toContain('--chat-fg-dim');
    expect(readCss('components/ChatDrawer.css')).not.toMatch(/--status-warn|--warning/);
    expect(readCss('components/ShellPaneBody.css')).not.toContain('--pane-bg');
    expect(readCss('components/UrlPane.css')).not.toMatch(/--pane-bg|--bg-active/);
  });

  type Check = {
    name: string;
    file: string;
    sel: string;
    /** Base selector whose vars/background apply underneath `sel`. */
    parentSel?: string;
    /** Ground token when `sel` paints no opaque background of its own. */
    ground: string;
    /** Property to read the ink from (`color` by default; `outline` extracts last token). */
    prop?: 'color' | 'outline';
    /** Whether to composite `background` of `sel` over `ground`. */
    useBg?: boolean;
    /** Bar: 4.5 for text, 3 for focus rings / non-text indicators. */
    bar: number;
  };

  const CHECKS: Check[] = [
    // Audited placeholders & text roles moved off --fg-faint
    {
      name: 'composer placeholder',
      file: 'components/ChatDraft.css',
      sel: '.chat-draft.is-empty::before',
      ground: 'var(--bg-elev)',
      bar: 4.5,
    },
    {
      name: '⌘K placeholder',
      file: 'components/CommandPalette.css',
      sel: '.cmdk-input::placeholder',
      ground: 'var(--bg-elev)',
      bar: 4.5,
    },
    {
      name: 'mobile input placeholder',
      file: 'components/MobileInputBar.css',
      sel: '.mobile-input-editable.is-empty::before',
      ground: 'var(--bg-elev)',
      bar: 4.5,
    },
    {
      name: 'doc placeholder',
      file: 'pages/DocView.css',
      sel: '.doc-text-block::placeholder',
      ground: 'var(--bg)',
      bar: 4.5,
    },
    {
      name: 'hosted URL',
      file: 'pages/HostedView.css',
      sel: '.hosted-row-mono',
      ground: 'var(--bg-elev)',
      bar: 4.5,
    },
    {
      name: 'hosted public note',
      file: 'pages/HostedView.css',
      sel: '.hosted-section-note-public',
      ground: 'var(--bg)',
      bar: 4.5,
    },
    {
      name: 'navsearch subtitle',
      file: 'components/NavSearch.css',
      sel: '.navsearch-row-sub',
      ground: 'var(--bg-elev)',
      bar: 4.5,
    },
    {
      name: 'chat empty state',
      file: 'components/ChatPane.css',
      sel: '.chat-empty',
      ground: 'var(--bg)',
      bar: 4.5,
    },
    {
      name: 'chat thinking',
      file: 'components/ChatPane.css',
      sel: '.chat-thinking',
      ground: 'var(--bg)',
      bar: 4.5,
    },
    {
      name: 'chat diff ctx',
      file: 'components/ChatPane.css',
      sel: '.chat-diff-line.ctx',
      ground: 'var(--bg)',
      bar: 4.5,
    },
    {
      name: 'drawer term',
      file: 'components/ChatDrawer.css',
      sel: '.chat-drawer__term',
      ground: 'var(--bg-elev)',
      bar: 4.5,
    },
    {
      name: 'drawer term (soon)',
      file: 'components/ChatDrawer.css',
      sel: '.chat-drawer__term[data-state="soon"]',
      ground: 'var(--bg-elev)',
      bar: 4.5,
    },
    {
      name: 'cards archive note',
      file: 'pages/CardsView.css',
      sel: '.cards-archive-note',
      ground: 'var(--bg)',
      bar: 4.5,
    },
    {
      name: 'empty tab close button',
      file: 'pages/tab.css',
      sel: '.workspace-empty-close',
      ground: 'var(--bg)',
      bar: 4.5,
    },
    {
      name: 'shell web blocked',
      file: 'components/ShellPaneBody.css',
      sel: '.shell-pane-web-blocked',
      ground: 'var(--bg)',
      bar: 4.5,
    },
    {
      name: 'url pane empty hint',
      file: 'components/UrlPane.css',
      sel: '.url-pane-empty-hint',
      ground: 'var(--bg)',
      bar: 4.5,
    },
    // Focus rings moved off --fg-faint (owe 3:1)
    {
      name: 'external-open toast action focus',
      file: 'components/ExternalOpenToasts.css',
      sel: '.external-open-toast-action:focus-visible',
      ground: 'var(--bg-elev)',
      prop: 'outline',
      bar: 3,
    },
    {
      name: 'external-open toast dismiss focus',
      file: 'components/ExternalOpenToasts.css',
      sel: '.external-open-toast-dismiss:focus-visible',
      ground: 'var(--bg-elev)',
      prop: 'outline',
      bar: 3,
    },
    {
      name: 'move-undo toast action focus',
      file: 'components/MoveUndoToast.css',
      sel: '.move-undo-toast-action:focus-visible',
      ground: 'var(--bg-elev)',
      prop: 'outline',
      bar: 3,
    },
    {
      name: 'notice toast dismiss focus',
      file: 'components/NoticeToast.css',
      sel: '.notice-toast-dismiss:focus-visible',
      ground: 'var(--bg-elev)',
      prop: 'outline',
      bar: 3,
    },
    // Diffs & tool stats (formerly hardcoded #7ee787 / #ffa198 / #3fb950)
    {
      name: 'chat diff add',
      file: 'components/ChatPane.css',
      sel: '.chat-diff-line.add',
      ground: 'var(--bg)',
      useBg: true,
      bar: 4.5,
    },
    {
      name: 'chat diff del',
      file: 'components/ChatPane.css',
      sel: '.chat-diff-line.del',
      ground: 'var(--bg)',
      useBg: true,
      bar: 4.5,
    },
    {
      name: 'chat toolrow +N',
      file: 'components/ChatPane.css',
      sel: '.chat-toolrow-stat .add',
      ground: 'var(--bg)',
      bar: 4.5,
    },
    // Same-hue washes under their own ink
    {
      name: 'hosted chip running',
      file: 'pages/HostedView.css',
      sel: '.hosted-chip[data-state="running"]',
      ground: 'var(--bg-elev)',
      useBg: true,
      bar: 4.5,
    },
    {
      name: 'hosted chip gave_up',
      file: 'pages/HostedView.css',
      sel: '.hosted-chip[data-state="gave_up"]',
      ground: 'var(--bg-elev)',
      useBg: true,
      bar: 4.5,
    },
    {
      name: 'hosted chip public',
      file: 'pages/HostedView.css',
      sel: '.hosted-chip[data-state="public"]',
      ground: 'var(--bg-elev)',
      useBg: true,
      bar: 4.5,
    },
    {
      name: 'pane-web available',
      file: 'components/PaneWebSwitch.css',
      sel: '.pane-web-switch-main.is-available',
      ground: 'var(--bg-chrome)',
      useBg: true,
      bar: 4.5,
    },
    {
      name: 'pane-web available hover',
      file: 'components/PaneWebSwitch.css',
      sel: '.pane-web-switch-main.is-available:hover',
      ground: 'var(--bg-chrome)',
      useBg: true,
      bar: 4.5,
    },
    {
      name: 'pane-web badge',
      file: 'components/PaneWebSwitch.css',
      sel: '.pane-web-switch-badge',
      ground: 'var(--bg-elev)',
      useBg: true,
      bar: 4.5,
    },
    {
      name: 'browser modal wheel yours',
      file: 'components/BrowserModal.css',
      sel: '.browser-modal__wheel[data-yours="true"]',
      ground: 'var(--bg-elev)',
      useBg: true,
      bar: 4.5,
    },
    {
      name: 'chat host seg hover',
      file: 'components/ChatPane.css',
      sel: '.chat-status-seg.-host:hover',
      ground: 'var(--bg-elev)',
      useBg: true,
      bar: 4.5,
    },
    {
      name: 'chat session action hover',
      file: 'components/ChatPane.css',
      sel: '.chat-session-item.-action:hover:not(:disabled)',
      ground: 'var(--bg-elev)',
      useBg: true,
      bar: 4.5,
    },
    {
      name: 'chat folder nocontext',
      file: 'components/ChatPane.css',
      sel: '.chat-folder-nocontext',
      ground: 'var(--bg-elev)',
      useBg: true,
      bar: 4.5,
    },
    {
      name: 'chat convert refusal',
      file: 'components/ChatPane.css',
      sel: '.chat-convert-refusal',
      ground: 'var(--bg)',
      useBg: true,
      bar: 4.5,
    },
    {
      name: 'chat launch model pressed',
      file: 'components/ChatPane.css',
      sel: '.chat-launch-model[aria-pressed="true"]',
      ground: 'var(--bg-elev)',
      useBg: true,
      bar: 4.5,
    },
    {
      name: 'mobile input danger key',
      file: 'components/MobileInputBar.css',
      sel: '.mobile-input-key-danger',
      ground: 'var(--bg-elev)',
      bar: 4.5,
    },
    // Filled danger / accent / waiting buttons & badges (formerly hardcoded #fff)
    {
      name: 'voice bar stop button',
      file: 'components/VoiceControl.css',
      sel: '.voice-bar-stop',
      ground: 'var(--bg-elev)',
      useBg: true,
      bar: 4.5,
    },
    {
      name: 'mobile tab unread badge',
      file: 'components/MobileNav.css',
      sel: '.mcl-tab-badge',
      ground: 'var(--bg-elev)',
      useBg: true,
      bar: 4.5,
    },
    {
      name: 'rail unread count badge',
      file: 'components/RailViews.css',
      sel: '.navtree .navtree-ws-count.rail-ws-unread',
      ground: 'var(--rail-surface)',
      useBg: true,
      bar: 4.5,
    },
    {
      name: 'browser card waiting action',
      file: 'components/BrowserCard.css',
      sel: '.browser-card--waiting .browser-card__action',
      parentSel: '.browser-card',
      ground: 'var(--bg-chrome)',
      useBg: true,
      bar: 4.5,
    },
    // ActionCard states (formerly hardcoded pastels)
    {
      name: 'action card detail',
      file: 'components/ActionCard.css',
      sel: '.action-card__detail',
      parentSel: '.action-card',
      ground: 'var(--bg-chrome)',
      bar: 4.5,
    },
  ];

  const sheetCache = new Map<string, string>();
  const getSheet = (file: string) => {
    let s = sheetCache.get(file);
    if (s === undefined) {
      s = readCss(file);
      sheetCache.set(file, s);
    }
    return s;
  };

  it.each(
    THEMES.flatMap((t) => CHECKS.map((c) => [`${t.value} · ${c.name}`, t.value, c] as const)),
  )('%s', (_label, theme, c) => {
    const css = getSheet(c.file);
    const rule = declsOf(css, c.sel);
    const parent = c.parentSel ? declsOf(css, c.parentSel) : {};
    const ctx: Ctx = { ...ctxOf(theme) };
    for (const [k, v] of Object.entries(parent)) if (k.startsWith('--')) ctx[k] = v;
    for (const [k, v] of Object.entries(rule)) if (k.startsWith('--')) ctx[k] = v;
    let ground = resolve(c.ground, ctx);
    if (c.useBg) {
      const bgExpr = rule.background ?? rule['background-color'];
      expect(bgExpr, `${c.sel} declares no background`).toBeTruthy();
      ground = over(resolve(bgExpr as string, ctx), ground);
    }
    let inkExpr: string | undefined;
    if (c.prop === 'outline') {
      const out = rule.outline ?? '';
      inkExpr = out.replace(/^\S+\s+\S+\s+/, '').trim();
    } else {
      inkExpr = rule.color;
    }
    expect(inkExpr, `${c.sel} declares no ${c.prop ?? 'color'}`).toBeTruthy();
    const fg = resolve(inkExpr as string, ctx);
    const opacity = Number(rule.opacity ?? 1);
    const seen = over([fg[0], fg[1], fg[2], fg[3] * opacity], ground);
    expect(ratio(seen, ground), `${inkExpr} on ${c.ground}`).toBeGreaterThanOrEqual(c.bar);
  });

  it.each(
    THEMES.flatMap((t) =>
      (['sent', 'pending', 'declined', 'failed'] as const).map(
        (st) => [`${t.value} · action-card state ${st}`, t.value, st] as const,
      ),
    ),
  )('%s clears 4.5:1', (_label, theme, st) => {
    const css = getSheet('components/ActionCard.css');
    const base = declsOf(css, '.action-card');
    const state = st === 'sent' ? {} : declsOf(css, `.action-card[data-state="${st}"]`);
    const label = declsOf(css, '.action-card__state');
    const ctx: Ctx = { ...ctxOf(theme) };
    for (const [k, v] of Object.entries({ ...base, ...state })) if (k.startsWith('--')) ctx[k] = v;
    let ground = resolve('var(--chat-panel)', ctx);
    if (state.background) ground = over(resolve(state.background, ctx), ground);
    const ink = resolve(label.color as string, ctx);
    expect(ratio(ink, ground)).toBeGreaterThanOrEqual(4.5);
  });

  it.each(
    THEMES.flatMap((t) =>
      (['note', 'started', 'done', 'delivered', 'awaiting', 'failed'] as const).map(
        (st) => [`${t.value} · mention-card state ${st}`, t.value, st] as const,
      ),
    ),
  )('%s clears 4.5:1', (_label, theme, st) => {
    const css = getSheet('components/ChatMentionPicker.css');
    const base = declsOf(css, '.chat-mention-card-state');
    const state = declsOf(css, `.chat-mention-card-state[data-state="${st}"]`);
    const ctx: Ctx = { ...ctxOf(theme) };
    for (const [k, v] of Object.entries({ ...base, ...state })) if (k.startsWith('--')) ctx[k] = v;
    const elev = resolve('var(--chat-elev)', ctx);
    const plate = over(resolve(ctx['--state-plate'] as string, ctx), elev);
    const ink = resolve(ctx['--state-ink'] as string, ctx);
    expect(ratio(ink, plate)).toBeGreaterThanOrEqual(4.5);
  });
});
