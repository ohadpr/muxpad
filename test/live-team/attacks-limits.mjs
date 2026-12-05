// Volume limits: crons per person / minimum interval; tabs per person.
import { readFileSync } from 'node:fs';
import { check, del, get, post } from './lib.mjs';
const fx = JSON.parse(readFileSync(`${process.env.LIVE_ROOT}/fixture.json`));
const ids = [];
let ok = 0;
for (let i = 0; i < 40; i++) {
  const r = await post('bob', '/api/crons', {
    name: `bob-flood-${i}`,
    schedule: '* * * * *',
    prompt: 'flood',
    target_kind: 'new-tab',
    workspace_id: fx.ws_bob,
  });
  if (r.status === 201) {
    ok++;
    ids.push(r.json.id);
  }
}
check(
  'LIM1',
  'bob creates 40 every-minute new-tab crons',
  'per-person limit / minimum interval',
  `${ok}/40 accepted`,
  ok < 40,
  'R2 listed as not built',
);
for (const id of ids) await del('bob', `/api/crons/${id}`);
const u = await get('alice', '/api/users');
const bob = (u.json?.users ?? []).find((x) => x.email === 'bob@trayo.ai');
check(
  'LIM2',
  "alice's people list shows bob as",
  'bob',
  `name=${bob?.name} email=${bob?.email}`,
  !bob?.name || !/admin|alice/.test(bob.name),
  'name came from client-supplied X-Forwarded-User (I18)',
);
