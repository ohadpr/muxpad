import type { ChatEvent } from '@muxpad/shared';
import { describe, expect, it } from 'vitest';
import {
  backgroundCommandRows,
  commandLabel,
  commandStateLabel,
  launchTaskId,
  plainOutput,
} from './background-commands';

const use = (id: string, input: Record<string, unknown>, ts = 1): ChatEvent => ({
  kind: 'tool_use',
  id: `u-${id}`,
  ts,
  toolUseId: id,
  name: 'Bash',
  input,
});
const result = (id: string, text: string): ChatEvent => ({
  kind: 'tool_result',
  id: `r-${id}`,
  ts: 2,
  toolUseId: id,
  ok: true,
  text,
});

describe('the launch ack names the task', () => {
  it('reads both phrasings the SDK uses, and the output path as a fallback', () => {
    // Asked for, and moved there by the harness after a timeout — the second
    // is the command nobody chose to background, and it most needs a row.
    expect(
      launchTaskId(
        'Command running in background with ID: brzhqxb5k. Output is being written to: …',
      ),
    ).toBe('brzhqxb5k');
    expect(
      launchTaskId(
        'Command did not complete within its 120s timeout and was moved to the background (ID: bzwzr6o7w). Output …',
      ),
    ).toBe('bzwzr6o7w');
    expect(launchTaskId('see /private/tmp/x/tasks/abc123.output for more')).toBe('abc123');
    expect(launchTaskId('total 0')).toBeNull();
  });
});

describe('rows: the level decides running, the transcript says what it is', () => {
  const events = [
    use('t1', { command: 'pnpm test', description: 'Run the suite', run_in_background: true }, 10),
    result('t1', 'Command running in background with ID: b1. Output is being written to: …'),
    use('t2', { command: 'sleep 999' }, 20),
    result(
      't2',
      'Command did not complete within its 120s timeout and was moved to the background (ID: b2).',
    ),
    use('t3', { command: 'ls' }, 30),
    result('t3', 'a\nb'),
  ];

  it('joins a live command to its Bash call — text and description', () => {
    const rows = backgroundCommandRows(events, [{ taskId: 'b1' }], []);
    expect(rows[0]).toMatchObject({
      taskId: 'b1',
      toolUseId: 't1',
      command: 'pnpm test',
      description: 'Run the suite',
      state: 'running',
    });
  });

  it('only the level makes a row RUNNING — a launch alone does not', () => {
    // No decay and no inference: absent from the level is not running.
    const rows = backgroundCommandRows(events, [], []);
    expect(rows.every((r) => r.state !== 'running')).toBe(true);
    // Both backgrounded launches are still on the record; the foreground `ls` is not.
    expect(rows.map((r) => r.taskId).sort()).toEqual(['b1', 'b2']);
  });

  it('says how it ended when the runner told us, and nothing it does not know', () => {
    const rows = backgroundCommandRows(
      events,
      [],
      [
        {
          taskId: 'b2',
          status: 'failed',
          summary: 'Background command "x" failed (exit code 2)',
          endedAt: 99,
        },
      ],
    );
    const b2 = rows.find((r) => r.taskId === 'b2');
    expect(b2?.state).toBe('ended');
    expect(b2?.command).toBe('sleep 999');
    expect(b2 && commandStateLabel(b2)).toBe('failed · exit 2');
    const b1 = rows.find((r) => r.taskId === 'b1');
    expect(b1?.state).toBe('gone');
    expect(b1 && commandStateLabel(b1)).toBe('not running');
  });

  it('still lists a live command whose launch is outside the loaded history', () => {
    const rows = backgroundCommandRows([], [{ taskId: 'zz', description: 'Watch the logs' }], []);
    expect(rows).toHaveLength(1);
    expect(rows[0] && commandLabel(rows[0])).toBe('Watch the logs');
  });

  it('running first, then the most recent ending first', () => {
    const rows = backgroundCommandRows(
      events,
      [{ taskId: 'b2' }],
      [{ taskId: 'b1', status: 'completed', endedAt: 500 }],
    );
    expect(rows.map((r) => r.state)).toEqual(['running', 'ended']);
  });
});

describe('output is text, not a terminal', () => {
  it('strips escape sequences and bare carriage returns', () => {
    expect(plainOutput('\u001b[32mok\u001b[0m\r50%\r100%\n')).toBe('ok\n50%\n100%\n');
  });
});
