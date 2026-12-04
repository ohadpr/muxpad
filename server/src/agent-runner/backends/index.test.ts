import { describe, expect, it, vi } from 'vitest';
import { createBackend } from './index.js';
import type { RunnerHost } from './types.js';

// If backends/index.ts statically imports claude.ts (which statically imports
// `@anthropic-ai/claude-agent-sdk`), constructing any non-Claude backend blows
// up here before the test body even runs.
vi.mock('@anthropic-ai/claude-agent-sdk', () => {
  throw new Error('@anthropic-ai/claude-agent-sdk must not be loaded for non-claude backends');
});

const host: RunnerHost = {
  emit: () => {},
  log: () => {},
  connected: () => false,
  paneId: 'pane-1',
  apiUrl: 'http://127.0.0.1:1',
};
const opts = { requestedSid: null, requestedModel: null, mode: 'agent' as const };

describe('createBackend lazy loading', () => {
  it.each(['codex', 'cursor', 'antigravity'] as const)(
    'loads %s without importing @anthropic-ai/claude-agent-sdk',
    async (id) => {
      const backend = await createBackend(id, host, opts);
      expect(backend.id).toBe(id);
    },
  );

  it('surfaces a usable error naming the backend (with cause) when a dynamic import fails', async () => {
    let caught: unknown;
    try {
      await createBackend('claude', host, opts);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(Error);
    const err = caught as Error & { cause?: unknown };
    expect(err.message).toMatch(/^failed to load "claude" backend: .+/);
    expect(err.cause).toBeInstanceOf(Error);
  });
});
