import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import { slackBrokerRequest } from '../slack-broker.js';
/** Transport only. Neither pane metadata, Origin nor this process authorizes a decision. */
export function slackPasskeyRoutes(deps: {
  paneExists: (id: string) => boolean;
  owned: (pane: string) => string[];
  track: (r: Record<string, unknown>) => void;
}) {
  const app = new Hono();
  let active = 0;
  app.use('*', async (c, next) => {
    c.header('Cache-Control', 'no-store');
    if (active >= 8) return c.json({ error: 'Relay busy' }, 429);
    active++;
    try {
      await next();
    } finally {
      active--;
    }
  });
  app.use('*', bodyLimit({ maxSize: 65536 }));
  app.get('/status', async (c) => {
    try {
      return c.json(await slackBrokerRequest('/inline/status', undefined, 3000));
    } catch (e) {
      return (e as { status?: number }).status === 404
        ? c.json({ mode: 'legacy' })
        : c.json({ mode: 'unavailable' }, 503);
    }
  });
  app.get('/pending', async (c) => {
    const pane = c.req.query('pane');
    if (!pane || !deps.paneExists(pane))
      return c.json({ error: 'Unknown caller — no chat has that pane id' }, 404);
    const status = await slackBrokerRequest('/inline/status', undefined, 3000);
    if (status.mode !== 'passkey-inline') return c.json({ error: 'Unavailable' }, 409);
    const ids = deps.owned(pane);
    const selected = ids.slice(0, 4);
    const requests: Record<string, unknown>[] = [];
    let index = 0;
    const worker = async () => {
      while (index < selected.length) {
        const id = selected[index++];
        const r = await slackBrokerRequest(`/requests/${id}`, undefined, 3000);
        if (r.id !== id) throw Error('Mismatched request');
        deps.track(r);
        if (r.state === 'pending') requests.push(r);
      }
    };
    await Promise.all([worker(), worker()]);
    return c.json({ pane, requests, more: ids.length > 4, status });
  });
  const paths: Record<string, string> = {
    'registration-options': '/inline/registration/options',
    'registration-verify': '/inline/registration/verify',
    options: '/inline/options',
    decision: '/inline/decision',
    'management-options': '/inline/management/options',
    'management-verify': '/inline/management/verify',
  };
  app.post('/:operation', async (c) => {
    if (!/^application\/json(?:;|$)/i.test(c.req.header('content-type') || ''))
      return c.json({ error: 'JSON required' }, 415);
    const path = paths[c.req.param('operation')];
    if (!path) return c.json({ error: 'Unknown operation' }, 404);
    const wrapper = z
      .object({ body: z.record(z.string(), z.unknown()) })
      .strict()
      .parse(await c.req.json());
    const result = await slackBrokerRequest(
      path,
      wrapper.body,
      c.req.param('operation') === 'decision' ? 125000 : 35000,
    );
    if (c.req.param('operation') === 'decision') deps.track(result);
    return c.json(result);
  });
  // ── KEEP THE BROKER'S OWN SENTENCE, HERE TOO ──────────────────────────
  //
  // slack-broker.ts goes to some trouble to preserve what the broker
  // actually said — "a 4xx is a DECISION and its reason is safe to repeat" —
  // and then this handler threw it away, so every refusal arrived as
  // "Passkey relay unavailable". The owner hit it and could not get past it:
  // "it asks for permission and then the dialog says unable something and
  // remains there". The broker was explaining itself the whole time into a
  // handler that was not listening. That is the same lesson slack-broker.ts
  // already records, learned twice.
  //
  // A 5xx stays generic — a fault is not a decision and its internals are
  // not the user's business.
  app.onError((e, c) => {
    if (e instanceof HTTPException && e.status === 413)
      return c.json({ error: 'Passkey relay unavailable; no automatic retry' }, 413);
    const err = e as { status?: unknown; brokerReason?: unknown };
    const status = typeof err?.status === 'number' ? err.status : 0;
    const reason = typeof err?.brokerReason === 'string' ? err.brokerReason : null;
    if (status >= 400 && status < 500 && reason) return c.json({ error: reason }, status as 400);
    return c.json({ error: 'Passkey relay unavailable; no automatic retry' }, 502);
  });
  return app;
}
