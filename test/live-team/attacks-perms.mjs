// Review R3 (L10): the team data dir and what is in it are not readable by
// any other Linux user.
import { readdirSync, statSync } from 'node:fs';
import { check } from './lib.mjs';
import { INST } from './paths.mjs';
const D = `${INST}/data`;
const mode = (p) => statSync(p).mode & 0o777;
check('DP1', 'data dir is 0700', '700', mode(D).toString(8), mode(D) === 0o700);
const loose = [];
for (const e of readdirSync(D, { recursive: true })) {
  const p = `${D}/${e}`;
  let st;
  try {
    st = statSync(p);
  } catch {
    continue;
  }
  if ((st.isFile() || st.isDirectory()) && st.mode & 0o077)
    loose.push(`${e} ${(st.mode & 0o777).toString(8)}`);
}
check(
  'DP2',
  'nothing in it is group/other readable',
  'none',
  loose.slice(0, 5).join(', ') || 'none',
  loose.length === 0,
);
