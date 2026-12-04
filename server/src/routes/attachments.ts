import { randomBytes } from 'node:crypto';
import {
  copyFileSync,
  createReadStream,
  createWriteStream,
  mkdirSync,
  rmSync,
  statSync,
} from 'node:fs';
import { basename, extname, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  ATTACHMENT_MIME_BY_EXT,
  ROW_NOT_FOUND,
  attachmentExtForMime,
  attachmentKind,
  attachmentMime,
} from '@muxpad/shared';
import type Database from 'better-sqlite3';
import { Hono } from 'hono';
import { ulid } from 'ulid';
import { attachmentNameProblem } from '../attachment-files.js';
import { PaneStore } from '../store/PaneStore.js';
import { attachmentAccess } from '../team/attachment-access.js';
import { principalOf } from '../team/identity.js';
import { copyPinned, inspectFile, publishSourcePolicy } from '../team/publish-sources.js';

export function attachmentsRoutes(deps: {
  db: Database.Database;
  dataDir: string;
}): Hono {
  const app = new Hono();
  const panes = new PaneStore(deps.db);
  const MAX_BYTES = 512 * 1024 * 1024; // 512 MB — a sane ceiling for a recording

  app.post('/:paneId/attachments', async (c) => {
    const paneId = c.req.param('paneId');
    const pane = panes.getById(paneId);
    if (!pane) return c.json({ error: { code: 'not_found', message: ROW_NOT_FOUND } }, 404);

    // REFUSE BEFORE READING, NOT AFTER. `formData()` consumes the entire
    // multipart body into memory before anything can look at it, so the 512 MB
    // check further down only ever ran on bytes the server had already taken.
    // A multi-gigabyte upload — or a small `file` padded with huge extra
    // fields, which the per-file check never sees at all — could exhaust the
    // process before being rejected. Content-Length is the client's claim, but
    // it is the only figure available before the read, and a client that lies
    // low still meets the per-file check afterwards.
    const declared = Number(c.req.header('content-length') ?? '0');
    if (Number.isFinite(declared) && declared > MAX_BYTES)
      return c.json(
        {
          error: {
            code: 'too_large',
            message: `upload is ${Math.round(declared / 1e6)} MB — the limit is 512 MB`,
          },
        },
        413,
      );
    const form = await c.req.formData();
    const file = form.get('file');
    if (!(file instanceof File))
      return c.json({ error: { code: 'bad_request', message: 'file is required' } }, 400);

    // EVERY ATTACHMENT TYPE, not just images.
    //
    // This route took `IMAGE_MIME_BY_EXT` while the composer's `accept` list,
    // the serve route and the chat renderer all took the full union — so the
    // picker offered a video, the OS let you choose it, and the upload 400'd.
    // Both composers then swallowed that 400, which is why it read as nothing
    // happening at all. Reported as "uploading videos usually doesn't work,
    // recording or picking from photos, just fails silently".
    //
    // The same two lookups as the by-path route below: a provider that reports
    // `video/quicktime` for a recording and one that reports `''` for the same
    // file (iOS Files, several Android providers) must both be accepted.
    const extFromName = extname(file.name).toLowerCase();
    const ext =
      attachmentExtForMime(file.type) ??
      (extFromName in ATTACHMENT_MIME_BY_EXT ? extFromName : null);
    if (!ext)
      return c.json(
        {
          error: {
            code: 'bad_request',
            // The composer prints this verbatim, and the user picked a FILE,
            // not a MIME type — lead with the name they recognise.
            message: `muxpad can't attach ${file.name || 'that file'}${file.type ? ` (${file.type})` : ''}`,
          },
        },
        400,
      );
    // A video is the first attachment big enough for this to matter. Same
    // ceiling as the by-path route, and a 413 the composer can show.
    if (file.size > MAX_BYTES)
      return c.json(
        {
          error: {
            code: 'too_large',
            message: `${file.name || 'file'} is ${Math.round(file.size / 1e6)} MB — the limit is 512 MB`,
          },
        },
        413,
      );
    // Flat directory + short hex name keeps paths readable when the
    // user spots one on disk (or in a Claude prompt). 8 hex chars =
    // 4G unique names; collisions are statistically irrelevant for
    // a personal-use tool. The DB row's `id` (ulid below) still
    // gives us a stable, sortable PK.
    const dir = join(deps.dataDir, 'attachments');
    mkdirSync(dir, { recursive: true });
    const path = join(dir, `${randomBytes(4).toString('hex')}${ext}`);
    // Streamed to disk rather than `Buffer.from(await file.arrayBuffer())`.
    // That held a second full copy of the file in memory, which is free for a
    // screenshot and is not for a phone video.
    await pipeline(
      Readable.fromWeb(file.stream() as Parameters<typeof Readable.fromWeb>[0]),
      createWriteStream(path),
    );

    deps.db
      .prepare(
        'INSERT INTO attachments (id, pane_id, mime, path, created_at) VALUES (?, ?, ?, ?, ?)',
      )
      .run(ulid(), paneId, file.type, path, Date.now());

    return c.json({ path }, 201);
  });

  // Agent-shared files: the agent-runner (same host) hands a SOURCE path and we
  // copy it into the served dir disk-to-disk — no memory buffering (unlike the
  // multipart upload above), which matters for large videos. Any supported
  // attachment type; the client renders each by extension.
  app.post('/:paneId/attachments/by-path', async (c) => {
    const paneId = c.req.param('paneId');
    if (!panes.getById(paneId))
      return c.json({ error: { code: 'not_found', message: ROW_NOT_FOUND } }, 404);
    const body = (await c.req.json().catch(() => null)) as { path?: string } | null;
    const src = body?.path;
    if (!src || typeof src !== 'string')
      return c.json({ error: { code: 'bad_request', message: 'path is required' } }, 400);
    // Classify + derive the stored extension from the SAME slice attachmentMime
    // uses (last dot of the basename), not extname() — extname('/tmp/.png') is
    // '' and would store a name the serve route then can't classify (400s).
    const base = basename(src);
    const ext = base.slice(base.lastIndexOf('.')).toLowerCase();
    const mime = attachmentMime(base);
    if (!mime)
      return c.json(
        {
          error: { code: 'bad_request', message: `unsupported file type: ${extname(src) || src}` },
        },
        400,
      );
    // team-muxpad (review R3, live #2): the server reading a file by PATH on
    // someone's behalf gets the publish source policy. A browser has no path
    // on this host to hand over (it uploads instead), so a person is refused
    // outright; an agent shares from its artifacts dir. The staged copy is
    // inspected before it is kept.
    const p = principalOf(c);
    const policy = publishSourcePolicy(deps.db, p, deps.dataDir);
    if (policy) {
      if (p?.kind === 'user')
        return c.json(
          {
            error: {
              code: 'forbidden',
              message: 'attaching by path is for agents; upload the file instead',
            },
          },
          403,
        );
      const admitted = policy.admit(src);
      if ('refused' in admitted)
        return c.json({ error: { code: 'forbidden', message: admitted.refused } }, 403);
      if (!admitted.st.isFile())
        return c.json(
          { error: { code: 'forbidden', message: 'only a file can be attached' } },
          403,
        );
      if (admitted.st.size > MAX_BYTES)
        return c.json({ error: { code: 'too_large', message: 'file exceeds 512 MB' } }, 413);
      const dir = join(deps.dataDir, 'attachments');
      mkdirSync(dir, { recursive: true });
      const dest = join(dir, `${randomBytes(4).toString('hex')}${ext}`);
      const why =
        copyPinned(admitted.real, dest, admitted.st) ??
        inspectFile(dest, { media: /^(image|video|audio)\//.test(mime) });
      if (why) {
        rmSync(dest, { force: true });
        return c.json({ error: { code: 'forbidden', message: why } }, 403);
      }
      deps.db
        .prepare(
          'INSERT INTO attachments (id, pane_id, mime, path, created_at) VALUES (?, ?, ?, ?, ?)',
        )
        .run(ulid(), paneId, mime, dest, Date.now());
      return c.json({ path: dest }, 201);
    }
    let stat: ReturnType<typeof statSync>;
    try {
      stat = statSync(src);
      if (!stat.isFile()) throw new Error('not a file');
    } catch {
      return c.json({ error: { code: 'not_found', message: `no such file: ${src}` } }, 404);
    }
    if (stat.size > MAX_BYTES)
      return c.json({ error: { code: 'too_large', message: 'file exceeds 512 MB' } }, 413);
    const dir = join(deps.dataDir, 'attachments');
    mkdirSync(dir, { recursive: true });
    const dest = join(dir, `${randomBytes(4).toString('hex')}${ext}`);
    copyFileSync(src, dest);
    deps.db
      .prepare(
        'INSERT INTO attachments (id, pane_id, mime, path, created_at) VALUES (?, ?, ?, ?, ?)',
      )
      .run(ulid(), paneId, mime, dest, Date.now());
    return c.json({ path: dest }, 201);
  });

  // Serve a stored attachment by bare filename so history thumbnails/players
  // load over HTTP from any device (the DB only keeps a host-local absolute
  // path). Locked to the flat attachments dir: basename-only (no traversal)
  // and a known attachment type. Streams (never buffers the whole file) and
  // honors Range so <video> can seek and only fetch the bytes it plays.
  app.get('/attachments/:name', (c) => {
    const name = c.req.param('name');
    // The same guard the runner socket applies to an `attachment` frame.
    const problem = attachmentNameProblem(name);
    if (problem) return c.json({ error: { code: 'bad_request', message: problem } }, 400);
    const mime = attachmentMime(name) as string;
    const path = join(deps.dataDir, 'attachments', name);
    // team-muxpad (review R1, V12): the bytes belong to the chat that holds
    // them, decided NOW — not when the link was first shared.
    const access = attachmentAccess(deps.db, principalOf(c), path, name);
    if (access === 'hidden')
      return c.json({ error: { code: 'not_found', message: 'attachment not found' } }, 404);
    let size: number;
    try {
      size = statSync(path).size;
    } catch {
      return c.json({ error: { code: 'not_found', message: 'attachment not found' } }, 404);
    }
    // In team mode access can be revoked, so a browser must ask again.
    const cache =
      access === 'revocable' ? 'private, no-cache' : 'private, max-age=31536000, immutable';
    // Served from muxpad's OWN origin, so an active type (e.g. text/html) would
    // execute same-origin script if opened directly — a stored XSS. Images and
    // videos must render inline (<img>/<video src>), so only NON-inline "file"
    // types are forced to download; every response also gets nosniff so a
    // browser can't re-interpret the bytes as something executable.
    const isFile = attachmentKind(name) === 'file';
    const secHeaders: Record<string, string> = { 'x-content-type-options': 'nosniff' };
    if (isFile) secHeaders['content-disposition'] = `attachment; filename="${name}"`;
    const toWeb = (start?: number, end?: number) =>
      Readable.toWeb(createReadStream(path, start != null ? { start, end } : {})) as ReadableStream;

    const range = c.req.header('range');
    const m = range ? /^bytes=(\d*)-(\d*)$/.exec(range.trim()) : null;
    // Require at least one bound (a bare `bytes=-` is malformed). Handle all
    // three RFC 7233 forms: `start-end`, `start-` (to EOF), and `-suffix`
    // (final N bytes — how players fetch an mp4/mov trailing index).
    if (m && (m[1] || m[2])) {
      let start: number;
      let end: number;
      if (!m[1]) {
        const suffix = Number.parseInt(m[2] ?? '', 10);
        start = Number.isNaN(suffix) ? 0 : Math.max(0, size - suffix);
        end = size - 1;
      } else {
        start = Number.parseInt(m[1], 10);
        // Open-ended runs to EOF; an over-long end clamps (satisfiable per spec).
        end = m[2] ? Math.min(Number.parseInt(m[2], 10), size - 1) : size - 1;
      }
      if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= size)
        return new Response(null, { status: 416, headers: { 'content-range': `bytes */${size}` } });
      return new Response(toWeb(start, end), {
        status: 206,
        headers: {
          'content-type': mime,
          'content-length': String(end - start + 1),
          'content-range': `bytes ${start}-${end}/${size}`,
          'accept-ranges': 'bytes',
          'cache-control': cache,
          ...secHeaders,
        },
      });
    }
    return new Response(toWeb(), {
      headers: {
        'content-type': mime,
        'content-length': String(size),
        'accept-ranges': 'bytes',
        'cache-control': cache,
        ...secHeaders,
      },
    });
  });

  return app;
}
