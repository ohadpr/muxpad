import type { PaneStatus, Workspace } from '@muxpad/shared';
import { useEffect } from 'react';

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

/** Positions in one turn of the spinner. Twelve is smooth at 120 ms and costs
 *  nothing: the frames are built, not shipped (see {@link spinnerDataUrl}). */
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

/**
 * One frame of the working icon: a thick amber arc with round caps, turned a
 * twelfth of a circle per frame, over a faint track that gives it body on a
 * light strip. Amber because it is already muxpad's working colour and the
 * one hue that holds up against both tab-strip greys.
 */
function spinnerSvg(frame: number): string {
  const r = 11;
  const circ = 2 * Math.PI * r;
  const arc = circ * 0.7;
  const deg = (360 / FAVICON_SPIN_FRAMES) * frame;
  return (
    `${SVG_HEAD}<circle cx="16" cy="16" r="${r}" fill="none" stroke="#1e293b" stroke-width="7" opacity="0.18"/>` +
    `<circle cx="16" cy="16" r="${r}" fill="none" stroke="#f59e0b" stroke-width="7" ` +
    `stroke-linecap="round" stroke-dasharray="${arc.toFixed(2)} ${(circ - arc).toFixed(2)}" ` +
    `transform="rotate(${deg.toFixed(1)} 16 16)"/></svg>`
  );
}

/** A filled red disc with an exclamation — readable at 16px with no label. */
const ATTENTION_SVG =
  `${SVG_HEAD}<circle cx="16" cy="16" r="15" fill="#ff3b30"/>` +
  '<rect x="13.4" y="6" width="5.2" height="13" rx="2.6" fill="#fff"/>' +
  '<circle cx="16" cy="24.4" r="3.1" fill="#fff"/></svg>';

const dataUrl = (svg: string) => `data:image/svg+xml,${encodeURIComponent(svg)}`;

/** Cached: the frames are swapped eight times a second for the length of a
 *  turn, and rebuilding the same twelve strings is work nobody asked for. */
const spinCache = new Map<number, string>();
export function spinnerDataUrl(frame: number): string {
  const i = ((frame % FAVICON_SPIN_FRAMES) + FAVICON_SPIN_FRAMES) % FAVICON_SPIN_FRAMES;
  const hit = spinCache.get(i);
  if (hit) return hit;
  const url = dataUrl(spinnerSvg(i));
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
  if (activity === 'attention') return ATTENTION_ICON;
  if (activity === 'working-here') return spinnerDataUrl(tick);
  return FAVICON;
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
      if (!link.href.endsWith(FAVICON)) link.href = FAVICON;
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
