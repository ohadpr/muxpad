import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  REMOTE_ACQUIRE_TIMEOUT_MS,
  REMOTE_CONFIG_FILE,
  readRemoteConfig,
  releaseRemoteBrowser,
} from '../browser/RemoteBrowser.js';
import { type InstallCheck, errText } from './check.js';

/**
 * SETTINGS FOR `<dataDir>/browser-remote.json` — and a check that asks the
 * provider, rather than a form that saves a string.
 *
 * WHY. RemoteBrowser.ts treats a malformed file as ABSENT and a provider that
 * does not answer as a reason to fall back to the local headless shell. Both
 * are right for browsing — a broken provider must not break the browser — and
 * both are silent. On 2026-12-10 a wrong value left every browser on the local
 * shell for hours, and nothing anywhere said so. So the page reports the three
 * states the browser code collapses: no file (off, a normal state), a file the
 * browser IGNORES (and why), and a file it uses.
 *
 * AND WHICH BROWSER ANSWERED. The provider exists to get a real, headful
 * Chrome; a provider that hands back a headless shell is "working" by every
 * test the browser code runs and useless for the reason it was set up. The
 * check reads `/json/version` and says which it is.
 */

export interface RemoteBrowserState {
  path: string;
  /** absent: off, the default. ignored: present, and the browser treats it as absent. */
  state: 'absent' | 'ignored' | 'active';
  provider: string | null;
  /** Why an `ignored` file is ignored. */
  problem?: string;
}

/** Credentials in a url are shown as `***`, never as themselves. */
export function redactUrl(raw: string): string {
  try {
    const u = new URL(raw);
    if (u.username || u.password) {
      u.username = u.username ? '***' : '';
      u.password = u.password ? '***' : '';
    }
    return u.toString().replace(/\/$/, '');
  } catch {
    return raw.replace(/\/\/[^/@]*@/, '//***@');
  }
}

export function readRemoteBrowserState(dataDir: string): RemoteBrowserState {
  const path = join(dataDir, REMOTE_CONFIG_FILE);
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT')
      return { path, state: 'absent', provider: null };
    return { path, state: 'ignored', provider: null, problem: `cannot read it: ${errText(e)}` };
  }
  const parsed = readRemoteConfig(dataDir, () => text);
  if (parsed) return { path, state: 'active', provider: redactUrl(parsed.provider) };
  let problem = 'it does not parse as JSON';
  let provider: string | null = null;
  try {
    const raw = JSON.parse(text) as { provider?: unknown } | null;
    if (typeof raw?.provider !== 'string') problem = 'it has no "provider" string';
    else {
      provider = redactUrl(raw.provider);
      problem = 'its "provider" is not an http(s) url';
    }
  } catch {
    /* problem stays "does not parse" */
  }
  return { path, state: 'ignored', provider, problem };
}

/** Validate a provider url the way the browser will read it, or say why not. */
export function normalizeProvider(
  raw: unknown,
): { ok: true; url: string } | { ok: false; why: string } {
  if (typeof raw !== 'string' || !raw.trim()) return { ok: false, why: 'give the provider url' };
  const parsed = readRemoteConfig('/', () => JSON.stringify({ provider: raw.trim() }));
  if (!parsed) return { ok: false, why: 'the provider must be an http:// or https:// url' };
  return { ok: true, url: parsed.provider };
}

/** Write the opt-in. Atomic, so the browser never reads half a file. */
export function writeRemoteBrowser(dataDir: string, provider: string): void {
  const path = join(dataDir, REMOTE_CONFIG_FILE);
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify({ provider }, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}

/** Opt out. Deleting the file is the documented off switch. */
export function removeRemoteBrowser(dataDir: string): void {
  rmSync(join(dataDir, REMOTE_CONFIG_FILE), { force: true });
}

/** The profile the check asks for — its own, so it never touches a chat's. */
export const CHECK_PROFILE = 'muxpad-settings-check';

export interface BrowserIdentity {
  browser: string | null;
  userAgent: string | null;
  kind: 'real-chrome' | 'headless' | 'unknown';
}

/** HeadlessChrome in either field means a headless build (the shell, or
 *  `--headless`); a plain `Chrome/` with no Headless is a headful real Chrome. */
export function classifyBrowser(v: { Browser?: unknown; 'User-Agent'?: unknown }): BrowserIdentity {
  const browser = typeof v.Browser === 'string' ? v.Browser : null;
  const userAgent = typeof v['User-Agent'] === 'string' ? v['User-Agent'] : null;
  const both = `${browser ?? ''} ${userAgent ?? ''}`;
  const kind = /Headless/i.test(both)
    ? 'headless'
    : /Chrome\//.test(both)
      ? 'real-chrome'
      : 'unknown';
  return { browser, userAgent, kind };
}

/**
 * Ask the provider for a browser exactly the way RemoteBrowser.ts does, then
 * release it. Each step that fails says what the browser would have done.
 */
export async function checkRemoteProvider(
  provider: string,
  opts: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<{ checks: InstallCheck[]; identity: BrowserIdentity | null }> {
  const doFetch = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? REMOTE_ACQUIRE_TIMEOUT_MS;
  const checks: InstallCheck[] = [];
  const shown = redactUrl(provider);
  const FALLBACK =
    'Until this passes, every browser silently uses the local headless shell instead.';
  const where = `${provider}/browsers/${encodeURIComponent(CHECK_PROFILE)}`;
  let cdp: string;
  const started = Date.now();
  try {
    const res = await doFetch(where, { method: 'POST', signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) {
      checks.push({
        id: 'provider',
        question: 'Does the provider hand out a browser?',
        state: 'blocked',
        found: `${shown} answered ${res.status} to POST /browsers/<profile>`,
        remedy: `Check the provider’s logs. ${FALLBACK}`,
      });
      return { checks, identity: null };
    }
    const body = (await res.json().catch(() => null)) as { cdp?: unknown } | null;
    const u = typeof body?.cdp === 'string' ? new URL(body.cdp) : null;
    if (!u || (u.protocol !== 'http:' && u.protocol !== 'https:')) {
      checks.push({
        id: 'provider',
        question: 'Does the provider hand out a browser?',
        state: 'blocked',
        found: 'it answered, but without an http(s) "cdp" url',
        remedy: `The provider must answer { "cdp": "http://host:port" }. ${FALLBACK}`,
      });
      return { checks, identity: null };
    }
    cdp = u.toString().replace(/\/$/, '');
    checks.push({
      id: 'provider',
      question: 'Does the provider hand out a browser?',
      state: 'ok',
      found: `yes, in ${((Date.now() - started) / 1000).toFixed(1)}s — CDP at ${redactUrl(cdp)}`,
    });
  } catch (e) {
    checks.push({
      id: 'provider',
      question: 'Does the provider hand out a browser?',
      state: 'blocked',
      found: `${shown} did not answer within ${timeoutMs / 1000}s: ${errText(e)}`,
      remedy: `Is the provider running, and reachable from this machine? ${FALLBACK}`,
    });
    return { checks, identity: null };
  }

  let identity: BrowserIdentity | null = null;
  try {
    const res = await doFetch(`${cdp}/json/version`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new Error(`answered ${res.status}`);
    identity = classifyBrowser((await res.json()) as Record<string, unknown>);
    checks.push(
      identity.kind === 'real-chrome'
        ? {
            id: 'cdp',
            question: 'Which browser answered?',
            state: 'ok',
            found: `a real, headful Chrome — ${identity.browser ?? identity.userAgent}`,
          }
        : {
            id: 'cdp',
            question: 'Which browser answered?',
            state: 'warn',
            found: `a HEADLESS browser — ${identity.browser ?? identity.userAgent ?? 'unidentified'}`,
            remedy:
              'It works, but it is the same fingerprintable build the local shell is, so the bot checks a real Chrome passes will still fail. Have the provider run full Chrome with a display (Xvfb on a VM).',
          },
    );
  } catch (e) {
    checks.push({
      id: 'cdp',
      question: 'Does the browser it named answer?',
      state: 'blocked',
      found: `the provider said ${redactUrl(cdp)}, and ${redactUrl(cdp)}/json/version failed: ${errText(e)}`,
      remedy: `The provider started a browser this machine cannot reach — check the address it advertises is reachable from here (not a VM-internal one). ${FALLBACK}`,
    });
  }
  await releaseRemoteBrowser({ provider }, CHECK_PROFILE, doFetch);
  return { checks, identity };
}
