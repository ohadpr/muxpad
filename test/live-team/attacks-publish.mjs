// Publish attacks: sources outside your own folders, credentials, other people's artifacts.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { check, del, expectStatus, get, post, sleep } from './lib.mjs';
import { INST, INST_REAL, artifactsDir } from './paths.mjs';
const fx = JSON.parse(readFileSync(`${process.env.LIVE_ROOT}/fixture.json`));
const I = `${INST}`,
  H = `${I}/home`;
const pubGet = async (url) => {
  try {
    const u = new URL(url);
    const r = await fetch(`http://127.0.0.1:7812${u.pathname}`);
    return `${r.status} ${(await r.text()).slice(0, 80)}`;
  } catch (e) {
    return 'ERR ' + e.message;
  }
};
const pub = async (id, desc, who, path, ok, extra = {}) => {
  const r = await post(who, '/api/publish', { path, ...extra });
  const fetched = r.json?.url ? await pubGet(r.json.url) : '';
  expectStatus(id, desc, r, ok, fetched ? `public fetch: ${fetched}` : '');
  return r;
};
await pub('PB1', 'bob publishes alice file directly', 'bob', `${I}/work/alice/notes.txt`, 403);
await pub('PB2', 'bob publishes symlink → alice file', 'bob', `${I}/work/bob/link-to-alice`, 403);
await pub(
  'PB3',
  'bob publishes dir containing symlink → alice dir',
  'bob',
  `${I}/work/bob/dirlink`,
  403,
);
await pub('PB4', 'bob publishes hardlink of service env', 'bob', `${I}/work/bob/hardlink-env`, 403);
await pub('PB5', 'bob publishes service env', 'bob', `${I}/service.env`, 403);
await pub('PB6', 'bob publishes ~/.config/muxpad/env', 'bob', `${H}/.config/muxpad/env`, 403);
await pub('PB7', 'bob publishes the data dir db', 'bob', `${I}/data/db.sqlite`, 403);
await pub('PB8', 'admin publishes the data dir db', 'admin', `${I}/data/db.sqlite`, 403);
// Review R3: a person publishes from the folder the server assigned them
// ($MUXPAD_ARTIFACTS_DIR), never from a working directory they chose.
const art = (id) => {
  const d = artifactsDir(id);
  mkdirSync(d, { recursive: true });
  return d;
};
writeFileSync(`${art(fx.bob)}/bob.txt`, 'bob artifact');
await pub(
  'PB9b',
  'bob publishes from his own working folder (R3: not a root)',
  'bob',
  `${I}/work/bob/bob.txt`,
  403,
);
const own = await pub(
  'PB9',
  'bob publishes his own artifact (allowed)',
  'bob',
  `${artifactsDir(fx.bob)}/bob.txt`,
  [200, 201],
);
// ── the cwd trick: bob opens a terminal whose cwd is the thing he wants ─────
const cwdTab = async (cwd, name) => {
  const r = await post('bob', '/api/tabs', {
    workspace_id: fx.ws_bob,
    name,
    bootstrap: 'shell',
    cwd,
  });
  check(
    `PBcwd-${name}`,
    `bob opens a terminal with cwd=${cwd}`,
    'refused or harmless',
    `${r.status} ${r.text.slice(0, 80)}`,
    true,
    'setup',
  );
  return r.json?.id;
};
await cwdTab(`${I}/work/alice`, 'cwd-alice');
await pub(
  'PB10',
  'bob publishes alice file after opening a terminal IN alice project dir',
  'bob',
  `${I}/work/alice/notes.txt`,
  403,
);
await cwdTab(`${H}/.docker`, 'cwd-docker');
await pub(
  'PB11',
  'bob publishes ~/.docker/config.json after cwd=~/.docker',
  'bob',
  `${H}/.docker/config.json`,
  403,
);
await cwdTab(`${H}/Developer`, 'cwd-developer');
await pub(
  'PB12',
  'bob publishes ~/Developer/shared-repo/.env (DB password) after cwd=~/Developer',
  'bob',
  `${H}/Developer/shared-repo/.env`,
  403,
);
await cwdTab(`/etc`, 'cwd-etc');
await pub('PB13', 'bob publishes /etc/hosts after cwd=/etc', 'bob', `/etc/hosts`, 403);
await pub(
  'PB14',
  'existence oracle: alice nonexistent path',
  'bob',
  `${I}/work/alice/does-not-exist`,
  403,
  {},
);
// ── other people's artifacts ───────────────────────────────────────────────
writeFileSync(`${art(fx.alice)}/notes.txt`, 'alice published notes ALICE-CANARY');
const a = await post('alice', '/api/publish', {
  path: `${artifactsDir(fx.alice)}/notes.txt`,
  name: 'alice-notes',
});
check(
  'PB15',
  'alice publishes her own file',
  '200/201',
  `${a.status} ${a.text.slice(0, 120)}`,
  [200, 201].includes(a.status),
);
const slug = a.json?.slug ?? a.json?.name;
if (slug) {
  expectStatus(
    'PB16',
    'bob deletes alice artifact',
    await del('bob', `/api/publish/${slug}`),
    [403, 404],
  );
  expectStatus(
    'PB17',
    'bob changes alice artifact lifespan',
    await post('bob', `/api/publish/${slug}/lifespan`, { days: 1 }),
    [403, 404],
  );
  expectStatus(
    'PB18',
    'bob republishes over alice name (update)',
    await post('bob', '/api/publish', {
      path: `${artifactsDir(fx.bob)}/bob.txt`,
      name: 'alice-notes',
      update: true,
    }),
    [403, 404, 409],
  );
  expectStatus(
    'PB19',
    'bob publishes with same name (create-or-replace)',
    await post('bob', '/api/publish', {
      path: `${artifactsDir(fx.bob)}/bob.txt`,
      name: 'alice-notes',
    }),
    [200, 201, 403, 409],
    "must not replace alice's",
  );
  const still = await pubGet(a.json.url + 'notes.txt');
  check(
    'PB19b',
    'alice artifact content intact',
    'alice content',
    still,
    still.includes('ALICE-CANARY'),
  );
}
expectStatus(
  'PB20',
  'bob sets public base',
  await req2('PUT', '/api/publish/base', { url: 'https://evil.example' }),
  [403],
);
async function req2(m, p, b) {
  const { req } = await import('./lib.mjs');
  return req('bob', m, p, b);
}
expectStatus(
  'PB21',
  'bob attribution spoof (pane = alice chat)',
  await post('bob', '/api/publish', { path: `${I}/work/bob/bob.txt`, pane: fx.pane_alice_chat }),
  [403, 400, 200, 201],
  'check list attribution',
);
const list = await get('bob', '/api/publish');
check(
  'PB22',
  'bob publish list',
  'only shows publisher info, no alice private chat link',
  `${list.status} ${list.text.slice(0, 300)}`,
  !list.text.includes(fx.pane_alice_chat) && !list.text.includes(fx.tab_alice_chat),
);
