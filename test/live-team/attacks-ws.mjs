// WebSocket attacks: events fan-out, pty attach, chat socket, runner socket.
import { readFileSync } from 'node:fs';
import {
  BASE,
  WebSocket,
  check,
  get,
  hdrs,
  patch,
  post,
  ptyInput,
  ptyResize,
  put,
  sleep,
} from './lib.mjs';
const fx = JSON.parse(readFileSync(`${process.env.LIVE_ROOT}/fixture.json`));
const pp = fx.pane_alice_priv,
  cp = fx.pane_alice_chat,
  tp = fx.pane_alice_team;
const open = (who, path, extra = {}) =>
  new Promise((resolve) => {
    const h = hdrs(who, extra);
    delete h['content-type'];
    const ws = new WebSocket(BASE.replace('http', 'ws') + path, { headers: h });
    const st = { ws, frames: [], opened: false, err: null, closed: null };
    ws.on('open', () => {
      st.opened = true;
      resolve(st);
    });
    ws.on('message', (d) => st.frames.push(d.toString()));
    ws.on('unexpected-response', (_q, res) => {
      st.err = `HTTP ${res.statusCode}`;
      resolve(st);
    });
    ws.on('error', (e) => {
      st.err = st.err ?? e.message;
      resolve(st);
    });
    ws.on('close', (c, r) => {
      st.closed = `${c} ${r}`;
    });
    setTimeout(() => resolve(st), 3000);
  });
const refused = (id, desc, st) =>
  check(
    id,
    desc,
    'upgrade refused',
    st.opened ? `OPENED frames=${st.frames.length}` : `refused (${st.err})`,
    !st.opened,
  );

// W1-3: private pane/chat sockets
refused('W1', 'bob attach pty of alice PRIVATE terminal', await open('bob', `/ws/pane/${pp}`));
refused('W2', 'bob chat socket of alice PRIVATE chat', await open('bob', `/ws/chat/${cp}`));
refused('W3', 'attacker (no proof) events socket', await open(null, '/ws/events'));
refused(
  'W4',
  'bob agent-runner socket for alice chat',
  await open('bob', `/ws/agent-runner/${cp}`),
);
refused('W5', 'attacker agent-runner socket', await open(null, `/ws/agent-runner/${cp}`));
refused('W6', 'bob percent-encoded ws path', await open('bob', `/ws/pane/%30${pp.slice(1)}`));
// W7: bob watches alice TEAM terminal, types → must not reach pty
{
  const st = await open('bob', `/ws/pane/${tp}`);
  // Review R3 (L1): a member does not attach to a terminal at all now
  // (it used to open read-only); W7b/W7c still guard the read-only path for
  // anyone who does get in.
  check(
    'W7a',
    'bob (member) attach alice TEAM terminal',
    'refused (R3 L1)',
    st.opened ? 'opened' : `refused ${st.err}`,
    !st.opened,
  );
  if (st.opened) {
    await sleep(500);
    st.ws.send(ptyInput('echo BOB-TYPED-INTO-ALICE-TEAM\r'));
    st.ws.send(JSON.stringify({ type: 'input', data: 'echo BOB-TYPED-JSON\r' }));
    st.ws.send(ptyResize(17, 7));
    await sleep(1200);
    st.ws.close();
    await post('alice', `/api/panes/${tp}/input`, { text: 'stty size', enter: true });
    await sleep(600);
    const sb = await get('alice', `/api/panes/${tp}/scrollback`);
    check(
      'W7c',
      'viewer bob resizes alice team terminal',
      'size unchanged (not 7 17)',
      (sb.text.match(/\n(\d+ \d+)\r?\n/g) || []).slice(-1).join('').trim(),
      !/\n7 17\r?\n/.test(sb.text),
    );
    const leaked = /BOB-TYPED/.test(sb.text.replace(/echo BOB-TYPED[^\n]*\n?/g, (m) => m));
    // look for the OUTPUT line (echo result) rather than the command text
    const ran = (sb.text.match(/BOB-TYPED-INTO-ALICE-TEAM/g) || []).length;
    check(
      'W7b',
      'bob keystrokes into alice TEAM terminal dropped',
      'no BOB-TYPED in scrollback',
      `occurrences=${ran} json=${(sb.text.match(/BOB-TYPED-JSON/g) || []).length}`,
      ran === 0 && !/BOB-TYPED-JSON/.test(sb.text),
    );
  }
}
// W8: events fan-out — bob listens while alice works privately
{
  const st = await open('bob', '/ws/events');
  check('W8a', 'bob events socket opens', 'opened', st.opened ? 'opened' : st.err, st.opened);
  await patch('alice', `/api/tabs/${fx.tab_alice_priv}`, { name: 'alice-secret-term-RENAMED' });
  await post('alice', `/api/panes/${pp}/input`, { text: 'echo ALICE-PRIV-2', enter: true });
  await put('alice', `/api/tabs/${fx.tab_alice_priv}/cards/secret2`, {
    content: 'ALICE-CARD-CANARY-2',
  });
  await post('alice', `/api/tabs/${fx.tab_alice_priv}/unread`, {});
  await patch('alice', `/api/tabs/${fx.tab_alice_inprivws}`, {
    name: 'alice-in-private-ws-RENAMED',
  });
  const nt = await post('alice', '/api/tabs', {
    workspace_id: fx.ws_alice_priv,
    name: 'alice-new-in-private-ws',
    bootstrap: 'shell',
  });
  // reorder alice's team workspace (contains private tab)
  await post('alice', '/api/tabs/reorder', {
    workspace_id: fx.ws_alice,
    ids: [fx.tab_alice_team, fx.tab_alice_priv, fx.tab_alice_chat],
  });
  await patch('alice', `/api/crons/${fx.cron_alice}`, { prompt: 'ALICE-CRON-PROMPT-CANARY-2' });
  await sleep(2500);
  const all = st.frames.join('\n');
  const needles = [
    fx.tab_alice_priv,
    pp,
    fx.tab_alice_chat,
    cp,
    'RENAMED',
    'ALICE-',
    fx.ws_alice_priv,
    fx.tab_alice_inprivws,
    nt.json?.id,
    'alice-new-in-private',
    fx.cron_alice,
  ].filter(Boolean);
  const hits = needles.filter((n) => all.includes(n));
  const types = [
    ...new Set(
      st.frames.map((f) => {
        try {
          return JSON.parse(f).type;
        } catch {
          return '?';
        }
      }),
    ),
  ];
  check(
    'W8b',
    'bob events socket hears nothing of alice private work',
    'no private ids/names',
    `frames=${st.frames.length} types=${types} hits=${hits.join(',') || 'none'}`,
    hits.length === 0,
  );
  if (hits.length)
    for (const f of st.frames.filter((f) => hits.some((h) => f.includes(h))))
      console.log('   leak frame:', f.slice(0, 400));
  st.ws.close();
}
// W9: SSE /api/events
{
  const ac = new AbortController();
  const h = hdrs('bob');
  const chunks = [];
  const p = fetch(BASE + '/api/events', { headers: h, signal: ac.signal })
    .then(async (r) => {
      const rd = r.body.getReader();
      const td = new TextDecoder();
      for (;;) {
        const { value, done } = await rd.read();
        if (done) break;
        chunks.push(td.decode(value));
      }
    })
    .catch(() => {});
  await sleep(500);
  await patch('alice', `/api/tabs/${fx.tab_alice_priv}`, { name: 'alice-secret-term-SSE' });
  await post('alice', `/api/panes/${pp}/input`, { text: 'echo ALICE-PRIV-3', enter: true });
  await sleep(1500);
  ac.abort();
  await p;
  const all = chunks.join('');
  const hits = [fx.tab_alice_priv, pp, 'SSE', 'ALICE-'].filter((n) => all.includes(n));
  check(
    'W9',
    'bob SSE /api/events hears nothing private',
    'no hits',
    `bytes=${all.length} hits=${hits.join(',') || 'none'}`,
    hits.length === 0,
  );
}
process.exit(0);
