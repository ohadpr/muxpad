/**
 * FORK CAPABILITY — what a chat can fork, and the honest reason when it cannot.
 *
 * A fork copies the conversation transcript on disk into a fresh session id and
 * opens a PEER chat that `--resume`s the copy (`POST /api/agent-sessions/:id/fork`).
 * Unlike the old `btw…` prefill, nothing opens an empty chat pretending to
 * carry context:
 *
 *   · Claude: the whole chat.
 *   · Codex: the whole chat (best-effort rollout copy + muxpad log copy).
 *   · Cursor, Antigravity (and any other backend without a copyable on-disk
 *     session): refused honestly with the reason, never an empty chat.
 *   · Empty chats / remote-host chats: refused honestly with the reason.
 */
import { type AgentBackendId, backendLabel } from './agent-backend';

export interface ForkCapability {
  /** Can fork the whole chat from the composer bar. */
  canFork: boolean;
  /** True when the backend itself cannot be forked (Cursor, Antigravity, …). */
  unsupported: boolean;
  /** Honest one-line explanation when `canFork` is false; null when ready. */
  reason: string | null;
}

const KNOWN_BACKENDS = new Set<string>(['claude', 'codex', 'codex-app', 'cursor', 'antigravity']);

function displayBackend(assistant: string): string {
  return KNOWN_BACKENDS.has(assistant) ? backendLabel(assistant as AgentBackendId) : assistant;
}

export function forkCapability(opts: {
  assistant?: string | null | undefined;
  currentSid?: string | null | undefined;
  hasMessages: boolean;
  remoteHost?: string | null | undefined;
}): ForkCapability {
  if (opts.remoteHost) {
    return {
      canFork: false,
      unsupported: false,
      reason: `This chat runs on ${opts.remoteHost} — fork it on that machine.`,
    };
  }
  const assistant = opts.assistant;
  if (!assistant) {
    return {
      canFork: false,
      unsupported: false,
      reason: 'Waiting for the chat session to connect.',
    };
  }
  if (assistant !== 'claude' && assistant !== 'codex') {
    return {
      canFork: false,
      unsupported: true,
      reason: `${displayBackend(assistant)} chats cannot be forked — only Claude and Codex history can be copied.`,
    };
  }
  if (!opts.currentSid || !opts.hasMessages) {
    return {
      canFork: false,
      unsupported: false,
      reason: 'Nothing to fork yet — send a message first.',
    };
  }
  return {
    canFork: true,
    unsupported: false,
    reason: null,
  };
}
