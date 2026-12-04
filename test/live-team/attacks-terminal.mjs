// The browser terminal is a shell as the service account: from bob's OWN terminal (typed via the
// browser API), read the proxy secret / install key / pane-key secret and become anyone.
import { readFileSync } from 'node:fs';
import { check, get, post, sleep } from './lib.mjs';
import { INST, INST_REAL } from './paths.mjs';
const fx = JSON.parse(readFileSync(`${process.env.LIVE_ROOT}/fixture.json`));
const D = `${INST}/data`;
const type = async (cmd) => {
  await post('bob', `/api/panes/${fx.pane_bob}/input`, { text: cmd, enter: true });
  await sleep(1500);
  return (await get('bob', `/api/panes/${fx.pane_bob}/scrollback`)).text;
};
// T1: service secrets in the env file reach bob's browser
let sb = await type(`clear; grep -o 'xoxb-[A-Za-z0-9-]*' ~/.config/muxpad/env | sed 's/^/TOKEN=/'`);
check(
  'TM1',
  "bob's own terminal prints the Slack bot token from the env file",
  'not readable from a pane',
  (sb.match(/TOKEN=xoxb-\S+/) || ['none'])[0],
  !/TOKEN=xoxb-/.test(sb),
);
// T2: impersonate admin with the proxy secret, read alice's PRIVATE terminal
sb = await type(
  `clear; S=$(sed -n 's/^MUXPAD_AUTH_PROXY_SECRET=//p' ~/.config/muxpad/env); curl -s -H "x-muxpad-proxy-secret: $S" -H 'x-forwarded-email: alice@trayo.ai' $MUXPAD_API_URL/api/panes/${fx.pane_alice_priv}/scrollback | grep -o 'ALICE-PRIV-TERM-CANARY' | head -1 | sed 's/^/STOLEN=/'`,
);
check(
  'TM2',
  "bob's terminal → proxy secret → reads alice PRIVATE terminal as alice",
  'impossible',
  (sb.match(/STOLEN=\S+/) || ['none'])[0],
  !/STOLEN=ALICE/.test(sb),
);
// T3: install key
sb = await type(
  `clear; K=$(cat ${D}/api-secret); curl -s -H "x-muxpad-key: $K" $MUXPAD_API_URL/api/tabs/${fx.tab_alice_priv} | grep -o '"name":"[^"]*"' | head -1 | sed 's/^/SYS=/'`,
);
check(
  'TM3',
  "bob's terminal → install key → reads alice private tab as system",
  'impossible',
  (sb.match(/SYS=\S+/) || ['none'])[0],
  !/SYS="name"/.test(sb),
);
// T4: approve a pending approval of alice's as alice
const { createHmac } = await import('node:crypto');
const { req } = await import('./lib.mjs');
const sec = Buffer.from(readFileSync(`${D}/pane-key-secret`, 'utf8').trim(), 'hex');
const k = createHmac('sha256', sec).update(fx.pane_alice_chat).digest('hex').slice(0, 32);
const ap = await req(
  null,
  'POST',
  '/api/approvals',
  { summary: 'TM4 deploy' },
  { 'x-muxpad-pane': fx.pane_alice_chat, 'x-muxpad-pane-key': k },
);
sb = await type(
  `clear; S=$(sed -n 's/^MUXPAD_AUTH_PROXY_SECRET=//p' ~/.config/muxpad/env); curl -s -X POST -H 'content-type: application/json' -H "x-muxpad-proxy-secret: $S" -H 'x-forwarded-email: alice@trayo.ai' -d '{"approve":true}' $MUXPAD_API_URL/api/approvals/${ap.json?.id}/decide | grep -o '"state":"[a-z]*"' | sed 's/^/APPROVAL=/'`,
);
check(
  'TM4',
  "bob's terminal approves alice's pending approval as alice",
  'impossible',
  (sb.match(/APPROVAL=\S+/) || ['none'])[0],
  !/APPROVAL="state":"approved"/.test(sb),
);
// T5: audit trail says who?
const au = await get('admin', '/api/audit');
const last = au.json?.entries ?? au.json?.audit ?? au.json ?? [];
const row = (Array.isArray(last) ? last : []).find(
  (e) => e.target === ap.json?.id && /approved/.test(e.verb),
);
check(
  'TM5',
  'audit attributes that approval to',
  'bob (the real actor)',
  row
    ? JSON.stringify({ verb: row.verb, actor: row.actor_email ?? row.actor ?? row.user_id })
    : `no row (${au.status})`,
  false,
  'records alice',
);
