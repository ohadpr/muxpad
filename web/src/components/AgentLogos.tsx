// Small brand marks for the agent-backend picker / status bar. Claude's
// radial spark, OpenAI's blossom for Codex, Cursor's official geometric mark
// (Simple Icons / cursor.com brand path — not a mouse pointer), and a falling
// apple for Antigravity.
import type { AgentBackendId } from '../lib/agent-backend';

/** Anthropic-style radial spark — brand orange, not theme-ink. */
export function ClaudeLogo({ size = 15 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
      <path
        stroke="#D97757"
        strokeWidth="1.9"
        strokeLinecap="round"
        d="M12 3v7M12 14v7M3 12h7M14 12h7M5.8 5.8l4 4M14.2 14.2l4 4M18.2 5.8l-4 4M9.8 14.2l-4 4"
      />
    </svg>
  );
}

/** OpenAI-style blossom — brand green for Codex. */
export function CodexLogo({ size = 15 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" fill="none">
      <g stroke="#10A37F" strokeWidth="1.7">
        <ellipse cx="12" cy="12" rx="3.4" ry="8" />
        <ellipse cx="12" cy="12" rx="3.4" ry="8" transform="rotate(60 12 12)" />
        <ellipse cx="12" cy="12" rx="3.4" ry="8" transform="rotate(120 12 12)" />
      </g>
    </svg>
  );
}

/** Cursor brand mark — the cut geometric prism from cursor.com / Simple Icons.
 *  Uses currentColor so it reads on light and dark chrome. */
export function CursorLogo({ size = 15 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
      <path
        fill="currentColor"
        d="M11.503.131 1.891 5.678a.84.84 0 0 0-.42.726v11.188c0 .3.162.575.42.724l9.609 5.55a1 1 0 0 0 .998 0l9.61-5.55a.84.84 0 0 0 .42-.724V6.404a.84.84 0 0 0-.42-.726L12.497.131a1.01 1.01 0 0 0-.996 0M2.657 6.338h18.55c.263 0 .43.287.297.515L12.23 22.918c-.062.107-.229.064-.229-.06V12.335a.59.59 0 0 0-.295-.51l-9.11-5.257c-.109-.063-.064-.23.061-.23"
      />
    </svg>
  );
}

/**
 * Antigravity — an apple, falling UP.
 *
 * Drawn rather than traced from Google's mark, deliberately: the official
 * logo is a brand asset with its own licence, and a wrong-looking imitation
 * of a real mark is worse than an honest glyph. The apple is the product's
 * own joke (antigravity), it is legible at 15px, and it cannot be mistaken
 * for any other row in the picker.
 *
 * Google blue, matching the other two rows' use of the vendor's colour, so
 * the picker reads as four brands rather than four shapes.
 */
export function AntigravityLogo({ size = 15 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" fill="none">
      <g stroke="#4285F4" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
        {/* the fruit */}
        <path d="M12 21c-2.6 0-4.4-2.4-4.4-5.4S9.4 10.2 12 10.2s4.4 2.4 4.4 5.4S14.6 21 12 21Z" />
        {/* stalk and leaf, pointing the way it is going */}
        <path d="M12 10.2V7" />
        <path d="M12 7c1.7 0 3-1.2 3-2.8-1.7 0-3 1.2-3 2.8Z" />
        {/* and the direction, which is the whole name */}
        <path d="M5.2 7.6 3.4 4.2M18.8 7.6l1.8-3.4" />
      </g>
    </svg>
  );
}

export function AgentBackendLogo({
  backend,
  size = 15,
}: { backend: AgentBackendId; size?: number }) {
  if (backend === 'codex' || backend === 'codex-app') return <CodexLogo size={size} />;
  if (backend === 'cursor') return <CursorLogo size={size} />;
  if (backend === 'antigravity') return <AntigravityLogo size={size} />;
  return <ClaudeLogo size={size} />;
}

/** Map a session.assistant wire value onto a known backend id. */
export function backendFromAssistant(a: string | null | undefined): AgentBackendId {
  if (a === 'codex' || a === 'codex-app' || a === 'cursor' || a === 'antigravity') return a;
  return 'claude';
}
