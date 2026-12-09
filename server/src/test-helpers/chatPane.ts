import type Database from 'better-sqlite3';

/**
 * Insert a chat's agent pane THE WAY THE PRODUCT WRITES ONE: a `shell` pane
 * whose startup command is `muxpad agent …`, plus the `agent_sessions` row
 * that makes it a chat rather than a terminal.
 *
 * Not `kind = 'agent'`. No production pane has ever had that kind, and the
 * fixtures that inserted it by hand are why a resolver that matched no real
 * chat (`agentPaneForTab`, until it was fixed) passed its tests for months.
 * The workspace and tab the pane belongs to must already exist.
 */
export function insertChatPane(
  db: Database.Database,
  opts: { id: string; tabId: string; createdAt?: number },
): void {
  const at = opts.createdAt ?? 0;
  db.prepare(
    `INSERT INTO panes (id, tab_id, kind, shell, startup_cmd, cwd, created_at)
     VALUES (?, ?, 'shell', '/bin/zsh', 'muxpad agent', '/tmp', ?)`,
  ).run(opts.id, opts.tabId, at);
  db.prepare(
    'INSERT INTO agent_sessions (id, pane_id, created_at, updated_at) VALUES (?, ?, ?, ?)',
  ).run(`s-${opts.id}`, opts.id, at, at);
}

/** A plain terminal in the same tab: a `shell` pane with no agent session. */
export function insertTerminalPane(
  db: Database.Database,
  opts: { id: string; tabId: string; createdAt?: number },
): void {
  db.prepare(
    `INSERT INTO panes (id, tab_id, kind, shell, cwd, created_at)
     VALUES (?, ?, 'shell', '/bin/zsh', '/tmp', ?)`,
  ).run(opts.id, opts.tabId, opts.createdAt ?? 0);
}
