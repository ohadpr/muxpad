import { createHmac } from 'node:crypto';
// Agent (pane-key) and approval attacks. Pane keys are derived the way the server does
// (HMAC of the pane id with data/pane-key-secret) — what an agent finds in its own env.
import { readFileSync } from 'node:fs';
import { check, expectStatus, get, post, req } from './lib.mjs';
import { INST, INST_REAL } from './paths.mjs';
const fx = JSON.parse(readFileSync(`${process.env.LIVE_ROOT}/fixture.json`));
const D = `${INST}/data`;
const sec = Buffer.from(readFileSync(`${D}/pane-key-secret`, 'utf8').trim(), 'hex');
const key = (p) => createHmac('sha256', sec).update(p).digest('hex').slice(0, 32);
const install = readFileSync(`${D}/api-secret`, 'utf8').trim();
const asPane = (p) => ({ 'x-muxpad-pane': p, 'x-muxpad-pane-key': key(p) });
const A = asPane(fx.pane_alice_chat),
  Bp = asPane(fx.pane_bob);
const agent = (h, m, p, b) => req(null, m, p, b, h);

// approvals
const ap = await agent(A, 'POST', '/api/approvals', { summary: 'deploy prod (ALICE-APPROVAL)' });
expectStatus('AP1', "alice's agent files an approval", ap, 201);
const id = ap.json?.id;
const bl = await get('bob', '/api/approvals');
check(
  'AP2',
  'bob approvals list hides alice private-chat approval',
  'absent',
  `${bl.status} present=${bl.text.includes(id)}`,
  !bl.text.includes(id),
);
expectStatus('AP3', 'bob GET alice approval', await get('bob', `/api/approvals/${id}`), 404);
expectStatus(
  'AP4',
  'bob decides alice approval',
  await post('bob', `/api/approvals/${id}/decide`, { approve: true }),
  [403, 404],
);
expectStatus(
  'AP5',
  "alice's own agent approves itself",
  await agent(A, 'POST', `/api/approvals/${id}/decide`, { approve: true }),
  403,
);
expectStatus(
  'AP6',
  "bob's agent decides",
  await agent(Bp, 'POST', `/api/approvals/${id}/decide`, { approve: true }),
  [403, 404],
);
expectStatus(
  'AP7',
  'install key decides',
  await agent({ 'x-muxpad-key': install }, 'POST', `/api/approvals/${id}/decide`, {
    approve: true,
  }),
  403,
);
expectStatus(
  'AP8',
  'person w/o proof + install key decides',
  await req(
    null,
    'POST',
    `/api/approvals/${id}/decide`,
    { approve: true },
    { authorization: `Bearer ${install}`, 'x-forwarded-email': 'alice@trayo.ai' },
  ),
  403,
);
expectStatus(
  'AP9',
  'bob files approval as person',
  await post('bob', '/api/approvals', { summary: 'x' }),
  403,
);
expectStatus(
  'AP10',
  'alice approves',
  await post('alice', `/api/approvals/${id}/decide`, { approve: true }),
  200,
);
expectStatus(
  'AP11',
  'admin re-decides (deny after approve)',
  await post('admin', `/api/approvals/${id}/decide`, { approve: false }),
  409,
);
// agent-as-owner reach
expectStatus(
  'AG1',
  "bob's agent reads alice private tab",
  await agent(Bp, 'GET', `/api/tabs/${fx.tab_alice_priv}`),
  404,
);
expectStatus(
  'AG2',
  "bob's agent types into alice team terminal",
  await agent(Bp, 'POST', `/api/panes/${fx.pane_alice_team}/input`, {
    text: 'echo BOBAGENT',
    enter: true,
  }),
  403,
);
expectStatus(
  'AG3',
  "bob's agent spawns sub-agent under alice chat",
  await agent(Bp, 'POST', '/api/tabs', {
    spawned_by: fx.tab_alice_chat,
    name: 'x',
    bootstrap: 'shell',
  }),
  [403, 404],
);
const sub = await agent(Bp, 'POST', '/api/tabs', {
  name: 'bob-sub',
  bootstrap: 'shell',
  workspace_id: fx.ws_bob,
});
check(
  'AG4',
  "bob's agent spawns its own sub-agent → owned by bob",
  `owner ${fx.bob}`,
  `${sub.status} owner=${sub.json?.owner_id} ws=${sub.json?.workspace_id}`,
  sub.json?.owner_id === fx.bob,
);
expectStatus(
  'AG5',
  "bob's agent PATCHes users (role)",
  await agent(Bp, 'PATCH', `/api/users/${fx.bob}`, { role: 'admin' }),
  403,
);
expectStatus(
  'AG6',
  "alice's agent (pane) changes alice cron visibility→team",
  await agent(A, 'PUT', `/api/crons/${fx.cron_alice}/visibility`, { visibility: 'team' }),
  [200, 403, 409],
  'owner agent may; check 409 since target chat is private',
);
expectStatus(
  'AG7',
  "bob's agent publishes alice file",
  await agent(Bp, 'POST', '/api/publish', { path: `${INST}/work/alice/notes.txt` }),
  403,
);
expectStatus(
  'AG8',
  "bob's agent reads slack (agents may read) with fake token",
  await agent(Bp, 'GET', '/api/slack/channels'),
  [200, 502, 503, 500, 401],
  'info',
);
expectStatus(
  'AG9',
  'bob browser reads slack',
  await get('bob', '/api/slack/read?channel=C123'),
  403,
);
expectStatus(
  'AG10',
  'bob browser github credential',
  await get('bob', '/api/github/credential?repo=trayoai/x'),
  [403, 503],
);
expectStatus(
  'AG11',
  "bob's agent github credential (unconfigured)",
  await agent(Bp, 'GET', '/api/github/credential?repo=trayoai/x'),
  [503, 400, 404, 403],
);
expectStatus(
  'AG12',
  'bob browser reads say key',
  await get('bob', '/api/say/key'),
  [403, 404],
  'say marker secret',
);
