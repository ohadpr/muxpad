import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getPushState } from '../lib/push';
import { SettingsMenu } from './SettingsMenu';
vi.mock('../lib/push', () => ({
  getPushState: vi.fn().mockResolvedValue('unsupported'),
  enablePush: vi.fn(),
  disablePush: vi.fn(),
  sendTestPush: vi.fn(),
}));
vi.mock('../settings', () => ({
  // The picker asks the same question the painter does — the chat's theme if
  // it has one, the device default otherwise. Mocked as the identity on the
  // device default, which is what these tests set up.
  themeInForce: (s: { theme: string }) => s.theme,
  getChatTheme: () => null,
  setChatTheme: vi.fn(),
  useSettings: () => ({ theme: 'system' }),
  updateSettings: vi.fn(),
  THEME_CHOICES: [
    { value: 'system', label: 'System' },
    { value: 'demoscene', label: 'Demoscene' },
  ],
  SYSTEM_PAIR: { light: 'alucard', dark: 'dracula' },
}));
let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.mocked(getPushState).mockResolvedValue('unsupported');
  // jsdom does not implement the native dialog's top layer or focus algorithm.
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
    configurable: true,
    value: function (this: HTMLDialogElement) {
      this.setAttribute('open', '');
      this.querySelector<HTMLButtonElement>('button')?.focus();
    },
  });
  Object.defineProperty(HTMLDialogElement.prototype, 'close', {
    configurable: true,
    value: function (this: HTMLDialogElement) {
      this.removeAttribute('open');
    },
  });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});
const click = async (text: string) => {
  const button = [...document.querySelectorAll('button')].find(
    (b) => b.textContent === text || b.getAttribute('aria-label') === text,
  );
  expect(button, text).toBeTruthy();
  await act(async () => button!.click());
};
const visible = () =>
  [...document.querySelectorAll<HTMLElement>('section')]
    .filter((e) => !e.hidden)
    .map((e) => e.textContent)
    .join(' ') + (document.querySelector('[role=alert]')?.textContent ?? '');
async function open() {
  await act(async () => root.render(<SettingsMenu />));
  await click('Settings');
}
it('opens a named modal, navigates sections, cancels with Escape and restores focus and scrolling', async () => {
  document.body.style.overflow = 'auto';
  await open();
  const dialog = document.querySelector('dialog')!;
  expect(dialog.open).toBe(true);
  expect(dialog.getAttribute('aria-labelledby')).toBe('settings-title');
  expect(dialog.contains(document.activeElement)).toBe(true);
  expect(document.body.style.overflow).toBe('hidden');
  await click('Theme');
  expect(visible()).toContain('Theme');
  expect(document.querySelector('#font-size')).toBeNull();
  await act(async () => dialog.dispatchEvent(new Event('cancel', { cancelable: true })));
  expect(document.querySelector('dialog')?.open).toBe(false);
  expect(document.activeElement?.getAttribute('aria-label')).toBe('Settings');
  expect(document.body.style.overflow).toBe('auto');
  await click('Settings');
  await click('Close settings');
  expect(document.querySelector('dialog')?.open).toBe(false);
});
it('keeps its close control outside every scrolling settings panel', async () => {
  await open();
  const dialog = document.querySelector('dialog')!;
  const close = dialog.querySelector<HTMLButtonElement>('[aria-label="Close settings"]')!;
  expect(close.closest('.settings-chrome')?.parentElement).toBe(dialog);
  expect(close.closest('.settings-body')).toBeNull();
  await click('Machines');
  await click('Close settings');
  expect(dialog.open).toBe(false);
});

describe('settings can be dismissed by a thumb', () => {
  const CSS = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), 'SettingsMenu.css'),
    'utf8',
  );
  const touchArm = (() => {
    const i = CSS.indexOf('@media (max-width: 700px), (pointer: coarse)');
    return i === -1 ? '' : CSS.slice(i, CSS.length);
  })();

  it('asks about the INPUT, not just the width', () => {
    // The foldable is the case width gets wrong, in both directions.
    expect(CSS).toMatch(/@media \(max-width: 700px\), \(pointer: coarse\)/);
  });

  it('gives the close control a word and a real target on touch', () => {
    expect(touchArm).toMatch(/\.settings-close-word\s*\{[^}]*display:\s*block/);
    expect(touchArm).toMatch(/\.settings-close-x\s*\{[^}]*display:\s*none/);
    // 44px is the floor every other touch target in this file already uses.
    expect(touchArm).toMatch(/height:\s*44px/);
  });

  it('clears the status bar by never REACHING it', () => {
    // index.html ships viewport-fit=cover + a black-translucent status bar, so
    // the top ~59px of a FULL-SCREEN dialog is under the clock and the
    // battery — which is what this dialog was when the inset was added, and
    // why the close control rendered beneath the battery icon.
    //
    // It is a bottom sheet now, so the rule changed and the inset outlived
    // it: `safe-area-inset-top` is a property of the VIEWPORT, not of the
    // element, so a box sitting two thirds of the way down the screen was
    // still handed the full status-bar height as padding. The title sat in a
    // band of nothing under the grab handle — reported as the modal looking
    // broken on mobile.
    //
    // So the invariant moved to where it belongs: the sheet's HEIGHT cannot
    // extend into the inset. Asserted as the cap rather than as the padding,
    // because the cap is the thing that is actually true.
    expect(touchArm).toMatch(/max-height:\s*calc\(100dvh - env\(safe-area-inset-top/);
    // …and the chrome has no top inset to re-introduce it. COMMENTS STRIPPED
    // FIRST: the note explaining why the inset is gone contains the words
    // `safe-area-inset-top`, so a negative match over the raw text finds the
    // explanation and fails. That is the fourth time a comment in this
    // project has matched one of its own negative assertions.
    const flat = touchArm.replace(/\/\*[\s\S]*?\*\//g, '');
    const chrome = /\.settings-chrome\s*\{[^}]*position:\s*sticky[^}]*\}/.exec(flat)?.[0] ?? '';
    expect(chrome).toMatch(/padding-top:\s*16px/);
    expect(chrome).not.toMatch(/safe-area-inset-top/);
  });

  it('SCROLLS the section tabs rather than squeezing them', () => {
    // `flex: 1` split ~354px between four tabs, so each got ~88px — and
    // "Notifications" needs ~95px at the touch font size. One label wrapped
    // to two lines while the other three did not, which makes a centred row
    // of tabs ragged at the one place the eye starts, and is most of why the
    // sheet looked misaligned.
    //
    // Not fixable by tuning: the labels are what they are, and a fifth
    // section would break whatever number was chosen.
    const flat = touchArm.replace(/\/\*[\s\S]*?\*\//g, '');
    const nav = /\.settings-sidebar nav\s*\{[^}]*\}/.exec(flat)?.[0] ?? '';
    expect(nav).toMatch(/overflow-x:\s*auto/);
    expect(nav).toMatch(/flex-wrap:\s*nowrap/);
    const btn = /\.settings-sidebar nav button\s*\{[^}]*\}/.exec(flat)?.[0] ?? '';
    expect(btn).toMatch(/flex:\s*0 0 auto/);
    expect(btn).toMatch(/white-space:\s*nowrap/);
  });

  it('insets the edges a bottom sheet can actually touch', () => {
    // Unfolded, a foldable is landscape and the cut-out moves to a SIDE, so
    // left/right are the ones that matter; bottom is the home indicator. TOP
    // is not one of them — see the test above for why keeping it there was
    // the bug rather than the belt.
    expect(touchArm).toMatch(/safe-area-inset-left/);
    expect(touchArm).toMatch(/safe-area-inset-right/);
    expect(touchArm).toMatch(/safe-area-inset-bottom/);
  });

  it('keeps the close pinned, so it cannot scroll out of reach', () => {
    expect(touchArm).toMatch(/\.settings-chrome\s*\{[^}]*position:\s*sticky/);
  });

  it('the word is hidden for pointer devices, which keep the glyph', () => {
    const before = CSS.slice(0, CSS.indexOf('@media (max-width: 700px), (pointer: coarse)'));
    expect(before).toMatch(/\.settings-close-word\s*\{\s*display:\s*none/);
  });

  it('renders both labels in one control, with one accessible name', () => {
    const tsx = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), 'SettingsMenu.tsx'),
      'utf8',
    );
    expect(tsx).toMatch(/aria-label="Close settings"/);
    expect(tsx).toMatch(/settings-close-word[\s\S]{0,80}Done/);
    // Both spans are decorative: the button already has its name.
    expect(tsx).toMatch(/className="settings-close-word" aria-hidden="true"/);
    expect(tsx).toMatch(/className="settings-close-x" aria-hidden="true"/);
  });
});

it('keeps notifications in their own section, not under the theme grid', async () => {
  // THE PROXIMITY WAS THE BUG. A lone "Enable" six pixels under a grid of
  // theme tiles is a button a reader attaches to the thing above it, whatever
  // the label beside it says. It is not a General setting either: General is
  // what the app LOOKS like, and this is a permission a browser grants to a
  // device.
  await open();
  const theme = document.querySelector('section[aria-label="Theme"]');
  expect(theme?.textContent).toContain('Theme');
  expect(theme?.textContent).not.toContain('Notifications');

  const notifications = document.querySelector('[aria-label="Notification settings"]');
  expect(notifications).not.toBeNull();
  expect(notifications?.textContent).toContain('Notifications');
  // …and the section says what granting it actually gets you, which the row
  // had no room for.
  expect(notifications?.querySelector('.settings-blurb')?.textContent ?? '').toMatch(/phone/i);
});

/**
 * ONE HEIGHT, FOR EVERY SECTION.
 *
 * The dialog used to size to its content — right when it had two sections and
 * one was a theme grid, wrong at three: the box jumped on every tab change
 * and the thing you had just clicked moved out from under the pointer. "Keep
 * settings modal fixed height, don't change height per tab."
 */
describe('the settings dialog does not resize under you', () => {
  const CSS = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), 'SettingsMenu.css'),
    'utf8',
  );

  it('is one height whatever section is showing', () => {
    // It used to size to its content — right when the dialog had two sections
    // and one was a theme grid, wrong at three: the box jumped on every tab
    // change and the thing you had just clicked moved out from under the
    // pointer. "Keep settings modal fixed height, don't change height per tab."
    //
    // A dialog that resizes under you is worse than one with space in it: the
    // empty room costs a glance, the movement costs your place.
    const flat = CSS.replace(/\/\*[\s\S]*?\*\//g, '');
    const dialog = flat.slice(flat.indexOf('.settings-dialog {'));
    const rule = dialog.slice(0, dialog.indexOf('}'));
    expect(rule).not.toMatch(/height:\s*(fit-content|auto)/);
    expect(rule).toMatch(/height:\s*min\(\d+px,/);
    // …and the layout fills it rather than shrinking to the section, which is
    // what made the height follow the content in the first place.
    const layout = flat.slice(flat.indexOf('.settings-layout {'));
    expect(layout.slice(0, layout.indexOf('}'))).toMatch(/flex:\s*1 1 auto/);
    // The body is what scrolls when a section is longer than the box.
    const body = flat.slice(flat.indexOf('.settings-body {'));
    expect(body.slice(0, body.indexOf('}'))).toMatch(/overflow-y:\s*auto/);
  });

  it('fixes the phone sheet too, where a resize moves the row under the thumb', () => {
    const flat = CSS.replace(/\/\*[\s\S]*?\*\//g, '');
    const arm = flat.slice(flat.indexOf('@media (max-width: 700px)'));
    const dialog = arm.slice(arm.indexOf('.settings-dialog {'));
    expect(dialog.slice(0, dialog.indexOf('}'))).toMatch(/height:\s*\d+dvh/);
  });
});

/**
 * A FAILED THEME WRITE UNDOES ITSELF, LOUDLY.
 *
 * An early version swallowed the error, so a server that could not store the
 * value produced the worst possible shape: the window repainted, the next
 * answer carried the old value, and the theme snapped back with no
 * explanation. "Tried to change the theme and it just didn't work, flickered
 * and returned to the theme it was on."
 *
 * The write is still optimistic — a theme that waited for a round trip feels
 * like a toggle that sticks — so the revert is what keeps that honest.
 */
it('reverts and says so when the theme cannot be stored', async () => {
  const src = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), 'SettingsMenu.tsx'),
    'utf8',
  );
  // The optimistic write captures what it is replacing…
  expect(src).toMatch(/const before = getServerTheme\(\)/);
  // …and puts it back on failure.
  expect(src).toMatch(/\.catch\(\(err\) => \{[\s\S]{0,320}setServerTheme\(before\)/);
  // …and never swallows it.
  expect(src).not.toMatch(/setPref\([^)]*\)\.catch\(\(\) => \{\}\)/);
  // The note names something a user can act on.
  expect(src).toMatch(/restart muxpad and try again/i);
});

/**
 * ONE THEME, AND NO SECOND PLACE TO PUT ONE.
 *
 * The picker wrote the CHAT's theme for a while, and the window repainted on
 * every tab switch because a theme defines the rail's palette too. The pick is
 * an install setting now — stored server-side and pushed to every open window
 * — so the thing to guard is that this component never grows a per-chat write
 * again.
 */
it('writes the install’s theme, never a chat row', async () => {
  const src = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), 'SettingsMenu.tsx'),
    'utf8',
  );
  expect(src).toMatch(/api\.setPref\('theme', value\)/);
  expect(src).not.toMatch(/patchTabRow/);
  expect(src).not.toMatch(/patchTab\(/);
});

/**
 * ── THE SECTION THE MERGE DELETED WITHOUT DELETING ANYTHING ─────────────
 *
 * `SlackPasskeySettings` is where the owner enrols his passkey, runs Slack
 * setup, and — the one that matters when something has gone wrong — REVOKES a
 * timed grant. The merge removed its only mount. The component was untouched,
 * its server routes were untouched, its own tests passed: there was simply no
 * longer anything that rendered it, so a fresh personal install had no way to
 * enrol and an owner with a live grant had no way to take it back.
 *
 * Nothing could have caught that except asking whether the thing is ON the
 * screen, which is what this does.
 */
describe('the owner’s Integrations section', () => {
  const sections = () =>
    [...document.querySelectorAll('.settings-sidebar button')].map((b) =>
      (b.textContent ?? '').trim(),
    );

  it('is offered on a personal install', async () => {
    await open();
    expect(sections()).toContain('Integrations');
  });

  it('is NOT offered on a team server — no passkey, no broker, nothing to set up', async () => {
    document.documentElement.dataset.team = '1';
    try {
      await open();
      expect(sections()).not.toContain('Integrations');
    } finally {
      document.documentElement.removeAttribute('data-team');
    }
  });
});

describe('Installation', () => {
  const sections = () =>
    [...document.querySelectorAll('.settings-sidebar button')].map((b) =>
      (b.textContent ?? '').trim(),
    );

  it('is offered on a personal install — the owner configures it', async () => {
    await open();
    expect(sections()).toContain('Installation');
  });

  it('is NOT offered to a team member (the server refuses them too)', async () => {
    document.documentElement.dataset.team = '1';
    try {
      await open();
      expect(sections()).not.toContain('Installation');
    } finally {
      document.documentElement.removeAttribute('data-team');
    }
  });
});

/**
 * NO "GENERAL" THAT IS ONLY THEMES.
 *
 * General held the account line and Claude subscriptions — both team-only,
 * both empty on a personal install — and the theme grid. So a personal
 * install showed a section called General with nothing in it but themes.
 * Theme is its own section; Account exists only where there is one.
 */
describe('the sections are named for what is in them', () => {
  const navLabels = () =>
    [...document.querySelectorAll('.settings-sidebar nav button')].map((b) => b.textContent);

  it('a personal install opens on Theme and has no General and no Account', async () => {
    await open();
    expect(navLabels()[0]).toBe('Theme');
    expect(navLabels()).not.toContain('General');
    expect(navLabels()).not.toContain('Account');
    expect(document.querySelector('section[aria-label="Account"]')).toBeNull();
    const current = document.querySelector('.settings-sidebar nav button[aria-current]');
    expect(current?.textContent).toBe('Theme');
    expect(visible()).toContain('Theme');
  });

  it('a team install opens on Account, with Theme beside it', async () => {
    document.documentElement.dataset.team = '1';
    try {
      await open();
      expect(navLabels().slice(0, 2)).toEqual(['Account', 'Theme']);
      expect(navLabels()).not.toContain('General');
      expect(document.querySelector<HTMLElement>('section[aria-label="Account"]')?.hidden).toBe(
        false,
      );
    } finally {
      delete document.documentElement.dataset.team;
    }
  });
});

/**
 * HOVER AND SELECTED ARE DIFFERENT STATES, AND HOVER MUST NOT ERASE SELECTED.
 *
 * The dialog-wide `.settings-dialog button:hover:not(:disabled)` was (0,3,1)
 * and outranked the nav's `button[aria-current]` (0,2,2): pointing at the
 * section you were on repainted it with the sidebar's own colour and the
 * selection vanished. These hold the layering that fixed it.
 */
describe('the settings nav keeps its selection under the pointer', () => {
  const CSS = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), 'SettingsMenu.css'),
    'utf8',
  ).replace(/\/\*[\s\S]*?\*\//g, '');
  const rule = (selector: string) => {
    const at = CSS.indexOf(`${selector} {`);
    expect(at, selector).toBeGreaterThanOrEqual(0);
    return CSS.slice(at, CSS.indexOf('}', at));
  };

  it('the dialog-wide button hover weighs no more than the base button rule', () => {
    // `:where()` zeroes the pseudo-classes: (0,1,1), the same as
    // `.settings-dialog button`. Any rule that styles a button by class or
    // context outranks it — which is what stops it painting over them.
    expect(CSS).toContain('.settings-dialog button:where(:hover:not(:disabled)) {');
    expect(CSS).not.toMatch(/\.settings-dialog button:hover/);
  });

  it('has a distinct hover, a selected, and a selected-while-hovered step', () => {
    const hover = rule('.settings-sidebar nav button:hover');
    const current = rule('.settings-sidebar nav button[aria-current]');
    const both = rule('.settings-sidebar nav button[aria-current]:hover');
    const pct = (r: string) => Number(/var\(--fg\) (\d+)%/.exec(r)?.[1]);
    // Hover is lighter than selected, and hovering the selected one goes
    // DEEPER, never back to a plain hover.
    expect(pct(hover)).toBeLessThan(pct(current));
    expect(pct(both)).toBeGreaterThan(pct(current));
    expect(current).toMatch(/font-weight: 600/);
    // Declared AFTER the selected rule, so it is the one that applies when
    // both match (they are the same weight otherwise).
    expect(CSS.indexOf(both)).toBeGreaterThan(CSS.indexOf(current));
  });
});

/**
 * THE RAIL'S THEME POPOVER IS NOT CLIPPED BY THE RAIL.
 *
 * `.dest-rail` is a 68px scroll container; an absolutely positioned 272px
 * popover inside it was cut at the rail's edge ("theme switcher cropped").
 */
describe('the theme popover escapes the rail', () => {
  const CSS = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), 'SettingsMenu.css'),
    'utf8',
  );
  it('is fixed, at a fixed width', () => {
    const at = CSS.indexOf('.themeswitch-pop {');
    const body = CSS.slice(at, CSS.indexOf('}', at));
    expect(body).toMatch(/position: fixed;/);
    // `100%` of a fixed box is the viewport.
    expect(body).not.toMatch(/width:[^;]*100%/);
  });
});
