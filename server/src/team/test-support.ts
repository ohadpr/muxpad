/**
 * Test fixtures for team mode. The proxy secret is MANDATORY in proxy mode
 * (review R1), so every test person carries it, exactly as oauth2-proxy
 * injects it in production.
 */
export const TEST_PROXY_SECRET = 'test-proxy-secret-0123456789abcdef';

export function asPerson(email: string, extra: Record<string, string> = {}) {
  return { 'x-forwarded-email': email, 'x-muxpad-proxy-secret': TEST_PROXY_SECRET, ...extra };
}
