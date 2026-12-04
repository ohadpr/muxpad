import { describe, expect, it } from 'vitest';
import { forkCapability } from './chat-fork';

describe('forkCapability', () => {
  it('allows whole-chat and per-message fork for a Claude chat with history', () => {
    expect(forkCapability({ assistant: 'claude', currentSid: 's1', hasMessages: true })).toEqual({
      canFork: true,
      canForkMessage: true,
      unsupported: false,
      reason: null,
    });
  });

  it('allows whole-chat fork only for a Codex chat with history', () => {
    expect(forkCapability({ assistant: 'codex', currentSid: 't1', hasMessages: true })).toEqual({
      canFork: true,
      canForkMessage: false,
      unsupported: false,
      reason: null,
    });
  });

  it('degrades honestly for Cursor and Antigravity, naming the backend and why', () => {
    const cursor = forkCapability({ assistant: 'cursor', currentSid: 'c1', hasMessages: true });
    expect(cursor.canFork).toBe(false);
    expect(cursor.canForkMessage).toBe(false);
    expect(cursor.unsupported).toBe(true);
    expect(cursor.reason).toContain('Cursor');
    expect(cursor.reason).toMatch(/cannot be forked/i);

    const agy = forkCapability({ assistant: 'antigravity', currentSid: 'a1', hasMessages: true });
    expect(agy.canFork).toBe(false);
    expect(agy.canForkMessage).toBe(false);
    expect(agy.unsupported).toBe(true);
    expect(agy.reason).toContain('Antigravity');
    expect(agy.reason).toMatch(/cannot be forked/i);
  });

  it('explains why an empty or remote chat cannot be forked', () => {
    const empty = forkCapability({ assistant: 'claude', currentSid: 's1', hasMessages: false });
    expect(empty.canFork).toBe(false);
    expect(empty.reason).toMatch(/send a message first/i);

    const remote = forkCapability({
      assistant: 'claude',
      currentSid: 's1',
      hasMessages: true,
      remoteHost: 'trayo',
    });
    expect(remote.canFork).toBe(false);
    expect(remote.reason).toContain('trayo');
  });
});
