import type { PaneStatus, Workspace } from '@muxpad/shared';
import { useEffect } from 'react';

const FAVICON = '/favicon.svg';
const FAVICON_ATTENTION = '/favicon-attention.svg';
const FAVICON_WORKING = '/favicon-working.svg';
/** The spinner, as four files rather than one animated SVG: Chrome does not
 *  run SMIL or CSS inside a favicon, so the only animation a tab strip will
 *  actually play is one we drive by swapping `href`. Same four positions as
 *  the title frames, and advanced off the same tick so the two never disagree. */
const FAVICON_SPIN = [0, 1, 2, 3].map((i) => `/favicon-working-${i}.svg`);

/**
 * ── THE TAB STRIP IS THE ONLY SURFACE THAT IS ALWAYS ON SCREEN ───────────
 *
 * Asked for directly: "make our favicon or title indicate 'working' — it would
 * be helpful when looking at tab headers in the browser." Then, on the first
 * version: "the indicators are unclear … right now all tabs have full circles.
 * we likely want animation to indicate busy."
 *
 * Both complaints are the same bug. The first version read ONE rollup across
 * every workspace, so every open muxpad tab drew the same mark — which is
 * true, useless, and exactly the question the tab strip is being asked: not
 * "is anything running" but "WHICH of these tabs is the one running".
 *
 * So the signal is per browser tab, and it is a language of circles:
 *
 *   `!`      attention, anywhere — a BEL rang or a question waits. STATIC,
 *            and it outranks everything: a chat can be working and asking at
 *            once, and the ask is the one worth interrupting for.
 *   ◐◓◑◒     THE CHAT IN THIS TAB is working. It SPINS. Motion is the one
 *            thing a 16px glyph can say that a shape cannot, and it is
 *            reserved for the one tab you would switch to.
 *   `○`      something is working, but somewhere else. Hollow and still:
 *            present, not yours.
 *   (none)   idle.
 *
 * Nothing here is told apart by hue — the title has no colour at all, and the
 * favicon pairs each state with its own shape for the same reason the theme
 * sweep forbids hue-only states.
 */
export type WindowActivity = 'attention' | 'working-here' | 'working-elsewhere' | 'idle';

/** U+25D0–U+25D3: circle halves, which read as ONE disc rotating rather than
 *  four different glyphs. Braille spinners are narrower but render as noise at
 *  tab-title size; these stay in the same family as the static `○`. */
export const SPINNER_FRAMES = ['◐', '◓', '◑', '◒'] as const;

/** How fast the title spins. Chrome throttles a BACKGROUND tab's timers to
 *  roughly 1 Hz, and a background tab is the whole point of this feature — so
 *  the frame rate is a ceiling, not a promise, and four frames mean the slow
 *  case still visibly moves rather than appearing to stall. */
export const SPIN_MS = 220;

const ATTENTION_MARK = '! ';
const ELSEWHERE_MARK = '○ ';

/** Every mark this module has ever put in front of a title, longest first, so
 *  stripping is unambiguous. */
const ALL_MARKS: string[] = [
  ATTENTION_MARK,
  ELSEWHERE_MARK,
  ...SPINNER_FRAMES.map((f) => `${f} `),
  // U+25CF, the first version's "working" mark. A title restored from a
  // session that predates this change still carries it.
  '● ',
];

/** The icon for a state at a given tick. Only `working-here` moves: a COMPLETE
 *  ring means work somewhere else, a ring whose gap walks around means it is
 *  here. Shape apart, not shade — at 16px with no label beside it, a hue is
 *  all a red-green viewer loses. */
export function faviconFor(activity: WindowActivity, tick: number): string {
  if (activity === 'attention') return FAVICON_ATTENTION;
  if (activity === 'working-elsewhere') return FAVICON_WORKING;
  if (activity === 'working-here')
    return FAVICON_SPIN[((tick % FAVICON_SPIN.length) + FAVICON_SPIN.length) % 4] as string;
  return FAVICON;
}

/** Working means "this turn has not ended". `blocked` is a turn stopped on a
 *  question, which has not ended either — but a blocked pane also raises
 *  attention, so in practice it is seen here only for a pane whose question
 *  has already been acknowledged. */
function isBusy(status: PaneStatus | undefined): boolean {
  return status === 'working' || status === 'blocked';
}

/**
 * `here` is the status of the chat open in THIS browser tab; `workspaces` is
 * the cross-workspace rollup, which is computed server-side even for a
 * collapsed workspace and so sees the agents you are not looking at.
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

/** The mark for a state at a given tick. Only `working-here` moves. */
export function markFor(activity: WindowActivity, tick: number): string {
  if (activity === 'attention') return ATTENTION_MARK;
  if (activity === 'working-elsewhere') return ELSEWHERE_MARK;
  if (activity === 'working-here') {
    const frame = SPINNER_FRAMES[((tick % SPINNER_FRAMES.length) + SPINNER_FRAMES.length) % 4];
    return `${frame} `;
  }
  return '';
}

/**
 * Put `mark` in front of `title`, having first removed any mark already there.
 *
 * Needed because EVERY page sets its own title (useDocumentTitle) and restores
 * the previous one on unmount — so without stripping, a few navigations leave
 * `◐ ○ ! muxpad`. And the spinner rewrites the title four times a second, so a
 * stripper that missed its own frames would grow the title without bound.
 */
export function titleWithMark(title: string, mark: string): string {
  let bare = title;
  for (;;) {
    const hit = ALL_MARKS.find((m) => bare.startsWith(m));
    if (!hit) break;
    bare = bare.slice(hit.length);
  }
  return mark + bare;
}

export function useWindowAttention(workspaces: Workspace[], hereStatus?: PaneStatus | null): void {
  const activity = activityOf(workspaces, hereStatus);

  useEffect(() => {
    const el = document.querySelector('title');
    if (!el) return;
    const link = document.querySelector('link[rel="icon"]') as HTMLLinkElement | null;
    let tick = 0;
    // THE TITLE IS NOT OURS. Route pages own it and rewrite it on every
    // navigation, so this cannot be set once — it is re-applied whenever
    // somebody else writes one. An observer on the element is the cheap way;
    // the alternative is threading a prefix through every useDocumentTitle
    // call site, which is a change to every page for a decoration.
    const apply = () => {
      const next = titleWithMark(document.title, markFor(activity, tick));
      // Guard the loop: writing the same string would still fire the observer.
      if (next !== document.title) document.title = next;
      if (link) {
        const icon = faviconFor(activity, tick);
        if (!link.href.endsWith(icon)) link.href = icon;
      }
    };
    apply();
    const observer = new MutationObserver(apply);
    observer.observe(el, { childList: true, characterData: true, subtree: true });
    // ONLY the tab you would switch to spins. An interval per open muxpad tab
    // would be a timer each, firing forever, to animate a glyph that is not
    // about that tab.
    const spin =
      activity === 'working-here'
        ? window.setInterval(() => {
            tick += 1;
            apply();
          }, SPIN_MS)
        : null;
    return () => {
      if (spin !== null) window.clearInterval(spin);
      observer.disconnect();
      // Leave the title clean, so a mark cannot outlive the state that earned
      // it — a popout or a test would otherwise keep the last frame forever.
      const bare = titleWithMark(document.title, '');
      if (bare !== document.title) document.title = bare;
      if (link && !link.href.endsWith(FAVICON)) link.href = FAVICON;
    };
  }, [activity]);
}
