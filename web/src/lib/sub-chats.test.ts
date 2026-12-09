import type { ChatAction } from '@muxpad/shared';
import { describe, expect, it } from 'vitest';
import type { BackgroundCommandRow } from './background-commands';
import type { MentionChat } from './chat-mention';
import type { SubChat } from './sub-chats';
import {
  FINISHED_COMMANDS_SHOWN,
  artifactsOf,
  subChatGroups,
  subChatIsOpen,
  subChatLiveWord,
  subChatsOf,
  workGroups,
} from './sub-chats';

/**
 * THE DRAWER'S TWO LISTS, as rules rather than as a rendered panel.
 *
 * What is IN a list decides what you can find — the same reason `groupChats`
 * is pure and tested. This one answers a different question from that one, and
 * the difference is the interesting part: the rail asks "what should the
 * navigation show", this asks "what did THIS conversation set in motion".
 */

const chat = (tabId: string, over: Partial<MentionChat> = {}): MentionChat =>
  ({
    tabId,
    tabSlug: tabId,
    tabName: tabId,
    workspaceId: 'w',
    workspaceSlug: 'w',
    workspaceName: 'W',
    paneIds: [`${tabId}-p`],
    chip: { name: tabId },
    ...over,
  }) as MentionChat;

describe('subChatsOf', () => {
  it('takes ONE HOP, not the flattened tree', () => {
    // A grandchild belongs in ITS parent's drawer, one click away. The rail
    // flattens arbitrary depth onto the root because it renders one indent
    // level; a drawer is read while looking at one conversation, and "what
    // this chat started" is a fact about this chat.
    const corpus = [
      chat('parent'),
      chat('child', { parentId: 'parent' }),
      chat('grandchild', { parentId: 'child' }),
    ];
    expect(subChatsOf(corpus, 'parent').map((s) => s.chat.tabId)).toEqual(['child']);
    expect(subChatsOf(corpus, 'child').map((s) => s.chat.tabId)).toEqual(['grandchild']);
  });

  it('holds the finished ones and the running ones together', () => {
    const corpus = [
      chat('parent'),
      chat('a', { parentId: 'parent', done: true }),
      chat('b', { parentId: 'parent' }),
    ];
    expect(subChatsOf(corpus, 'parent').map((s) => s.chat.tabId)).toEqual(['a', 'b']);
  });

  it('is OLDEST first — the list reads as a record of what happened', () => {
    const corpus = [
      chat('p'),
      chat('second', { parentId: 'p', createdAt: 2_000 }),
      chat('first', { parentId: 'p', createdAt: 1_000 }),
    ];
    expect(subChatsOf(corpus, 'p').map((s) => s.chat.tabId)).toEqual(['first', 'second']);
  });

  it('sorts a row with no timestamp LAST, not to the epoch', () => {
    // A server predating `created_at` on the row must not shove a worker to
    // the top of a history it has no place in.
    const corpus = [
      chat('p'),
      chat('stamped', { parentId: 'p', createdAt: 5_000 }),
      chat('unstamped', { parentId: 'p' }),
    ];
    expect(subChatsOf(corpus, 'p').map((s) => s.chat.tabId)).toEqual(['stamped', 'unstamped']);
  });

  it('carries the pane to mount, and null when there is none', () => {
    const corpus = [
      chat('p'),
      chat('kid', { parentId: 'p' }),
      chat('paneless', { parentId: 'p', paneIds: [] }),
    ];
    const subs = subChatsOf(corpus, 'p');
    expect(subs.find((s) => s.chat.tabId === 'kid')?.paneId).toBe('kid-p');
    // Still in the list — it is part of the record — just not openable.
    expect(subs.find((s) => s.chat.tabId === 'paneless')?.paneId).toBe(null);
  });

  it('never lists a chat under itself', () => {
    // A `spawned_by` loop should be impossible; a list that decides what you
    // can see is the wrong place to find out that it wasn’t.
    expect(subChatsOf([chat('loop', { parentId: 'loop' })], 'loop')).toEqual([]);
  });

  it('is empty-safe, and empty for no chat at all', () => {
    expect(subChatsOf([], 'p')).toEqual([]);
    expect(subChatsOf([chat('kid', { parentId: 'p' })], '')).toEqual([]);
  });

  it('reads `done` as "has it reported", which is what the list is asking', () => {
    // A sub-chat retires the moment it delivers, so this is not "is its
    // process alive". A crashed worker reads as finished here: it is not
    // coming back, and its card in the log is where the crash is said.
    expect(subChatIsOpen({ chat: chat('a'), paneId: null })).toBe(true);
    expect(subChatIsOpen({ chat: chat('a', { done: true }), paneId: null })).toBe(false);
  });
});

describe('artifactsOf', () => {
  const act = (over: Partial<ChatAction> = {}): ChatAction => ({
    id: 'x',
    pane_id: 'p',
    at: 1_000,
    kind: 'publish.create',
    title: 'Published thing',
    url: 'https://pub.example/thing/',
    state: 'sent',
    ...over,
  });

  /**
   * ONE URL IS ONE ARTIFACT, however many times it was published.
   *
   * This kept both, reasoning that "the older link is what somebody may
   * already have pasted somewhere". That concern is real and this honours it
   * EXACTLY — by collapsing on the URL. `--update` keeps the slug precisely
   * so the link already handed out goes on working, so two republishes are
   * the same address twice: the older row pointed at the same place and told
   * the reader nothing the newer one did not.
   *
   * What it cost: a real list came back with seven rows reading
   * `muxpad-work-drawer` and four reading `muxpad-running-turn-options`.
   * "No way to really know what each one of these is" — and for those, there
   * was nothing to know.
   *
   * A republish that mints a NEW slug is a new url, and still a new row.
   */
  it('collapses republishes of one url, and counts them', () => {
    const rows = artifactsOf([act({ id: 'v1', at: 1_000 }), act({ id: 'v2', at: 2_000 })]);
    expect(rows.map((r) => r.id)).toEqual(['v2']);
    expect(rows[0]?.times).toBe(2);
    // Dated by the most recent publish, not the first.
    expect(rows[0]?.at).toBe(2_000);
  });

  it('keeps two DIFFERENT urls apart, even under one name', () => {
    const rows = artifactsOf([
      act({ id: 'a', url: 'https://pub.example/thing-aaaaaaaa/' }),
      act({ id: 'b', url: 'https://pub.example/thing-bbbbbbbb/' }),
    ]);
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.times === 1)).toBe(true);
  });

  it('ignores everything that is not a publish with a link', () => {
    expect(
      artifactsOf([act({ kind: 'slack.post' }), act({ url: null }), act({ url: undefined })]),
    ).toEqual([]);
  });
});

describe('a worker that stopped to ask you something is not "working"', () => {
  const sub = (over: Partial<MentionChat>): SubChat => ({
    paneId: 'p',
    chat: {
      tabId: 't',
      name: 'worker',
      workspaceId: 'w',
      workspaceName: 'W',
      ...over,
    } as MentionChat,
  });

  it('says "needs you", where it used to say "working"', () => {
    // Its card in the log says AWAITING — through `spawnState`. The drawer
    // read `!done` instead and printed "working", so one worker made two
    // different claims about whether it needed a human.
    const asking = sub({ report: { state: 'awaiting' } as MentionChat['report'] });
    expect(subChatLiveWord(asking)).toBe('needs you');
    // …and it stays in the live block: it is not finished.
    expect(subChatIsOpen(asking)).toBe(true);
  });

  it('a genuinely busy worker still says working', () => {
    expect(subChatLiveWord(sub({ status: 'working' }))).toBe('working');
    expect(subChatLiveWord(sub({}))).toBe('working');
  });

  it('a delivered worker says nothing, and leaves the live block', () => {
    const done = sub({ done: true, doneReason: 'delivered' });
    expect(subChatLiveWord(done)).toBeNull();
    expect(subChatIsOpen(done)).toBe(false);
  });

  it('RIGHT NOW still outranks the row: an awaiting worker that is busy again is working', () => {
    const revived = sub({
      status: 'working',
      report: { state: 'awaiting' } as MentionChat['report'],
    });
    expect(subChatLiveWord(revived)).toBe('working');
  });

  it('a worker that ALREADY DELIVERED stops saying it needs you', () => {
    // The row, verbatim, three days after the fact: `sidebar layout research`
    // retired `delivered` on 18 November with a written report, and this
    // drawer kept it in RUNNING under a red NEEDS YOU until 21 November.
    //
    // The contradiction had been fixed the day before — for the SIDEBAR. The
    // server learned that an `awaiting` claim expires once the round reaches
    // the parent; this surface still read the raw flag, so the rail said
    // delivered while the drawer said a person was holding it up.
    const stale = sub({
      done: true,
      doneReason: 'delivered',
      report: { state: 'awaiting' } as MentionChat['report'],
    });
    expect(subChatLiveWord(stale)).toBeNull();
    expect(subChatIsOpen(stale)).toBe(false);
  });

  it('…but an awaiting worker that has NOT retired is untouched', () => {
    // The live case, which is the whole reason the awaiting check sits ahead
    // of the done check. Narrowing it must not swallow this.
    const asking = sub({ report: { state: 'awaiting' } as MentionChat['report'] });
    expect(subChatLiveWord(asking)).toBe('needs you');
    expect(subChatIsOpen(asking)).toBe(true);
    // Nor a chat that left the live list some OTHER way: archived or decayed
    // is not a delivery, so a question it asked is still unanswered.
    const archived = sub({
      done: true,
      doneReason: 'archived',
      report: { state: 'awaiting' } as MentionChat['report'],
    });
    expect(subChatLiveWord(archived)).toBe('needs you');
  });

  it('a crashed worker is not in the live block and claims nothing', () => {
    const crashed = sub({ done: true, report: { state: 'crashed' } as MentionChat['report'] });
    expect(subChatLiveWord(crashed)).toBeNull();
    expect(subChatIsOpen(crashed)).toBe(false);
  });
});

describe('workGroups — one list, two models', () => {
  const NOW_ = new Date(2026, 11, 7, 15, 0, 0).getTime();
  const cmd = (key: string, over: Partial<BackgroundCommandRow> = {}): BackgroundCommandRow => ({
    key,
    taskId: key,
    state: 'running',
    ...over,
  });

  it('puts running commands in Running and finished ones by when they ended', () => {
    const g = workGroups(
      [],
      [
        cmd('live', { startedAt: NOW_ - 1000 }),
        cmd('done-today', { state: 'ended', status: 'completed', endedAt: NOW_ - 60_000 }),
        cmd('done-old', { state: 'ended', status: 'completed', endedAt: NOW_ - 5 * 86_400_000 }),
      ],
      NOW_,
    );
    expect(g.map((x) => [x.key, x.items.map((i) => i.key)])).toEqual([
      ['running', ['b:live']],
      ['today', ['b:done-today']],
      ['earlier', ['b:done-old']],
    ]);
  });

  it('never caps RUNNING commands, and caps the finished record', () => {
    const many = Array.from({ length: 30 }, (_, i) =>
      cmd(`f${i}`, { state: 'gone', startedAt: NOW_ - i * 1000 }),
    );
    const live = Array.from({ length: 15 }, (_, i) => cmd(`r${i}`));
    const g = workGroups([], [...live, ...many], NOW_);
    const count = (k: string) => g.find((x) => x.key === k)?.items.length ?? 0;
    expect(count('running')).toBe(15);
    expect(count('today')).toBe(FINISHED_COMMANDS_SHOWN);
  });
});

/**
 * ── A STANDING WORKER IS LIVE, AND IS NOT NEWS ────────────────────────────
 *
 * The Trading chat runs a triage agent that has been going since Tuesday and
 * always will be. It is a child chat, it is working, and under the old rule
 * that made the parent's badge spin around the clock — so the one signal that
 * says "something is happening" said it permanently, about something nobody
 * was waiting for. "I don't want it to cause the main trading chat to seem
 * busy and spinning; that's more for actions that I sent it off to do."
 *
 * The discriminator already existed: `--deliver=none` reports to nobody,
 * which IS the statement that no one is waiting for it.
 */
describe('standing workers', () => {
  const sub = (name: string, extra: Record<string, unknown> = {}) =>
    ({
      chat: {
        tabId: `t-${name}`,
        tabSlug: name,
        tabName: name,
        workspaceId: 'w',
        workspaceSlug: 'w',
        workspaceName: 'W',
        status: 'working',
        createdAt: 1,
        ...extra,
      },
      paneId: `p-${name}`,
    }) as unknown as SubChat;

  it('are kept out of Running, which is for work you are waiting on', () => {
    const groups = subChatGroups([sub('dispatched'), sub('triage', { standing: true })]);
    const byKey = Object.fromEntries(groups.map((g) => [g.key, g.subs.map((s) => s.chat.tabName)]));
    expect(byKey.running).toEqual(['dispatched']);
    expect(byKey.standing).toEqual(['triage']);
  });

  it('still COUNT as open — they are live, just not news', () => {
    // The distinction is about attention, not about truth: the row still says
    // working, still opens, still spins its own mark.
    expect(subChatIsOpen(sub('triage', { standing: true }))).toBe(true);
  });

  it('produce no Running block at all when they are the only live worker', () => {
    const groups = subChatGroups([sub('triage', { standing: true })]);
    expect(groups.map((g) => g.key)).not.toContain('running');
    expect(groups.find((g) => g.key === 'standing')?.subs).toHaveLength(1);
  });
});
