import type { ChatEvent } from '@muxpad/shared';

/**
 * A CHAT'S BACKGROUND COMMANDS, as rows for the work drawer.
 *
 * ── MUXPAD DOES NOT RUN THESE ─────────────────────────────────────────────
 * A background command is a Bash call the MODEL backgrounded; the Claude SDK
 * runs it and owns its stdout. muxpad is told three things, by three roads,
 * and this file is where they meet:
 *
 *   · WHAT IS RUNNING — the runner's `background` frame, a LEVEL set replaced
 *     wholesale (server/src/agent-runner/background-commands.ts). It is the
 *     only authority on "running", here as everywhere. No timer, no decay: a
 *     command the level still names is running, however quiet it has been.
 *   · WHAT IT IS — the Bash `tool_use` in this chat's own transcript, joined
 *     on `toolUseId`. That carries the command text and its description.
 *   · HOW IT ENDED — the runner's `background-done` frame (the SDK's
 *     `task_notification`: status and an exit-code summary). History only.
 *
 * Output is a fourth road, read on demand (see ChatDrawer), and is not here.
 */

/** One entry of the level set, as the server relays it. */
export interface LiveCommand {
  taskId: string;
  toolUseId?: string;
  description?: string;
}

/** One `background-done` record. */
export interface EndedCommand {
  taskId: string;
  toolUseId?: string;
  description?: string;
  status: string;
  summary?: string;
  durationMs?: number;
  endedAt: number;
}

export interface BackgroundCommandRow {
  /** Stable React key: the task id when known, else the launching tool_use. */
  key: string;
  taskId?: string;
  toolUseId?: string;
  /** The shell text, from the transcript's tool_use. */
  command?: string;
  /** A one-line name: the Bash `description`, or the SDK's own. */
  description?: string;
  /**
   * running  — the level set names it. The only way to be running.
   * ended    — not in the level set, and we have the SDK's word on how it ended.
   * gone     — not in the level set and no end record (it ended before this
   *            server heard of it, or its runner was replaced). Not running is
   *            all that can honestly be said.
   */
  state: 'running' | 'ended' | 'gone';
  /** `completed` / `failed` / `stopped`, for an `ended` row. */
  status?: string;
  summary?: string;
  /** When it was launched (the tool_use's timestamp), if the transcript has it. */
  startedAt?: number | null;
  endedAt?: number;
}

/**
 * The SDK's launch acknowledgement names the task id two ways, depending on
 * whether the model asked for the background or the harness moved a command
 * there after its timeout:
 *
 *   Command running in background with ID: brzhqxb5k. Output is being written to: …
 *   Command did not complete within its 120s timeout and was moved to the background (ID: bzwzr6o7w). …
 *
 * The output path (`…/tasks/<id>.output`) is the fallback for any phrasing
 * neither pattern covers.
 */
const TASK_ID_RES = [
  /background with ID: ([\w-]+)/,
  /moved to the background \(ID: ([\w-]+)\)/,
  /\/tasks\/([\w-]+)\.output\b/,
];

export function launchTaskId(resultText: string | undefined): string | null {
  if (!resultText) return null;
  for (const re of TASK_ID_RES) {
    const m = re.exec(resultText);
    if (m?.[1]) return m[1];
  }
  return null;
}

function bashInput(input: unknown): { command?: string; description?: string; bg: boolean } {
  const i = (input ?? {}) as {
    command?: unknown;
    description?: unknown;
    run_in_background?: unknown;
  };
  return {
    ...(typeof i.command === 'string' ? { command: i.command } : {}),
    ...(typeof i.description === 'string' && i.description ? { description: i.description } : {}),
    bg: i.run_in_background === true,
  };
}

/**
 * Running first (launch order), then everything that ended, newest first.
 *
 * A launch counts as a background command when the model asked for it
 * (`run_in_background: true`) OR its result says the harness moved it there —
 * the second is the case nobody chose, and it is the one that most needs a
 * row: a command that was supposed to finish in the turn and did not.
 */
export function backgroundCommandRows(
  events: readonly ChatEvent[],
  live: readonly LiveCommand[],
  ended: readonly EndedCommand[],
): BackgroundCommandRow[] {
  const launches = new Map<
    string,
    { command?: string; description?: string; bg: boolean; ts: number | null; taskId?: string }
  >();
  for (const e of events) {
    if (e.kind === 'tool_use' && e.name === 'Bash') {
      const b = bashInput(e.input);
      launches.set(e.toolUseId, { ...b, ts: e.ts ?? null });
    } else if (e.kind === 'tool_result') {
      const l = launches.get(e.toolUseId);
      if (!l) continue;
      const id = launchTaskId(e.text);
      if (id) {
        l.taskId = id;
        l.bg = true;
      }
    }
  }
  const byTask = new Map<string, string>(); // taskId → toolUseId
  for (const [tu, l] of launches) if (l.taskId) byTask.set(l.taskId, tu);

  const rows: BackgroundCommandRow[] = [];
  const seen = new Set<string>(); // toolUseIds and taskIds already drawn

  const launchFor = (taskId: string, toolUseId?: string) => {
    const tu = toolUseId ?? byTask.get(taskId);
    return { tu, l: tu ? launches.get(tu) : undefined };
  };

  for (const c of live) {
    const { tu, l } = launchFor(c.taskId, c.toolUseId);
    const description = l?.description ?? c.description;
    rows.push({
      key: c.taskId,
      taskId: c.taskId,
      ...(tu ? { toolUseId: tu } : {}),
      ...(l?.command ? { command: l.command } : {}),
      ...(description ? { description } : {}),
      state: 'running',
      ...(l ? { startedAt: l.ts } : {}),
    });
    seen.add(c.taskId);
    if (tu) seen.add(tu);
  }

  const finished: BackgroundCommandRow[] = [];
  for (const c of ended) {
    if (seen.has(c.taskId)) continue;
    const { tu, l } = launchFor(c.taskId, c.toolUseId);
    const description = l?.description ?? c.description;
    finished.push({
      key: c.taskId,
      taskId: c.taskId,
      ...(tu ? { toolUseId: tu } : {}),
      ...(l?.command ? { command: l.command } : {}),
      ...(description ? { description } : {}),
      state: 'ended',
      status: c.status,
      ...(c.summary ? { summary: c.summary } : {}),
      ...(l ? { startedAt: l.ts } : {}),
      endedAt: c.endedAt,
    });
    seen.add(c.taskId);
    if (tu) seen.add(tu);
  }

  for (const [tu, l] of launches) {
    if (!l.bg || seen.has(tu) || (l.taskId && seen.has(l.taskId))) continue;
    finished.push({
      key: l.taskId ?? tu,
      ...(l.taskId ? { taskId: l.taskId } : {}),
      toolUseId: tu,
      ...(l.command ? { command: l.command } : {}),
      ...(l.description ? { description: l.description } : {}),
      state: 'gone',
      startedAt: l.ts,
    });
  }

  const when = (r: BackgroundCommandRow) => r.endedAt ?? r.startedAt ?? 0;
  finished.sort((a, b) => when(b) - when(a));
  return [...rows, ...finished];
}

/** The SDK hands output back verbatim, escape sequences included. A drawer is
 *  not a terminal: strip CSI/OSC sequences and stray carriage returns. */
export function plainOutput(s: string): string {
  return (
    s
      // biome-ignore lint/suspicious/noControlCharactersInRegex: matching terminal escapes is the point
      .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '')
      // biome-ignore lint/suspicious/noControlCharactersInRegex: matching terminal escapes is the point
      .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
      // biome-ignore lint/suspicious/noControlCharactersInRegex: matching terminal escapes is the point
      .replace(/\u001b[@-Z\\-_]/g, '')
      .replace(/\r(?!\n)/g, '\n')
  );
}

/** The row's name: what it was for, else the command's first line. */
export function commandLabel(r: BackgroundCommandRow): string {
  if (r.description) return r.description;
  if (r.command) return r.command.split('\n')[0] ?? r.command;
  return r.taskId ? `task ${r.taskId}` : 'background command';
}

/** The word in the row's status channel. */
export function commandStateLabel(r: BackgroundCommandRow): string {
  if (r.state === 'running') return 'running';
  if (r.state === 'gone') return 'not running';
  const code = r.summary ? /exit code (\d+)/.exec(r.summary)?.[1] : undefined;
  if (r.status === 'completed') return code && code !== '0' ? `exit ${code}` : 'done';
  if (r.status === 'failed') return code ? `failed · exit ${code}` : 'failed';
  if (r.status === 'stopped' || r.status === 'killed') return 'stopped';
  return r.status ?? 'ended';
}
