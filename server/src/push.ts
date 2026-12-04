import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type MuxpadEvent, rowNounTitle } from '@muxpad/shared';
import type Database from 'better-sqlite3';
import webpush from 'web-push';
import type { EventBus } from './events.js';
import { AppStore } from './store/AppStore.js';
import { PaneStore } from './store/PaneStore.js';
import { TabStore } from './store/TabStore.js';
import { WorkspaceStore } from './store/WorkspaceStore.js';
import { clockIndex, isSubChat } from './tab-clock.js';
import {
  forgetPushOwner,
  pushPresenceUser,
  pushRecipients,
  recordPushOwner,
} from './team/push-scope.js';

/**
 * Web Push for the installed PWA (iOS home-screen app included). VAPID
 * keys are generated once and persisted to `<dataDir>/vapid.json`;
 * subscriptions live in the `push_subscriptions` table (one row per
 * browser/device). Payloads are small JSON blobs the service worker
 * (web/public/sw.js) turns into showNotification() calls.
 *
 * NOTE: Web Push only works when the app is served from a secure context
 * (https). Over plain http the client can't even register a service
 * worker, so these routes sit dormant — harmless but unused.
 */

export interface PushPayload {
  title: string;
  body: string;
  /**
   * SPA path to open on tap, e.g. `/w/dev/t/muxpad?ptab=<id>&pane=<id>`.
   * The ptab/pane params are the COLD-START channel for pane focus: a tap
   * that boots the PWA fresh can't receive a SW postMessage reliably, so
   * the app reads them at boot (web/src/main.tsx) and strips them.
   */
  url: string;
  /** Pane-focus hints for the WARM path (SW → postMessage → open client). */
  tab_id?: string;
  pane_id?: string;
  /** Coalescing key — repeat notifications with the same tag replace. */
  tag?: string;
}

/**
 * How long the push service holds an undelivered message for a device it
 * can't currently reach.
 *
 * Was 300s, which quietly made push useless for the case it exists to serve:
 * a phone asleep in a pocket, on a flaky cell, or simply off for a bit misses
 * the window and the "your agent is waiting on you" ping is dropped with no
 * retry and no trace. An hour is the point where the notification stops being
 * useful and starts being archaeology — an agent that asked a question 90
 * minutes ago is either finished or long stalled, and buzzing then is noise.
 *
 * An hour of holding is only safe because of `topicFor()` below: without
 * collapsing, a device that comes back after 30 minutes would get every
 * queued ping at once.
 */
const PUSH_TTL_SECONDS = 3600;

/**
 * Collapse key. The push service keeps only the LATEST undelivered message
 * per (subscription, topic) — so a pane that rang five times while the phone
 * was unreachable delivers one current notification instead of a five-deep
 * stack of stale ones. We reuse the payload's `tag` (the pane id for pane
 * notifications), which is already the client-side collapse key, so the
 * server-side and client-side coalescing agree.
 *
 * The Topic header is constrained to <=32 base64url characters; anything that
 * doesn't fit is dropped rather than risking a 400 from the push service.
 */
function topicFor(tag: string | undefined): string | undefined {
  if (!tag) return undefined;
  return /^[A-Za-z0-9_-]{1,32}$/.test(tag) ? tag : undefined;
}

interface VapidKeys {
  publicKey: string;
  privateKey: string;
}

interface SubscriptionRow {
  endpoint: string;
  subscription: string;
}

export class PushService {
  private readonly keys: VapidKeys;

  constructor(
    private readonly db: Database.Database,
    dataDir: string,
  ) {
    this.keys = loadOrCreateVapidKeys(dataDir);
    webpush.setVapidDetails(
      // VAPID `sub` — a contact URI the push service may use to reach the
      // operator. muxpad is self-hosted, so default to a placeholder and
      // let the operator override.
      process.env.MUXPAD_PUSH_SUBJECT ?? 'mailto:muxpad@example.com',
      this.keys.publicKey,
      this.keys.privateKey,
    );
  }

  /** team-muxpad: the route layer scopes subscriptions per person. */
  get database(): Database.Database {
    return this.db;
  }

  get publicKey(): string {
    return this.keys.publicKey;
  }

  subscribe(subscription: { endpoint: string }): void {
    this.db
      .prepare(
        `INSERT INTO push_subscriptions (endpoint, subscription, created_at)
         VALUES (?, ?, ?)
         ON CONFLICT(endpoint) DO UPDATE SET subscription = excluded.subscription`,
      )
      .run(subscription.endpoint, JSON.stringify(subscription), Date.now());
    recordPushOwner(this.db, subscription.endpoint);
  }

  unsubscribe(endpoint: string): void {
    this.db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?').run(endpoint);
    forgetPushOwner(this.db, endpoint);
  }

  count(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS n FROM push_subscriptions').get() as {
      n: number;
    };
    return row.n;
  }

  /**
   * Send `payload` to every stored subscription. Permanently-dead
   * subscriptions are pruned; other failures are logged and left in place
   * so a transient push-service outage doesn't wipe the table. Pruned
   * statuses: 404/410 (user removed the PWA / cleared site data) AND
   * 401/403 (the subscription was minted under DIFFERENT VAPID keys —
   * after a key rotation or vapid.json loss every old subscription fails
   * this way forever; retaining them spams errors on every send and can
   * never recover — the client re-subscribes with the current key on its
   * next enable/boot check).
   */
  async send(payload: PushPayload, only?: (endpoint: string) => boolean): Promise<void> {
    const all = this.db
      .prepare('SELECT endpoint, subscription FROM push_subscriptions')
      .all() as SubscriptionRow[];
    // team-muxpad: only the devices of the person this is about.
    const scoped = pushRecipients(this.db, payload);
    const forWhom = only ? (e: string) => only(e) && scoped(e) : scoped;
    const rows = all.filter((r) => forWhom(r.endpoint));
    const body = JSON.stringify(payload);
    const topic = topicFor(payload.tag);
    await Promise.all(
      rows.map(async (row) => {
        try {
          await webpush.sendNotification(JSON.parse(row.subscription), body, {
            TTL: PUSH_TTL_SECONDS,
            // Every push muxpad sends is "a human is being waited on" — the
            // notifier already suppresses anything the user can see for
            // themselves (see Presence). `normal` lets a dozing device defer
            // delivery to its next wake-up, which is exactly the latency this
            // whole path exists to avoid.
            urgency: 'high',
            ...(topic ? { topic } : {}),
          });
        } catch (err) {
          const status = (err as { statusCode?: number }).statusCode;
          if (status === 404 || status === 410 || status === 401 || status === 403) {
            this.unsubscribe(row.endpoint);
          } else {
            console.error(`push send failed (${status ?? 'no status'})`, err);
          }
        }
      }),
    );
  }
}

function loadOrCreateVapidKeys(dataDir: string): VapidKeys {
  const path = join(dataDir, 'vapid.json');
  if (existsSync(path)) {
    return JSON.parse(readFileSync(path, 'utf-8')) as VapidKeys;
  }
  const keys = webpush.generateVAPIDKeys();
  // Private key — keep it out of group/other hands like an ssh key.
  writeFileSync(path, JSON.stringify(keys, null, 2), { mode: 0o600 });
  return keys;
}

/**
 * What a notifier call actually DID. Every caller but one ignores it — a BEL
 * or a finished turn has nobody to report back to. The `notify` tool does: it
 * has to tell the model whether the user was reached, and "no device has ever
 * subscribed" must read as a no-op rather than a failure that derails the turn.
 */
export type PaneNotifyOutcome =
  /** Handed to the push service for every subscribed device. */
  | 'sent'
  /** Held: the user is at a device right now and can already see this. */
  | 'held-active'
  /** Nothing to send to — no subscriptions exist on this server. */
  | 'no-devices'
  /**
   * Held: the pane is a SUB-CHAT and nobody asked for this push.
   *
   * A worker finishing a turn, asking a question or ringing a bell is the
   * ordinary business of a fan-out, and a coordinator runs ten at once. Their
   * results go to the parent that asked for them; the phone is not in that
   * loop unless an agent was told to put it there (`notify`, which passes
   * `explicit`).
   */
  | 'held-subchat';

/**
 * Pane-scoped notification sender: resolves the pane's owning tab +
 * workspace into the "Tab — Workspace" title and the deep-link URL, so
 * every pane-triggered notification (BEL attention, chat turn-done, agent
 * question) lands the tap on the right tab. Callers supply only the body.
 */
export type PaneNotifier = (
  paneId: string,
  body: string,
  /** A live label for the pane, when the caller has a better one than the DB
   *  row can give (the pty title/foreground command). */
  opts?: {
    label?: string | undefined;
    /**
     * This push was ASKED FOR — the `notify` tool — rather than being the
     * automatic consequence of a turn ending, a question appearing or a bell
     * ringing. Only an explicit push is allowed out of a sub-chat. See the
     * gate in `createPaneNotifier`.
     */
    explicit?: boolean | undefined;
  },
) => PaneNotifyOutcome;

/**
 * The name a HUMAN would call this pane, mirroring the web's `paneLabel`
 * (TabView.tsx): pinned name → url host → live pty title → foreground command.
 * `live` supplies the two runtime fields, which sit in the ptyd cache rather
 * than on the row.
 *
 * Returns null when nothing but a POSITION is available. The web falls back to
 * "Pane N" there, but in a notification title that token is pure noise unless
 * it's actually disambiguating something — the caller decides.
 */
export function paneLabel(
  // Read-only structural view of a pane row. Fields are optional so callers can
  // pass either a decorated PaneSpec or a hand-built stub; `| undefined` on each
  // is required under exactOptionalPropertyTypes, since a full pane row declares
  // these as present-but-possibly-undefined rather than absent.
  pane: {
    name?: string | null | undefined;
    kind?: string | undefined;
    url?: string | null | undefined;
  },
  live?: { title?: string | null; fg?: string | null },
): string | null {
  const custom = pane.name?.trim();
  if (custom) return custom;
  if (pane.kind === 'url' && pane.url) {
    try {
      return new URL(pane.url).hostname;
    } catch {
      return pane.url;
    }
  }
  return live?.title?.trim() || live?.fg?.trim() || null;
}

/**
 * The notification title: "<label> · <tab>", or just "<tab>".
 *
 * Pulled out as a pure function because the rule is the whole point and it is
 * easy to get subtly wrong. Qualify with the label when it says something the
 * tab name doesn't; fall back to a position ONLY when there are siblings to
 * disambiguate from (a lone "Terminal 1 · muxpad" is noise on a phone's one
 * line). The position is spoken in the row's own noun — "Chat 2", "Terminal 2"
 * — because this line lands on a lock screen, the one place a person reads it
 * with nothing around it to translate "Pane 2" into what that is.
 */
export function notificationTitle(input: {
  tabName: string | null;
  label: string | null;
  position: number;
  siblings: number;
  /** {@link rowNounTitle} of the row that rang. Absent reads as a terminal. */
  noun?: string;
}): string {
  const { tabName, label, position, siblings, noun = 'Terminal' } = input;
  if (!tabName) return 'muxpad';
  // A negative position means "not in its own tab's list" — a row read while it
  // was being deleted. Printing "<noun> <siblings+1>" there names a row that
  // cannot exist; say nothing instead.
  const named = label?.trim() || (siblings > 1 && position >= 0 ? `${noun} ${position + 1}` : null);
  if (!named) return tabName;
  if (named.toLowerCase() === tabName.trim().toLowerCase()) return tabName;
  return `${named} · ${tabName}`;
}

/**
 * Where a notification about `paneId` should LAND.
 *
 * Pure, because the rule is the whole feature and every branch of it is a
 * user-visible bug when it is wrong:
 *
 *   APP PANE      An app registered with `muxpad app` runs in a pane inside the
 *                 HIDDEN `· apps ·` container. `/w/<hidden>/t/<tab>` is a route
 *                 the navigator refuses to show — WorkspaceShell detects it and
 *                 bounces to `/hosted`, so the user who tapped "could not be
 *                 restarted" got dumped on a LIST and had to find the app
 *                 again. Address the app directly instead, on its logs tab:
 *                 that pane's terminal IS the log, and the notification is
 *                 always about the process failing.
 *   HIDDEN, NO    Shouldn't exist (the apps container is the only hidden one),
 *   APP ROW       but a dangling pane must not deep-link into limbo either.
 *   NORMAL        `/w/<ws>/t/<tab>?ptab=&pane=` plus the warm-path hints.
 *   UNRESOLVABLE  the root. No hints — a tab_id the client can't place would
 *                 arm the pane-focus store for a tab it will never show, and
 *                 that store then ambushes the next visit to it.
 */
export function paneDeepLink(input: {
  wsSlug: string | null;
  tabSlug: string | null;
  tabId: string | null;
  paneId: string;
  /** The pane's workspace is a hidden system container. */
  hiddenWorkspace: boolean;
  /** Slug of the registered app this pane serves, if any. */
  appSlug: string | null;
}): { url: string; tab_id?: string; pane_id?: string } {
  if (input.appSlug) {
    return { url: `/hosted/a/${encodeURIComponent(input.appSlug)}?logs=true` };
  }
  if (input.hiddenWorkspace) return { url: '/hosted' };
  if (!input.wsSlug || !input.tabSlug || !input.tabId) return { url: '/' };
  const url =
    `/w/${encodeURIComponent(input.wsSlug)}/t/${encodeURIComponent(input.tabSlug)}` +
    `?ptab=${encodeURIComponent(input.tabId)}&pane=${encodeURIComponent(input.paneId)}`;
  return { url, tab_id: input.tabId, pane_id: input.paneId };
}

/**
 * "Is the user actively at a device right now?" — fed by a client-side
 * heartbeat (foreground + user interaction) POSTed to /api/presence. Push
 * notifications are HELD while active on any device: the in-app UI already
 * shows the update, so a buzz is just noise. When every device goes quiet
 * (backgrounded, asleep, away) past the window, notifications resume.
 */
export class Presence {
  private lastActiveAt = 0;
  /** team-muxpad (review R1, V16): per PERSON, so a teammate at their desk
   *  does not hold back the push meant for someone who is away. */
  private byUser = new Map<string, number>();
  /** Default window: a heartbeat within this long ago counts as "active". */
  constructor(private readonly windowMs = 75_000) {}
  mark(userId?: string | null): void {
    const now = Date.now();
    this.lastActiveAt = now;
    if (userId) this.byUser.set(userId, now);
  }
  /** With a user: is THAT person at a device. Without: anyone (solo mode). */
  isActive(userId?: string | null): boolean {
    const at = userId ? (this.byUser.get(userId) ?? 0) : this.lastActiveAt;
    return Date.now() - at < this.windowMs;
  }
}

export function createPaneNotifier(
  db: Database.Database,
  push: PushService,
  presence?: Presence,
  /** Live pty title / foreground command for a pane (the ptyd cache). */
  liveLabel?: (paneId: string) => { title?: string | null; fg?: string | null },
): PaneNotifier {
  const panes = new PaneStore(db);
  const tabs = new TabStore(db);
  const workspaces = new WorkspaceStore(db);
  const apps = new AppStore(db);
  return (paneId, body, opts) => {
    // ─── A SUB-CHAT DOES NOT RING THE PHONE ─────────────────────────────────
    // A worker finishing a turn, asking a question or ringing a bell is the
    // ordinary business of a fan-out, and a coordinator runs ten at a time: on
    // a busy morning that is a pocketful of buzzes for work the person never
    // started and cannot act on from a lock screen. Their results reach the
    // parent, which is the thing that asked for them, and the rail shows the
    // state. "Sub chats should not trigger push notifications unless clearly
    // instructed to do so."
    //
    // The `notify` tool still gets through, because that IS the instruction —
    // an agent that was told to tell you something is not the standard order
    // of operations. Every automatic caller passes no `explicit`, so the
    // default is silence and reaching the phone has to be deliberate.
    if (!opts?.explicit) {
      const pane = panes.getById(paneId);
      if (pane && isSubChat(clockIndex(db), pane.tab_id)) return 'held-subchat';
    }
    // Hold the push while the user is active on any device — they can see it.
    // In team mode, "the user" is the chat's owner (push-scope.ts).
    if (presence?.isActive(pushPresenceUser(db, paneId))) return 'held-active';
    // No subscription anywhere: `send` would already be a no-op (it iterates an
    // empty table), so this early return changes nothing about DELIVERY. It
    // exists to make the no-op SAYABLE — the `notify` tool reports it to the
    // model, which would otherwise believe it had reached a phone that has
    // never been paired.
    if (push.count() === 0) return 'no-devices';
    const pane = panes.getById(paneId);
    const tab = pane ? tabs.getById(pane.tab_id) : null;
    const ws = tab ? workspaces.getById(tabs.getWorkspaceId(tab.id) ?? '') : null;
    // Which pane rang, in the TITLE. A tab with three agent panes produced
    // three notifications titled identically ("muxpad", "muxpad", "muxpad")
    // with bodies like "finished its turn" that named nothing — the user could
    // not tell which pane wanted them without tapping each.
    const siblings = tab ? panes.listByTab(tab.id) : [];
    const idx = siblings.findIndex((p) => p.id === paneId);
    // Where the tap lands. Not always the owning tab — see paneDeepLink.
    const target = paneDeepLink({
      wsSlug: ws ? ws.slug : null,
      tabSlug: tab ? tab.slug : null,
      tabId: tab ? tab.id : null,
      paneId,
      hiddenWorkspace: !!ws?.hidden,
      appSlug: apps.getByPane(paneId)?.slug ?? null,
    });
    void push.send({
      // "pane · tab" — the workspace ("— Personal") was noise on a phone's one
      // line; ws is resolved above for the deep-link slug and the hidden check.
      title: notificationTitle({
        tabName: tab ? tab.name : null,
        label: pane ? opts?.label?.trim() || paneLabel(pane, liveLabel?.(paneId)) : null,
        // Negative when the pane is not in its own tab list (a row read mid-
        // delete). notificationTitle reads that as "no position" rather than
        // inventing a "Terminal N+1" that cannot exist.
        position: idx,
        siblings: siblings.length,
        noun: rowNounTitle(pane),
      }),
      body,
      ...target,
      tag: paneId,
    });
    return 'sent';
  };
}

/**
 * Bridge pane attention onto push: whenever a pane's attention flag rises
 * (BEL received — "this pane wants you"), notify every subscribed device
 * with a deep link to the owning workspace/tab.
 *
 * Rising-edge only: the EventBus emits `pane.updated` for every
 * title/fg/attention delta, so we track the last-seen attention per pane
 * and fire only on false→true.
 *
 * Startup grace: on a main-server restart, ptyd replays current pane
 * state — including attention flags that predate the restart. A pane
 * first seen inside the grace window is baselined silently instead of
 * notified, so a restart can't re-blast stale attention. After the
 * window, an unseen pane's first ring notifies normally.
 */
export function attachAttentionPush(opts: {
  events: EventBus;
  db: Database.Database;
  push: PushService;
  /** Held while the user is active on any device (see Presence). */
  presence?: Presence;
  /** Injectable clock for tests. */
  now?: () => number;
  graceMs?: number;
  /** Live pty title / foreground command (the ptyd cache). */
  liveLabel?: (paneId: string) => { title?: string | null; fg?: string | null };
}): () => void {
  const { events, db, push, presence, now = Date.now, graceMs = 15_000, liveLabel } = opts;
  const notify = createPaneNotifier(db, push, presence, liveLabel);
  const lastAttention = new Map<string, boolean>();
  const bootAt = now();

  return events.subscribe((e: MuxpadEvent) => {
    if (e.type === 'pane.removed') {
      lastAttention.delete(e.pane_id);
      return;
    }
    if (e.type === 'pane.added') {
      lastAttention.set(e.pane.id, e.pane.attention ?? false);
      return;
    }
    if (e.type !== 'pane.updated') return;

    const attention = e.pane.attention ?? false;
    const prev = lastAttention.get(e.pane.id);
    lastAttention.set(e.pane.id, attention);
    if (prev === undefined && now() - bootAt < graceMs) return; // restart replay — baseline only
    if (prev === true || !attention) return; // not a rising edge

    // The live label beats anything the notifier can read off the row alone;
    // it rides `opts` into the TITLE rather than being spliced into the body,
    // so it isn't repeated when the notifier already qualifies the title.
    const label = e.pane.name ?? e.pane.title ?? e.pane.foreground_cmd ?? undefined;
    notify(e.pane.id, 'wants your attention', { label });
  });
}
