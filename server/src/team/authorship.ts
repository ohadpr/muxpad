import { inboundTextKey, isMachineMessage, stripMentionContext } from '@muxpad/shared';
import type Database from 'better-sqlite3';
import { monotonicFactory } from 'ulid';
import type { UserRow } from './UserStore.js';
import { type Principal, teamAuthConfig } from './identity.js';

/**
 * WHO SAID THIS — message authorship in team mode (identity batch, item 2/3).
 *
 * muxpad does not write the agent's transcript; it tails the harness's file.
 * So a human message carries its author two ways:
 *
 *  1. A ROW per accepted send (`message_authors`), written HERE from the
 *     VERIFIED principal of the request — never from anything in the request
 *     body. A client that puts an `author` field on its frame is ignored, and
 *     the row's user id is the socket's / request's identity at send time. The
 *     client joins rows onto bubbles by text key + time (the same join as
 *     `inbound_messages`, see web lib/inbound-senders).
 *
 *  2. A TAG in the text the agent receives — `[from alice] …` — whenever the
 *     sender is not the chat's owner, so the agent knows who is talking. The
 *     tag is therefore in the transcript too, and survives reload, replay and
 *     the archive on its own.
 *
 * DECISION: the OWNER's messages are not tagged (the agent's whole context is
 * that this is its owner's chat, and a tag on every line is noise in every
 * prompt). That would make the tag forgeable — an owner, or a teammate's
 * message routed through somewhere untagged, could start with "[from bob]".
 * So the tag is NEVER optional when the text itself looks like a tag or like a
 * muxpad machine marker (`<muxpad-cron …>`, deliveries, …): those get the
 * real author's tag in front, which both tells the agent the truth and stops
 * the UI from drawing a person's words as a schedule or as somebody else.
 *
 * Single-user mode: nothing here runs — no rows, no tags.
 */

const ulid = monotonicFactory();

/** Rows kept per chat. Tiny rows (no text); generous so the archive keeps them. */
export const MAX_AUTHORS_PER_TAB = 5_000;

/** A leading `[from …]` — what a tag looks like, forged or real. */
const TAG_LIKE = /^\s*\[from\b/i;
/** The web's `@` direction block (web lib/chat-mention DIRECT_OPEN). It must
 *  stay leading for the receiving chat to draw its card, so a tag goes after it. */
const DIRECT_BLOCK = /^\s*<muxpad-direct\b[^>]*>[\s\S]*?<\/muxpad-direct>\s*/;

const off = () => teamAuthConfig().mode === 'off';

/** How a person is named in tags and labels: their name, else the part before the @. */
export function personName(u: Pick<UserRow, 'email' | 'name'>): string {
  return u.name?.trim() || u.email.split('@')[0] || u.email;
}

export function authorTag(name: string): string {
  // `]` and newlines would end or break the tag; cap at 80 chars to match the
  // client's TAG regex ({1,80}) so long names/agent titles never render raw.
  return `[from ${name
    .replace(/[\]\n\r]/g, ' ')
    .trim()
    .slice(0, 80)
    .trim()}]`;
}

function tabOf(
  db: Database.Database,
  paneId: string,
): { id: string; owner_id: string | null; name: string } | null {
  return (
    (db
      .prepare(
        'SELECT t.id, t.owner_id, t.name FROM panes p JOIN tabs t ON t.id = p.tab_id WHERE p.id = ?',
      )
      .get(paneId) as { id: string; owner_id: string | null; name: string } | undefined) ?? null
  );
}

function withTag(text: string, tag: string): string {
  const block = text.match(DIRECT_BLOCK)?.[0];
  if (block) return `${block}${tag} ${text.slice(block.length).trimStart()}`;
  return `${tag} ${text.trimStart()}`;
}

/**
 * The text to deliver for a send by `p` into `paneId`.
 *
 * - a PERSON who is not the chat's owner (an ownerless, team-shared chat has
 *   no owner, so everyone is tagged there): `[from <name>] text`;
 * - the owner: unchanged, unless the text looks like a tag or a machine marker;
 * - an AGENT (pane key) whose text looks like a tag: `[from agent: <chat>]`
 *   in front, so an agent cannot pass its words off as a person's.
 */
export function stampSend(
  db: Database.Database,
  p: Principal | null,
  paneId: string,
  text: string,
): string {
  if (off() || !p) return text;
  const block = text.match(DIRECT_BLOCK)?.[0] ?? '';
  const body = text.slice(block.length);
  if (p.kind === 'user') {
    const tab = tabOf(db, paneId);
    const owner = !!tab?.owner_id && tab.owner_id === p.user.id;
    const forged = TAG_LIKE.test(body) || (!block && isMachineMessage(text));
    if (owner && !forged) return text;
    return withTag(text, authorTag(personName(p.user)));
  }
  if (p.kind === 'pane' && TAG_LIKE.test(body)) {
    const from = tabOf(db, p.paneId);
    return withTag(text, authorTag(`agent: ${from?.name ?? 'unknown chat'}`));
  }
  return text;
}

/** The key a bubble is joined on: the delivered text as the READER sees it. */
export function authorKey(text: string): string {
  return inboundTextKey(stripMentionContext(text));
}

/**
 * Record that a PERSON's message was accepted into `paneId`'s chat. Agents and
 * schedules are labelled elsewhere (inbound_messages / the cron marker), so
 * only `user` principals write here. Never throws into the send path.
 */
export function recordAuthor(
  db: Database.Database,
  p: Principal | null,
  paneId: string,
  delivered: string,
  at = Date.now(),
): void {
  if (off() || p?.kind !== 'user') return;
  try {
    const tab = tabOf(db, paneId);
    if (!tab) return;
    db.prepare(
      'INSERT INTO message_authors (id, tab_id, at, text_key, user_id) VALUES (?, ?, ?, ?, ?)',
    ).run(ulid(), tab.id, at, authorKey(delivered), p.user.id);
    db.prepare(
      `DELETE FROM message_authors WHERE tab_id = ? AND id NOT IN (
         SELECT id FROM message_authors WHERE tab_id = ? ORDER BY at DESC, id DESC LIMIT ?)`,
    ).run(tab.id, tab.id, MAX_AUTHORS_PER_TAB);
  } catch {
    // A label is worth strictly less than a delivered message.
  }
}

export interface MessageAuthor {
  key: string;
  at: number;
  user_id: string;
  /** Resolved now from the users table, so a renamed person shows their name. */
  name: string;
}

/** Every recorded human author in this chat, NEWEST FIRST. */
export function listAuthors(db: Database.Database, tabId: string): MessageAuthor[] {
  if (off()) return [];
  const rows = db
    .prepare(
      `SELECT a.text_key, a.at, a.user_id, u.email, u.name FROM message_authors a
         LEFT JOIN users u ON u.id = a.user_id
        WHERE a.tab_id = ? ORDER BY a.at DESC, a.id DESC LIMIT ?`,
    )
    .all(tabId, MAX_AUTHORS_PER_TAB) as Array<{
    text_key: string;
    at: number;
    user_id: string;
    email: string | null;
    name: string | null;
  }>;
  return rows.map((r) => ({
    key: r.text_key,
    at: r.at,
    user_id: r.user_id,
    name: r.email ? personName({ email: r.email, name: r.name }) : 'a former member',
  }));
}

/** Slack between a row's `at` and the transcript's stamp of the same message. */
const SKEW_MS = 5_000;

/**
 * The author of one archived user message, for a search hit: the newest row in
 * that chat with the same key, sent no later than the message landed.
 */
export function authorForArchived(
  db: Database.Database,
  tabId: string,
  text: string,
  ts: number | null,
): string | null {
  if (off()) return null;
  const row = db
    .prepare(
      `SELECT u.email, u.name FROM message_authors a LEFT JOIN users u ON u.id = a.user_id
        WHERE a.tab_id = ? AND a.text_key = ? AND (? IS NULL OR a.at <= ?)
        ORDER BY a.at DESC LIMIT 1`,
    )
    .get(tabId, authorKey(text), ts, ts === null ? null : ts + SKEW_MS) as
    | { email: string | null; name: string | null }
    | undefined;
  if (!row) return null;
  return row.email ? personName({ email: row.email, name: row.name }) : 'a former member';
}
