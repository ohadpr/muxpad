import type { PaneStatus, Workspace } from '@muxpad/shared';
import { useEffect } from 'react';
import { isTeamShell } from './lib/team';

const FAVICON = '/favicon.svg';

/**
 * ── ONE INDICATOR, IN THE FAVICON, AND NOT A SUBTLE ONE ─────────────────
 *
 * Asked for, then corrected twice. First: "make our favicon or title indicate
 * 'working'". Then: "all tabs have full circles … we likely want animation".
 * Then, on the version that did both: "this dot matrix working indicator is
 * too subtle. also i don't want duplicate indicators both in favicon and in
 * tab title. the one in the favicon is also way too subtle and tiny."
 *
 * All three notes land in the same place, so this version is blunt:
 *
 *   · ONE surface — the favicon, not the title. A browser tab is cut from the
 *     right as the strip fills, and a narrow tab eventually shows nothing but
 *     the icon, so the icon is the only part guaranteed to survive. The title
 *     is back to plain words.
 *   · THE WHOLE ICON, not a badge on it. A 7px-stroke arc across the full
 *     32px box reads at 16px on a dark strip and a light one. The badge it
 *     replaces was about a seventh of the glyph, which is what "tiny" meant.
 *     While a chat is working you do not need the mark to tell you it is
 *     muxpad — the words beside it say so.
 *   · ONLY THE TAB THAT IS WORKING. Work running elsewhere draws the ordinary
 *     icon. Every muxpad tab wearing the same mark was the first complaint,
 *     and a quieter second state for "somewhere else" is still a second state
 *     on every tab.
 *
 * Attention keeps an icon of its own — a filled red disc with an exclamation,
 * not a dot in a corner — and still outranks working, because a chat can be
 * both and the ask is the one worth interrupting for. It does NOT animate:
 * motion means "running", stillness means "waiting for you". That is the
 * whole vocabulary, and it is two states rather than four.
 */
export type WindowActivity = 'attention' | 'working-here' | 'working-elsewhere' | 'idle';

/** Positions in one cycle. Twelve is four steps per box — see markFrameSvg —
 *  and costs nothing, because the frames are built rather than shipped. */
export const FAVICON_SPIN_FRAMES = 12;

/** How fast it turns. Chrome throttles a BACKGROUND tab's timers to about
 *  1 Hz, and a background tab is the whole point — so this is a ceiling, not
 *  a promise, and the slow case still visibly moves. */
export const SPIN_MS = 120;

/**
 * Marks this module used to put in front of document.title, kept only so the
 * stripper still recognises them. A browser tab open across a deploy hands
 * back the title it captured on mount, and an unknown mark is never removed —
 * only pushed one place right, forever.
 */
const RETIRED_MARKS = [
  '! ',
  '○ ',
  '● ',
  '◐ ',
  '◓ ',
  '◑ ',
  '◒ ',
  '⠋ ',
  '⠙ ',
  '⠹ ',
  '⠸ ',
  '⠼ ',
  '⠴ ',
  '⠦ ',
  '⠧ ',
  '⠇ ',
  '⠏ ',
];

const SVG_HEAD = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">';

/** The muxpad mark, in the order the amber travels: the tall left panel, then
 *  the top-right box, then the bottom-right one. `[x, y, w, h]`. */
const MARK_BOXES: ReadonlyArray<readonly [number, number, number, number]> = [
  [2, 2, 14, 28],
  [18, 2, 12, 13],
  [18, 17, 12, 13],
];
const SLATE = '#334155';
const AMBER = '#f59e0b';
/**
 * ── AND A TEAM SERVER WEARS ITS OWN MARK ────────────────────────────────
 *
 * The team shell ships a green favicon pair; these icons are BUILT, so the
 * brand is two colours rather than two more files. The shapes are identical
 * on purpose: the animation means the same thing on either install, and a
 * person who uses both should not have to learn it twice.
 */
const TEAM_SLATE = '#134e4a';
const TEAM_AMBER = '#10b981';

function brand(): { dim: string; lit: string } {
  return isTeamShell() ? { dim: TEAM_SLATE, lit: TEAM_AMBER } : { dim: SLATE, lit: AMBER };
}

/**
 * THE WORKING ICON IS THE LOGO ITSELF.
 *
 * The owner's idea, verbatim: "make the indicator be the muxpad logo but the
 * animation is like each box in the logo gets the orange color in different
 * frame. that's only 3 frames so try to come up with something even better."
 *
 * Three boxes is three frames, and three frames is a strobe. So the amber
 * POURS: box `i` fills from its bottom edge while box `i-1` drains from the
 * same edge, which turns one step into four and the cycle into twelve.
 *
 * It pours rather than CROSS-FADES on purpose. Interpolating slate→amber per
 * box is the obvious way to add frames and it is the wrong one: sRGB between
 * those two runs through brown, so every intermediate frame is a muddy smear
 * and the icon looks dirty rather than busy. A moving fill boundary keeps
 * every pixel either slate or amber, at any frame count.
 *
 * And it never goes dark. At every phase the amber leaving one box equals the
 * amber entering the next, so the quantity on screen is constant — a loop with
 * an empty frame reads as "it stopped", which is the one thing this must never
 * say while a turn is running.
 */
function markFrameSvg(frame: number): string {
  const { dim, lit } = brand();
  const phase = frame / FAVICON_SPIN_FRAMES;
  const step = phase * MARK_BOXES.length;
  const filling = Math.floor(step);
  const t = step - filling;
  const draining = (filling + MARK_BOXES.length - 1) % MARK_BOXES.length;
  let out = SVG_HEAD;
  // Every box in slate first, so a partial fill has something to sit in.
  for (const [x, y, w, h] of MARK_BOXES) {
    out += `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="3" fill="${dim}"/>`;
  }
  MARK_BOXES.forEach(([x, y, w, h], i) => {
    const amount = i === filling ? t : i === draining ? 1 - t : 0;
    if (amount <= 0.001) return;
    const fill = h * amount;
    // Clipped to the box's own rounded rect so the amber keeps the corner
    // radius instead of squaring it off at the fill line.
    out +=
      `<clipPath id="b${i}"><rect x="${x}" y="${y}" width="${w}" height="${h}" rx="3"/></clipPath>` +
      `<rect clip-path="url(#b${i})" x="${x}" y="${(y + h - fill).toFixed(2)}" ` +
      `width="${w}" height="${fill.toFixed(2)}" fill="${lit}"/>`;
  });
  return `${out}</svg>`;
}

/** A filled red disc with an exclamation — readable at 16px with no label. */
const ATTENTION_SVG = [
  `${SVG_HEAD}<circle cx="16" cy="16" r="15" fill="#ff3b30"/>`,
  '<rect x="13.4" y="6" width="5.2" height="13" rx="2.6" fill="#fff"/>',
  '<circle cx="16" cy="24.4" r="3.1" fill="#fff"/></svg>',
].join('');

const dataUrl = (svg: string) => `data:image/svg+xml,${encodeURIComponent(svg)}`;

/** Cached: the frames are swapped eight times a second for the length of a
 *  turn, and rebuilding the same twelve strings is work nobody asked for. */
const spinCache = new Map<string, string>();
export function spinnerDataUrl(frame: number): string {
  const n = ((frame % FAVICON_SPIN_FRAMES) + FAVICON_SPIN_FRAMES) % FAVICON_SPIN_FRAMES;
  // KEYED BY BRAND TOO. A cache keyed on the frame alone would hand a team
  // shell the muxpad colours, or worse the other way round, for the lifetime
  // of the page — and the two differ only in colour, so nothing would look
  // broken enough to notice.
  const i = `${isTeamShell() ? 'team' : 'solo'}:${n}`;
  const hit = spinCache.get(i);
  if (hit) return hit;
  const url = dataUrl(markFrameSvg(n));
  spinCache.set(i, url);
  return url;
}

export const ATTENTION_ICON = dataUrl(ATTENTION_SVG);

/** Working means "this turn has not ended". `blocked` is a turn stopped on a
 *  question, which has not ended either. */
function isBusy(status: PaneStatus | undefined): boolean {
  return status === 'working' || status === 'blocked';
}

/**
 * `here` is the status of the chat open in THIS browser tab; `workspaces` is
 * the cross-workspace rollup, computed server-side even for a collapsed
 * workspace, so it sees the agents you are not looking at.
 *
 * A chat's status already folds in its sub-chats: a chat is busy when it is
 * busy OR when a worker it started has not reported (see ptyd-cache).
 */
export function activityOf(
  workspaces: Workspace[],
  here: PaneStatus | null | undefined,
): WindowActivity {
  if (workspaces.some((w) => w.attention)) return 'attention';
  if (isBusy(here ?? undefined)) return 'working-here';
  if (workspaces.some((w) => isBusy(w.status))) return 'working-elsewhere';
  return 'idle';
}

/**
 * The icon for a state at a given tick.
 *
 * `working-elsewhere` draws the ORDINARY mark on purpose — see the note at the
 * top. It stays a named state because the hook needs to know not to run a
 * timer for it, and because naming it is how the decision stays visible.
 */
export function faviconFor(activity: WindowActivity, tick: number): string {
  const team = isTeamShell();
  if (activity === 'attention') return team ? '/favicon-team-attention.svg' : ATTENTION_ICON;
  if (activity === 'working-here') return spinnerDataUrl(tick);
  return team ? '/favicon-team.svg' : FAVICON;
}

/**
 * Remove any mark this module has ever written from the front of a title.
 *
 * Nothing adds one any more; this exists for a title captured by a page that
 * mounted before the deploy and handed back verbatim on unmount.
 */
export function titleWithMark(title: string, mark = ''): string {
  let bare = title;
  for (;;) {
    const hit = RETIRED_MARKS.find((m) => bare.startsWith(m));
    if (!hit) break;
    bare = bare.slice(hit.length);
  }
  return mark + bare;
}

export function useWindowAttention(workspaces: Workspace[], hereStatus?: PaneStatus | null): void {
  const activity = activityOf(workspaces, hereStatus);

  useEffect(() => {
    const link = document.querySelector('link[rel="icon"]') as HTMLLinkElement | null;
    if (!link) return;
    let tick = 0;
    const paint = () => {
      const icon = faviconFor(activity, tick);
      // A data URL is compared whole; a path is compared by suffix, because
      // the browser resolves it to an absolute href.
      const same = icon.startsWith('data:') ? link.href === icon : link.href.endsWith(icon);
      if (!same) link.href = icon;
    };
    paint();
    // ONLY the tab that is working runs a timer. One interval per open muxpad
    // tab, forever, to animate an icon about somewhere else is not a trade
    // worth making.
    const spin =
      activity === 'working-here'
        ? window.setInterval(() => {
            tick += 1;
            paint();
          }, SPIN_MS)
        : null;
    return () => {
      if (spin !== null) window.clearInterval(spin);
      const idle = faviconFor('idle', 0);
      if (!link.href.endsWith(idle)) link.href = idle;
    };
  }, [activity]);

  // The title is plain words now. This only cleans a mark an older build left
  // on a title a page captured before the deploy and restored afterwards.
  useEffect(() => {
    const el = document.querySelector('title');
    if (!el) return;
    const clean = () => {
      const bare = titleWithMark(document.title);
      if (bare !== document.title) document.title = bare;
    };
    clean();
    const observer = new MutationObserver(clean);
    observer.observe(el, { childList: true, characterData: true, subtree: true });
    return () => observer.disconnect();
  }, []);
}
