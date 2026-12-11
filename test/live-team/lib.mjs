import { appendFileSync } from 'node:fs';
// Regression-harness helpers for the isolated r3 instance.
import { createRequire } from 'node:module';
const require = createRequire(`${process.env.REPO}/server/package.json`);
export const WebSocket = require('ws');
export const BASE = process.env.BASE ?? 'http://127.0.0.1:7811';
export const SECRET = process.env.PROXY_SECRET ?? 'r3-test-proxy-secret-0123456789abcdef';

/** Headers oauth2-proxy would inject for this person. who=null → attacker (no proxy proof). */
export function hdrs(who, extra = {}) {
  const h = { 'content-type': 'application/json', ...extra };
  if (who) {
    h['x-muxpad-proxy-secret'] = SECRET;
    h['x-forwarded-email'] = who.includes('@') ? who : `${who}@trayo.ai`;
  }
  return h;
}
export async function req(who, method, path, body, extra = {}) {
  const init = { method, headers: hdrs(who, extra), redirect: 'manual' };
  if (body !== undefined) init.body = typeof body === 'string' ? body : JSON.stringify(body);
  const r = await fetch(BASE + path, init);
  const text = await r.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: r.status, text, json, headers: r.headers };
}
export const get = (w, p, x) => req(w, 'GET', p, undefined, x);
export const post = (w, p, b, x) => req(w, 'POST', p, b ?? {}, x);
export const put = (w, p, b, x) => req(w, 'PUT', p, b ?? {}, x);
export const patch = (w, p, b, x) => req(w, 'PATCH', p, b ?? {}, x);
export const del = (w, p, x) => req(w, 'DELETE', p, undefined, x);

const results = [];
/** Record an attack: pass = actual matched expected (secure). */
export function check(id, desc, expected, actual, pass, note = '') {
  results.push({ id, desc, expected, actual, pass, note });
  const line = `${pass ? 'PASS' : 'FAIL'} ${id} ${desc} | expected ${expected} | actual ${actual}${note ? ' | ' + note : ''}`;
  console.log(line);
  if (process.env.R3_LOG) appendFileSync(process.env.R3_LOG, line + '\n');
}
export const results_ = () => results;
export function expectStatus(id, desc, r, okSet, note = '') {
  const set = Array.isArray(okSet) ? okSet : [okSet];
  check(
    id,
    desc,
    set.join('/'),
    `${r.status} ${r.text.slice(0, 140).replace(/\s+/g, ' ')}`,
    set.includes(r.status),
    note,
  );
}
/** Open a WS as a person; collect frames for ms. */
export function wsCollect(who, path, { ms = 1500, send = [], extra = {} } = {}) {
  return new Promise((resolve) => {
    const h = { ...hdrs(who, extra) };
    delete h['content-type'];
    const ws = new WebSocket(BASE.replace('http', 'ws') + path, { headers: h });
    const frames = [];
    let opened = false,
      closeInfo = null,
      err = null;
    ws.on('open', () => {
      opened = true;
      for (const s of send) ws.send(typeof s === 'string' ? s : JSON.stringify(s));
    });
    ws.on('message', (d) => frames.push(d.toString()));
    ws.on('unexpected-response', (_q, res) => {
      err = `HTTP ${res.statusCode}`;
      resolve({ opened, frames, err, closeInfo });
    });
    ws.on('error', (e) => {
      err = err ?? e.message;
    });
    ws.on('close', (c, r) => {
      closeInfo = `${c} ${r}`;
    });
    setTimeout(() => {
      try {
        ws.close();
      } catch {}
      resolve({ opened, frames, err, closeInfo, ws });
    }, ms);
  });
}
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** pty socket frames (shared/src/ws-protocol.ts): 0x01 input, 0x02 resize. */
export const ptyInput = (s) => Buffer.concat([Buffer.from([0x01]), Buffer.from(s, 'utf8')]);
export const ptyResize = (cols, rows) => {
  const b = Buffer.alloc(5);
  b[0] = 0x02;
  b.writeUInt16BE(cols, 1);
  b.writeUInt16BE(rows, 3);
  return b;
};
