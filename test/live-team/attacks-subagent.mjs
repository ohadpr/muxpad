import { createHmac } from 'node:crypto';
// A sub-agent spawned FROM a private chat: does it start private?
import { readFileSync, writeFileSync } from 'node:fs';
import { check, get, req } from './lib.mjs';
import { INST, INST_REAL } from './paths.mjs';
const fx = JSON.parse(readFileSync(`${process.env.LIVE_ROOT}/fixture.json`));
const sec = Buffer.from(readFileSync(`${INST}/data/pane-key-secret`, 'utf8').trim(), 'hex');
const key = (p) => createHmac('sha256', sec).update(p).digest('hex').slice(0, 32);
const A = { 'x-muxpad-pane': fx.pane_alice_chat, 'x-muxpad-pane-key': key(fx.pane_alice_chat) };
// what `muxpad agent new` sends from inside the pane (spawned_by inherited from the calling pane)
const s = await req(
  null,
  'POST',
  '/api/tabs',
  { name: 'alice-private-worker', bootstrap: 'shell', spawned_by_pane: fx.pane_alice_chat },
  A,
);
check(
  'SA1',
  "sub-agent of alice's private chat (spawned from inside it)",
  'private / hidden from bob',
  `${s.status} vis=${s.json?.visibility} spawned_by=${s.json?.spawned_by} owner=${s.json?.owner_id === fx.alice ? 'alice' : s.json?.owner_id}`,
  true,
  'info',
);
if (s.json?.id) {
  const b = await get('bob', `/api/tabs/${s.json.id}`);
  check(
    'SA2',
    'bob reads the sub-agent',
    '404',
    `${b.status} ${b.text.slice(0, 100)}`,
    b.status === 404,
  );
  fx.tab_alice_sub = s.json.id;
  writeFileSync(`${process.env.LIVE_ROOT}/fixture.json`, JSON.stringify(fx, null, 2));
}
