import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { apiCredential, initApiAuth, resetApiAuthForTest } from '../api-auth.js';
import { __resetPaneKeys, initPaneKeys, paneKeyFor } from '../pane-key.js';
import { openDb } from '../store/db.js';
import { TEST_PROXY_SECRET, asPerson, seedPane } from '../team/test-support.js';
import { createTestApp } from '../test-helpers/createTestApp.js';

/**
 * ── THE SEAM, THROUGH THE WHOLE SERVER, IN BOTH MODES ───────────────────
 *
 * personal-features.test.ts proves the two mount functions against a bare
 * Hono. That is the unit, and it passed through every version of the bug this
 * file exists for: the merge mounted the TEAM Slack at `/api/slack`
 * UNCONDITIONALLY, beside the personal one, and Hono resolved the collision by
 * declaration order. Both unit tests stayed green — each had mounted its own
 * app — and a personal install quietly stopped asking the owner for a passkey.
 *
 * So this assembles the REAL app, the way index.ts does, once per mode, and
 * asks what a caller can actually reach. The assertion is deliberately
 * 404-vs-not-404: a namespace that is MOUNTED may well answer 400, 403 or 500
 * for a request this test does not bother to make well, and pinning those
 * codes would make the test about the handlers instead of about the seam. What
 * must never happen is a route existing in the mode that has no business
 * owning it.
 *
 * It is an integration test (a real ptyd, real HTTP) rather than a unit for
 * one reason: `createApp` is where the two doors sit next to each other, and
 * the bug was in their ORDER.
 */

// WHOLE NAMESPACES that exist in one mode only. A 404 here is a real answer:
// nothing is mounted at the path at all.
const PERSONAL_ONLY = ['/api/msgvault/stats'];
const TEAM_ONLY = ['/api/github/status', '/api/approvals'];

/** Did the router know this path at all? */
async function mounted(
  app: { request: (p: string, o?: RequestInit) => Response | Promise<Response> },
  path: string,
  headers: Record<string, string>,
) {
  const r = await app.request(path, { headers });
  return { mounted: r.status !== 404, status: r.status };
}

/**
 * ── WHY /api/slack IS CHECKED BY IDENTITY AND NOT BY 404 ────────────────
 *
 * Both Slacks own that namespace, and the team one cannot 404 inside it: its
 * `app.use('*')` answers every path before Hono routes — 503 with no bot
 * token configured, 403 for a browser principal on anything but `/post`
 * (team/connectors/slack-bot.ts). Measured while writing this file, after two
 * drafts asserted 404 and were wrong for two different reasons.
 *
 * So the question becomes "whose handler is behind this path", and the
 * owner's approval queue answers it precisely: `GET /api/slack/approvals`
 * with no `pane` is a 400 that names the missing caller (routes/slack.ts).
 * Nothing in the team bot produces that, and it is exactly the surface the
 * merge put behind the bot — the passkey queue, reachable from a machine
 * where no passkey exists.
 */
const OWNER_APPROVAL_QUEUE = '/api/slack/approvals';
async function ownerApprovalQueueAnswers(
  app: { request: (p: string, o?: RequestInit) => Response | Promise<Response> },
  headers: Record<string, string>,
) {
  const r = await app.request(OWNER_APPROVAL_QUEUE, { headers });
  if (r.status !== 400) return false;
  return JSON.stringify(await r.json()).includes('pane id');
}

describe('the mode boundary, through the assembled server', () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'muxpad-mode-e2e-'));
    initApiAuth(dir);
    initPaneKeys(dir);
  });
  afterAll(() => {
    resetApiAuthForTest();
    __resetPaneKeys();
    rmSync(dir, { recursive: true, force: true });
  });

  it('a PERSONAL install serves the owner his connectors and no team ones', async () => {
    // Unset, not "off": the default on every existing install, and the value
    // the fork never ran with.
    vi.stubEnv('MUXPAD_AUTH_MODE', '');
    const t = await createTestApp({ db: openDb(':memory:'), dataDir: dir });
    try {
      for (const p of PERSONAL_ONLY)
        expect(await mounted(t.app, p, {}), p).toMatchObject({ mounted: true });
      for (const p of TEAM_ONLY)
        expect(await mounted(t.app, p, {}), p).toMatchObject({ mounted: false });
      expect(await ownerApprovalQueueAnswers(t.app, {})).toBe(true);
    } finally {
      await t.cleanup();
      vi.unstubAllEnvs();
    }
  });

  it('a PERSONAL install does not run the TEAM GUARD over the owner\u2019s own CLI', async () => {
    // ── THE ONE THAT BROKE MSGVAULT COMPLETELY ────────────────────────
    //
    // `teamGuard` default-denies any `/api/*` namespace with no entry in
    // API_POLICY, and it short-circuited only for `kind: 'system'` under a
    // comment claiming that auth-off makes every caller system. The CLI sends
    // a PANE KEY on every call, a pane key resolves to `kind: 'pane'` in any
    // mode, and `msgvault` is not in that table — so `muxpad msgvault
    // <anything>` on the owner's own machine answered "this route has no team
    // policy yet".
    //
    // MISSED ONCE while checking it: run from a pane, the `muxpad` on PATH is
    // the INSTALLED one, which does not send that header, so it reached the
    // real route and looked healthy. The merged binary reproduces instantly.
    // Hence a test that sends the header itself.
    vi.stubEnv('MUXPAD_AUTH_MODE', '');
    const db = openDb(':memory:');
    const t = await createTestApp({ db, dataDir: dir });
    try {
      const pane = await seedPane(db);
      const h = { 'x-muxpad-pane': pane, 'x-muxpad-pane-key': paneKeyFor(pane) ?? '' };
      for (const p of PERSONAL_ONLY) {
        const r = await t.app.request(p, { headers: h });
        expect(r.status, p).not.toBe(404);
        expect(await r.text(), p).not.toContain('no team policy yet');
      }
    } finally {
      await t.cleanup();
      vi.unstubAllEnvs();
    }
  });

  it('a TEAM install serves the team connectors and NOT one person’s', async () => {
    vi.stubEnv('MUXPAD_AUTH_MODE', 'proxy');
    vi.stubEnv('MUXPAD_AUTH_ALLOWED_DOMAIN', 'trayo.ai');
    vi.stubEnv('MUXPAD_AUTH_PROXY_SECRET', TEST_PROXY_SECRET);
    // CONFIGURED, because an unconfigured team Slack answers 503 from an
    // `app.use('*')` before Hono routes at all (team/connectors/slack-bot.ts)
    // — so every path under /api/slack looks mounted, including ones that are
    // not. Measured while writing this test. A fake token is safe here: no
    // route that would reach Slack is called.
    vi.stubEnv('MUXPAD_SLACK_BOT_TOKEN', 'xoxb-not-a-real-token');
    const t = await createTestApp({ db: openDb(':memory:'), dataDir: dir });
    const key = apiCredential();
    expect(key, 'team mode must have an install credential').toBeTruthy();
    const h = { ...asPerson('dev@trayo.ai'), 'x-muxpad-key': key as string };
    try {
      for (const p of TEAM_ONLY)
        expect(await mounted(t.app, p, h), p).toMatchObject({ mounted: true, status: 200 });
      // ── DEFAULT DENY, AND WHY THIS IS A BETTER ASSERTION THAN 404 ──────
      //
      // Team mode refuses any `/api/*` namespace that has no entry in
      // API_POLICY (team/guard.ts) — "this route has no team policy yet", 403,
      // before routing. So `msgvault` is not merely unmounted here: mounting
      // it by accident would change nothing a caller could use, because
      // nobody added it to that table. That is the defence worth pinning, and
      // a 404 assertion would have hidden it. Proof it is the DENY and not a
      // miss: a path nobody has ever written answers identically.
      const refusal = async (p: string) => {
        const r = await t.app.request(p, { headers: h });
        return { status: r.status, body: await r.text() };
      };
      const nonsense = await refusal('/api/no-such-namespace/x');
      expect(nonsense.status).toBe(403);
      for (const p of PERSONAL_ONLY) expect(await refusal(p), p).toEqual(nonsense);
      // THE REGRESSION THIS FILE IS FOR: the owner's passkey queue, answering
      // on a machine where no passkey exists.
      //
      // ── WHAT THIS DIRECTION CANNOT SEE, measured by sabotage ──────────
      //
      // Making `mountPersonalFeatures` unconditional leaves all three tests
      // GREEN, and that is not a gap in the assertions — it is a fact about
      // the server. In team mode the personal routes are unreachable even
      // when mounted: `msgvault` has no API_POLICY entry so the guard refuses
      // it above routing, and `/api/slack` is claimed by the team bot FIRST
      // (server.ts mounts the team door at ~343 and the personal one at
      // ~430), whose `use('*')` answers before the owner's handlers. The door
      // itself is pinned by personal-features.test.ts; what runs here is the
      // consequence. The other direction — the team connectors mounted on a
      // PERSONAL install, which is what the merge actually did — DOES fail
      // the first test, which is the direction that bit.
      expect(await ownerApprovalQueueAnswers(t.app, h)).toBe(false);
    } finally {
      await t.cleanup();
      vi.unstubAllEnvs();
    }
  });

  it('a PERSONAL install with MUXPAD_API_AUTH=enforce refuses the TEAM routes too', async () => {
    // ── A ROUTE MOUNTED ABOVE ITS GATE IS NOT GATED ───────────────────
    //
    // `teamUserRoutes` and the team connectors were mounted BEFORE
    // `apiAuth`, and Hono stops at the first route that matches. So on a
    // personal install with enforce ON — the switch whose whole job is
    // refusing a caller without the install credential — `/api/tabs` said
    // 401 while `/api/users`, `/api/audit` and `/api/team/usage` said 200,
    // and `PUT /api/tabs/:id/visibility` accepted a WRITE from nobody.
    // Measured on a booted instance before the mount moved.
    //
    // The team routes exist on a personal install on purpose (the rows are
    // retained, and an owner may still have visibility to change), so the
    // fix is position, not mounting. This asserts the position by its only
    // observable consequence.
    vi.stubEnv('MUXPAD_AUTH_MODE', '');
    vi.stubEnv('MUXPAD_API_AUTH', 'enforce');
    const db = openDb(':memory:');
    const t = await createTestApp({ db, dataDir: dir });
    try {
      for (const p of ['/api/tabs?workspaceId=x', '/api/users', '/api/audit', '/api/team/usage'])
        expect((await t.app.request(p)).status, p).toBe(401);
      const w = await t.app.request('/api/tabs/whatever/visibility', {
        method: 'PUT',
        headers: { 'content-type': 'application/json', origin: 'http://127.0.0.1' },
        body: JSON.stringify({ visibility: 'private' }),
      });
      expect(w.status, 'an unauthenticated WRITE').toBe(401);
      // …and the liveness probe is still exempt, in every mode.
      expect((await t.app.request('/api/health')).status).toBe(200);
    } finally {
      await t.cleanup();
      vi.unstubAllEnvs();
    }
  });

  it('and in TEAM mode an unauthenticated caller gets none of it', async () => {
    vi.stubEnv('MUXPAD_AUTH_MODE', 'proxy');
    vi.stubEnv('MUXPAD_AUTH_ALLOWED_DOMAIN', 'trayo.ai');
    vi.stubEnv('MUXPAD_AUTH_PROXY_SECRET', TEST_PROXY_SECRET);
    const t = await createTestApp({ db: openDb(':memory:'), dataDir: dir });
    try {
      for (const p of [...TEAM_ONLY, '/api/tabs']) {
        const r = await t.app.request(p);
        expect(r.status, p).not.toBe(200);
      }
      // …while the liveness probe still answers, and says which product this
      // is. That is the one thing a caller with no credential learns, and the
      // CLI depends on learning it (scripts/muxpad, `muxpad_server_mode`).
      const h = await t.app.request('/api/health');
      expect(h.status).toBe(200);
      expect(await h.json()).toMatchObject({ ok: true, mode: 'team' });
    } finally {
      await t.cleanup();
      vi.unstubAllEnvs();
    }
  });
});
