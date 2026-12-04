import { useDocumentVisible } from './seen-ack';

/**
 * IS THIS CHAT ON SCREEN RIGHT NOW — active AND the document visible.
 *
 * Kept-alive hidden chats stay mounted behind the active tab (up to
 * `KEEP_ALIVE_CHATS`, plus any held chats — see `lib/tab-keepalive`). Most
 * per-chat polls are already bounded elsewhere:
 *
 *  - `useBrowsers` (`BrowserCards.tsx`) shares one module-level visibility-aware
 *    poller across every mounted chat (commit 9dec6ffd);
 *  - `useChatActions` (`lib/chat-actions.ts`) and `SlackApprovalAlert` already
 *    gate on `active` + `visibilityState` (commit 9dec6ffd);
 *  - unchanged-payload identity preservation already lives in `lib/same-json.ts`
 *    with ref-checked bailouts before `setState` (commit 47506708), so this
 *    module deliberately does not duplicate `sameJsonOr`.
 *
 * What remained ungated was per-chat event/resync refetching and background
 * timers: `ChatCards` subscribed to `cards.updated`, `subscribeResync`, and its
 * 30s age clock regardless of visibility, and ChatPane's 60s `SPAWN_ROUNDS_NET_MS`
 * safety net gated on `active` without checking document visibility. Keying
 * those on `useChatLive(active)` keeps hidden/backgrounded chats quiet and
 * fetches once immediately on return.
 */
export function useChatLive(active: boolean): boolean {
  const visible = useDocumentVisible();
  return active && visible;
}
