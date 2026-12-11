import { type CSSProperties, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { themeInForce, useSettings } from '../settings';
import { ThemePicker } from './SettingsMenu';
import './SettingsMenu.css';

/**
 * THE THEME PICKER, WITHOUT THE TRIP THROUGH SETTINGS.
 *
 * Settings is where a preference you set once lives. A theme is not that: it
 * is tried, compared, abandoned and tried again — eleven of them now — and
 * every one of those comparisons was costing a modal, a section and a close.
 *
 * So the same picker, in a popover on the rail's foot beside the gear. It
 * mounts the very same `<ThemePicker>` the dialog does rather than a second
 * copy of the tiles, which is the whole reason the tiles paint themselves from
 * `data-theme` in the first place: one component, two places, no drift.
 */
export function ThemeSwitch() {
  const settings = useSettings();
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement | null>(null);
  const [place, setPlace] = useState<CSSProperties | undefined>(undefined);

  // ── FIXED, BECAUSE THE RAIL CLIPS ───────────────────────────────────────
  // The popover was `position: absolute` inside `.dest-rail`, which is a
  // scroll container (`overflow-y: auto; overflow-x: clip`) 68px wide. A
  // scroll container clips every descendant whose containing block is inside
  // it, so a 272px popover showed its first 68px and the rest was cut —
  // reported as "sidebar theme switcher cropped": tiles sliced in half,
  // "Acme Da…" running into the edge. `fixed` takes the containing block out
  // to the viewport, which no overflow on the way up can clip (nothing above
  // it sets transform/filter/contain — checked live). The position is read
  // off the foot it used to be anchored to, so it opens exactly where it did.
  useLayoutEffect(() => {
    if (!open) return;
    const measure = () => {
      const anchor = (wrap.current?.offsetParent as HTMLElement | null) ?? wrap.current;
      if (!anchor) return;
      const r = anchor.getBoundingClientRect();
      // A short window scrolls the popover rather than pushing its top off
      // the screen, where nothing could reach it.
      setPlace({
        left: Math.max(0, r.left),
        bottom: window.innerHeight - r.top + 6,
        maxHeight: Math.max(160, r.top - 18),
      });
    };
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => {
      if (!wrap.current?.contains(e.target as Node)) setOpen(false);
    };
    const esc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    // `click`, not `mousedown`: a radio inside the popover must get its own
    // event before the dismissal runs, or picking a theme closes the thing you
    // were comparing in and never registers the pick.
    document.addEventListener('click', away);
    document.addEventListener('keydown', esc);
    return () => {
      document.removeEventListener('click', away);
      document.removeEventListener('keydown', esc);
    };
  }, [open]);

  return (
    <div className="themeswitch" ref={wrap}>
      <button
        type="button"
        className="icon-btn"
        title="Theme"
        aria-label="Theme"
        aria-haspopup="true"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <SvgSwatch />
      </button>
      {/* A GROUP, not a dialog. It traps nothing, it is dismissed by a click
          anywhere, and the picker inside is already a labelled radiogroup —
          `role="dialog"` would promise a modal that does not exist. */}
      {open && (
        <div className="themeswitch-pop" aria-label="Theme" style={place}>
          {/* Its own radio GROUP. Two pickers sharing `name="theme"` are one
              group to the browser, so the dialog's checked radio and this
              one's fight over a single selection and arrow-keys walk between
              surfaces. */}
          <ThemePicker chosen={themeInForce(settings)} group="theme-rail" />
        </div>
      )}
    </div>
  );
}

/** Three overlapping chips — the one icon that means "palette" without
 *  needing a legend, and it reads at 16px, which a paint-palette outline does
 *  not. */
function SvgSwatch() {
  return (
    // THREE SWATCHES, NOT A SMUDGE. At 0.45/0.7/1 the two faint circles
    // dissolved into the front one at 16px — on the rail's dim ink it read
    // as a grey blob rather than as overlapping colour chips. Lifting the
    // back two keeps the depth order and lets the shape survive the size.
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
      <circle cx="6" cy="6" r="4" fill="currentColor" opacity="0.6" />
      <circle cx="10" cy="6" r="4" fill="currentColor" opacity="0.8" />
      <circle cx="8" cy="10" r="4" fill="currentColor" />
    </svg>
  );
}
