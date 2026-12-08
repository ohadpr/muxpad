import type { ChatAction } from '@muxpad/shared';
import type { BackgroundCommandRow } from './background-commands';
import { type MentionChat, spawnState } from './chat-mention';

/**
 * WHAT A CHAT HAS GOING ON BESIDE ITSELF — the drawer's two lists.
 *
 * Pure, and separate from the panel that draws them, for the usual reason:
 * what is IN a list decides what you can find, and that is worth testing
 * against three rows rather than against a mounted component.
 *
 * ── WHY THIS IS NOT `groupChats` ─────────────────────────────────────────
 * The sidebar's grouping answers "what should the rail show", and its answer
 * is shaped by that: it flattens arbitrary depth to one level, hides delivered
 * sub-chats behind a second disclosure, and splits live from done because the
 * rail is a place you navigate FROM. The drawer answers a different question —
 * "what did THIS conversation set in motion" — where the complete list is the
 * point and a worker that finished is as interesting as one still going.
 */

/** One row of the sub-chats list. */
export interface SubChat {
  chat: MentionChat;
  /** The pane to mount when this row is opened, or null for a chat whose pane
   *  is gone — the row is still worth showing, it just cannot be opened. */
  paneId: string | null;
}

/**
 * Every chat this one spawned, oldest first.
 *
 * ── ONE HOP, NOT THE WHOLE TREE ──────────────────────────────────────────
 * Deliberately `parentId === me`, where the sidebar resolves to the ROOT. A
 * drawer is read while looking at one conversation, and "what this chat
 * started" is a fact about this chat; a grandchild belongs in ITS parent's
 * drawer, one click away, and flattening the tree here would show a chat work
 * it never asked for.
 *
 * Oldest first, because the list reads as a record of what happened — which is
 * also the order the cards appear in the log it sits beside. Rows with no
 * `createdAt` (a server predating the field) sort last rather than at the
 * epoch, so a missing stamp cannot shove a row to the top of a history.
 */
export function subChatsOf(corpus: readonly MentionChat[], parentTabId: string): SubChat[] {
  if (!parentTabId) return [];
  return corpus
    .filter((c) => c.parentId === parentTabId && c.tabId !== parentTabId)
    .sort(
      (a, b) => (a.createdAt ?? Number.MAX_SAFE_INTEGER) - (b.createdAt ?? Number.MAX_SAFE_INTEGER),
    )
    .map((chat) => ({ chat, paneId: chat.paneIds[0] ?? null }));
}

/**
 * Is this worker still going?
 *
 * `done` is the server's own retirement flag, and a sub-chat retires the
 * moment it delivers — so this is "has it reported", not "is its process
 * alive". That is the question the list is answering, and it is why a crashed
 * worker reads as finished here: it is not coming back, and its card in the
 * log is where the crash is said out loud.
 */
export function subChatIsOpen(s: SubChat): boolean {
  const state = spawnState(s.chat);
  return state === 'working' || state === 'awaiting';
}

/**
 * The word for a live sub-chat's row, or null when it is finished.
 *
 * `!done` was being read as "working" and printed as that word, so a worker
 * that had stopped to ask you something sat in the live block saying
 * `working` — while its own card in the log, which goes through
 * {@link spawnState}, correctly said AWAITING. Two surfaces, one worker, two
 * different claims about whether it needs you.
 *
 * `spawnState` is the one answer, and it already knew. This is just the
 * drawer's word for it: a worker waiting on a human is not working, and
 * saying so is the whole reason to put a word there at all.
 */
export function subChatLiveWord(s: SubChat): 'working' | 'needs you' | null {
  const state = spawnState(s.chat);
  if (state === 'awaiting') return 'needs you';
  return state === 'working' ? 'working' : null;
}

/** One row of the artifacts list. */
export interface ChatArtifact {
  id: string;
  /** `Published weekly-report` — the producer's own line. */
  title: string;
  url: string;
  at: number;
  /** `3 files`, when the producer said. */
  detail: string | null;
  /**
   * How many times this url was published — 1 for most.
   *
   * Republishing keeps the slug (that is the point: the link you handed out
   * keeps working), so the older entries are the same artifact at the same
   * address. The count is all they carried that the newest one does not.
   */
  times: number;
}

/**
 * What this chat put on the internet, newest first.
 *
 * Read off the chat's ACTIONS (shared/src/chat-actions.ts) rather than from the
 * publish store, because the publish store has never known who published a
 * slug — it is keyed by slug and so is the expiry file. The action is the only
 * record that ties an artifact to a conversation.
 *
 * Newest first, unlike the sub-chats: an artifact list is a place you go to
 * FETCH a link, and the one you want is almost always the last one you made.
 *
 * A republish under the same name produces a second action with the same url;
 * both are kept. They are two events, the older one is what somebody may
 * already have pasted somewhere, and collapsing them would hide that the thing
 * was updated.
 */
export function artifactsOf(actions: readonly ChatAction[]): ChatArtifact[] {
  const rows = actions
    .filter((a) => a.kind.startsWith('publish.') && !!a.url)
    .map((a) => ({
      id: a.id,
      title: a.title,
      url: a.url as string,
      at: a.at,
      detail: a.detail ?? null,
      times: 1,
    }))
    .sort((a, b) => b.at - a.at);
  // ── ONE ROW PER ARTIFACT, NOT PER PUBLISH ────────────────────────────────
  //
  // Republishing is the normal way to fix a page — `--update` keeps the slug
  // so the link you already handed out keeps working — and every one of those
  // wrote another row here. A real list came back with seven rows reading
  // `muxpad-work-drawer` and four reading `muxpad-running-turn-options`,
  // which is the other half of "no way to really know what each one of these
  // is": the names were not just clipped, several were genuinely identical.
  //
  // They are one artifact at one url, so they are one row, dated by the most
  // recent and carrying how many times it was published — which is the only
  // thing the older entries ever added.
  const byUrl = new Map<string, ChatArtifact>();
  for (const r of rows) {
    const seen = byUrl.get(r.url);
    if (seen) seen.times += 1;
    else byUrl.set(r.url, r);
  }
  return [...byUrl.values()];
}

/**
 * THE DRAWER'S BLOCKS — the shape a list of twenty workers needs.
 *
 * Reported with a screenshot: twenty-one rows, twenty-one identical dots,
 * and the same four characters of age repeated down the right edge. "No
 * accent, no information architecture, no nothing." All true, and the cause is
 * that every row was drawn as though it carried news when twenty of them
 * carried the same news: finished, a while ago.
 *
 * So the list is grouped, and the groups are the information:
 *
 *   · RUNNING first, and only this block gets the accent — it is the one thing
 *     on screen that is still happening. A mark on every row cannot say
 *     "this one" when every row has it.
 *   · TODAY / YESTERDAY / EARLIER for the rest, each tinted one step cooler
 *     than the last, so the list fades as it ages and you can see which end is
 *     fresh before reading a word.
 *
 * EVERY ROW CARRIES ITS AGE. An earlier pass showed it only in `Earlier`, on
 * the grounds that the heading already said "today" — true, and not what was
 * wanted: "all chats should show how long ago". Within a block the ages still
 * differ, and a list of work is read by when as much as by what.
 *
 * Empty blocks are dropped rather than rendered empty, and a single block is
 * still labelled here — unlike the first attempt at this, where one unlabelled
 * block looked like the old flat list and taught the reader nothing about why
 * the next one would have a heading.
 */
export interface SubChatGroup {
  key: 'running' | 'standing' | 'today' | 'yesterday' | 'earlier';
  label: string;
  /**
   * How strongly this block is tinted — 3 is now, 0 is old.
   *
   * The accent is not decoration here: it is the SECOND rendering of the one
   * fact this panel is about, which is how long ago. A column of sixteen
   * identically tinted marks said "these are all the same thing", which is
   * true and useless; a column that fades down the list says which end is
   * fresh before you have read a word.
   */
  heat: 0 | 1 | 2 | 3;
  subs: SubChat[];
}

const DAY = 86_400_000;

/** Midnight before `now`, in the reader's own timezone — "today" is a calendar
 *  word, and a worker that reported at 23:50 is not "yesterday" at 00:10. */
function startOfDay(now: number): number {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

export function subChatGroups(subs: readonly SubChat[], now: number = Date.now()): SubChatGroup[] {
  const midnight = startOfDay(now);
  const running: SubChat[] = [];
  const standing: SubChat[] = [];
  const today: SubChat[] = [];
  const yesterday: SubChat[] = [];
  const earlier: SubChat[] = [];
  for (const s of subs) {
    if (subChatIsOpen(s)) {
      // ── A STANDING WORKER IS NOT "RUNNING" IN THE SENSE THIS BLOCK MEANS ──
      //
      // `Running` is accented because it is the one thing on screen that is
      // still happening — a claim that stops being worth anything when one of
      // its rows has been there since Tuesday and always will be. A worker
      // launched with `--deliver=none` reports to nobody, which is the
      // statement that nobody is waiting for it, so it gets a block of its
      // own: present, live, openable, and not competing with the work you
      // actually dispatched.
      (s.chat.standing ? standing : running).push(s);
      continue;
    }
    const at = s.chat.createdAt ?? 0;
    if (at >= midnight) today.push(s);
    else if (at >= midnight - DAY) yesterday.push(s);
    else earlier.push(s);
  }
  // Newest first inside the finished blocks: the answer you want from a worker
  // that has reported is the last one. Running keeps its spawn order so the
  // list does not reshuffle under the cursor as they finish.
  const newest = (a: SubChat, b: SubChat) => (b.chat.createdAt ?? 0) - (a.chat.createdAt ?? 0);
  return (
    [
      { key: 'running', label: 'Running', heat: 3, subs: running },
      // Heat 2 with Today, not 3: it IS happening, and it is not news.
      { key: 'standing', label: 'Standing', heat: 2, subs: standing },
      { key: 'today', label: 'Today', heat: 2, subs: [...today].sort(newest) },
      { key: 'yesterday', label: 'Yesterday', heat: 1, subs: [...yesterday].sort(newest) },
      { key: 'earlier', label: 'Earlier', heat: 0, subs: [...earlier].sort(newest) },
    ] as SubChatGroup[]
  ).filter((g) => g.subs.length > 0);
}

/**
 * ── ONE PRIMITIVE ON SCREEN, TWO MODELS UNDERNEATH ───────────────────────
 *
 * "I only want to see sub-chats as primitives." So a background command — a
 * Bash call the MAIN model left running — is a row in the same blocks as the
 * sub-chats, counted the same way and opened the same way.
 *
 * The DATA stays separate on purpose. A sub-chat is a chat row in the corpus
 * whose life is decided by the server's retirement; a command is a member of
 * the SDK's background LEVEL set, decided by nothing but that set
 * (server/src/agent-runner/background-commands.ts says why it must not be the
 * roster). This function is the only place they meet, and it only sorts.
 */
export type WorkItem =
  | { kind: 'chat'; key: string; sub: SubChat }
  | { kind: 'command'; key: string; cmd: BackgroundCommandRow };

export interface WorkGroup extends Omit<SubChatGroup, 'subs'> {
  items: WorkItem[];
}

/** Finished commands kept in the list: the record is useful, a wall of forty
 *  `cat`s from this morning is not. Running ones are never capped. */
export const FINISHED_COMMANDS_SHOWN = 12;

export function workGroups(
  subs: readonly SubChat[],
  commands: readonly BackgroundCommandRow[],
  now: number = Date.now(),
): WorkGroup[] {
  const at = (i: WorkItem): number =>
    i.kind === 'chat' ? (i.sub.chat.createdAt ?? 0) : (i.cmd.endedAt ?? i.cmd.startedAt ?? 0);
  const started = (i: WorkItem): number =>
    i.kind === 'chat' ? (i.sub.chat.createdAt ?? 0) : (i.cmd.startedAt ?? 0);
  const items: WorkItem[] = [
    ...subs.map((sub) => ({ kind: 'chat' as const, key: `c:${sub.chat.tabId}`, sub })),
    ...commands
      .filter((c) => c.state === 'running')
      .map((cmd) => ({ kind: 'command' as const, key: `b:${cmd.key}`, cmd })),
    ...commands
      .filter((c) => c.state !== 'running')
      .slice(0, FINISHED_COMMANDS_SHOWN)
      .map((cmd) => ({ kind: 'command' as const, key: `b:${cmd.key}`, cmd })),
  ];
  const midnight = startOfDay(now);
  const buckets: Record<SubChatGroup['key'], WorkItem[]> = {
    running: [],
    standing: [],
    today: [],
    yesterday: [],
    earlier: [],
  };
  for (const i of items) {
    const live = i.kind === 'chat' ? subChatIsOpen(i.sub) : i.cmd.state === 'running';
    // A standing worker is live and is not news — see subChatGroups. A
    // background COMMAND is never standing: it is always something somebody
    // just started.
    const standing = i.kind === 'chat' && i.sub.chat.standing === true;
    if (live && standing) buckets.standing.push(i);
    else if (live) buckets.running.push(i);
    else if (at(i) >= midnight) buckets.today.push(i);
    else if (at(i) >= midnight - DAY) buckets.yesterday.push(i);
    else buckets.earlier.push(i);
  }
  // Same orders as subChatGroups: running in start order (no reshuffle under
  // the cursor), finished newest first.
  buckets.running.sort((a, b) => started(a) - started(b));
  const newest = (a: WorkItem, b: WorkItem) => at(b) - at(a);
  return (
    [
      { key: 'running', label: 'Running', heat: 3, items: buckets.running },
      { key: 'standing', label: 'Standing', heat: 2, items: buckets.standing },
      { key: 'today', label: 'Today', heat: 2, items: buckets.today.sort(newest) },
      { key: 'yesterday', label: 'Yesterday', heat: 1, items: buckets.yesterday.sort(newest) },
      { key: 'earlier', label: 'Earlier', heat: 0, items: buckets.earlier.sort(newest) },
    ] as WorkGroup[]
  ).filter((g) => g.items.length > 0);
}
