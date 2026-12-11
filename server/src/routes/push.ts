import { Hono } from 'hono';
import { z } from 'zod';
import type { PushService } from '../push.js';
import { mayManagePushEndpoint, ownPushEndpoints } from '../team/push-scope.js';

// The PushSubscription.toJSON() shape the browser hands us. `keys` carries
// the message-encryption material; without it web-push can't send payloads,
// so reject subscriptions that lack it.
const SubscriptionSchema = z.object({
  endpoint: z.string().url(),
  expirationTime: z.number().nullable().optional(),
  keys: z.object({
    p256dh: z.string().min(1),
    auth: z.string().min(1),
  }),
});

/**
 * Web Push subscription management + a manual test hook.
 *
 *   GET    /api/push/vapid-public-key  → { key } (client needs it to subscribe)
 *   POST   /api/push/subscriptions     → store/refresh a subscription
 *   DELETE /api/push/subscriptions     → drop one (by endpoint)
 *   POST   /api/push/test              → send a test notification everywhere
 */
export function pushRoutes(push: PushService): Hono {
  const app = new Hono();
  const ownCount = () => {
    const mine = ownPushEndpoints(push.database);
    return (
      push.database.prepare('SELECT endpoint FROM push_subscriptions').all() as {
        endpoint: string;
      }[]
    ).filter((r) => mine(r.endpoint)).length;
  };

  app.get('/vapid-public-key', (c) => c.json({ key: push.publicKey }));

  app.post('/subscriptions', async (c) => {
    const sub = SubscriptionSchema.parse(await c.req.json().catch(() => ({})));
    if (!mayManagePushEndpoint(push.database, sub.endpoint))
      return c.json(
        { error: { code: 'forbidden', message: 'that device is registered to someone else' } },
        403,
      );
    push.subscribe(sub);
    return c.json({ ok: true, count: ownCount() }, 201);
  });

  app.delete('/subscriptions', async (c) => {
    const body = z
      .object({ endpoint: z.string().min(1) })
      .parse(await c.req.json().catch(() => ({})));
    if (!mayManagePushEndpoint(push.database, body.endpoint))
      return c.json(
        { error: { code: 'forbidden', message: 'that device is registered to someone else' } },
        403,
      );
    push.unsubscribe(body.endpoint);
    return c.body(null, 204);
  });

  // team-muxpad (review R1, V16): the test goes to YOUR devices, and the
  // count is yours — not the install's.
  app.post('/test', async (c) => {
    const mine = ownPushEndpoints(push.database);
    await push.send(
      {
        title: 'muxpad',
        body: 'Test notification — push is working.',
        url: '/',
        tag: 'muxpad-test',
      },
      mine,
    );
    return c.json({ ok: true, count: ownCount() });
  });

  return app;
}
