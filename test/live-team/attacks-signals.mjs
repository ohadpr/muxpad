// Activity signals: does a private chat's unread/attention/status leak through its team workspace rollup?
import { readFileSync } from 'node:fs';
import { check, get, post, sleep } from './lib.mjs';
const fx = JSON.parse(readFileSync(`${process.env.LIVE_ROOT}/fixture.json`));
const wsOf = async (who) =>
  ((await get(who, '/api/workspaces')).json ?? []).find?.((w) => w.id === fx.ws_alice) ?? null;
const pick = (w) =>
  w &&
  Object.fromEntries(
    Object.entries(w)
      .filter(([k]) => /unread|attention|status|agents|count|busy|tabs|last_activity/.test(k))
      .map(([k, v]) => [k, Array.isArray(v) ? v.length : v]),
  );
await post('alice', `/api/tabs/${fx.tab_alice_team}/seen`, {});
await post('alice', `/api/tabs/${fx.tab_alice_chat}/seen`, {});
await post('alice', `/api/tabs/${fx.tab_alice_priv}/seen`, {});
await sleep(300);
const before = pick(await wsOf('bob'));
await post('alice', `/api/tabs/${fx.tab_alice_priv}/unread`, {});
await post('alice', `/api/panes/${fx.pane_alice_priv}/input`, {
  text: 'sleep 3; printf "\\a"; echo BELL',
  enter: true,
});
await sleep(4500);
const after = pick(await wsOf('bob'));
check(
  'S1',
  "bob's rollup of alice's team workspace while only her PRIVATE tab changes",
  'identical',
  `before=${JSON.stringify(before)} after=${JSON.stringify(after)}`,
  JSON.stringify(before) === JSON.stringify(after),
);
const all = await get('bob', '/api/tabs/unread');
check(
  'S2',
  'bob /api/tabs/unread',
  'no alice private ids',
  all.text.slice(0, 200),
  !all.text.includes(fx.tab_alice_priv),
);
const boot = await get('bob', '/api/boot');
check(
  'S3',
  'bob /api/boot',
  'no alice private ids',
  `${boot.status} has=${boot.text.includes(fx.tab_alice_priv)}`,
  !boot.text.includes(fx.tab_alice_priv),
);
