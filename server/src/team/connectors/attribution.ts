import type Database from 'better-sqlite3';
import { currentPrincipal } from '../actor.js';
import { principalUser } from '../identity.js';

/**
 * "Posts/PRs say which person's agent sent them" (DECISIONS: one Trayo bot,
 * one GitHub App, no personal tokens). Everything outbound carries this.
 */
export interface Attribution {
  /** "Ana R" — the chat owner's name, else the part of their email before @. */
  person: string | null;
  email: string | null;
  /** The chat the agent is running in, when the call came from one. */
  chat: string | null;
  paneId: string | null;
  /** A signed-in PERSON made the call directly — not their agent (R1, C11). */
  byPerson: boolean;
}

export function attributionFor(db: Database.Database): Attribution {
  const p = currentPrincipal();
  const user = principalUser(p);
  const paneId = p?.kind === 'pane' ? p.paneId : null;
  let chat: string | null = null;
  if (paneId) {
    const row = db
      .prepare('SELECT t.name FROM panes p JOIN tabs t ON t.id = p.tab_id WHERE p.id = ?')
      .get(paneId) as { name: string } | undefined;
    chat = row?.name ?? null;
  }
  return {
    person: user ? user.name?.trim() || user.email.split('@')[0] || user.email : null,
    email: user?.email ?? null,
    chat,
    paneId,
    byPerson: p?.kind === 'user',
  };
}

/** One line for the bottom of a Slack message or a PR body. */
export function attributionLine(a: Attribution): string {
  if (a.byPerson && a.person) return `Sent by ${a.person} via team-muxpad`;
  const who = a.person ? `${a.person}'s agent` : 'a team-muxpad agent';
  return a.chat
    ? `Sent by ${who} (chat: ${a.chat}) via team-muxpad`
    : `Sent by ${who} via team-muxpad`;
}
