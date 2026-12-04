import type Database from 'better-sqlite3';
import { type Principal, isAdmin, teamAuthConfig } from './identity.js';

/**
 * MEMBERS GET NO TERMINAL IN TEAM MODE (review R3, L1 — mitigation).
 *
 * Every pane is a shell running as the server's own Linux account, so a
 * member's browser terminal could read the server's env file, install key
 * and pane-key secret and become anyone (live TM1–TM5). The real fix — a
 * separate account for agents (docs/team/UID-SPLIT-PLAN.md) — waits for a
 * Linux VM. Until then, in team mode a signed-in person who is not an admin:
 *
 *   - cannot create a terminal (a shell tab or pane, or turn a chat into one);
 *   - cannot type into ANY pane's pty — an agent chat's pane is an
 *     interactive shell underneath, and Ctrl-C to the runner is a prompt —
 *     over HTTP (`/input`) or the pty socket;
 *   - cannot attach to a terminal pane at all; an agent chat's pty stream
 *     stays watchable, read-only;
 *   - cannot choose a pane's command, shell or environment beyond a plain
 *     `muxpad agent …`, nor an app's command (both are code run as the
 *     server's account).
 *
 * Agent chats are unaffected: they are driven through the chat socket. Agents
 * (pane principals) and the install keep their reach — an agent already runs
 * commands, which is the residual this does NOT close: a member can still ask
 * their own agent to read the server's secrets.
 */
export function memberWithoutTerminal(p: Principal | null): boolean {
  if (teamAuthConfig().mode === 'off') return false;
  return p?.kind === 'user' && !isAdmin(p);
}

export const NO_TERMINAL =
  'terminals are for admins on this team server; use an agent chat (review R3, L1)';

/** An agent chat (driven by the runner), as opposed to a plain terminal. */
export function isAgentPane(p: {
  kind?: string | null;
  face?: string | null;
  startup_cmd?: string | null;
}): boolean {
  if (p.kind === 'url') return true; // not a shell at all
  return p.face === 'chat' || (p.startup_cmd?.startsWith('muxpad agent') ?? false);
}

/**
 * A startup command a member may ask for: `muxpad agent` and plain flag
 * tokens. It is TYPED INTO A SHELL, so no metacharacter, quote or newline.
 */
export function safeAgentCommand(cmd: string | null | undefined): boolean {
  if (!cmd) return false;
  return /^muxpad agent( [A-Za-z0-9_.:=@/+,-]+)*$/.test(cmd);
}

/** Null = may; else the refusal. */
export function ptyInputRefusal(p: Principal | null): string | null {
  return memberWithoutTerminal(p) ? NO_TERMINAL : null;
}

export function ptyAttachRefusal(
  db: Database.Database,
  p: Principal | null,
  paneId: string,
): string | null {
  if (!memberWithoutTerminal(p)) return null;
  const pane = db.prepare('SELECT kind, face, startup_cmd FROM panes WHERE id = ?').get(paneId) as
    | { kind: string; face: string | null; startup_cmd: string | null }
    | undefined;
  return pane && isAgentPane(pane) ? null : NO_TERMINAL;
}
