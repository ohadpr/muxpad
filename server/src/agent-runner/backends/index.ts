// Backend dispatch. The harness parses `--backend <id>` and calls this to
// construct the matching AgentBackend; everything downstream speaks the
// provider-neutral interface.
//
// ── EACH BACKEND IS LOADED ONLY WHEN IT IS THE ONE ASKED FOR ──────────────
// A runner hosts exactly one backend for its whole life, and the Claude one
// statically imports `@anthropic-ai/claude-agent-sdk`: importing it alone takes
// a bare Node 24 process from ~43 MB to ~72 MB RSS (~63 ms, 5-run median). With
// static imports every codex, cursor and antigravity runner paid that cost at
// boot for nothing. Measured (5-run medians, Node v24.13.1, dist import +
// createBackend):
//   · codex:       128 ms → 55 ms, 89 MB → 65 MB RSS (−24 MB)
//   · cursor:      114 ms → 44 ms, 89 MB → 65 MB RSS (−24 MB)
//   · antigravity:  93 ms → 45 ms, 89 MB → 65 MB RSS (−24 MB)
//   · claude:     ~107 ms, ~92 MB RSS (loads the same modules as before)
// A fresh non-Claude session still dynamic-imports the SDK once inside
// `accountCompletion` after turn 1 to self-title; resumed sessions never do.
import type { BackendId } from '../protocol.js';
import type { AgentBackend, BackendOptions, RunnerHost } from './types.js';

/** Wrap dynamic-import failures with the backend name so a missing SDK or broken
 *  build surfaces a usable error in the pane and agent log rather than a bare
 *  module-resolution stack trace, while keeping the original error as `cause`. */
async function loadBackendModule<T>(id: BackendId, load: () => Promise<T>): Promise<T> {
  try {
    return await load();
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`failed to load "${id}" backend: ${detail}`, { cause: err });
  }
}

export async function createBackend(
  id: BackendId,
  host: RunnerHost,
  opts: BackendOptions,
): Promise<AgentBackend> {
  switch (id) {
    case 'claude':
      return (await loadBackendModule(id, () => import('./claude.js'))).createClaudeBackend(
        host,
        opts,
      );
    case 'codex':
      return (await loadBackendModule(id, () => import('./codex.js'))).createCodexBackend(
        host,
        opts,
      );
    case 'codex-app':
      return (await loadBackendModule(id, () => import('./codex-app.js'))).createCodexAppBackend(
        host,
        opts,
      );
    case 'cursor':
      return (await loadBackendModule(id, () => import('./cursor.js'))).createCursorBackend(
        host,
        opts,
      );
    case 'antigravity':
      return (
        await loadBackendModule(id, () => import('./antigravity.js'))
      ).createAntigravityBackend(host, opts);
    default:
      throw new Error(`unknown backend: ${id}`);
  }
}
