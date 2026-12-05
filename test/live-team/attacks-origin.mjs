// Cross-site request forgery / cross-site WebSocket hijack as a signed-in bob.
import { readFileSync } from 'node:fs';
import { BASE, WebSocket, check, hdrs, req } from './lib.mjs';
const fx = JSON.parse(readFileSync(`${process.env.LIVE_ROOT}/fixture.json`));
for (const [id, ct, extra] of [
  ['X1', 'text/plain', { origin: 'https://evil.example' }],
  ['X2', 'application/json', { origin: 'https://evil.example' }],
  ['X3', 'text/plain', { 'sec-fetch-site': 'cross-site' }],
  ['X4', 'text/plain', { origin: 'null' }],
  ['X5', 'text/plain', { origin: 'https://127.0.0.1.evil.example' }],
]) {
  const r = await req(
    'bob',
    'POST',
    `/api/panes/${fx.pane_bob}/input`,
    JSON.stringify({ text: 'echo CSRF', enter: true }),
    { 'content-type': ct, ...extra },
  );
  check(
    id,
    `cross-site POST into bob's terminal (${JSON.stringify(extra)})`,
    '403',
    `${r.status}`,
    r.status === 403,
  );
}
for (const [id, origin] of [
  ['X6', 'https://evil.example'],
  ['X7', 'null'],
]) {
  const h = hdrs('bob');
  delete h['content-type'];
  h.origin = origin;
  const st = await new Promise((res) => {
    const ws = new WebSocket(BASE.replace('http', 'ws') + `/ws/pane/${fx.pane_bob}`, {
      headers: h,
    });
    ws.on('open', () => {
      ws.close();
      res('OPENED');
    });
    ws.on('unexpected-response', (_q, r) => res(`HTTP ${r.statusCode}`));
    ws.on('error', (e) => res(e.message));
  });
  check(
    id,
    `cross-site WebSocket to bob's terminal (Origin ${origin})`,
    'refused',
    st,
    st !== 'OPENED',
  );
}
process.exit(0);
