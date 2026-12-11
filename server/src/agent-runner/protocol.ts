// Wire protocol between an agent runner (the `muxpad agent` process living
// inside a pane's pty) and the main server's /ws/agent-runner/:paneId
// endpoint. JSON frames both ways. The runner owns the Claude session; the
// server relays chat clients' sends/stops to it and fans its turn lifecycle
// back out to every open chat view of the pane.

import {
  type AgentMode,
  type AgentQuestion,
  type AgentSessionStatus,
  type SubagentProgress,
  coerceAgentMode,
} from '@muxpad/shared';

export type { AgentMode, AgentQuestion, AgentSessionStatus, SubagentProgress };

/** Narrow an off-the-wire value to an AgentMode, accepting the pre-rename
 *  'do'/'deep' spellings and normalizing them. The value can reach a shell
 *  (`muxpad agent --mode chat` in a startup_cmd), so only the four known
 *  literals may ever pass — everything else returns null and the caller keeps
 *  its current mode.
 *
 *  Legacy tolerance is load-bearing in BOTH directions of a version skew: a
 *  runner started from a startup_cmd an older server wrote sees `--mode do`,
 *  and a server that has been upgraded under a live runner relays a `mode`
 *  frame the runner must not ignore. */
export function parseAgentMode(v: unknown): AgentMode | null {
  return coerceAgentMode(v);
}

/** Which agent CLI/SDK drives a pane's session. The runner declares it in its
 *  hello; the server stores it (AgentSession.assistant) and preserves it in the
 *  self-heal startup_cmd. The allowlist makes the value safe to bake into a
 *  shell command (only these literals can ever appear). */
export type BackendId = 'claude' | 'codex' | 'codex-app' | 'cursor' | 'antigravity';
export const KNOWN_BACKENDS: readonly BackendId[] = [
  'claude',
  'codex',
  'codex-app',
  'cursor',
  'antigravity',
];
export function isBackendId(v: unknown): v is BackendId {
  return typeof v === 'string' && (KNOWN_BACKENDS as readonly string[]).includes(v);
}

/** runner → server */
export type RunnerFrame =
  | {
      t: 'hello';
      /** The provider session id — known up front (minted or resumed). */
      sid: string;
      cwd: string;
      pid: number;
      /** True when a turn is mid-flight (a reconnect during a turn). */
      turnActive: boolean;
      /** Which backend drives this session (absent = legacy runner = claude). */
      backend?: BackendId;
      /**
       * WHICH BUILD THIS RUNNER IS EXECUTING (see server/src/runner-build.ts).
       *
       * Captured once at startup and never recomputed, which is the whole
       * point: a runner keeps the code it was born with across every server
       * restart, and this is the only way the server can tell. Absent = a
       * runner predating the field, which counts as stale.
       */
      build?: string;
    }
  | { t: 'turn-start' }
  | { t: 'stream'; delta: string }
  | {
      /**
       * A `reply` — the agent's actual SPEECH — delivered the moment it exists,
       * for a consumer that has to ACT on it rather than draw it.
       *
       * This is NOT a render path and must never become one. Replies reach an
       * open chat exactly one way: the transcript, tailed by TranscriptReader.
       * That path is authoritative, it survives reload, and it is the only one
       * the chat UI reads — so the chat UI has no branch for this frame kind
       * and therefore cannot double-render it. The separation is structural,
       * not a dedupe rule somebody has to keep correct.
       *
       * It exists because the transcript path cannot serve SPEECH. A reply is
       * only in the transcript once the whole tool_use block has been
       * generated, plus up to one 250 ms poll — so a voice turn could not open
       * its mouth until the agent had finished the entire sentence. Here the
       * text is on the wire the instant the tool runs.
       *
       * `id` is the reply's TRANSCRIPT identity (its tool_use id), which is
       * what `normalizeTranscriptLine` builds the chat event's id from — so a
       * consumer can tie a spoken reply to the bubble that renders for it.
       */
      t: 'speak';
      id: string;
      text: string;
      /** 1-based position within the turn; the contract asks for 2–4. */
      n: number;
    }
  | {
      /**
       * A reply's text as it is being GENERATED, under the same `id` as the
       * `speak` that will follow. Decoded from the tool call's
       * `input_json_delta` chunks (see reply-stream.ts), which the loop used to
       * discard because it filtered the token stream to `text_delta` only.
       *
       * This is what lets speech start mid-reply instead of after it. A
       * consumer that ignores these and waits for `speak` is still correct,
       * just slower — which is the right failure mode for a frame kind whose
       * only job is latency.
       */
      t: 'speak-delta';
      id: string;
      delta: string;
    }
  | {
      /**
       * team-muxpad M7: the SDK session's RUNNING cost total after a result.
       * Cumulative, not per turn — the server takes the delta (team/costs.ts).
       */
      t: 'usage';
      session: string;
      total_usd: number;
    }
  | {
      t: 'turn-done';
      ok: boolean;
      error?: string;
      summary?: string;
      /**
       * Background COMMANDS still running as this turn ends (see
       * background-commands.ts). The turn is over; the work may not be, and the
       * next turn may be started by one of these finishing.
       */
      background?: number;
      /**
       * DID THIS TURN PUT ANYTHING IN THE CHAT? Three states, deliberately.
       *
       *   true       nothing, and nobody typed it — a cron fire that refreshed
       *              a card and stayed quiet, which is the shape muxpad's own
       *              instructions ask a scheduled job to have.
       *   false      it SPOKE: prose, a reply, or a `muxpad say`.
       *   absent     this runner is too old to say. Not the same as `false`,
       *              and the difference is the whole reason the field is a
       *              boolean rather than a flag.
       *
       * `false` was added because a runner is never respawned to deliver a fix
       * (it would kill background subagents and wakeups), so the panes that
       * fire the most crons are the longest-lived — the one place a
       * runner-side fix was most needed was the one place it could not reach.
       * The Investing chat's runner was three weeks old and had never heard of
       * this field, so its hourly card refresher bolded the row every weekday
       * hour. With three states the server can tell "it spoke" from "I cannot
       * tell", and treat a scheduled turn it cannot judge the way muxpad's
       * contract already promises.
       *
       * Absent still means "mark it" for a HUMAN-started turn, which is the
       * old behaviour and the right failure direction there: somebody is
       * waiting on it.
       */
      silent?: boolean;
    }
  /**
   * The background set CHANGED SIZE outside a turn boundary — in practice, the
   * last command finished.
   *
   * It exists so the server has an edge to act on. Without it, a worker whose
   * turn ended with a command still running would have to be retired by a
   * timer anyway (the thing this removes), because nothing would ever say the
   * command had finished: a command that completes without starting a new turn
   * produces no other frame.
   */
  | {
      t: 'background';
      live: number;
      /** The live set, so the chat can LIST what is running rather than only
       *  count it. A command is known by its task id; `toolUseId` is present
       *  only when the SDK told us which Bash call launched it, which is the
       *  one thing that ties it to a line in the transcript. */
      commands?: { taskId: string; toolUseId?: string; description?: string }[];
    }
  | {
      /**
       * A background command ENDED, and how (see background-commands.ts,
       * FinishedCommand). History for the chat, never membership: the
       * `background` level frame alone says what is running.
       */
      t: 'background-done';
      command: {
        taskId: string;
        toolUseId?: string;
        description?: string;
        status: string;
        summary?: string;
        durationMs?: number;
        endedAt: number;
      };
    }
  | {
      /**
       * The answer to a `task-output` frame: the END of one background
       * command's output, read from the SDK (`getTaskOutput`, the same tail the
       * terminal's /tasks view reads — at most the last 8 KiB).
       *
       * muxpad does not run these commands and never held their stdout; the
       * SDK does, and this is the read-only window it offers onto it. So the
       * chat polls while somebody is looking and the command is live, and asks
       * once more after it ends. `error` instead of output when the SDK refused
       * (an id that is not a shell task of this session, a backend without the
       * call, a runner whose session is gone).
       */
      t: 'task-output';
      taskId: string;
      output?: string;
      totalBytes?: number;
      truncated?: boolean;
      error?: string;
    }
  | {
      /** The session is blocked on the user: render these as tappable chips. */
      t: 'question';
      qid: string;
      questions: AgentQuestion[];
    }
  | {
      /** The question was resolved (answered, or the turn ended) — dismiss it. */
      t: 'question-done';
      qid: string;
    }
  | {
      /**
       * The agent DELIBERATELY reaching the user's devices — the `notify` tool.
       *
       * Every other push muxpad sends is a heuristic firing on the agent's
       * behalf: a BEL, or a turn that ended more than two minutes after the
       * user last typed. Those cannot tell a five-second turn carrying
       * something urgent from a ten-minute turn carrying nothing. This frame is
       * the agent saying which one it is, mid-turn if need be.
       *
       * The runner is a separate process and cannot reach the PushService, so
       * the tool's whole mechanism is this frame plus the `notify-result` that
       * comes back: the server owns the rate limit, the presence check and
       * whether any device is subscribed at all, and reports which of those
       * happened so the tool can tell the MODEL rather than lie to it.
       */
      t: 'notify';
      /** Correlates the `notify-result` that answers this frame. */
      nid: string;
      /** The push BODY — what the user reads on the lock screen. */
      text: string;
    }
  /**
   * The worker STATES ITS RESULT, rather than muxpad inferring one.
   *
   * Everything a sub-chat has ever reported to its parent has been muxpad
   * reading its transcript afterwards and asking a model to summarise it —
   * which costs a model call per finished worker, races a 30-second timeout,
   * and can decide there is nothing to say about work that plainly said
   * something. This frame is the worker's own sentence, and it is final: the
   * generator is not consulted for a round that has one.
   *
   * It does NOT end the turn or retire anything. A worker may call it and keep
   * working; the LAST statement before the round closes is the one delivered,
   * because a worker that learns something after reporting should correct
   * itself rather than be held to its first answer.
   */
  | { t: 'report'; text: string }
  | {
      /**
       * ASK FOR AN ATTACHMENT'S BYTES. A message names an attachment by the
       * SERVER's absolute path (the composer appends it), and a runner on
       * another machine has no such file. It asks over this socket — the one
       * link already proven both ways — rather than dialling the server, and
       * only for what a message actually references.
       *
       * Answered by `attachment-data` or `attachment-missing` carrying the
       * same `id`. A server too old to know this frame ignores it; the runner
       * times out and tells the agent the file could not be loaded.
       */
      t: 'attachment';
      id: string;
      /** Bare filename in the server's attachments dir. Untrusted on arrival. */
      name: string;
    }
  | { t: 'subagent'; progress: SubagentProgress }
  | {
      /**
       * A short conversation title the runner generated after the first turn
       * (SDK sessions never get the CLI's ai-title transcript records, so the
       * runner titles itself). The server applies it to the pane/tab name —
       * user renames always win over it.
       */
      t: 'title';
      title: string;
    }
  | ({
      /**
       * Session status for the chat header (shape shared with the web client
       * via @muxpad/shared — see AgentSessionStatus). `models` rides only the
       * frames where the list was (re)fetched; the server merges frames so a
       * reconnect hello still carries the last known list.
       */
      t: 'status';
    } & AgentSessionStatus)
  | {
      /** The session died and the runner is exiting (claude crash, fatal error). */
      t: 'fatal';
      error: string;
    };

/**
 * What became of a `notify` — the server's answer, and the text the tool turns
 * into its tool RESULT. Every value is a thing the model should know:
 *
 *   sent          on its way to every subscribed device.
 *   held-active   the user is at a device right now (Presence), so the in-app
 *                 UI already shows this and a buzz would be noise.
 *   no-devices    nothing has ever subscribed to push here — no VAPID pairing,
 *                 no PWA installed. A no-op, not a failure.
 *   rate-limited  this pane already notified within the minimum gap.
 *   unavailable   this server has no push wired up at all (tests, a headless
 *                 deployment), or the request was malformed.
 */
export type NotifyStatus =
  | 'sent'
  | 'held-active'
  /** The pane is a sub-chat and the push was not explicitly asked for — see
   *  the gate in push.ts. Only reachable for automatic pushes, so the `notify`
   *  tool never sees it. */
  | 'held-subchat'
  | 'no-devices'
  | 'rate-limited'
  | 'unavailable';

/** server → runner */
export type ServerFrame =
  | { t: 'send'; text: string }
  /** The answer to an `attachment` frame: the whole file, base64. */
  | { t: 'attachment-data'; id: string; name: string; b64: string }
  /** …or why it is not coming (bad name, not found, too large). */
  | { t: 'attachment-missing'; id: string; name: string; reason: string }
  | {
      /** What became of the `notify` frame carrying `nid`. */
      t: 'notify-result';
      nid: string;
      status: NotifyStatus;
    }
  | { t: 'stop' }
  | { t: 'set-model'; model: string }
  /** Read the tail of one background command's output — see the runner
   *  frame of the same name. Read-only, no model turn. */
  | { t: 'task-output'; taskId: string }
  | {
      /** Run a session-management slash command (queued like a user turn). */
      t: 'slash';
      cmd: 'compact' | 'clear';
      /** `/compact` only: what the summary must keep. muxpad never compacts on
       *  its own, so this always rides a press — and the press is worth
       *  spending on instructions, because the default summary of a long
       *  thread is a paragraph where the details were. */
      args?: string;
    }
  | {
      /** The user's answer to a `question` frame. One entry per question, in order. */
      t: 'answer';
      qid: string;
      answers: Array<{ question: string; answers: string[] }>;
    }
  | {
      /**
       * The user CLOSED a `question` frame without answering. Not an empty
       * answer and not a Stop: the blocked tool call returns a result that
       * says, in so many words, that the user dismissed it, so the agent can
       * tell "they declined to choose" from "they picked something". A qid
       * already answered (or already dismissed) is ignored — first one wins.
       */
      t: 'dismiss';
      qid: string;
    }
  | {
      /**
       * The pane's agent MODE (⚡ do / 🧠 deep). Sent right after an accepted
       * hello (so a runner that booted from a stale startup_cmd converges on
       * the DB's authoritative value) and on every PATCH /api/panes/:id
       * {mode}. A frame carrying the mode the backend already booted with is
       * a no-op; a genuine change makes the backend prepend a ONE-TIME
       * <muxpad-mode> note to the next user message — no harness lets us
       * re-write a live session's system prompt (see agent-modes.ts).
       */
      t: 'mode';
      mode: AgentMode;
    };

/**
 * WS close code sent to a runner socket displaced by a NEWER runner for the
 * same pane — the displaced process must EXIT, not reconnect (two live
 * processes would trade the registration forever). 4001 is also used
 * elsewhere in the project for unrelated closes (pane kind flips to browser
 * attach sockets); this named constant exists so the runner's exit-on-close
 * coupling is to the displacement CONTRACT, not to a bare number a future
 * path might reuse by accident.
 */
export const CLOSE_RUNNER_DISPLACED = 4001;
/**
 * This pane lives on another machine — stop, do not reconnect.
 *
 * A runner started LOCALLY for a pane whose `node_id` is a remote host is
 * refused by the ownership check, and refusing is right. What was missing is
 * a way to say so: the refusal happened at the HTTP upgrade, so there was no
 * close code, the runner's error path retried every two seconds, and one
 * stray process wrote 180,397 refusal lines over four days while the chat it
 * belonged to silently queued every message.
 *
 * Same lesson as 4001: the loser's correct move is to exit, and it can only
 * take that move if it is told.
 */
export const CLOSE_RUNNER_FOREIGN_PANE = 4002;

export function parseFrame<T>(data: unknown): T | null {
  try {
    return JSON.parse(String(data)) as T;
  } catch {
    return null;
  }
}
