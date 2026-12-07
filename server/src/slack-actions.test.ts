import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { hostMayPublishAs } from './publish-actions.js';
import {
  readable,
  recordSlackAction,
  recordSlackRefusal,
  resolveSlackAction,
  stateFromBroker,
} from './slack-actions.js';
import { ChatActionStore } from './store/ChatActionStore.js';
import { PaneStore } from './store/PaneStore.js';
import { TabStore } from './store/TabStore.js';
import { WorkspaceStore } from './store/WorkspaceStore.js';
import { openDb } from './store/db.js';

/**
 * A SLACK MESSAGE, AS A CARD IN THE CHAT THAT SENT IT.
 *
 * The conversation already holds the agent SAYING it posted — written before
 * the answer is known, because every outbound integration goes through an
 * approval. What was missing was the effect: a minute later "did that actually
 * go?" had no surface, since the approval alert vanishes the moment it is
 * answered.
 */

let dir: string;
let db: Database.Database;
let pane: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'muxpad-slack-actions-'));
  db = openDb(join(dir, 'db.sqlite'));
  const ws = new WorkspaceStore(db).create({ name: 'W' }).id;
  const tab = new TabStore(db).create({ name: 'T', layout: '', workspace_id: ws }).id;
  pane = new PaneStore(db).create({ tab_id: tab, shell: '/bin/zsh' }).id;
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const store = () => new ChatActionStore(db);
const REQ = '6c1b7c2a-0b1e-4c3d-9f8a-1b2c3d4e5f60';

describe('recording a post', () => {
  it('writes a card naming the channel and holding the message', () => {
    recordSlackAction(db, {
      action: 'slack.post',
      payload: { ref: '#general', text: 'the build is green' },
      pane,
      result: { id: REQ, state: 'pending' },
    });
    const [card] = store().listForPane(pane);
    expect(card?.kind).toBe('slack.post');
    expect(card?.title).toBe('Posted to #general');
    expect(card?.body).toBe('the build is green');
    // Waiting is the state it is BORN in, and usually stays in for a while.
    expect(card?.state).toBe('pending');
  });

  it('names a raw channel id as one rather than printing it bare', () => {
    recordSlackAction(db, {
      action: 'slack.post',
      payload: { ref: 'C01ABCDEF', text: 'x' },
      pane,
      result: { id: REQ, state: 'pending' },
    });
    expect(store().listForPane(pane)[0]?.title).toBe('Posted to a channel (C01ABCDEF)');
  });

  it('adds the # a person would have typed', () => {
    recordSlackAction(db, {
      action: 'slack.post',
      payload: { ref: 'general', text: 'x' },
      pane,
      result: { id: REQ, state: 'pending' },
    });
    expect(store().listForPane(pane)[0]?.title).toBe('Posted to #general');
  });

  it('says DM, not "a channel (D0…)", when the post went to a person', () => {
    // `slack post @andrey` resolves the person to a conversation id first, so
    // what the post carries is a `D…` — which is a DM and not a channel.
    recordSlackAction(db, {
      action: 'slack.post',
      payload: { ref: 'D0AFB3DGGF5', text: 'x' },
      pane,
      result: { id: REQ, state: 'pending' },
    });
    expect(store().listForPane(pane)[0]?.title).toBe('Sent a DM');
  });

  it('draws every verb that is an ACT, and nothing that is a read', () => {
    const verbs = ['slack.post', 'slack.edit', 'slack.upload', 'slack.react'];
    for (const [i, action] of verbs.entries()) {
      recordSlackAction(db, {
        action,
        payload: { ref: '#g', text: 't', emoji: 'tada', filename: 'f.png' },
        pane,
        result: { id: `${REQ.slice(0, -1)}${i}`, state: 'pending' },
      });
    }
    // Neither a read nor a LOOKUP is an act, and so neither has a title or
    // records anything. `slack.dm` only opens the conversation that the post
    // above then sends into: carding it put TWO cards in the chat for one
    // message, the second of them naming the DM by its raw id.
    for (const action of ['slack.read', 'slack.dm']) {
      recordSlackAction(db, {
        action,
        payload: { ref: '#g', user: 'U01ABCDEF' },
        pane,
        result: { id: `${REQ.slice(0, -2)}9${action.length % 10}`, state: 'pending' },
      });
    }
    expect(store().listForPane(pane)).toHaveLength(verbs.length);
  });

  it('records NOTHING without a broker request id', () => {
    // Without one the act can never be resolved, and a card stuck on "waiting
    // for you" forever is worse than no card.
    recordSlackAction(db, {
      action: 'slack.post',
      payload: { ref: '#g', text: 'x' },
      pane,
      result: { state: 'pending' },
    });
    expect(store().listForPane(pane)).toHaveLength(0);
  });

  it('never throws — a card is a record of a send, not a precondition', () => {
    // The table is dropped from under it: the message still has to go.
    db.exec('DROP TABLE chat_actions');
    expect(() =>
      recordSlackAction(db, {
        action: 'slack.post',
        payload: { ref: '#g', text: 'x' },
        pane,
        result: { id: REQ, state: 'pending' },
      }),
    ).not.toThrow();
  });
});

describe('a refusal muxpad made itself', () => {
  // These card even for a read: "I asked and nothing happened" is the state
  // the whole mechanism exists to make visible. What they must not say is the
  // action id — the log held rows titled literally `slack.thread`.
  const refused = (action: string, payload: Record<string, unknown> = {}) => {
    recordSlackRefusal(db, { action, payload, pane, why: 'no' });
    return store().listForPane(pane).at(-1)?.title;
  };

  it('says what was asked for, never the action id', () => {
    expect(refused('slack.thread', { ref: '#general' })).toBe('Tried to read a thread in #general');
    expect(refused('slack.channels')).toBe('Tried to list the Slack channels');
    expect(refused('slack.users', { name: 'andrey' })).toBe('Tried to look up @andrey');
    // No longer an act of its own, so it has no TITLES entry to fall back on.
    expect(refused('slack.dm', { user: 'U01ABCDEF' })).toBe('Tried to open a DM');
  });

  it('still uses the act’s own words when it has them', () => {
    expect(refused('slack.post', { ref: '#general', text: 'x' })).toBe('Posted to #general');
  });

  it('names the system for a verb this build has never heard of', () => {
    expect(refused('slack.huddle')).toBe('An unknown slack action (huddle)');
  });
});

describe('resolving it', () => {
  const recorded = () => {
    recordSlackAction(db, {
      action: 'slack.post',
      payload: { ref: '#general', text: 'hello' },
      pane,
      result: { id: REQ, state: 'pending' },
    });
  };

  it('marks it sent, and keeps the permalink it came back with', () => {
    recorded();
    resolveSlackAction(db, {
      id: REQ,
      state: 'complete',
      permalink: 'https://slack.example/p123',
    });
    const card = store().listForPane(pane)[0];
    expect(card?.state).toBe('sent');
    expect(card?.url).toBe('https://slack.example/p123');
  });

  it('keeps a DECLINE apart from a failure', () => {
    // One is a decision and the other is a fault. Drawing a decision as a
    // failure invites somebody to retry it.
    recorded();
    resolveSlackAction(db, { id: REQ, state: 'rejected' });
    const card = store().listForPane(pane)[0];
    expect(card?.state).toBe('declined');
    expect(card?.detail).toMatch(/declined/i);
  });

  it('reports the reason a send failed', () => {
    recorded();
    resolveSlackAction(db, { id: REQ, state: 'failed', error: 'channel_not_found' });
    expect(store().listForPane(pane)[0]?.detail).toBe('channel_not_found');
  });

  it('says so when an approval simply ran out', () => {
    recorded();
    resolveSlackAction(db, { id: REQ, state: 'expired' });
    const card = store().listForPane(pane)[0];
    expect(card?.state).toBe('failed');
    expect(card?.detail).toMatch(/expired/i);
  });

  it('ignores the in-between states instead of churning the row', () => {
    // The broker reports `verifying` and `executing` on the way, and the
    // approvals poll asks about every outstanding request repeatedly.
    recorded();
    for (const state of ['pending', 'verifying', 'executing']) {
      resolveSlackAction(db, { id: REQ, state });
      expect(store().listForPane(pane)[0]?.state).toBe('pending');
    }
  });

  it('does NOT walk a finished act back, however late the poll', () => {
    // The broker's status endpoint keeps answering after an act completes. The
    // card is the history of the act, not a mirror of the last poll.
    recorded();
    resolveSlackAction(db, { id: REQ, state: 'complete' });
    resolveSlackAction(db, { id: REQ, state: 'failed', error: 'late' });
    expect(store().listForPane(pane)[0]?.state).toBe('sent');
  });

  it('shrugs at a request it has no card for', () => {
    // Normal: muxpad polls every request it knows about, including ones made
    // before this table existed and by verbs that record nothing.
    expect(() => resolveSlackAction(db, { id: REQ, state: 'complete' })).not.toThrow();
  });
});

describe('the broker’s states, mapped', () => {
  it('treats anything unrecognised as still open', () => {
    // Asserting an outcome muxpad has not been told is the one wrong answer.
    expect(stateFromBroker('complete')).toBe('sent');
    expect(stateFromBroker('rejected')).toBe('declined');
    expect(stateFromBroker('failed')).toBe('failed');
    expect(stateFromBroker('expired')).toBe('failed');
    expect(stateFromBroker('verifying')).toBe('pending');
    expect(stateFromBroker('something-new')).toBe('pending');
    expect(stateFromBroker(undefined)).toBe('pending');
  });
});

describe('the cards of a chat', () => {
  it('come back oldest first, so they place into the log in order', () => {
    for (const [i, text] of ['one', 'two', 'three'].entries()) {
      store().record({
        pane_id: pane,
        kind: 'slack.post',
        title: `Posted ${text}`,
        at: 1_000 + i,
        ref: `r${i}`,
      });
    }
    expect(
      store()
        .listForPane(pane)
        .map((a) => a.title),
    ).toEqual(['Posted one', 'Posted two', 'Posted three']);
  });

  it('go when the chat goes', () => {
    store().record({ pane_id: pane, kind: 'slack.post', title: 'x', ref: 'r' });
    new PaneStore(db).delete(pane);
    expect(store().listForPane(pane)).toHaveLength(0);
  });

  it('belong to ONE chat', () => {
    const other = new PaneStore(db).create({
      tab_id: new TabStore(db).create({
        name: 'T2',
        layout: '',
        workspace_id: new WorkspaceStore(db).list()[0]?.id as string,
      }).id,
      shell: '/bin/zsh',
    }).id;
    store().record({ pane_id: pane, kind: 'slack.post', title: 'mine', ref: 'r1' });
    store().record({ pane_id: other, kind: 'slack.post', title: 'theirs', ref: 'r2' });
    expect(
      store()
        .listForPane(pane)
        .map((a) => a.title),
    ).toEqual(['mine']);
  });

  it('cannot be written for a chat that does not exist', () => {
    // The FK is what makes `deleteForPane` unnecessary at every pane-delete
    // site — and it also refuses a card nothing could ever display.
    expect(() =>
      store().record({ pane_id: 'no-such-pane', kind: 'slack.post', title: 'x', ref: 'r3' }),
    ).toThrow();
  });
});

/**
 * WHO OWNS A PUBLISHED NAME.
 *
 * `--name` is republish-in-place against one flat namespace, so a host naming
 * an artifact it does not own replaces that artifact at the url somebody has
 * already shared — no `update: true` needed. Found in review; this is the rule
 * that closes it, and the ownership record is the publish action itself.
 */
describe('hostMayPublishAs', () => {
  const store = () => new ChatActionStore(db);

  it('allows a name nothing is published under', () => {
    expect(hostMayPublishAs(db, null, 'trayo')).toBe(true);
  });

  it('allows a host to republish ITS OWN artifact', () => {
    const tab = new TabStore(db).create({
      name: 'T',
      layout: '',
      workspace_id: new WorkspaceStore(db).list()[0]?.id as string,
    }).id;
    const remote = new PaneStore(db).create({ tab_id: tab, shell: '/bin/bash' }).id;
    db.prepare('UPDATE panes SET node_id = ? WHERE id = ?').run('trayo', remote);
    store().record({
      pane_id: remote,
      kind: 'publish.create',
      title: 'Published report',
      ref: 'publish:report-ab12',
    });
    expect(hostMayPublishAs(db, 'report-ab12', 'trayo')).toBe(true);
  });

  it('REFUSES a host the artifact a LOCAL chat published', () => {
    // The attack: a compromised VM names the mac's weekly report and replaces
    // it at its established public url.
    store().record({
      pane_id: pane, // the local pane from the outer beforeEach
      kind: 'publish.create',
      title: 'Published report',
      ref: 'publish:report-ab12',
    });
    expect(hostMayPublishAs(db, 'report-ab12', 'trayo')).toBe(false);
  });

  it('REFUSES an UNOWNED artifact, and that is deliberate', () => {
    // Hundreds predate the record and have no row. Treating "no owner" as
    // "anyone's" would leave exactly the hole this closes — and those are the
    // oldest and most-shared links on the install.
    expect(hostMayPublishAs(db, 'ancient-slug-9z', 'trayo')).toBe(false);
  });

  it('refuses when it cannot tell at all', () => {
    // No table, no join, no answer — and "I cannot tell" must not authorise
    // replacing public content.
    db.exec('DROP TABLE chat_actions');
    expect(hostMayPublishAs(db, 'report-ab12', 'trayo')).toBe(false);
  });
});

/**
 * A CARD IS A PERMANENT RECORD, SO IT MUST NOT NAME THE WRONG SYSTEM.
 *
 * The failure detail said "Slack refused it" whatever had been asked. This
 * file stopped being Slack-only when the archive arrived, so a mail draft
 * that failed without an error string reported a refusal from a system it had
 * never contacted. A record naming the wrong system is worse than one naming
 * none at all.
 */
describe('a failed card says who actually refused', () => {
  const card = () =>
    db.prepare('SELECT kind, state, detail FROM chat_actions').get() as {
      kind: string;
      state: string;
      detail: string | null;
    };

  it('does not blame Slack for the mail archive', () => {
    recordSlackAction(db, {
      action: 'msgvault.draft-reply',
      payload: { id: '150889', body: 'b' },
      pane,
      result: { id: 'r-1', state: 'failed' },
    });
    expect(card().state).toBe('failed');
    expect(card().detail).toBe('The mail archive refused it');
  });

  it('still names Slack when it was Slack', () => {
    recordSlackAction(db, {
      action: 'slack.post',
      payload: { ref: 'C1', text: 'hi' },
      pane,
      result: { id: 'r-2', state: 'failed' },
    });
    expect(card().detail).toBe('Slack refused it');
  });

  it('prefers the broker’s own error over any guess', () => {
    recordSlackAction(db, {
      action: 'msgvault.draft-reply',
      payload: { id: '1', body: 'b' },
      pane,
      result: { id: 'r-3', state: 'failed', error: 'draft_disabled' },
    });
    expect(card().detail).toBe('draft_disabled');
  });

  it('names the system on a later resolve too, from the result’s own action', () => {
    recordSlackAction(db, {
      action: 'msgvault.draft-reply',
      payload: { id: '1', body: 'b' },
      pane,
      result: { id: 'r-4', state: 'pending' },
    });
    expect(card().state).toBe('pending');
    // The approvals poll reports the end state separately, and it carries the
    // action — so the card does not fall back to a bare "it was refused".
    resolveSlackAction(db, { id: 'r-4', state: 'failed', action: 'msgvault.draft-reply' });
    expect(card().detail).toBe('The mail archive refused it');
  });

  it('refuses to guess when nothing says which system it was', () => {
    recordSlackAction(db, {
      action: 'slack.post',
      payload: { ref: 'C1', text: 'hi' },
      pane,
      result: { id: 'r-5', state: 'pending' },
    });
    resolveSlackAction(db, { id: 'r-5', state: 'failed' });
    expect(card().detail).toBe('It was refused');
  });
});

describe('a mail draft, once it exists, says where it went', () => {
  // Before approval the dialog states the rule only — naming the address then
  // would be an oracle. After, the broker reads the draft back and the card
  // shows the identity it was saved under.
  const receipt = {
    action: 'msgvault.draft-reply',
    result: {
      status: 'created',
      message_id: 338938,
      source_id: 1,
      mailbox: { source_id: 1, from: 'me@example.com' },
    },
  };

  it('names the mailbox when the approval resolves later', () => {
    recordSlackAction(db, {
      action: 'msgvault.draft-reply',
      payload: { id: '339078', body: 'b', all: false },
      pane,
      result: { id: REQ, state: 'pending' },
    });
    expect(store().listForPane(pane)[0]?.detail ?? null).toBeNull();
    resolveSlackAction(db, {
      id: REQ,
      action: 'msgvault.draft-reply',
      state: 'complete',
      result: receipt,
    });
    const card = store().listForPane(pane)[0];
    expect(card?.title).toBe('Drafted a reply to message 339078');
    expect(card?.detail).toBe('Saved in me@example.com (archive source 1)');
  });

  it('names it when a standing grant completes it at once', () => {
    recordSlackAction(db, {
      action: 'msgvault.draft-reply',
      payload: { id: '339078', body: 'b', all: false },
      pane,
      result: { id: REQ, state: 'complete', result: receipt },
    });
    expect(store().listForPane(pane)[0]?.detail).toBe('Saved in me@example.com (archive source 1)');
  });

  it('says nothing rather than guessing when the receipt has no mailbox', () => {
    recordSlackAction(db, {
      action: 'msgvault.draft-reply',
      payload: { id: '339078', body: 'b', all: false },
      pane,
      result: { id: REQ, state: 'complete', result: { result: { source_id: 1 } } },
    });
    expect(store().listForPane(pane)[0]?.detail ?? null).toBeNull();
  });
});

describe('a failure a person can read', () => {
  it('turns the reported wall of url and JSON into one sentence', () => {
    // Verbatim, from the card that was screenshotted: four wrapped lines of
    // which three quarters was a url, a 64-char hash already in the body, and
    // a JSON envelope — cut mid-token at `; /a`, losing the second route's
    // result, which was the half that said whether it was systematic.
    expect(
      readable(
        'your mail request failed: msgvault refused the attachment — ' +
          '/api/v1/attachments/3f9c1d7e5b204a86c1f0e9d83b7a4652c08f1e94d7b25a63f8c0914e2d6b7a85/content' +
          ' → 401 {"error":"unauthorized","message":"Invalid or missing API key"}; /a',
      ),
    ).toBe('The mail archive refused the attachment — 401 Invalid or missing API key');
  });

  it('does not bolt a status onto a message that already names it', () => {
    expect(
      readable('your mail request failed: Error: API error (403): calendar operation denied'),
    ).toBe('API error (403): calendar operation denied');
  });

  it('leaves an error that is already a sentence alone', () => {
    for (const plain of [
      'Slack request failed (channel_not_found); inspect Slack before retrying',
      'The request expired',
    ])
      expect(readable(plain)).toBe(plain);
  });

  it('keeps a path when the path IS the reason', () => {
    // It stripped urls and paths from EVERY error and hunted for a status
    // anywhere in the text. Both deleted the answer when the machine-looking
    // part was the actual reason.
    expect(
      readable('your mail request failed: could not reach the archive at /usr/local/var/msgvault'),
    ).toBe('could not reach the archive at /usr/local/var/msgvault');
    expect(
      readable('your mail request failed: fetching https://api.example/v404/thing failed'),
    ).toBe('fetching https://api.example/v404/thing failed');
  });

  it('takes the status next to the body, not digits out of a url', () => {
    // `/v404/` is a path segment, not an HTTP status.
    expect(
      readable(
        'your mail request failed: GET https://api.example/v404/x → 503 {"message":"upstream down"}',
      ),
    ).toBe('GET — 503 upstream down');
  });

  it('never returns more characters than it promises', () => {
    // `cut` sliced to max and THEN appended the ellipsis, returning 161 from
    // a function whose contract is "no longer than max".
    for (const body of ['x'.repeat(400), 'word '.repeat(80), `${'y'.repeat(150)} tail`])
      expect(
        readable(`your mail request failed: ${body}`).length,
        body.slice(0, 12),
      ).toBeLessThanOrEqual(160);
  });

  it('ends on a WHOLE word, not merely on a non-space', () => {
    // This asserted only that the result ended in an ellipsis with no space
    // before it — both true of a cut through the middle of a word, so
    // deleting the word-boundary logic left it green. The last token now has
    // to be a word that was actually in the input.
    const words = 'alpha bravo charlie delta echo foxtrot golf hotel india juliet'.split(' ');
    const body = Array.from({ length: 30 }, (_, i) => words[i % words.length]).join(' ');
    const out = readable(`your mail request failed: ${body}`);
    expect(out.endsWith('…')).toBe(true);
    expect(out).not.toMatch(/\s…$/);
    const last = out.slice(0, -1).trim().split(' ').at(-1);
    expect(words, `cut mid-word: ${JSON.stringify(out.slice(-20))}`).toContain(last);
  });

  it('still cuts a single unbroken token, because there is nowhere else to cut', () => {
    const out = readable(`your mail request failed: ${'x'.repeat(400)}`);
    expect(out.length).toBeLessThanOrEqual(160);
    expect(out.endsWith('…')).toBe(true);
  });

  /**
   * THE DURATION THAT DID NOT TAKE, ON THE CARD.
   *
   * A `grantWarning` means the act went through but the duration chosen did
   * not, so the next request asks again. Nothing wrote it to a card, so the
   * approval UI kept a dismissible banner above the composer alive for this
   * one case — "too many boxes talking about approvals, no need for the thing
   * above the composer". The banner is gone; this is where the statement
   * lives now, so it must not quietly stop being written.
   */
  it('says on the card when the duration did not take', () => {
    recordSlackAction(db, {
      action: 'msgvault.draft-reply',
      payload: { id: '1' },
      pane,
      result: { id: REQ, state: 'complete', grantWarning: 'expired owner' },
    });
    const card = store().listForPane(pane)[0];
    expect(card?.detail).toMatch(/duration you chose did not take/i);
    expect(card?.detail).toMatch(/ask again/i);
  });

  it('says nothing extra when the duration DID take', () => {
    recordSlackAction(db, {
      action: 'msgvault.draft-reply',
      payload: { id: '1' },
      pane,
      result: { id: REQ, state: 'complete' },
    });
    const card = store().listForPane(pane)[0];
    expect(card?.detail ?? '').not.toMatch(/did not take/i);
  });

  it('keeps the content hash as a handle, out of the headline', () => {
    recordSlackAction(db, {
      action: 'msgvault.export-attachment',
      payload: { hash: 'a'.repeat(64) },
      pane,
      result: {
        id: REQ,
        state: 'failed',
        error: `your mail request failed: msgvault refused the attachment — /api/v1/attachments/${'a'.repeat(64)}/content → 401 {"error":"unauthorized","message":"Invalid or missing API key"}; /a`,
      },
    });
    const card = store().listForPane(pane)[0];
    expect(card?.title).toBe('Downloaded an email attachment');
    expect(card?.title).not.toContain('aaaa');
    expect(card?.body).toBe(`content_hash ${'a'.repeat(64)}`);
    // The card's own detail must be the readable form, not the raw error —
    // reading it through the producer is what catches `readable` being
    // dropped from detailFor, which a direct unit test cannot see.
    expect(card?.detail).toBe(
      'The mail archive refused the attachment — 401 Invalid or missing API key',
    );
    expect(card?.detail).not.toContain('/api/v1');
  });
});
