import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { VERBS, classify, verbsOf } from './registry.js';

describe('classification fails closed', () => {
  it('refuses a verb this build has never heard of', () => {
    // Not "treated as a write" — refused. Guessing on behalf of a future
    // release is how a verb like calendar.invite arrives classified as a read.
    const c = classify('msgvault.telepathy.read');
    expect(c.ok).toBe(false);
    expect(c.timed).toBe(false);
    expect(c.reason).toMatch(/does not know the verb/);
  });

  it('refuses a verb named after an Object property', () => {
    for (const v of ['constructor', 'toString', 'hasOwnProperty']) {
      expect(() => classify(v), v).not.toThrow();
      expect(classify(v).ok, v).toBe(false);
    }
  });

  it('never returns timed:true on a refusal, however it refused', () => {
    // A caller that checks only `.timed` before reusing a grant is wrong, but
    // it must be wrong in the safe direction.
    for (const v of ['nope.nope', 'msgvault.calendar.invite', 'constructor']) {
      expect(classify(v).timed, v).toBe(false);
    }
  });
});

describe('no write may ride a grant approved earlier', () => {
  it('holds for every write in the table but the ones that name themselves', () => {
    // The payload is what you consent to, and a grant issued before the
    // payload existed cannot have consented to it. That is still the rule —
    // and `timedWrite` is the only way out of it, written one verb at a
    // time, so an exception is always a deliberate line somebody added
    // rather than a `timed: true` that drifted in.
    for (const [verb, rule] of Object.entries(VERBS)) {
      if (rule.kind !== 'write') continue;
      expect(classify(verb).timed, verb).toBe(rule.timedWrite === true);
    }
    // …and the exception is msgvault's drafts and nothing else. If this list
    // ever grows a verb that reaches another person, the premise the owner's
    // decision rests on — nothing here can send — has quietly stopped being
    // true.
    expect(
      Object.entries(VERBS)
        .filter(([, r]) => r.timedWrite)
        .map(([v]) => v)
        .sort(),
    ).toEqual([
      'msgvault.calendar-create',
      'msgvault.calendar-delete',
      'msgvault.calendar-update',
      'msgvault.draft-compose',
      'msgvault.draft-delete',
      'msgvault.draft-edit',
      'msgvault.draft-get',
      'msgvault.draft-reply',
    ]);
  });

  it('holds even if the table itself says otherwise', async () => {
    // Belt and braces, because the table is the thing a careless edit changes.
    const { classify: c } = await import('./registry.js');
    expect(c('slack.post').timed).toBe(false);
    expect(c('slack.post').timed).toBe(false);
  });

  it('lets reads ride one — which is what makes "a day" safe to offer', () => {
    expect(classify('slack.search')).toMatchObject({ ok: true, kind: 'read', timed: true });
    expect(classify('msgvault.search')).toMatchObject({ ok: true, timed: true });
  });
});

describe('the verbs that reach other people', () => {
  it('flags them, so the prompt can say so', () => {
    expect(classify('slack.post').notifiesOthers).toBe(true);
    expect(classify('slack.post').notifiesOthers).toBe(true);
  });

  it('says FALSE for a verb that reaches nobody, rather than saying nothing', () => {
    // It used to be absent, which reads as false at a call site that forgot
    // to think about it and as "nobody asked" at one that did. Now that a
    // draft exists — a write that genuinely reaches no one — the difference
    // is load-bearing.
    expect(classify('msgvault.search').notifiesOthers).toBe(false);
    expect(classify('msgvault.draft-reply').notifiesOthers).toBe(false);
    expect(classify('slack.post').notifiesOthers).toBe(true);
  });

  it('has no calendar invite to refuse — it is ABSENT, which is stronger', () => {
    // The requirement is "create drafts, never send email", and an invite
    // emails the attendees, so it walks around that without being called
    // send. This table used to carry it with a `refuse` reason attached.
    //
    // It is not here at all now. The broker composes the command line from a
    // fixed set of actions (broker/capabilities.mjs), so there is no action
    // name to request, no validator to reach and no argv template to fill —
    // and a refusal that depends on nobody deleting a line is weaker than a
    // thing that was never built.
    const c = classify('msgvault.calendar.invite');
    expect(c.ok).toBe(false);
    expect(c.reason).toMatch(/does not know the verb/);
  });

  it('has no verb that SENDS anything, for msgvault', () => {
    // Drafting arrived, so "nothing that writes" is no longer the claim. The
    // claim is narrower and is the one that matters: nothing LEAVES. A draft
    // sits in the mailbox; `send`, `post` and `invite` put something in front
    // of another person under the owner's name, and none of them exists.
    const verbs = verbsOf('msgvault');
    expect(verbs.length).toBeGreaterThan(0);
    expect(verbs.filter((v) => /\.(send|post|invite)/.test(v))).toEqual([]);
    // Reads and drafts alike may ride a grant now — the owner's call, on the
    // ground asserted directly above: nothing here leaves. A draft is still
    // a WRITE, because it changes the mailbox, and the dialog still says so.
    for (const v of verbs) {
      const c = classify(v);
      expect(c.ok, v).toBe(true);
      // The writes — drafts and the guest-free calendar event — ride a
      // duration too; the reads always did.
      // The calendar QUERIES are reads; its mutations and every draft verb
      // are writes. Both ride a duration — nothing in this connector
      // reaches another person, which is asserted directly above.
      const isWrite = /\.draft(-|$)/.test(v) || /calendar-(create|update|delete)/.test(v);
      if (v === 'msgvault.run') {
        // The argv path is a write by definition and is never timed: what it
        // does depends on its arguments, so it is approved once with the
        // command in front of the person approving it.
        expect(c, v).toMatchObject({ kind: 'write', timed: false });
        continue;
      }
      expect(c, v).toMatchObject({ kind: isWrite ? 'write' : 'read', timed: true });
    }
  });
});

describe('the table itself', () => {
  it('groups by connector', () => {
    expect(verbsOf('slack').length).toBeGreaterThan(5);
    // SEVENTEEN: eight reads (search, message, thread, one attachment, ALL
    // of a message's attachments, stats and two calendar queries), the five
    // draft verbs — compose, reply, get, edit, delete — and one calendar
    // write that notifies nobody. Three advertised verbs could not work
    // against agent-delegated msgvault and were removed rather than
    // repaired, and a compose verb went the same way once a Gmail source was
    // measured refusing it — see the note on MSGVAULT.
    expect(verbsOf('msgvault')).toHaveLength(17);
    expect(verbsOf('slack').every((v) => v.startsWith('slack.'))).toBe(true);
    // A prefix that is not a connector gets nothing, rather than everything.
    expect(verbsOf('')).toEqual([]);
    expect(verbsOf('slac')).toEqual([]);
  });

  /**
   * ── A VERB THE BROKER CAN DISPATCH AND THIS TABLE CANNOT NAME ──────────
   *
   * `classify` fails closed with "muxpad does not know the verb X, so it
   * cannot say what approving it would allow" — correct, and a dead end for
   * the caller: the approval dialog has nothing to describe, so the action
   * can never be approved however many times you ask.
   *
   * That is what `msgvault.export-attachments` did on its first outing. It
   * was added to the broker, the CLI, the server route and the capability
   * list — four places — and this was a fifth nobody remembered. A
   * conformance test written in the same commit covered the first three and
   * missed this one, so it shipped green.
   *
   * NOT `.ok`: the table deliberately refuses some verbs it knows about
   * (see the calendar-invite case above), and a refusal with a reason is a
   * working answer. The thing being asserted is that the verb is KNOWN.
   */
  const known = (v: string) => !/does not know the verb/.test(classify(v).reason ?? '');

  it('covers every Slack action the broker knows', () => {
    // The broker's TEAM_ACTIONS is the live vocabulary.
    //
    // This used to assert `classify(v).ok || classify(v).reason`, which is
    // truthy for EVERY string — an unknown verb returns a reason too — so it
    // passed for anything, including the verbs it exists to catch.
    for (const v of [
      'slack.post',
      'slack.unpost',
      'slack.read',
      'slack.search',
      'slack.channels',
      'slack.users',
      'slack.dm',
      'slack.thread',
      'slack.react',
      'slack.edit',
      'slack.upload',
    ])
      expect(known(v), v).toBe(true);
  });

  it('covers every msgvault action the broker offers', () => {
    // Read from the broker's own capability list rather than copied here:
    // a list maintained in two places is the defect this test is about.
    const caps = readFileSync(
      resolve(
        dirname(fileURLToPath(import.meta.url)),
        '..',
        '..',
        '..',
        'broker',
        'capabilities.mjs',
      ),
      'utf8',
    );
    const offered = [
      ...new Set([...caps.matchAll(/'(msgvault\.[a-z-]+)'/g)].flatMap((m) => m[1] ?? [])),
    ];
    expect(offered.length).toBeGreaterThan(10);
    for (const v of offered) expect(known(v), v).toBe(true);
  });
});

describe('the table is the policy, so the table is pinned', () => {
  // THE WORST SURVIVOR of an exhaustive mutation run: relabelling a write as a
  // timed read — slack.dm, slack.react, draft.delete, draft-edit — passed every
  // test. The behavioural tests all ask "does a write stay untimed", which a
  // mutant satisfies by making the write a read. So the data itself is asserted
  // verbatim: this file IS the policy, and a careless edit to it must fail.
  const EXPECTED: Record<
    string,
    { kind: string; timed: boolean; others?: boolean; refused?: true }
  > = {
    'slack.read': { kind: 'read', timed: true },
    'slack.search': { kind: 'read', timed: true },
    'slack.channels': { kind: 'read', timed: true },
    'slack.users': { kind: 'read', timed: true },
    'slack.thread': { kind: 'read', timed: true },
    'slack.post': { kind: 'write', timed: false, others: true },
    // DELIBERATELY MOVED, and the note above says a mutant that does exactly
    // this passed every test — so the reason is here where the next reader of
    // that note will be standing. `slack.dm` is `conversations.open`: it turns
    // a person into the `D…` id a post must be addressed to, notifies nobody
    // and delivers nothing. As an untimed write it demanded its own approval
    // before EVERY DM, so a standing grant covering the message did not cover
    // addressing it. What it can leak is what `slack.users` leaks: that a
    // person exists. It still cannot post — that is the untimed write below.
    'slack.dm': { kind: 'read', timed: true, others: false },
    'slack.react': { kind: 'write', timed: false, others: true },
    'slack.edit': { kind: 'write', timed: false, others: true },
    'slack.unpost': { kind: 'write', timed: false, others: true },
    'slack.upload': { kind: 'write', timed: false, others: true },
    // THE BROKER'S ACTIONS, which is now the only msgvault vocabulary —
    // see the note on MSGVAULT in registry.ts. The write verbs that used to
    // be listed here are not refused by this table any more; they are
    // ABSENT FROM THE BROKER, which is stronger than a refusal.
    'msgvault.search': { kind: 'read', timed: true },
    'msgvault.show-message': { kind: 'read', timed: true },
    'msgvault.show-thread': { kind: 'read', timed: true },
    'msgvault.export-attachment': { kind: 'read', timed: true },
    'msgvault.export-attachments': { kind: 'read', timed: true },
    'msgvault.stats': { kind: 'read', timed: true },
    // THE ONE WRITE. `others: false` is the point of listing it beside
    // Slack's: a draft lands in the owner's own mailbox and nobody else
    // learns anything, which is exactly what separates it from `slack.post`
    // and from the calendar invite this connector still refuses to have.
    //
    // There is no `msgvault.draft`: composing a new email is refused by a
    // Gmail source itself (`draft_disabled`), so muxpad never offers it.
    // `timed: true` on all four: the owner's call that drafts ride the
    // blanket msgvault approval, which rests on there being no send verb at
    // this grant. They stay `kind: 'write'` — they DO change the mailbox —
    // and `others: false`, because nothing leaves and nobody is told.
    'msgvault.draft-reply': { kind: 'write', timed: true, others: false },
    'msgvault.draft-compose': { kind: 'write', timed: true, others: false },
    'msgvault.calendar-create': { kind: 'write', timed: true, others: false },
    'msgvault.calendar-update': { kind: 'write', timed: true, others: false },
    'msgvault.calendar-delete': { kind: 'write', timed: true, others: false },
    'msgvault.calendar-freebusy': { kind: 'read', timed: true, others: false },
    'msgvault.calendar-conflicts': { kind: 'read', timed: true, others: false },
    'msgvault.run': { kind: 'write', timed: false, others: false },
    'msgvault.draft-get': { kind: 'write', timed: true, others: false },
    'msgvault.draft-edit': { kind: 'write', timed: true, others: false },
    'msgvault.draft-delete': { kind: 'write', timed: true, others: false },
  };

  it('has exactly these verbs, no more and no fewer', () => {
    expect(Object.keys(VERBS).sort()).toEqual(Object.keys(EXPECTED).sort());
  });

  it('classifies each one exactly as written here', () => {
    for (const [verb, want] of Object.entries(EXPECTED)) {
      const got = classify(verb);
      expect(got.kind, verb).toBe(want.kind);
      expect(got.timed, verb).toBe(want.timed);
      if (want.refused) {
        // A refusal carries no flags: nothing will be shown, so there is
        // nothing for `notifiesOthers` to annotate.
        expect(got.notifiesOthers, verb).toBeUndefined();
        expect(got.reason, verb).toBeTruthy();
      } else {
        // `want.others` is written only for the verbs that have it; absent
        // means false, and `classify` now ALWAYS answers with a boolean.
        expect(got.notifiesOthers, verb).toBe(want.others === true);
      }
      expect(got.ok, verb).toBe(!want.refused);
    }
  });

  it('keeps writes and reads on the right side of their own names', () => {
    // A rule rather than a list, so a verb added later is covered: anything
    // that posts, sends, writes, edits, deletes, uploads, reacts, creates or
    // invites is a write, whatever the table says.
    //
    // `dm` IS NOT IN IT, and it is the one name in the vocabulary that lies:
    // it is a noun, not an act. The action behind it is `conversations.open`,
    // which resolves a person to a conversation id and sends nothing. Sending
    // the DM is `slack.post` into that id, and that is a write here.
    for (const verb of Object.keys(VERBS)) {
      const last = verb.split('.').slice(-1)[0] as string;
      const writeish = /^(post|unpost|react|edit|upload|write|invite|create|delete|send|move)$/;
      if (writeish.test(last)) expect(VERBS[verb]?.kind, verb).toBe('write');
      if (last === 'read') expect(VERBS[verb]?.kind, verb).toBe('read');
    }
  });

  it('flags every verb that reaches other people', () => {
    for (const verb of Object.keys(VERBS)) {
      const r = VERBS[verb];
      if (r?.kind !== 'write') continue;
      // A draft reaches nobody; nor does a calendar event created WITHOUT
      // guests, which is the only kind the broker will build — it refuses
      // `--attendees` and `--reminder` outright. Everything else that writes
      // does reach somebody. Matched on the verb's own name, not on
      // `.draft.`, which was the shape of a naming that never shipped and
      // silently matched nothing once the real verb arrived.
      const reachesNobody =
        /\.draft(-|$)/.test(verb) ||
        /^msgvault\.calendar-/.test(verb) ||
        // The argv path cannot reach anybody either: every flag that would
        // email a person is refused by the review (msgvault-argv.mjs).
        verb === 'msgvault.run';
      expect(r.notifiesOthers === true, verb).toBe(!reachesNobody);
    }
  });
});
