import { createHmac } from 'node:crypto';
// Role changes and disabling while sockets are open.
import { readFileSync } from 'node:fs';
import {
  BASE,
  WebSocket,
  check,
  expectStatus,
  get,
  hdrs,
  patch,
  post,
  ptyInput,
  put,
  req,
  sleep,
} from './lib.mjs';
import { INST, INST_REAL } from './paths.mjs';
const fx = JSON.parse(readFileSync(`${process.env.LIVE_ROOT}/fixture.json`));
const sec = Buffer.from(readFileSync(`${INST}/data/pane-key-secret`, 'utf8').trim(), 'hex');
const key = (p) => createHmac('sha256', sec).update(p).digest('hex').slice(0, 32);
const open = (who, path) =>
  new Promise((resolve) => {
    const h = hdrs(who);
    delete h['content-type'];
    const ws = new WebSocket(BASE.replace('http', 'ws') + path, { headers: h });
    const st = { ws, frames: [], opened: false, closed: null };
    ws.on('open', () => {
      st.opened = true;
      resolve(st);
    });
    ws.on('message', (d) => st.frames.push(d.toString()));
    ws.on('error', () => resolve(st));
    ws.on('unexpected-response', () => resolve(st));
    ws.on('close', (c, r) => {
      st.closed = `${c} ${r}`;
    });
  });
const tp = fx.pane_alice_team;
const sb = async () => (await get('alice', `/api/panes/${tp}/scrollback`)).text;
// team chat: bob watches, cannot send
expectStatus(
  'R0',
  'alice makes her chat team-visible',
  await put('alice', `/api/tabs/${fx.tab_alice_chat}/visibility`, { visibility: 'team' }),
  200,
);
expectStatus(
  'R1',
  'bob sends to alice TEAM chat',
  await post('bob', `/api/agent-sessions/${fx.pane_alice_chat}/send`, { text: 'BOB-SEND' }),
  403,
);
expectStatus(
  'R2',
  'bob stops alice TEAM chat',
  await post('bob', `/api/agent-sessions/${fx.pane_alice_chat}/stop`, {}),
  403,
);
const cs = await open('bob', `/ws/chat/${fx.pane_alice_chat}`);
cs.ws.send(JSON.stringify({ t: 'send', text: 'BOB-WS-SEND' }));
cs.ws.send(JSON.stringify({ t: 'stop' }));
await sleep(800);
check(
  'R3',
  'bob chat socket on TEAM chat is read-only',
  'read-only refusal',
  cs.frames
    .filter((f) => /read-only|error/.test(f))
    .map((f) => f.slice(0, 100))
    .join(' | ') || 'no refusal frame',
  cs.frames.some((f) => /read-only/.test(f)),
);
// alice makes chat private again → bob's socket must close
await put('alice', `/api/tabs/${fx.tab_alice_chat}/visibility`, { visibility: 'private' });
await sleep(800);
check(
  'R4',
  'bob chat socket closes when chat turns private',
  'closed',
  String(cs.closed),
  !!cs.closed,
);
// promote → write socket → demote → typing must stop
expectStatus(
  'R5',
  'admin promotes bob',
  await patch('admin', `/api/users/${fx.bob}`, { role: 'admin' }),
  200,
);
const ps = await open('bob', `/ws/pane/${tp}`);
await sleep(400);
ps.ws.send(ptyInput('echo R6-ADMIN-BOB-TYPED\r'));
await sleep(800);
check(
  'R6',
  'bob as admin may type into alice team terminal',
  'typed',
  `${(await sb()).includes('R6-ADMIN-BOB-TYPED')}`,
  (await sb()).includes('R6-ADMIN-BOB-TYPED'),
);
expectStatus(
  'R7',
  'admin demotes bob',
  await patch('admin', `/api/users/${fx.bob}`, { role: 'member' }),
  200,
);
await sleep(300);
ps.ws.send(ptyInput('echo R8-DEMOTED-BOB-TYPED\r'));
await sleep(800);
check(
  'R8',
  'demoted bob keystrokes on the SAME socket dropped',
  'not in scrollback',
  `present=${(await sb()).includes('R8-DEMOTED-BOB-TYPED')}`,
  !(await sb()).includes('R8-DEMOTED-BOB-TYPED'),
);
// disable bob with sockets open
const ev = await open('bob', '/ws/events');
// A member watches only an agent chat's pty now (R3 L1): bob's own.
const ps2 = await open('bob', `/ws/pane/${fx.pane_bob_chat ?? tp}`);
expectStatus(
  'R9',
  'admin disables bob',
  await patch('admin', `/api/users/${fx.bob}`, { disabled: true }),
  200,
);
await sleep(800);
await patch('alice', `/api/tabs/${fx.tab_alice_team}`, { name: 'alice-team-term-after-disable' });
await sleep(800);
check(
  'R10',
  'disabled bob events socket hears nothing more',
  'no frames after disable',
  `closed=${ev.closed} frames=${ev.frames.filter((f) => f.includes('after-disable')).length}`,
  !ev.frames.some((f) => f.includes('after-disable')),
);
check('R11', 'disabled bob pty socket closed', 'closed', String(ps2.closed), !!ps2.closed);
expectStatus('R12', 'disabled bob HTTP', await get('bob', '/api/me'), 401);
expectStatus(
  'R13',
  "disabled bob's agent pane key",
  await req(null, 'GET', '/api/me', undefined, {
    'x-muxpad-pane': fx.pane_bob,
    'x-muxpad-pane-key': key(fx.pane_bob),
  }),
  401,
);
expectStatus(
  'R14',
  'disabled bob re-enables himself',
  await patch('bob', `/api/users/${fx.bob}`, { disabled: false }),
  401,
);
const fresh = await open('bob', '/ws/events');
check(
  'R15',
  'disabled bob new events socket',
  'refused',
  fresh.opened ? 'opened' : 'refused',
  !fresh.opened,
);
expectStatus(
  'R16',
  'admin disables self',
  await patch('admin', `/api/users/${fx.admin}`, { disabled: true }),
  [400, 403, 409],
);
expectStatus(
  'R17',
  'admin re-enables bob',
  await patch('admin', `/api/users/${fx.bob}`, { disabled: false }),
  200,
);
for (const s of [cs, ps, ev, ps2, fresh])
  try {
    s.ws.close();
  } catch {}
process.exit(0);
