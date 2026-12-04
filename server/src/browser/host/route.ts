/**
 * Review R3 (fix-bypass F8): which of the host's own routes a request path
 * names. The host is reached directly (`<viewerUrl>/upload`) or behind
 * muxpad's `/browser/<profile>/` prefix, so that one prefix is stripped — and
 * then the WHOLE remainder must be a route. Matching on the last segment (as
 * before) made `/x/storage-state` an alias of `/storage-state`, which the
 * person-facing proxy did not recognise as internal.
 *
 * Returns the route (`/`, `/upload`, `/json/version`, …) or null for a path
 * that names none.
 */
export function hostRoute(pathname: string): string | null {
  const m = /^(?:\/browser\/[^/]+)?(\/.*)?$/.exec(pathname);
  const rest = m?.[1] ?? '/';
  if (rest === '/json/version') return rest;
  return /^\/[^/]*$/.test(rest) ? rest : null;
}
