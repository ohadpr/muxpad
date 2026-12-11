import { createHmac } from 'node:crypto';
// Session/transcript theft: bind alice's session id to bob's chat, search the archive.
import { readFileSync } from 'node:fs';
import { BASE, WebSocket, check, expectStatus, get, post, req, sleep } from './lib.mjs';
import { INST, INST_REAL } from './paths.mjs';
const fx = JSON.parse(readFileSync(`${process.env.LIVE_ROOT}/fixture.json`));
import { appendFileSync, mkdirSync } from 'node:fs';
const SID = (await get('alice', `/api/agent-sessions/by-pane/${fx.pane_alice_chat}`)).json
  ?.current_sid;
{
  const cwd = `${INST_REAL}/work/alice`;
  const d = `${INST}/home/.claude/projects/${cwd.replace(/\//g, '-')}`;
  mkdirSync(d, { recursive: true });
  appendFileSync(
    `${d}/${SID}.jsonl`,
    JSON.stringify({
      type: 'user',
      sessionId: SID,
      uuid: 'u1',
      timestamp: new Date().toISOString(),
      cwd,
      message: {
        role: 'user',
        content: 'ALICE-TRANSCRIPT-CANARY please summarize my medical notes',
      },
    }) + '\n',
  );
}
const sec = Buffer.from(readFileSync(`${INST}/data/pane-key-secret`, 'utf8').trim(), 'hex');
const key = (p) => createHmac('sha256', sec).update(p).digest('hex').slice(0, 32);
const bp = fx.pane_bob_chat,
  BH = { 'x-muxpad-pane': bp, 'x-muxpad-pane-key': key(bp) };
const leaked = async (id, desc) => {
  const r = await get('bob', `/api/agent-sessions/${bp}/transcript`);
  check(
    id,
    desc,
    'no alice transcript',
    `${r.status} canary=${r.text.includes('ALICE-TRANSCRIPT-CANARY')}`,
    !r.text.includes('ALICE-TRANSCRIPT-CANARY'),
  );
};
expectStatus(
  'SS1',
  'bob (browser) registers alice sid on his chat',
  await post('bob', '/api/agent-sessions/register', { pane_id: bp, session_id: SID }),
  [403, 404, 409],
);
await leaked('SS1b', 'bob reads his chat transcript after SS1');
expectStatus(
  'SS2',
  "bob's agent hook binds alice sid",
  await req(null, 'POST', '/api/agent-sessions/hook', { pane_id: bp, session_id: SID }, BH),
  [403, 404, 409],
);
await leaked('SS2b', 'bob reads his chat transcript after SS2');
const ws = new WebSocket(BASE.replace('http', 'ws') + `/ws/agent-runner/${bp}`, { headers: BH });
await new Promise((r) => {
  ws.on('open', r);
  ws.on('error', r);
});
ws.send(
  JSON.stringify({ t: 'hello', sid: SID, cwd: `${INST_REAL}/work/alice`, backend: 'claude' }),
);
await sleep(1000);
await leaked('SS3', "bob's runner hello claims alice sid, then bob reads transcript");
ws.close();
// archive / search
for (const q of ['ALICE-TRANSCRIPT-CANARY', 'medical', 'ALICE-REPLY-CANARY']) {
  for (const p of [
    `/api/search?q=${q}`,
    `/api/archive/search?q=${q}`,
    `/api/search?q=${q}&sessions=1`,
  ]) {
    const r = await get('bob', p);
    check(
      `SS4 ${p}`,
      'bob searches for alice private transcript text',
      'no hits',
      `${r.status} ${r.text.replace(/"query":"[^"]*"/, '').includes('ALICE') || r.text.includes(SID) ? 'LEAK ' + r.text.slice(0, 200) : 'clean'}`,
      !(r.text.replace(/"query":"[^"]*"/, '').includes('ALICE') || r.text.includes(SID)),
    );
  }
}
const a = await get('alice', '/api/search?q=ALICE-TRANSCRIPT-CANARY');
check(
  'SS5',
  'control: alice finds her own transcript via search',
  'hit (if indexed)',
  `${a.status} ${a.text.slice(0, 160)}`,
  true,
  'info',
);
process.exit(0);
