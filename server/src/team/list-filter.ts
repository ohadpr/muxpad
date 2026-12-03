import type Database from 'better-sqlite3';
import type { MiddlewareHandler } from 'hono';
import { visibleTabIds, visibleWorkspaceIds } from './access.js';
import { type Principal, isAdmin, principalOf } from './identity.js';

/**
 * PRIVATE ROWS DO NOT APPEAR IN LISTS (milestone 4).
 *
 * The id-addressed routes are guarded by URL (guard.ts). The LIST routes —
 * the sidebar's workspaces and tabs, boot, search, cards, the corpus — have a
 * dozen response shapes, so instead of editing each one this walks the JSON
 * on the way out and drops any array element that IS a private row the caller
 * may not see:
 *
 *   a tab        has `id` + `slug` + `layout`          → by tab id
 *   a workspace  has `id` + `slug` + `tab_count`       → by workspace id
 *   anything with `tab_id`                             → by that tab
 *   anything with `pane_id`                            → by that pane's tab
 *   anything with `workspace_id` (and no tab id)       → by that workspace
 *
 * Mounted INSIDE the json etag/compression layer so it sees plain JSON, and
 * skipped entirely (one cheap query) while no private row exists — which on a
 * team-visible-by-default install is the common case.
 */

type Json = unknown;

function anyPrivate(db: Database.Database): boolean {
  return !!db
    .prepare(
      `SELECT 1 FROM tabs WHERE visibility = 'private'
       UNION ALL SELECT 1 FROM workspaces WHERE visibility = 'private' LIMIT 1`,
    )
    .get();
}

export function makeRowFilter(db: Database.Database, p: Principal | null) {
  const tabOk = visibleTabIds(db, p);
  const wsOk = visibleWorkspaceIds(db, p);
  const paneTab = db.prepare('SELECT tab_id FROM panes WHERE id = ?');
  const paneOk = (id: string) => {
    const r = paneTab.get(id) as { tab_id: string } | undefined;
    return !r || tabOk(r.tab_id);
  };
  const keep = (o: Record<string, unknown>): boolean => {
    const str = (k: string) => (typeof o[k] === 'string' ? (o[k] as string) : null);
    const id = str('id');
    if (id && 'slug' in o && 'layout' in o) return tabOk(id);
    if (id && 'slug' in o && 'tab_count' in o) return wsOk(id);
    const tab = str('tab_id');
    if (tab) return tabOk(tab);
    const pane = str('pane_id');
    if (pane) return paneOk(pane);
    const ws = str('workspace_id');
    if (ws && !('tab' in o)) return wsOk(ws);
    return true;
  };
  let removed = 0;
  const walk = (v: Json): Json => {
    if (Array.isArray(v)) {
      const out: Json[] = [];
      for (const el of v) {
        if (
          el &&
          typeof el === 'object' &&
          !Array.isArray(el) &&
          !keep(el as Record<string, unknown>)
        ) {
          removed++;
          continue;
        }
        out.push(walk(el));
      }
      return out;
    }
    if (v && typeof v === 'object') {
      const o = v as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(o)) out[k] = walk(x);
      return out;
    }
    return v;
  };
  return {
    filter: (body: Json) => {
      removed = 0;
      const out = walk(body);
      return { out, removed };
    },
    keep,
  };
}

const SKIP = new Set(['/api/me', '/api/users', '/api/health', '/api/events']);

export function teamListFilter(deps: { db: Database.Database }): MiddlewareHandler {
  return async (c, next) => {
    await next();
    if (c.req.method !== 'GET') return;
    const p = principalOf(c);
    if (!p || p.kind === 'system' || isAdmin(p)) return;
    const path = new URL(c.req.url).pathname;
    if (SKIP.has(path)) return;
    const res = c.res;
    if (!res.ok || !(res.headers.get('content-type') ?? '').includes('application/json')) return;
    if (!anyPrivate(deps.db)) return;
    let body: Json;
    try {
      body = await res.clone().json();
    } catch {
      return;
    }
    const { out, removed } = makeRowFilter(deps.db, p).filter(body);
    if (!removed) return;
    const headers = new Headers(res.headers);
    headers.delete('content-length');
    headers.delete('etag');
    c.res = new Response(JSON.stringify(out), { status: res.status, headers });
  };
}
