// DISMISSING A QUESTION — driven through the REAL Claude backend's ask_user
// tool, the way the SDK calls it.
//
// The failure this guards against is a worker blocked for ever: a card the user
// can only escape by answering. Dismissal must (1) unblock the call, (2) say
// it was a dismissal — distinguishable from an answer AND from a Stop — and
// (3) be final: first resolution wins, the other is a no-op.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('@anthropic-ai/claude-agent-sdk', () => import('../test-helpers/fakeAgentSdk.js'));

import { createClaudeBackend } from '../agent-runner/backends/claude.js';
import {
  fakeHook,
  fakeMcpTool,
  fakeSession,
  mcpExtra,
  resetFakeAgentSdk,
} from '../test-helpers/fakeAgentSdk.js';
import { sdk } from '../test-helpers/sdkScript.js';
import { ASK_DISMISSED_TAG, ASK_WITHDRAWN_TAG, askUserResultText } from './ask-outcome.js';
import type { RunnerFrame } from './protocol.js';

let dataDir: string;
beforeAll(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'muxpad-dismiss-'));
  process.env.MUXPAD_DATA_DIR = dataDir;
  return () => rmSync(dataDir, { recursive: true, force: true });
});
afterEach(() => {
  resetFakeAgentSdk();
  process.env.MUXPAD_GATE = undefined;
});

function boot(gate = false) {
  process.env.MUXPAD_GATE = gate ? 'on' : 'off';
  const sent: RunnerFrame[] = [];
  const backend = createClaudeBackend(
    {
      emit: (f) => void sent.push(f),
      log: () => {},
      connected: () => true,
      paneId: 'pane-1',
      apiUrl: 'http://127.0.0.1:1',
    },
    { requestedSid: null, requestedModel: null, mode: 'chat' },
  );
  const session = fakeSession();
  const loop = backend.start().catch(() => {});
  const tick = () => new Promise((r) => setTimeout(r, 10));
  return {
    backend,
    sent,
    session,
    tick,
    ask() {
      let done = false;
      const p = fakeMcpTool('ask_user')
        .handler(
          {
            questions: [
              {
                question: 'Ship it?',
                header: 'Ship',
                options: [{ label: 'Yes' }, { label: 'No' }],
              },
            ],
          } as never,
          mcpExtra('toolu_q'),
        )
        .then((r) => {
          done = true;
          return r.content[0]?.text ?? '';
        });
      return { p, isDone: () => done };
    },
    qid(): string {
      const q = sent.find((f) => f.t === 'question') as { qid: string } | undefined;
      if (!q) throw new Error('no question emitted');
      return q.qid;
    },
    doneCount: () => sent.filter((f) => f.t === 'question-done').length,
    async stop() {
      session.end();
      await tick();
      await loop;
    },
  };
}

describe('dismissing a question', () => {
  it('unblocks the waiting tool call, and says it was dismissed', async () => {
    const fx = boot();
    const q = fx.ask();
    await fx.tick();
    expect(q.isDone()).toBe(false);
    fx.backend.dismiss?.(fx.qid());
    const text = await q.p;
    expect(text.startsWith(ASK_DISMISSED_TAG)).toBe(true);
    expect(text).toMatch(/not treat this as agreement/i);
    // The card is cleared everywhere — the same frame an answer produces.
    expect(fx.doneCount()).toBe(1);
    await fx.stop();
  });

  it('is distinguishable from an answer and from a Stop', async () => {
    // Answered: no tag, the user's choice.
    const answered = askUserResultText({
      kind: 'answered',
      answers: [{ question: 'Ship it?', answers: ['No'] }],
    });
    expect(answered).not.toContain('[ask_user:');
    expect(answered).toContain('→ No');
    // Dismissed vs withdrawn: two different tags.
    const dismissed = askUserResultText({ kind: 'dismissed' });
    const withdrawn = askUserResultText({ kind: 'withdrawn', reason: 'interrupted' });
    expect(dismissed.split('\n')[0]).toBe(ASK_DISMISSED_TAG);
    expect(withdrawn.split('\n')[0]).toBe(ASK_WITHDRAWN_TAG);

    // And through the real backend: a Stop withdraws, it does not "dismiss".
    const fx = boot();
    fx.session.push(sdk.text('working'));
    await fx.session.settle();
    await fx.tick();
    const q = fx.ask();
    await fx.tick();
    fx.backend.stop();
    expect((await q.p).startsWith(ASK_WITHDRAWN_TAG)).toBe(true);
    await fx.stop();
  });

  it('a dismissed question cannot then be answered', async () => {
    const fx = boot();
    const q = fx.ask();
    await fx.tick();
    const qid = fx.qid();
    fx.backend.dismiss?.(qid);
    fx.backend.answer(qid, [{ question: 'Ship it?', answers: ['Yes'] }]);
    const text = await q.p;
    expect(text.startsWith(ASK_DISMISSED_TAG)).toBe(true);
    expect(text).not.toContain('Yes');
    expect(fx.doneCount()).toBe(1);
    await fx.stop();
  });

  it('an answered question cannot then be dismissed', async () => {
    const fx = boot();
    const q = fx.ask();
    await fx.tick();
    const qid = fx.qid();
    fx.backend.answer(qid, [{ question: 'Ship it?', answers: ['Yes'] }]);
    fx.backend.dismiss?.(qid);
    const text = await q.p;
    expect(text).toContain('→ Yes');
    expect(text).not.toContain(ASK_DISMISSED_TAG);
    expect(fx.doneCount()).toBe(1);
    await fx.stop();
  });

  it('a malformed answer leaves the question open rather than faking a dismissal', async () => {
    const fx = boot();
    const q = fx.ask();
    await fx.tick();
    fx.backend.answer(fx.qid(), 'garbage');
    await fx.tick();
    expect(q.isDone()).toBe(false);
    fx.backend.dismiss?.(fx.qid());
    expect((await q.p).startsWith(ASK_DISMISSED_TAG)).toBe(true);
    await fx.stop();
  });

  it('dismissing a reversibility-gate question DENIES — closing the card is not consent', async () => {
    const fx = boot(true);
    fx.session.push(sdk.text('working'));
    await fx.session.settle();
    await fx.tick();
    const pending = fakeHook('PreToolUse')({
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'git push' },
      tool_use_id: 'toolu_gate',
    }) as Promise<{
      hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string };
    }>;
    await fx.tick();
    fx.backend.dismiss?.(fx.qid());
    const d = await pending;
    expect(d.hookSpecificOutput?.permissionDecision).toBe('deny');
    // …and SAYS it was a dismissal, not a refusal: the two used to share
    // "The user declined this action."
    const why = d.hookSpecificOutput?.permissionDecisionReason ?? '';
    expect(why.startsWith(ASK_DISMISSED_TAG)).toBe(true);
    expect(why).not.toMatch(/declined/i);
    await fx.stop();
  });

  it('a gate question withdrawn by Stop says WITHDRAWN — not declined, not dismissed', async () => {
    const fx = boot(true);
    fx.session.push(sdk.text('working'));
    await fx.session.settle();
    await fx.tick();
    const pending = fakeHook('PreToolUse')({
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'git push' },
      tool_use_id: 'toolu_gate',
    }) as Promise<{
      hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string };
    }>;
    await fx.tick();
    fx.backend.stop();
    const d = await pending;
    expect(d.hookSpecificOutput?.permissionDecision).toBe('deny');
    const why = d.hookSpecificOutput?.permissionDecisionReason ?? '';
    expect(why.startsWith(ASK_WITHDRAWN_TAG)).toBe(true);
    expect(why).not.toMatch(/declined|dismissed/i);
    await fx.stop();
  });
});
