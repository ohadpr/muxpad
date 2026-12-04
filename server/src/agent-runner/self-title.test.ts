import { describe, expect, it, vi } from 'vitest';
import { cleanTitle, createSelfTitler } from './self-title.js';

const ev = (kind: 'user' | 'assistant', text: string) =>
  ({ kind, id: text, ts: 0, text }) as Parameters<
    ReturnType<typeof createSelfTitler>['observe']
  >[0];

describe('createSelfTitler', () => {
  it('titles a fresh session once, from its opening exchange', async () => {
    const emit = vi.fn();
    const complete = vi.fn(async () => 'Deploy checklist review');
    const t = createSelfTitler({
      fresh: true,
      emit,
      log: () => {},
      complete,
      writeTerminalTitle: () => {},
    });
    t.observe(ev('user', 'check the deploy'));
    t.observe(ev('assistant', 'All green.'));
    await t.turnDone(true);
    t.observe(ev('user', 'second message'));
    await t.turnDone(true);
    expect(complete).toHaveBeenCalledTimes(1);
    expect(complete).toHaveBeenCalledWith('check the deploy', 'All green.\n');
    expect(emit).toHaveBeenCalledWith({ t: 'title', title: 'Deploy checklist review' });
  });

  it('never titles a resumed session', async () => {
    const complete = vi.fn(async () => 'x');
    const t = createSelfTitler({ fresh: false, emit: vi.fn(), log: () => {}, complete });
    t.observe(ev('user', 'hi'));
    await t.turnDone(true);
    expect(complete).not.toHaveBeenCalled();
  });

  it('waits for a successful turn, and survives a failed completion', async () => {
    const emit = vi.fn();
    const complete = vi.fn(async () => {
      throw new Error('All Claude accounts are unavailable');
    });
    const t = createSelfTitler({ fresh: true, emit, log: () => {}, complete });
    t.observe(ev('user', 'hi'));
    await t.turnDone(false);
    expect(complete).not.toHaveBeenCalled();
    await t.turnDone(true);
    expect(complete).toHaveBeenCalledTimes(1);
    expect(emit).not.toHaveBeenCalled();
  });

  it('cleans quotes and trailing punctuation', () => {
    expect(cleanTitle(' "Fix   the login." ')).toBe('Fix the login');
  });
});
