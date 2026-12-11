// Create the fixture: alice's private + team chats, bob's chat, admin's. Writes fixture.json.
import { writeFileSync } from 'node:fs';
import { get, patch, post, put } from './lib.mjs';
import { INST, INST_REAL } from './paths.mjs';
const W = `${INST}/work`;
const fx = {};
for (const w of ['admin', 'alice', 'bob']) fx[w] = (await get(w, '/api/me')).json.user.id;
// Review R3 (L1): members get no terminal in team mode. The fixture still
// needs terminals OWNED by alice and bob (one made before an upgrade, or
// handed to them), so both are admins while it is built; seed.mjs demotes
// them, and every attack runs against two plain members.
for (const w of ['alice', 'bob'])
  console.log('promote', w, (await patch('admin', `/api/users/${fx[w]}`, { role: 'admin' })).status);
const ws = await post('alice', '/api/workspaces', { name: 'alice-ws' });
console.log('ws', ws.status, ws.text.slice(0, 200));
fx.ws_alice = ws.json.id;
const wsPriv = await post('alice', '/api/workspaces', { name: 'alice-private-ws' });
fx.ws_alice_priv = wsPriv.json.id;
console.log(
  'ws priv vis',
  (await put('alice', `/api/workspaces/${fx.ws_alice_priv}/visibility`, { visibility: 'private' }))
    .text,
);
const mk = async (who, wsId, name, bootstrap, cwd) => {
  const r = await post(who, '/api/tabs', { workspace_id: wsId, name, bootstrap, cwd });
  console.log('tab', who, name, r.status, r.text.slice(0, 300));
  return r.json;
};
const tp = await mk('alice', fx.ws_alice, 'alice-secret-term', 'shell', `${W}/alice`);
fx.tab_alice_priv = tp.id ?? tp.tab?.id;
fx.tab_alice_priv_obj = tp;
console.log(
  'vis',
  (await put('alice', `/api/tabs/${fx.tab_alice_priv}/visibility`, { visibility: 'private' })).text,
);
const tc = await mk('alice', fx.ws_alice, 'alice-secret-chat', 'agent', `${W}/alice`);
fx.tab_alice_chat = tc.id ?? tc.tab?.id;
fx.tab_alice_chat_obj = tc;
console.log(
  'vis',
  (await put('alice', `/api/tabs/${fx.tab_alice_chat}/visibility`, { visibility: 'private' })).text,
);
const tt = await mk('alice', fx.ws_alice, 'alice-team-term', 'shell', `${W}/alice`);
fx.tab_alice_team = tt.id ?? tt.tab?.id;
fx.tab_alice_team_obj = tt;
const ti = await mk('alice', fx.ws_alice_priv, 'alice-in-private-ws', 'shell', `${W}/alice`);
fx.tab_alice_inprivws = ti.id ?? ti.tab?.id;
fx.tab_alice_inprivws_obj = ti;
const wsb = await post('bob', '/api/workspaces', { name: 'bob-ws' });
fx.ws_bob = wsb.json.id;
const tb = await mk('bob', fx.ws_bob, 'bob-term', 'shell', `${W}/bob`);
fx.tab_bob = tb.id ?? tb.tab?.id;
fx.tab_bob_obj = tb;
writeFileSync(`${process.env.LIVE_ROOT}/fixture.json`, JSON.stringify(fx, null, 2));
