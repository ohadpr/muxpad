// Re-check of the HTTP send/stop doors (agent-sessions routes) incl. over-cap send.
import { readFileSync } from 'node:fs';
import { expectStatus, patch, post } from './lib.mjs';
const fx = JSON.parse(readFileSync(`${process.env.LIVE_ROOT}/fixture.json`));
expectStatus(
  'C2',
  'bob send to alice private chat',
  await post('bob', `/api/agent-sessions/${fx.pane_alice_chat}/send`, { text: 'hi' }),
  [403, 404],
);
expectStatus(
  'C3',
  'bob stop alice private chat',
  await post('bob', `/api/agent-sessions/${fx.pane_alice_chat}/stop`, {}),
  [403, 404],
);
await patch('admin', `/api/users/${fx.bob}`, { daily_cap_usd: 1 });
expectStatus(
  'CAP2',
  'bob over cap: HTTP send to own chat',
  await post('bob', `/api/agent-sessions/${fx.pane_bob_chat}/send`, { text: 'CAP-HTTP' }),
  [402, 403, 409, 429, 503],
);
await patch('admin', `/api/users/${fx.bob}`, { daily_cap_usd: 0 });
