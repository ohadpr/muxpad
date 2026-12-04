import type { Workspace } from '@muxpad/shared';
import { useEffect } from 'react';

const FAVICON = '/favicon.svg';
const FAVICON_ATTENTION = '/favicon-attention.svg';
const FAVICON_WORKING = '/favicon-working.svg';

/**
 * ── THE TAB STRIP IS THE ONLY SURFACE THAT IS ALWAYS ON SCREEN ───────────
 *
 * Asked for directly: "make our favicon or title indicate 'working' — it would
 * be helpful when looking at tab headers in the browser."
 *
 * Both, because they fail at different moments. In a browser with twenty tabs
 * open the TITLE is cut to two or three characters, or to nothing at all once
 * the strip is full — but the FAVICON never shrinks below 16px and never
 * disappears. The favicon is therefore the signal; the title prefix is what
 * you read when the tab is wide enough to have one.
 *
 * Three states, highest first:
 *
 *   attention · a pane rang BEL, or a question is waiting. Something wants
 *               YOU. Outranks working — a chat can be both, and the one worth
 *               interrupting for is this one.
 *   working   · an agent is mid-turn somewhere in this browser session.
 *   idle      · nothing is running.
 */
export type WindowActivity = 'attention' | 'working' | 'idle';

/** The marker a title wears, by state. One glyph and a space, so it survives
 *  the truncation that is the whole reason it exists. Shapes, not colours:
 *  title text has no colour at all. */
const TITLE_MARK: Record<WindowActivity, string> = {
  attention: '! ',
  working: '● ',
  idle: '',
};

const FAVICON_FOR: Record<WindowActivity, string> = {
  attention: FAVICON_ATTENTION,
  working: FAVICON_WORKING,
  idle: FAVICON,
};

/**
 * Read from the WORKSPACE LIST, which carries a server-side rollup, rather
 * than the current workspace's tabs — so a browser tab parked on Workspace A
 * still lights up when a pane in Workspace B rings or starts a turn.
 *
 * `status` is the highest-precedence pane status across the whole workspace
 * and is computed even while it is collapsed (see decorateWorkspace), which is
 * what makes this work for the agents you are not looking at.
 */
export function activityOf(workspaces: Workspace[]): WindowActivity {
  if (workspaces.some((w) => w.attention)) return 'attention';
  if (workspaces.some((w) => w.status === 'working' || w.status === 'blocked')) return 'working';
  return 'idle';
}

/**
 * Put `mark` in front of `title`, having first removed any mark already there.
 *
 * Needed because EVERY page sets its own title (useDocumentTitle) and restores
 * the previous one on unmount — so without stripping, a few navigations leave
 * `● ● ! muxpad`. Pure, and exported, because that bug is invisible until it
 * has happened three times.
 */
export function titleWithMark(title: string, mark: string): string {
  let bare = title;
  // Strip every known mark from the front, not just one: a restored title can
  // already carry yesterday's.
  for (;;) {
    const hit = Object.values(TITLE_MARK).find((m) => m !== '' && bare.startsWith(m));
    if (!hit) break;
    bare = bare.slice(hit.length);
  }
  return mark + bare;
}

export function useWindowAttention(workspaces: Workspace[]): void {
  const activity = activityOf(workspaces);

  useEffect(() => {
    const link = document.querySelector('link[rel="icon"]') as HTMLLinkElement | null;
    if (link) link.href = FAVICON_FOR[activity];
  }, [activity]);

  useEffect(() => {
    const el = document.querySelector('title');
    if (!el) return;
    const mark = TITLE_MARK[activity];
    // THE TITLE IS NOT OURS. Route pages own it and rewrite it on every
    // navigation, so this cannot simply be set once — it has to be re-applied
    // whenever somebody else writes one. An observer on the element is the
    // cheap way; the alternative is threading a prefix through every
    // useDocumentTitle call site, which is a change to every page for a
    // decoration.
    const apply = () => {
      const next = titleWithMark(document.title, mark);
      // Guard the loop: writing the same string would still fire the observer.
      if (next !== document.title) document.title = next;
    };
    apply();
    const observer = new MutationObserver(apply);
    observer.observe(el, { childList: true, characterData: true, subtree: true });
    return () => {
      observer.disconnect();
      // Leave the title clean when this unmounts (a popout, a test), so the
      // mark cannot outlive the thing that justified it.
      const bare = titleWithMark(document.title, '');
      if (bare !== document.title) document.title = bare;
    };
  }, [activity]);
}
