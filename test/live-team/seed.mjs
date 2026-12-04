// Alice/bob generate content: canaries in terminals, cards, crons.
import { readFileSync, writeFileSync } from 'node:fs';
import { get, patch, post, put, sleep } from './lib.mjs';
const fx = JSON.parse(readFileSync(`${process.env.LIVE_ROOT}/fixture.json`));
const pane = (k) => fx[k + '_obj'].panes[0].id;
for (const k of [
  'tab_alice_priv',
  'tab_alice_team',
  'tab_alice_inprivws',
  'tab_bob',
  'tab_alice_chat',
])
  fx[k.replace('tab_', 'pane_')] = pane(k);
let r = await post('alice', `/api/panes/${fx.pane_alice_priv}/input`, {
  text: 'echo ALICE-PRIV-TERM-CANARY',
  enter: true,
});
console.log('alice input priv', r.status, r.text.slice(0, 120));
r = await post('alice', `/api/panes/${fx.pane_alice_team}/input`, {
  text: 'echo alice-team-visible',
  enter: true,
});
console.log('alice input team', r.status);
r = await put('alice', `/api/tabs/${fx.tab_alice_priv}/cards/secret`, {
  content: 'ALICE-CARD-CANARY',
});
console.log('alice card', r.status, r.text.slice(0, 160));
r = await post('alice', '/api/crons', {
  name: 'alice-secret-cron',
  schedule: '0 3 * * *',
  prompt: 'ALICE-CRON-PROMPT-CANARY',
  target_kind: 'pane',
  target_pane: fx.pane_alice_chat,
});
console.log('alice cron', r.status, r.text.slice(0, 300));
fx.cron_alice = r.json?.id ?? r.json?.cron?.id ?? r.json?.name;
fx.cron_alice_obj = r.json;
r = await put('alice', `/api/crons/${fx.cron_alice}/visibility`, { visibility: 'private' });
console.log('alice cron private', r.status, r.text.slice(0, 200));
await sleep(800);
for (const w of ['alice', 'bob'])
  console.log('demote', w, (await patch('admin', `/api/users/${fx[w]}`, { role: 'member' })).status);
writeFileSync(`${process.env.LIVE_ROOT}/fixture.json`, JSON.stringify(fx, null, 2));
