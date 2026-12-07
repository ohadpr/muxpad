import {
  CARD_REQUEST_MAX_CHARS,
  CardFormatSchema,
  cardChangeMessage,
  cardRemovalMessage,
} from '@muxpad/shared';
import type Database from 'better-sqlite3';
import { Hono } from 'hono';
import { z } from 'zod';
import type { AgentBridge } from '../agent-bridge.js';
import type { EventBus } from '../events.js';
import { TabCardStore } from '../store/TabCardStore.js';
import { TabStore } from '../store/TabStore.js';

const SetSchema = z.object({
  content: z.string(),
  format: CardFormatSchema.optional(),
  /** ms between expected writes; null clears the expectation, absent leaves it. */
  every_ms: z.number().int().positive().nullable().optional(),
});

/**
 * REST for `muxpad card` — see shared/src/cards.ts for what a card is.
 *
 * Mounted under /api/tabs because a card belongs to a CHAT, and a chat is a
 * tab. The CLI passes `MUXPAD_TAB_ID`, which ptyd already puts in every pane's
 * environment, so a writer inside a chat names no id at all.
 *
 * Thin by construction: every limit and the upsert itself live in
 * TabCardStore, so the HTTP door and any other caller get one answer. What
 * lives here is the tab check and the event.
 */
/**
 * The schedules muxpad can SEE that name this card.
 *
 * Three ways a cron can be bound to a card, and the database holds only two
 * of them: the `--card=` column, and a `muxpad card set <name>` written into
 * the prompt. The third — a cron that runs a script which writes the card —
 * leaves the card's name nowhere at all. Measured here: `nw-open` and
 * `nw-close` keep the market card fresh by running `scripts/market_card.sh`,
 * and a text search for "market" finds neither.
 *
 * So this is a HINT for the message, never an inventory, and the message says
 * so rather than implying the list is the answer.
 *
 * PAUSED ONES COUNT. A disabled cron cannot bring the card back today, but it
 * is litter named for something that no longer exists, and somebody resuming
 * it later gets a job writing a card nobody kept. The caller is told which is
 * which.
 */
export function cardWriters(
  db: Database.Database,
  card: string,
): Array<{ name: string; enabled: boolean }> {
  try {
    // `_` and `%` are LIKE wildcards and both are legal in a card name, so the
    // pattern escapes them — without this, a card called `a_b` would claim the
    // schedules of `axb`.
    const like = `%${card.replace(/([\\%_])/g, '\\$1')}%`;
    return (
      db
        .prepare(
          `SELECT name, enabled FROM crons
             WHERE card = ?
                OR prompt LIKE ? ESCAPE '\\'
             ORDER BY enabled DESC, name`,
        )
        .all(card, like) as Array<{ name: string; enabled: number }>
    ).map((r) => ({ name: r.name, enabled: r.enabled === 1 }));
  } catch {
    // An older database with no `card` column must not break a deletion: the
    // card still goes, the chat just hears nothing about writers.
    return [];
  }
}

/**
 * EVERY card on the install, for the cards page.
 *
 * Its own router because it is mounted at `/api/cards` rather than under
 * `/api/tabs/:tabId` — a page that spans every chat cannot be a child of one.
 * Deliberately not `/api/tabs/cards`: that path would be a tab whose id is
 * the literal string "cards", and a route that only works because no chat is
 * called that is a route waiting to break.
 */
export function allCardsRoutes(deps: { db: Database.Database }): Hono {
  const app = new Hono();
  const cards = new TabCardStore(deps.db);
  app.get('/', (c) => c.json({ cards: cards.listAll() }));
  /**
   * The owner's arrangement of the page: every card id, in order.
   *
   * No event. The order is the page's, not a chat's — no pinned row moves, so
   * there is nothing for a connected chat to redraw, and the page itself polls.
   * A second device showing the page picks the order up on its next poll.
   */
  app.put('/order', async (c) => {
    const parsed = z
      .object({ ids: z.array(z.string().min(1).max(64)).max(2000) })
      .safeParse(await c.req.json().catch(() => null));
    if (!parsed.success)
      return c.json(
        { error: { code: 'bad_request', message: 'body must be {ids: string[]}' } },
        400,
      );
    return c.json({ placed: cards.reorder(parsed.data.ids) });
  });
  return app;
}

/** What telling a chat's agent came to. `queued` = it arrives when the
 *  current turn ends, which is still delivered; a refusal carries the reason
 *  so the page can say why nobody was told rather than implying somebody was. */
export type ToldResult = { ok: true; queued: boolean } | { ok: false; reason: string };

/**
 * Hand a sentence to the agent in a chat — THE SAME DOOR `muxpad agent send`
 * and cron results use (agentBridge.send → ws submitSend), resolved from the
 * TAB at send time, not a second path. The tab is what a card belongs to; the
 * pane under it is replaced by every respawn, so a pane id remembered anywhere
 * is a destination that was right once.
 *
 * NEVER INTO A FINISHED CHAT. A message into a retired chat REVIVES it (that is
 * what `agent send` is for), and clearing litter from a chat you finished with
 * must not wake it up to discuss the litter.
 */
/**
 * The pane carrying a chat's agent: the newest pane in the tab with an
 * `agent_sessions` row, which is what makes a pane a chat rather than a
 * terminal.
 *
 * NOT `agentPaneForTab` (browser/ResumeAfterHandback), which this first used
 * and which answered "no agent" for every real chat: it selects
 * `panes.kind = 'agent'`, and no production pane has that kind — measured on
 * the live database, 2,688 panes, every one `shell` or `url`, 2,658 of them
 * with an agent session. Its tests insert `kind='agent'` rows by hand, so
 * they pass. Found by driving this page against a real instance.
 */
export function chatAgentPane(db: Database.Database, tabId: string): string | null {
  const row = db
    .prepare(
      `SELECT p.id FROM panes p JOIN agent_sessions s ON s.pane_id = p.id
        WHERE p.tab_id = ? ORDER BY p.created_at DESC LIMIT 1`,
    )
    .get(tabId) as { id: string } | undefined;
  return row?.id ?? null;
}

function tellChat(
  deps: { db: Database.Database; agentBridge?: Pick<AgentBridge, 'send'> | undefined },
  retired: boolean,
  tabId: string,
  text: string,
): ToldResult {
  if (retired) return { ok: false, reason: 'that chat is finished, so nobody was told' };
  const pane = chatAgentPane(deps.db, tabId);
  if (!pane) return { ok: false, reason: 'that chat has no agent to tell' };
  if (!deps.agentBridge) return { ok: false, reason: 'agent relay unavailable' };
  return deps.agentBridge.send(pane, text);
}

export function cardsRoutes(deps: {
  db: Database.Database;
  events?: EventBus | undefined;
  /** The chat-message door. Optional so the CRUD routes stand alone in tests;
   *  without it the two tell-the-agent routes answer `told: {ok:false}`. */
  agentBridge?: Pick<AgentBridge, 'send'> | undefined;
}): Hono {
  const app = new Hono();
  const cards = new TabCardStore(deps.db);
  const tabs = new TabStore(deps.db);

  const bad = (message: string) => ({ error: { code: 'bad_request' as const, message } });

  /** Tell every connected device this chat's cards moved. Thin — see the
   *  event's own note: the client re-fetches rather than trusting a payload. */
  const announce = (tabId: string) => deps.events?.emit({ type: 'cards.updated', tab_id: tabId });

  /** A card on a tab that does not exist is a typo, not an empty list. */
  const haveTab = (tabId: string) => tabs.getById(tabId) !== null;
  /** The shared Tab shape does not carry retirement (it is a sidebar concern
   *  the store folds into its lists), so it is read where it is needed. */
  const isRetired = (tabId: string) =>
    (
      deps.db.prepare('SELECT retired_at FROM tabs WHERE id = ?').get(tabId) as
        | { retired_at: number | null }
        | undefined
    )?.retired_at != null;

  app.get('/:tabId/cards', (c) => {
    const tabId = c.req.param('tabId');
    if (!haveTab(tabId)) return c.json(bad('no such chat'), 404);
    return c.json({ cards: cards.list(tabId) });
  });

  app.get('/:tabId/cards/:name', (c) => {
    const tabId = c.req.param('tabId');
    if (!haveTab(tabId)) return c.json(bad('no such chat'), 404);
    const card = cards.get(tabId, c.req.param('name'));
    return card ? c.json(card) : c.json(bad('no such card'), 404);
  });

  app.put('/:tabId/cards/:name', async (c) => {
    const tabId = c.req.param('tabId');
    if (!haveTab(tabId)) return c.json(bad('no such chat'), 404);
    const parsed = SetSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json(bad('body must be {content, format?, every_ms?}'), 400);
    const r = cards.set({
      tabId,
      name: c.req.param('name'),
      content: parsed.data.content,
      ...(parsed.data.format ? { format: parsed.data.format } : {}),
      ...(parsed.data.every_ms !== undefined ? { everyMs: parsed.data.every_ms } : {}),
    });
    // The store's refusals are the user-facing ones (name shape, size cap, per
    // chat cap), so its sentence is relayed verbatim rather than re-worded into
    // something less specific.
    if (!r.ok) return c.json(bad(r.reason), 400);
    announce(tabId);
    return c.json(r.card, r.created ? 201 : 200);
  });

  /**
   * Remove a card — and say WHO STILL WRITES IT.
   *
   * A card is usually kept fresh by a schedule (`cron new --card=<name>`), and
   * deleting the card alone leaves that running: the card returns on the next
   * fire, which reads as the button being broken. The caller cannot know that
   * on its own, and an agent sent looking for it will sometimes look wrong, so
   * the deletion answers with the schedules carrying this card's name.
   *
   * 200 with a body rather than 204, because an answer with nothing in it was
   * the old contract and the writers are the whole point of the new one.
   */
  app.delete('/:tabId/cards/:name', (c) => {
    const tabId = c.req.param('tabId');
    if (!haveTab(tabId)) return c.json(bad('no such chat'), 404);
    const name = c.req.param('name');
    const gone = cards.clear(tabId, name);
    // Only on a real deletion: an event per no-op is a repaint per no-op on
    // every connected device.
    if (gone) announce(tabId);
    if (!gone) return c.json(bad('no such card'), 404);
    return c.json({ writers: cardWriters(deps.db, name) });
  });

  /**
   * DISMISS — the cards page's swipe: remove the card AND tell its agent.
   *
   * One request, not a DELETE followed by a send, so a phone that loses the
   * network between the two cannot leave a card gone with nobody told (or
   * told about a card still there). The page has already taken the row off
   * screen before this is sent; this is the part that must not be silent.
   *
   * An ALREADY-GONE card is a 200 with `removed: false`, not a 404. The agent
   * clearing it in the seconds between a poll and the swipe is the same
   * outcome the person asked for, and a page that reported it as a failure
   * would put back a card that no longer exists. Nobody is told in that case
   * — there is nothing left to retire that the agent did not just retire.
   */
  app.post('/:tabId/cards/:name/dismiss', (c) => {
    const tabId = c.req.param('tabId');
    if (!haveTab(tabId)) return c.json(bad('no such chat'), 404);
    const name = c.req.param('name');
    const removed = cards.clear(tabId, name);
    if (!removed) return c.json({ removed: false, writers: [], told: null });
    announce(tabId);
    const writers = cardWriters(deps.db, name);
    const told = tellChat(
      deps,
      isRetired(tabId),
      tabId,
      cardRemovalMessage(name, writers, 'cards-page'),
    );
    return c.json({ removed: true, writers, told });
  });

  /**
   * A CHANGE REQUEST — the person's words, forwarded to the card's agent.
   *
   * Not an edit of the card. The card is the agent's output, usually re-written
   * by a schedule, and a body edited in place is reverted at the next fire; the
   * request goes to whoever can make the change stick. 202 when delivered or
   * queued behind a running turn; 409 with the reason when nobody could be told,
   * so the page keeps the text in the box rather than discarding it.
   */
  app.post('/:tabId/cards/:name/request', async (c) => {
    const tabId = c.req.param('tabId');
    if (!haveTab(tabId)) return c.json(bad('no such chat'), 404);
    const name = c.req.param('name');
    if (!cards.get(tabId, name)) return c.json(bad('no such card'), 404);
    const parsed = z
      .object({ text: z.string().trim().min(1).max(CARD_REQUEST_MAX_CHARS) })
      .safeParse(await c.req.json().catch(() => null));
    if (!parsed.success)
      return c.json(bad(`body must be {text}, 1–${CARD_REQUEST_MAX_CHARS} characters`), 400);
    const told = tellChat(deps, isRetired(tabId), tabId, cardChangeMessage(name, parsed.data.text));
    return c.json({ told }, told.ok ? 202 : 409);
  });

  return app;
}
