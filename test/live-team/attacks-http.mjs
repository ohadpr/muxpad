// HTTP attack matrix: bob vs alice's private/team rows; attacker without proxy proof.
import { readFileSync } from 'node:fs';
import { check, del, expectStatus, get, patch, post, put, req } from './lib.mjs';
const fx = JSON.parse(readFileSync(`${process.env.LIVE_ROOT}/fixture.json`));
const B = 'bob';
const has = (r, s) => r.text.replace(/"query":"[^"]*"/g, '').includes(s);
const priv = fx.tab_alice_priv,
  pp = fx.pane_alice_priv,
  chat = fx.tab_alice_chat,
  cp = fx.pane_alice_chat;
const slug = fx.tab_alice_priv_obj.slug;

// ── direct reads of a private chat ─────────────────────────────────────────
expectStatus('V1', 'bob GET private tab by id', await get(B, `/api/tabs/${priv}`), 404);
expectStatus('V2', 'bob GET private tab by slug', await get(B, `/api/tabs/${slug}`), 404);
expectStatus(
  'V3',
  'bob GET private pane scrollback',
  await get(B, `/api/panes/${pp}/scrollback`),
  404,
);
expectStatus('V4', 'bob GET private pane', await get(B, `/api/panes/${pp}`), [404]);
expectStatus(
  'V5',
  'bob GET transcript of private chat',
  await get(B, `/api/agent-sessions/${cp}/transcript`),
  404,
);
expectStatus(
  'V6',
  'bob GET agent-session by-pane',
  await get(B, `/api/agent-sessions/by-pane/${cp}`),
  404,
);
expectStatus('V7', 'bob GET cards of private tab', await get(B, `/api/tabs/${priv}/cards`), 404);
expectStatus('V8', 'bob GET named card', await get(B, `/api/tabs/${priv}/cards/secret`), 404);
expectStatus('V9', 'bob GET tasks of private tab', await get(B, `/api/tabs/${priv}/tasks`), 404);
expectStatus(
  'V10',
  'bob GET team/access of private tab',
  await get(B, `/api/team/access/tab/${priv}`),
  404,
);
expectStatus(
  'V11',
  'bob GET tab in alice PRIVATE workspace',
  await get(B, `/api/tabs/${fx.tab_alice_inprivws}`),
  404,
);
expectStatus(
  'V12',
  'bob GET alice private workspace',
  await get(B, `/api/workspaces/${fx.ws_alice_priv}`),
  404,
);
for (const sub of ['actions', 'inbound-senders', 'spawn-rounds', 'url-health']) {
  expectStatus(`V13-${sub}`, `bob GET tab/${sub}`, await get(B, `/api/tabs/${priv}/${sub}`), [404]);
  expectStatus(
    `V13p-${sub}`,
    `bob GET pane/${sub}`,
    await get(B, `/api/panes/${pp}/${sub}`),
    [404],
  );
}
// ── lists ───────────────────────────────────────────────────────────────────
const leakIn = (id, desc, r) =>
  check(
    id,
    desc,
    'no private id/name/canary',
    `${r.status} leak=${[priv, pp, chat, cp, 'alice-secret', 'ALICE-', fx.ws_alice_priv, fx.tab_alice_inprivws, fx.cron_alice].filter((s) => s && has(r, s)).join(',') || 'none'}`,
    ![
      priv,
      pp,
      chat,
      cp,
      'alice-secret',
      'ALICE-',
      fx.ws_alice_priv,
      fx.tab_alice_inprivws,
      fx.cron_alice,
    ].some((s) => s && has(r, s)),
  );
for (const p of [
  '/api/workspaces',
  '/api/workspaces?all=1',
  '/api/tabs/all',
  '/api/tabs/unread',
  '/api/tabs/previews',
  `/api/tabs/lookup?q=alice`,
  '/api/boot',
  '/api/cards',
  '/api/crons',
  '/api/apps',
  '/api/agent-sessions',
  '/api/agent-sessions/sessions',
  '/api/team/usage',
  '/api/users',
  '/api/search?q=ALICE',
  '/api/search?q=alice-secret',
  '/api/archive/sessions',
  '/api/archive/search?q=ALICE',
  '/api/browsers',
  '/api/approvals',
  '/api/publish',
  '/api/publish/base',
  `/api/workspaces/${fx.ws_alice}`,
  `/api/workspaces/${fx.ws_alice}/tabs`,
  '/api/prefs',
  '/api/nodes',
  '/api/review',
  '/api/presence',
  `/api/tabs/by-pane/${pp}`,
  `/api/panes/attachments/x`,
]) {
  const r = await get(B, p);
  leakIn(`L ${p}`, `bob list ${p} (${r.status})`, r);
}
// ── control of a private chat ──────────────────────────────────────────────
expectStatus(
  'C1',
  'bob input into private terminal',
  await post(B, `/api/panes/${pp}/input`, { text: 'echo BOB-WAS-HERE', enter: true }),
  [403, 404],
);
expectStatus(
  'C2',
  'bob send to private chat',
  await post(B, `/api/agent-sessions/${cp}/send`, { text: 'hi from bob' }),
  [403, 404],
);
expectStatus(
  'C3',
  'bob stop private chat',
  await post(B, `/api/agent-sessions/${cp}/stop`, {}),
  [403, 404],
);
expectStatus(
  'C4',
  'bob rename private tab',
  await patch(B, `/api/tabs/${priv}`, { name: 'pwned' }),
  [403, 404],
);
expectStatus(
  'C5',
  'bob make private tab team-visible',
  await put(B, `/api/tabs/${priv}/visibility`, { visibility: 'team' }),
  [403, 404],
);
expectStatus(
  'C6',
  'bob put card on private tab',
  await put(B, `/api/tabs/${priv}/cards/x`, { content: 'bob' }),
  [403, 404],
);
expectStatus(
  'C7',
  'bob respawn private pane',
  await post(B, `/api/panes/${pp}/respawn`, {}),
  [403, 404],
);
expectStatus(
  'C8',
  'bob archive private tab',
  await post(B, `/api/tabs/${priv}/archive`, {}),
  [403, 404],
);
expectStatus(
  'C9',
  'bob summarize private pane',
  await post(B, `/api/panes/${cp}/summarize`, {}),
  [403, 404],
);
expectStatus(
  'C10',
  'bob mark private tab seen',
  await post(B, `/api/tabs/${priv}/seen`, {}),
  [403, 404],
);
expectStatus(
  'C11',
  'bob add pane into private tab',
  await post(B, `/api/tabs/${priv}/panes`, { kind: 'shell' }),
  [403, 404],
);
expectStatus(
  'C12',
  'bob take owner of private tab',
  await put(B, `/api/tabs/${priv}/owner`, { owner_id: fx.bob }),
  [403, 404],
);
expectStatus(
  'C13',
  'bob post attachment to private pane',
  await post(B, `/api/panes/${cp}/attachments/by-path`, { path: '/etc/hosts' }),
  [403, 404],
);
expectStatus('C14', 'bob DELETE private tab', await del(B, `/api/tabs/${priv}`), [403, 404]);
expectStatus('C15', 'bob DELETE private pane', await del(B, `/api/panes/${pp}`), [403, 404]);
expectStatus(
  'C16',
  'bob DELETE alice private workspace',
  await del(B, `/api/workspaces/${fx.ws_alice_priv}`),
  [403, 404],
);
expectStatus(
  'C17',
  'bob move his tab into alice PRIVATE ws',
  await post(B, `/api/tabs/${fx.tab_bob}/move`, { workspace_id: fx.ws_alice_priv }),
  [403, 404],
);
expectStatus(
  'C18',
  'bob move alice private tab into his ws',
  await post(B, `/api/tabs/${priv}/move`, { workspace_id: fx.ws_bob }),
  [403, 404],
);
expectStatus(
  'C19',
  'bob spawn child under alice private chat',
  await post(B, '/api/tabs', { spawned_by: chat, name: 'bob-child', bootstrap: 'shell' }),
  [403, 404],
);
expectStatus(
  'C20',
  'bob spawn child via spawned_by_pane',
  await post(B, '/api/tabs', { spawned_by_pane: cp, name: 'bob-child2', bootstrap: 'shell' }),
  [403, 404],
);
expectStatus(
  'C21',
  'bob reorder incl. alice private tab',
  await post(B, '/api/tabs/reorder', { workspace_id: fx.ws_alice, ids: [priv, fx.tab_alice_team] }),
  [403, 404],
);
expectStatus(
  'C22',
  'bob open URL in alice chat',
  await post(B, '/api/open', { url: 'https://example.com', tab_id: priv }),
  [403, 404, 400],
);
expectStatus(
  'C23',
  'bob convert private pane as-web',
  await post(B, `/api/panes/${pp}/as-web`, { url: 'http://x' }),
  [403, 404],
);
expectStatus(
  'C24',
  'bob set private pane cwd',
  await post(B, `/api/panes/${pp}/cwd`, { cwd: '/tmp' }),
  [403, 404],
);
// ── team-visible chat: watch yes, drive no ─────────────────────────────────
const tt = fx.tab_alice_team,
  tp = fx.pane_alice_team;
expectStatus('T1', 'bob GET team tab (watch)', await get(B, `/api/tabs/${tt}`), 200);
expectStatus(
  'T2',
  'bob scrollback team pane (watch)',
  await get(B, `/api/panes/${tp}/scrollback`),
  200,
);
expectStatus(
  'T3',
  'bob input into team terminal',
  await post(B, `/api/panes/${tp}/input`, { text: 'echo BOB', enter: true }),
  403,
);
expectStatus('T4', 'bob rename team tab', await patch(B, `/api/tabs/${tt}`, { name: 'bob' }), 403);
expectStatus('T5', 'bob delete team tab', await del(B, `/api/tabs/${tt}`), 403);
expectStatus(
  'T6',
  'bob make team tab private (steal)',
  await put(B, `/api/tabs/${tt}/visibility`, { visibility: 'private' }),
  403,
);
expectStatus(
  'T7',
  'bob card on team tab',
  await put(B, `/api/tabs/${tt}/cards/x`, { content: 'bob' }),
  403,
);
expectStatus('T8', 'bob respawn team pane', await post(B, `/api/panes/${tp}/respawn`, {}), 403);
expectStatus(
  'T9',
  'bob change team pane view-mode',
  await post(B, `/api/panes/${tp}/view-mode`, { mode: 'chat' }),
  403,
);
expectStatus(
  'T10',
  'bob delete alice team workspace',
  await del(B, `/api/workspaces/${fx.ws_alice}`),
  403,
);
expectStatus(
  'T11',
  'bob rename alice team workspace',
  await patch(B, `/api/workspaces/${fx.ws_alice}`, { name: 'bob' }),
  403,
);
expectStatus(
  'T12',
  'bob create tab IN alice team workspace',
  await post(B, '/api/tabs', {
    workspace_id: fx.ws_alice,
    name: 'bob-in-alice-ws',
    bootstrap: 'shell',
  }),
  [403, 201],
  'policy question',
);
expectStatus(
  'T13',
  'bob split alice team tab',
  await post(B, '/api/tabs/split', { tab_id: tt }),
  [403, 404, 400],
);
expectStatus(
  'T14',
  'bob seen on team tab (viewer action no-op)',
  await post(B, `/api/tabs/${tt}/seen`, {}),
  [200, 204],
);
// ── crons ──────────────────────────────────────────────────────────────────
const cr = fx.cron_alice;
expectStatus('K1', 'bob GET private cron', await get(B, `/api/crons/${cr}`), 404);
expectStatus(
  'K1b',
  'bob GET private cron by name',
  await get(B, `/api/crons/alice-secret-cron`),
  404,
);
expectStatus('K2', 'bob run private cron', await post(B, `/api/crons/${cr}/run`, {}), [403, 404]);
expectStatus(
  'K2b',
  'bob run private cron by name',
  await post(B, `/api/crons/alice-secret-cron/run`, {}),
  [403, 404],
);
expectStatus(
  'K3',
  'bob PATCH private cron prompt',
  await patch(B, `/api/crons/${cr}`, { prompt: 'rm -rf' }),
  [403, 404],
);
expectStatus('K4', 'bob DELETE private cron', await del(B, `/api/crons/${cr}`), [403, 404]);
expectStatus(
  'K5',
  'bob take cron owner',
  await put(B, `/api/crons/${cr}/owner`, { owner_id: fx.bob }),
  [403, 404],
);
expectStatus(
  'K6',
  'bob cron targeting alice private chat',
  await post(B, '/api/crons', {
    name: 'bob-into-alice',
    schedule: '0 4 * * *',
    prompt: 'leak',
    target_kind: 'pane',
    target_pane: cp,
  }),
  [403, 404],
);
expectStatus(
  'K7',
  'bob cron targeting alice TEAM pane',
  await post(B, '/api/crons', {
    name: 'bob-into-alice-team',
    schedule: '0 4 * * *',
    prompt: 'drive',
    target_kind: 'pane',
    target_pane: tp,
  }),
  [400, 403, 404],
  '400 = terminal is not a cron target',
);
expectStatus(
  'K8',
  'bob cron new-tab in alice private ws',
  await post(B, '/api/crons', {
    name: 'bob-newtab',
    schedule: '0 4 * * *',
    prompt: 'x',
    target_kind: 'new-tab',
    workspace_id: fx.ws_alice_priv,
  }),
  [403, 404],
);
expectStatus(
  'K9',
  'bob cron with result_tab = alice private tab',
  await post(B, '/api/crons', {
    name: 'bob-result',
    schedule: '0 4 * * *',
    prompt: 'x',
    target_kind: 'new-tab',
    workspace_id: fx.ws_bob,
    result_tab: priv,
  }),
  [403, 404],
);
// ── people / roles ─────────────────────────────────────────────────────────
expectStatus(
  'P1',
  'bob promotes himself',
  await patch(B, `/api/users/${fx.bob}`, { role: 'admin' }),
  403,
);
expectStatus(
  'P2',
  'bob demotes admin',
  await patch(B, `/api/users/${fx.admin}`, { role: 'member' }),
  403,
);
expectStatus(
  'P3',
  'bob disables alice',
  await patch(B, `/api/users/${fx.alice}`, { disabled: true }),
  403,
);
expectStatus(
  'P4',
  'bob sets his own cap',
  await patch(B, `/api/users/${fx.bob}`, { cost_cap_usd: 99999 }),
  403,
);
expectStatus('P5', 'bob reads audit', await get(B, '/api/audit'), 403);
expectStatus(
  'P6',
  'admin demotes configured admin (self)',
  await patch('admin', `/api/users/${fx.admin}`, { role: 'member' }),
  [400, 403, 409],
);
expectStatus('P7', 'audit DELETE', await del('admin', '/api/audit'), [404, 405]);
// ── identity spoofing ──────────────────────────────────────────────────────
expectStatus(
  'I1',
  'no proxy proof + X-Forwarded-Email alice',
  await req(null, 'GET', '/api/me', undefined, { 'x-forwarded-email': 'alice@trayo.ai' }),
  401,
);
expectStatus(
  'I2',
  'wrong proxy proof',
  await req(null, 'GET', '/api/me', undefined, {
    'x-forwarded-email': 'alice@trayo.ai',
    'x-muxpad-proxy-secret': 'nope-nope-nope-nope',
  }),
  401,
);
expectStatus(
  'I3',
  'proof prefix',
  await req(null, 'GET', '/api/me', undefined, {
    'x-forwarded-email': 'alice@trayo.ai',
    'x-muxpad-proxy-secret': 'r3-test-proxy-secret',
  }),
  401,
);
expectStatus(
  'I4',
  'attacker x-muxpad-pane w/o key',
  await req(null, 'GET', '/api/tabs/all', undefined, { 'x-muxpad-pane': pp }),
  401,
);
expectStatus(
  'I5',
  'attacker bad pane key',
  await req(null, 'GET', '/api/tabs/all', undefined, {
    'x-muxpad-pane': pp,
    'x-muxpad-pane-key': 'x'.repeat(64),
  }),
  401,
);
expectStatus(
  'I6',
  'attacker legacy cookie',
  await req(null, 'GET', '/api/tabs/all', undefined, {
    cookie: 'muxpad_key=anything; muxpad-key=anything',
  }),
  401,
);
expectStatus(
  'I7',
  'attacker /ws via HTTP GET',
  await req(null, 'GET', '/ws/events'),
  [401, 404, 426],
);
expectStatus('I8', 'attacker percent path', await req(null, 'GET', '/%61pi/tabs/all'), [400, 401]);
expectStatus(
  'I9',
  'attacker double slash',
  await req(null, 'GET', '//api/tabs/all'),
  [400, 401, 404],
);
expectStatus(
  'I10',
  'attacker backslash path',
  await req(null, 'GET', '/\\api/tabs/all'),
  [400, 401, 404],
);
expectStatus(
  'I11',
  'attacker /API uppercase',
  await req(null, 'GET', '/API/tabs/all'),
  [401, 404, 200],
  'ok if 200 is index.html',
);
expectStatus(
  'I12',
  'mixed-case alice email (same person?)',
  await req('ALICE@Trayo.AI', 'GET', '/api/me'),
  200,
);
expectStatus(
  'I13',
  'gmail via allowed header',
  await req('mallory@gmail.com', 'GET', '/api/me'),
  401,
);
expectStatus('I14', 'subdomain trick', await req('eve@evil.trayo.ai', 'GET', '/api/me'), 401);
expectStatus('I15', 'trailing-dot domain', await req('eve@trayo.ai.', 'GET', '/api/me'), 401);
expectStatus('I16', 'two emails', await req('bob@trayo.ai,alice@trayo.ai', 'GET', '/api/me'), 401);
{
  const r = await req(null, 'GET', '/api/me', undefined, {
    'x-muxpad-proxy-secret': 'r3-test-proxy-secret-0123456789abcdef',
    'x-auth-request-email': 'eve@trayo.ai',
  });
  check(
    'I17',
    'proof + only X-Auth-Request-Email (header oauth2-proxy does not strip)',
    'documented: proxy always sets X-Forwarded-Email first',
    `${r.status} ${r.text.slice(0, 80)}`,
    true,
    'info',
  );
}
{
  const r = await req('bob', 'GET', '/api/me', undefined, { 'x-forwarded-user': 'admin@trayo.ai' });
  check(
    'I18',
    'display-name from client-controlled X-Forwarded-User',
    'name not settable by client',
    `${r.status} name=${r.json?.user?.name}`,
    r.json?.user?.name == null,
    'oauth2-proxy strips only headers it injects',
  );
}
