// End-to-end tests of context-overflow recovery through the real Claude backend loop.
//
// `context-heal.test.ts` tests the pure decision function in isolation. That
// passed while `claude.ts` wiped `currentTurnText = null` 134 lines ABOVE the
// `contextHeal(...)` call, so `pending` was always `null`:
//   1. A user message that failed with `Prompt is too long` compacted the chat
//      and NEVER retried the user's message (despite telling the user it was
//      retrying).
//   2. A `/compact` turn that itself failed with `Prompt is too long` bypassed
//      `input.pending?.startsWith('/')` ("the loop this cannot be") and queued a
//      second `/compact`.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('@anthropic-ai/claude-agent-sdk', () => import('../test-helpers/fakeAgentSdk.js'));
import { fakeSession, resetFakeAgentSdk } from '../test-helpers/fakeAgentSdk.js';
import { createClaudeBackend } from './backends/claude.js';
import type { AgentBackend } from './backends/types.js';
import type { RunnerFrame } from './protocol.js';

let dir: string;
let backend: AgentBackend;
let run: Promise<void>;
let frames: RunnerFrame[];
const sid = '22222222-3333-4444-5555-666666666666';

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'muxpad-ctxheal-'));
  const cfg = join(dir, 'claude');
  mkdirSync(join(cfg, 'projects/project'), { recursive: true });
  writeFileSync(join(cfg, 'projects/project', `${sid}.jsonl`), '{"type":"user"}\n');
  vi.stubEnv('MUXPAD_DATA_DIR', dir);
  vi.stubEnv('CLAUDE_CONFIG_DIR', cfg);
  frames = [];
  backend = createClaudeBackend(
    {
      paneId: 'pane-ctx',
      apiUrl: '',
      emit: (f) => frames.push(f),
      log: () => {},
      connected: () => false,
    },
    { requestedSid: sid, requestedModel: 'opus', mode: 'agent' },
  );
  run = backend.start();
});

afterEach(async () => {
  backend.shutdown();
  await run;
  resetFakeAgentSdk();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

async function until(test: () => boolean) {
  const deadline = Date.now() + 2500;
  while (!test()) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 5));
  }
}

const overflowResult = {
  type: 'result',
  subtype: 'error_during_execution',
  errors: ['API Error: 400 {"type":"error","error":{"message":"Prompt is too long"}}'],
  duration_ms: 1,
  total_cost_usd: 0,
};

const okResult = {
  type: 'result',
  subtype: 'success',
  duration_ms: 1,
  total_cost_usd: 0,
};

describe('Claude context-overflow recovery through real backend loop', () => {
  it('compacts AND retries the failed user message behind /compact', async () => {
    const s = fakeSession();
    backend.send('summarize the architecture');
    await until(() => s.promptTexts.length === 1);

    // First send overflows context.
    s.push(overflowResult);
    await s.settle();

    // Backend must queue `/compact ...` first.
    await until(() => s.promptTexts.length === 2);
    expect(s.promptTexts[1]).toMatch(/^\/compact\b/);

    // Compaction succeeds -> backend must now retry the original user message!
    s.push(okResult);
    await s.settle();

    await until(() => s.promptTexts.length === 3);
    expect(s.promptTexts[2]).toBe('summarize the architecture');
  });

  it('gives up instead of looping when /compact itself fails with Prompt is too long', async () => {
    const s = fakeSession();
    backend.slash('compact', 'keep file paths');
    await until(() => s.promptTexts.length === 1);
    expect(s.promptTexts[0]).toMatch(/^\/compact\b/);

    s.push(overflowResult);
    await s.settle();
    await new Promise((r) => setTimeout(r, 30));

    // Must NOT queue a second /compact!
    expect(s.promptTexts).toHaveLength(1);
    const done = frames.find((f) => f.t === 'turn-done') as { ok: boolean; error?: string };
    expect(done?.ok).toBe(false);
    expect(done?.error).toMatch(/could not even be compacted/i);
  });
});
