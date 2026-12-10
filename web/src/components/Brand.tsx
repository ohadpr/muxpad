import { Link } from '@tanstack/react-router';
import { isTeamShell, teamName } from '../lib/team';

interface BrandProps {
  /** Render as a link back to '/'. Default true. */
  asLink?: boolean;
  /** Hide the wordmark on narrow viewports (default true). */
  responsive?: boolean;
  /**
   * Show only the brand mark (logo) without the "muxpad" wordmark.
   * Used inside a workspace, where the workspace switcher takes the
   * wordmark's slot.
   */
  markOnly?: boolean;
}

export function Brand({ asLink = true, responsive = true, markOnly = false }: BrandProps) {
  // ── LOOPBACK IS NOT INSECURE, AND THE BROWSER ALREADY KNOWS ─────────
  //
  // This asked whether the URL said `https:`, so every `http://127.0.0.1`
  // session — which is every local muxpad and the whole team playground —
  // wore a warning dot. An orange dot on the top-right of a logo is the
  // universal unread badge, so what it actually communicated was "you have
  // a notification", asked here as exactly that.
  //
  // `isSecureContext` is the platform's own answer and it is the right one:
  // loopback is a trustworthy origin by definition, so this now marks the
  // case it was written for — a muxpad served over plain http from another
  // machine — and nothing else.
  const insecure = !window.isSecureContext;
  const team = isTeamShell();
  const appName = team ? `muxpad team · ${teamName()}` : 'Muxpad';
  const securityLabel = insecure ? `${appName} — HTTP connection is not encrypted` : appName;
  const inner = (
    <>
      <span className="brand-logo-wrap">
        <BrandMark />
        {insecure && (
          <span
            className="brand-insecure-dot"
            role="img"
            aria-label="HTTP connection is not encrypted"
          />
        )}
      </span>
      {!markOnly && (
        <span className={`brand-text${responsive ? ' brand-text-responsive' : ''}`}>
          {'muxpad'}
        </span>
      )}
      {/* team-muxpad: cannot be mistaken for somebody's personal muxpad.
          THE WORD "TEAM" APPEARS ONCE. It used to be in the wordmark AND in
          the pill — "muxpad team · Trayo team" — which read as a stutter and
          made the header the loudest thing on the page. The pill carries the
          ORG, which is the part that actually distinguishes this install; the
          accessible name below still spells the rest out. */}
      {team && !markOnly ? <span className="brand-team-pill">{teamName()}</span> : null}
    </>
  );
  const className = `brand${markOnly ? ' brand-mark-only' : ''}`;
  if (asLink) {
    return (
      <Link to="/" className={className} aria-label={securityLabel}>
        {inner}
      </Link>
    );
  }
  return (
    <span className={`${className} brand-static`} aria-label={securityLabel}>
      {inner}
    </span>
  );
}

/** The bare logo mark — exported for the sidebar's pinned "muxpad" row
 *  (NavTree), which doubles as the brand entry. */
export function BrandMark() {
  const team = isTeamShell();
  return (
    <svg className="brand-mark" width="18" height="18" viewBox="0 0 32 32" aria-hidden="true">
      {/* team-muxpad: the team mark is green, like its favicon. */}
      <rect x="2" y="2" width="14" height="28" rx="3" fill={team ? '#134e4a' : '#334155'} />
      <rect x="18" y="2" width="12" height="13" rx="3" fill={team ? '#10b981' : '#f59e0b'} />
      <rect x="18" y="17" width="12" height="13" rx="3" fill={team ? '#0f766e' : '#475569'} />
    </svg>
  );
}
