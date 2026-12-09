import type { ChatEvent } from '@muxpad/shared';
import { isMachineMessage } from '@muxpad/shared';
import { describe, expect, it } from 'vitest';
import {
  chatKeyboardInset,
  consumeStreamedText,
  landedThisTurn,
  mergeHistorySnapshot,
  newestUserEventId,
  optimisticEchoLanded,
  streamingPreview,
} from './ChatPane';

/**
 * The chat log as a VIEW OF THE TRANSCRIPT, rather than an append-only id set.
 *
 * Every case here is a way the rendered list used to disagree with the file on
 * disk: a hole a backgrounded phone came back to, the pre-compact conversation
 * sitting above its own summary, a streaming preview that ate the head of the
 * block it was previewing, and the in-flight message that was on screen nowhere
 * at all between the queue drain and the transcript line.
 */

const ev = (id: string, kind: ChatEvent['kind'], text = id): ChatEvent =>
  ({ kind, id, ts: 0, text }) as ChatEvent;

const ids = (list: readonly ChatEvent[]) => list.map((e) => e.id);

describe('a history frame is a snapshot, not a patch', () => {
  it('opens a fresh pane with the batch, and does not call that a reset', () => {
    const m = mergeHistorySnapshot([], [ev('e1', 'user'), ev('e2', 'assistant')]);
    expect(m).not.toBeNull();
    expect(ids((m as { events: ChatEvent[] }).events)).toEqual(['e1', 'e2']);
    expect(m?.reset).toBe(false);
  });

  it('OVERLAPPING reconnect keeps the older pages the reader scrolled back through', () => {
    // The commonest case by far: every mobile backgrounding. The reader has
    // paged two batches of history in; the new tail starts inside what they
    // already hold. Nothing may move under them.
    const paged = [ev('o1', 'user'), ev('o2', 'assistant')];
    const tail = [ev('e1', 'user'), ev('e2', 'assistant')];
    const replay = [ev('e1', 'user'), ev('e2', 'assistant'), ev('e3', 'assistant')];
    const m = mergeHistorySnapshot([...paged, ...tail], replay);
    expect(ids(m?.events ?? [])).toEqual(['o1', 'o2', 'e1', 'e2', 'e3']);
    expect(m?.reset).toBe(false);
  });

  it('a GAP replaces the list instead of leaving a permanent hole', () => {
    // Phone backgrounded for minutes; the runner kept writing; the 128KB tail
    // now starts after everything the client holds. Appending gives
    // [e1..e10, e21..e30] with e11..e20 missing forever — and paging the gap
    // back in PREPENDS it, so the log becomes [gap, old-tail, new-tail].
    const held = [ev('e1', 'user'), ev('e2', 'assistant')];
    const afterGap = [ev('e21', 'user'), ev('e22', 'assistant')];
    const m = mergeHistorySnapshot(held, afterGap);
    expect(ids(m?.events ?? [])).toEqual(['e21', 'e22']);
    expect(m?.reset).toBe(true);
  });

  it('/compact drops the pre-compact conversation instead of stacking it above the summary', () => {
    // A compact rewrites the file smaller with NEW uuids, so nothing dedupes.
    const before = [ev('u1', 'user'), ev('a1', 'assistant')];
    const m = mergeHistorySnapshot(before, [ev('z1', 'assistant', 'post-compact summary')]);
    expect(ids(m?.events ?? [])).toEqual(['z1']);
    expect(m?.reset).toBe(true);
  });

  it('a compact that KEEPS a surviving id still ends up in transcript order', () => {
    // Rendered [u1, a1, u2]; the file is now [a1, z1]. The batch replaces from
    // its own first event, so u2 — which the batch does not claim — cannot end
    // up BELOW the summary that replaced it.
    const m = mergeHistorySnapshot(
      [ev('u1', 'user'), ev('a1', 'assistant'), ev('u2', 'user')],
      [ev('a1', 'assistant'), ev('z1', 'assistant')],
    );
    expect(ids(m?.events ?? [])).toEqual(['u1', 'a1', 'z1']);
  });

  it('an empty batch is a no-op — the server never emits one', () => {
    expect(mergeHistorySnapshot([ev('e1', 'user')], [])).toBeNull();
  });
});

describe('the streaming preview', () => {
  it('does not eat the head of the block it is previewing', () => {
    // lastIndexOf anchored on the SECOND "OK" and returned " I will continue".
    expect(consumeStreamedText('OKOK I will continue', ['OK'])).toBe('OK I will continue');
  });

  it('still strips a multi-block prefix exactly', () => {
    expect(consumeStreamedText('oneTwothree', ['one', 'Two'])).toBe('three');
  });

  it('subtracts blocks that the stream separated with a blank line', () => {
    // THE RUN-ON BUG. The SDK emits one text block per paragraph and the
    // preview buffer is a bare concatenation of deltas, so two progress lines
    // arrived as "…actually did." + "Got the user's asks…" and were drawn as
    // "did.Got" for as long as the turn was live. The runner now emits the
    // blank line between text blocks; the subtraction has to line up with it.
    expect(consumeStreamedText('one\n\nTwo\n\nthree', ['one', 'Two'])).toBe('three');
  });

  it('never opens the remainder with the separator', () => {
    // A leading blank line would push the live paragraph down by one line and
    // close it up again the moment the block landed.
    expect(consumeStreamedText('one\n\nTwo', ['one'])).toBe('Two');
  });

  it('still subtracts an UNSEPARATED buffer exactly', () => {
    // A mid-turn reconnect replays the server's copy, which may predate the
    // separator. Falling through to the tail anchor there would be lossy.
    expect(consumeStreamedText('oneTwothree', ['one', 'Two'])).toBe('three');
  });

  it('keeps the tail-anchor fallback for normalization drift', () => {
    // The first block drifted (trailing space); only the last block matches.
    expect(consumeStreamedText('one Twothree', ['one', 'Two'])).toBe('three');
  });

  it('counts NOTHING as landed while the turn has no transcript user line', () => {
    // The last user event is the PREVIOUS turn's, so its assistant text used to
    // become the tail anchor for the new turn's preview.
    const prevTurn = [ev('u1', 'user'), ev('a1', 'assistant', 'a')];
    expect(landedThisTurn(prevTurn)).toEqual(['a']);
    expect(landedThisTurn(prevTurn, true)).toEqual([]);
    // …and counting it still mangles the new turn's first block (the preview
    // loses its own leading "a"; before the prefix fix it lost far more, and
    // read "n for the next step").
    expect(consumeStreamedText('a plan for the next step', landedThisTurn(prevTurn))).toBe(
      ' plan for the next step',
    );
    expect(consumeStreamedText('a plan for the next step', landedThisTurn(prevTurn, true))).toBe(
      'a plan for the next step',
    );
  });

  it('does not wipe the preview when the previous turn is not in it at all', () => {
    const prevTurn = [ev('u1', 'user'), ev('a1', 'assistant', 'Done.')];
    expect(consumeStreamedText('Right, starting now', landedThisTurn(prevTurn))).toBe('');
    expect(consumeStreamedText('Right, starting now', landedThisTurn(prevTurn, true))).toBe(
      'Right, starting now',
    );
  });
});

describe('the preview is DERIVED from the stream buffer, not subtracted from itself', () => {
  // The reader is watching block two type. Block one has already landed.
  const buffer = 'BLOCKONE-partABLOCKTWO-stillgoing';
  const mid = [ev('u1', 'user', 'PROMPT'), ev('a1', 'assistant', 'BLOCKONE-partA')];

  it('answers the same however many frames account for the same landed block', () => {
    // THE DEFECT, spelled out: consuming the PREVIEW twice with the same landed
    // list — which is exactly what a reconnect did, the hello then the history
    // replay — cannot find its anchor the second time and returns '', by
    // design. The live paragraph vanished and never came back, because later
    // deltas only append to the emptied string.
    const once = consumeStreamedText(buffer, landedThisTurn(mid));
    expect(once).toBe('BLOCKTWO-stillgoing');
    expect(consumeStreamedText(once, landedThisTurn(mid))).toBe('');

    // Derived from the untouched buffer, the answer does not depend on how many
    // frames it took to get here.
    expect(streamingPreview(buffer, mid, false)).toBe('BLOCKTWO-stillgoing');
    expect(streamingPreview(buffer, mid, false)).toBe('BLOCKTWO-stillgoing');
  });

  it('survives a NON-assistant row landing mid-block — no socket death required', () => {
    // A tool call lands while the next text block is still streaming. The
    // turn's landed list is unchanged, so the old shape re-consumed an
    // already-stripped preview and wiped it; the derivation is unmoved.
    const withTool = [...mid, ev('t1', 'tool_use', 'ls')];
    expect(streamingPreview(buffer, withTool, false)).toBe('BLOCKTWO-stillgoing');
  });

  it('still shows the whole buffer on a fresh mount, then trims as blocks land', () => {
    // The case the consume exists for: a mid-turn RELOAD. The hello carries the
    // WHOLE turn's buffer into an empty log, so all of it previews; the history
    // replay lands block one, and only block two is left.
    expect(streamingPreview(buffer, [], false)).toBe(buffer);
    expect(streamingPreview(buffer, mid, false)).toBe('BLOCKTWO-stillgoing');
  });

  it('previews nothing when there is no buffer', () => {
    // A turn with no text yet, and — the one that used to resurrect a finished
    // turn's text — a socket that reconnects after the turn ended.
    expect(streamingPreview('', mid, false)).toBe('');
  });

  it('counts nothing as landed while the turn’s user line is still in flight', () => {
    // The optimistic echo says the transcript has not caught up, so the whole
    // buffer is this turn's and none of the previous turn's text may anchor it.
    const prevTurn = [ev('u0', 'user', 'earlier'), ev('a0', 'assistant', 'BLOCKONE-partA')];
    expect(streamingPreview(buffer, prevTurn, true)).toBe(buffer);
  });
});

describe('the optimistic user echo', () => {
  /**
   * ── RETIRED BY IDENTITY, NOT BY TEXT ──────────────────────────────────
   *
   * The echo is anchored to the newest user event OF ITS OWN KIND when it
   * appears, and retires when a newer one of that kind exists. What the line
   * says never comes into it — which is what ended a run of five bugs where
   * one side carried a decoration the other did not (a mode note, an
   * @mention's context block, an attachment path a remote runner rewrote).
   */
  const anchorFor = (events: readonly ChatEvent[], echo: string) =>
    newestUserEventId(events, isMachineMessage(echo));

  it('waits for a line NEWER than the one that was there when it appeared', () => {
    const before = [ev('u1', 'user', 'continue'), ev('a1', 'assistant', 'ok')];
    const anchor = anchorFor(before, 'continue');
    // THE CASE TEXT COULD NEVER GET RIGHT. Sending "continue" when the newest
    // line is already "continue" matched instantly, retiring the echo before
    // the send had landed — leaving a gap and wiping the next live preview.
    expect(optimisticEchoLanded(before, anchor, false)).toBe(false);
    const after = [...before, ev('u2', 'user', 'continue')];
    expect(optimisticEchoLanded(after, anchor, false)).toBe(true);
  });

  it('forgives every decoration at once, because it reads none of them', () => {
    // Mode note, mention context, a path rewritten by a remote runner: all of
    // them were a fix of their own, and none of them is a case any more.
    const anchor = anchorFor([], 'hello');
    for (const landed of [
      '<muxpad-mode>chat</muxpad-mode>\n\nhello',
      'hello\n\n<muxpad-context count="1">\n- @X — tab 1\n</muxpad-context>',
      'see /home/you/.muxpad/attachments/0c0c056a.png',
      'something else entirely',
    ])
      expect(optimisticEchoLanded([ev('u1', 'user', landed)], anchor, false)).toBe(true);
  });

  it('is NOT retired by a cron fire landing mid-send', () => {
    // A cron fire is a user event too. Pure identity would have taken the
    // reader's own bubble off the screen before their line arrived, which is
    // the one place it would have been worse than the text comparison.
    const before = [ev('u1', 'user', 'earlier')];
    const anchor = anchorFor(before, 'my message');
    // The REAL marker shape — `parseCronMarker` needs both `id` and `name`,
    // and a fixture that only looks like one is not a machine message at all.
    const fired = [
      ...before,
      ev('c1', 'user', '<muxpad-cron id="c1" name="sweep">\nfired\n</muxpad-cron>\n\ndo it'),
    ];
    expect(optimisticEchoLanded(fired, anchor, false)).toBe(false);
    expect(optimisticEchoLanded([...fired, ev('u2', 'user', 'my message')], anchor, false)).toBe(
      true,
    );
  });

  it('…and a drained cron fire IS retired, by its own kind', () => {
    // The other half: a queued fire draining gets an echo holding the raw
    // wrapper, which the transcript renders stripped — so the text never
    // matched and somebody else's schedule was drawn as the reader's own
    // message for the whole turn.
    const echo = '<muxpad-cron id="c1" name="sweep">\nfired\n</muxpad-cron>\n\ndo it';
    const before = [ev('u1', 'user', 'earlier')];
    const anchor = anchorFor(before, echo);
    expect(anchor).toBeNull();
    expect(optimisticEchoLanded(before, anchor, true)).toBe(false);
    const landed = [...before, ev('c1', 'user', echo)];
    expect(optimisticEchoLanded(landed, anchor, true)).toBe(true);
  });

  it('an empty transcript retires nothing', () => {
    expect(optimisticEchoLanded([], null, false)).toBe(false);
  });
});

describe('the software keyboard inset', () => {
  // `.chat-composer-wrap` is `position: absolute; bottom: 0` of a pane sized in
  // LAYOUT viewport units, and iOS does not shrink the layout viewport when the
  // keyboard opens — only `visualViewport` does. So the composer sits under the
  // keyboard. Geometry from a measured iPhone 14:
  // an 844px layout viewport with a 336px keyboard leaves vv.height 508.
  it('is the band of the pane the keyboard covers', () => {
    expect(chatKeyboardInset({ paneBottom: 844, vvOffsetTop: 0, vvHeight: 508 })).toBe(336);
  });

  it('adds back the offset iOS introduces scrolling a focused field into view', () => {
    // The pane is positioned against the LAYOUT viewport; vv.offsetTop is how
    // far the VISUAL one has moved inside it.
    expect(chatKeyboardInset({ paneBottom: 844, vvOffsetTop: 60, vvHeight: 508 })).toBe(276);
  });

  it('is 0 with no keyboard — the layout that shipped, unchanged', () => {
    expect(chatKeyboardInset({ paneBottom: 844, vvOffsetTop: 0, vvHeight: 844 })).toBe(0);
  });

  it('never goes negative, however the viewport is reported', () => {
    // A URL bar collapsing can leave the visual viewport reaching BELOW the
    // pane; lifting the composer for that would be a gap, not a fix.
    expect(chatKeyboardInset({ paneBottom: 700, vvOffsetTop: 0, vvHeight: 844 })).toBe(0);
  });

  it('measures the PANE, not the window — a chat tile is not the screen', () => {
    // Desktop mosaic / a split pane: the keyboard case does not arise, but the
    // arithmetic must not invent an inset for a pane that ends above the fold.
    expect(chatKeyboardInset({ paneBottom: 400, vvOffsetTop: 0, vvHeight: 508 })).toBe(0);
  });
});
