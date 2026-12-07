/**
 * WHAT A CHAT'S AGENT IS TOLD WHEN SOMEBODY ACTS ON ONE OF ITS CARDS.
 *
 * A card is an agent's output. Removing one, or wanting it different, is a
 * request to whoever made it — not a silent local edit — because the card has
 * a WRITER, and a card changed or cleared behind its writer's back is undone
 * on the writer's next fire. That reads as the button not working.
 *
 * Two doors send these. The chat's own card controls (web ChatCards) send them
 * from the browser through the chat socket, as a message the person sent; the
 * cards page sends them from the server (routes/cards.ts), because that page
 * is not inside any chat and has no socket to send on. ONE wording, here, so
 * the two doors cannot drift into telling an agent different things about the
 * same act.
 */

/** A schedule muxpad can see that names this card. */
export interface CardWriter {
  name: string;
  enabled: boolean;
}

/**
 * The removal message.
 *
 * Names what the database knew — including PAUSED schedules, which are litter
 * even when they cannot fire, and which somebody will one day resume into a
 * card that no longer exists. Then says plainly that the list may be short:
 * measured on this machine, `nw-open` and `nw-close` keep the market card
 * fresh by running a script, so the card's name is nowhere in the database.
 * Staying quiet on an empty list would be staying quiet in exactly that case.
 *
 * `where` is the opening clause, because the agent should know where the act
 * happened: a card removed "from this chat" was removed in front of it, one
 * removed from the cards page was removed by somebody who was not reading the
 * conversation at all.
 */
export function cardRemovalMessage(
  cardName: string,
  writers: readonly CardWriter[],
  where: 'chat' | 'cards-page' = 'chat',
): string {
  const live = writers.filter((w) => w.enabled).map((w) => `\`${w.name}\``);
  const paused = writers.filter((w) => !w.enabled).map((w) => `\`${w.name}\``);
  const known: string[] = [];
  if (live.length) known.push(`${live.join(', ')} still write${live.length > 1 ? '' : 's'} it`);
  if (paused.length)
    known.push(
      `${paused.join(', ')} ${paused.length > 1 ? 'are' : 'is'} paused but still named for it`,
    );
  return [
    where === 'cards-page'
      ? `I removed the \`${cardName}\` card from the Cards page — I don't need it any more.`
      : `I removed the \`${cardName}\` card from this chat.`,
    known.length
      ? `Schedules muxpad can see: ${known.join('; ')}.`
      : 'muxpad knows of no schedule naming it.',
    'That list is a hint, not an inventory — a card is often written by a script a cron runs, and then its name is nowhere in the database.',
    `Find what actually keeps it fresh (\`muxpad cron list\`, this chat's history, any helper script), retire or repoint it, delete what rendered it, and tell me in one line what you removed.`,
  ].join(' ');
}

/**
 * A change request typed on the cards page, as the agent receives it.
 *
 * The person's words verbatim — they are the spec, and paraphrasing them on
 * the way in would be muxpad deciding what was meant. Around them, only the
 * two facts the agent cannot infer: WHICH card (the request was typed under it,
 * so the person never names it), and that a change made to the card alone is
 * overwritten by its writer's next fire, so the writer is where it has to land.
 */
export function cardChangeMessage(cardName: string, request: string): string {
  return [
    `Change request for the \`${cardName}\` card, sent from the Cards page:`,
    '',
    request.trim(),
    '',
    `Update the card (\`muxpad card set ${cardName}\`) AND whatever writes it — a schedule or script that refreshes it would undo a change made to the card alone. Tell me in one line what you changed.`,
  ].join('\n');
}

/** The longest change request the cards page will forward — a request, not a
 *  document. Same order as a card's own cap: past this, write it in the chat. */
export const CARD_REQUEST_MAX_CHARS = 4000;
