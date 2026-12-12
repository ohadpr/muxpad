import type { ChatEvent } from '@muxpad/shared';
import { inboundTextKey } from '@muxpad/shared';
import { req } from '../api';

/**
 * WHO TYPED each human message — team mode (identity batch, item 2).
 *
 * The server records a row per accepted human send, from the VERIFIED identity
 * (server team/authorship.ts): a key of the text, the time, the person. This
 * joins rows onto bubbles the same way lib/inbound-senders does — by text and
 * bounded by time, oldest row first, each claiming the earliest unclaimed
 * bubble at or after it.
 *
 * A non-owner's text also reaches the transcript as `[from <name>] …`; that
 * tag is the fallback when no row matches (an old row trimmed, a reload on a
 * server whose row predates the bubble). The server never leaves a forged tag
 * leading, so a leading tag in a team transcript is the server's.
 */

export interface MessageAuthor {
  key: string;
  at: number;
  user_id: string;
  name: string;
}

const FRESH_MS = 4_000;
const SKEW_MS = 5_000;
const cache = new Map<string, { at: number; authors: MessageAuthor[] }>();
export const NO_AUTHORS: MessageAuthor[] = [];
const NO_MATCHES: ReadonlyMap<string, string> = new Map();

/** Fetch (or reuse) the recorded authors for one chat; [] on any failure. */
export async function loadMessageAuthors(tabId: string, changed = false): Promise<MessageAuthor[]> {
  const hit = cache.get(tabId);
  if (!changed && hit && Date.now() - hit.at < FRESH_MS) return hit.authors;
  try {
    const r = await req<{ authors: MessageAuthor[] }>(
      `/api/tabs/${encodeURIComponent(tabId)}/authors`,
    );
    const authors = r.authors ?? [];
    cache.set(tabId, { at: Date.now(), authors });
    return authors;
  } catch {
    return hit?.authors ?? NO_AUTHORS;
  }
}

/** Test seam. */
export function resetMessageAuthorsCache(): void {
  cache.clear();
}

/** The mode note the runner may put in front of a send is not part of what was sent. */
const MODE_NOTE = /^\s*<muxpad-mode\b[^>]*>[\s\S]*?<\/muxpad-mode>\s*/;

/** Keys a bubble may have been recorded under. */
function keysOf(text: string): string[] {
  const k = inboundTextKey(text);
  const bare = text.replace(MODE_NOTE, '');
  return bare === text ? [k] : [k, inboundTextKey(bare)];
}

/** event id → author name, for every bubble a recorded row claims. */
export function matchMessageAuthors(
  events: readonly ChatEvent[],
  authors: readonly MessageAuthor[],
): ReadonlyMap<string, string> {
  if (authors.length === 0 || events.length === 0) return NO_MATCHES;
  const byKey = new Map<string, ChatEvent[]>();
  for (const e of events) {
    if (e.kind !== 'user') continue;
    for (const key of keysOf(e.text)) {
      const list = byKey.get(key);
      if (list) list.push(e);
      else byKey.set(key, [e]);
    }
  }
  const out = new Map<string, string>();
  const claimed = new Set<string>();
  for (let i = authors.length - 1; i >= 0; i--) {
    const a = authors[i] as MessageAuthor;
    const list = byKey.get(a.key);
    if (!list) continue;
    const e = list.find((x) => !claimed.has(x.id) && (x.ts === null || x.ts >= a.at - SKEW_MS));
    if (!e) continue;
    claimed.add(e.id);
    out.set(e.id, a.name);
  }
  return out;
}

const TAG = /^\s*\[from ([^\]\n]{1,80})\]\s?/;

/** A leading server tag: `[from alice] hi` → { name: 'alice', rest: 'hi' }. */
export function splitAuthorTag(text: string): { name: string; rest: string } | null {
  const m = text.match(TAG);
  if (!m) return null;
  return { name: (m[1] as string).trim(), rest: text.slice(m[0].length) };
}

/**
 * What a person WROTE, with the server's tag taken off — team shell only.
 *
 * The tag is for the agent (it is how a shared chat's agent knows who is
 * talking), and the server puts it on the text it DELIVERS. Two frames hand
 * that delivered text back to this client before the transcript does: the
 * runner's `turn-start` stamp and a queue row. Shown or compared verbatim,
 * they put `[from ohadpr] Test` on screen as words, and told this client that
 * "Test" and `[from ohadpr] Test` were two different messages.
 *
 * Solo never tags, so there the text is the text — a person who types
 * `[from bob]` in their own muxpad sees exactly that.
 */
export function untaggedText(text: string, team: boolean): string {
  return team ? (splitAuthorTag(text)?.rest ?? text) : text;
}

/** Are these the same send — one as typed, one as the server stamped it? */
export function sameSend(a: string, b: string, team: boolean): boolean {
  const ta = a.trim();
  const tb = b.trim();
  if (ta === tb) return true;
  if (!team) return false;
  return ta === untaggedText(b, true).trim() || untaggedText(a, true).trim() === tb;
}
