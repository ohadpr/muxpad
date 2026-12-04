// Self-titling for a FRESH agent session, shared by every backend.
//
// The server names a chat's pane and tab from a `title` frame (ws.ts
// applyAiTitle, which never overrides a user rename). Only the Claude runner
// used to send one, so every Codex, Cursor and Antigravity chat stayed
// "New chat" forever. This is the one generator they all use now: after the
// first completed turn of a fresh session, ask a cheap model for a 3–6 word
// title from the opening exchange.
//
// NOTE ON LAZY SDK LOADING: `accountCompletion` dynamic-imports
// `@anthropic-ai/claude-agent-sdk` only when called, so importing this module
// from non-Claude backends adds zero Claude SDK startup cost; a resumed
// session (`fresh: false`) never triggers that import at all.
import type { ChatEvent } from '@muxpad/shared';
import { accountCompletion } from '../claude-accounts/completion.js';
import { dim } from './ansi.js';
import type { RunnerFrame } from './protocol.js';

/** Ask haiku for a title. Returns the cleaned title, or '' when it gave none. */
export async function completeTitle(userText: string, assistantText: string): Promise<string> {
  const abort = new AbortController();
  const timeout = setTimeout(() => abort.abort(), 60_000);
  try {
    const prompt = `Generate a concise 3–6 word title for this conversation, in its language. Reply with ONLY the title — no quotes, no trailing punctuation.\n\nUser: ${userText.slice(0, 500)}\n\nAssistant: ${assistantText.slice(0, 500)}`;
    const one = accountCompletion({
      prompt,
      options: {
        model: 'haiku',
        maxTurns: 1,
        // Bare completion: no user/project settings, no MCP, no tools.
        settingSources: [],
        allowedTools: [],
        abortController: abort,
      },
    });
    let title = '';
    for await (const m of one) {
      if (m.type === 'result' && m.subtype === 'success') title = m.result;
    }
    return cleanTitle(title);
  } finally {
    clearTimeout(timeout);
  }
}

export function cleanTitle(raw: string): string {
  return raw
    .trim()
    .replace(/^["'“”]+|["'“”.]+$/g, '')
    .replace(/\s+/g, ' ')
    .slice(0, 60)
    .trim();
}

/**
 * Watches a backend's transcript events and titles the session once.
 *
 * Feed it every event the backend logs (`observe`) and every turn end
 * (`turnDone`). A resumed session (`fresh: false`) is never titled — it keeps
 * whatever name its pane already carries.
 */
export function createSelfTitler(deps: {
  fresh: boolean;
  emit: (frame: RunnerFrame) => void;
  log: (line: string) => void;
  /** Test seam; production asks haiku. */
  complete?: (userText: string, assistantText: string) => Promise<string>;
  /** Sets the terminal title of the runner's pane. */
  writeTerminalTitle?: (title: string) => void;
}) {
  const complete = deps.complete ?? completeTitle;
  const writeTerminalTitle =
    deps.writeTerminalTitle ?? ((t: string) => process.stdout.write(`\x1b]0;✳ ${t}\x07`));
  let done = !deps.fresh;
  let userText: string | null = null;
  let assistantText = '';
  return {
    observe(event: ChatEvent): void {
      if (done) return;
      if (event.kind === 'user' && userText === null && event.text.trim()) userText = event.text;
      else if (event.kind === 'assistant' && userText !== null && assistantText.length < 500)
        assistantText += `${event.text}\n`;
    },
    /** Resolves when the attempt (if any) has finished — tests await it. */
    async turnDone(ok: boolean): Promise<void> {
      if (done || !ok || !userText) return;
      done = true;
      try {
        const title = await complete(userText, assistantText);
        if (!title) return;
        deps.log(dim(`titled: ${title}`));
        deps.emit({ t: 'title', title });
        writeTerminalTitle(title);
      } catch (e) {
        deps.log(dim(`title generation failed: ${e instanceof Error ? e.message : String(e)}`));
      }
    },
  };
}
