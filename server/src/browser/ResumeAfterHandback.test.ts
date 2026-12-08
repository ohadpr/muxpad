import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { openDb } from '../store/db.js';
import { insertChatPane, insertTerminalPane } from '../test-helpers/chatPane.js';
import {
  agentPaneForTab,
  handbackMessage,
  nudgeForHandback,
  outstandingSummons,
} from './ResumeAfterHandback.js';

describe('what the agent is told when the browser comes back', () => {
  it('says the wait is over', () => {
    expect(handbackMessage(null)).toContain('yours again');
  });

  it('names what it was asked for, so a queued message still makes sense later', () => {
    // It can arrive a turn later, after other things have happened. A bare "go
    // ahead" would then be an instruction with no subject.
    expect(handbackMessage('Amazon needs a login')).toContain('Amazon needs a login');
  });

  it('tells it to look at the page before acting on what it remembers', () => {
    // Resuming from the snapshot taken before the handoff is the documented way
    // this exchange goes wrong: the url has usually changed and the DOM has.
    expect(handbackMessage(null).toLowerCase()).toContain('changed');
  });

  it('survives a reason that is only whitespace', () => {
    expect(handbackMessage('   ')).toBe(handbackMessage(null));
  });

  it('says which button was pressed', () => {
    expect(handbackMessage('a login', 'done')).toContain('pressed Done');
    const skipped = handbackMessage('a login', 'skip');
    expect(skipped).toContain('pressed Skip');
    expect(skipped).toMatch(/carry on without it/);
  });

  it('carries the page as it is now, so re-reading is not left to memory', () => {
    const text = handbackMessage('a login', 'done', {
      url: 'https://shop.example/account',
      title: 'Your account',
      outline: ['heading: Welcome back'],
    });
    expect(text).toContain('https://shop.example/account');
    expect(text).toContain('Your account');
    expect(text).toContain('heading: Welcome back');
  });

  it('says plainly when the page could not be read, rather than implying it is empty', () => {
    expect(handbackMessage('a login', 'done', null)).toContain('could not be read');
  });

  it('names the screenshot when there is one', () => {
    expect(handbackMessage(null, 'done', null, '/data/shot.jpg')).toContain('/data/shot.jpg');
  });
});

describe('when a hand-back should wake somebody', () => {
  const held = { holder: 'human' as const, by: 'viewer-default' };
  const needsYou = { reason: 'a login' };
  const base = { held, by: 'viewer-default', needsYou, paneId: 'pane-1' };

  it('wakes the conversation that asked', () => {
    const n = nudgeForHandback(base);
    expect(n?.paneId).toBe('pane-1');
    expect(n?.text).toContain('a login');
  });

  it('stays quiet when an AGENT releases its own wheel', () => {
    // The agent is the thing being told. Telling it would be a loop, and the
    // agent releases its wheel as ordinary bookkeeping many times a session.
    expect(
      nudgeForHandback({
        ...base,
        held: { holder: 'agent', by: 'pane-1' },
        by: 'pane-1',
      }),
    ).toBeNull();
  });

  it('stays quiet when nobody was asked for', () => {
    // Somebody took the wheel to look at something. They interrupted nothing,
    // so there is nothing to hand back to.
    expect(nudgeForHandback({ ...base, needsYou: null })).toBeNull();
  });

  it('stays quiet when the release was not the holder', () => {
    // A failed release changed nothing, and must not announce that it did.
    expect(nudgeForHandback({ ...base, by: 'somebody-else' })).toBeNull();
  });

  it('stays quiet when nothing held the wheel', () => {
    expect(nudgeForHandback({ ...base, held: null })).toBeNull();
  });

  it('stays quiet when the conversation has no pane to deliver into', () => {
    // A chat whose pane is gone. Nothing to send to, and a nudge addressed to a
    // dead pane is a message nobody will ever read.
    expect(nudgeForHandback({ ...base, paneId: null })).toBeNull();
  });
});

describe('finding the pane a conversation is running in', () => {
  // The REAL schema, and chat panes built the way the product builds them
  // (see insertChatPane). A hand-written `kind='agent'` row is what let the
  // old `kind = 'agent'` query pass here while matching no real chat.
  const db = () => {
    const d = openDb(':memory:');
    d.prepare(
      'INSERT INTO workspaces (id, slug, name, created_at, updated_at) VALUES (?,?,?,0,0)',
    ).run('ws', 'ws', 'W');
    d.prepare(
      `INSERT INTO tabs (id, slug, name, layout, workspace_id, created_at, updated_at)
       VALUES (?,?,?,'{}','ws',0,0)`,
    ).run('TAB1', 'tab1', 'TAB1');
    return d;
  };

  it('finds the agent pane of a chat as production writes it', () => {
    const d = db();
    insertChatPane(d, { id: 'p1', tabId: 'TAB1' });
    expect(agentPaneForTab(d, 'TAB1')).toBe('p1');
  });

  it('ignores a terminal sharing the tab, even a newer one', () => {
    // A chat can have a shell pane beside the agent, and both are kind
    // `shell`. Sending a sentence of English to a shell types it at a prompt.
    const d = db();
    insertTerminalPane(d, { id: 'sh', tabId: 'TAB1', createdAt: 2 });
    insertChatPane(d, { id: 'p1', tabId: 'TAB1', createdAt: 1 });
    expect(agentPaneForTab(d, 'TAB1')).toBe('p1');
  });

  it('takes the newest, because a respawned pane replaces its predecessor', () => {
    // Resolved at hand-back rather than remembered from the summons for exactly
    // this reason: the pane that raised the card may be dead by the time
    // somebody gets to their phone.
    const d = db();
    insertChatPane(d, { id: 'old', tabId: 'TAB1', createdAt: 1 });
    insertChatPane(d, { id: 'new', tabId: 'TAB1', createdAt: 9 });
    expect(agentPaneForTab(d, 'TAB1')).toBe('new');
  });

  it('answers nothing for a tab that holds only a terminal', () => {
    const d = db();
    insertTerminalPane(d, { id: 'sh', tabId: 'TAB1' });
    expect(agentPaneForTab(d, 'TAB1')).toBeNull();
  });

  it('answers nothing for a tab with no agent', () => {
    expect(agentPaneForTab(db(), 'NOPE')).toBeNull();
  });

  it('answers nothing rather than throwing on a database without panes', () => {
    const d = new Database(':memory:');
    expect(agentPaneForTab(d, 'TAB1')).toBeNull();
  });
});

describe('whether anybody is still being waited on', () => {
  /**
   * Read from the log rather than the live flag, because the flag is already
   * gone: taking the wheel clears it on purpose — arriving IS the
   * acknowledgement. Gating the nudge on it meant the nudge never fired, which
   * is how this was caught.
   */
  it('finds a summons nobody has answered', () => {
    expect(outstandingSummons([{ kind: 'needs-you', reason: 'a login', at: 5 }])).toEqual({
      reason: 'a login',
      at: 5,
    });
  });

  it('forgets one that was already resolved', () => {
    expect(
      outstandingSummons([{ kind: 'needs-you', reason: 'a login' }, { kind: 'resolved' }]),
    ).toBeNull();
  });

  it('takes the LATEST, so a second errand is not answered with the first', () => {
    expect(
      outstandingSummons([
        { kind: 'needs-you', reason: 'a login' },
        { kind: 'resolved' },
        { kind: 'needs-you', reason: 'a captcha', at: 9 },
      ]),
    ).toEqual({ reason: 'a captcha', at: 9 });
  });

  it('ignores moments that are not summonses', () => {
    expect(outstandingSummons([{ kind: 'opened' }, { kind: 'closing' }])).toBeNull();
  });

  it('answers nothing for an empty log', () => {
    expect(outstandingSummons([])).toBeNull();
  });
});
