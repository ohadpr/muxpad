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
  const insecure = window.location.protocol !== 'https:';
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
          {team ? 'muxpad team' : 'muxpad'}
        </span>
      )}
      {/* team-muxpad: cannot be mistaken for somebody's personal muxpad. */}
      {team && !markOnly ? <span className="brand-team-pill">{teamName()} team</span> : null}
    </>
  );
  const className = `brand${markOnly ? ' brand-mark-only' : ''}`;
  if (asLink) {
    return (
      <Link to="/" className={className} title={securityLabel}>
        {inner}
      </Link>
    );
  }
  return (
    <span className={`${className} brand-static`} title={securityLabel}>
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
