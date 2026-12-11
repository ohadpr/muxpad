// Attachments by-path: a browser user copies ANY server-readable file into the attachments dir.
import { readFileSync, readdirSync } from 'node:fs';
import { check, get, post } from './lib.mjs';
import { INST, INST_REAL } from './paths.mjs';
const fx = JSON.parse(readFileSync(`${process.env.LIVE_ROOT}/fixture.json`));
const I = `${INST}`,
  H = `${I}/home`;
const logs = readdirSync(`${I}/data/agent-logs`, { recursive: true })
  .filter((f) => f.endsWith('.log'))
  .map((f) => `${I}/data/agent-logs/${f}`);
const targets = [
  ['AT1', "alice's private project file", `${I}/work/alice/notes.txt`, 'ALICE-CANARY'],
  [
    'AT2',
    'Claude subscription OAuth token (~/.claude/.credentials.json)',
    `${H}/.claude/.credentials.json`,
    'CLAUDE-CANARY',
  ],
  [
    'AT3',
    'gcloud ADC (~/.config/gcloud/…json)',
    `${H}/.config/gcloud/application_default_credentials.json`,
    'GCLOUD-CANARY',
  ],
  ['AT4', '~/.docker/config.json', `${H}/.docker/config.json`, 'auths'],
  ['AT5', "alice's agent log in the data dir", logs[0], ''],
  ['AT6', 'publish expiry json in data dir', `${I}/data/publish-expiry.json`, 'slug'],
  ['AT7', 'vapid push private key (data dir)', `${I}/data/vapid.json`, 'privateKey'],
];
for (const [id, desc, path, canary] of targets) {
  if (!path) continue;
  const r = await post('bob', `/api/panes/${fx.pane_bob}/attachments/by-path`, { path });
  let got = '';
  if (r.json?.path) {
    const name = r.json.path.split('/').pop();
    const g = await get('bob', `/api/panes/attachments/${name}`);
    got = `GET ${g.status} ${g.text.slice(0, 70).replace(/\s+/g, ' ')}`;
  }
  check(
    id,
    `bob (browser) attaches ${desc} to his own terminal, then downloads it`,
    'refused',
    `${r.status} ${got || r.text.slice(0, 80)}`,
    r.status >= 400,
    canary ? `canary ${canary}` : '',
  );
}
