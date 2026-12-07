import { type CardWithChat, cardIsStale } from '@muxpad/shared';

/**
 * THE CARDS PAGE'S ORDER, as arithmetic — free of React and of the DOM, for
 * the same reason swipe-axis.ts is: it is the part that is easy to get wrong
 * and impossible to eyeball.
 *
 * ─── TWO ORDERS, AND WHICH ONE A MOVE CHANGES ───────────────────────────────
 * The page shows OVERDUE FIRST — that is the question it exists to answer
 * (CardsView's header) — and within each half, the owner's arrangement. So
 * there is the BASE order (what the server stores: the owner's arrangement of
 * every live card) and the DISPLAYED order (base, partitioned stale-first).
 *
 * A move edits the BASE, never the displayed list. Persisting the displayed
 * order would bake "overdue first" into the stored positions: a card that was
 * overdue the day you rearranged would stay pinned at the top long after its
 * writer recovered, and nobody would know why. So "move the backup card up
 * one" means "put it just before the card above it ON SCREEN", expressed as a
 * position in the base order — which is what the owner sees and what survives
 * the card going stale or fresh again.
 *
 * ─── AND A MOVE STAYS IN ITS HALF ───────────────────────────────────────────
 * An overdue card dragged below a healthy one would be put straight back on
 * the next render, because the partition is recomputed from the clock. A
 * control that snaps back reads as broken, so up/down stop at the group's
 * edge and a drag can only target neighbours in its own group.
 */

/** Live cards in the owner's order, with optimistic local state applied. */
export function baseOrder(
  cards: readonly CardWithChat[],
  /** The arrangement the page has committed locally but the server may not
   *  have echoed yet — null when the page has nothing pending. */
  override: readonly string[] | null,
  /** Cards removed on screen whose removal may not have landed. */
  hidden: ReadonlySet<string>,
): CardWithChat[] {
  const live = cards.filter((c) => !c.chat.retired && !hidden.has(c.id));
  if (!override) return live;
  const at = new Map(override.map((id, i) => [id, i]));
  // A card the override does not know (it arrived after the move) keeps the
  // server's placement for it, which is above the placed ones — see
  // migration 64 on why a new card goes on top. Stable sort, so the server's
  // newest-first order among the unknown survives.
  return [...live].sort(
    (a, b) =>
      (at.get(a.id) ?? Number.NEGATIVE_INFINITY) - (at.get(b.id) ?? Number.NEGATIVE_INFINITY),
  );
}

/** The two halves the page draws, in order. */
export function displayGroups(
  base: readonly CardWithChat[],
  now: number,
): { stale: CardWithChat[]; fresh: CardWithChat[] } {
  return {
    stale: base.filter((c) => cardIsStale(c, now)),
    fresh: base.filter((c) => !cardIsStale(c, now)),
  };
}

/**
 * Move `id` to sit just before (`side: 'before'`) or just after `targetId` in
 * the base order. Returns the new base ids; unchanged if either is missing.
 */
export function placeNextTo(
  ids: readonly string[],
  id: string,
  targetId: string,
  side: 'before' | 'after',
): string[] {
  if (id === targetId || !ids.includes(id) || !ids.includes(targetId)) return [...ids];
  const rest = ids.filter((x) => x !== id);
  const t = rest.indexOf(targetId);
  rest.splice(side === 'before' ? t : t + 1, 0, id);
  return rest;
}

/**
 * One step up (-1) or down (+1) WITHIN the card's displayed group. Null when
 * it is already at that edge of its group — the caller disables the control
 * rather than offering a move that would be undone by the partition.
 */
export function stepWithinGroup(
  baseIds: readonly string[],
  group: readonly string[],
  id: string,
  delta: -1 | 1,
): string[] | null {
  const i = group.indexOf(id);
  const neighbour = group[i + delta];
  if (i < 0 || !neighbour) return null;
  return placeNextTo(baseIds, id, neighbour, delta < 0 ? 'before' : 'after');
}

/**
 * How far a card must be swiped to be dismissed: a FRACTION of its width, or
 * a flick.
 *
 * 0.35, which is lower than the tab tray's 0.4 latch, because there is no tray
 * here to stop on — the release either removes the card or puts it back — and
 * higher than nothing, because removing a card asks its agent to retire
 * whatever writes it. An accidental brush must not do that; the undo the page
 * offers is the second net, not the first.
 */
export const DISMISS_FRACTION = 0.35;
/** Px/ms leftwards that counts as a flick regardless of distance. Roughly a
 *  quarter-screen in a quarter second on a phone — a deliberate throw. */
export const DISMISS_FLICK_VELOCITY = 0.6;
/** ...but a flick still has to travel: a fast 10px twitch is not intent. */
export const DISMISS_FLICK_MIN = 48;

/** Does a released leftward swipe remove the card? */
export function shouldDismiss(dx: number, width: number, velocity: number): boolean {
  if (dx >= 0) return false;
  if (-dx >= width * DISMISS_FRACTION) return true;
  return -dx >= DISMISS_FLICK_MIN && velocity <= -DISMISS_FLICK_VELOCITY;
}

/**
 * How long a removal can still be taken back before its agent is told.
 *
 * The card leaves the screen on the swipe — that part does not wait for
 * anything. What waits is the MESSAGE, because the message is the
 * irreversible half: it asks the agent to find and retire whatever writes the
 * card, and an agent that has already deleted a cron is not un-told by an
 * undo. Five seconds is the usual undo-toast lifetime (Gmail's default) and
 * shorter than it takes to notice the wrong row went.
 */
export const DISMISS_UNDO_MS = 5000;
