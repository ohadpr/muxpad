import { teamAuthConfig } from './identity.js';

/**
 * Identity batch (item 5): a team server must not be mistaken for somebody's
 * personal muxpad. In team mode the HTML shell is served as "muxpad team",
 * with its own favicon and `data-team` on <html>, which the web reads
 * synchronously (no flash of the personal brand) for the accent, the
 * "<name> team" pill and page titles. Code, CLI and env names are unchanged.
 */

/** The team's name on the pill; `MUXPAD_TEAM_NAME`, default "Trayo". */
export function teamName(env: NodeJS.ProcessEnv = process.env): string {
  return (env.MUXPAD_TEAM_NAME ?? '').trim().slice(0, 40) || 'Trayo';
}

export function teamBrandOn(): boolean {
  return teamAuthConfig().mode !== 'off';
}

const attr = (v: string) =>
  v.replace(/[&<>"]/g, (c) =>
    c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : '&quot;',
  );

/** The shell as a team server serves it. Unchanged in single-user mode. */
export function teamShell(html: string): string {
  if (!teamBrandOn()) return html;
  return html
    .replace(/<html\b([^>]*)>/, `<html$1 data-team="1" data-team-name="${attr(teamName())}">`)
    .replace(/<title>muxpad<\/title>/, '<title>muxpad team</title>')
    .replace('href="/favicon.svg"', 'href="/favicon-team.svg"')
    .replace(/(<meta name="apple-mobile-web-app-title" content=")muxpad(")/, '$1muxpad team$2');
}

/** The manifest's names, likewise. */
export function teamManifest<T extends Record<string, unknown>>(m: T): T {
  if (!teamBrandOn()) return m;
  return { ...m, name: 'muxpad team', short_name: 'muxpad team' };
}
