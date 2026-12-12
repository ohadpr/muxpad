import type Database from 'better-sqlite3';
import { type Context, Hono } from 'hono';
import { verifyPaneKey } from '../pane-key.js';
import { SecretStore, validName } from '../secrets/SecretStore.js';
import { canActOnPane, canSeePane } from '../team/access.js';
import { principalOf, teamAuthConfig } from '../team/identity.js';

/**
 * ── THE POINT OF ALL OF THIS IS THE ASK, NOT THE STORE ──────────────────
 *
 * The thing that actually happens, every week: an agent needs an API key, it
 * says "paste it here", and the key goes into a chat message. It is now in a
 * transcript, an archive, a full-text search index and every backup — on a
 * machine whose entire job is keeping transcripts forever.
 *
 * So a chat never asks for a secret in words. It RAISES A REQUEST, the
 * cockpit draws a password field above the composer, and the value goes
 * browser → server. It never passes through the agent, never appears in a
 * message, never reaches the model. The agent learns one thing: that it was
 * saved. From then on it uses `muxpad secret get NAME`.
 *
 * This mirrors the passkey approval card (routes/slack-passkey.ts), which is
 * the same shape — a pane-scoped pending thing that the chat polls for and a
 * human answers in the browser — and that is deliberate: the machinery is
 * proven and the user already knows what that card means.
 *
 * ── WHAT THIS IS NOT ────────────────────────────────────────────────────
 *
 * Not a vault. The value lands in a 0600 file beside the database and any
 * agent on this machine can read it back. That is the owner's own decision,
 * in his words: "these things will sit on disk, it's not like there's perfect
 * security — we're just trying to get them out of chat logs." Pretending
 * otherwise here would be the dishonest part.
 */

export interface SecretRequest {
  id: string;
  /** The chat that asked, and the only chat the card appears in. */
  pane: string;
  name: string;
  /** Why it is being asked for, shown on the card. The agent's own words. */
  why: string;
  created_at: number;
  expires_at: number;
  state: 'pending' | 'saved' | 'declined' | 'expired';
}

/** Long enough to go and find the key; short enough that a stale card dies. */
export const REQUEST_TTL_MS = 15 * 60 * 1000;

const err = (code: string, message: string) => ({ error: { code, message } });

export function secretsRoutes(deps: {
  dataDir: string;
  db?: Database.Database;
  now?: () => number;
}): Hono {
  const app = new Hono();
  const store = new SecretStore(deps.dataDir);
  const now = deps.now ?? (() => Date.now());
  const pending = new Map<string, SecretRequest>();
  let seq = 0;

  const prune = () => {
    for (const [id, r] of pending)
      if (r.state === 'pending' && now() >= r.expires_at) {
        r.state = 'expired';
        pending.delete(id);
      } else if (r.state !== 'pending' && now() >= r.expires_at) pending.delete(id);
  };

  const canSeeRequest = (c: Context, paneId: string): boolean => {
    if (!deps.db || teamAuthConfig().mode === 'off') return true;
    return canSeePane(deps.db, principalOf(c), paneId);
  };
  const canActRequest = (c: Context, paneId: string): boolean => {
    if (!deps.db || teamAuthConfig().mode === 'off') return true;
    return canActOnPane(deps.db, principalOf(c), paneId);
  };

  /** A caller is a PANE that can prove it — in team mode, trust only the
   *  resolved principal (which also verifies the pane still exists and its
   *  owner is not disabled). */
  const callerPane = (c: Context): string | null => {
    if (teamAuthConfig().mode !== 'off') {
      const p = principalOf(c);
      return p?.kind === 'pane' ? p.paneId : null;
    }
    const pane = c.req.query('pane') ?? c.req.header('x-muxpad-pane');
    const key = c.req.query('key') ?? c.req.header('x-muxpad-pane-key');
    if (!pane || !key || !verifyPaneKey(pane, key)) return null;
    return pane;
  };

  // ── THE MANAGEMENT SURFACE (Settings) ─────────────────────────────────
  //
  // Names, notes, lengths. Never a value: this is what the browser renders,
  // and a value here is a value in a screenshot, a screen share and a
  // bystander's eyeline.
  app.get('/', (c) => {
    c.header('Cache-Control', 'no-store');
    return c.json({ secrets: store.list() });
  });

  app.put('/:name', async (c) => {
    const name = c.req.param('name');
    if (!validName(name))
      return c.json(
        err('bad_name', 'a secret name is letters, digits and underscores, starting with a letter'),
        400,
      );
    const body = (await c.req.json().catch(() => null)) as {
      value?: unknown;
      note?: unknown;
    } | null;
    const value = typeof body?.value === 'string' ? body.value : '';
    if (!value) return c.json(err('empty', 'a secret with no value is a deletion'), 400);
    // WHO WROTE IT travels with the version. A pane id when a chat did it,
    // `owner` when it came from the box over the composer — which is the
    // distinction that makes a history worth reading rather than just
    // worth keeping.
    store.set(name, value, {
      note: typeof body?.note === 'string' && body.note.trim() ? body.note.trim() : undefined,
      now: now(),
      author: callerPane(c) ?? undefined,
    });
    // The ROW, which carries no value — so even the response to the write
    // cannot be the thing that leaks it into a log.
    return c.json(store.list().find((r) => r.name === name) ?? { name }, 200);
  });

  /** What happened to this name. Lengths, authors and times — never values. */
  app.get('/:name/history', (c) => {
    c.header('Cache-Control', 'no-store');
    const name = c.req.param('name');
    if (!store.has(name)) return c.json(err('not_found', `no secret called ${name}`), 404);
    return c.json({ name, versions: store.history(name) });
  });

  /** Put an earlier value back. The undo for a write that should not have
   *  happened — and itself a new version, so it is as visible as the write
   *  it corrects. */
  app.post('/:name/revert', async (c) => {
    const name = c.req.param('name');
    const body = (await c.req.json().catch(() => null)) as { to?: unknown } | null;
    const to = typeof body?.to === 'number' ? body.to : 0;
    if (!to) return c.json(err('bad_version', 'say which version to revert to'), 400);
    const row = store.revert(name, to, { now: now(), author: callerPane(c) ?? undefined });
    if (!row) return c.json(err('not_found', `no version ${to} of ${name}`), 404);
    return c.json(store.list().find((r) => r.name === name) ?? { name }, 200);
  });

  app.delete('/:name', (c) => {
    const name = c.req.param('name');
    return store.remove(name)
      ? c.json({ removed: name })
      : c.json(err('not_found', `no secret called ${name}`), 404);
  });

  // ── THE READ, WHICH ONLY A CHAT MAY DO ────────────────────────────────
  //
  // A pane key, not the install key: the browser holds the install
  // credential, and a route that hands plaintext to anything holding it is a
  // route that hands plaintext to a page. Agents have pane keys; the cockpit
  // does not.
  app.get('/:name/value', (c) => {
    c.header('Cache-Control', 'no-store');
    if (!callerPane(c))
      return c.json(err('no_caller', 'this works only from inside a muxpad chat'), 403);
    const value = store.get(c.req.param('name'));
    return value === null
      ? c.json(err('not_found', `no secret called ${c.req.param('name')}`), 404)
      : c.json({ name: c.req.param('name'), value });
  });

  // ── THE ASK ───────────────────────────────────────────────────────────
  app.post('/requests', async (c) => {
    const pane = callerPane(c);
    if (!pane) return c.json(err('no_caller', 'this works only from inside a muxpad chat'), 403);
    const body = (await c.req.json().catch(() => null)) as {
      name?: unknown;
      why?: unknown;
    } | null;
    const name = typeof body?.name === 'string' ? body.name : '';
    if (!validName(name)) return c.json(err('bad_name', 'not a usable secret name'), 400);
    prune();
    seq += 1;
    const req: SecretRequest = {
      id: `${now().toString(36)}-${seq}`,
      pane,
      name,
      why: typeof body?.why === 'string' ? body.why.slice(0, 400) : '',
      created_at: now(),
      expires_at: now() + REQUEST_TTL_MS,
      state: 'pending',
    };
    pending.set(req.id, req);
    return c.json(req, 201);
  });

  /**
   * What the CARD polls, by pane. Deliberately NOT by request id: the chat
   * that asked may have been reloaded, and a card that can only be found by
   * an id the browser never saw is a card that never appears.
   */
  app.get('/requests', (c) => {
    c.header('Cache-Control', 'no-store');
    const pane = c.req.query('pane');
    prune();
    const mine = [...pending.values()].filter(
      (r) => (!pane || r.pane === pane) && canSeeRequest(c, r.pane),
    );
    return c.json({ requests: mine });
  });

  /** What the agent polls, to learn the ONE thing it is allowed to learn. */
  app.get('/requests/:id', (c) => {
    c.header('Cache-Control', 'no-store');
    prune();
    const r = pending.get(c.req.param('id'));
    return r && canSeeRequest(c, r.pane)
      ? c.json(r)
      : c.json({ id: c.req.param('id'), state: 'expired' });
  });

  /**
   * THE BROWSER ANSWERS. This is the only path a value takes, and it takes it
   * from a password field straight to disk — not through the chat, not
   * through the agent, not through the model.
   */
  app.post('/requests/:id', async (c) => {
    prune();
    const r = pending.get(c.req.param('id'));
    if (!r || r.state !== 'pending' || !canSeeRequest(c, r.pane))
      return c.json(err('gone', 'that request is no longer waiting'), 404);
    if (!canActRequest(c, r.pane))
      return c.json(err('forbidden', 'only the owner (or an admin) can answer this request'), 403);
    const body = (await c.req.json().catch(() => null)) as {
      value?: unknown;
      note?: unknown;
      decline?: unknown;
    } | null;
    if (body?.decline) {
      r.state = 'declined';
      return c.json(r);
    }
    const value = typeof body?.value === 'string' ? body.value : '';
    if (!value) return c.json(err('empty', 'nothing was entered'), 400);
    store.set(r.name, value, {
      note: typeof body?.note === 'string' && body.note.trim() ? body.note.trim() : undefined,
      now: now(),
    });
    r.state = 'saved';
    return c.json(r);
  });

  return app;
}
