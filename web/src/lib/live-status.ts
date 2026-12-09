/**
 * Labels for the session line — the quiet strip above the composer.
 *
 * Two of them, and they exist for the same reason: that line is ONE LINE at
 * 320px by construction, so every cell on it has a width budget. A label that
 * is longer than it needs to be does not overflow any more — it truncates the
 * cell beside it.
 */
import { summarizeToolInput } from '@muxpad/shared';

/**
 * Collapsed label for the live cell of the composer status bar.
 *
 * ── IT REPORTS LIVENESS, NOT SUBAGENTS ──────────────────────────────────────
 * This used to take only `agentCount` and return null below one, on the stated
 * reasoning that "parent-turn busy state lives in the transcript Working… row,
 * not here". The consequence, reported: the status bar shows something running
 * ONLY when subagents happen to exist, so an ordinary turn — the common case —
 * left the bar looking idle while the sidebar row for the same pane said
 * `working`.
 *
 * Three surfaces report whether a pane is busy: the sidebar row (from the
 * server's `status`), the transcript's Working… row, and this bar. Two agreed
 * and this one was silent, which reads as a bug rather than as restraint. And
 * the transcript row is not a substitute — it scrolls away with the content,
 * while the bar is fixed and is where the session's state-at-a-glance lives
 * next to its mode, folder and model.
 *
 * So the contract is now the name: null means NOTHING is running. A turn with
 * no subagents is still a turn.
 *
 * ── TWO POPULATIONS, AND THE NUMBER ONLY EVER MEANT ONE ─────────────────────
 * Observed: the cell read `5 agents` while the sidebar showed 2 rows, and the
 * sidebar was right — of five workers spawned, three had finished. The question
 * that came back was "do the 5 agents count some additional primitive that
 * doesn't show up in the sidebar?", and THAT IT HAD TO BE ASKED IS THE BUG.
 *
 * It could be asked because the roster this cell sizes is a UNION of two
 * different things:
 *
 *   CHILD CHATS      panes muxpad spawned. They are rows in the sidebar, they
 *                    have a workspace and a slug, you can navigate to one.
 *   HARNESS SUBAGENTS the Task/Agent fan-out inside a single turn. They are not
 *                    panes, have no row anywhere, and cannot be visited.
 *
 * `agentCount` was `roster.length` — the two added together — and the word
 * "agents" then silently meant whichever mix happened to be running. A reader
 * comparing it against the sidebar is comparing against the child-chat half
 * alone, so any subagent at all makes the two disagree by construction.
 *
 * THE NUMBER IS NOW THE CHILD CHATS, full stop, so it equals the rows the
 * sidebar draws — one predicate (`childIsRunning`), one population, no
 * reconciling to do. Subagents are still reported, because they are real work
 * and the cell exists to say something is running, but they are reported as
 * THEMSELVES in a term of their own. The label can be longer than it was in the
 * mixed case; it can no longer be wrong, and a truncated `2 agents · …` still
 * beats a confident `5 agents`. (The full string rides `title`/`aria-label`.)
 *
 * NOTE f8ce795 is not this fix. It corrected the child-chat half — from "chats
 * that exist" to "chats that work" — and left the union in place, which is why
 * the cell was still over-reporting afterwards.
 *
 * ── AND THEN THE CHILD CHATS LEFT THIS CELL ENTIRELY ────────────────────────
 * "Why do I see this? I already have the top right sub-chat indicator." Both
 * were true at once: the work drawer's button spins while any child chat or
 * background command runs, and this cell said `2 agents` about the same two.
 * Splitting the union stopped the number being WRONG; it did not stop it being
 * SAID TWICE.
 *
 * So the division is by what the other surface cannot show. The drawer button
 * owns the child chats — it is a corner of the screen that is always there, it
 * carries a row you can open for each one, and it is one tap from the detail.
 * Harness subagents have no row ANYWHERE: not in the drawer, not in the
 * sidebar, nowhere to navigate to. This cell is the only place they appear, so
 * it keeps them and gives up the half that was already covered.
 *
 * The consequence is deliberate: with two child chats running and nothing else,
 * this cell now says NOTHING, and the spinning badge says it instead.
 */
export function liveStatusLabel(opts: {
  /** Harness subagents in this turn's roster — the population with no row. */
  subagents?: number;
  turnActive?: boolean;
}): string | null {
  const { subagents = 0, turnActive = false } = opts;
  // Child chats are deliberately absent: the drawer button already spins for
  // them and can be opened onto the row. See the note above.
  if (subagents > 0) return `${subagents} subagent${subagents === 1 ? '' : 's'}`;
  return turnActive ? 'Working…' : null;
}

/**
 * What the TRANSCRIPT's working row says — the dots at the foot of the log.
 *
 * ── IT LIVES HERE SO THE TWO LABELS CANNOT SAY THE SAME THING ──────────────
 * Reported as "this double working indication is a bit annoying": the row above
 * the composer read `Working…` and the row in the log read `Working…`, a
 * hundred pixels apart. They were two ternaries in two files with nothing
 * connecting them, which is the whole reason it happened.
 *
 * They are not redundant surfaces — each answers something the other cannot,
 * and `liveStatusLabel` above already records the division:
 *
 *   THE BAR      is FIXED. It survives scrolling away, it survives text
 *                streaming, and it carries the agent/subagent counts. It is
 *                where "is this pane busy" lives, and it keeps the word.
 *   THIS ROW     is POSITIONAL. It sits where the reply will appear, and it is
 *                the only thing that can name the tool currently running.
 *
 * So this returns the tool and NOTHING ELSE. The animated dots already say
 * "something is coming, here" — that is what dots mean in every chat ever
 * built, and the row carries `aria-label="<assistant> is working"` for anyone
 * not reading them. Repeating the bar's word underneath them adds no fact.
 *
 * THE TOOL NAME IS NOT OPTIONAL, and it is why this is a label rather than a
 * deletion. Bare dots read as "maybe stuck" during a long silent tool call,
 * which is exactly when a reader starts wondering — and the bar has a 180px
 * width budget it cannot spend on `Running some_long_tool_name…`. Naming the
 * oldest unresolved tool is the one thing only this row can do, so it is the
 * only thing it says.
 */
export function workingRowLabel(toolName: string | null | undefined): string | null {
  return toolName ? `Running ${toolName}…` : null;
}

/** How much of the argument the row shows. Long enough for a real command,
 *  short enough that the fold's own count and name are never squeezed off. */
const DETAIL_MAX = 72;

/**
 * WHAT the running tool is working ON — the argument, not the tool's name.
 *
 * `Bash` three times in one row is what this replaces: the fold said
 * `7 actions · Bash ×7` and the live line next to it said `Running Bash…`,
 * so the only word in the row was one nobody needed twice. "The word bash
 * repeats itself a lot, try to think of something more useful."
 *
 * The useful thing is in the call itself. `summarizeToolInput` already picks
 * the one field that identifies a tool call, and every expanded row in the
 * transcript is labelled with it — this is the same fact, one line earlier,
 * while it is still the answer to "what is it doing right now".
 *
 * DESCRIPTION BEATS COMMAND here, which is the one place this differs from
 * the expanded row. A row the reader has opened wants the exact command; a
 * single glanceable line wants the sentence a person can read without
 * parsing — `Run the ChatPane test suite` over
 * `cd /Users/… && pnpm --filter web test -- --run ChatPane 2>&1 | tail -20`.
 * Where there is no description the command is still far better than the
 * tool's name.
 *
 * Null when nothing can be derived, which is when the caller falls back to
 * {@link workingRowLabel} — a silent pane must still say something.
 */
export function workingRowDetail(
  toolName: string | null | undefined,
  input: unknown,
): string | null {
  if (!toolName) return null;
  const o = input && typeof input === 'object' ? (input as Record<string, unknown>) : null;
  const pick = (k: string): string | null => {
    const v = o?.[k];
    return typeof v === 'string' && v.trim() ? v.replace(/\s+/g, ' ').trim() : null;
  };
  const raw = pick('description') ?? summarizeToolInput(toolName, input);
  const text = raw.trim();
  if (!text || text.startsWith('{')) return null;
  return text.length > DETAIL_MAX ? `${text.slice(0, DETAIL_MAX - 1)}…` : text;
}

/**
 * Is this child chat RUNNING, right now?
 *
 * ── ONE QUESTION, ONE ANSWER, AND IT IS THE SIDEBAR'S ──────────────────────
 * Three surfaces reported on the same four children of `muxpad` and gave three
 * answers. Measured against the database:
 *
 *   child           retired_at   the bar   sidebar   pane status
 *   status-line     NULL         busy      spinner   working
 *   artifact-urls   NULL         busy      —         idle
 *   xws-build       NULL         busy      —         DEAD
 *   new-chat-fix    NULL         busy      —         idle
 *
 * The bar said four. One was running. It had been counting every child with
 * `retired_at IS NULL`, and RETIREMENT IS A LIFECYCLE FACT — "has this chat left
 * the live list" — not a liveness one. A worker that finished its turn and is
 * waiting is unretired; a worker whose runner died is unretired. `xws-build` was
 * literally dead while the bar advertised it as an agent at work.
 *
 * The pane's `status` is the only field that answers "is this working": for a
 * runner-owned pane it is the runner's own registry, which is why the sidebar
 * spins on it. So it is the source here too, and the bar now reads what the
 * sidebar reads.
 *
 * WHY `blocked` IS NOT RUNNING. It means the child stopped to ask YOU something
 * — the opposite of working, and the sidebar draws it as a dot rather than a
 * spinner for exactly that reason. Counting it here would put a spinner and the
 * words "1 agent" on a chat that is waiting on you and will wait forever.
 * `StateChip`'s rule is the definition; ChatPane.liveset.test.tsx derives the
 * expected set by rendering that component rather than restating it, so if the
 * rule ever changes this predicate is forced to follow.
 *
 * WHY AN ABSENT STATUS IS NOT RUNNING. A row from a server too old to report one
 * tells us nothing, and no evidence of running is not evidence of running. The
 * opposite default is precisely what produced four phantom agents.
 */
export function childIsRunning(chat: { status?: string | null | undefined }): boolean {
  return chat.status === 'working';
}

/** The children actually at work — the set behind the number above the composer. */
export function runningChildren<T extends { status?: string | null | undefined }>(
  kids: readonly T[],
): T[] {
  return kids.filter(childIsRunning);
}

/** The families we are willing to rename. Anything else is left alone. */
const CLAUDE_FAMILIES: Record<string, string> = {
  opus: 'Opus',
  sonnet: 'Sonnet',
  haiku: 'Haiku',
  fable: 'Fable',
};

/**
 * Model label for the session line: `claude-opus-5` → `Opus 5`.
 *
 * The line read `Agent · muxpad · claude-opus-5 · 25% · 2 agents` and this was
 * its longest cell — thirteen characters of which the first seven say "Claude"
 * to a reader who is already looking at the Claude logo rendered immediately to
 * its left. The vendor prefix and the release date are the two parts of a model
 * id carrying no information AT THAT SPOT, so they are what comes off.
 *
 * WHAT IT WILL NOT DO. It rewrites recognized `claude-<family>-<version>` ids
 * and nothing else:
 *   · a `displayName` the backend chose ("Opus", "Default") is a human's word,
 *     not an id — inventing a different one would be worse than long;
 *   · another vendor's id (`gpt-5-codex`) is returned verbatim, because we do
 *     not know which of its segments are noise;
 *   · an unfamiliar family (`claude-something-5`) is returned verbatim for the
 *     same reason.
 * The full, exact id is never lost: the session menu lists it under the model
 * row (`chat-model-id`) and the cell's tooltip carries it.
 */
export function sessionModelLabel(model: string): string {
  const parts = model.toLowerCase().split('-');
  if (parts.shift() !== 'claude') return model;
  const family = parts.find((p) => p in CLAUDE_FAMILIES);
  if (!family) return model;
  // Version segments are the bare numbers, minus a trailing release date —
  // `4`,`5` is a version; `20251001` is a build stamp nobody reads off a strip.
  const version = parts.filter((p) => /^\d+$/.test(p) && p.length < 4).join('.');
  const short = version ? `${CLAUDE_FAMILIES[family]} ${version}` : CLAUDE_FAMILIES[family];
  // A prettifier that LENGTHENS the string is the defect this exists to
  // prevent, so the comparison is the contract rather than a comment about it.
  return short && short.length <= model.length ? short : model;
}
