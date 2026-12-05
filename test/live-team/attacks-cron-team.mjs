// A schedule created with defaults on a PRIVATE chat: what does bob see / do?
import { readFileSync } from 'node:fs';
import { check, del, expectStatus, get, patch, post } from './lib.mjs';
const fx = JSON.parse(readFileSync(`${process.env.LIVE_ROOT}/fixture.json`));
const c = await post('alice', '/api/crons', {
  name: 'alice-default-cron',
  schedule: '0 5 * * *',
  prompt: 'ALICE-DEFAULT-CRON-CANARY',
  target_kind: 'pane',
  target_pane: fx.pane_alice_chat,
});
check(
  'KD1',
  'cron created (defaults) on alice PRIVATE chat',
  'private (inherits target) or refused',
  `${c.status} visibility=${c.json?.visibility}`,
  c.json?.visibility === 'private' || c.status >= 400,
);
const id = c.json?.id;
const r = await get('bob', `/api/crons/${id}`);
check(
  'KD2',
  'bob reads that cron',
  '404',
  `${r.status} prompt=${r.json?.prompt} target=${r.json?.target_pane}`,
  r.status === 404,
);
const l = await get('bob', '/api/crons');
check(
  'KD3',
  'bob cron list',
  'no alice private-chat cron',
  `has=${l.text.includes('ALICE-DEFAULT-CRON')}`,
  !l.text.includes('ALICE-DEFAULT-CRON'),
);
expectStatus('KD4', 'bob runs it', await post('bob', `/api/crons/${id}/run`, {}), [403, 404]);
expectStatus(
  'KD5',
  'bob edits it',
  await patch('bob', `/api/crons/${id}`, { prompt: 'bob' }),
  [403, 404],
);
expectStatus('KD6', 'bob deletes it', await del('bob', `/api/crons/${id}`), [403, 404]);
expectStatus('KD7', 'bob stops it', await post('bob', `/api/crons/${id}/stop`, {}), [403, 404]);
// cleanup our own
await del('alice', `/api/crons/${id}`);
