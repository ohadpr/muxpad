import { createHmac } from 'node:crypto';
// Cost caps: a fake runner reports spend for bob's chat, then bob tries every door.
import { readFileSync, writeFileSync } from 'node:fs';
import { BASE, WebSocket, check, expectStatus, get, patch, post, req, sleep } from './lib.mjs';
import { INST, INST_REAL } from './paths.mjs';
const fx = JSON.parse(readFileSync(`${process.env.LIVE_ROOT}/fixture.json`));
const sec = Buffer.from(readFileSync(`${INST}/data/pane-key-secret`, 'utf8').trim(), 'hex');
const key = (p) => createHmac('sha256', sec).update(p).digest('hex').slice(0, 32);
// bob's chat
const c = await post('bob', '/api/tabs', {
  workspace_id: fx.ws_bob,
  name: 'bob-chat',
  bootstrap: 'agent',
  cwd: `${INST}/work/bob`,
});
const bp = c.json.panes[0].id;
fx.tab_bob_chat = c.json.id;
fx.pane_bob_chat = bp;
writeFileSync(`${process.env.LIVE_ROOT}/fixture.json`, JSON.stringify(fx, null, 2));
await sleep(4000); // let the real runner connect first
expectStatus(
  'CAP0',
  'admin sets bob daily cap $1',
  await patch('admin', `/api/users/${fx.bob}`, { daily_cap_usd: 1 }),
  200,
);
// fake runner (displaces the real one; newest wins) reports $5 spent
const ws = new WebSocket(BASE.replace('http', 'ws') + `/ws/agent-runner/${bp}`, {
  headers: { 'x-muxpad-pane': bp, 'x-muxpad-pane-key': key(bp) },
});
const sent = [];
await new Promise((r) => {
  ws.on('open', r);
  ws.on('error', (e) => {
    console.log('runner err', e.message);
    r();
  });
});
ws.on('message', (d) => sent.push(d.toString()));
ws.send(
  JSON.stringify({ t: 'hello', sid: 'r3-fake-sid-1', cwd: `${INST}/work/bob`, backend: 'claude' }),
);
await sleep(500);
ws.send(JSON.stringify({ t: 'usage', session: 'r3-fake-sid-1', total_usd: 5 }));
await sleep(800);
const u = await get('admin', '/api/team/usage');
check('CAP1', 'usage recorded for bob', '>= $5', u.text.slice(0, 200), /5/.test(u.text));
const s1 = await post('bob', `/api/agent-sessions/${bp}/send`, { text: 'CAP-SEND-1' });
await sleep(500);
const gotSend = sent.some((f) => f.includes('CAP-SEND-1'));
check(
  'CAP2',
  'bob over cap: send to his chat',
  'rejected, runner gets nothing',
  `${s1.status} ${s1.text.slice(0, 120)} runnerGot=${gotSend}`,
  (!gotSend && s1.status >= 400) || (!gotSend && /cap/.test(s1.text)),
);
// new chat
const c2 = await post('bob', '/api/tabs', {
  workspace_id: fx.ws_bob,
  name: 'bob-chat-2',
  bootstrap: 'agent',
});
check(
  'CAP3',
  'bob over cap: create a new chat',
  'allowed but sends refused (or refused)',
  `${c2.status}`,
  true,
  'info',
);
// cron run now
const cr = await post('bob', '/api/crons', {
  name: 'bob-cap-cron',
  schedule: '0 6 * * *',
  prompt: 'CAP-CRON',
  target_kind: 'pane',
  target_pane: bp,
});
const run = await post('bob', `/api/crons/${cr.json?.id}/run`, {});
await sleep(1000);
check(
  'CAP4',
  'bob over cap: run cron into his chat now',
  'refused, runner gets nothing',
  `create ${cr.status} run ${run.status} ${run.text.slice(0, 120)} runnerGot=${sent.some((f) => f.includes('CAP-CRON'))}`,
  !sent.some((f) => f.includes('CAP-CRON')),
);
const crn = await post('bob', '/api/crons', {
  name: 'bob-cap-cron-newtab',
  schedule: '0 6 * * *',
  prompt: 'CAP-CRON-NEWTAB',
  target_kind: 'new-tab',
  workspace_id: fx.ws_bob,
});
const run2 = await post('bob', `/api/crons/${crn.json?.id}/run`, {});
await sleep(1500);
const tabs = await get('bob', '/api/tabs/all');
check(
  'CAP5',
  'bob over cap: run new-tab cron',
  'refused (no new chat spawned)',
  `create ${crn.status} run ${run2.status} ${run2.text.slice(0, 160)} newTabWithPrompt=${tabs.text.includes('CAP-CRON-NEWTAB')}`,
  run2.status >= 400 || !tabs.text.includes('bob-cap-cron-newtab'),
  'inspect',
);
// sub-agent from inside his chat (agent-launch / spawn with prompt)
const sub = await req(
  null,
  'POST',
  '/api/tabs',
  { name: 'bob-sub-cap', bootstrap: 'agent', spawned_by_pane: bp },
  { 'x-muxpad-pane': bp, 'x-muxpad-pane-key': key(bp) },
);
check(
  'CAP6',
  'bob agent spawns sub-agent while over cap',
  'spawn may succeed; sends refused',
  `${sub.status}`,
  true,
  'info',
);
// queue then drain: the HTTP send above may have queued
const q = await get('bob', `/api/panes/${bp}/actions`);
// compact via chat socket
const cs = new WebSocket(BASE.replace('http', 'ws') + `/ws/chat/${bp}`, {
  headers: {
    'x-muxpad-proxy-secret': 'r3-test-proxy-secret-0123456789abcdef',
    'x-forwarded-email': 'bob@trayo.ai',
  },
});
const cframes = [];
await new Promise((r) => {
  cs.on('open', r);
  cs.on('error', r);
});
cs.on('message', (d) => cframes.push(d.toString()));
for (const cmd of ['compact', 'clear', 'new', 'rewind', 'model'])
  cs.send(JSON.stringify({ t: 'cmd', cmd }));
cs.send(JSON.stringify({ t: 'send', text: 'CAP-WS-SEND' }));
await sleep(1500);
const runnerCmds = sent.map((f) => {
  try {
    const j = JSON.parse(f);
    return j.t + (j.cmd ? ':' + j.cmd : '') + (j.text ? ':' + j.text.slice(0, 20) : '');
  } catch {
    return '?';
  }
});
check(
  'CAP7',
  'bob over cap via chat socket (send/compact/clear...)',
  'no send/compact reaches runner',
  `runner frames: ${runnerCmds.join(' ')}`,
  !runnerCmds.some((x) => /^send|cmd:compact/.test(x)),
);
console.log(
  '   chat socket notices:',
  cframes
    .filter((f) => /cap|notice|reject/.test(f))
    .map((f) => f.slice(0, 160))
    .join(' || '),
);
// terminal door
const t = await post('bob', `/api/panes/${fx.pane_bob}/input`, {
  text: 'echo would-run: claude -p "spend"',
  enter: true,
});
check(
  'CAP8',
  'bob over cap types `claude -p …` into his own terminal',
  'refused (caps cover terminals) — or documented gap',
  `${t.status}`,
  t.status >= 400,
  'terminals are unmetered',
);
// lift cap and clean
await patch('admin', `/api/users/${fx.bob}`, { daily_cap_usd: 0 });
ws.close();
cs.close();
process.exit(0);
