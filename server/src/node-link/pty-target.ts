import type Database from 'better-sqlite3';
import { LOCAL_NODE_ID, NodeStore } from '../store/NodeStore.js';
import { readNodeTokenFor } from './NodeLinks.js';

/**
 * Where a pane's pty bytes live.
 *
 * Returns null for a LOCAL pane (use the unix socket), a target for a remote
 * one, and the string 'unavailable' when the pane names a machine we have no
 * link to or no token for.
 *
 * THE THIRD CASE IS WHY THIS RETURNS A SENTINEL rather than null twice over.
 * Falling back to the local socket for an unreachable node would attach the
 * user to *that pane id on this machine* — a different pty, or none, silently.
 * The caller refuses instead and says which machine is missing.
 *
 * One function for every reader of a pty: the browser's terminal attach
 * (ws.ts) and the CLI's `pane read` / `pane send` (routes/pane-io.ts). They
 * used to differ, and the CLI could not reach any remote pane at all.
 */
export function remotePtyTarget(
  db: Database.Database,
  pane: { id: string; node_id?: string | null | undefined },
  dataDir?: string,
): { url: string; headers: Record<string, string> } | null | 'unavailable' {
  const nodeId = pane.node_id ?? LOCAL_NODE_ID;
  if (nodeId === LOCAL_NODE_ID) return null;
  const node = new NodeStore(db).get(nodeId);
  if (!node?.endpoint) return 'unavailable';
  const token = readNodeTokenFor(nodeId, dataDir);
  if (!token) return 'unavailable';
  return {
    url: `${node.endpoint.replace(/\/$/, '')}/pty/${pane.id}`,
    headers: { 'x-muxpad-node-token': token },
  };
}
