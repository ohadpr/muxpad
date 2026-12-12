import {
  AGENT_MODE_LABELS,
  ATTACHMENT_ACCEPT,
  ATTACHMENT_EXTENSIONS,
  ATTACHMENT_MIME_BY_EXT,
  type AgentMode,
  type AgentQuestion,
  type AgentSessionStatus,
  type ChatEvent,
  type InboundSender,
  LAUNCH_ACK_RE,
  type NoticeEvent,
  type SubagentProgress,
  type ToolResultEvent,
  type ToolUseEvent,
  type WorkerQuestion,
  attachmentExtForMime,
  imageExtForMime,
  isAgentLaunchTool,
  isMachineMessage,
  parseCronMarker,
  subagentLabel,
  summarizeToolInput,
  withMentionContext,
} from '@muxpad/shared';
import { useNavigate } from '@tanstack/react-router';
import {
  type ChangeEvent,
  type ComponentProps,
  type Dispatch,
  Fragment,
  type MutableRefObject,
  type ReactNode,
  type SetStateAction,
  createContext,
  isValidElement,
  memo,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { type AgentLaunchOptions, ApiError, type RecentFolder, api } from '../api';
import {
  AGENT_BACKENDS,
  type AgentBackendId,
  backendLabel,
  conversionFailure,
} from '../lib/agent-backend';
import { cachedAllTabs, loadAllTabs, subscribeAllTabs } from '../lib/all-tabs';
import {
  type MessagePart,
  composeOutgoingMessage,
  splitMessageAttachments,
} from '../lib/attachments';
import {
  type EndedCommand,
  type LiveCommand,
  backgroundCommandRows,
} from '../lib/background-commands';
import { browserOpenIntent, injectBrowserMoments } from '../lib/browser-card';
import { useBrowserFontSize } from '../lib/browser-font';
import { ACTIONS_POLL_MS, injectActionCards, useChatActions } from '../lib/chat-actions';
import {
  type DirectedWork,
  directedIsStale,
  loadDirected,
  removeDirected,
  syncReported,
} from '../lib/chat-directed';
import { forkCapability } from '../lib/chat-fork';
import {
  MAX_MENTION_ROWS,
  MAX_SPAWN_CARDS,
  type MentionChat,
  type MentionPick,
  type MentionRow,
  type MentionRun,
  type MentionSearchState,
  NO_MENTION_SEARCH,
  type SpawnCard,
  type SpawnRoundsByChild,
  applyMention,
  collapseSpawnPairs,
  detectMentionRun,
  hitsFor,
  interleaveSpawnCards,
  mentionedChats,
  nextMentionRun,
  nextSearchLimit,
  parseDirectMarker,
  parseMentions,
  parseReportMarker,
  rankMentions,
  repinPicks,
  resolveSpawnAnchor,
  spawnCardSummary,
  spawnCards,
  spawnLabel,
  spawnState,
  spawnStateLabel,
  threadSpawnPairs,
  toMentionChats,
  withContentRows,
  withSpawnChildren,
} from '../lib/chat-mention';
import {
  actionRunExpanded,
  applyChatVoice,
  chatVoiceActive,
  coalesceCronFires,
  dropCardedDeliveries,
  dropSilentCardFires,
  foldCronTurns,
  foldsAsActionRun,
  isAction,
  isDeliveryText,
  lastTurnStartId,
  toggleActionRun,
  voiceSpokenAvailable,
} from '../lib/chat-voice';
import { canAutoPageHistory, showLoadEarlier } from '../lib/history-budget';
import { NO_SENDERS, loadInboundSenders, matchInboundSenders } from '../lib/inbound-senders';
import { checkFrame, linkRoute, sheetLinkFor } from '../lib/link-sheet';
import { displayName, mayUseTerminal, useMe } from '../lib/me';
import {
  type MessageAuthor,
  NO_AUTHORS,
  loadMessageAuthors,
  matchMessageAuthors,
  sameSend,
  splitAuthorTag,
  untaggedText,
} from '../lib/message-authors';
import { showFolderChip } from '../lib/nav-row-affordances';
import { type WorkspaceTabs, paneIndex } from '../lib/nav-search';
import { type SendGuard, freshGuard, isDoubleFire } from '../lib/one-send';
import {
  type SendingState,
  cardKey,
  emptySending,
  expire,
  markSending,
  pruneSending,
  settled,
} from '../lib/question-sending';
import {
  type HighlightRun,
  highlightRuns,
  queryTerms,
  rehypeSearchHighlight,
} from '../lib/search-highlight';
import {
  SEARCH_JUMP_EVENT,
  type SearchJump,
  jumpMayBeOlder,
  pickSearchTarget,
  takeSearchJump,
} from '../lib/search-jump';
import { documentVisible } from '../lib/seen-ack';
import { composerAfterLateAck, watchdogVerdict } from '../lib/send-watchdog';
import { NO_ROUNDS, loadSpawnRounds } from '../lib/spawn-rounds';
import { subChatIsOpen, subChatsOf } from '../lib/sub-chats';
import { decideApproval, usePendingApprovals, useTabAccess } from '../lib/tab-access';
import { mergeTabGroups, rankLiveThenHistory, useTabLookup } from '../lib/tab-lookup';
import { isTeamShell, useTeamMe } from '../lib/team';
import { onlyReferenced, transcriptRefs } from '../lib/transcript-mentions';
import { uploadError } from '../lib/upload-error';
import {
  type UploadItem,
  UploadQueue,
  canSendDraft,
  formatBytes,
  summarize,
} from '../lib/upload-queue';
import type { AgentLink } from '../lib/voice/session';
import { useVoice } from '../lib/voice/use-voice';
import { workingHint } from '../lib/working-hint';
import { workingVariantFor } from '../lib/working-variant';
import { insertTabRow } from '../tabs';
import { ActionCard } from './ActionCard';
import { ActionRunCard } from './ActionRunCard';
import { AgentBackendLogo, backendFromAssistant } from './AgentLogos';
import { BrowserCard } from './BrowserCard';
import { useBrowsers } from './BrowserCards';
import { ChatCards } from './ChatCards';
import { ChatDraft, type ChatDraftHandle } from './ChatDraft';
import { ChatDrawer, SvgWorkDrawer, type TaskOutput } from './ChatDrawer';
import { HighlightedText, Markdown } from './ChatMarkdown';
import { ChatMentionCard, ChatMentionPicker, ChatMentionPill } from './ChatMentionPicker';
import {
  type AgentStatus,
  ChatNoRunner,
  ChatReadyGreeting,
  type ConversionReceipt,
  FolderChoice,
  HarnessLaunchCard,
  OpenInsteadStrip,
  type RosterAgent,
  SessionBar,
  SvgFolder,
  SvgModeGlyph,
  assistantLabel,
} from './ChatStart';
import {
  ActionGroup,
  AgentLaunchCard,
  ChatLiveContext,
  ChatMentionContext,
  ChatRow,
  ImageModal,
  type MediaItem,
  type OpenMedia,
  type PendingQuestion,
  QuestionCard,
  QueuedText,
  RosterSpinner,
  type ToolDetail,
  ToolModal,
  ToolRow,
  UserText,
} from './ChatTranscript';
import { ChatWorking, ChatWorkingLine } from './ChatWorking';
import { CopyablePre } from './CopyablePre';
import { FromAgentMessage } from './FromAgentMessage';
import { LinkSheet } from './LinkSheet';
import { SvgAgentGlyph, SvgGlobe, SvgTerminalGlyph } from './PaneWebSwitch';
import { VoiceBar, VoiceControl, isLive as voiceIsLive } from './VoiceControl';

/** Open a media item in the lightbox (image or video). */
import {
  SEARCH_JUMP_DEADLINE_MS,
  flushChatScrollNow,
  recallChatScroll,
  recallExpandedRuns,
  rememberChatScroll,
  rememberExpandedRuns,
  scrollMemorySidMatches,
  shouldPersistChatScroll,
} from '../lib/chat-scroll';
import { ChatScrollController, FOLLOW_THRESHOLD_PX } from '../lib/chat-scroll-controller';
import { ANCHOR_ATTR, domScrollSurface } from '../lib/chat-scroll-dom';
import { shouldPageOlder } from '../lib/chat-scroll-intent';
import { companionTextForImagePaste, splitClipboard } from '../lib/clipboard-detect';
import { trackKeyboardInset } from '../lib/keyboard-inset';
import { useChatLive } from '../lib/live-gate';
import {
  childIsRunning,
  liveStatusLabel,
  runningChildren,
  sessionModelLabel,
  workingRowDetail,
  workingRowLabel,
} from '../lib/live-status';
import { isMobileLayout } from '../lib/mobile-layout';
import { MOBILE_BREAKPOINT } from '../lib/mobile-layout';
import { useKeepAliveHold } from '../lib/tab-keepalive';
import { useDismissable } from '../lib/use-dismissable';
import { useMediaQuery } from '../use-media-query';
import { PersonalApprovals } from './PersonalApprovals';
import { SecretRequests } from './SecretRequests';
import './ChatPane.css';
import {
  escapeClearsJump,
  focusesComposerOnArrival,
  ownsKeyboard,
  showsScrollArrow,
} from '../lib/pane-foreground';

/** Stable empties for the report-expansion state, so a pane that never opens one
 *  contributes no new identity to the transcript memo on every render. */

// The markdown layer — MD_COMPONENTS, the per-block base direction, Markdown
// and HighlightedText — now lives in ChatMarkdown.tsx. It had to move rather
// than merely wanting to: the transcript rows render markdown too, so keeping
// it here would mean the rows importing from the file that imports the rows.

/** Camera glyph for the photo/attach button (matches the TUI composer). */
function SvgAttach() {
  return (
    /* 22, matched to the mic beside it — see VoiceControl's SvgMic. The two sit
       in identical 36px circles, so any difference between the GLYPHS is the
       only thing the eye has to go on, and it read as two mismatched icons
       rattling around in their boxes. */
    <svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true" fill="none">
      {/* A paperclip, not a camera. The button takes any file muxpad can
          render — pdf, csv, json, zip, the lot — and a camera glyph promised
          photos only, which is also what the input's accept was enforcing. */}
      <path
        d="M17.5 9.5 10.9 16.1a3 3 0 0 1-4.24-4.24l7.07-7.07a2 2 0 0 1 2.83 2.83l-7.08 7.07a1 1 0 0 1-1.41-1.41l6.36-6.37"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** Fork: one line splitting into two that both carry on. Menu scale, like the
 *  other composer tool icons. */
function SvgFork() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      aria-hidden="true"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <circle cx="12" cy="19" r="2.4" />
      <circle cx="6" cy="5" r="2.4" />
      <circle cx="18" cy="5" r="2.4" />
      <path d="M6 7.4v1.6a4 4 0 0 0 4 4h4a4 4 0 0 0 4-4V7.4M12 13v3.6" />
    </svg>
  );
}

/** Paperclip at menu scale — beside 13px text in the desktop tool row. */
function SvgScreenlessAttach() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true" fill="none">
      <path
        d="M17.5 9.5 10.9 16.1a3 3 0 0 1-4.24-4.24l7.07-7.07a2 2 0 0 1 2.83 2.83l-7.08 7.07a1 1 0 0 1-1.41-1.41l6.36-6.37"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** The `+` that stands for the whole left cluster on a touch layout. */
function SvgPlus() {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true" fill="none">
      <path d="M12 6v12M6 12h12" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
    </svg>
  );
}

/** Mic glyph — the sheet's "Dictate" row. Smaller than the button glyphs
 *  above: in a menu it sits beside 14px text, not alone in a circle. */
function SvgMic() {
  return (
    <svg width="17" height="17" viewBox="0 0 24 24" aria-hidden="true" fill="none">
      <rect x="9" y="2.5" width="6" height="11" rx="3" stroke="currentColor" strokeWidth="1.7" />
      <path
        d="M5 11a7 7 0 0 0 14 0M12 18v3.5"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
      />
    </svg>
  );
}

/** Queue glyph — an arrow settling onto a baseline ("send it in later"). */
function SvgQueue() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true" fill="none">
      <path
        d="M12 4v10m0 0 4-4m-4 4-4-4"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path d="M5 19h14" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
    </svg>
  );
}

/** Edit glyph — a pencil.
 *
 * It was a curved back-arrow, on the reasoning that the button PULLS the text
 * back to the composer. That is the mechanism, not the intent: beside a
 * message you have not sent yet, a back-arrow reads as undo/revert — as though
 * the tap would discard what you typed — and the control next to it is already
 * the one that discards. A pencil says the one thing this does, which is let
 * you change the words before they go. */
function SvgEdit() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true" fill="none">
      <path
        d="M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="m15 5 4 4"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

// The pre-session screens — folder and harness pickers, the no-runner and
// ready-to-start states — and the session bar now live in ChatStart.tsx.
// Each takes props and reports through callbacks, holding no socket and no
// turn state, which is why several were already exported and tested alone.

interface SessionMeta {
  current_sid: string | null;
  writer: string;
  view_mode: string;
  assistant: string;
}

/** One entry of the server-owned pending send queue. `text` is the full
 *  message (prose + any attachment paths appended), same as a delivered send. */
interface QueuedItem {
  id: string;
  text: string;
}

type ServerMsg =
  | {
      t: 'session';
      session: (SessionMeta & Record<string, unknown>) | null;
      /** The PANE's agent mode — pane-level, not session-level, so it
       *  survives a session being re-minted. Internal plumbing. */
      mode?: AgentMode;
      /** Server's authoritative "has anything been said here?". The empty
       *  state must NOT infer this from `events.length`: history replays
       *  asynchronously, so a real conversation reads as empty for a beat on
       *  every reconnect. */
      hasMessages?: boolean;
      /**
       * Why this pane has NO agent, when something refused to make one
       * ("posix_spawnp failed", "ptyd disconnected"). Absent in every healthy
       * case, which is the majority of frames.
       *
       * It is the difference between the two sentences the empty chat can say.
       * "This chat has no agent yet" describes a steady state and is true of a
       * pane nobody has started; printing it over a create whose spawn failed
       * ten seconds ago was the user's top complaint, because it asked them to
       * press Start agent for a chat they had just made and said nothing about
       * what had gone wrong. When this is set the chat says the reason instead.
       */
      provisionError?: string;
      // True when a headless turn is already in flight for this pane — a
      // reconnect mid-turn restores the working/Stop state from this.
      turnRunning?: boolean;
      /** This pane's runner is executing a different build from the one the
       *  server would start now (server/src/runner-build.ts). Sent only when
       *  true, and it can arrive LATE — a build landing under an open chat
       *  makes a current pane stale with no hello to ride. */
      staleRunner?: boolean;
      /**
       * The MACHINE this chat runs on, when it is not this one. Sent only
       * then, so its presence IS the fact — see ws.ts. A chat whose host row
       * is read from the pane table rather than this frame would lag the
       * socket, and this is a statement about where the words being typed are
       * going.
       */
      host?: string;
      // The turn's streamed text so far, so that reconnect shows the partial
      // assistant message instead of a bare typing indicator.
      streamText?: string;
      // Mid-turn (re)connect extras: an unanswered agent question and live
      // subagent progress.
      question?: PendingQuestion;
      /** Questions this chat's SUB-CHATS are blocked on, routed up here
       *  (server/src/chat/question-route.ts). */
      workerQuestions?: WorkerQuestion[];
      subagents?: SubagentProgress[];
      /** Background SHELL COMMANDS running right now — see the `background`
       *  frame below. Absent means none. */
      background?: number;
      backgroundCommands?: LiveCommand[];
      /** How this pane's recent background commands ended (history only). */
      backgroundEnded?: EndedCommand[];
      status?: AgentStatus;
      /** The pane's working dir + whether it has project context (git/rules/MCP). */
      cwd?: string;
      hasProject?: boolean;
      /** Server-owned pending send queue (messages waiting for a busy agent). */
      queue?: QueuedItem[];
    }
  /**
   * HOW MANY BACKGROUND SHELL COMMANDS ARE RUNNING.
   *
   * A `Bash` call the agent started with `run_in_background`, which keeps
   * running after the turn that launched it ends. Emphatically NOT a
   * sub-agent: no context, no transcript, no report — a process and an exit
   * code. The status line says so in those words, because the only thing
   * worse than not showing this is showing it as something it is not.
   */
  | { t: 'background'; live: number; commands?: LiveCommand[] }
  /** A background command ended, and how — the drawer's history, never
   *  membership (that is the `background` level frame above, alone). */
  | { t: 'background-done'; command: EndedCommand }
  /** The tail of one background command's output, answering a `task-output`
   *  ask (the SDK's own read: at most the last 8 KiB). */
  | {
      t: 'task-output';
      taskId: string;
      output?: string;
      totalBytes?: number;
      truncated?: boolean;
      error?: string;
    }
  | { t: 'events'; phase: 'history' | 'live' | 'older'; events: ChatEvent[] }
  | { t: 'older-done'; hasMore: boolean }
  | { t: 'send-ack' }
  | { t: 'pong' }
  // `text` is the message that started this turn, stamped by the server. This
  // component ignores it — the transcript already draws the user bubble — but
  // the voice layer needs it to tell WHOSE answer is coming when it has two
  // requests in flight at once. See session.ts's attribution.
  | { t: 'turn-start'; text?: string }
  | { t: 'stream'; delta: string }
  // ── Speech, and why nothing below handles it ──────────────────────────────
  // The agent's `reply` calls, relayed the instant they exist, for a consumer
  // that has to ACT on them — a voice layer that must start speaking before
  // the sentence is finished.
  //
  // THIS COMPONENT DELIBERATELY HAS NO BRANCH FOR EITHER KIND, and that is the
  // mechanism, not an omission. A reply reaches this UI exactly one way: it
  // lands in the transcript and arrives as an `events` batch. If these frames
  // also drew something, every reply would render twice — once from here,
  // racing, and once from the transcript. They are declared so the contract is
  // written down where a future reader of the message loop will look for it,
  // and so adding a handler is a visible decision rather than an accident.
  | { t: 'speak'; id: string; text: string; n: number }
  | { t: 'speak-delta'; id: string; delta: string }
  | { t: 'turn-done'; ok: boolean; error?: string }
  | { t: 'question'; qid: string; questions: AgentQuestion[] }
  | { t: 'question-done'; qid: string }
  // A sub-chat's question, shown here because nobody has the sub-chat open.
  // Keyed by the WORKER's pane + qid; the answer goes back to that pane.
  | ({ t: 'worker-question' } & WorkerQuestion)
  | { t: 'worker-question-done'; qid: string; paneId: string }
  // Server-owned queue: the full pending list broadcast on every change, plus a
  // per-socket ack that THIS send was parked (so it drops its optimistic state).
  | { t: 'queue'; items: QueuedItem[]; started?: QueuedItem }
  | { t: 'queued'; id: string; text: string }
  | { t: 'subagent'; progress: SubagentProgress }
  | ({ t: 'status' } & AgentStatus)
  | { t: 'error'; message: string }
  | {
      /** Non-fatal server notice (e.g. a menu action while the runner is
       * reconnecting). Display only — never touches send/turn state. */
      t: 'notice';
      message: string;
    };

/**
 * Assistant texts of the CURRENT turn (everything after the last user
 * message) that have already landed in the transcript. These render as real
 * events, so they must be stripped from the live streaming preview.
 *
 * `inFlightUser` is the correction for the case where the turn's OWN user
 * message is not in `ordered` yet — an optimistic echo, or a queue drain whose
 * transcript line is still up to a tail-poll away. Without it the "last user
 * event" is the PREVIOUS turn's, so every assistant text of that finished turn
 * counts as "landed this turn" and gets used as the tail anchor against the new
 * turn's preview. Measured shapes: a previous `"a"` anchoring inside a fresh
 * `"a plan for the next step"` left the preview as `"n for the next step"`, and
 * a previous `"Done."` that appears nowhere in the new preview wiped it to ''.
 * A turn with no transcript user line has, by definition, landed nothing.
 */
export function landedThisTurn(ordered: readonly ChatEvent[], inFlightUser = false): string[] {
  if (inFlightUser) return [];
  let lastUser = -1;
  for (let i = ordered.length - 1; i >= 0; i--) {
    if (ordered[i]?.kind === 'user') {
      lastUser = i;
      break;
    }
  }
  return ordered
    .slice(lastUser + 1)
    .filter((e): e is Extract<ChatEvent, { kind: 'assistant' }> => e.kind === 'assistant')
    .map((e) => e.text);
}

/**
 * Return the un-landed remainder of the streaming preview. The preview
 * accumulates every text delta of the turn; once a block lands in the
 * transcript (rendered as a real event) its copy must leave the preview or
 * it shows twice — the "every message doubled while a turn runs" bug.
 *
 * We ANCHOR on the LAST landed block and keep only what follows it, rather
 * than stripping each landed block off the head in sequence. Sequential
 * head-stripping was a one-shot on a mid-turn reconnect (the hello resends
 * the whole-turn buffer): a single byte of whitespace/normalization drift in
 * ANY earlier block broke the prefix match, so nothing stripped and the
 * entire turn re-rendered as a trailing message — and the re-replayed
 * history deduped away, so it never self-healed. Tail-anchoring only needs
 * the final block to match; earlier drift is irrelevant. If even the anchor
 * isn't found (deeper drift, or a tail-sliced 256KB buffer that dropped it),
 * trust the transcript over the buffer and hide the preview — the un-landed
 * tail re-lands within a tail-poll, so nothing is lost for long. Never
 * re-show landed text.
 *
 * ── PREFIX FIRST, tail-anchor second ────────────────────────────────────────
 * `lastIndexOf` alone eats the head of the block that is still streaming
 * whenever the landed text also occurs inside it: preview `"OKOK I will
 * continue"` with `["OK"]` landed anchored on the SECOND "OK" and returned
 * `" I will continue"`, so the in-progress block lost its own first two
 * characters — permanently, because later deltas only append to the damaged
 * remainder. When the preview genuinely begins with the concatenation of what
 * has landed — the ordinary case, because the preview IS those deltas — the
 * split point is known exactly and no search is needed. The tail-anchor stays
 * as the fallback for the normalization drift it was written for.
 */
export function consumeStreamedText(preview: string, landed: string[]): string {
  if (!landed.length) return preview;
  // TWO JOINS, tried in order, because the stream gained a separator and old
  // buffers did not. The runner now emits a blank line when a new TEXT block
  // starts (backends/claude.ts) — without it the preview drew two paragraphs
  // as one run-on sentence, "…actually did.Got the user's asks…". Landed
  // blocks therefore line up with the buffer under '\n\n'; the bare join
  // stays as the second try so a buffer captured before this — a mid-turn
  // reconnect replaying the server's copy, say — still subtracts exactly
  // rather than falling through to the lossy tail anchor.
  for (const sep of ['\n\n', '']) {
    const joined = landed.join(sep);
    if (joined && preview.startsWith(joined))
      return stripLeadingBreak(preview.slice(joined.length));
  }
  const last = landed[landed.length - 1] as string;
  const idx = preview.lastIndexOf(last);
  return idx >= 0 ? stripLeadingBreak(preview.slice(idx + last.length)) : '';
}

/** The separator belongs BETWEEN blocks, so a remainder must never open with
 *  one — that would push the live paragraph down by a blank line that closes
 *  up again the moment it lands. */
function stripLeadingBreak(s: string): string {
  return s.startsWith('\n\n') ? s.slice(2) : s;
}

/**
 * What the reader should see previewed, DERIVED from the turn's raw stream
 * buffer and the transcript as it stands. Pure, and therefore idempotent — run
 * it twice on the same inputs and you get the same answer.
 *
 * ── WHY DERIVE RATHER THAN SUBTRACT ─────────────────────────────────────────
 * `consumeStreamedText` was applied TO THE PREVIEW STATE, destroying it each
 * time. That is only correct if it runs exactly once per landed block, and
 * three separate paths call it (the session hello, a history frame, a live
 * events frame) with the same cumulative `landedThisTurn` list. Two of them
 * firing for one block is not an edge case:
 *
 *  - A mid-turn socket reconnect: the hello consumes the landed block out of
 *    the restored buffer, correctly — and then the history replay that follows
 *    it consumes the SAME block again, out of the already-stripped remainder.
 *    Neither the prefix nor the tail anchor matches any more, so the function
 *    does what it is designed to do when it cannot find the anchor: returns ''.
 *    The paragraph the reader was watching vanished and never came back,
 *    because later deltas only append to the emptied string.
 *  - No socket death required: a tool_use row landing while the next text block
 *    is mid-stream is an ordinary events frame with the same cumulative list,
 *    and wiped the live preview exactly the same way.
 *
 * Keeping the buffer UNCONSUMED and recomputing the preview from it removes the
 * ordering question entirely: the answer depends only on what the server has
 * sent and what the transcript holds, never on how many frames it took to get
 * there. The buffer is the raw thing — deltas append to it, the hello replaces
 * it with the server's whole-turn buffer, and turn-start / turn-done / a dead
 * socket clear it.
 */
export function streamingPreview(
  buffer: string,
  ordered: readonly ChatEvent[],
  inFlightUser: boolean,
): string {
  if (!buffer) return '';
  return consumeStreamedText(buffer, landedThisTurn(ordered, inFlightUser));
}

/**
 * Has the optimistic user bubble's real transcript line landed?
 *
 * Only the NEWEST user event counts, and a SUFFIX match counts as the same
 * message. Two independent mismatches came out of testing every user line for
 * exact equality:
 *
 *  - Sending "yes" while an older "yes" is still in the loaded window retired
 *    the echo instantly, leaving a gap at the bottom of the chat until the real
 *    line arrived a tail-poll later.
 *  - The first send after a Chat/Agent mode switch is written to the transcript
 *    as `<muxpad-mode>…</muxpad-mode>\n\n` + what was typed, so exact equality
 *    never matched and the reader saw their message twice — once clean, once
 *    wearing the XML — until `turn-done`.
 *
 * ── AND THE SAME THING IN THE OTHER DIRECTION: @MENTIONS ───────────────────
 * Reported with a screenshot, as "messages repeating when they were originally
 * like pending messages": the bubble twice, the second copy at the live end of
 * the log for the length of the turn.
 *
 * A QUEUED send seeds this from `turn-start.text` — the server's correlation
 * stamp, i.e. the text as SENT. A message carrying an `@mention` is sent with a
 * `<muxpad-context>` block appended, and the transcript line is RENDERED with
 * that block stripped (normalizeTranscriptLine). So the comparison was
 * stripped-vs-raw, and `endsWith` could not rescue it: the mode-note case is a
 * transcript line LONGER than the echo, this one is shorter.
 *
 * Both sides are therefore normalised the same way before comparing — the
 * decoration the renderer removes is removed here too, rather than this
 * function growing a list of prefixes and suffixes to forgive.
 *
 * ── AND A THIRD TIME, FOR AN ATTACHMENT ON A REMOTE CHAT ──────────────────
 * Reported as "I keep seeing double inputted messages after sending them in. A
 * refresh resolves this" — with a screenshot of one message drawn twice, the
 * agent's `Read` of the attached image sitting between the copies.
 *
 * A message names its attachments by the SERVER's path. On a REMOTE host that
 * path does not exist, so the runner fetches the bytes and rewrites the text
 * to its own copy before the backend sees it (`localizeAttachments`) — so
 * `/Users/you/.muxpad/attachments/0c0c056a.png` is stored in the transcript
 * as `/home/you/.muxpad/attachments/0c0c056a.png`. The echo holds what was
 * SENT and the transcript holds what was RUN, and neither `===` nor `endsWith`
 * can bridge a difference in the MIDDLE of the string. The bubble therefore
 * stayed for the length of the turn, on remote chats only, and a reload cleared
 * it because a reload has no echo to keep.
 *
 * The attachment is the same attachment — same bare filename, which is the
 * content hash — so both sides are reduced to it. Using the shared
 * `attachmentPathRe` rather than a local path-ish regex is the same rule the
 * rest of this surface follows: the runner rewrites with that pattern, and a
 * second opinion about what an attachment path looks like is how the two ends
 * come to disagree.
 */
/**
 * The newest user event of the SAME KIND as the echo, or null.
 *
 * "Kind" is one bit: is this a message a person typed, or one muxpad delivered
 * (a cron fire, a batch of sub-chat reports, a task marker — see
 * `isMachineMessage`). Both are user-role events in the transcript, and the
 * echo has to be retired by its own kind: a cron firing while you have a send
 * in flight must not take your bubble off the screen, and a drained cron fire
 * — which gets an echo of its own — must not wait for a line you never typed.
 *
 * Named `…EventId` because this component already has a `newestUserId` for an
 * unrelated thing (the newest chat in the sidebar).
 */
export function newestUserEventId(events: readonly ChatEvent[], machine: boolean): string | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e?.kind !== 'user') continue;
    if (isMachineMessage(e.text) === machine) return e.id;
  }
  return null;
}

/**
 * Seed the echo from a server stamp (`turn-start.text`, a queue drain's
 * `started`). If the echo already on screen IS this message — the stamp is only
 * the delivered form of what was typed — keep it untouched: same text, same
 * anchor, nothing redrawn. And if the transcript has ALREADY retired the echo
 * for this message (`landed`), the stamp is late news: putting it up again
 * would draw the message twice until turn-done took the copy away.
 */
function relabelEcho(
  set: Dispatch<SetStateAction<string | null>>,
  landed: MutableRefObject<string | null>,
  stamped: string,
  events?: readonly ChatEvent[],
): void {
  const team = isTeamShell();
  const retired = landed.current;
  landed.current = null;
  set((prev) => {
    if (prev !== null) return sameSend(prev, stamped, team) ? prev : stamped;
    if (retired !== null && sameSend(retired, stamped, team)) return null;
    // If the transcript already delivered this user message before turn-start
    // arrived (e.g. a teammate's send or post-reconnect), don't draw a
    // duplicate echo that sits beside the real row until turn-done.
    if (events) {
      for (let i = events.length - 1; i >= 0; i--) {
        const e = events[i];
        if (e?.kind === 'user') {
          if (sameSend(e.text, stamped, team)) return null;
          break;
        }
      }
    }
    return stamped;
  });
}

/**
 * Has the echo's real transcript line landed — asked by IDENTITY, not by text.
 *
 * `anchor` is the newest user event of the echo's own kind at the moment the
 * echo was set. The line has landed when a newer one of that kind exists.
 * What it SAYS does not come into it.
 *
 * ── WHY THIS STOPPED BEING A TEXT COMPARISON ─────────────────────────────
 *
 * It was one, and the comparison lost five times. Each loss was a decoration
 * on one side the other did not have, and each fix taught it to forgive one
 * more: the `<muxpad-mode>` note on the first send after a mode switch; the
 * `<muxpad-context>` block an @mention appends; the attachment path a remote
 * runner rewrites to its own machine. The function's own comment argued for
 * normalising "rather than growing a list of prefixes and suffixes to
 * forgive", and then grew one.
 *
 * An audit found the two it could never have forgiven, which settled it:
 *
 *  · A FALSE POSITIVE that no normalising fixes. Send "continue" when the
 *    previous turn's line was also "continue", and the newest user event —
 *    still the OLD one, yours has not landed — matches exactly. The echo
 *    retires early, leaving a gap, and `inFlightUser` flips false so the next
 *    turn's live preview is compared against the previous turn's text and
 *    wiped. ("Only the newest counts" fixed the case where the duplicate is
 *    OLDER; it could not fix the case where the duplicate IS the newest.)
 *  · A drained CRON FIRE or SPAWN DELIVERY, where the echo holds the raw
 *    `<muxpad-cron …>` wrapper and the transcript renders it stripped, so it
 *    never matched — and somebody else's scheduled fire was drawn as the
 *    reader's own right-aligned message for the length of the turn.
 *
 * Identity has neither, and the kind bit is what keeps it honest in the one
 * place pure identity would have been worse than the text: a cron firing
 * mid-send is a newer user event, and without the bit it would retire a
 * bubble whose line has not arrived.
 */
export function optimisticEchoLanded(
  events: readonly ChatEvent[],
  anchor: string | null,
  machine: boolean,
): boolean {
  const newest = newestUserEventId(events, machine);
  // No event of this kind at all cannot be "a newer one than the anchor".
  if (newest === null) return false;
  return newest !== anchor;
}

/**
 * Apply a `phase:'history'` batch, which is a SNAPSHOT of [historyStart, EOF]
 * — not a patch. Returns the new ordered list and whether everything the client
 * already held had to be discarded, or null for "nothing to do".
 *
 * ── WHY A SNAPSHOT ──────────────────────────────────────────────────────────
 * Every socket gets its own `TranscriptTail`, so a reconnect replays history,
 * and a `/compact` rewrite re-emits history for the shrunken file. Appending
 * those through the `byId` dedupe is only correct while the new tail OVERLAPS
 * what is already rendered. Two ways it doesn't:
 *
 *  - A phone backgrounded for minutes comes back to a tail that starts AFTER
 *    the last event it holds. Held `[e1..e10]` + history `[e21..e30]` appended
 *    is a log with a permanent hole, and paging the gap back in PREPENDS it —
 *    `[e11..e20, e1..e10, e21..e30]`, chronology destroyed. If the reader had
 *    already paged to the start, `hasMoreOlder` is false and they cannot even
 *    ask for it.
 *  - `/compact` rewrites the file smaller with NEW uuids. Nothing dedupes, so
 *    the whole pre-compact conversation stays on screen above the summary until
 *    the next remount.
 *
 * ── WHY NOT A BLIND REPLACE ─────────────────────────────────────────────────
 * `DocChat` replaces outright, which is right for a widget with no `load-older`
 * and wrong here: an ordinary reconnect (the overlapping case, and much the
 * commonest one — every mobile backgrounding) would throw away every older page
 * the reader had scrolled back through, collapsing the document under them and
 * dumping them at the tail. So the batch REPLACES FROM ITS OWN FIRST EVENT: the
 * rows before that point are older history the server isn't claiming anything
 * about, and the rows from it on are the server's word. Overlap → the reader
 * sees nothing at all. No overlap → the held list cannot be joined to the
 * snapshot without inventing an order, so it goes, and `load-older` brings the
 * gap back CHRONOLOGICALLY.
 *
 * (An empty batch is a no-op rather than a wipe: the server drops empty emits
 * entirely — `TranscriptTail.emit` only calls back `if (events.length)` — so an
 * empty frame never arrives, and treating a hypothetical one as "the file is
 * now empty" would be a guess.)
 */
/**
 * How far the software keyboard reaches up into the chat pane, in CSS px.
 * Lives in `lib/keyboard-inset.ts` with the tracker that keeps it true — see
 * that file for why the composer needs it, why `MobileInputBar`'s "skip the JS
 * in a PWA" shortcut does not transfer, and how a stale read used to latch.
 */
export { keyboardInset as chatKeyboardInset } from '../lib/keyboard-inset';

export function mergeHistorySnapshot(
  prev: readonly ChatEvent[],
  batch: readonly ChatEvent[],
): { events: ChatEvent[]; reset: boolean } | null {
  const head = batch[0];
  if (!head) return null;
  const at = prev.findIndex((e) => e.id === head.id);
  if (at === -1) {
    // No overlap: a gap, or a rewrite that renumbered everything.
    if (prev.length === 0) return { events: [...batch], reset: false };
    return { events: [...batch], reset: true };
  }
  return { events: [...prev.slice(0, at), ...batch], reset: false };
}

/** A Task/Agent tool call — a subagent LAUNCH. It gets its own notice bubble
 *  (mirroring the finish notice the harness injects), so it is NEVER folded
 *  into an action run and never rendered as a plain tool row.
 *
 *  The name test and the description extraction come from @muxpad/shared,
 *  which is also what the RUNNER uses to build the durable roster. That is the
 *  point: the two roster sources are merged into one list, so if they disagreed
 *  about what a launch is — or truncated its label differently — the same
 *  subagent could appear twice, under two names. */
function isAgentLaunch(e: ChatEvent): boolean {
  return e.kind === 'tool_use' && isAgentLaunchTool(e.name);
}
function agentLaunchDescription(e: ToolUseEvent): string {
  return subagentLabel(e.input) || 'subagent';
}

/** How long a rostered subagent may go without a progress frame before its
 *  per-row dot reads "quiet" rather than "busy". Presentation only — it can no
 *  longer evict anyone. Membership is the SERVER's durable roster (see
 *  SubagentProgress), which has real launch/finish edges; the old 30s eviction
 *  gate here was measurably wrong (P1, 2026-08: a live background subagent goes
 *  44s+ without a frame inside one long tool call) and, because it was disabled
 *  whenever `agentWorking` was true — which `setSending(true)` makes so
 *  synchronously on keypress — every evicted agent popped back the instant you
 *  hit send. */
const SUBAGENT_QUIET_MS = 15_000;

/** How long a conversion request may hang before the strip re-enables itself.
 *  Generous — the route kills a pty and spawns a runner before it answers —
 *  and deliberately NOT an error claim: it only gives the user their button
 *  back when neither fetch nor the ptyd RPC layer has a timeout of its own. */
const CONVERT_STALL_MS = 60_000;

/** How long the "now running X" confirmation stays up after a conversion.
 *  Long enough to read on a phone you were not staring at; short enough that
 *  it is gone by the time you have typed your first message. */
const CONVERT_CONFIRM_MS = 8_000;

/**
 * How long "Start agent" spins before handing the button back.
 *
 * The respawn route answers as soon as ptyd has the pty; the RUNNER then has
 * to boot node, connect and hello, which is the part worth waiting through.
 * Sized against the server's own patience (RESPAWN_STARTUP_GRACE_MS, 30s)
 * rather than a feel: giving up sooner than the server does would offer a
 * retry for a boot that is still perfectly on track.
 */
const AGENT_START_STALL_MS = 35_000;

/** '.ext' when the filename carries an extension the upload route accepts —
 *  the picker's fallback for providers that report an empty MIME type (HEIC
 *  pickers, some Android providers, and iOS's Files for several document
 *  types). Mirrors the server's rule, which keys off the extension. */
function attachmentExtFromName(name: string): string | null {
  const m = /\.[a-z0-9]+$/i.exec(name);
  const ext = m ? m[0].toLowerCase() : '';
  return ext && ext in ATTACHMENT_MIME_BY_EXT ? ext : null;
}

/** The "no search jump" terms list. A module-level constant so `jumpTerms` has
 *  a STABLE identity when there is no jump — `ChatRow` is memoised on it, and a
 *  fresh `[]` every render would defeat that for the whole transcript. */
const NO_TERMS: readonly string[] = [];

/** How often a conversation with children re-reads its rounds when nothing
 *  about its children has moved — see the safety-net effect in ChatPane. */
export const SPAWN_ROUNDS_NET_MS = 60_000;

/**
 * WHAT THIS CHAT'S ROUNDS DEPEND ON, as one string: every field of a child's
 * row that moves when one of its rounds opens, ends or gets its result.
 *
 *   lastUserAt                      a round OPENS on the send that hands it a job
 *   status                          …and ENDS when that turn does
 *   done / doneReason / doneAt      retiring, delivering, being revived
 *   report state + at, artifacts, task   the result, and the job it answers
 *
 * Everything else — a headline, the busy chat across the install — stays out,
 * because leaving it out is the point. Empty means no children: nothing to ask.
 */
export function spawnRoundsSignature(
  corpus: readonly MentionChat[],
  tabId: string | undefined | null,
): string {
  if (!tabId) return '';
  return corpus
    .filter((c) => c.parentId === tabId && c.tabId !== tabId)
    .map((c) =>
      [
        c.tabId,
        c.createdAt ?? '',
        c.lastUserAt ?? '',
        c.status ?? '',
        c.done ? 1 : 0,
        c.doneReason ?? '',
        c.doneAt ?? '',
        c.task ?? '',
        c.report?.state ?? '',
        c.report?.at ?? '',
        c.artifacts?.join('\u0001') ?? '',
      ].join('\u0002'),
    )
    .sort()
    .join('\u0003');
}

/*
 * The row-measuring helpers — `ANCHOR_ATTR`, `anchorRows`, `captureAnchor`,
 * `anchorAt`, `findAnchorRow`, `firstVisibleRow` — used to live here, and are now
 * in lib/chat-scroll-dom.ts behind the `ScrollSurface` port.
 *
 * Not a tidy-up: they were called from five places in this file, each of which
 * re-derived "is this box real?", "which row is the reader on?" and "what is the
 * viewport top?" for itself, and they did not all agree — one clamped an iOS
 * rubber-band scrollTop and the others did not, one treated a row whose bottom
 * sat exactly on the viewport top as past it and another as present. Measuring
 * in one place is what lets the deciding be tested without a browser.
 */

/**
 * Chat view of the Claude session tracked in a pane. Connects to
 * /ws/chat/:paneId, replays the transcript as chat, then streams live turns
 * (dedupes by event id — the server may re-emit history after a compaction
 * rewrite). The composer drives the session (a headless turn). Switching
 * between terminal and chat — and stopping/relaunching the underlying Claude —
 * is owned by the pane's Terminal/Chat toggle, so by the time chat is showing,
 * it is already the driver.
 */
/** `transcriptRefs` of a transcript with nothing to look up, serialized. */
const NO_TRANSCRIPT_REFS = JSON.stringify({ tabIds: [], paneIds: [], names: [], nameText: '' });

export const ChatPane = memo(function ChatPane({
  paneId,
  tabId,
  active,
  agentNative = false,
  pendingPick = false,
  nested = false,
}: {
  paneId: string;
  /** The chat this pane IS — cards hang off the tab, not the pane, because a
   *  conversation survives its pane being respawned under it. */
  tabId: string;
  active: boolean;
  /** Pane runs `muxpad agent` (durable startup_cmd marker). */
  agentNative?: boolean;
  /** Pane was created "Agent" with no harness chosen yet (`--pick`) — the chat
   *  shows the harness picker instead of a session. */
  pendingPick?: boolean;
  /**
   * THIS CHAT IS ITSELF INSIDE A DRAWER.
   *
   * Suppresses the work drawer and its control — otherwise a sub-chat opened
   * in the panel offers its own panel, inside a 420px column, with the parent's
   * one behind it. A chat's work is reached from the chat, and the chat you
   * reached it from is one click back.
   */
  nested?: boolean;
}) {
  // undefined = still connecting; null = connected but no agent session.
  const browserFontSize = useBrowserFontSize();
  const [session, setSession] = useState<SessionMeta | null | undefined>(undefined);
  const [events, setEvents] = useState<ChatEvent[]>([]);
  // Ordered event list (source of truth for `events`). The server sends the
  // recent tail first, then older batches on demand — which must be PREPENDED,
  // so we keep an explicit array rather than relying on Map insertion order.
  const ordered = useRef<ChatEvent[]>([]);
  const [connected, setConnected] = useState(false);
  const byId = useRef(new Set<string>()); // seen event ids, for dedupe
  // The sid whose events are currently rendered — a mid-mount sid change
  // (/clear, resume rotation) wipes the log (see the session handler).
  const renderedSid = useRef<string | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  // The pane box, which is what the software keyboard's inset is measured
  // against — see chatKeyboardInset.
  const paneRef = useRef<HTMLDivElement>(null);
  /**
   * THE SCROLL MECHANISM. One object, one writer.
   *
   * Everything this replaced is worth naming, because the shape is the finding:
   * thirteen refs coordinated scroll here (`pinnedToBottom`,
   * `lastProgrammaticTop`, `lastScrollHeight`, `lastScrollTop`, `userScrolled`,
   * `suppressPinUntil`, `holdRememberedAnchor`, `searchJumpHold`, `foldAnchor`,
   * `toggleAnchor`, `liveAnchor`, `jumpSeekPages`, `olderAnchor`) and eleven
   * places assigned `scrollTop`. Twelve of those refs existed to answer one
   * question — "was that scroll event us or the reader?" — which only existed
   * because there were eleven writers. With one writer the question is answered
   * by bookkeeping at the write site, and the refs have nothing to do.
   *
   * What survives is here: `hasMoreOlder` / `loadingOlder` (the pager, a real
   * requirement) and this controller. Nothing else.
   */
  // ── Search jump ───────────────────────────────────────────────────────────
  // The message-tier search hit this pane was opened for, or null. Component
  // state, never storage: a highlight is a property of one visit and must not
  // survive a reload (see lib/search-jump).
  const [jump, setJump] = useState<SearchJump | null>(null);
  // We looked, we paged, and the message is not in reach — say so instead of
  // navigating to a chat that looks like nothing happened.
  const [jumpMissed, setJumpMissed] = useState(false);
  /** Which conversation the controller was last reset for. See the effect below. */
  const enteredPane = useRef<string | null>(null);
  const scroll = useRef<ChatScrollController | null>(null);
  if (!scroll.current) {
    scroll.current = new ChatScrollController(domScrollSurface(() => scrollRef.current));
  }
  /**
   * Write the reader's position through to the store.
   *
   * Called ONLY where the controller says the reader chose a position. The
   * previous design called `rememberChatScroll` from `onScroll`, which fires for
   * every writer's scrollTop as well as the reader's — so a restore's own
   * intermediate frames recorded themselves as reading positions, and it needed a
   * hold flag to protect the goal from the loop chasing it. `recordFor` makes the
   * flag unnecessary: a position we placed is not a position the reader chose, so
   * there is nothing to protect.
   */
  /**
   * The observer, and the rows it is watching.
   *
   * A ref rather than a local so the commit subscription can re-offer newly
   * rendered rows without tearing the observer down — see the effect below for
   * why the rows and not just the container.
   */
  const rowWatcher = useRef<ResizeObserver | null>(null);
  const observedRows = useRef(new WeakSet<Element>());
  const watchRows = useCallback(() => {
    const ro = rowWatcher.current;
    const el = scrollRef.current;
    if (!ro || !el) return;
    if (!observedRows.current.has(el)) {
      observedRows.current.add(el);
      ro.observe(el);
    }
    const list = el.querySelector('.chat-list');
    if (!list) return;
    // BORDER-BOX on the list: the composer's clearance is a sibling row at the
    // end of it, and a content-box observer would not see that resize.
    if (!observedRows.current.has(list)) {
      observedRows.current.add(list);
      ro.observe(list, { box: 'border-box' });
    }
    for (const row of list.children) {
      if (
        row instanceof HTMLElement &&
        row.hasAttribute(ANCHOR_ATTR) &&
        !observedRows.current.has(row)
      ) {
        observedRows.current.add(row);
        ro.observe(row);
      }
    }
  }, []);

  /** Reveal "jump to latest" only once meaningfully scrolled up, so it does not
   *  flicker on tiny nudges near the bottom. */
  const syncScrollDownArrow = useCallback(() => {
    const el = scrollRef.current;
    if (!el || el.clientHeight < 40) return;
    const clampedTop = Math.min(
      Math.max(0, el.scrollTop),
      Math.max(0, el.scrollHeight - el.clientHeight),
    );
    const held = Math.min(0, scroll.current?.contentOffset() ?? 0);
    setShowScrollDown(el.scrollHeight + held - clampedTop - el.clientHeight > 120);
  }, []);

  // ── HOLD A READER PARKED IN PAGED-IN HISTORY ─────────────────────────────
  // The keep-alive LRU (lib/tab-keepalive) unmounts older chats, and a cold
  // mount restores only onto a row inside the opening snapshot — `canSeek`
  // deliberately does not page for restores. While the reader's anchor is a
  // row paged in via `phase === 'older'` (beyond the opening snapshot), hold
  // this chat mounted so switching away cannot drop them back to the bottom.
  //
  // Tracks PAGED-IN ids positively rather than negating an opening snapshot
  // set: live messages arriving after connect (`phase === 'live'`) are part
  // of the recent tail and WILL be in a cold mount's opening snapshot, so
  // negating `openingIds` falsely acquired a `'history'` hold whenever a user
  // scrolled up slightly on an active chat without ever paging older history.
  const pagedIds = useRef<Set<string>>(new Set());
  const [parkedInPaged, setParkedInPaged] = useState(false);
  useKeepAliveHold('history', parkedInPaged);

  const saveScroll = useCallback(() => {
    const c = scroll.current;
    if (!c) return;
    if (
      !shouldPersistChatScroll({
        active: activeRef.current,
        clientHeight: scrollRef.current?.clientHeight ?? 0,
        visible: document.visibilityState === 'visible',
      })
    )
      return;
    const rec = c.record(renderedSid.current);
    if (rec) rememberChatScroll(paneId, rec);
    setParkedInPaged(
      !!rec?.anchorId &&
        pagedIds.current.has(rec.anchorId) &&
        c.phase(hasMoreOlderRef.current) === 'ANCHORED',
    );
  }, [paneId]);

  /**
   * The reader tapped a run header. Capture where it sits BEFORE the commit that
   * changes its height, and make that the intent.
   */
  const onFoldToggled = useCallback((id: string) => {
    const c = scroll.current;
    const box = c?.rowBox(id);
    if (c && box) c.dispatch({ t: 'fold-toggled', id, offset: box.top });
  }, []);
  // Live mirror of `active` for the WS message handler's closures (which
  // capture it at subscription time) — see the turn-done seen-clear.
  const activeRef = useRef(active);
  activeRef.current = active;
  const wsRef = useRef<WebSocket | null>(null);
  // Voice mode's tap on the frame stream.
  //
  // Voice needs to SEE every server frame (it speaks `speak`/`question` and
  // narrates progress from the rest) without this component growing a second
  // renderer for them. A listener set is the smallest thing that does that:
  // the frames still flow through the same `if (msg.t === …)` chain untouched,
  // and the voice layer reads a copy. Note this is emphatically NOT a place to
  // render from — see the ServerMsg comment on `speak`.
  const frameTaps = useRef(new Set<(raw: unknown) => void>());
  // The composer is a `ChatDraft` — a contenteditable that draws picked mentions
  // as chips while you type (see ChatDraft.tsx and lib/chat-draft.ts). It is not
  // a form control, so `value`/`selectionStart`/`setSelectionRange` come through
  // this handle instead. The draft ITSELF is unchanged: still the `input` string
  // below, still what every offset in the `@` grammar counts into.
  const inputRef = useRef<ChatDraftHandle>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  // Composer draft, persisted per pane: switching sidebar tabs unmounts the
  // whole pane tree, so plain state would wipe half-typed messages. Restored
  // on mount, cleared when the input empties (send, or manual delete).
  // Device-local by design — a draft is not cross-device state.
  const draftKey = `muxpad.chatDraft.${paneId}`;
  const [input, setInput] = useState(() => {
    try {
      return localStorage.getItem(draftKey) ?? '';
    } catch {
      return '';
    }
  });
  useEffect(() => {
    try {
      if (input) localStorage.setItem(draftKey, input);
      else localStorage.removeItem(draftKey);
    } catch {
      // storage unavailable (private mode / quota) — drafts just don't persist
    }
  }, [input, draftKey]);

  /**
   * WHICH CHATS THE USER ACTUALLY PICKED, alongside the draft that shows them.
   *
   * A mention's token is the chat's NAME, which is the right thing for the user
   * to read and the wrong thing to resolve a recipient from: names are neither
   * unique nor stable, so re-reading one at send time is a guess, and it guessed
   * wrong in two reproducible ways (see MentionPick in lib/chat-mention). The
   * identity is therefore kept beside the text, by id, anchored to its `@`.
   *
   * Persisted next to the draft rather than inside it: a reload must not turn an
   * explicit choice back into a name to be re-guessed, and a separate key means a
   * draft written before this existed still restores as a draft.
   */
  const picksKey = `muxpad.chatPicks.${paneId}`;
  const [picks, setPicks] = useState<MentionPick[]>(() => {
    try {
      const raw = localStorage.getItem(picksKey);
      const parsed: unknown = raw ? JSON.parse(raw) : null;
      if (!Array.isArray(parsed)) return [];
      return parsed.filter(
        (p): p is MentionPick =>
          !!p &&
          typeof p === 'object' &&
          typeof (p as MentionPick).tabId === 'string' &&
          typeof (p as MentionPick).name === 'string' &&
          typeof (p as MentionPick).start === 'number',
      );
    } catch {
      return [];
    }
  });
  /**
   * The picks as they describe the draft RIGHT NOW.
   *
   * Derived rather than stored, because the draft is edited freely after a pick:
   * every offset shifts when text is typed in front of a mention, and a pick
   * whose token was deleted is void. Deriving it means the two can never
   * disagree — there is no effect to miss an edit, and clearing the composer
   * clears the picks by construction.
   */
  const livePicks = useMemo(() => repinPicks(input, picks), [input, picks]);
  useEffect(() => {
    try {
      if (livePicks.length) localStorage.setItem(picksKey, JSON.stringify(livePicks));
      else localStorage.removeItem(picksKey);
    } catch {
      // same contract as the draft next door: persistence is a nicety
    }
  }, [livePicks, picksKey]);

  // ── The @ picker ──────────────────────────────────────────────────────────
  // Typing `@` opens a picker over EVERY chat, live and done. Three things in
  // one gesture: a reference (a chip in the message), a direction (`@Name text`
  // sends the work to that chat and it reports back as a card), and — because
  // the query matches names AND what was said in them — a search. See
  // lib/chat-mention for the grammar; this is only the surface.
  const navigate = useNavigate();
  const mentionListId = useId();
  /**
   * Every chat, as the picker, the inline chips and the cards all need them.
   *
   * Seeded from whatever `/api/tabs/all` has already answered this session, so
   * the first `@` has something to show before its own fetch lands — and then
   * SUBSCRIBED, which is the part that was missing. A pane used to take one
   * snapshot and hold it for as long as it was mounted, so a referenced chat
   * that was renamed, archived, retired or revived went on being drawn in its
   * old state, in a conversation sitting right beside the sidebar row that had
   * already updated. The store follows the server's own tab pushes (lib/all-tabs)
   * so there is one answer to "which chats are there" and it is current.
   */
  const [corpusGroups, setCorpusGroups] = useState<WorkspaceTabs[]>(() => cachedAllTabs() ?? []);
  useEffect(() => subscribeAllTabs(setCorpusGroups), []);
  const corpus = useMemo(() => toMentionChats(corpusGroups), [corpusGroups]);
  const [mentionRun, setMentionRun] = useState<MentionRun | null>(null);
  const [mentionCursor, setMentionCursor] = useState(0);
  // Escape dismisses the picker for THIS run without clearing the draft. Keyed
  // by the run's `@` offset: a NEW `@` is a new invitation, but continuing to
  // type into a run you dismissed must not bring it back.
  const [mentionDismissed, setMentionDismissed] = useState<number | null>(null);
  // The archive tier's hits, CARRYING THE QUERY THEY ANSWER. Kept together
  // deliberately: hits held on their own stayed selectable under a query they
  // had nothing to do with (see hitsFor), and the ticket scheme cannot help —
  // it guards a late response, not stale state.
  const [mentionSearch, setMentionSearch] = useState<MentionSearchState>(NO_MENTION_SEARCH);
  const [mentionSearching, setMentionSearching] = useState(false);
  // Latches false on the first 404: /api/search exists only when the archive
  // does, so its absence must cost one request to learn, not one per keystroke.
  const [archiveAvailable, setArchiveAvailable] = useState(true);
  const mentionTicket = useRef(0);
  /** `<query>\0<limit>` of the request already sent, so an escalation fires once. */
  const mentionAsked = useRef<string | null>(null);

  const ensureCorpus = useCallback(() => {
    void loadAllTabs().then((groups) => {
      // An empty answer is a real answer (no workspaces) but must not replace a
      // usable fallback that came from a failed request — see loadAllTabs. A
      // successful load publishes to every subscriber, so there is nothing to
      // set here; this only covers the fresh-cache case, where loadAllTabs
      // answers from the cache without notifying anyone.
      // A trailing refresh or push can publish before this promise callback.
      // Read the held corpus now, never roll it back to the request's answer.
      const current = cachedAllTabs();
      if (current) setCorpusGroups(current);
      else if (groups.length > 0) setCorpusGroups(groups);
    });
  }, []);

  /**
   * WHEN THIS PANE NEEDS THE CORPUS, which is not only when composing.
   *
   * It used to be loaded on exactly two triggers: a draft containing `@`, and
   * opening the picker. Neither fires on the case that matters most — reload
   * straight into a conversation that already HAS a report in it, with an empty
   * composer. The corpus was then empty, so the report card rendered a fallback
   * name and a button whose click did nothing at all, inline references stayed
   * plain text, and no poll or tab push ever fixed it. The one route back to a
   * worker that has retired out of the sidebar was a dead button, and the
   * remedy — type `@` in the composer and delete it — is not discoverable.
   *
   * So the TRANSCRIPT asks for it too, and so do the directed cards, which now
   * resolve against it rather than only against their own frozen snapshot. The
   * `.some` short-circuits, and the latch means a long transcript is scanned
   * until the first hit and then never again.
   */
  const [transcriptNeedsCorpus, setTranscriptNeedsCorpus] = useState(false);
  useEffect(() => {
    if (transcriptNeedsCorpus) return;
    // USER events only, which is where all three live: a mention chip, a report
    // coming back, and a request that arrived here from another chat are all
    // delivered messages (see MentionMessage). Same population `reportedIds`
    // walks, for the same reason.
    const wants = events.some(
      (ev) => ev.kind === 'user' && /@|<muxpad-report|<muxpad-direct/.test(ev.text),
    );
    if (wants) setTranscriptNeedsCorpus(true);
  }, [events, transcriptNeedsCorpus]);
  const draftHasAt = input.includes('@');

  /** Which chat this pane belongs to — excluded from its own picker. */
  const myChat = useMemo(() => paneIndex(corpus).get(paneId), [corpus, paneId]);
  // THIS CHAT'S OWN TAB, even when the corpus has dropped it: the live corpus
  // carries live work only, so a finished chat you are reading has no row
  // there. The pane's `tabId` prop still names it.
  const ownTabId = myChat?.tabId ?? (tabId || undefined);
  // team-muxpad M4: is this somebody else's chat (watch only)?
  const tabAccess = useTabAccess(ownTabId);
  const readOnlyChat = tabAccess ? !tabAccess.canAct : false;
  const readOnlyOwner = tabAccess?.owner ? displayName(tabAccess.owner) : null;
  // team-muxpad M5: risky actions an agent here is blocked on, awaiting the owner.
  const approvals = usePendingApprovals(ownTabId);

  // Active AND document visible (lib/live-gate): pauses background timers and
  // card resyncs while hidden or backgrounded, and catches up once on return.
  const chatLive = useChatLive(active);

  // Browsers muxpad owns. The machinery lives in the hook; the CARDS are placed
  // in the log below, at the moment each thing happened.
  const {
    moments: liveBrowserMoments,
    open: openBrowser,
    answer: answerBrowser,
    modal: browserModal,
  } = useBrowsers({ by: paneId, tabId: ownTabId ?? '' });
  // Keep this chat mounted while its browser viewer modal is open so the wheel
  // lease renewal timer in BrowserModal is not torn down silently.
  useKeepAliveHold('browser', browserModal !== null);
  // A link tapped in a message opens in a sheet over the chat when the page can
  // be framed, and otherwise is left to its own target=_blank — the OS browser.
  // See lib/link-sheet.
  const [sheetLink, setSheetLink] = useState<string | null>(null);
  const onLinkClick = useCallback((e: React.MouseEvent) => {
    const url = sheetLinkFor(e, window.location.origin);
    if (!url || linkRoute(url, window.location.origin, isMobileLayout()) === 'native') return;
    e.preventDefault();
    setSheetLink(url);
  }, []);
  // Ask about framing as the finger lands, so the click usually knows already.
  const onLinkPointerDown = useCallback((e: React.PointerEvent) => {
    const url = sheetLinkFor(e, window.location.origin);
    if (url && linkRoute(url, window.location.origin, isMobileLayout()) === 'sheet')
      void checkFrame(url, window.location.origin);
  }, []);
  // What this chat did to the outside world — a Slack message sent, and
  // whatever integrations come next. Same shape as the browsers above: the
  // machinery is a poll in the lib, the CARDS are placed in the log at the
  // moment each act happened.
  const liveChatActions = useChatActions(paneId, ACTIONS_POLL_MS, active);
  // ── THE WORK DRAWER ───────────────────────────────────────────────────
  // What this conversation set in motion, on its right-hand side. Closed by
  // default and remembered per pane for as long as the pane is mounted —
  // deliberately NOT persisted: it is a glance, not a layout choice, and a
  // drawer that reopens itself on every visit is furniture.
  const [drawer, setDrawer] = useState<{ tab: 'subchats' | 'artifacts'; paneId: string | null }>({
    tab: 'subchats',
    paneId: null,
  });
  const [drawerOpen, setDrawerOpen] = useState(false);
  // ── THE ROUNDS — and, through them, every child this chat has spawned ──
  // Read HERE, ahead of the drawer, because the drawer needs them too: the
  // corpus carries live work only, and a finished worker's row now arrives
  // with its parent's rounds. Comments on why each effect is shaped as it is
  // stay with it below.
  const myTabId = myChat?.tabId;
  // THE PARENT IS KNOWN WITHOUT THE CORPUS. The corpus carries live work only,
  // so a finished chat — and every child it delivered — may be absent from it;
  // the pane's own `tabId` prop still names the conversation, and that is all
  // the rounds request needs.
  const spawnParent = ownTabId;
  // KEYED BY PARENT, so switching conversations can never draw the previous
  // one's cards for a frame (or for ever, if the new answer fails): an answer
  // for any other parent reads as no answer at all.
  const [roundsHeld, setRoundsHeld] = useState<{ parent: string; rounds: SpawnRoundsByChild }>({
    parent: '',
    rounds: NO_ROUNDS,
  });
  const liveSpawnRounds = roundsHeld.parent === spawnParent ? roundsHeld.rounds : NO_ROUNDS;
  // Hold in-transcript async card/round updates (`spawnRounds`, `browserMoments`,
  // `chatActions`) steady while a touch/momentum fling is in flight, just like
  // `deferredOlder`, then flush once motion settles.
  const [, flushDeferredCards] = useState(0);
  const deferredCardsPending = useRef(false);
  const renderedAsyncCards = useRef<{
    paneId: string;
    spawnRounds: SpawnRoundsByChild;
    browserMoments: typeof liveBrowserMoments;
    chatActions: typeof liveChatActions;
  } | null>(null);
  if (
    !renderedAsyncCards.current ||
    renderedAsyncCards.current.paneId !== paneId ||
    events.length === 0 ||
    !scroll.current?.readerIsMoving()
  ) {
    renderedAsyncCards.current = {
      paneId,
      spawnRounds: liveSpawnRounds,
      browserMoments: liveBrowserMoments,
      chatActions: liveChatActions,
    };
    deferredCardsPending.current = false;
  } else if (
    renderedAsyncCards.current.spawnRounds !== liveSpawnRounds ||
    renderedAsyncCards.current.browserMoments !== liveBrowserMoments ||
    renderedAsyncCards.current.chatActions !== liveChatActions
  ) {
    deferredCardsPending.current = true;
  }
  const spawnRounds = renderedAsyncCards.current.spawnRounds;
  const browserMoments = renderedAsyncCards.current.browserMoments;
  const chatActions = renderedAsyncCards.current.chatActions;
  // ONLY A CHANGE TO ONE OF THIS CHAT'S OWN CHILDREN TRIGGERS A READ. This
  // effect used to run on every corpus change, and the corpus changes whenever
  // ANY agent on the install changes state: measured on the live server, one
  // idle viewer of a coordinator chat (192 children, 2 live) asked for its
  // 237 KB of rounds 47 times a minute at 100–200 ms of server time each — on
  // the single thread every chat open waits behind. The corpus is NOT a
  // dependency here, deliberately: even unforced, every patch re-asked through
  // a 4 s cache, which under forty busy agents is a real read every 4 s.
  const childSignature = useMemo(
    () => spawnRoundsSignature(corpus, spawnParent),
    [corpus, spawnParent],
  );
  // Children the CORPUS knows of, or ones the last answer named — a parent
  // whose workers have all finished has none of the first kind.
  const hasChildren =
    childSignature !== '' || spawnRounds.size > 0 || (spawnRounds.children?.length ?? 0) > 0;
  // biome-ignore lint/correctness/useExhaustiveDependencies: childSignature is the re-read trigger, not an input.
  useEffect(() => {
    // ASKED ONCE FOR EVERY KNOWN PARENT, children in the corpus or not: the
    // corpus no longer carries finished work, so an empty signature no longer
    // means "spawned nothing". After that, a moved signature (a live child's
    // round starting or ending) re-asks, forced past the cache; the loader
    // coalesces changes during a read into a trailing refresh (lib/spawn-rounds).
    if (!spawnParent) return;
    let live = true;
    void loadSpawnRounds(spawnParent, true).then((r) => {
      if (live)
        setRoundsHeld((prev) =>
          prev.parent === spawnParent && prev.rounds === r
            ? prev
            : { parent: spawnParent, rounds: r },
        );
    });
    return () => {
      live = false;
    };
  }, [spawnParent, childSignature]);
  // THE NET UNDER IT: a round can change without its row moving — a silent
  // round marked `failed` at delivery, an orphan closed by the sweep, a late
  // report on a child that has already left the corpus — and no signature can
  // see that. A slow re-ask catches it within a minute.
  useEffect(() => {
    // ONLY FOR THE CONVERSATION ON SCREEN RIGHT NOW (active AND document
    // visible — lib/live-gate). Kept-alive hidden chats and backgrounded
    // browser tabs skip this 60s safety net; the signature effect above still
    // updates whenever a child row actually moves.
    if (!spawnParent || !hasChildren || !chatLive) return;
    let live = true;
    const timer = window.setInterval(() => {
      void loadSpawnRounds(spawnParent).then((r) => {
        if (live)
          setRoundsHeld((prev) =>
            prev.parent === spawnParent && prev.rounds === r
              ? prev
              : { parent: spawnParent, rounds: r },
          );
      });
    }, SPAWN_ROUNDS_NET_MS);
    return () => {
      live = false;
      window.clearInterval(timer);
    };
  }, [spawnParent, hasChildren, chatLive]);
  // THE CORPUS AS THIS CONVERSATION'S CHILDREN SEE IT — live rows, plus the
  // finished children the rounds answer put back. The drawer and the cards
  // read the same list, so a worker cannot be in one and missing from the other.
  const spawnCorpus = useMemo(() => withSpawnChildren(corpus, spawnRounds), [corpus, spawnRounds]);
  const subChats = useMemo(
    () => subChatsOf(spawnCorpus, spawnParent ?? ''),
    [spawnCorpus, spawnParent],
  );
  // ── "RUNNING" MEANS WORK YOU ARE WAITING ON ─────────────────────────────
  //
  // A STANDING worker is excluded. The badge in the corner spins while a child
  // chat runs, and a triage agent that has been going since Tuesday kept it
  // spinning around the clock — so the one signal that says "something is
  // happening" said it permanently, about something nobody was waiting for.
  // In the owner's words, the spinner is "for actions that I sent it off to
  // do", not for the thing that just lives there.
  //
  // The discriminator is the one that already exists: a worker launched with
  // `--deliver=none` reports to nobody, which IS the statement that no one is
  // waiting for it. Nothing new to configure, and the chat that spawns a
  // worker is the one that decides — which is where the decision belongs.
  //
  // They are still in the drawer, still live, still openable. What they no
  // longer do is claim the parent's attention.
  const runningSubs = subChats.filter((s) => subChatIsOpen(s) && !s.chat.standing).length;
  /**
   * A CHILD CHAT IS ON SCREEN, IN THE DRAWER.
   *
   * Which means this pane is visible but is no longer the chat you are
   * talking to — it keeps its scroll position and its history, and gives up
   * the things that belong to whatever is in front of it. Keyboard claim is
   * the one that matters: see the type-to-focus effect.
   */
  /** By tab id — how a stored card finds the chat it was sent to, now. */
  const corpusById = useMemo(() => new Map(corpus.map((c) => [c.tabId, c])), [corpus]);

  /** The query under the caret, trimmed — what everything below keys off. */
  const mentionQuery = mentionRun?.query.trim() ?? '';
  // Only ever the hits for the query being shown. A previous query's results are
  // not "slightly stale", they are a row that sends work to an unrelated chat.
  const mentionHits = useMemo(
    () => hitsFor(mentionSearch, mentionQuery),
    [mentionSearch, mentionQuery],
  );
  /**
   * THE PICKER'S CORPUS: the live one, plus finished history asked for.
   *
   * The shared corpus carries live chats only (lib/tab-lookup says why), and
   * `@` still has to reach a chat archived last month — by NAME (looked up,
   * debounced, under the instant rows) and by what was SAID in it (an archive
   * hit whose pane the live corpus does not hold). A chat you PICKED is kept
   * after the query that found it closes — and refetched by its exact tab id
   * after a reload, never by its (ambiguous) name: `runIsSettled` must still
   * see its name, and `mentionedChats` must still resolve the pick's id at send.
   *
   * The picker, the composer's chips and the send read this. The LOG keeps
   * `corpus`, so this pane's transcript is not redrawn by a lookup.
   */
  const mentionUnresolvedPanes = useMemo(() => {
    const panes = paneIndex(corpus);
    const out: string[] = [];
    for (const hit of mentionHits) {
      const p = hit.session?.pane_id;
      if (p && !panes.has(p) && !out.includes(p)) out.push(p);
    }
    return out;
  }, [corpus, mentionHits]);
  const mentionPickIds = useMemo(() => livePicks.map((p) => p.tabId), [livePicks]);
  const mentionLookup = useTabLookup({
    query: mentionRun ? mentionQuery : '',
    paneIds: mentionUnresolvedPanes,
    tabIds: mentionPickIds,
  });
  const mentionCorpus = useMemo(
    () =>
      mentionLookup.groups.length === 0
        ? corpus
        : toMentionChats(mergeTabGroups(corpusGroups, mentionLookup.groups)),
    [corpus, corpusGroups, mentionLookup.groups],
  );
  // The looked-up rows the live corpus does not hold, ranked UNDER the live
  // ones (see rankLiveThenHistory) so a debounced answer never reorders
  // the rows the keystroke already drew.
  const mentionHistory = useMemo(() => {
    if (mentionCorpus === corpus) return [] as MentionChat[];
    const live = new Set(corpus.map((c) => c.tabId));
    return mentionCorpus.filter((c) => !live.has(c.tabId));
  }, [corpus, mentionCorpus]);
  const mentionNameRows = useMemo(
    () =>
      mentionRun
        ? rankLiveThenHistory(
            corpus,
            mentionHistory,
            (pool) => rankMentions(pool, mentionRun.query, { excludeTabId: ownTabId }),
            (r) => r.chat.tabId,
            MAX_MENTION_ROWS,
          )
        : ([] as MentionRow[]),
    [corpus, mentionHistory, mentionRun, ownTabId],
  );
  const mentionRows = useMemo(
    () =>
      mentionRun
        ? withContentRows(mentionNameRows, mentionHits, mentionCorpus, {
            excludeTabId: ownTabId,
            limit: MAX_MENTION_ROWS,
          })
        : ([] as MentionRow[]),
    [mentionNameRows, mentionHits, mentionCorpus, mentionRun, ownTabId],
  );
  // Open only while there is something to choose. A query that matches nothing
  // must give Enter back to the composer rather than swallow it.
  const mentionOpen = mentionRun !== null && mentionRows.length > 0;
  // ── MEASURE AT THE MOMENT THE NUMBER IS READ ────────────────────────────
  // `--chat-composer-top` is the picker's whole height budget, and it is only
  // refreshed by events: a resize of the composer, or a visualViewport move.
  // Opening the picker is neither, so it renders against whatever the last
  // event left behind — which on a phone is the value from before the
  // keyboard came up. One measure here costs a layout read on a keystroke
  // that was already going to re-render the list.
  useEffect(() => {
    if (mentionOpen) measureRef.current();
  }, [mentionOpen]);
  const mentionSafeCursor =
    mentionRows.length === 0 ? 0 : Math.min(mentionCursor, mentionRows.length - 1);

  /**
   * The content tier — what was SAID, from the archive's FTS index.
   *
   * WHAT to ask for is `nextSearchLimit`'s decision, not this effect's: the
   * thresholds, the first page, and the ONE escalation for a page that came back
   * full without filling the picker are all policy, they are all testable
   * without a composer, and they live beside `withContentRows` which throws most
   * of the answer away. This is the transport: debounce, ticket, 404 latch.
   *
   * It settles rather than loops — the escalated page is the server's own cap, so
   * `nextSearchLimit` returns null once it lands whatever the rows do.
   */
  const mentionWantLimit = nextSearchLimit({
    query: mentionQuery,
    state: mentionSearch,
    rows: mentionRows.length,
    want: MAX_MENTION_ROWS,
    archiveAvailable,
  });
  useEffect(() => {
    mentionTicket.current += 1;
    if (mentionWantLimit === null) {
      setMentionSearching(false);
      return;
    }
    // One request per (query, limit). Without this the escalation would re-fire
    // on every render that still shows a short list.
    const asked = `${mentionQuery}\0${mentionWantLimit}`;
    if (mentionAsked.current === asked) return;
    const mine = mentionTicket.current;
    setMentionSearching(true);
    const timer = window.setTimeout(() => {
      mentionAsked.current = asked;
      api
        .searchMessages(mentionQuery, mentionWantLimit)
        .then((res) => {
          if (mine !== mentionTicket.current) return;
          setMentionSearch({ query: mentionQuery, limit: mentionWantLimit, hits: res.hits });
        })
        .catch((err: unknown) => {
          if (mine !== mentionTicket.current) return;
          if ((err as { status?: number } | null)?.status === 404) setArchiveAvailable(false);
          // An empty answer FOR THIS QUERY, so the tier reports "nothing said
          // this" rather than leaving the previous query's rows up.
          setMentionSearch({ query: mentionQuery, limit: mentionWantLimit, hits: [] });
        })
        .finally(() => {
          if (mine === mentionTicket.current) setMentionSearching(false);
        });
    }, 150);
    return () => window.clearTimeout(timer);
  }, [mentionQuery, mentionWantLimit]);

  /**
   * Recompute the run from the draft and the caret.
   *
   * Called on every change AND on caret movement: a mention is defined by where
   * the caret is (editing one mid-sentence must reopen its picker), not by the
   * end of the string.
   */
  /**
   * Held over a pick, because `keyup` reads the DOM.
   *
   * Picking with Enter happens on keydown: the draft is replaced and the picker
   * closes. The matching KEYUP then fires against a textarea that React may not
   * have re-rendered yet, so the run it computes is the OLD one — and the picker
   * you just closed comes straight back. One frame of suppression is enough,
   * because the caret restore runs in the same frame.
   */
  const mentionJustPicked = useRef(false);

  const syncMentionRun = (text: string, caret: number) => {
    if (mentionJustPicked.current) return;
    const live = nextMentionRun(text, caret, mentionCorpus, mentionDismissed);
    if (!live) {
      if (mentionRun) setMentionRun(null);
      // The `@` this dismissal belonged to is gone (deleted, or the caret left
      // it), so the latch has nothing left to hold shut.
      if (mentionDismissed !== null && !detectMentionRun(text, caret)) setMentionDismissed(null);
      return;
    }
    if (mentionDismissed !== null) setMentionDismissed(null);
    // Only the first `@` of a session pays for the corpus.
    if (!mentionRun) ensureCorpus();
    if (mentionRun?.start !== live.start || mentionRun?.query !== live.query) {
      setMentionRun(live);
      setMentionCursor(0);
    }
  };

  const closeMentions = (dismiss = false) => {
    if (dismiss && mentionRun) setMentionDismissed(mentionRun.start);
    setMentionRun(null);
    // Nothing to clear: the hits are read through `hitsFor`, which answers the
    // query being shown and no other, so closing the run retires them. The
    // state is left as a one-query cache — reopening the same `@…` shows its
    // rows immediately and still refetches.
    setMentionSearching(false);
  };

  /** Insert the picked chat's token and put the caret back where it belongs. */
  const pickMention = (row: MentionRow) => {
    if (!mentionRun) return;
    const next = applyMention(input, mentionRun, row.chat);
    mentionJustPicked.current = true;
    // WHERE THE CARET GOES, SAID BEFORE THE VALUE LANDS.
    //
    // This used to be a `setCaret` inside a `requestAnimationFrame` after the
    // `setInput` below, and that placed the caret TWICE. A value replaced from
    // outside is not an echo, so the composer's reconcile parks the caret at
    // the END of the draft — and for a mention picked MID-SENTENCE the end is
    // wrong by however much was already written. The rAF then dragged it back.
    //
    // Measured in WebKit against the real composer: picking `@Investing` in
    // `Ask @Inv about cash` left the caret at 25 for a whole frame before it
    // landed at 15, and a character typed inside that frame went to the end —
    // `"Ask @Investing about cashX"` rather than `"Ask @Investing Xabout cash"`
    // — with the caret then jumping away from it. A desktop frame is ~16ms and
    // hides this; on iOS the pick is a TAP, the keyboard is mid-animation, and
    // rAF is throttled through that animation, which is why it reads as
    // "sometimes the caret moves" rather than as something reproducible.
    //
    // Naming the caret first collapses the two placements into one, in the same
    // commit that draws the chip. See `caretFor`.
    inputRef.current?.caretFor(next.text, next.caret);
    setInput(next.text);
    // Remember WHICH chat this was, not just what it is called. Re-anchored
    // against the new draft first, so the stored list stays the size of the
    // mentions actually in the composer rather than growing per pick.
    setPicks((cur) => [...repinPicks(next.text, cur), next.pick]);
    closeMentions();
    // The frame of suppression, and NOTHING ELSE in here any more. Picking with
    // Enter happens on keydown; the matching keyup then fires and would
    // recompute the run from a draft React has already replaced, reopening the
    // picker that was just closed. One frame covers that. The caret no longer
    // waits for it — see `caretFor` above — so a late frame is now harmless
    // rather than a caret landing in the wrong place.
    requestAnimationFrame(() => {
      mentionJustPicked.current = false;
    });
  };

  /** Go to a chat — from a picker row's chip, a pill in text, or a card. */
  const openChat = useCallback(
    (chat: { workspaceSlug: string; tabSlug: string }) => {
      void navigate({
        to: '/w/$wsSlug/t/$tabSlug',
        params: { wsSlug: chat.workspaceSlug, tabSlug: chat.tabSlug },
      });
    },
    [navigate],
  );

  /**
   * A SUB-CHAT'S CARD OPENS IT IN THE DRAWER, not as a navigation.
   *
   * Clicking a worker's card used to leave the conversation you were reading —
   * and reading the worker's answer is almost always something you are doing
   * ON BEHALF of the chat you were in, so you then had to come back. The
   * drawer keeps both on screen.
   *
   * Falls through to a navigation for any chat that is NOT one of this one's
   * own workers: a pill naming some other conversation is a place to go, and
   * putting it in this chat's work panel would be a lie about whose work it is.
   */
  const openSubChatOrNavigate = useCallback(
    (chat: { tabId?: string; workspaceSlug: string; tabSlug: string }) => {
      const mine = chat.tabId ? subChats.find((s) => s.chat.tabId === chat.tabId) : undefined;
      if (nested || !mine?.paneId) {
        openChat(chat);
        return;
      }
      setDrawer({ tab: 'subchats', paneId: mine.paneId });
      setDrawerOpen(true);
    },
    [nested, openChat, subChats],
  );

  // What every rendered mention in the log resolves through. Memoized so the
  // transcript re-renders when the corpus lands, not on every frame around it.

  // ── Directed work ─────────────────────────────────────────────────────────
  // Cards for requests this chat has sent to another one. Local echo — see
  // lib/chat-directed for why it cannot be a transcript row.
  const [directed, setDirected] = useState<DirectedWork[]>(() => loadDirected(paneId));
  useEffect(() => {
    setDirected(loadDirected(paneId));
  }, [paneId]);

  // ── Work this chat SPAWNED ────────────────────────────────────────────────
  // The children of this chat, from the corpus — no storage of its own, because
  // a child chat IS the record that a spawn happened. The cards are the
  // conversation's copy of what the sidebar already knows: before this, a spawn
  // made by `muxpad agent new` from inside a pane set `spawned_by` and wrote
  // nothing here, so the parent had no record that it had started anything.
  //
  // ─── A CARD IS A TRANSCRIPT ENTRY, not furniture ─────────────────────────
  // These used to be a block pinned at the foot of the log, above the composer.
  // Live-only, because that block had to be: a finished child's card stayed there
  // forever, so six delivered agents sat permanently between the last message and
  // the composer, saying what the status cell's "2 agents" already said.
  //
  // Placed at the SPAWN instead (`interleaveSpawnCards`, by the child's
  // `created_at`) the constraint goes away and the card becomes what the user
  // asked for: "have that UI component in the chat as an indication that u
  // launched". It scrolls away with the conversation, it keeps the finished ones —
  // that is the record of what this chat started — and its mark says which.
  //
  // ONE list still, and that is load-bearing: the roster below is DERIVED from
  // this one, so the cards and the running count cannot answer "what is this
  // chat running" differently, which is exactly how they drifted before.
  //
  // THE FILTER IS `runningChildren`, NOT `!done`. It used to be the latter, and
  // that shipped a bar reading "4 agents" over one working child, two idle ones
  // and a DEAD one. `done` is retirement — whether the chat has left the live
  // list — and a worker between turns, or one whose runner gave up, is unretired
  // and not running. The pane's `status` is the field that means "is this
  // working", it is what the sidebar spins on, and it is now what this counts.
  // See live-status.ts for the measured scene and ChatPane.liveset.test.tsx for
  // the test that holds all three surfaces to one answer.
  //
  // ─── ROUNDS ────────────────────────────────────────────────────────────────
  // A worker is not one job: `muxpad agent send` revives a retired one and hands
  // it the next. Both cards were anchored to `created_at` and `retired_at`, one
  // pair per TAB, so every round after the first left nothing in the log —
  // measured at five handovers against one pair. `spawnCards` draws a pair per
  // ROUND when it has them, and falls back to the tab pair when it does not
  // (the corpus arrives first, and an older server sends none).
  const spawnedCards = useMemo(
    () => spawnCards(corpus, spawnParent, MAX_SPAWN_CARDS, spawnRounds),
    [corpus, spawnParent, spawnRounds],
  );

  useLayoutEffect(() => {
    // The DOM now has per-round rows. Migrate both memories before the general
    // placement effect can seek a fallback id that no transcript page contains.
    const mem = recallChatScroll(paneId);
    if (mem?.anchorId) {
      const id = resolveSpawnAnchor(mem.anchorId, spawnRounds);
      if (id !== mem.anchorId) rememberChatScroll(paneId, { ...mem, anchorId: id });
    }
    const c = scroll.current;
    const intent = c?.intent();
    if (intent?.at === 'row') {
      const id = resolveSpawnAnchor(intent.id, spawnRounds);
      if (id !== intent.id) c?.dispatch({ t: 'anchor-renamed', from: intent.id, to: id });
    }
  }, [paneId, spawnRounds]);

  /**
   * WHO SENT THE MESSAGES IN THIS CHAT — the mirror of the spawn cards above.
   * Those are work going OUT of this conversation; this is work coming IN.
   *
   * A message delivered by `muxpad agent send` is a REAL user message (muxpad
   * does not write the agent's transcript, it tails the harness's file), so it
   * arrives here as an ordinary bubble with nothing on it to say a coordinator
   * rather than the human typed it. The server records that separately; this
   * joins it back on. See lib/inbound-senders.
   */
  const [inboundSenders, setInboundSenders] = useState<InboundSender[]>(NO_SENDERS);
  /**
   * The newest user bubble's id — the ONLY thing that can make the list stale,
   * and the reason this is not a poll.
   *
   * Keying the fetch on "a user message arrived" bounds it by real deliveries.
   * The obvious alternative — re-asking whenever some bubble is unattributed —
   * would re-ask forever in the common case, because a chat the human types
   * into has unattributed bubbles by definition and always will.
   */
  const newestUserId = useMemo(() => {
    for (let i = events.length - 1; i >= 0; i--) {
      const e = events[i];
      if (e?.kind === 'user') return e.id;
    }
    return null;
  }, [events]);
  /** The newest user id the last fetch was asked for. A DIFFERENT one on the
   *  same tab is a delivery, which is staleness the 4s cache cannot see. */
  const askedForUserId = useRef<{ tab: string; id: string } | null>(null);
  useEffect(() => {
    if (!myTabId || !newestUserId) return;
    const prev = askedForUserId.current;
    const arrived = prev !== null && prev.tab === myTabId && prev.id !== newestUserId;
    askedForUserId.current = { tab: myTabId, id: newestUserId };
    let live = true;
    void loadInboundSenders(myTabId, arrived).then((s) => {
      if (live) setInboundSenders(s);
    });
    return () => {
      live = false;
    };
  }, [myTabId, newestUserId]);
  const inboundByEvent = useMemo(
    () => matchInboundSenders(events, inboundSenders),
    [events, inboundSenders],
  );
  // team-muxpad (identity batch): who typed each human message. Same trigger
  // as the senders above — a new user bubble is the only thing that stales it.
  const team = isTeamShell();
  const [messageAuthors, setMessageAuthors] = useState<MessageAuthor[]>(NO_AUTHORS);
  const askedForAuthors = useRef<{ tab: string; id: string } | null>(null);
  useEffect(() => {
    if (!team || !myTabId || !newestUserId) return;
    const prev = askedForAuthors.current;
    const arrived = prev !== null && prev.tab === myTabId && prev.id !== newestUserId;
    askedForAuthors.current = { tab: myTabId, id: newestUserId };
    let live = true;
    void loadMessageAuthors(myTabId, arrived).then((a) => {
      if (live) setMessageAuthors(a);
    });
    return () => {
      live = false;
    };
  }, [team, myTabId, newestUserId]);
  const authorsByEvent = useMemo(
    () => matchMessageAuthors(events, messageAuthors),
    [events, messageAuthors],
  );
  /**
   * A FOURTH kind of card wants the corpus, and no amount of scanning the text
   * can find it: a message another chat sent here carries no marker at all.
   * That is the point — the prompt the agent receives is untouched — so the
   * recorded senders are the only tell, and they ask for the corpus themselves.
   *
   * Down here rather than beside the other three because it reads
   * `inboundSenders`, which is declared above this line and not above those.
   */
  useEffect(() => {
    if (!transcriptNeedsCorpus && inboundSenders.length > 0) setTranscriptNeedsCorpus(true);
  }, [inboundSenders, transcriptNeedsCorpus]);

  // `inbound` rides the SAME context as the `@` resolver for the same reason it
  // exists: rows are drawn by a memoized component reached from several call
  // sites, and threading a map through all of them would be a prop on every
  // event shape in the file.
  //
  // THE LOG'S CORPUS: live chats, plus exactly the finished chats this OPEN
  // transcript references — never global history, never the picker's search
  // results. The live corpus no longer holds finished chats, so without this a
  // chip, a sender's attribution or a card for one degrades to plain text or a
  // bare name. Every handle is EXACT (lib/transcript-mentions):
  //   · a sent mention's `<muxpad-context>` block       → its tabId
  //   · an inbound message's recorded sender            → its tabId
  //   · a directed card's target                        → its tabId
  //   · a report / directive marker (records a pane)    → its paneId
  // Bounded by the lookup's caps, and not asked until the live corpus has
  // landed — before that every reference would look unknown.
  const transcriptRefKey = useMemo(() => {
    if (corpusGroups.length === 0) return NO_TRANSCRIPT_REFS;
    const liveTabs = new Set(corpus.map((c) => c.tabId));
    const livePanes = paneIndex(corpus);
    // Only USER rows carry any of it: a mention, a delivered report or brief.
    // `mentions` is the normalizer's EXACT record of what a message referenced
    // (its context block is stripped before it gets here).
    const messages: { text: string; mentions?: readonly { tabId: string }[] }[] = [];
    for (const ev of events)
      if (ev.kind === 'user')
        messages.push(ev.mentions ? { text: ev.text, mentions: ev.mentions } : { text: ev.text });
    // NEWEST FIRST, like the messages (the helper reverses those itself), so
    // the 60-id budget keeps recent references rather than the oldest.
    const extraTabIds: string[] = [];
    for (const sender of [...inboundSenders].sort((x, y) => y.at - x.at))
      if (sender.from_tab_id) extraTabIds.push(sender.from_tab_id);
    for (const d of [...directed].sort((x, y) => y.at - x.at)) extraTabIds.push(d.tabId);
    const liveNames = corpus.map((c) => c.tabName.toLowerCase());
    const refs = transcriptRefs(
      {
        messages,
        extraTabIds,
        markerPane: (text) =>
          parseReportMarker(text)?.marker.pane || parseDirectMarker(text)?.marker.pane || null,
      },
      {
        tab: (id) => liveTabs.has(id),
        pane: (id) => livePanes.has(id),
        // Skip a fallback query ONLY when the message names a live chat in
        // full: a live `quarterly-plan` must not hide an archived
        // `quarterly-taxes` just because the two share a first word.
        fullLiveName: (token, lower) =>
          liveNames.some((n) => n.startsWith(token) && lower.includes(`@${n}`)),
      },
    );
    // The fallback's answers are kept only for a chat whose FULL name the
    // transcript mentions — so the texts that produced a token ride along.
    const nameText =
      refs.names.length === 0
        ? ''
        : messages
            .filter((m) => refs.names.some((t) => m.text.toLowerCase().includes(`@${t}`)))
            .map((m) => m.text)
            .join('\n');
    return JSON.stringify({ ...refs, nameText });
  }, [events, corpus, corpusGroups, inboundSenders, directed]);
  const transcriptRefList = useMemo(
    () =>
      JSON.parse(transcriptRefKey) as {
        tabIds: string[];
        paneIds: string[];
        names: string[];
        nameText: string;
      },
    [transcriptRefKey],
  );
  const transcriptLookup = useTabLookup({
    query: '',
    queries: transcriptRefList.names,
    paneIds: transcriptRefList.paneIds,
    tabIds: transcriptRefList.tabIds,
  });
  const transcriptCorpus = useMemo(() => {
    const extra = onlyReferenced(transcriptLookup.groups, transcriptRefList);
    return extra.length === 0 ? corpus : toMentionChats(mergeTabGroups(corpusGroups, extra));
  }, [corpus, corpusGroups, transcriptLookup.groups, transcriptRefList]);
  /** By tab id, from the transcript's corpus — how a directed card finds its target. */
  const transcriptById = useMemo(
    () =>
      transcriptCorpus === corpus ? corpusById : new Map(transcriptCorpus.map((c) => [c.tabId, c])),
    [transcriptCorpus, corpus, corpusById],
  );
  const mentionContext = useMemo(
    () => ({
      corpus: transcriptCorpus,
      open: openChat,
      inbound: inboundByEvent,
      authors: authorsByEvent,
      team,
    }),
    [transcriptCorpus, openChat, inboundByEvent, authorsByEvent, team],
  );
  const spawnedLive = useMemo(
    () =>
      // DEDUPED BY CHILD before it is counted. With rounds a worker appears in
      // several entries — one pair per round — and the bar counts CHATS, not
      // cards. Without this a child with four rounds would read as four agents,
      // which is the same inflation `runningChildren` was introduced to fix.
      runningChildren([...new Map(spawnedCards.map((c) => [c.chat.tabId, c.chat])).values()]),
    [spawnedCards],
  );

  // ── THE REPORT, EXPANDED ──────────────────────────────────────────────────
  // "if I just got a summary of it I'd be bummed that I lost everything."
  //
  // The summary on a report card is an INDEX — three sentences and where the work
  // is. Expanding fetches the child's final turn and renders it in place, under
  // the summary, so a 25 KB research report is readable without leaving the
  // conversation. The head link still goes to the sub-chat: expand to read it
  // here, the link to go there and continue.
  //
  // Both pieces of state are EPHEMERAL and per-device:
  //
  //   · A disclosure is not a preference. Nothing is persisted and nothing is
  //     synced — opening a report on the phone must not open it on the desktop.
  //   · The OPEN SET is keyed by the card's `anchorId`, because a worker draws a
  //     completion entry per round and this set is what says which one you
  //     opened. Keyed by tab id — which is what it was, correctly, while a child
  //     had exactly one — a single tap opened every round's card at once. The
  //     WORK CACHE uses the same entry key: each round has its own answer.
  //   · Not an index (the log grows), not a memo identity (the transcript memo
  //     rebuilds on every corpus patch), not an event id (a card has none).
  //   · Held HERE rather than inside the card, for the reason `expandedGroups` is:
  //     the element tree is rebuilt whenever the transcript or the corpus changes,
  //     and state inside the card would collapse every open report when it did.
  // THE EXPANSION IS GONE, with the caret that opened it. A report is the
  // worker's own one sentence now, so the card shows all of it and there is
  // nothing behind a disclosure — see the completion card below. What the
  // caret used to open (the child's full final message) is what tapping the
  // card gives you, in the chat where the rest of the work is too.

  // Everything this pane resolves through a chat, in one condition. Declared
  // here rather than up with the corpus because a card is one of the three
  // reasons — see the note on `transcriptNeedsCorpus`.
  //
  // …and now a FOURTH, which subsumes the rest: ANY chat may have children, and
  // the only way to find out is to look, so this one is unconditional. That is
  // not the regression it appears to be — the corpus is one shared,
  // single-flight, event-refreshed cache (lib/all-tabs), so it costs one request
  // per app rather than one per pane. The others are kept in the expression
  // because each is a real reason in its own right, and the next person to
  // narrow this needs to see all four.
  const mayHaveSpawnedWork = true;
  const needsCorpus =
    mayHaveSpawnedWork || draftHasAt || transcriptNeedsCorpus || directed.length > 0;
  useEffect(() => {
    if (needsCorpus) ensureCorpus();
  }, [needsCorpus, ensureCorpus]);

  // Which requests have been answered is READ OFF THE TRANSCRIPT, not observed
  // as an event: a report can land while this pane is closed (or on another
  // device), and a card left spinning for a request that came back yesterday is
  // a lie the user has no way to clear.
  const reportedIds = useMemo(() => {
    const ids = new Set<string>();
    for (const ev of events) {
      if (ev.kind !== 'user') continue;
      const id = parseReportMarker(ev.text)?.marker.id;
      if (id) ids.add(id);
    }
    return ids;
  }, [events]);
  useEffect(() => {
    if (reportedIds.size === 0) return;
    setDirected(syncReported(paneId, reportedIds));
  }, [paneId, reportedIds]);

  const [sending, setSending] = useState(false);
  // tone 'info' = transient connection chatter (reconnecting, not connected
  // yet) — rendered as a quiet muted line and auto-cleared when the socket
  // recovers. tone 'danger' = a real failure (turn failed, send rejected)
  // that keeps the loud styling and sticks until the next turn.
  const [notice, setNotice] = useState<{ text: string; tone: 'info' | 'danger' } | null>(null);
  /** See ServerMsg.staleRunner. Not a `notice`: that banner is cleared by the
   *  next turn-done and by every reconnect, and a pane being behind the build
   *  is a standing fact rather than an event — it belongs on the session strip
   *  with the other things that are true about this chat. */
  const [staleRunner, setStaleRunner] = useState(false);
  /** See ServerMsg.host. Null = this machine, and no cell at all. */
  const [remoteHost, setRemoteHost] = useState<string | null>(null);
  // Older-history pagination: the server opens with just the recent tail; we
  // page earlier messages in on scroll-up. `hasMoreOlder` starts true and is
  // corrected by the server's `older-done`.
  const [hasMoreOlder, setHasMoreOlder] = useState(true);
  // Mirror for the closures that outlive a render: the restore effect re-runs
  // only on activation, so it would otherwise seek against whatever
  // `hasMoreOlder` was when the pane became visible and keep asking for pages
  // the server has already said don't exist.
  const hasMoreOlderRef = useRef(true);
  hasMoreOlderRef.current = hasMoreOlder;
  const [loadingOlder, setLoadingOlder] = useState(false);
  /** Older history already received from the server but waiting for touch/glide
   *  motion to settle before prepending into the DOM. Kept outside `body`'s
   *  memo (just like `loadingOlder`) so toggling the out-of-flow spinner never
   *  rebuilds the transcript. */
  const [hasDeferredOlder, setHasDeferredOlder] = useState(false);
  // How many times the reader has asked to go back further than the automatic
  // budget — see lib/history-budget. Each ask grants another whole budget.
  const [olderGrants, setOlderGrants] = useState(0);
  const loadingOlderRef = useRef(false);
  // The in-flight request's safety-net timer — cleared when `older-done` lands
  // (or on unmount/pane switch) so a stale timer can't fire into a LATER
  // request and clear its loading flag mid-flight.
  const olderTimeout = useRef<number | undefined>(undefined);
  // Tool calls collapse to a one-line summary; tapping opens this modal with the
  // full command + output. null = closed.
  const [openTool, setOpenTool] = useState<ToolDetail | null>(null);
  // Media opened full-size in a lightbox. Carries the whole SET the click came
  // from plus the index, so the modal's arrows have somewhere to go — see
  // OpenMedia. null = closed.
  const [openImage, setOpenImage] = useState<{
    items: MediaItem[];
    index: number;
  } | null>(null);

  /**
   * WHAT IS IN FRONT OF THIS CONVERSATION — one value, five named states.
   *
   * Six places used to re-derive this from their own subset of four flags, and
   * both bugs it produced were a MISSING TERM rather than a wrong one: typing
   * went to the parent while a sub-chat was open in the drawer, and the
   * jump-to-latest arrow painted over the drawer. Each site read correct on its
   * own. See lib/pane-foreground.
   */
  const foreground = useMemo(
    () => ({
      active,
      drawerOpen,
      drawerPaneId: drawer.paneId,
      openTool: openTool !== null,
      openImage: openImage !== null,
    }),
    [active, drawerOpen, drawer.paneId, openTool, openImage],
  );
  // Floating "jump to latest" arrow — shown only when scrolled up off the bottom.
  const [showScrollDown, setShowScrollDown] = useState(false);
  // Bumped whenever the document becomes visible again. `active` only tracks
  // muxpad's own hiding (tab/pane/face switches); a browser-tab switch, an
  // iOS app backgrounding or a bfcache restore hide the pane just as
  // thoroughly and must re-anchor the same way.
  const [showEpoch, setShowEpoch] = useState(0);
  // The floating composer overlaps the scroll area, so we reserve its exact
  // measured height as bottom padding — that way, scrolled all the way down, the
  // last message clears the box instead of hiding behind it (the box grows with
  // multi-line input + the mobile safe-area, so a fixed guess isn't enough).
  const composerRef = useRef<HTMLDivElement>(null);
  const [composerH, setComposerH] = useState(0);
  /** The composer's distance from the top of the screen — the mention picker's
   *  real ceiling. See the measure effect. */
  const [composerTop, setComposerTop] = useState(0);
  /** The composer measurement, callable from outside its effect — the picker
   *  re-runs it as it opens, because that is the instant the number is read
   *  and the keyboard may have moved the composer since the last event. */
  const measureRef = useRef<() => void>(() => {});
  // Live assistant text streamed from the headless turn (token-level), shown
  // as a preview until the final message lands in the transcript tail.
  const [streamingText, setStreamingText] = useState('');
  /**
   * The turn's raw stream buffer — every delta of the CURRENT turn, or the
   * whole-turn buffer the session hello restores after a reconnect. Never
   * stripped: `streamingText` is always `streamingPreview(this, ordered, …)`,
   * recomputed whenever either side moves. See streamingPreview for why the
   * old subtract-in-place shape lost the live paragraph on a reconnect.
   */
  const streamBuffer = useRef('');
  // A session whose transcript never shows up (ended, or its file is gone):
  // after a grace period, say so instead of spinning "waiting" forever.
  const [stale, setStale] = useState(false);
  // The message you just sent, shown immediately as a user bubble until the
  // real one lands from the transcript tail (then deduped away).
  const [optimisticUser, setOptimisticUser] = useState<string | null>(null);
  /** The echo currently on screen, and the newest user event when it began.
   *  Together they are "has a user line landed SINCE this echo appeared". */
  const echoedText = useRef<string | null>(null);
  const echoAnchor = useRef<string | null>(null);
  /** Whether that echo is a machine message (a cron fire, a delivery) — it is
   *  retired by its own kind, not by whatever user event happens to be next. */
  const echoIsMachine = useRef(false);
  // Live mirror for the WS handler's closures, which capture state at
  // subscription time. Its one reader is `landedThisTurn`: an echo on screen
  // means the running turn's user line is NOT in `ordered` yet, so nothing has
  // landed for this turn — see that function.
  const optimisticUserRef = useRef<string | null>(null);
  optimisticUserRef.current = optimisticUser;
  /** The last echo THIS client put up from its own composer — so the echo can
   *  carry the same author label the landed row will (team chats label every
   *  person's message, the sender's own included). */
  const ownEcho = useRef<string | null>(null);
  /** The echo the transcript most recently RETIRED, until its turn ends. The
   *  line can land before the stamp that names it, and a stamp arriving for a
   *  message already on screen must not put it up a second time. */
  const landedEcho = useRef<string | null>(null);
  // An agent question awaiting the user (the runner's ask_user tool) —
  // rendered as tappable option chips at the end of the conversation.
  const [question, setQuestion] = useState<PendingQuestion | null>(null);
  // Questions this chat's sub-chats are waiting on — see `worker-question`.
  const [workerQuestions, setWorkerQuestions] = useState<WorkerQuestion[]>([]);
  // Cards whose answer/dismiss is awaiting the server's confirmation. A card is
  // removed by the server's done frame, never by the click — see
  // lib/question-sending for the stale-runner hang that rule prevents.
  const [qSend, setQSend] = useState<SendingState>(emptySending);
  const qSendLive = Object.keys(qSend.sending).length > 0;
  useEffect(() => {
    if (!qSendLive) return;
    const t = setInterval(() => setQSend((s) => expire(s, Date.now())), 1000);
    return () => clearInterval(t);
  }, [qSendLive]);
  // Live per-task subagent progress, keyed by the Task tool-use id.
  const [subagents, setSubagents] = useState<Record<string, SubagentProgress>>({});
  /** Background shell commands running right now (not sub-agents — see the
   *  `background` frame). Zero is the common case and renders nothing. */
  const [backgroundLive, setBackgroundLive] = useState(0);
  /** The live set itself, so the chip can LIST what is running. A command is
   *  known by its task id; `toolUseId` names the Bash call that launched it,
   *  when the SDK told us — the only thing tying it to the transcript. */
  const [backgroundCommands, setBackgroundCommands] = useState<LiveCommand[]>([]);
  /** How recent commands ended, from the server (bounded there). */
  const [backgroundEnded, setBackgroundEnded] = useState<EndedCommand[]>([]);
  /** The last output tail read per task id, for the drawer's command view. */
  const [taskOutputs, setTaskOutputs] = useState<Record<string, TaskOutput>>({});
  // The drawer's command rows: the level set (running), joined to this chat's
  // own Bash tool_uses (what each one IS) and the end records (how it ended).
  const commandRows = useMemo(
    () => backgroundCommandRows(events, backgroundCommands, backgroundEnded),
    [events, backgroundCommands, backgroundEnded],
  );
  /** Ask the agent for one command's output tail. Stable, because the drawer
   *  polls with it from an effect. A closed socket just skips a beat — the
   *  next poll (or the next open) asks again. */
  const drawerTitle =
    backgroundLive > 0
      ? `This chat’s work — ${backgroundLive} background command${
          backgroundLive === 1 ? '' : 's'
        } running${runningSubs > 0 ? `, ${runningSubs} sub-chat${runningSubs === 1 ? '' : 's'}` : ''}`
      : 'This chat’s work — sub-chats and artifacts';
  const readTaskOutput = useCallback((taskId: string) => {
    const sock = wsRef.current;
    if (sock && sock.readyState === WebSocket.OPEN)
      sock.send(JSON.stringify({ t: 'task-output', taskId }));
  }, []);
  // Last progress-frame arrival per task — the staleness horizon for the
  // running-subagents indicator (a background task that's gone silent past
  // it reads as done, not running; its tool_result may never stream here).
  const subagentSeenAt = useRef(new Map<string, number>());
  // Expanded action-run blocks, keyed by the run's first event id.
  // Expanded action-run blocks, keyed by the run's first event id — PERSISTED,
  // because a run the reader had opened collapsing on remount is what made the
  // offset into it meaningless. See recallExpandedRuns.
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(() =>
    recallExpandedRuns(paneId),
  );
  useEffect(() => {
    rememberExpandedRuns(paneId, expandedGroups);
  }, [paneId, expandedGroups]);
  // Runner-pushed session status: model, context fill, available models.
  // null = no runner status yet (TUI-view chats never get one).
  const [agentStatus, setAgentStatus] = useState<AgentStatus | null>(null);
  const [folder, setFolder] = useState<{ cwd: string; hasProject: boolean } | null>(null);

  // ── FORK ──────────────────────────────────────────────────────────────────
  // A new chat beside this one that STARTS WITH THIS ONE'S REAL CONTEXT — the
  // transcript copied on disk into a fresh session id by the server
  // (server/src/chat/session-fork.ts), resumed natively from its first boot.
  // Replaces the old `btw…` prefill, which opened an empty chat and spent a
  // turn re-reading a 200-line tail.
  //
  // A PEER, NOT A SUB-CHAT, and that is still the whole design decision. A
  // sub-chat is work this chat delegated: it reports back into its parent's
  // log and retires itself underneath you when done. A fork is the opposite —
  // a chat YOU intend to sit in alongside the original while the original
  // keeps running untouched. A fork always carries the whole conversation.
  const [forking, setForking] = useState(false);
  const fork = useCallback(async () => {
    if (forking) return;
    setForking(true);
    try {
      const groups = cachedAllTabs() ?? (await loadAllTabs());
      const group = groups.find((g) => g.tabs.some((t) => t.id === tabId));
      if (!group) return;
      const made = await api.forkChat(paneId);
      insertTabRow(group.id, made);
      void navigate({
        to: '/w/$wsSlug/t/$tabSlug',
        params: { wsSlug: group.slug, tabSlug: made.slug },
      });
    } catch (e) {
      setNotice({
        text: e instanceof Error ? `Could not fork: ${e.message}` : 'Could not fork.',
        tone: 'danger',
      });
    } finally {
      setForking(false);
    }
  }, [forking, tabId, paneId, navigate]);
  // Authoritative emptiness, from the server (see the session frame). Starts
  // TRUE — "assume there is history until told otherwise" — so a slow first
  // frame can never flash the alternatives over someone's conversation.
  const [hasMessages, setHasMessages] = useState(true);
  /**
   * Why this pane has no agent, from the session frame. Null = nothing is known
   * to be wrong, which is the normal case.
   *
   * Starts NULL — "assume it is coming up" — because the ordinary create is
   * exactly that: rows first, pty a moment later, and a pessimistic default
   * would flash a failure over every healthy new chat.
   */
  const [provisionError, setProvisionError] = useState<string | null>(null);

  // ── THE COMPOSER DOES NOT WAIT FOR THE AGENT ─────────────────────────────
  // It used to mount on `session.current_sid` — the runner's hello — so a new
  // chat showed a spinner and no field for the whole boot. Measured on the live
  // install: click → composer 3.2–3.9 s, of which ~2.2 s was the runner booting
  // behind a chat the user could already have been typing into.
  //
  // The server has never needed the runner to accept a message: `submitSend`
  // parks it in the pane's queue when no runner is attached and `hello` drains
  // it (ws.ts). So an agent pane that is STARTING — connecting, or bound with no
  // sid yet, inside the grace and with no recorded provisioning failure — gets
  // its composer now, and the send rides the queue (see `deliver`). The cost of
  // the boot moves to the first message, which is where the owner asked for it.
  //
  // Not for a pane the server has already called dead (`provisionError`) or one
  // past the grace (`stale`): those render ChatNoRunner, whose answer is a
  // Start button, not a field that would queue into nothing.
  const agentStarting = agentNative && !session?.current_sid && !stale && !provisionError;
  const composerOpen = Boolean(session?.current_sid) || agentStarting;
  // Fork needs a copyable transcript on disk: Claude, and Codex (best effort).
  // Unsupported backends (Cursor, Antigravity) and empty/remote chats degrade
  // honestly — never silently opening an empty chat.
  const forkCap = forkCapability({
    assistant: session?.assistant,
    currentSid: session?.current_sid,
    hasMessages,
    remoteHost,
  });
  const onForkWhole = useCallback(() => {
    if (!forkCap.canFork) {
      setNotice({
        text: forkCap.reason ?? 'This chat cannot be forked.',
        tone: 'info',
      });
      return;
    }
    void fork();
  }, [forkCap.canFork, forkCap.reason, fork]);
  // The pane's agent mode (Chat / Agent), from the session frame. NULL means
  // "not told yet" and is rendered as NO chip at all — an older server omits
  // the field, and drawing "Agent" for it would put a confident claim about
  // this pane's arrangement on screen with nothing behind it.
  const [mode, setMode] = useState<AgentMode | null>(null);
  // The text of the in-flight send, held so a socket death before the ack
  // can restore it into the composer instead of losing it.
  const pendingText = useRef('');
  /** The draft that just left, remembered SYNCHRONOUSLY — `input` is cleared
   *  by a state update, which is one task too late to stop the second click
   *  of a single gesture. Released by any edit to the composer, and by every
   *  recovery path that puts text back. See lib/one-send. */
  const sendGuard = useRef<SendGuard>(freshGuard());
  const releaseSendGuard = () => {
    sendGuard.current = freshGuard();
  };
  /** What recovery last put back in the composer, so a late ack can undo
   *  it. Null whenever the composer's contents are the user's own. */
  const restoredText = useRef<string | null>(null);
  // Delivery tracking. A send on a half-dead socket (mobile coming back from
  // background) vanishes silently — the browser reports the socket open until
  // the TCP timeout. The server acks every received frame; if neither an ack
  // nor a close arrives in time, we restore the composer instead of spinning
  // on a message that went nowhere.
  const acked = useRef(true);
  const sendWatchdog = useRef<number | undefined>(undefined);
  // Escape hatch to trigger an immediate reconnect from outside the effect
  // (assigned inside it, where the socket machinery lives).
  const reconnectNow = useRef<() => void>(() => {});
  // App-level heartbeat: browsers can't observe ws protocol pings, so the
  // client pings over the JSON channel and treats a missing pong as a zombie
  // socket (mobile networks kill connections without a close event). This
  // catches death while IDLE — the send watchdog only catches it on send.
  const lastPongAt = useRef(0);

  useEffect(() => {
    byId.current = new Set();
    ordered.current = [];
    deferredOlder.current = [];
    setHasDeferredOlder(false);
    pagedIds.current.clear();
    setParkedInPaged(false);
    setEvents([]);
    setSession(undefined);
    setSending(false);
    setNotice(null);
    setOptimisticUser(null);
    ownEcho.current = null;
    landedEcho.current = null;
    echoAnchor.current = null;
    echoedText.current = null;
    echoIsMachine.current = false;
    setQuestion(null);
    setWorkerQuestions([]);
    setQSend(emptySending());
    setSubagents({});
    setHasMoreOlder(true);
    setLoadingOlder(false);
    loadingOlderRef.current = false;
    window.clearTimeout(olderTimeout.current);
    olderTimeout.current = undefined;
    acked.current = true;
    pendingText.current = '';
    restoredText.current = null;
    streamBuffer.current = '';
    setStreamingText('');
    window.clearTimeout(sendWatchdog.current);

    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let attempt = 0;

    const onMessage = (ev: MessageEvent) => {
      let msg: ServerMsg;
      try {
        msg = JSON.parse(typeof ev.data === 'string' ? ev.data : '') as ServerMsg;
      } catch {
        return;
      }
      // ANY server frame proves the socket is alive — a busy server (large
      // transcript read stalling the pong) must not read as a zombie while
      // stream deltas are flowing.
      lastPongAt.current = Date.now();
      // Voice's read-only copy, before any branch below can mutate state. It
      // never renders; it decides what to SAY. A throwing tap must not take
      // the chat down with it.
      for (const tap of frameTaps.current) {
        try {
          tap(msg);
        } catch {
          // a broken voice session is not a broken chat
        }
      }
      if (msg.t === 'session') {
        // Session-id changed under the same pane (/clear starts fresh, a
        // resume rotates ids): the rendered log belongs to the OLD id — wipe
        // it and let the rebound tail re-deliver the new transcript's
        // history (for a resume that includes the carried-over messages; for
        // /clear it's empty, which is the point).
        const newSid = msg.session?.current_sid ?? null;
        if (newSid && renderedSid.current && renderedSid.current !== newSid) {
          byId.current = new Set();
          ordered.current = [];
          deferredOlder.current = [];
          setHasDeferredOlder(false);
          pagedIds.current.clear();
          setParkedInPaged(false);
          setEvents([]);
          setOptimisticUser(null);
          ownEcho.current = null;
          landedEcho.current = null;
          echoAnchor.current = null;
          echoedText.current = null;
          echoIsMachine.current = false;
          setQuestion(null);
          streamBuffer.current = '';
          setStreamingText('');
          setHasMoreOlder(true);
          hasMoreOlderRef.current = true;
        }
        if (newSid) renderedSid.current = newSid;
        // Absent reads as false, which is the point: the server omits the
        // field in the healthy case, and a pane that gets respawned onto the
        // current build clears the cell by the same omission.
        setStaleRunner(msg.staleRunner === true);
        // Absent = local, by the same omission discipline as staleRunner.
        setRemoteHost(typeof msg.host === 'string' && msg.host ? msg.host : null);
        setSession(
          msg.session
            ? {
                current_sid: msg.session.current_sid,
                writer: msg.session.writer,
                view_mode: msg.session.view_mode,
                assistant: msg.session.assistant,
              }
            : null,
        );
        // A (re)connect that lands mid-turn restores the working/Stop state —
        // the turn's frames now broadcast to every socket of the pane, so this
        // socket will get the stream/turn-done too. streamText carries the
        // partial assistant message so far.
        if (msg.turnRunning) {
          setSending(true);
          if (msg.streamText) {
            // The hello's streamText is the WHOLE turn's accumulated buffer —
            // including text that already landed in the transcript. On a
            // same-socket-lifecycle reconnect those landed messages are
            // already rendered (and dedupe away from the history replay), so
            // the preview is the buffer MINUS what has landed, or every text
            // segment of the turn shows twice. (On a fresh remount ordered is
            // still empty → landed is [] → the whole buffer shows, and the
            // history replay below re-derives block by block as it lands.)
            streamBuffer.current = msg.streamText;
            setStreamingText(
              streamingPreview(streamBuffer.current, ordered.current, !!optimisticUserRef.current),
            );
          }
        } else {
          // No turn is running, so there is nothing to preview — and a buffer
          // left over from a turn that finished while we were disconnected
          // would be re-derived into view by the very next events frame.
          streamBuffer.current = '';
          setStreamingText('');
          if (!pendingText.current) {
            landedEcho.current = null;
            setOptimisticUser(null);
          }
        }
        setQuestion(msg.question ?? null);
        setWorkerQuestions(msg.workerQuestions ?? []);
        // Keep in-flight sending locks & unconfirmed notes for cards still
        // listed in this snapshot; drop only keys that are no longer open.
        const openKeys = new Set<string>();
        if (msg.question) openKeys.add(cardKey(msg.question.qid));
        for (const wq of msg.workerQuestions ?? []) openKeys.add(cardKey(wq.qid, wq.from.paneId));
        setQSend((s) => pruneSending(s, openKeys));
        // Mirror the hello exactly: no status means no live runner status —
        // a stale chip would keep offering controls that go nowhere.
        setAgentStatus(msg.status ?? null);
        setFolder(msg.cwd ? { cwd: msg.cwd, hasProject: msg.hasProject ?? false } : null);
        // The pane's mode. Authoritative on every (re)connect and re-pushed
        // whenever it changes anywhere — another device, the CLI, automation
        // — so the chip follows a switch live instead of waiting for a
        // reload. Absent → stay null → no chip (see the state declaration).
        setMode(msg.mode ?? null);
        // Absent (older server) → assume history: never flash the offer.
        setHasMessages(msg.hasMessages !== false);
        // ASSIGNED UNCONDITIONALLY, `?? null`. The server omits the key when
        // provisioning is healthy, and that absence is a meaningful value — it
        // is how a RECOVERY arrives (a later retry landed, or a runner said
        // hello). Guarding on presence would leave a fixed chat showing a dead
        // complaint until the next reload.
        setProvisionError(msg.provisionError ?? null);
        // Server-owned pending queue: authoritative on every (re)connect.
        setQueue(msg.queue ?? []);
        // The session frame is a FULL SNAPSHOT of the server's durable roster,
        // and an EMPTY roster is a meaningful value — the server omits the key
        // when nothing is running. Guarding on presence (`if (msg.subagents)`)
        // meant an emptied roster never overwrote a stale map, so the last
        // subagent of a session could never be cleared by a resync. Assign
        // unconditionally, and rebuild the seen-at map alongside it so it can't
        // leak entries for tasks the snapshot no longer carries.
        {
          const now = Date.now();
          const live = msg.subagents ?? [];
          subagentSeenAt.current = new Map(live.map((p) => [p.toolUseId, p.seenAt ?? now]));
          setSubagents(Object.fromEntries(live.map((p) => [p.toolUseId, p])));
        }
        // A snapshot, like the roster above: absent means none, and assigning
        // unconditionally is what lets the last command clear on a resync.
        setBackgroundLive(msg.background ?? 0);
        setBackgroundCommands(Array.isArray(msg.backgroundCommands) ? msg.backgroundCommands : []);
        setBackgroundEnded(Array.isArray(msg.backgroundEnded) ? msg.backgroundEnded : []);
      } else if (msg.t === 'events') {
        const fresh = msg.events.filter((e) => !byId.current.has(e.id));
        // A subagent's FINISH notice (matched by tool-use-id) ends it — prune
        // its live-detail entry so the map doesn't grow across a long session.
        // (NOT its tool_result: for a background agent that's the immediate
        // launch ack, which would wipe the detail the moment it launches.)
        const finishedNow = fresh
          .filter(
            (e): e is Extract<ChatEvent, { kind: 'notice' }> =>
              e.kind === 'notice' && e.variant === 'task' && !!e.toolUseId,
          )
          .map((e) => e.toolUseId as string);
        if (finishedNow.length) {
          for (const id of finishedNow) subagentSeenAt.current.delete(id);
          setSubagents((m) => {
            if (!finishedNow.some((id) => id in m)) return m;
            const next = { ...m };
            for (const id of finishedNow) delete next[id];
            return next;
          });
        }
        if (msg.phase === 'history') {
          // A snapshot of [historyStart, EOF], not a patch — see
          // mergeHistorySnapshot for the hole and the compaction ghosts that
          // appending through `byId` leaves behind.
          const merged = mergeHistorySnapshot(ordered.current, msg.events);
          if (!merged) return;
          for (const e of msg.events) pagedIds.current.delete(e.id);
          ordered.current = merged.events;
          byId.current = new Set(merged.events.map((e) => e.id));
          if (merged.reset) {
            // Everything the reader had paged in (including any buffered older
            // page waiting on a touch glide) belongs to the pre-reset list, so
            // drop it and reset the paging cursor cleanly.
            deferredOlder.current = [];
            setHasDeferredOlder(false);
            pagedIds.current.clear();
            setParkedInPaged(false);
            setHasMoreOlder(true);
            hasMoreOlderRef.current = true;
          } else if (deferredOlder.current.length > 0) {
            // Keep any still-deferred older events deduped against the new
            // snapshot and registered in `byId` so a post-reconnect `load-older`
            // cannot emit duplicates with colliding `data-eid`s.
            deferredOlder.current = deferredOlder.current.filter((e) => !byId.current.has(e.id));
            for (const e of deferredOlder.current) byId.current.add(e.id);
          }
          // The transcript moved, so re-derive the preview from the untouched
          // buffer. A reconnect's history replay is the case that matters: the
          // hello has already accounted for the turn's landed blocks, and this
          // frame is very largely the same events again — deriving gives the
          // same answer twice instead of consuming the same block twice and
          // emptying the live paragraph. See streamingPreview.
          setStreamingText(
            streamingPreview(streamBuffer.current, ordered.current, !!optimisticUserRef.current),
          );
          setEvents(ordered.current);
          return;
        }
        if (fresh.length) {
          for (const e of fresh) byId.current.add(e.id);
          if (msg.phase === 'older') {
            for (const e of fresh) pagedIds.current.add(e.id);
            // ── NOT WHILE THE READER IS STILL MOVING ──────────────────────
            // A momentum glide fires no input of any kind — only `scroll` —
            // so a prepend landing inside one cannot be told apart from the
            // reader's own travel. Measured in the simulator, it ERASES the
            // glide at every engine anchoring fraction: nothing, half, and in
            // full alike. On a phone that is the reported "scrolling up is
            // chippy and buggy", because scrolling up is precisely what asks
            // for these pages.
            //
            // No discriminator can recover it — the engine's share and the
            // reader's arrive summed into one number. So the collision is not
            // resolved, it is PREVENTED: the rows wait in a buffer, the
            // document stands still for the whole gesture, and they land in
            // one commit once the motion is over. See `inMotion`.
            //
            // The batch is chronological and entirely before the current head,
            // so it prepends wholesale whenever it does land. No geometry is
            // captured: the reader's place is held by their intent (a message
            // id), which the commit subscription re-satisfies against the
            // document as it is AFTER the prepend.
            if (scroll.current?.readerIsMoving()) {
              deferredOlder.current = [...fresh, ...deferredOlder.current];
              setHasDeferredOlder(true);
              return;
            }
            ordered.current = [...fresh, ...ordered.current];
          } else {
            ordered.current = [...ordered.current, ...fresh];
          }
          // Assistant text that just landed in the transcript leaves the
          // streaming preview, or it would render twice until turn end — so
          // re-derive it against the list we just published. Only 'older' pages
          // are excluded: back-scrolled ancient messages must never touch the
          // live preview, and with no user line in the loaded window
          // `landedThisTurn` would count every prepended assistant row as this
          // turn's.
          if (msg.phase !== 'older') {
            setStreamingText(
              streamingPreview(streamBuffer.current, ordered.current, !!optimisticUserRef.current),
            );
          }
          setEvents(ordered.current);
        }
      } else if (msg.t === 'older-done') {
        window.clearTimeout(olderTimeout.current);
        olderTimeout.current = undefined;
        setHasMoreOlder(msg.hasMore);
        setLoadingOlder(false);
        loadingOlderRef.current = false;
      } else if (msg.t === 'send-ack') {
        acked.current = true;
        window.clearTimeout(sendWatchdog.current);
        dropRestoredText();
      } else if (msg.t === 'pong') {
        lastPongAt.current = Date.now();
      } else if (msg.t === 'turn-start') {
        acked.current = true;
        window.clearTimeout(sendWatchdog.current);
        // ONLY IF THIS TURN IS THE ONE WE RESTORED. A turn-start carries the
        // text that started it and is deliberately BARE when nothing did — a
        // cron fire, a wakeup, the queue draining somebody else's message (see
        // `pendingSendText` in ws.ts). Clearing on any turn-start meant the
        // next unrelated turn silently emptied a composer holding a message
        // that was never delivered, and took its "not delivered" notice with
        // it. `send-ack` and `queued` go only to the socket that sent, so for
        // a socket that died this match IS the late evidence.
        if (typeof msg.text === 'string') dropRestoredText(untaggedText(msg.text, isTeamShell()));
        setSending(true);
        // …AND THE NOTICE OUTLIVES AN UNRELATED TURN TOO. A turn starting is
        // normally the end of any connection chatter, but "your message was
        // not delivered" is a statement about a send that is STILL undelivered
        // — `restoredText` is exactly the flag for that — and somebody else's
        // turn starting is not news about it. Clearing it here left the text
        // in the composer with nothing left on screen to explain why.
        if (!restoredText.current) setNotice(null);
        streamBuffer.current = '';
        setStreamingText('');
        pendingText.current = '';
        // ── The queue drain's missing baton ──────────────────────────────────
        // A send that was PARKED (agent busy) is drawn from the server queue:
        // `drainQueue` removes the row and re-broadcasts the queue the instant
        // it relays the text, so the pending bubble disappears — and the user
        // line only appears once the runner has written it to the JSONL and the
        // ~250ms tail poll has picked it up. In between, the message the agent
        // is working on is nowhere on screen: just a working row above an empty
        // spot. The idle-send path is covered by its own optimistic echo; the
        // queued path never set one, and `turn-start.text` (the server's
        // correlation stamp for exactly this message) was being ignored.
        //
        // Setting it again for an idle send must be a no-op — and in a TEAM
        // chat it was not: the stamp is the text as DELIVERED, `[from ohadpr]
        // Test`, so it replaced the echo "Test" with a different string. A
        // different string is a new echo with a new anchor (see the layout
        // effect below), drawn raw — the owner's "message with my name in some
        // prefix" — and, when the line had already landed, an anchor that IS
        // that line, so the copy stayed beside it until turn-done took it
        // away: "then message disappeared". `relabelEcho` keeps the echo that
        // is already this message. A turn nobody started (a cron fire, a
        // wakeup) carries no text and sets nothing.
        if (msg.text) relabelEcho(setOptimisticUser, landedEcho, msg.text, ordered.current);
      } else if (msg.t === 'stream') {
        // Append to the BUFFER and re-derive, rather than appending to the
        // preview. The two only differ when the transcript and the buffer have
        // drifted far enough that `consumeStreamedText` falls back to hiding
        // the preview — and there, appending would show a tail that the next
        // events frame re-derives away again, i.e. flicker. One rule, one
        // answer: the preview is a function of the buffer and the transcript.
        streamBuffer.current += msg.delta;
        setStreamingText(
          streamingPreview(streamBuffer.current, ordered.current, !!optimisticUserRef.current),
        );
      } else if (msg.t === 'turn-done') {
        landedEcho.current = null;
        setSending(false);
        streamBuffer.current = '';
        setStreamingText('');
        setOptimisticUser(null);
        setQuestion((cur) => {
          if (cur) setQSend((s) => settled(s, cardKey(cur.qid)));
          return null;
        });
        // BACKGROUND subagents outlive the turn — keep their progress; the
        // server keeps them rostered too, and each entry leaves on its own
        // finish notice. A failed/STOPPED turn is the exception: it kills
        // background tasks with it (live-verified), and no finish notice will
        // ever arrive for them, so clear the live detail here.
        if (msg.ok === false) {
          setSubagents({});
          subagentSeenAt.current.clear();
        }
        setNotice(msg.ok ? null : { text: msg.error ?? 'turn failed', tone: 'danger' });
        // If you're looking at this pane when the turn finishes, it's already
        // "read" — clear the server's "done, unreviewed" bold immediately so
        // the nav never flickers unread for the pane you're actively watching.
        // (The server marks unread on every unobserved turn-done; being here IS
        // observing.) No-op when the pane already isn't unread.
        //
        // "Looking at" means the DOCUMENT is visible too: a selected chat in a
        // backgrounded browser is still `active`, and acking there erased the
        // mark on every device for a reply nobody saw. Hidden → leave it;
        // TabView's seen-effect acks it when the page becomes visible again.
        if (activeRef.current && documentVisible()) void api.markPaneSeen(paneId).catch(() => {});
      } else if (msg.t === 'question') {
        setQuestion({ qid: msg.qid, questions: msg.questions });
      } else if (msg.t === 'question-done') {
        setQuestion((q) => (q?.qid === msg.qid ? null : q));
        setQSend((s) => settled(s, cardKey(msg.qid)));
      } else if (msg.t === 'worker-question') {
        const wq: WorkerQuestion = { qid: msg.qid, questions: msg.questions, from: msg.from };
        // Upsert: a worker's reconnecting runner re-emits the same qid.
        setWorkerQuestions((list) => [
          ...list.filter((w) => !(w.qid === wq.qid && w.from.paneId === wq.from.paneId)),
          wq,
        ]);
      } else if (msg.t === 'worker-question-done') {
        setWorkerQuestions((list) =>
          list.filter((w) => !(w.qid === msg.qid && w.from.paneId === msg.paneId)),
        );
        setQSend((s) => settled(s, cardKey(msg.qid, msg.paneId)));
      } else if (msg.t === 'queue') {
        // The server-owned pending queue changed (a send parked, drained, or was
        // cancelled — possibly from another device). Render it verbatim.
        setQueue(msg.items);
        // ── A DRAIN HANDS OVER IN ONE COMMIT ──────────────────────────────────
        // When the server relays a queued message it says so on this frame, and
        // the message and the working line go up in the SAME commit that takes
        // its pending row down. Waiting for the runner's turn-start (below) left
        // a round trip in which the tail had neither, so the chat got shorter
        // and then regrew — and a scroll landing in that gap missed by
        // 300-440px. The turn-start that follows sets the same two values again,
        // which is a no-op.
        if (msg.started) {
          setSending(true);
          relabelEcho(setOptimisticUser, landedEcho, msg.started.text);
        }
        // A queued send is a message: the server counts it in
        // agentPaneHasMessages, so a chat with a pending bubble WILL 409 any
        // conversion. Only the session frame used to set this, so a send that
        // arrived from another device left the strip on offer here — inviting
        // a click that could only fail.
        if (msg.items.length > 0) setHasMessages(true);
      } else if (msg.t === 'queued') {
        // Our just-sent message was parked (agent busy / reconnecting). It's now
        // a pending bubble via the `queue` broadcast, so drop only the optimistic
        // echo we showed for the idle-send race — NOT `sending`: the server
        // queued it because a turn is running (or about to, from the drain), so
        // the working state stays honest. The normal busy path set no optimism,
        // so the guard skips it there.
        // Was this the send we optimistically echoed (idle-send race)? Capture
        // before clearing the recovery slot below.
        const wasOurOptimistic = pendingText.current === msg.text;
        acked.current = true;
        window.clearTimeout(sendWatchdog.current);
        dropRestoredText();
        // The server has this message persisted now, so it must NOT be restored
        // into the composer on a later socket close — clear the recovery slot
        // unconditionally (safe: acked is already true, so onclose won't restore
        // anyway). Only drop the OPTIMISTIC bubble when it's ours, so we never
        // wipe a still-running turn's echo — NOT `sending` either (the server
        // queued this because a turn is running/about to drain).
        pendingText.current = '';
        if (wasOurOptimistic) setOptimisticUser(null);
      } else if (msg.t === 'background') {
        setBackgroundLive(msg.live);
        setBackgroundCommands(Array.isArray(msg.commands) ? msg.commands : []);
      } else if (msg.t === 'background-done') {
        const c = msg.command;
        if (c && typeof c.taskId === 'string')
          setBackgroundEnded((prev) =>
            [...prev.filter((e) => e.taskId !== c.taskId), c].slice(-20),
          );
      } else if (msg.t === 'task-output') {
        const { t: _t, taskId, ...rest } = msg;
        if (typeof taskId === 'string')
          setTaskOutputs((prev) => ({ ...prev, [taskId]: { ...rest, at: Date.now() } }));
      } else if (msg.t === 'subagent') {
        const { toolUseId, done } = msg.progress;
        if (done) {
          // A TERMINAL frame. The server has already dropped it from its own
          // roster; inserting it here (which is what happened before this
          // branch existed) left a permanent phantom row per foreground Task —
          // those complete via a tool_result, so the transcript's
          // finish-notice path never covers them either.
          subagentSeenAt.current.delete(toolUseId);
          setSubagents((m) => {
            if (!(toolUseId in m)) return m;
            const next = { ...m };
            delete next[toolUseId];
            return next;
          });
        } else {
          subagentSeenAt.current.set(toolUseId, msg.progress.seenAt ?? Date.now());
          setSubagents((m) => ({ ...m, [toolUseId]: msg.progress }));
        }
      } else if (msg.t === 'status') {
        setAgentStatus((prev) => {
          const next: AgentStatus = {
            model: msg.model,
            ...(msg.activeModel ? { activeModel: msg.activeModel } : {}),
            ...(msg.context ? { context: msg.context } : {}),
            ...(msg.models ? { models: msg.models } : {}),
          };
          // Identical payload → keep the previous object so React skips the
          // re-render (the runner already suppresses no-op frames; this is
          // the client-side belt to its braces).
          return prev && JSON.stringify(prev) === JSON.stringify(next) ? prev : next;
        });
      } else if (msg.t === 'notice') {
        setNotice({ text: msg.message, tone: 'info' });
      } else if (msg.t === 'error') {
        acked.current = true;
        window.clearTimeout(sendWatchdog.current);
        setSending(false);
        // The send was rejected — its message never reaches the transcript,
        // so the optimistic bubble would otherwise stick around forever.
        setOptimisticUser(null);
        pendingText.current = '';
        setNotice({ text: msg.message, tone: 'danger' });
      }
    };

    const connect = () => {
      if (cancelled) return;
      const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
      const ws = new WebSocket(`${proto}//${location.host}/ws/chat/${paneId}`);
      wsRef.current = ws;
      ws.onopen = () => {
        attempt = 0;
        setConnected(true);
        // A recovered socket makes "reconnecting…" chatter stale — clear it
        // (real failures stay until the next turn resolves them).
        setNotice((n) => (n?.tone === 'info' ? null : n));
      };
      ws.onmessage = onMessage;
      ws.onerror = () => {
        try {
          ws.close();
        } catch {
          // ignore; onclose drives the retry
        }
      };
      ws.onclose = () => {
        setConnected(false);
        // Reset the composer while disconnected so it doesn't sit on Stop with
        // a frozen preview. If a turn is still running server-side, the
        // reconnect's session hello (turnRunning) restores the working state,
        // and the turn's frames broadcast to the new socket.
        setSending(false);
        // The buffer goes with the preview: if the turn finished while we were
        // disconnected, the reconnect's hello carries no streamText, and a
        // stale buffer left here would be re-derived into view by the next
        // events frame. The hello restores it when the turn IS still running.
        streamBuffer.current = '';
        setStreamingText('');
        // A send the server never acked died with this socket — put the text
        // back in the composer and drop the optimistic bubble, so the message
        // isn't silently lost (nor blindly re-sent, which could double it).
        if (!acked.current) {
          acked.current = true;
          window.clearTimeout(sendWatchdog.current);
          const lost = pendingText.current;
          pendingText.current = '';
          setOptimisticUser(null);
          if (lost) {
            restoredText.current = lost;
            setInput((prev) => prev || lost);
            // Back in the composer and the user's again: re-sending it is a
            // new message, not the ghost half of the old gesture.
            sendGuard.current = freshGuard();
            setNotice({
              text: 'Connection dropped before the message was sent — try again.',
              tone: 'info',
            });
          }
        }
        if (cancelled) return;
        // Reconnect with backoff — covers server restarts, network blips, and
        // the mobile tab being backgrounded (which drops the socket). Replaying
        // history on reconnect dedupes into byId, so no duplicates.
        retryTimer = setTimeout(connect, Math.min(1000 * 2 ** attempt, 10000));
        attempt += 1;
      };
    };

    // Immediate reconnect if the socket is down — skipping any pending backoff.
    // A socket already up or coming up is left alone; CLOSING too: its onclose
    // will schedule the retry, and connecting now would leave a duplicate.
    const kick = () => {
      if (cancelled) return;
      const rs = wsRef.current?.readyState;
      if (rs === WebSocket.OPEN || rs === WebSocket.CONNECTING || rs === WebSocket.CLOSING) return;
      if (retryTimer) clearTimeout(retryTimer);
      attempt = 0;
      connect();
    };
    reconnectNow.current = kick;
    // Reconnect right away when the tab returns to the foreground, instead of
    // waiting out the backoff (mobile drops the socket while backgrounded).
    const onVisible = () => {
      if (document.visibilityState === 'visible') kick();
    };
    document.addEventListener('visibilitychange', onVisible);
    connect();

    // Heartbeat sweep. Only while visible — a backgrounded tab's socket is
    // expected to die, and the visibilitychange handler reconnects on return.
    const heartbeat = window.setInterval(() => {
      if (cancelled || document.visibilityState !== 'visible') return;
      const sock = wsRef.current;
      if (!sock || sock.readyState !== WebSocket.OPEN) return;
      const pingSentAt = Date.now();
      try {
        sock.send(JSON.stringify({ t: 'ping' }));
      } catch {
        return; // dying socket; onclose drives the retry
      }
      window.setTimeout(() => {
        // No pong since this ping → zombie. Close it; the backoff machinery
        // (plus onVisible) brings up a fresh socket.
        if (!cancelled && wsRef.current === sock && lastPongAt.current < pingSentAt) {
          try {
            sock.close();
          } catch {
            // already closing
          }
        }
      }, 8000);
    }, 20000);

    return () => {
      cancelled = true;
      window.clearInterval(heartbeat);
      if (retryTimer) clearTimeout(retryTimer);
      window.clearTimeout(olderTimeout.current);
      olderTimeout.current = undefined;
      window.clearTimeout(sendWatchdog.current);
      document.removeEventListener('visibilitychange', onVisible);
      const ws = wsRef.current;
      wsRef.current = null;
      ws?.close();
    };
  }, [paneId]);

  // Watchdog: a socket can look OPEN yet be dead (mobile background/network
  // flip) — a send then vanishes with no close event for minutes. Armed by
  // every path that fires a `send` frame; on expiry it PROBES the link rather
  // than assuming, and only restores the composer (and closes the zombie, since
  // a close on a dead link can dawdle in CLOSING) when the probe goes
  // unanswered. The verdict table is in lib/send-watchdog.
  //
  // FIRST_WAIT is how long an ack may take before it is worth asking. It was
  // the whole watchdog at 6s, and 6s of a busy server became an ordinary
  // event — which is how a dead-socket detector started firing on live ones.
  // PROBE_GRACE is how long a pong may take, and is deliberately short: the
  // link either answers or it does not.
  const FIRST_WAIT_MS = 6000;
  const PROBE_GRACE_MS = 3000;
  const armSendWatchdog = (text: string) => {
    restoredText.current = null;
    acked.current = false;
    window.clearTimeout(sendWatchdog.current);
    let probes = 0;
    /** Ask the link directly, rather than inferring it from the clock. See
     *  lib/send-watchdog: a slow ack and a dead socket are only the same
     *  observation if you decline to look any further. */
    const probe = () => {
      if (acked.current) return;
      const sock = wsRef.current;
      const probedAt = Date.now();
      if (sock && sock.readyState === WebSocket.OPEN) {
        try {
          sock.send(JSON.stringify({ t: 'ping' }));
        } catch {
          // A socket that cannot even be written to is the dead case.
        }
      }
      sendWatchdog.current = window.setTimeout(() => {
        const verdict = watchdogVerdict({
          acked: acked.current,
          socketOpen: wsRef.current?.readyState === WebSocket.OPEN,
          pongSinceProbe: lastPongAt.current >= probedAt,
          probes,
        });
        if (verdict === 'wait') return;
        if (verdict === 'probe') {
          probes += 1;
          probe();
          return;
        }
        acked.current = true;
        pendingText.current = '';
        setSending(false);
        setOptimisticUser(null);
        // Remember what we put back, so a late ack can take it away again —
        // the server may have had the message all along and answered over the
        // next socket.
        restoredText.current = text;
        setInput((prev) => prev || text);
        sendGuard.current = freshGuard();
        setNotice({ text: 'Message not delivered — reconnecting. Try again.', tone: 'info' });
        try {
          wsRef.current?.close();
        } catch {
          // already closing
        }
      }, PROBE_GRACE_MS);
    };
    sendWatchdog.current = window.setTimeout(probe, FIRST_WAIT_MS);
  };

  /**
   * A RESTORE THAT TURNED OUT TO BE WRONG, TAKEN BACK.
   *
   * `acked` is a one-way latch — it stops the watchdog firing twice — so an ack
   * arriving after a restore used to be ignored entirely, and the text sat in
   * the composer beside its own sent copy. That is the half of this bug that
   * survives even a perfect liveness probe: the socket really did die, the text
   * really was restored, and the server really did have the message.
   */
  const dropRestoredText = (onlyIfMatches?: string) => {
    const restored = restoredText.current;
    if (!restored) return;
    // A caller that names the delivered text is claiming "this specific send
    // landed"; anything else is a different message and must not take the
    // composer with it.
    if (onlyIfMatches !== undefined && onlyIfMatches.trim() !== restored.trim()) return;
    restoredText.current = null;
    setInput((prev) => composerAfterLateAck(prev, restored));
    setNotice((prev) =>
      prev && /not delivered|Connection dropped before the message was sent/i.test(prev.text)
        ? null
        : prev,
    );
  };

  // The pending send queue is owned by the SERVER now, not this component: the
  // server persists it, drains it one message per turn (even with no browser
  // open), and broadcasts the full list on every change. We just render what it
  // sends — so the queue survives a reload, follows the user across devices, and
  // can never be dropped in transit. Populated from `session`/`queue` frames.
  const [queue, setQueue] = useState<QueuedItem[]>([]);

  // Fire a composed message onto the live socket with optimistic echo. The
  // server decides whether it runs now or is queued; a `queued` frame comes
  // back for the latter and clears this optimism (the pending bubble takes
  // over). Returns false (leaving the draft intact) if the socket isn't open.
  const dispatchSend = (outgoing: string): boolean => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    pendingText.current = outgoing;
    ownEcho.current = outgoing;
    landedEcho.current = null;
    setOptimisticUser(outgoing); // show it immediately, don't wait for the transcript
    ws.send(JSON.stringify({ t: 'send', text: outgoing }));
    // Your own message lands at the end, so that is where you go — see `sent`.
    scroll.current?.dispatch({ t: 'sent' });
    setParkedInPaged(false);
    setNotice(null);
    setSending(true);
    armSendWatchdog(outgoing);
    return true;
  };

  // Cancel a still-pending message before it runs. Only acts on a live socket:
  // the server owns the queue, so optimistically hiding a bubble whose cancel
  // never reached the server would show it as gone while it still runs. Returns
  // whether the cancel was actually sent. The server's `queue` broadcast is the
  // authoritative confirmation (and re-adds the bubble if we were wrong).
  const cancelQueued = (id: string): boolean => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      setNotice({ text: 'Reconnecting — try again in a moment.', tone: 'info' });
      reconnectNow.current();
      return false;
    }
    ws.send(JSON.stringify({ t: 'queue-cancel', id }));
    setQueue((q) => q.filter((x) => x.id !== id));
    return true;
  };

  // Edit a queued message: cancel it and pull its text + attachments back into
  // the composer. Attachment thumbnails are re-derived from their served URLs
  // (the bytes live on the server), so this works even on a fresh reload where
  // no local blob preview exists. Only repopulate the composer if the cancel
  // actually went out — otherwise the item still runs server-side AND sits in
  // the composer, inviting a duplicate send.
  const editQueued = (item: QueuedItem) => {
    if (!cancelQueued(item.id)) return;
    const parts = splitMessageAttachments(untaggedText(item.text, isTeamShell()));
    const prose = parts
      .filter((p): p is Extract<MessagePart, { kind: 'text' }> => p.kind === 'text')
      .map((p) => p.text)
      .join('')
      .trim();
    const atts = parts
      .filter((p): p is Exclude<MessagePart, { kind: 'text' }> => p.kind !== 'text')
      // An <img> is only right for an IMAGE: a video or a pdf pulled back into
      // the composer would draw a broken-image glyph, which is the same defect
      // the extension label above fixes for a fresh pick.
      .map((p) => ({
        path: p.path,
        name: p.name,
        url: p.kind === 'media' && p.media === 'image' ? p.url : null,
      }));
    setInput((cur) => (cur.trim() ? `${prose}\n${cur}` : prose));
    // Already uploaded — they enter the same chip list as finished items, with
    // the SERVED url as their preview (the bytes are on the server, so this
    // works on a fresh reload where no local blob exists).
    if (atts.length) {
      const ids = uploader.adopt(atts.map((a) => ({ name: a.name, path: a.path })));
      ids.forEach((id, i) => {
        const a = atts[i];
        if (a)
          previews.current.set(id, {
            url: a.url,
            kind: (a.name.split('.').pop() ?? 'file').slice(0, 4).toUpperCase(),
          });
      });
    }
    inputRef.current?.focus();
  };

  // `directWork` lived here: it sent a leading `@Name <text>` to that chat and
  // put a pending card in this one. Removed with the routing rule it served —
  // a mention is CONTEXT now (see the send path below and
  // shared/src/chat-context.ts), and handing work to another chat is something
  // you ask for, which the agent does with `muxpad agent send`.
  //
  // The CARDS and their report parsing stay: old cards must still render, and
  // an agent-initiated `<muxpad-direct>` message still draws one.

  /**
   * Put a composed message on the wire — the socket rules, in ONE place.
   *
   * Returns false when nothing was sent, so the caller can keep whatever it
   * was holding.
   */
  const deliver = (outgoing: string): boolean => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      // Don't fire into a dead socket (the browser would drop it silently).
      // Keep the text (and chips) where they are, kick a reconnect, retry.
      setNotice({ text: 'Reconnecting — try again in a moment.', tone: 'info' });
      reconnectNow.current();
      return false;
    }
    if (sending || !session?.current_sid) {
      // Agent busy — or not booted yet (see `composerOpen`) → hand it to the
      // server to queue. No optimistic turn state;
      // the server's `queue` broadcast renders the pending bubble. The message
      // is persisted server-side, so it's safe even if we close the tab now.
      // Track it as the pending send so BOTH the watchdog and a hard `onclose`
      // can restore it if no ack comes back — without this, a socket that closes
      // before `send-ack` drops the message silently (onclose reads pendingText).
      // send-ack (fired for queued sends too) clears both on a live socket.
      pendingText.current = outgoing;
      ws.send(JSON.stringify({ t: 'send', text: outgoing }));
      // The queued bubble renders at the end too — same reason as `dispatchSend`.
      scroll.current?.dispatch({ t: 'sent' });
      setParkedInPaged(false);
      armSendWatchdog(outgoing);
    } else {
      // Idle → optimistic send (instant echo + working state). If the server
      // turns out to be busy (reconnect race), its `queued` frame reconciles.
      dispatchSend(outgoing);
    }
    return true;
  };
  const deliverRef = useRef(deliver);
  deliverRef.current = deliver;
  const onCardChangeRequest = useCallback((text: string) => {
    setInput((cur) => (cur.trim() ? `${text}\n${cur}` : text));
    // Focus it: a draft that appeared somewhere off the bottom of a
    // phone screen with no caret in it reads as nothing happening.
    (composerRef.current?.querySelector('[contenteditable]') as HTMLElement | null)?.focus();
  }, []);
  const onCardRemoved = useCallback((text: string) => {
    if (!deliverRef.current(text)) setInput((cur) => (cur.trim() ? cur : text));
  }, []);

  const sendMessage = () => {
    const text = input.trim();
    // Sending retires a search highlight: it is the clearest possible statement
    // that you are done reading the result you were brought here for. Covers
    // the paths `onChange` doesn't — dictation, and the mobile send button.
    clearJump();
    closeMentions();
    // Whatever happens below, the composed text is leaving (or being answered
    // Attachment paths ride along at the END of the message — the agent reads
    // the path, not the pixels. The draft box stays clean prose.
    // ONLY WHAT LANDED. A queued or failed item has no path, and a message
    // carrying `undefined` would reach the agent as a broken reference.
    const attachmentPaths = chips
      .filter((c) => c.state === 'done' && c.path)
      .map((c) => c.path as string);
    if (!text && attachmentPaths.length === 0) return;
    // While a question card is showing, the composer IS the free-text answer
    // — a normal send would silently queue behind the blocked turn and
    // vanish until it ends (the tool description promises typed answers).
    if (question) {
      if (!text) return;
      if (qSend.sending[cardKey(question.qid)]) return;
      if (
        answerQuestion(
          question.qid,
          question.questions.map((q) => ({ question: q.question, answers: [text] })),
        )
      ) {
        setInput('');
      }
      return;
    }
    // ── A MENTION IS CONTEXT, NEVER A ROUTE ────────────────────────────────
    // A leading `@Name` used to send the rest of the draft to THAT chat instead
    // of this one. Reported by the user who hit it: "I wrote you a message and
    // mentioned another tab, and what you did was take what I wrote and send it
    // to that tab."
    //
    // One rule can only ever do one thing with a mention, and that rule picked
    // the rarest one. The common intent is the opposite — here is a chat, it is
    // relevant, work out what to do about it — and the agent reading the message
    // CAN work that out: read its tail, summarise it, search it, ask it
    // something, or notice that the sentence only needed the name. It also fails
    // expensively: the words go somewhere nobody is looking, and the sender
    // learns about it when something else answers.
    //
    // So the message always stays here, and instead it carries the handles for
    // whatever it mentioned — ids rather than the characters `@Investing`, which
    // are guesswork the moment two chats are called "Main". Directing work is
    // still possible and is now something you ASK for; the agent has
    // `muxpad agent send`.
    const mentioned = mentionedChats(input, mentionCorpus, livePicks);
    const outgoing = withMentionContext(composeOutgoingMessage(text, attachmentPaths), mentioned);
    // THE SAME GESTURE, COUNTED TWICE, IS NOT TWO MESSAGES. See lib/one-send:
    // this draft is already gone, and the composer has not been edited since.
    if (isDoubleFire(sendGuard.current, outgoing, Date.now())) return;
    sendGuard.current = { text: outgoing, at: Date.now() };
    if (!deliver(outgoing)) {
      // Nothing left; the draft is still the user's to re-send.
      releaseSendGuard();
      return;
    }
    setInput('');
    clearChips();
  };
  const requireOpenSocket = (): WebSocket | null => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      setNotice({ text: 'Reconnecting — try again in a moment.', tone: 'info' });
      reconnectNow.current();
      return null;
    }
    return ws;
  };
  const stop = () => {
    const ws = requireOpenSocket();
    if (!ws) return;
    ws.send(JSON.stringify({ t: 'stop' }));
  };

  const answerQuestion = (
    qid: string,
    answers: Array<{ question: string; answers: string[] }>,
  ): boolean => {
    const ws = requireOpenSocket();
    if (!ws) return false;
    ws.send(JSON.stringify({ t: 'answer', qid, answers }));
    // NOT optimistic — the same rule as dismiss (lib/question-sending). This
    // used to drop the card on click, so an answer lost to a socket blip, or
    // one that followed an unconfirmed dismiss to a runner that ignored it,
    // left the worker blocked with no card to retry from until a reload. The
    // card goes on the server's question-done, which also clears it on every
    // other device.
    setQSend((s) => markSending(s, cardKey(qid), 'answer', Date.now()));
    return true;
  };
  /**
   * Close a question WITHOUT answering. The agent is told, explicitly, that
   * the user dismissed it — distinct from an answer and from a Stop — so it
   * can carry on with a safe default or stop and say what it needs. `pane` is
   * set for a sub-chat's routed question: the frame goes to THAT worker.
   */
  //
  // NOT OPTIMISTIC. The card is marked sending and stays until the server's
  // done frame: a runner on an older build ignores `dismiss`, and removing the
  // card on click would have hidden a question the worker is still blocked on.
  const dismissQuestion = (qid: string, pane?: string): boolean => {
    const ws = requireOpenSocket();
    if (!ws) return false;
    ws.send(JSON.stringify({ t: 'dismiss', qid, ...(pane ? { pane } : {}) }));
    setQSend((s) => markSending(s, cardKey(qid, pane), 'dismiss', Date.now()));
    return true;
  };
  const answerWorkerQuestion = (
    wq: WorkerQuestion,
    answers: Array<{ question: string; answers: string[] }>,
  ): boolean => {
    const ws = requireOpenSocket();
    if (!ws) return false;
    ws.send(JSON.stringify({ t: 'answer', qid: wq.qid, answers, pane: wq.from.paneId }));
    // Same rule as dismiss: the root is relaying to a runner it cannot see,
    // and the server drops an answer it cannot route. Only its done frame
    // proves the worker got it.
    setQSend((s) => markSending(s, cardKey(wq.qid, wq.from.paneId), 'answer', Date.now()));
    return true;
  };

  // File picker → upload via the same attachments endpoint the TUI composer
  // uses; each upload becomes a composer chip whose path is appended at send
  // (exactly like paste — the path is NEVER spliced into the draft, or it would
  // ride out twice and render the image twice).
  //
  // ── WHY NOT image/* ─────────────────────────────────────────────────────────
  // This was an image picker, and the server never was: the upload route has
  // always taken pdf, txt, md, csv, json, zip and the rest, and the chat has a
  // file-chip renderer for exactly those. The `accept` attribute was the only
  // thing standing in the way — and on iOS an image-only `accept` also
  // SUPPRESSES the Files and iCloud options in the share sheet, which is why
  // the phone offered only Photo Library and Take Photo. Naming the extensions
  // the server accepts restores the full native sheet and keeps the OS greying
  // out anything the upload would have rejected afterwards.
  const onPickFiles = async (e: ChangeEvent<HTMLInputElement>) => {
    const el = e.target;
    // Accept exactly what the server upload route accepts: a known MIME, or a
    // known filename extension when the provider reports no type (HEIC
    // pickers, some Android providers, and iOS Files for several document
    // types all hand over type=''). Dropping anything is LOUD — a silently
    // swallowed pick reads as "the app is broken".
    const all = Array.from(el.files ?? []);
    const files = all.filter(
      (f) => attachmentExtForMime(f.type) !== null || attachmentExtFromName(f.name) !== null,
    );
    if (files.length < all.length) {
      const skipped = all.filter((f) => !files.includes(f)).map((f) => f.name);
      setNotice({
        text: `skipped ${skipped.join(', ')} — muxpad accepts ${ATTACHMENT_EXTENSIONS.join(' ')}`,
        tone: 'danger',
      });
    }
    el.value = ''; // reset so re-picking the same file still fires onChange
    if (files.length === 0) return;
    // NOT AWAITED, AND NOT SEQUENTIAL. The chips exist on this frame — the
    // pick's receipt — and the queue runs two transfers at a time behind them.
    // A failure is no longer a toast that scrolls away either: it stays on the
    // chip, with the file still in hand, one tap from a retry.
    enqueueUploads(files.map((f) => ({ file: f, name: f.name || 'image.png' })));
    inputRef.current?.focus();
  };

  // Pasting/picking an image uploads it to the pane's attachment dir and
  // appends the returned path to the message (Claude reads the path, not the
  // pixels). Each upload also leaves a persistent preview chip beside the
  // composer, so you can see the image that went in for as long as its path is
  // still in the draft. The blob URL gives an instant thumbnail without a
  // round-trip; it is revoked when the chip drops.
  // ── ATTACHMENTS ARE A QUEUE, AND THE CHIPS ARE ITS VIEW ────────────────────
  // They used to be a list of FINISHED uploads: a chip existed only once its
  // file had landed, so picking five photos drew nothing at all until the
  // first one completed. The queue (lib/upload-queue) owns the whole life of
  // each file — queued, uploading with bytes, done, failed, canceled — and the
  // row below the composer renders it, so the pick has a receipt immediately
  // and a 300 MB video has a bar instead of a spinner.
  const [chips, setChips] = useState<UploadItem[]>([]);
  // Unsent composer work and an unanswered question keep this chat mounted past
  // the keep-alive cap (lib/tab-keepalive): UploadQueue aborts in-flight
  // uploads and clears chips on unmount, and an open ask_user prompt is where
  // the user is coming back to answer.
  useKeepAliveHold('draft', input.trim() !== '' || chips.length > 0);
  useKeepAliveHold('question', question !== null || workerQuestions.length > 0);
  // Per-item preview, kept OUT of the queue: an object URL is a browser
  // resource with a lifetime, and the queue is a tested value with none. Keyed
  // by item id, revoked when the item leaves.
  const previews = useRef(new Map<string, { url: string | null; kind: string }>());
  const uploadQueue = useRef<UploadQueue | null>(null);
  if (!uploadQueue.current)
    uploadQueue.current = new UploadQueue(
      (file, name, handlers) =>
        api.uploadAttachment(paneId, file, name, {
          onProgress: handlers.onProgress,
          signal: handlers.signal,
        }),
      (items) => setChips(items),
    );
  const uploader = uploadQueue.current;
  const dropPreview = (id: string) => {
    const p = previews.current.get(id);
    if (p?.url) URL.revokeObjectURL(p.url);
    previews.current.delete(id);
  };
  /** Queue files, and remember how to draw each one. */
  const enqueueUploads = (files: { file: File | Blob; name: string }[]) => {
    const ids = uploader.add(files);
    ids.forEach((id, i) => {
      const f = files[i];
      if (!f) return;
      // An <img> pointed at a PDF renders a broken-image glyph, which is how
      // every non-image attachment used to look. Only images get a thumbnail;
      // everything else gets its extension, drawn as a label.
      const isImage = (f.file as File).type?.startsWith('image/') ?? false;
      // GUARDED, because a thumbnail is a nicety and an upload is not. Object
      // URLs are absent in jsdom and can throw for an exotic blob; letting
      // that escape would take the whole pick down with it — the files would
      // never be queued at all, to spare them a preview.
      let url: string | null = null;
      if (isImage)
        try {
          url = URL.createObjectURL(f.file);
        } catch {
          url = null;
        }
      previews.current.set(id, {
        url,
        kind: (f.name.split('.').pop() ?? 'file').slice(0, 4).toUpperCase(),
      });
    });
    return ids;
  };
  const removeChip = (id: string) => {
    dropPreview(id);
    uploader.remove(id);
  };
  const clearChips = () => {
    for (const id of [...previews.current.keys()]) dropPreview(id);
    uploader.clear();
  };
  useEffect(
    () => () => {
      for (const p of previews.current.values()) if (p.url) URL.revokeObjectURL(p.url);
      previews.current.clear();
      uploadQueue.current?.clear();
    },
    [],
  );
  const uploads = summarize(chips);
  // The send button waits for the bytes. Sending mid-upload would drop the
  // attachment silently — the message goes with the paths that happen to
  // exist — and silently dropping an attachment is the failure this whole
  // change is about. Cancel is one tap away on every chip if the wait is not
  // wanted.
  const uploadsInFlight = uploads.active > 0;
  /**
   * The button is enabled exactly when pressing it would do something.
   *
   * It used to ask `!input.trim() && chips.length === 0` while `sendMessage`
   * asked for text OR an attachment that is `done` with a path. Those disagree
   * on a case that happens: an upload fails, its chip stays in the row so the
   * failure is visible, nothing is uploading any more — and Send renders
   * ENABLED over an empty composer and then does nothing, because the guard
   * refuses it. One function answers for both now (lib/upload-queue).
   */
  /**
   * ── A REBASE IS NOT A BACKGROUND CHORE ────────────────────────────────
   *
   * It replaces the agent under this conversation. Anything typed while it
   * runs would be sent into a session that is about to stop existing, so the
   * composer is shut for the duration — "i wouldn't want new messages to be
   * sent in at that time".
   *
   * And it is REFUSED outright while this chat has work running. A rebase
   * kills background subagents and the sub-chats this pane started; offering
   * it at that moment is offering to throw away work the user can see
   * happening in the drawer.
   */
  const [rebasing, setRebasing] = useState(false);
  const rebaseBlocked = runningSubs > 0 || backgroundLive > 0;
  const rebase = useCallback(
    (agentMode?: AgentMode) => {
      if (rebasing || rebaseBlocked) return;
      setRebasing(true);
      api
        .rebasePane(paneId, agentMode)
        .then((r) => {
          // The new runner's hello re-renders this pane from the rebased
          // session. Nothing to do here but let go of the lock.
          //
          // …AND SAY WHICH REBASE IT WAS. `auto` promises the best available
          // and there are two, so a flat "Rebased" is a claim the server did
          // not always make: a chat on another machine gets its PROCESS
          // replaced (today's instructions, history intact) but not its
          // transcript rewritten, because that file is on the other host. The
          // CLI has reported this since the beginning; the button said nothing,
          // which is how a partial result reads as a complete one.
          setNotice({
            text: r?.fallback
              ? `Restarted on today’s instructions — ${r.fallback}.`
              : 'Rebased — this chat is running on today’s instructions.',
            tone: 'info',
          });
        })
        .catch((e: unknown) => {
          // NOT NOW IS NOT A FAILURE. The server refuses a rebase while a turn
          // is in flight, messages are queued, or a sub-chat is still working —
          // each of those would be lost inside the rebase, and each clears on its
          // own in a moment. Its sentence already says which one it is and what
          // to do, so it is shown as it is, as a warning rather than an error.
          if (e instanceof ApiError && e.code === 'busy') {
            setNotice({ text: `Not yet — ${e.message}.`, tone: 'info' });
            return;
          }
          setNotice({
            text: `Rebase failed, nothing was changed: ${e instanceof Error ? e.message : 'unknown'}`,
            tone: 'danger',
          });
        })
        .finally(() => setRebasing(false));
    },
    [paneId, rebasing, rebaseBlocked],
  );

  const canSend = canSendDraft(input, chips) && !rebasing;
  /**
   * WHAT WENT WRONG, IN WORDS, STILL ON SCREEN.
   *
   * The old failure surface was a notice that said the file and the server's
   * sentence — which was itself the fix for "uploading videos just fails
   * silently". A tooltip on a 52px tile would have quietly undone that: nobody
   * hovers a chip to discover that their upload died. So a failure line keeps
   * saying it, in text, and it does not time out — it is cleared by retrying
   * or removing the chip, which are the two things that resolve it.
   */
  const firstFailure = chips.find((c) => c.state === 'error');
  const failureLabel = firstFailure
    ? `${firstFailure.name} failed: ${uploadError(new Error(firstFailure.error ?? ''))}${
        uploads.failed > 1 ? ` (+${uploads.failed - 1} more)` : ''
      }`
    : '';

  const onPaste = (e: React.ClipboardEvent<HTMLDivElement>) => {
    const data = e.clipboardData;
    if (!data) return;
    const { imageOnly, imageItems } = splitClipboard(data);
    if (imageItems.length === 0) return; // plain text — default paste
    // Swallow the event: the async upload finishes after the default paste
    // would have run, so we insert both path(s) and any companion text
    // ourselves for a deterministic order (macOS bundles a transient file://
    // URL with screenshots; companionTextForImagePaste drops it).
    e.preventDefault();
    const text = imageOnly ? '' : companionTextForImagePaste(data.getData('text/plain'));
    const blobs = imageItems.map((item) => item.getAsFile()).filter((b): b is File => b !== null);
    void (async () => {
      const queued: { file: File | Blob; name: string }[] = [];
      for (const blob of blobs) {
        const ext = imageExtForMime(blob.type);
        if (!ext) {
          // A format the pipeline can't render end-to-end (e.g. image/heic) —
          // uploading it would leave a raw-path message and a 400ing GET.
          setNotice({ text: `unsupported image type: ${blob.type}`, tone: 'danger' });
          continue;
        }
        queued.push({ file: blob, name: `pasted${ext}` });
      }
      enqueueUploads(queued);
      // Only companion text goes into the draft — the image path is NOT
      // inserted. Attachments live as removable preview chips and are appended
      // to the message at send time, so the composer stays clean prose.
      if (text.trim()) {
        setInput((prev) => `${prev}${prev && !prev.endsWith(' ') ? ' ' : ''}${text.trim()} `);
        // Same reason as editQueued: a programmatic setInput fires no onChange,
      }
      inputRef.current?.focus();
    })();
  };

  // ── RE-ENTRY (DECLARED BEFORE THE COMMIT PLACEMENT EFFECT) ────────────────
  // Becoming visible is an INPUT, and it MUST run before the general commit
  // placement effect below: otherwise an `active` false -> true transition,
  // `showEpoch` iOS resume, or `paneId` switch runs `place()` and
  // `syncScrollDownArrow()` against the OLD pane's intent or a zeroed
  // `scrollTop` before `mounted`/`shown` has restored the reader's position.
  //
  // biome-ignore lint/correctness/useExhaustiveDependencies: showEpoch is a re-run trigger — becoming visible again must re-place.
  useLayoutEffect(() => {
    const c = scroll.current;
    if (!c) return;
    if (enteredPane.current !== paneId) {
      enteredPane.current = paneId;
      c.dispatch({ t: 'mounted' });
    }
    if (!active) {
      c.dispatch({ t: 'hidden' });
      return;
    }
    const mem = recallChatScroll(paneId);
    c.dispatch({
      t: 'shown',
      mem: mem && scrollMemorySidMatches(mem.sid, renderedSid.current) ? mem : null,
    });
  }, [active, paneId, showEpoch]);

  // ── THE DOCUMENT CHANGED: SATISFY THE INTENT ──────────────────────────────
  // One of two subscriptions. This one is "React committed, so the document may
  // have changed"; the ResizeObserver below is "something changed outside a
  // commit" (an image decoding, a font settling, the viewport resizing).
  //
  // NO DEPENDENCY ARRAY, deliberately. It used to list the state it thought
  // could move the log — `events`, `streamingText`, `optimisticUser`,
  // `question`, the subagent count, the queue length — and that list was an
  // enumeration, which is the same mistake the per-device gesture listeners
  // were. It was missing `notice` (the "Reconnecting…" banner), `loadingOlder`
  // (the older-history spinner), `stale`, `hasMessages`, `agentStatus`,
  // `folder` and `mode`, every one of which renders or unrenders a box.
  //
  // A ResizeObserver does not cover the gap, because it reports an element whose
  // own box changed and fires nothing when one is REMOVED. Measured: a restore
  // landed correctly and then ~6px above the reader disappeared, leaving them at
  // offset -6 for the whole visit. The old design survived it by polling for
  // 2500ms and re-converging; that is the forgiveness a poll buys, and the way
  // to keep it without the poll is to subscribe to the commit itself rather than
  // to a guess about which state matters.
  //
  // `strandedRestore` runs HERE — before paint and before `shouldPageOlder`'s
  // passive effect — so an opening tail missing an old remembered anchor lands
  // at the newest message on the very first paint without flashing `scrollTop=0`
  // or firing a bogus `load-older` request.
  useLayoutEffect(() => {
    if (!active) return;
    // New rows are new things that can change height under the reader.
    watchRows();
    const c = scroll.current;
    if (c?.strandedRestore(hasMoreOlderRef.current)) {
      if (events.length > 0) {
        c.dispatch({ t: 'jump-to-latest' });
        saveScroll();
      }
    } else if (c?.place()) {
      saveScroll();
    }
    // …and the arrow follows the placement. It used to be derived ONLY inside
    // `onScroll`, so a pane that opened somewhere other than the bottom without
    // producing a scroll event — a restore that lands exactly where the document
    // already was, which is the common case for a tab switch — showed no way
    // back to the tail at all.
    syncScrollDownArrow();
  });

  // Auto-grow the composer like ChatGPT: reset to content height, capped by CSS
  // max-height (the box keeps scrolling past that). `input` is the trigger
  // (we measure the DOM, not read it), so keep it in the dep list.
  //
  // Measuring works the same on the contenteditable the composer now is — one
  // box, one scrollHeight — with one difference that matters: a chip is TALLER
  // than the text beside it, so a draft can outgrow one line without any newline
  // in it. Which is the same reason this reads the DOM rather than counting the
  // string, and was already true of a wrapped line.
  // biome-ignore lint/correctness/useExhaustiveDependencies: input and browserFontSize are resize triggers
  useLayoutEffect(() => {
    const el = inputRef.current?.el();
    if (!el) return;
    el.style.height = 'auto';
    const max = Number.parseFloat(getComputedStyle(el).maxHeight) || Number.POSITIVE_INFINITY;
    el.style.height = `${el.scrollHeight}px`;
    // No scrollbar while growing; only reveal one once we hit the max height.
    el.style.overflowY = el.scrollHeight > max ? 'auto' : 'hidden';
  }, [input, browserFontSize]);

  // Track the floating composer's height so the scroll area can reserve exactly
  // that much bottom padding (see composerH usage on .chat-list). Re-attaches
  // when the composer mounts (session appears) and follows multi-line growth.
  // biome-ignore lint/correctness/useExhaustiveDependencies: composerOpen gates when the composer (and its ref) mounts.
  useEffect(() => {
    const el = composerRef.current;
    if (!el) {
      setComposerH(0);
      return;
    }
    // A display:none ancestor collapses offsetHeight to 0. Publishing that
    // shrinks .chat-list's bottom padding by the composer's whole height
    // (~86px) while hidden, and it regrows a frame AFTER the pane is shown —
    // landing the reader about one message off even when the re-anchor
    // works. So: measure only a element that actually has a box. Same shape
    // as the MobileInputBar fix, for the same reason.
    const measure = () => {
      // HEIGHT stays `offsetHeight` — the guard above is about a display:none
      // ancestor collapsing it, and swapping in getBoundingClientRect().height
      // silently broke the two tests that stub `offsetHeight` to drive it.
      const h = el.offsetHeight;
      // A COLLAPSED BOX IS NOT A MEASUREMENT, FOR EITHER NUMBER. The height
      // has been guarded since the display:none bug above; `composerTop` was
      // published unconditionally right beside it, and that is the second
      // half of the same defect — the transition written in one place and not
      // the other.
      //
      // It bites on exactly the surface the guard was added for. Every
      // mounted pane listens to `visualViewport`, so raising the keyboard in
      // ONE chat runs `measure` in all of them, including the hidden ones:
      // their rect is all zeroes, they publish `--chat-composer-top: 0px`,
      // and the picker's `calc(0 - notch - 10px)` clamps to nothing. Switch
      // to that chat, type `@`, and the list is its own padding — nine
      // pixels of empty panel with no rows in it. Reported as "I do the @ it
      // no longer shows the autocomplete menu, or it's 10 pixels high so no
      // items are visible".
      //
      // It un-sticks itself once something resizes the composer FOR REAL —
      // which is why typing the whole chat name made it appear: the draft
      // wrapped to a second line, the ResizeObserver fired, and the measure
      // finally ran on an element with a box.
      if (h <= 0) return;
      setComposerH(h);
      // ── HOW MUCH ROOM IS ABOVE THE COMPOSER ───────────────────────────────
      // The mention picker opens upward from here, and the height it may take
      // is exactly this number less the notch. It used to be DERIVED —
      // `100dvh - composerH - keyboardInset - safe-area` — and the derivation
      // is wrong on the one surface it was written for: with the keyboard up,
      // iOS leaves `dvh` at the full screen, so the formula believed there was
      // most of a phone above a composer that had been lifted to the middle of
      // it. Reported with a screenshot of the picker's header under the clock
      // and the carrier, with no way to scroll it back down.
      //
      // `rect.top` is not a derivation. The wrap is already translated by
      // `--chat-keyboard-inset`, so this is where the composer IS, on screen,
      // whatever moved it.
      setComposerTop(Math.max(0, Math.round(el.getBoundingClientRect().top)));
    };
    measureRef.current = measure;
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    // A ResizeObserver fires on the element's own BOX. The keyboard changes
    // where it sits without changing its size, so the one event that matters
    // most for `composerTop` is the one the observer cannot see.
    const vv = window.visualViewport;
    vv?.addEventListener('resize', measure);
    vv?.addEventListener('scroll', measure);
    window.addEventListener('resize', measure);
    return () => {
      ro.disconnect();
      vv?.removeEventListener('resize', measure);
      vv?.removeEventListener('scroll', measure);
      window.removeEventListener('resize', measure);
    };
  }, [composerOpen]);

  // ── Lift the composer off the software keyboard ───────────────────────────
  // MOBILE ONLY, and a no-op everywhere else: `--chat-keyboard-inset` defaults
  // to 0px in the stylesheet, so a pane whose effect never runs is byte for
  // byte the layout that shipped before it. All of the reasoning — why the
  // composer needs this at all, why the installed PWA is the case that matters,
  // and why a value that was right once has to be re-asserted rather than
  // latched — is in lib/keyboard-inset.ts.
  // biome-ignore lint/correctness/useExhaustiveDependencies: pendingPick/composerOpen gate when the pane box and its composer exist.
  useEffect(() => {
    const pane = paneRef.current;
    if (!active || !pane || !isMobileLayout()) return;
    return trackKeyboardInset(pane, { viewport: window.visualViewport ?? null });
  }, [active, pendingPick, composerOpen]);

  /**
   * ── ARRIVING AT A CHAT PUTS THE CARET IN IT ────────────────────────────
   *
   * Switching to a chat — from the sidebar, the switcher, a deep link — is
   * almost always the first half of "and now say something". Type-to-focus
   * below already covers the case where you start typing anyway; this covers
   * the half second before that, where the caret is nowhere and the first
   * keystroke has to be caught rather than placed.
   *
   * `showEpoch` is in the deps for the same reason the re-entry effect has
   * it: a pane that was already mounted and merely became visible again never
   * re-runs on `active` alone.
   *
   * NOT ON A PHONE. Focusing a field there raises the keyboard over half the
   * screen, and arriving at a chat is at least as often about READING it. The
   * composer is one tap away, and that tap is the signal.
   *
   * And it never TAKES focus from somewhere else: the search modal, a rename
   * field, the picker. Arriving with something already focused means the
   * arrival was incidental to whatever you are doing.
   *
   * THE DEPENDENCIES ARE DELIBERATE, in both directions. `input` is read and
   * not listed: the caret is placed on ARRIVAL, and re-running on every
   * keystroke would fight the caret the user is moving themselves. `paneId`
   * and `showEpoch` are listed and not read: they are re-run TRIGGERS, because
   * a pane that was already mounted and merely became visible again never
   * re-runs on `active` alone.
   */
  // biome-ignore lint/correctness/useExhaustiveDependencies: input is read once on arrival; paneId/showEpoch are triggers
  useEffect(() => {
    if (!focusesComposerOnArrival(foreground, isMobileLayout())) return;
    const ae = document.activeElement as HTMLElement | null;
    if (ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' || ae.isContentEditable)) return;
    // One frame late: the pane is still being placed on this one (see the
    // re-entry effect), and focusing mid-placement scrolls the log.
    const h = requestAnimationFrame(() => {
      const draft = inputRef.current;
      if (!draft) return;
      // `setCaret` rather than `focus`, with the caret at the END — a restored
      // draft is a sentence you were part way through, and landing at its
      // start is the one place you were not.
      draft.setCaret(input.length);
    });
    return () => cancelAnimationFrame(h);
  }, [foreground, paneId, showEpoch]);

  // Type-to-focus: when this chat is the visible face and you start typing a
  // printable character with nothing else focused, jump focus to the composer so
  // the keystroke lands there (same as Slack/Discord). Skips modifier combos
  // (shortcuts), other inputs, and when the tool modal is open.
  useEffect(() => {
    // ── AND NOT WHILE A CHILD CHAT IS ON SCREEN ─────────────────────────
    //
    // This listener is on the WINDOW and gated only on `active`, which the
    // drawer's nested pane inherits from its parent — so both were claiming
    // type-to-focus, and the parent, having registered first, won. Click
    // anywhere non-editable in the worker you are reading, type, and the
    // PARENT's composer takes the focus; the child's listener then sees an
    // editable element already focused and declines. Enter sends your message
    // to the wrong conversation.
    //
    // Keeping the parent MOUNTED behind the drawer is deliberate (it is what
    // preserves its scroll position and loaded history). Keeping its claim on
    // global keyboard input is not: the chat on screen owns the keyboard, and
    // while the drawer is showing one, that is the child.
    if (!ownsKeyboard(foreground)) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey || e.key.length !== 1) return;
      const input = inputRef.current?.el();
      if (!input || document.activeElement === input) return;
      const ae = document.activeElement as HTMLElement | null;
      // `isContentEditable` covers the composer itself now as well as any other
      // editable on the page — which is why the identity check above comes
      // first: without it this would decline to focus the very field it is for.
      if (ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' || ae.isContentEditable))
        return;
      input.focus(); // the character then lands in the now-focused composer
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [foreground]);

  // Re-entry (`mounted` / `hidden` / `shown`) moved directly above the general
  // commit placement `useLayoutEffect` so it always runs first on visibility
  // transitions and `paneId` changes.

  /*
   * ── NO PREPEND COMPENSATION ───────────────────────────────────────────────
   * A layout effect used to live here, applying `scrollTopAfterOlderPrepend`:
   * capture `scrollHeight`/`scrollTop` before a prepend, and after it assign
   * `newHeight - oldHeight + oldTop`. It is gone, along with the `olderAnchor`
   * ref that carried the geometry across the commit and the `forEvents` identity
   * check that kept it from being applied to the wrong one.
   *
   * Two reasons, and the second is the one that makes this a deletion rather
   * than a move. First, the commit subscription above already re-satisfies the
   * intent on the very commit the prepend lands in, and an ANCHORED reader's
   * intent IS "hold this row" — so the work is done by the general mechanism.
   *
   * Second, the arithmetic was wrong in a way row-based compensation cannot be.
   * It measured the document's TOTAL height, so a live append batched into the
   * same React commit as an older prepend was counted as growth above the
   * reader: measured, it assigned 400 where 300 was right, with the
   * commit-identity check passing. `targetFor` never looks at the document's
   * height, so it cannot make that mistake — and it is asserted under a
   * prepend-and-append-in-one-commit case in chat-scroll-controller.test.ts,
   * on both engine settings.
   */

  // Fill the viewport: the initial history window is a byte tail, and a few
  // huge records (base64 image pastes run to hundreds of KB per line) can
  // eat the whole window — rendering less than a screenful of chat. With no
  // overflow there are no scroll events, so the scroll-up pager could never
  // fire and the rest of the conversation was unreachable. Keep paging older
  // batches until the content overflows (or history is exhausted): requests
  // are single-flight, and every server call moves the byte cursor back, so
  // this terminates even when a batch renders nothing new.
  //
  // ── AND THE SAME DEAFNESS AT scrollTop 0 ────────────────────────────────────
  // Overflow is not the only way to have no scroll events. `requestOlder` is
  // otherwise driven ONLY by `onScroll`, and a browser fires no scroll event
  // when scrollTop is already 0 and you wheel up. Two measured ways to be
  // parked there with more history to fetch, both of them "I came back and
  // scrolling up won't bring my conversation back":
  //
  //  - A no-overlap reconnect (a gap, a /compact) REPLACES the list under a
  //    reader who had paged to the start. 30 rows, scrollTop 0, hasMoreOlder
  //    back to true — and 84 wheel notches produced zero requests. Nudging
  //    DOWN 900px and wheeling up again unwedged it instantly.
  //  - An ordinary OVERLAPPING reconnect leaves the client's view ahead of the
  //    server's paging cursor: the new tail's `historyStart` is well after the
  //    oldest row still held, so the next page or two are pure duplicates that
  //    prepend nothing and move scrollTop not at all. Frozen at the top, same
  //    silence.
  //
  // So the top zone re-arms the pager too, off the same two triggers (a fresh
  // events commit, and `older-done` clearing `loadingOlder`). It terminates on
  // the same argument as the overflow case: a page that renders something
  // moves the reader out of the zone via the prepend anchor, one that renders
  // nothing still moved the server's cursor back, and `hasMoreOlder` ends it.
  //
  // The two guards are onScroll's, for its reasons. `pinnedToBottom` keeps a
  // reader at the BOTTOM out of this entirely, and the suppression window keeps
  // out a just-shown pane that reports scrollTop 0 while its layout settles —
  // paging on that would prepend history on every tab visit. Unlike a scroll
  // event, though, nothing re-delivers this check when the window expires, so a
  // suppressed pass re-checks itself once the settle is over.
  useEffect(() => {
    const c = scroll.current;
    const el = scrollRef.current;
    if (!active || !c || !el) return;
    // The whole decision is in `shouldPageOlder`, pure and tested — including
    // the loop it used to be able to enter, which rendered a 990-row
    // conversation at mount where the server serves a 126-row tail.
    const why = shouldPageOlder({
      phase: c.phase(hasMoreOlder),
      placed: c.hasPlaced(),
      geo: {
        scrollTop: Math.min(
          Math.max(0, el.scrollTop),
          Math.max(0, el.scrollHeight - el.clientHeight),
        ),
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
      },
      measurable: el.clientHeight >= 40,
      hasMoreOlder,
      loadingOlder,
      haveEvents: events.length > 0,
      sessionBound: !!session?.current_sid,
      contentOffset: c.contentOffset(),
    });
    // THE SAME BUDGET AS `onScroll`, AND FOR THE SAME REASON. This effect pages
    // for two causes: content that does not overflow (so no scroll event will
    // ever come) and a reader parked in the top zone. The second is the runaway
    // — it re-runs on every events commit, so each answered page immediately
    // asks for the next, with nothing but the start of the transcript to stop
    // it. Gating only `onScroll` left this path wide open: measured at 2,906
    // rows and 449 screens from a chat that had just opened with 38.
    //
    // The 'fill-viewport' cause is deliberately NOT gated. A viewport with nothing
    // in it is not a reader digging through history, it is a chat that cannot be
    // read or scrolled at all, and the budget must not be able to produce that.
    if (why === 'no') return;
    // NOTHING MORE WHILE A PAGE IS WAITING TO LAND. Deferring insertion during
    // a gesture (see `deferredOlder`) leaves the reader near the top with
    // nothing pushing them down, so this condition stays true and every pass
    // asks again — measured, one glide flushed 127,000px and the chat reached
    // 1,162 rows. The buffer is the back-pressure.
    if (deferredOlder.current.length > 0) return;
    if (why === 'top-zone' && !canAutoPageHistory({ loaded: events.length, grants: olderGrants })) {
      return;
    }
    requestOlder();
  }, [active, events, loadingOlder, hasMoreOlder, olderGrants, session?.current_sid]);

  // ── THE SEEK ──────────────────────────────────────────────────────────────
  // The controller owns the budget and says when a page is worth asking for; the
  // socket owns whether one can be sent. Re-runs on every events commit, which is
  // what makes it self-driving: each answered page changes `events`, the row may
  // now be loaded, and `wantsOlder` says so.
  //
  // ONE budget for both callers. The restore's seek and the search jump's seek
  // used to be separate counters with separate loops and the same constant.
  //
  // NO DEPENDENCY ARRAY, for the third time in this file and for the third time
  // for the same reason. It listed `[active, events, loadingOlder,
  // hasMoreOlder]` — and claiming a search jump changes none of them. It changes
  // `jump`, and it dispatches the intent. So the effect never re-ran, the seek
  // never started, and the reader was told the message was "further back than
  // the history loaded here" on the strength of zero requests. Measured: `rows`
  // and `first` identical before and after the jump.
  //
  // What wants a page is the INTENT, and an intent changes on a dispatch that no
  // dependency array can see. Running on every commit costs one `wantsOlder` —
  // a single row lookup — and `requestOlder` is single-flight on a ref, so a
  // burst of commits cannot produce a burst of requests.
  useEffect(() => {
    if (!active || loadingOlder) return;
    const c = scroll.current;
    if (!c) return;
    if (deferredOlder.current.length > 0) return;
    if (!c.wantsOlder(hasMoreOlder)) return;
    if (requestOlder()) c.dispatch({ t: 'sought' });
  });

  /** @returns whether a request actually went out — the anchor seek spends its
   *  budget in REQUESTS, not attempts. */
  const requestOlder = (): boolean => {
    // The ref, not the state: the restore effect's seek holds this closure
    // across many renders and must see the server's latest answer.
    if (loadingOlderRef.current || !hasMoreOlderRef.current) return false;
    const ws = wsRef.current;
    if (ws?.readyState !== WebSocket.OPEN) return false;
    loadingOlderRef.current = true;
    setLoadingOlder(true);
    ws.send(JSON.stringify({ t: 'load-older' }));
    // Safety net: if no `older-done` comes back (a dropped message, or a server
    // build without the handler), clear the spinner instead of hanging on it.
    window.clearTimeout(olderTimeout.current);
    olderTimeout.current = window.setTimeout(() => {
      olderTimeout.current = undefined;
      if (loadingOlderRef.current) {
        loadingOlderRef.current = false;
        setLoadingOlder(false);
      }
    }, 4000);
    return true;
  };

  // ── Search jump ───────────────────────────────────────────────────────────
  // "When you take me to a search result, highlight the term on the page you
  // took me to." Everything below serves one sentence, in four parts: claim the
  // hit, find the message it names, put it on screen, and get out of the way.
  //
  // Only the MESSAGE tier ever gets here — an instant (name/headline/workspace)
  // hit carries nothing, because the term may not be in the transcript at all.
  // See lib/search-jump for that argument in full.

  /** The terms to light up. Stable per jump, because `ChatRow` is memoised on
   *  it and a fresh array every render would re-parse the message's markdown on
   *  every subagent progress frame. */
  // CHAT MODE'S VOICE. In Chat mode the agent's plain text is a private
  // scratchpad and its `reply` calls are the conversation; this decides which
  // events are messages and which fold into the "N actions" rows. Presentation
  // ONLY — `events` (and the transcript, and the archive) still hold every
  // word, which is what makes the fold auditable rather than a disappearance.
  //
  // `sending` is the live-turn signal: it goes true synchronously on send and
  // on turn-start, false on turn-done, so the guard's promotion lands exactly
  // when the turn closes rather than flickering mid-turn.
  //
  // It is not enough on its own. `sending` says a turn is RUNNING; the voice
  // needs to know whether the last segment IS that turn, and for a beat at the
  // start of every turn it isn't — the flag is a socket frame (or an
  // optimistic send), the user's message is a transcript line that has to be
  // written, tailed and normalised first. The latch below closes that gap:
  // while nothing is running, the last segment is by definition finished, so
  // record which one it is; while a turn runs the value is FROZEN, and the
  // voice compares against it to tell "the running turn hasn't written
  // anything yet" from "the last segment is the running turn". See
  // closedTurnStartId in chat-voice.ts for the measured symptom.
  const lastTurnStart = useMemo(() => lastTurnStartId(events), [events]);
  const closedTurnStart = useRef<string | null>(null);
  if (!sending) closedTurnStart.current = lastTurnStart;
  const closedTurnStartId = closedTurnStart.current;
  const voiceOpts = useMemo(
    () => ({ mode, turnActive: sending, assistant: session?.assistant, closedTurnStartId }),
    [mode, sending, session?.assistant, closedTurnStartId],
  );
  const voiceOn = chatVoiceActive(voiceOpts);
  /**
   * THE MIC IS OFFERED IN BOTH MODES; `voiceOn` IS ABOUT THE WRITTEN CHAT.
   *
   * They were one predicate, and the comment here used to say so with some
   * pride: "the mic can never appear in Agent mode… one predicate, no second
   * door". The door was in the wrong place. `voiceOn` decides whether this
   * pane's prose is a PRIVATE SCRATCHPAD — a Chat-mode contract that must not
   * touch an Agent pane, where the prose is the conversation — and that has
   * nothing to do with whether you can talk to it.
   *
   * What stopped Agent mode from being spoken to was having nothing to say
   * back: a voice session hears only `speak` frames, which come from the
   * `reply` tool, which Agent mode deliberately does not have. The server now
   * says it on the turn's behalf (server/src/spoken-answer.ts), so the
   * remaining reason is gone.
   */
  const voiceMic = voiceSpokenAvailable(voiceOpts);

  // ONE VARIANT PER TURN. Keyed on the turn's own start event rather than
  // advanced on mount: the indicator unmounts the moment the first token
  // streams and remounts if the stream clears, so a mount-time pick would
  // re-roll inside a single turn — the one moment anybody is looking at it.
  const workingVariant = useMemo(() => workingVariantFor(lastTurnStart), [lastTurnStart]);
  // Chat mode's voice first, then the cron fold. Two different claims about the
  // same events: the voice is about this PANE's mode, the fold is about a
  // SCHEDULE whose author said its output is plumbing — so the fold applies in
  // agent mode too, where the voice does not run at all.
  /**
   * Children whose COMPLETION card is on screen — the set that decides whether
   * a delivery chip is saying anything the log does not already show.
   *
   * Completion only: a launch card says the work started, which is not the
   * same claim as "its result is here".
   */
  // The voice pass reads membership only. A new corpus/card object must not
  // reprocess the transcript when the same completion cards are still shown.
  const cardedChildIds = useMemo(
    () =>
      [...new Set(spawnedCards.filter((c) => c.kind === 'completion').map((c) => c.chat.tabId))]
        .sort()
        .join('\0'),
    [spawnedCards],
  );
  const cardedChildren = useMemo(
    () => new Set(cardedChildIds ? cardedChildIds.split('\0') : []),
    [cardedChildIds],
  );
  const voiced = useMemo(
    // …then ONE chip per quiet stretch rather than one per fire. Last, because
    // it has to see the result of the fold to know which stretches are silent.
    () =>
      coalesceCronFires(
        dropCardedDeliveries(
          dropSilentCardFires(foldCronTurns(applyChatVoice(events, voiceOpts))),
          cardedChildren,
        ),
      ),
    [events, voiceOpts, cardedChildren],
  );

  const jumpTerms = useMemo(() => (jump ? queryTerms(jump.query) : NO_TERMS), [jump]);

  /**
   * Which loaded message the hit names — null while it is still off the end of
   * the loaded window (the seek below is what fixes that) or genuinely absent.
   *
   * A jump is dropped outright when the rendered sid disagrees with the one the
   * archive matched in: a `/clear` or a resume rotation makes this a different
   * conversation, and lighting up a coincidental occurrence in it would claim
   * the search found something it did not.
   */
  const jumpTargetId = useMemo(() => {
    if (!jump || jumpTerms.length === 0) return null;
    if (!scrollMemorySidMatches(jump.sid, renderedSid.current)) return null;
    // `voiced`, NOT `events`. The pick has to name a row that is actually
    // RENDERED, and the voice pipeline above drops some: a sign-off folded away
    // after a reply, and now every cron chip absorbed into a coalesced stretch.
    // Naming one of those produces an anchor with no `data-eid` in the
    // document, which does not read as "not found" — it sends the client
    // paging backwards through history hunting for a message that is already
    // loaded. A cron notice's text is its NAME, so searching "nw-hourly" hits
    // this squarely, and the newest-wins tie-break picks an absorbed one by
    // preference.
    return pickSearchTarget(voiced, { terms: jumpTerms, ts: jump.ts });
  }, [jump, jumpTerms, voiced]);

  const clearJump = useCallback(() => {
    // The reader owns the scroll again, and where they are now is what the
    // memory is for. `search-cleared` carries their position so the intent stops
    // being a destination and becomes a reading position in the same call.
    //
    // The other half used to be a `foldAnchor` ref: dismissing a highlight lets
    // the run it forced open snap shut, and the dismissal signal IS the hit
    // leaving the top of the screen — so the run is above the reader by
    // construction and its whole expanded height vanishes from above them
    // mid-read (measured: a 430px leap). That ref is gone. The reader's intent
    // is a row id, and the commit that closes the run re-satisfies it against
    // the collapsed document, which is the same work without the hand-off.
    const c = scroll.current;
    const el = scrollRef.current;
    if (c && el && el.clientHeight >= 40) {
      const geo = {
        scrollTop: el.scrollTop,
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
      };
      c.dispatch({
        t: 'search-cleared',
        here: c.anchorHere(),
        atEnd: geo.scrollHeight - geo.scrollTop - geo.clientHeight < FOLLOW_THRESHOLD_PX,
      });
    }
    setJump(null);
    setJumpMissed(false);
  }, []);

  /*
   * ── NO FOLD COMPENSATION EFFECT ───────────────────────────────────────────
   * Two layout effects used to live here: one applying `scrollTopAfterFoldChange`
   * after a highlight dismissal closed a run, and one applying
   * `scrollTopForAnchor` after the reader toggled a run open or shut, each with
   * a ref carrying geometry across the commit (`foldAnchor`, `toggleAnchor`).
   *
   * Both are gone, and the second is the more interesting deletion. It existed
   * because the re-pin observer could not tell a height change the READER caused
   * from a thumbnail decoding, so for a reader at the bottom it answered an
   * expand by scrolling to the new bottom — measured, a 1500px expansion moved
   * the tapped header from +272 to -1228 while the reply below it did not move a
   * pixel, i.e. tapping "12 actions" visibly did nothing. With a fold toggle as a
   * named INPUT, the intent becomes "hold this header where it was" and the
   * commit subscription does the rest.
   */

  // Claim a pending jump. Both routes exist because the destination pane may or
  // may not be mounted when the result is clicked: the map covers "opened a
  // chat in a workspace I hadn't visited", the event covers "jumped inside the
  // tab I was already looking at".
  //
  // Claiming takes the scroll away from the restore loop deliberately —
  // `userScrolled` is what stops that loop, and a jump and a restore both
  // writing scrollTop would fight for the whole settling window. The jump wins:
  // it is the thing the user just asked for.
  useEffect(() => {
    if (!active) return;
    const claim = (j: SearchJump) => {
      // A jump is a destination the reader asked for from somewhere else, so it
      // takes the scroll: the intent becomes the hit, which `recordFor` refuses
      // to store and `shown` refuses to overwrite. Three coordinating booleans
      // used to say that (`searchJumpHold`, `shouldRememberPosition`,
      // `shouldRestorePosition`) and they existed only to stop OTHER owners of
      // the scroll from fighting it.
      setJumpMissed(false);
      setJump(j);
      // Dispatched on the CLAIM, not when the target binds. The message is
      // usually not loaded yet — that is what the seek is for — so waiting for
      // an id meant the jump never entered the state that pages for it.
      scroll.current?.dispatch({ t: 'search-jump' });
    };
    const claimed = takeSearchJump(paneId);
    if (claimed) claim(claimed);
    const onJump = (e: Event) => {
      const detail = (e as CustomEvent<SearchJump>).detail;
      if (!detail || detail.paneId !== paneId) return;
      // Consume the mailbox copy too, so a remount can't replay it.
      takeSearchJump(paneId);
      claim(detail);
    };
    window.addEventListener(SEARCH_JUMP_EVENT, onJump);
    return () => window.removeEventListener(SEARCH_JUMP_EVENT, onJump);
  }, [active, paneId]);

  // ── Dismissal ─────────────────────────────────────────────────────────────
  // A highlight answers a question ("where is it?"). It has to go when the
  // question has been answered, and the honest signals for that are all things
  // the READER does — not a timer, which would either blink out while they are
  // still reading or leave the chat lit up long after they stopped caring.
  //
  //   · leaving the pane (here) — the visit the search started is over;
  //   · Escape — the universal "I'm done with this";
  //   · typing or sending — you are using the chat now, not reading a result;
  //   · scrolling the hit off screen — you have moved on within the chat;
  //   · a new jump — it supersedes;
  //   · a reload — it was never persisted anywhere.
  //
  // Leaving covers the long tail: nothing here can still be lit an hour later,
  // because an hour later you have looked at something else.
  const jumpWasActive = useRef(active);
  useEffect(() => {
    if (jumpWasActive.current && !active) clearJump();
    jumpWasActive.current = active;
  }, [active, clearJump]);

  useEffect(() => {
    if (!jump || !active) return;
    const onKey = (e: KeyboardEvent) => {
      // A modal owns Escape while it is up — closing the lightbox should not
      // also throw away the highlight underneath it.
      if (e.key === 'Escape' && escapeClearsJump(foreground)) clearJump();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [jump, active, foreground, clearJump]);

  // Scrolled away. An IntersectionObserver rather than a scroll handler so the
  // rule is "the hit left the screen", not "the reader scrolled N pixels" —
  // and armed only AFTER the row has actually been seen, so the placement's own
  // motion (which starts with the row off screen) can't dismiss the highlight
  // before it has been shown.
  useEffect(() => {
    const el = scrollRef.current;
    if (!jump || !jumpTargetId || !active || !el) return;
    const row = el.querySelector('[data-search-hit]');
    if (!row) return;
    let seen = false;
    const io = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) seen = true;
          else if (seen) clearJump();
        }
      },
      { root: el },
    );
    io.observe(row);
    return () => io.disconnect();
  }, [jump, jumpTargetId, active, clearJump]);

  // ── Placement ─────────────────────────────────────────────────────────────
  // A jump's destination is an intent like any other, so "put the mark on screen
  // and keep it there" is: set the intent when the target binds, and let the
  // commit subscription satisfy it as the document settles. What was here was a
  // second animation-frame loop with its own 1200ms fuse, re-asserting a target
  // every frame — the restore loop's twin, for the same reason and with the same
  // answer.
  //
  // `showEpoch` is a trigger for the same reason the re-entry effect has one: a
  // hide can cost the pane its scrollTop, and the reader who comes back must find
  // the hit where they left it rather than at the top of the document.
  // biome-ignore lint/correctness/useExhaustiveDependencies: showEpoch is a re-run trigger — a jump that owns the scroll must re-place itself when the pane becomes visible again.
  useLayoutEffect(() => {
    if (!active || !jumpTargetId) return;
    // The target has bound (or re-rendered, or the pane became visible again):
    // re-place against the mark as it is now. The intent is already `hit` — set
    // when the jump was claimed — so this is a placement, not a state change.
    scroll.current?.place();
  }, [active, jumpTargetId, showEpoch]);

  /*
   * ── NO SEPARATE JUMP SEEK ─────────────────────────────────────────────────
   * An effect here used to page older history hunting the jump's message, with
   * its own counter (`jumpSeekPages`) against the same constant the restore's
   * seek used. There is one seek now, driven by `wantsOlder` — the controller
   * does not care whether the row it cannot find is a remembered position or a
   * search hit, because in both cases the honest move is the same: ask for a
   * page, count it, and stop at the budget.
   *
   * What remains jump-specific is knowing when to give up and SAY so, which is
   * below: `jumpMayBeOlder` is the "it is inside the loaded range and still not
   * there" case (a subagent sidechain, which the archive indexes and the chat
   * view does not render), and the deadline is the backstop for a socket that
   * never opens.
   */
  //
  // Every branch here is a REASON, and none of them is "the seek is not running
  // for some other cause". `wantsOlder` used to stand in for the last one, and
  // it answers false for reasons that have nothing to do with having looked —
  // so a jump that never got as far as asking reported itself as exhausted.
  useEffect(() => {
    const c = scroll.current;
    if (!jump || !active || !c || jumpTargetId || jumpMissed || loadingOlder) return;
    if (
      // The server has no more to give.
      !hasMoreOlder ||
      // The hit's timestamp is already INSIDE the loaded range and it still is
      // not rendered — a subagent sidechain, which the archive indexes and the
      // chat view does not draw. No amount of paging will produce it.
      !jumpMayBeOlder(events, jump.ts) ||
      // …or we looked, eight pages of it.
      c.spentSeekBudget()
    ) {
      setJumpMissed(true);
    }
  }, [jump, active, jumpTargetId, jumpMissed, loadingOlder, hasMoreOlder, events]);

  // Backstop for the seek stalling silently — a socket that never opened, or a
  // server build with no `load-older`. Without it the reader is left on a chat
  // that looks like the search did nothing.
  useEffect(() => {
    if (!jump || jumpTargetId || jumpMissed) return;
    const t = window.setTimeout(() => setJumpMissed(true), SEARCH_JUMP_DEADLINE_MS);
    return () => window.clearTimeout(t);
  }, [jump, jumpTargetId, jumpMissed]);

  // Coming back from a browser-tab switch / app background / bfcache restore
  // is a show transition too — the pane's `active` never moved, but its
  // layout (and, on some engines, its scrollTop) may have. Bumping this
  // re-runs the restore transition above.
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return;
      // iOS resets overflow scroll on resume — that is what `showEpoch` exists
      // for — and the native `scroll` event from that reset can run in this same
      // turn, while the layout effect reacting to the bump is still queued behind
      // a render. Nothing has to be armed for it: the controller believes no
      // scroll event until `shown` permits placement again, which is a causal
      // gate rather than a 250ms window. `hidden` keeps it shut even while the
      // DOM is already measurable. This used to be a wall-clock deadline stamped here AND re-stamped in
      // the effect, because a state update cannot cover the half-frame in
      // between.
      scroll.current?.dispatch({ t: 'hidden' });
      setShowEpoch((n) => n + 1);
    };
    // `pageshow` ONLY when it is a bfcache restore. It also fires on an ordinary
    // first load — after `load`, which waits for subresources, so a chat full of
    // pasted screenshots delays it a long way past mount: measured 13ms to mount
    // and 1661ms to pageshow behind one slow image. That bump re-ran the restore
    // on every cold open, 1.6s in, resetting `userScrolled` to false and
    // re-asserting the frozen goal — yanking back a reader who had scrolled away
    // in the meantime, including one who had scrolled with the wheel, whose
    // `taken()` flag this reset unconditionally. A `persisted` pageshow is the
    // real case this listener was added for: the document comes back with its
    // layout restored from cache and nothing else tells us.
    const onPageShow = (e: PageTransitionEvent) => {
      if (e.persisted) onVisible();
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('pageshow', onPageShow);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('pageshow', onPageShow);
    };
  }, []);

  /*
   * ── NO GESTURE LISTENERS ──────────────────────────────────────────────────
   * An effect here attached `wheel`, `touchmove`, `keydown` and `pointerdown` to
   * the scroller, to set a flag saying the reader had taken control. It is gone,
   * and its absence is a correctness improvement rather than a saving.
   *
   * The set was never exhaustive and could not be. It started as wheel and touch;
   * keyboard paging, scrollbar-thumb drags and drag-select autoscroll reached
   * none of them (measured: 7128px of real drag-select motion producing ZERO
   * reader verdicts across 158 scroll events, and 0 across 244 for PageDown),
   * so `keydown` and `pointerdown` were added — and two movers still had no
   * listener at all, because they are not gestures on the scroller: sequential
   * focus navigation onto an off-screen button inside the log (the log has
   * several) and find-in-page.
   *
   * The controller answers the question geometrically instead: a scroll event
   * that leaves the reader's ROW where it was is the document moving under a
   * stationary reader, and anything else is the reader — whatever device they
   * used, and including the two nobody had counted. One rule, no per-device
   * enumeration, and nothing sticky to disarm.
   */

  // ── THE OTHER SUBSCRIPTION: the document changed outside a React commit ───
  // Plenty of height arrives with no state change behind it: image and gallery
  // thumbnails decoding late (they are lazy and have no intrinsic size), the
  // composer regrowing after a show, fonts settling, the viewport changing. This
  // is the notification for all of them — and it is the notification the old
  // settling loop was polling for with a 2500ms fuse.
  //
  // ── IT WATCHES THE ROWS, NOT JUST THE BOXES ───────────────────────────────
  // Observing the scroller and the list is not enough, and the gap is silent.
  // A ResizeObserver reports an element whose own box changed — so two rows
  // ABOVE the reader that change by equal and opposite amounts, which is an
  // ordinary markdown reflow or an image replacing a placeholder of nearly the
  // same height, move the reader and fire NOTHING, because `.chat-list`'s total
  // height never moved. Measured in a browser: the callback did not run once.
  //
  // A poll is forgiving of that and a subscription is not, which is the price of
  // deleting the poll — so the subscription has to cover what the poll covered.
  // Watching each row closes it precisely: a ResizeObserver costs per CHANGED
  // element, not per observed one, and `observe` is idempotent, so re-offering
  // the same rows on each commit is cheap.
  //
  // `pendingPick` is a dependency because the harness picker renders a DIFFERENT
  // tree with no `.chat-scroll` in it: an active pane that starts on the picker
  // has a null ref here, and without re-running when the real chat mounts the
  // observer would never attach for that pane's whole life.
  // biome-ignore lint/correctness/useExhaustiveDependencies: pendingPick gates when the scroll container exists.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !active) return;
    const ro = new ResizeObserver(() => scroll.current?.place());
    rowWatcher.current = ro;
    observedRows.current = new WeakSet();
    watchRows();
    return () => {
      ro.disconnect();
      rowWatcher.current = null;
      observedRows.current = new WeakSet();
    };
  }, [active, pendingPick]);

  /**
   * A scroll event arrived. Ask the controller whose it was; if it was the
   * reader's, their position is now the intent and is worth storing.
   *
   * This was 180 lines. It computed `nearBottom` from raw geometry and set the
   * pin from it, ran two discriminators over four refs, decided what to preserve
   * from the store versus what to overwrite, and wrote the memory on every
   * event. Every one of those decisions is now either a state transition or a
   * consequence of one.
   */
  const onScroll = () => {
    const el = scrollRef.current;
    const c = scroll.current;
    if (!el || !c) return;
    if (c.onScroll()) saveScroll();
    // Hysteresis: only reveal the arrow once meaningfully scrolled up, so it
    // doesn't flicker on tiny nudges near the bottom. Derived from current
    // geometry and self-correcting, so it is deliberately outside the
    // reader-or-layout question.
    syncScrollDownArrow();
    // Near the top → page in earlier messages. Uses the exact same pure
    // `shouldPageOlder` decision as the post-commit effect, so an unplaced iOS
    // resume scroll-to-0 or collapsed pane can never fire a bogus `load-older`.
    const why = shouldPageOlder({
      phase: c.phase(hasMoreOlderRef.current),
      placed: c.hasPlaced(),
      geo: {
        scrollTop: Math.min(
          Math.max(0, el.scrollTop),
          Math.max(0, el.scrollHeight - el.clientHeight),
        ),
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
      },
      measurable: el.clientHeight >= 40,
      hasMoreOlder: hasMoreOlderRef.current,
      loadingOlder: loadingOlderRef.current,
      haveEvents: events.length > 0,
      sessionBound: !!(renderedSid.current || session?.current_sid),
      contentOffset: c.contentOffset(),
    });
    if (
      why === 'top-zone' &&
      // Back-pressure: a page already waiting on the reader's gesture is a
      // page we have, so asking for another buys nothing and costs a flush.
      deferredOlder.current.length === 0 &&
      // THE BUDGET. Past the budget the reader gets a button instead — see
      // `showLoadEarlier`.
      canAutoPageHistory({ loaded: events.length, grants: olderGrants })
    ) {
      requestOlder();
    }
  };

  /**
   * Older pages that arrived while the reader was mid-gesture, oldest first.
   * Flushed by the effect below the moment their motion settles.
   */
  const deferredOlder = useRef<ChatEvent[]>([]);

  /**
   * Land the buffered history once the gesture is over — or immediately on a
   * fresh touch at the top ceiling so repeated upward flicks against `scrollTop
   * === 0` never starve the buffer forever.
   *
   * Event-driven via `onMotionSettled` / `onTopWallTouch` on the controller's
   * surface instead of a permanent 60ms `setInterval` poll.
   */
  useEffect(() => {
    if (!active) return;
    const c = scroll.current;
    if (!c) return;
    const flush = (allowTopWallTouch = false) => {
      if (!allowTopWallTouch) {
        // Fold any mid-gesture layout-space hold back into `scrollTop` in one
        // write before any deferred history page or async card lands on top.
        c.releaseHeld();
      }
      if (deferredOlder.current.length > 0 && (allowTopWallTouch || !c.readerIsMoving())) {
        const held = deferredOlder.current;
        deferredOlder.current = [];
        setHasDeferredOlder(false);
        ordered.current = [...held, ...ordered.current];
        setEvents(ordered.current);
      }
      if (deferredCardsPending.current && !c.readerIsMoving()) {
        deferredCardsPending.current = false;
        flushDeferredCards((n) => n + 1);
      }
    };
    flush(false);
    const unsubSettled = c.onMotionSettled(() => flush(false));
    const unsubTopTouch = c.onTopWallTouch(() => flush(true));
    return () => {
      unsubSettled();
      unsubTopTouch();
    };
  }, [active]);

  const scrollToBottom = () => {
    setShowScrollDown(false);
    // The one gesture that unambiguously means "follow the tail again". It is an
    // INPUT, so it needs no flag — and it used to need one, because the smooth
    // glide below emitted a scroll event per frame at positions nothing had
    // written, so each was read as the reader scrolling away from the target the
    // button had just set.
    //
    // There is no glide any more. `behavior: 'smooth'` is an unattributable
    // writer we opted into voluntarily: the browser interpolates, so neither half
    // of the discriminator can recognise the intermediate frames, and that is the
    // entire reason `SMOOTH_SCROLL_SETTLE_MS` (600ms) existed. A cosmetic easing
    // bought a hole in the one invariant this mechanism rests on.
    scroll.current?.dispatch({ t: 'jump-to-latest' });
    saveScroll();
  };

  // Grace timer: connected but still nothing to show after a while — either a
  // session with no transcript (likely ended) or no session at all (nothing
  // running here). Until it fires, show a spinner: an agent tab's runner
  // takes a few seconds to boot and register, and flashing "no session"
  // during that window reads as broken.
  useEffect(() => {
    setStale(false);
    if (!connected || session === undefined || events.length > 0) return;
    const t = setTimeout(() => setStale(true), 8000);
    return () => clearTimeout(t);
  }, [connected, session, events.length]);

  // Drop the optimistic user bubble once the real one lands from the
  // transcript. See optimisticEchoLanded for why only the NEWEST user line
  // counts and why a suffix match does.
  //
  // A LAYOUT effect, not a plain one: a plain effect runs after paint, so the
  // commit that first carries the real user event paints the echo alongside it
  // — the reader's own message on screen twice, and a one-frame height bounce
  // that a pinned reader gets re-pinned through in both directions, at the
  // exact moment they are looking at the bottom of the chat.
  useLayoutEffect(() => {
    // THE ANCHOR IS TAKEN THE MOMENT THE ECHO APPEARS, in this same effect, so
    // there is one place that knows when an echo begins — rather than every
    // `setOptimisticUser` call site having to remember to stamp one.
    if (optimisticUser !== echoedText.current) {
      echoedText.current = optimisticUser;
      // In team mode a human send (ownEcho) is always wrapped by stampSend
      // with `[from …]` before delivery, so it never lands as a machine line.
      echoIsMachine.current =
        optimisticUser && !(team && optimisticUser === ownEcho.current)
          ? isMachineMessage(optimisticUser)
          : false;
      echoAnchor.current = optimisticUser ? newestUserEventId(events, echoIsMachine.current) : null;
      // A fresh echo cannot already have landed: the line it is standing in
      // for has not been written yet.
      if (optimisticUser) return;
    }
    if (optimisticUser && optimisticEchoLanded(events, echoAnchor.current, echoIsMachine.current)) {
      landedEcho.current = optimisticUser;
      setOptimisticUser(null);
    }
  }, [events, optimisticUser, team]);

  // ── SPOKEN voice (GPT-Live) ────────────────────────────────────────────────
  //
  // Offered in BOTH modes — see `voiceMic` above for why that is a different
  // question from `voiceOn`, and what had to exist before Agent mode could be
  // spoken to at all.
  //
  // The link below is the ONLY path from the voice layer to the agent, and it
  // is the path the composer already uses: `{t:'send'}` and `{t:'stop'}` on
  // this pane's socket. A spoken request therefore lands in the transcript
  // verbatim, queues behind a busy agent like any other, and shows on screen
  // while the model paraphrases it aloud.
  const agentLink: AgentLink = {
    send: (text: string) => dispatchSend(text),
    stop,
    // An explicit spoken cancel must reach the BACKLOG too, not just the turn
    // on the wire — `stop` only touches what is running, and honouring "stop"
    // by killing one turn and then firing the next queued one at the agent is
    // not what anybody means. Same server-owned queue the pending bubbles use.
    cancelQueued: (id: string) => {
      cancelQueued(id);
    },
    // The same frame the QuestionCard's chips send. A gate question raised
    // mid-turn blocks the pane until this arrives, and a `send` cannot take its
    // place — the server queues that behind the running turn, so the answer
    // would wait on the question it was meant to release.
    answer: answerQuestion,
    onFrame: (cb) => {
      frameTaps.current.add(cb);
      return () => frameTaps.current.delete(cb);
    },
  };
  const voice = useVoice({ paneId, enabled: voiceMic, agent: agentLink, mode });
  // A live Realtime voice session holds a mic stream and WebRTC peer
  // connection; evicting the chat while talking would hang up the call.
  useKeepAliveHold('voice', voiceIsLive(voice.state));

  // ── THE LEFT CLUSTER IS ONE BUTTON, ON EVERY LAYOUT ───────────────────────
  // It was several permanent targets (attach, dictate, …) and then,
  // for one revision, three on desktop and one on touch — on the argument that
  // a mouse has room and hover where a thumb has neither.
  //
  // That argument lost to the report: "idk I see multiple buttons on the left,
  // doesn't feel like anything changed". It was also the wrong argument. Room
  // is not the reason to spend it, these are actions taken a few times a day
  // each, and a composer whose left edge means different things on two screens
  // is a composer you have to learn twice.
  //
  // WHAT IS STILL CONDITIONAL IS STATE, and that part is real: a recording in
  // progress is not an action waiting to be taken, it is the thing you are
  // doing. Its elapsed time and its stop cannot live behind a `+`, so a live
  // control leaves the sheet and sits back in the row until it is finished.
  const toolsIdle = !voiceIsLive(voice.state);
  // …and WHERE the idle controls go is a layout question, because the two
  // layouts have different amounts of room and different pointers:
  //   · a phone gets one `+` and a sheet, the shape every composer on that
  //     screen size uses;
  //   · a desktop gets the same actions as LABELLED buttons on the tool row —
  //     a row of bare icons beside the input was the arrangement that read as
  //     "nothing changed", and labels are what make a tool row a tool row.
  const touchLayout = useMediaQuery(MOBILE_BREAKPOINT);
  // Nothing typed, nothing attached, voice available and idle → the send slot
  // holds the mic instead. See the button for why this beats a disabled Send.
  const micInsteadOfSend =
    voiceMic && voice.supported && !voiceIsLive(voice.state) && !input.trim() && chips.length === 0;
  const collapsedTools = toolsIdle && touchLayout;
  const labelledTools = toolsIdle && !touchLayout;
  const [toolsOpen, setToolsOpen] = useState(false);
  const toolsRef = useRef<HTMLDivElement>(null);
  useDismissable(toolsOpen, toolsRef, () => setToolsOpen(false));
  // A control that goes live while the sheet is open (or a rotation into the
  // desktop layout) takes the `+` away with it — the sheet must not outlive
  // the button it hangs from.
  useEffect(() => {
    if (!collapsedTools) setToolsOpen(false);
  }, [collapsedTools]);

  // ONE tool-resolution index for everything below (and one place for the
  // "a tool_use is resolved when a tool_result shares its toolUseId" rule).
  // resultFor pairs each call with its result (the collapsed row opens both
  // in one modal; the standalone result row is then suppressed via
  // `consumed`). unresolvedTools is in event order, so its head is the
  // OLDEST still-running call — with parallel tool calls the last event is
  // often a sibling's result, which used to blank the working label.
  const toolIndex = useMemo(() => {
    const resultFor = new Map<string, ToolResultEvent>();
    for (const e of events) if (e.kind === 'tool_result') resultFor.set(e.toolUseId, e);
    const consumed = new Set<string>();
    const unresolvedTools: ToolUseEvent[] = [];
    const taskDescriptions = new Map<string, string>();
    for (const e of events) {
      if (e.kind !== 'tool_use') continue;
      const r = resultFor.get(e.toolUseId);
      if (r) consumed.add(r.id);
      else unresolvedTools.push(e);
      const input = e.input as { description?: string } | null;
      if (input?.description) taskDescriptions.set(e.toolUseId, input.description);
    }
    return { resultFor, consumed, unresolvedTools, taskDescriptions };
  }, [events]);

  // ── Converting this pane into something else ─────────────────────────
  // Shared by the legacy full-screen harness picker (below) and the empty
  // state's "or open instead" offer, so both drive the identical routes.
  // Declared above `body` because that memo renders the offer.
  const [pickBusy, setPickBusy] = useState<AgentBackendId | 'terminal' | 'web' | null>(null);
  const [pickError, setPickError] = useState<string | null>(null);
  /**
   * STARTING AN AGENT-BACKED PANE THAT HAS NO RUNNER, from the chat itself.
   *
   * This pane already knows what it is — the row carries the backend, the mode
   * and the startup command. The only thing missing is a live process, so the
   * empty state's job is ONE button that starts it, not a sentence telling the
   * reader to go type `muxpad agent` in a terminal. Mobile is the primary
   * surface and there is no terminal on a phone; that instruction was
   * unreachable advice on the one device it was most likely to be read on.
   *
   * `respawnPane` is the right verb rather than a conversion: it re-types the
   * pane's OWN startup_cmd, so the chat comes back as itself (same harness,
   * same mode, same folder, resuming its session where it has one) instead of
   * being re-chosen.
   */
  const [startBusy, setStartBusy] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);
  const startStall = useRef<number | undefined>(undefined);
  /**
   * The harness the user tapped, with its (pre-answered) folder and model,
   * waiting on "Start". Non-null = the launch card is open in place of the
   * strip. Nothing has been sent to the server yet — this is the step that
   * used to not exist, when a tap converted the pane instantly and invisibly.
   */
  const [staged, setStaged] = useState<{
    backend: AgentBackendId;
    cwd: string;
    model: string | null;
  } | null>(null);
  /** Recent folders + per-backend model lists for the card. Fetched once, and
   *  only for a chat that is actually showing the offer. */
  const [launchOptions, setLaunchOptions] = useState<AgentLaunchOptions | null>(null);
  const launchFetched = useRef(false);
  // PREFETCH on the strip, not on the card. Fetching when the card opens meant
  // its first frame had no folder chips and a models list of just "Default",
  // which then popped in — the exact layout jump the single-request design
  // exists to avoid. Worse, `launchFetched` was set before the request
  // resolved, so ONE failed fetch left the card Default-only for the rest of
  // the mount and the user again "can't change the model". Now it is fetched
  // as soon as the offer is on screen, and a failure is retryable.
  const wantLaunchOptions = staged !== null || !hasMessages;
  useEffect(() => {
    if (!wantLaunchOptions || launchFetched.current) return;
    let cancelled = false;
    void api
      .agentLaunchOptions()
      .then((o) => {
        if (cancelled) return;
        // Only a SUCCESS closes the door. A rejected fetch leaves the flag
        // clear so opening the card can try again.
        launchFetched.current = true;
        setLaunchOptions(o);
      })
      .catch(() => {
        // Suggestions are a convenience: with none, the card still shows the
        // pane's own folder and "Default", which is a complete answer. Do not
        // block the card on this, and do not shout about it.
      });
    return () => {
      cancelled = true;
    };
  }, [wantLaunchOptions]);
  /**
   * One helper for all three conversions, because they all got the same two
   * things wrong.
   *
   * 1. THE WATCHDOG FIRED ON SUCCESS. Each of these used to arm a 12s timer
   *    after a SUCCESSFUL call that set an error ("still starting — tap … to
   *    retry") and re-enabled the strip. That was written for the old
   *    full-screen picker, which unmounted the moment `pendingPick` cleared —
   *    the timer was then a no-op. The empty-chat "open instead:" strip does
   *    NOT unmount (same ChatPane, same mount), so every successful conversion
   *    showed a false error 12 seconds later. Worse, after as-terminal /
   *    as-web the ChatPane is merely HIDDEN, so the timer fired into a pane
   *    the user had already left. The route now returns only once the new
   *    runtime actually exists (see /agent-backend, /as-terminal), so a
   *    resolved call IS the confirmation — clear busy on success, show no
   *    error, and never contradict a conversion that worked.
   *
   *    A watchdog still exists, but a DIFFERENT one: neither `fetch` nor the
   *    ptyd RPC layer sets a timeout, so a control socket that stays OPEN and
   *    stops answering leaves the request pending forever and the strip
   *    disabled with no error and no escape but a reload. This timer only
   *    RE-ENABLES the strip (and says so plainly) — it never claims failure,
   *    and it is cleared on settle and on unmount.
   *
   * 2. A 409 REFUSAL WAS TREATED AS A TRANSIENT ERROR. "this chat already has
   *    messages" is the server telling us our empty-looking view is wrong;
   *    believe it and flip hasMessages, which retires the strip instead of
   *    leaving it armed to 409 again on the next click.
   */
  const pickStall = useRef<number | undefined>(undefined);
  useEffect(
    () => () => {
      window.clearTimeout(pickStall.current);
    },
    [],
  );
  /**
   * The REFUSAL, kept apart from `pickError`.
   *
   * A 409 flips `hasMessages`, and that immediately re-routes the empty state
   * to the "Loading conversation…" spinner — which used to be rendered by a
   * branch that knows nothing about `pickError`, so the server's explanation
   * ("this chat already has messages — open a new tab instead") was set and
   * then thrown away in the same tick. The user saw the strip vanish and a
   * spinner appear, which reads as the app agreeing with them. This one is
   * sticky and is rendered by BOTH branches.
   */
  const [convertRefusal, setConvertRefusal] = useState<string | null>(null);
  /** A conversion that LANDED, held briefly so the change is announced rather
   *  than merely being true. Cleared on a timer — see CONVERT_CONFIRM_MS. */
  const [converted, setConverted] = useState<ConversionReceipt | null>(null);
  const confirmTimer = useRef<number | undefined>(undefined);
  useEffect(
    () => () => {
      window.clearTimeout(confirmTimer.current);
    },
    [],
  );
  const runConversion = useCallback(
    async (
      busyKey: AgentBackendId | 'terminal' | 'web',
      fallback: string,
      go: () => Promise<void>,
    ) => {
      setPickBusy(busyKey);
      setPickError(null);
      setConvertRefusal(null);
      window.clearTimeout(pickStall.current);
      pickStall.current = window.setTimeout(() => {
        setPickBusy(null);
        setPickError('still working — tap again to retry');
      }, CONVERT_STALL_MS);
      try {
        await go();
        window.clearTimeout(pickStall.current);
        setPickBusy(null);
        setPickError(null);
        return true;
      } catch (e) {
        window.clearTimeout(pickStall.current);
        setPickBusy(null);
        const { message, refused, hasMessages: nowHasMessages } = conversionFailure(e, fallback);
        if (refused) {
          // The refusal owns the message — putting it in `pickError` too
          // printed the same sentence twice, once in the sticky banner and
          // once under the strip.
          setConvertRefusal(message);
          setStaged(null);
        } else {
          setPickError(message);
        }
        // Only `has_messages` corrects our render: the server is telling us the
        // chat we drew as empty is not. A `mid_turn` refusal leaves the empty
        // state alone — the offer is legitimately available again in a moment.
        if (nowHasMessages) setHasMessages(true);
        return false;
      }
    },
    [],
  );
  /**
   * Commit the staged harness: convert, then SAY SO.
   *
   * The identity change (logo, name, folder line in the greeting) lands on its
   * own when the new runner hellos — but that is a few seconds away and looks
   * like nothing happening. The confirmation is immediate and names exactly
   * what was started, including the folder and model the user just chose, so a
   * mis-tap is legible instead of silent.
   */
  const startStaged = useCallback(async () => {
    if (!staged) return;
    const { backend, cwd, model } = staged;
    const dir = cwd.trim();
    // What the server RESOLVED, which is not always what we asked for: it snaps
    // the folder to the project root. Echoing our own input here put two
    // different folders on screen for one conversion — the receipt naming the
    // subdirectory the user typed, the greeting naming the root that actually
    // started.
    let resolved: { cwd: string | null; model: string | null } | null = null;
    const ok = await runConversion(backend, 'could not start the agent', async () => {
      // 'agent' = Agent mode, NO house overlay. Choosing a harness by name means you
      // want that harness as it ships — capabilities injection only.
      resolved = await api.setAgentBackend(paneId, backend, 'agent', {
        ...(dir ? { cwd: dir } : {}),
        ...(model ? { model } : {}),
      });
    });
    if (!ok) return;
    setStaged(null);
    setConverted({
      backend,
      cwd: (resolved as { cwd: string | null } | null)?.cwd ?? dir,
      model: (resolved as { model: string | null } | null)?.model ?? model,
    });
    window.clearTimeout(confirmTimer.current);
    confirmTimer.current = window.setTimeout(() => setConverted(null), CONVERT_CONFIRM_MS);
  }, [staged, paneId, runConversion]);
  // Review R3 (L1): no terminal offer for a team member.
  const terminalOk = mayUseTerminal(useMe());
  const chooseTerminal = useCallback(
    () =>
      runConversion('terminal', 'could not open the terminal', () =>
        api.convertPaneToTerminal(paneId),
      ),
    [paneId, runConversion],
  );
  const chooseWeb = useCallback(
    () => runConversion('web', 'could not open the web view', () => api.convertPaneToWeb(paneId)),
    [paneId, runConversion],
  );
  /**
   * Start the agent this pane is already configured to run.
   *
   * Success is NOT the 204 — it is the runner's hello, which arrives as a
   * session frame some seconds later. So the button keeps spinning past the
   * response and is released by whichever comes first: the session landing
   * (the effect below) or the stall timer. A failure that the server can name
   * (ptyd down → 503 with a reason) is shown verbatim; that sentence is the
   * honest answer the shell instruction was standing in for.
   */
  const startAgent = useCallback(async () => {
    setStartBusy(true);
    setStartError(null);
    window.clearTimeout(startStall.current);
    startStall.current = window.setTimeout(() => {
      setStartBusy(false);
      setStartError('the agent did not come up — tap to try again');
    }, AGENT_START_STALL_MS);
    try {
      await api.respawnPane(paneId);
    } catch (e) {
      window.clearTimeout(startStall.current);
      setStartBusy(false);
      setStartError(e instanceof Error && e.message ? e.message : 'could not start the agent');
    }
  }, [paneId]);
  // The runner arrived — stop spinning and drop any stale complaint. Also the
  // unmount/pane-switch cleanup, so a timer can't fire into a later pane.
  useEffect(() => {
    if (session?.current_sid) {
      window.clearTimeout(startStall.current);
      setStartBusy(false);
      setStartError(null);
    }
  }, [session?.current_sid]);
  useEffect(() => {
    // A changed error can settle a retry. The error that was already on
    // screen when the user pressed Start stays visible while it runs.
    if (!provisionError) return;
    window.clearTimeout(startStall.current);
    setStartBusy(false);
  }, [provisionError]);
  useEffect(
    () => () => {
      window.clearTimeout(startStall.current);
    },
    [],
  );

  const showTranscript =
    Boolean(session?.current_sid) && (events.length > 0 || Boolean(optimisticUser) || sending);

  // team-muxpad: the echo and the queue are a person's words before the
  // transcript has them, so they get the author the transcript row will get
  // — the server's tag when it carries one, else this client's own person for
  // a send it made itself — and never the tag as text.
  const teamMe = useTeamMe();
  const myName = team && teamMe?.user ? displayName(teamMe.user) : '';
  // Never strip `[from …]` off the user's own untagged draft (`ownEcho`): if
  // they literally typed `[from bob] hi`, it must show under THEIR own name.
  const isOwnEcho = Boolean(optimisticUser && optimisticUser === ownEcho.current);
  const echoTag = team && optimisticUser && !isOwnEcho ? splitAuthorTag(optimisticUser) : null;
  const echoText = echoTag?.rest;
  const echoAuthor = echoTag?.name ?? (team && isOwnEcho ? myName : '');
  const queuedTag = (text: string) => (team ? splitAuthorTag(text) : null);

  const emptyBody = useMemo(() => {
    if (showTranscript) return null;
    if (session === undefined)
      return (
        <div className="chat-empty">
          <div className="chat-empty-spinner" aria-hidden="true" />
          <p>{connected ? 'Loading conversation…' : 'Connecting…'}</p>
        </div>
      );
    if (session === null || !session.current_sid) {
      // Grace: a just-created agent tab has no session row until its runner
      // boots and hellos (a few seconds) — spin briefly before declaring
      // there's nothing here.
      //
      // …UNLESS the server has already told us the spawn failed. Then the grace
      // is a spinner over a known answer, and the honest screen is available
      // now. `provisionError` is only set once every retry is spent, so this
      // cannot pre-empt a provision that is still in progress.
      // ── A NEW CHAT HAS NOTHING TO LOAD, AND SHOULD NOT SAY IT IS LOADING ──
      //
      // Measured on this install, pressing "New chat": `Connecting…` at
      // 104 ms, `Starting…` at 917 ms, the greeting only at 3402 ms. Three
      // and a half seconds of spinner on a conversation that does not exist
      // yet — reported as "new chats show a stuck loading chat; there's
      // nothing to load, it's a new chat", which is exactly right.
      //
      // The spinner was waiting for the RUNNER, and the greeting does not
      // depend on the runner. The server has already said this pane has never
      // held a message (`hasMessages` on the session frame, false here even
      // before a session row exists), and the composer is already open and
      // accepting text while the agent boots — a send before `hello` rides
      // the server queue. So everything the screen is for is available; only
      // the spinner disagreed.
      //
      // It still spins when it genuinely does not know: `hasMessages` starts
      // TRUE and only a server frame clears it, so a chat with history can
      // never be greeted over.
      // `!stale` as well: the grace exists so that a runner which NEVER boots
      // eventually turns into "nothing is running here, press to start"
      // (ChatNoRunner below). Greeting unconditionally swallowed that — a dead
      // chat would have greeted you for ever and never offered the button.
      if (!hasMessages && !stale && !provisionError)
        return (
          <div className="chat-empty">
            <ChatReadyGreeting
              assistant={session?.assistant}
              cwd={folder?.cwd ?? null}
              mode={mode}
              converted={converted}
              refusal={convertRefusal}
            />
          </div>
        );
      if (!stale && !provisionError)
        return (
          <div className="chat-empty">
            <div className="chat-empty-spinner" aria-hidden="true" />
            <p>Starting…</p>
          </div>
        );
      // Nothing is running here — but this pane already knows WHAT to run, so
      // the affordance is a button, not shell homework. See ChatNoRunner.
      //
      // `failed` is what turns the neutral screen into an honest one: same verb,
      // same button, different sentence — because "this chat has no agent yet"
      // and "this chat's agent could not be started, here is what said no" are
      // different facts and were being reported as the same one. `startError`
      // (this session's own failed tap) still wins when there is one: it is the
      // newer of the two.
      return (
        <ChatNoRunner
          busy={startBusy}
          error={startError ?? provisionError}
          failed={provisionError !== null}
          onStart={() => void startAgent()}
        />
      );
    }
    // The server SAYS there is history, we just haven't rendered it yet —
    // history replays asynchronously, so this window opens on every
    // reconnect. Spin; do NOT greet, and above all do not offer to convert
    // the pane out from under a real conversation.
    if (hasMessages)
      return (
        <div className="chat-empty">
          {/* The refusal rides THIS branch too — a 409 is precisely what
              lands the user here, and dropping it was the whole bug. */}
          {convertRefusal ? (
            <output className="chat-convert-refusal">{convertRefusal}</output>
          ) : null}
          <div className="chat-empty-spinner" aria-hidden="true" />
          <p>Loading conversation…</p>
        </div>
      );
    // A live agent runner with no transcript yet is a FRESH session (the
    // transcript file only appears on the first message) — greet, don't
    // spin for 8s and then claim the session "may have ended".
    if (session.writer === 'sdk') {
      return (
        <div className="chat-empty">
          <ChatReadyGreeting
            assistant={session.assistant}
            cwd={folder?.cwd ?? null}
            mode={mode}
            converted={converted}
            refusal={convertRefusal}
          />
          {/* No "send a message below" line: the composer is right there
              with the cursor already in it, so saying so was noise that
              pushed the one thing worth reading — the alternatives — out
              of the eye's path. */}
          {staged ? (
            <HarnessLaunchCard
              backend={staged.backend}
              folders={launchOptions?.folders ?? []}
              models={launchOptions?.models[staged.backend] ?? []}
              paneCwd={folder?.cwd ?? null}
              cwd={staged.cwd}
              setCwd={(v) => setStaged((s) => (s ? { ...s, cwd: v } : s))}
              model={staged.model}
              setModel={(v) => setStaged((s) => (s ? { ...s, model: v } : s))}
              busy={pickBusy !== null}
              error={pickError}
              onCancel={() => {
                setStaged(null);
                setPickError(null);
              }}
              onStart={() => void startStaged()}
            />
          ) : queue.length === 0 ? (
            <OpenInsteadStrip
              busy={pickBusy}
              error={pickError}
              onBackend={(b) => setStaged({ backend: b, cwd: folder?.cwd ?? '', model: null })}
              // A TEAM MEMBER HAS NO TERMINAL (review R3 L1), and this call
              // site forgot: `terminalOk` gated the legacy full-screen chooser
              // below and not the strip that replaced it, so the one offer
              // people actually see showed members a button the server then
              // refused. The strip's own prop says so — "Absent = no terminal
              // offer" — which is how this was spotted, reading it while
              // driving a real team install on the VM.
              {...(terminalOk ? { onTerminal: () => void chooseTerminal() } : {})}
              onWeb={() => void chooseWeb()}
            />
          ) : (
            // Messages are parked waiting for this agent, so the chat is not
            // empty in any sense the user would recognise and converting
            // would respawn the runner out from under them.
            //
            // The server agrees and REFUSES: `agentPaneHasMessages` returns
            // true on a non-empty queue, first thing. (An earlier comment
            // here claimed the opposite and called this gate "the only thing
            // standing between a stray tap and a lost message" — it is not,
            // it is the second line.) So this branch is presentation only,
            // and rendering `null` was wrong: it removed the harness offer,
            // Terminal, Web view AND any explanation, leaving a silent dead
            // end with no way out.
            <p className="chat-empty-hint">
              {queue.length === 1 ? 'A message is' : `${queue.length} messages are`} waiting for
              this agent to start. Other harnesses are offered once the queue drains.
            </p>
          )}
        </div>
      );
    }
    // NOT an sdk writer. A conversion passes THROUGH here: the convert route
    // kills the old runner, teardown sets writer='none', and the pane sits in
    // this branch until the new runner hellos. So this is exactly the window
    // the receipt exists to cover, and it used to render nothing at all —
    // press "Start Claude", watch the card vanish, and get "Waiting for the
    // first message…" or, past the 8s stale timer, "This session may have
    // ended." That is the original complaint ("it doesn't seem to do
    // anything") reappearing in the gap between the two runners.
    return (
      <div className="chat-empty">
        {converted ? (
          <output className="chat-convert-confirm">
            <AgentBackendLogo backend={converted.backend} size={14} />
            <span>
              Starting {backendLabel(converted.backend)}
              {converted.model ? ` · ${converted.model}` : ''}
              {converted.cwd ? ` · ${converted.cwd}` : ''}
            </span>
          </output>
        ) : null}
        {convertRefusal ? <output className="chat-convert-refusal">{convertRefusal}</output> : null}
        {stale && !converted ? (
          <>
            <div className="chat-empty-mark" aria-hidden="true">
              ✳
            </div>
            <p className="chat-empty-title">No messages here</p>
            <p className="chat-empty-hint">
              This session may have ended. Switch to Terminal, or start a new one with{' '}
              <code>muxpad agent</code> (chat) or <code>muxpad claude</code> (terminal).
            </p>
          </>
        ) : (
          <>
            <div className="chat-empty-spinner" aria-hidden="true" />
            {/* A respawn in flight is not a wait for the user's first
                message — say which one is happening. */}
            <p>{converted ? 'Starting the session…' : 'Waiting for the first message…'}</p>
          </>
        )}
      </div>
    );
  }, [
    showTranscript,
    session,
    connected,
    stale,
    hasMessages,
    pickBusy,
    pickError,
    startBusy,
    startError,
    provisionError,
    startAgent,
    staged,
    launchOptions,
    converted,
    convertRefusal,
    startStaged,
    folder,
    queue,
    chooseTerminal,
    chooseWeb,
    terminalOk,
    mode,
  ]);

  const body = useMemo(() => {
    if (!showTranscript) return null;
    const { resultFor, consumed } = toolIndex;
    // `anchorId` is set ONLY for rows the scroll memory may anchor to, which
    // means TOP-LEVEL rows. Rows rendered inside an expanded ActionGroup are
    // nested under that group's own anchored box, so stamping them too would
    // break the one property the anchor lookup relies on: that `[data-eid]`
    // in document order have monotonically increasing bottoms (a parent's box
    // encloses its children's). ActionGroup receives this as a one-argument
    // callback, so its nested rows get `undefined` and stay unanchored.
    const renderEvent = (e: ChatEvent, anchorId?: string) => {
      // Exactly one row is ever highlighted, and every other row is handed the
      // same stable `undefined` — which is what keeps `ChatRow`'s memo intact,
      // so a jump re-renders one message instead of re-parsing the markdown of
      // the whole transcript.
      const hl = jumpTargetId && e.id === jumpTargetId ? jumpTerms : undefined;
      if (e.kind === 'tool_use') {
        // A subagent launch reads as an event ("agent X launched"), not a
        // tool call — its own bubble, mirroring the finish notice.
        if (isAgentLaunch(e))
          return (
            <AgentLaunchCard
              key={e.id}
              description={agentLaunchDescription(e)}
              anchorId={anchorId}
            />
          );
        return (
          <ToolRow
            key={e.id}
            use={e}
            result={resultFor.get(e.toolUseId)}
            anchorId={anchorId}
            onOpen={setOpenTool}
          />
        );
      }
      if (e.kind === 'tool_result')
        return <ToolRow key={e.id} result={e} anchorId={anchorId} onOpen={setOpenTool} />;
      return (
        <ChatRow key={e.id} event={e} anchorId={anchorId} onOpenImage={setOpenImage} hl={hl} />
      );
    };

    // A long agentic stretch renders as ONE collapsed block instead of a
    // wall of per-action rows: consecutive tool/thinking events (an
    // "action run") fold behind a count + tool summary, expandable in
    // place. Real prose — user and assistant text — always breaks a run
    // and renders as normal messages. The in-flight run folds too (the
    // count ticks live; the working label names the running tool) —
    // rendering it unfolded made blocks visibly "merge" when the turn
    // closed, which read as a glitch.
    const renderable = voiced.filter((e) => !(e.kind === 'tool_result' && consumed.has(e.id)));
    // Agent launches break runs (like prose) so each renders as its own
    // launch bubble — never buried inside a "5 actions · Agent ×5" fold.
    //
    // In Chat mode, demoted assistant prose is an action too: that is the
    // whole mechanism — deliberation goes where tool calls go, one tap from
    // being read in full, and only a deliberate `reply` breaks the run as a
    // real message.
    // `isAction` lives in chat-voice.ts beside the rest of the fold rules —
    // coalesceCronFires asks the same question of the same events.
    // Fold from TWO actions up — except a run carrying Chat mode's demoted
    // prose, which folds even alone. The rule lives in chat-voice.ts
    // (foldsAsActionRun) next to the demotion that creates those events, so
    // the two can be pinned together by a test.
    // Each top-level row, WITH the moment it happened — the spawn cards are
    // placed against these times (see the interleave below), so an entry that
    // records no time simply isn't a boundary. Nothing else reads `at`.
    const items: { at: number | null; node: React.ReactNode }[] = [];
    for (let i = 0; i < renderable.length; ) {
      const e = renderable[i] as ChatEvent;
      if (!isAction(e)) {
        items.push({ at: e.ts, node: renderEvent(e, e.id) });
        i++;
        continue;
      }
      let j = i;
      while (j < renderable.length && isAction(renderable[j] as ChatEvent)) j++;
      const run = renderable.slice(i, j) as ChatEvent[];
      if (!foldsAsActionRun(run)) {
        // Explicit arrow, not `.map(renderEvent)`: Array#map passes the INDEX
        // as the second argument, which is now the anchor id.
        items.push(...run.map((ev) => ({ at: ev.ts, node: renderEvent(ev, ev.id) })));
      } else {
        // ONE id for the React key and the scroll anchor, and it is the run's
        // FIRST event. These used to differ: the key flipped between the
        // first and last event depending on whether the run was still
        // trailing, which remounted the group (and, with the expansion keyed
        // the same way, silently collapsed it) exactly when the turn's reply
        // landed. The head is stable across a run growing at its tail and
        // across that trailing→closed transition; only a prepended batch
        // whose own tail is contiguous actions can move it, which is rare and
        // degrades to the ordinary "anchor not loaded" path.
        //
        // The EXPANSION is not keyed off it at all — see actionRunExpanded.
        const anchorId = (run[0] as ChatEvent).id;
        // A `thinking` block is an ACTION, so it folds into a run — and the
        // archive indexes thinking, so a search can legitimately land inside a
        // collapsed one. Force the run open in that case: a highlight nobody
        // can see is the same as no highlight, and this is the one place the
        // fold has to yield to something the user explicitly asked for. Not
        // written into `expandedGroups`, so the fold snaps back the moment the
        // highlight is dismissed rather than leaving the chat rearranged.
        const holdsHit = !!jumpTargetId && run.some((ev) => ev.id === jumpTargetId);
        items.push({
          // A folded run is placed by its HEAD, which is the same event the key
          // and the scroll anchor use — so a card whose spawn happened inside a
          // long run lands after the whole group, and stays there as the run
          // grows at its tail.
          at: (run[0] as ChatEvent).ts,
          node: (
            <ActionGroup
              key={`group-${anchorId}`}
              events={run}
              // Structural only: the live indicator itself arrives through
              // ChatLiveContext, which is derived far below this memo.
              tail={j >= renderable.length}
              expanded={actionRunExpanded(run, expandedGroups) || holdsHit}
              anchorId={anchorId}
              onToggle={() => {
                // A fold toggle is a height change the READER caused, in the
                // middle of the document — so it is an INPUT, not something to be
                // detected afterwards. The intent becomes "hold this header where
                // it is right now", measured before the commit that changes its
                // height, and the commit subscription satisfies it.
                onFoldToggled(anchorId);
                setExpandedGroups((prev) => toggleActionRun(run, prev));
              }}
              renderEvent={renderEvent}
            />
          ),
        });
      }
      i = j;
    }

    return (
      <>
        {/* The spawn cards, dropped in WHERE THE SPAWN HAPPENED — the child's
            `created_at` against the entries' own times. Everything that makes
            them what they are is in that one call: they scroll with the
            conversation, they cannot become furniture, and they cannot drift,
            because nothing here remembers a position.

            Not deduped against the directed cards below any more. That dedup was
            right while both were blocks at the foot of the log — one chat, two
            adjacent cards, drawn twice. They are different statements in
            different places now: this one is "you started this, here", and the
            other is "a request to it is in flight". Suppressing the spawn entry
            because of an unrelated later `@` would delete a piece of the record
            from the middle of the conversation. */}
        {threadSpawnPairs(
          collapseSpawnPairs(
            interleaveSpawnCards(
              // Browser moments go in FIRST, as ordinary timed entries, so the
              // spawn-card interleave — and the file it lives in — never has to
              // know browsers exist. A browser opening and an agent getting stuck
              // are two moments in the log, not a status light above it.
              // ACTIONS go in next, by the same rule and for the same reason:
              // a Slack message sent from this chat is a thing that happened
              // at a point in it, and the only durable record of it. The
              // conversation holds the agent SAYING it posted; this is
              // whether it went. See lib/chat-actions.
              injectActionCards(
                injectBrowserMoments(
                  items,
                  browserMoments,
                  (moment) => (
                    <BrowserCard
                      key={`browser:${moment.profile}:${moment.at}:${moment.kind}`}
                      moment={moment}
                      onOpen={(mode) =>
                        openBrowser(moment.browser, mode, browserOpenIntent(moment))
                      }
                      onAnswer={(outcome) => answerBrowser(moment.profile, outcome)}
                    />
                  ),
                  // The same window floor the cards get — a browser opened before the
                  // oldest loaded message is not placeable either.
                  { floor: items.find((e) => e.at !== null)?.at ?? null },
                ),
                chatActions,
                (action) => <ActionCard key={`action:${action.id}`} action={action} />,
                {
                  floor: items.find((e) => e.at !== null)?.at ?? null,
                  // A run of READS folds to one row. Fifteen cards saying what
                  // was searched, with the answer below all of them, is the
                  // wall this removes — and the fold it borrows is the one
                  // already above it on the tool calls. Writes never fold:
                  // see lib/action-runs.
                  renderRun: (run) => (
                    <ActionRunCard key={`run:${run.actions[0]?.id ?? ''}`} run={run} />
                  ),
                },
              ),
              spawnedCards,
              // The window's lower edge, taken from the TRANSCRIPT rather than from
              // the list above — which has browser moments in it by now, and a
              // browser opening can be older than every message loaded. A card
              // below this edge is not placeable until history pages back to its
              // moment, UNLESS the server has said there is none earlier, in which
              // case it genuinely predates the conversation and belongs at the
              // head. See interleaveSpawnCards.
              { hasMoreOlder, floor: items.find((e) => e.at !== null)?.at ?? null },
            ),
            // A LAUNCH WITH NOTHING AFTER IT IS NOT A SECOND ENTRY. The pair
            // collapses into one card when the completion lands directly on
            // its own launch — which is rare, because the spawning turn ends
            // by saying it spawned something. So the pair that STAYS apart is
            // threaded instead: each end points at the other.
          ),
        ).map((x) => {
          if (x.kind === 'entry') return x.node;
          const kid = x.card.chat;
          // ONE state resolution for both kinds of card, in the lib and tested
          // there — including the `failed` that did not exist: a crashed worker
          // KEEPS its live row on purpose, so `!done` read it as still working and
          // its card span forever. Read off the corpus every render, which is what
          // keeps it honest after the card has scrolled up; the corpus is
          // live-patched from the server's own `tab.updated` (lib/all-tabs), so
          // nothing here polls and nothing caches a state.
          const state = spawnState(kid);
          // Closed-round entries carry a snapshot; the open round reads the live child.
          if (x.card.kind === 'launch') {
            // THE LAUNCH. "you started this, and it is running." Nothing else:
            // at a launch there is nothing to summarise, and once the work is
            // over its outcome lives on the completion entry at the bottom of the
            // log. Repeating it here would put the same fact in two places, with
            // the copy nobody can see being the one claiming to be current.
            //
            // So the mark SPINS while the child works and the slot is EMPTY once
            // it is finished. This card stops being a live indicator and becomes
            // what it always was underneath: the record that a launch happened.
            // THE CARD'S OWN ID, not one rebuilt from the child's tab. See
            // `SpawnCard.anchorId`: a worker is a sequence of rounds and draws a
            // pair of entries per round, so `spawn-${kid.tabId}` named 27 rows
            // in one log on the real database — a duplicate React key, and a
            // scroll anchor that resolved to the wrong card and threw the reader
            // 2,400px up the log off their own scroll event.
            const anchorId = x.card.anchorId;
            return (
              <ChatMentionCard
                key={anchorId}
                anchorId={anchorId}
                // ONE LINE, AND IT IS THE SAME ONE ITS COMPLETION SHOWS.
                //
                // This card used to carry the generated task line with the
                // HANDLE under it — two lines on the launch, one on the
                // completion, so the pair had different shapes and the glyph
                // beside them sat at the centre of a two-line block on one and
                // a one-line block on the other. "The icon… is not centred
                // vertically always." It was centred; the thing it was centred
                // on was a different height on each card.
                //
                // So: one line on both, and it is `spawnLabel` on both — the
                // generated task line, falling back to the headline and then
                // to the handle, which is never blank. The handle it used to
                // print underneath is the rail's business, and the rail is two
                // inches to the left.
                chat={{ ...kid.chip, name: spawnLabel(kid) }}
                // "At a minimum give them a sub-chat icon." A branch, in place of
                // the clock chip a sub-chat has no use for — see the component.
                mark="spawn"
                working={state === 'working'}
                // ─── SAY WHICH CARD THIS IS ──────────────────────────────────
                // The two entries carry the same name, the same mark and the
                // same shape, and once the work is over the launch card's
                // spinner goes out — so the pair differed only by the
                // COMPLETION having a tick and a chevron. Absence is not a
                // signal: "I'd expect better visual indication that this card
                // is agent launch, this card is agent done".
                //
                // A word in the slot the reader already scans, in the neutral
                // `note` tone — this is an annotation about the log, not a
                // lifecycle mark on the worker, and borrowing the tick's green
                // would claim something this card does not know. While the
                // child is working the spinner wins the slot, which is the one
                // state worth more than a word.
                // THE SAME CHIP AS ITS COMPLETION, differing only in hue and
                // glyph. They were a plain grey word and a green word with a
                // tick — "the complete and started labels differ in style
                // unnecessarily" — which made a pair of states read as two
                // kinds of thing. One shape, two hues: a ring while it is out
                // there, a tick when it is back.
                {...(state === 'working' ? {} : { state: 'started', tone: 'started' })}
                {...(x.thread ? { thread: x.thread } : {})}
                {...(x.pair ? { pair: x.pair } : {})}
                onOpen={() => openSubChatOrNavigate(kid)}
              />
            );
          }
          // THE COMPLETION — a SECOND entry, at the moment the work ended, which
          // is where the reader is looking when a long job finishes. Everything
          // the result is lives here.
          // THIS ROUND's result, not the tab's newest one. The tab carries one
          // report — the latest — so reading it for every completion card would
          // make an old card restate a result that belongs to a later round.
          const report = x.card.report ?? kid.report;
          // Its own anchor, so the two entries are separately addressable by the
          // scroll memory and expanding one holds the right row — and, since
          // rounds, so are ROUND THREE's two entries and round four's. Built in
          // `spawnCards`, which is the only thing that knows whether this entry
          // came from a round or from the tab-level fallback.
          const anchorId = x.card.anchorId;
          // NO DISCLOSURE ON A SPAWN CARD ANY MORE. It existed because the
          // report was a model's paragraphs and the card could only show the
          // first of them — "there's no toggle to expand to see a longer
          // summary". A report is now the worker's own ONE SENTENCE (the
          // `report` tool), so the card shows the whole thing and a caret is a
          // control that reveals nothing, charging the name 28px of width for
          // it on every card.
          //
          // What the caret used to open — the child's full final message — is
          // one tap away on the card itself, which opens the chat. That is a
          // better destination anyway: it is the work, not a longer summary
          // of it.
          return (
            <ChatMentionCard
              key={anchorId}
              anchorId={anchorId}
              // The SAME label and the same mark as its launch card: the two
              // entries are one worker seen twice, and a reader who scrolls past
              // the first has to recognise the second as the same thing.
              chat={{ ...kid.chip, name: spawnLabel(kid) }}
              mark="spawn"
              // NOTHING UNDER THE NAME unless there is a real summary — and it
              // is emphatically not the chat's headline, which is what used to be
              // here. That is HeadlineWriter's label: it restates the PROMPT
              // ("largest source files in muxpad" under a card named
              // `biggest-files`), and it is written on a six-minute interval, so
              // it turns up long after the work finished and then says nothing
              // about what the worker FOUND. A blank line beats a slow
              // meaningless one.
              //
              // The summary goes in the BODY, not in `sub`. `sub` is a one-line
              // slot that clips with an ellipsis — right for the directed card,
              // whose sub is the request you typed, and wrong for prose: it turned
              // a three-sentence summary into "Ranked the repo by line count:
              // ws.ts (4,812) and C…", which is the truncation this whole feature
              // is written against. The body wraps and takes a reading measure.
              body={spawnCardSummary(report)}
              // WHERE THE WORK IS. Not part of the summary and deliberately so:
              // these are scraped from the transcript, not generated, so they
              // land on a card whose summary was refused — which is exactly the
              // card that had nothing on it at all.
              artifacts={kid.artifacts}
              // A completion card only exists for a finished child, so `working`
              // is unreachable here — narrowed rather than asserted, because the
              // compiler cannot know that and a cast would hide it if it changed.
              // ONE VOCABULARY WITH THE LAUNCH CARD: `started` → `completed`.
              // The raw lifecycle word was the state's own name (`delivered`),
              // which is muxpad's word for what happened to the REPORT, not
              // the reader's word for what happened to the worker. The hue and
              // the glyph still come from the state; only the label is the
              // reader's.
              state={state === 'working' ? undefined : spawnStateLabel(state)}
              tone={state === 'working' ? undefined : state}
              // THE WHOLE LIFECYCLE, on the one card that is now the whole
              // record. Present only when this card absorbed its own launch:
              // where the pair survives, the launch card up the log is still
              // the thing that says when it started, and saying it twice is
              // what collapsing was for.
              {...(x.openedAt !== undefined
                ? { lifecycle: { startedAt: x.openedAt, endedAt: x.card.at } }
                : {})}
              {...(x.thread ? { thread: x.thread } : {})}
              {...(x.pair ? { pair: x.pair } : {})}
              onOpen={() => openSubChatOrNavigate(kid)}
            />
          );
        })}
      </>
    );
  }, [
    showTranscript,
    voiced,
    // Read by the spawn-card interleave below, to decide whether a card older
    // than the loaded window can be placed yet. It was missing, so a card
    // could sit at the wrong edge until some other dependency changed.
    hasMoreOlder,
    expandedGroups,
    jumpTargetId,
    jumpTerms,
    toolIndex,
    // The cards live in the transcript now, so the transcript re-renders when a
    // child is spawned or finishes. That is one memo recompute per `tab.updated`
    // for this chat's children — the rows themselves are memoized, which is what
    // makes the indicator update in place instead of re-parsing the log.
    spawnedCards,
    // The card's own open handler — it routes one of THIS chat's workers into
    // the drawer and anything else to a navigation, and it closes over the
    // sub-chat list, so the transcript rebuilds when that list changes.
    openSubChatOrNavigate,
    // Same reason as `spawnedCards` above: browser cards live IN the transcript,
    // so the transcript has to rebuild when one arrives or changes. Without
    // this the cards render once and then lie — a summons answered ten minutes
    // ago keeps shouting, because the memo never recomputes.
    browserMoments,
    openBrowser,
    answerBrowser,
    // Same again for the action cards: they live IN the transcript, so it has
    // to rebuild when one lands or resolves — otherwise a card says "waiting
    // for you" forever over a message that was approved.
    chatActions,
    onFoldToggled,
  ]);

  // The agent is working when: we're driving a turn (`sending`), tokens are
  // streaming, OR — for sessions WITHOUT a runner (legacy/TUI views) — the
  // newest event is a tool_use still awaiting its result. That transcript
  // heuristic must never apply to agent panes: their turn frames are
  // authoritative, and a BACKGROUND subagent's dispatch legitimately leaves
  // its tool_result pending for minutes after the turn ended. Gated on the
  // DURABLE startup_cmd marker (agentNative), not the session writer — the
  // writer flips to 'none' whenever the runner is briefly detached, which
  // used to re-arm the heuristic on exactly the panes it was disabled for.
  const lastEvent = events[events.length - 1];
  const pendingTool =
    !agentNative && lastEvent?.kind === 'tool_use' && !toolIndex.resultFor.has(lastEvent.toolUseId);
  const agentWorking = Boolean((sending || streamingText || pendingTool) && session?.current_sid);

  // What the working row says — see `workingRowLabel`. NULL when no tool is
  // running: the dots carry "something is coming, here", and the bar above the
  // composer owns the word. Two surfaces said `Working…` a hundred pixels
  // apart until the decision moved next to the bar's own.
  const unresolvedTool = agentWorking ? (toolIndex.unresolvedTools[0] ?? null) : null;
  // The ARGUMENT first — see workingRowDetail. `Running Bash…` beside a fold
  // that already counts Bash calls is the one word in the row nobody needed.
  const workingLabel =
    workingRowDetail(unresolvedTool?.name, unresolvedTool?.input) ??
    workingRowLabel(unresolvedTool?.name);
  // ── AND WHAT IT LAST SAID IT WAS DOING ────────────────────────────────
  // One line, from text the chat is HIDING, replaced rather than appended,
  // gone when the turn ends. See lib/working-hint for why this is not the
  // live scratchpad the comment below declines to stream.
  //
  // Derived from `voiced` rather than `events`: that is the list the reader
  // actually sees, so "is this already on screen" is asked of the same thing
  // that answers it.
  const hint = useMemo(() => (agentWorking ? workingHint(voiced) : null), [agentWorking, voiced]);

  // ── DOES THE LOG ALREADY END IN A FOLD? ───────────────────────────────
  //
  // If it does, that fold is this turn's own actions, and the live line goes
  // on its head instead of on a second row beneath it. Computed here rather
  // than inside the transcript memo because the ANSWER is needed out here —
  // it decides whether the standalone row draws at all — and it is cheap: the
  // trailing run is the maximal suffix of actions, which is the same run the
  // memo folds last.
  const tailFolded = useMemo(() => {
    const renderable = voiced.filter(
      (e) => !(e.kind === 'tool_result' && toolIndex.consumed.has(e.id)),
    );
    let i = renderable.length;
    while (i > 0 && isAction(renderable[i - 1] as ChatEvent)) i--;
    const run = renderable.slice(i) as ChatEvent[];
    return run.length > 0 && foldsAsActionRun(run);
  }, [voiced, toolIndex]);
  // The live line itself — one object, two possible homes. Null the instant
  // the turn ends, which is what takes it off the fold.
  const liveLine = useMemo(
    () =>
      agentWorking && !streamingText ? (
        <ChatWorkingLine variant={workingVariant} hint={hint} label={workingLabel} />
      ) : null,
    [agentWorking, streamingText, workingVariant, hint, workingLabel],
  );

  // The live roster is the union of two sources, and they cover each other's
  // blind spot:
  //
  //  1. The SERVER's durable roster (`subagents`) — authoritative. It is held
  //     from the launching tool_use to an explicit finish, survives turn-done
  //     and reconnects, and is re-announced by the runner on every reconnect.
  //     This is the one that used to be missing entirely.
  //  2. The TRANSCRIPT — every Agent/Task launch minus the ones whose finish
  //     landed. Still needed: it covers launches from BEFORE this server
  //     process (or this runner) started, which the server's roster cannot
  //     know about.
  //
  // Nothing is evicted on a clock any more. The old 30s stale gate is gone —
  // see SUBAGENT_QUIET_MS.
  const now = Date.now();
  // Collect FINISH task-notifications. Prefer the exact tool-use-id, but fall
  // back to the description embedded in the summary (`Agent "<desc>" finished`)
  // — the SERVER parses notices, and a server process predating the
  // tool-use-id change sends notices WITHOUT it, so id-only matching would
  // silently never remove anything (the roster accretes across rounds).
  // Description matches are counted so repeated names across rounds pair
  // launch↔finish FIFO.
  const finishedIds = new Set<string>();
  const finishByDesc = new Map<string, number>();
  for (const e of events) {
    if (e.kind !== 'notice' || e.variant !== 'task') continue;
    if (e.toolUseId) {
      finishedIds.add(e.toolUseId);
    } else {
      const m = /"([^"]+)"/.exec(e.text);
      if (m?.[1]) finishByDesc.set(m[1], (finishByDesc.get(m[1]) ?? 0) + 1);
    }
  }
  const seenAgentIds = new Set<string>();
  const rosterAgents: RosterAgent[] = [];
  for (const e of events) {
    if (e.kind !== 'tool_use' || !isAgentLaunch(e)) continue;
    const id = e.toolUseId;
    if (!id || seenAgentIds.has(id)) continue;
    // Finished if its FINISH notice landed (background), OR it has a real
    // (non-launch-ack) result (foreground). A background launch-ack does not
    // count — that was the bug that dropped every agent right after launch.
    const result = toolIndex.resultFor.get(id);
    const finishedByResult = !!result && !LAUNCH_ACK_RE.test(result.text ?? '');
    if (finishedIds.has(id) || finishedByResult) continue;
    const desc = agentLaunchDescription(e);
    // Consume a description-matched finish (only when no tool-use-id was sent).
    const descFinishes = finishByDesc.get(desc) ?? 0;
    if (descFinishes > 0) {
      finishByDesc.set(desc, descFinishes - 1);
      continue;
    }
    seenAgentIds.add(id);
    const p = subagents[id];
    rosterAgents.push({
      id,
      label: desc,
      steps: p?.steps ?? 0,
      busy: now - (p?.seenAt ?? subagentSeenAt.current.get(id) ?? 0) < SUBAGENT_QUIET_MS,
    });
  }
  // …then anything the SERVER holds that the transcript didn't yield. That is
  // the launch whose message scrolled out of the 128 KB history window (P2), or
  // one this socket connected too late to replay — cases where the transcript
  // simply cannot know, and the server can.
  for (const [id, p] of Object.entries(subagents)) {
    if (p.done || seenAgentIds.has(id) || finishedIds.has(id)) continue;
    // A launch the TRANSCRIPT has already resolved must not be resurrected
    // here. The foreground case is the one that bites: its completion is a
    // tool_result, so `finishedIds` (which only collects task-notifications)
    // says nothing about it — loop 1 correctly skipped it via finishedByResult,
    // which also means it isn't in seenAgentIds.
    const settled = toolIndex.resultFor.get(id);
    if (settled && !LAUNCH_ACK_RE.test(settled.text ?? '')) continue;
    seenAgentIds.add(id);
    rosterAgents.push({
      id,
      label: p.label ?? 'subagent',
      steps: p.steps,
      busy: now - (p.seenAt ?? subagentSeenAt.current.get(id) ?? 0) < SUBAGENT_QUIET_MS,
    });
  }
  // …and the CHILD CHATS, which are the parallel work muxpad itself spawns.
  // This cell is the persistent "something is running" indicator, and it read 0
  // through a dozen working children because it counted the harness roster only
  // — the user asked about that twice.
  //
  // `busy` is READ, not asserted. It used to be the literal `true` on every
  // child, on the reasoning that "a child is busy until it delivers" — which is
  // how a chat whose runner had DIED got a spinning row in this list. The list
  // is now already filtered to the running ones (`spawnedLive`), so liveness is
  // settled in exactly one place and this reads the same predicate rather than
  // overriding it with a constant.
  for (const kid of spawnedLive) {
    rosterAgents.push({
      id: `chat:${kid.tabId}`,
      label: kid.tabName,
      steps: 0,
      busy: childIsRunning(kid),
      chat: { workspaceSlug: kid.workspaceSlug, tabSlug: kid.tabSlug },
    });
  }
  // Each harness subagent's busy/quiet dot is evaluated against Date.now() —
  // with a silent background task nothing else triggers a re-render, so tick
  // every 3s ONLY while this pane is visible and a harness subagent is still
  // marked busy. Child chats (`a.chat`) are event-driven (not time-based), and
  // hidden kept-alive panes must not re-render on a timer.
  const hasBusySubagent = rosterAgents.some((a) => !a.chat && a.busy);
  const [, forceStaleCheck] = useState(0);
  useEffect(() => {
    if (!active || !hasBusySubagent) return;
    const t = window.setInterval(() => forceStaleCheck((n) => n + 1), 3_000);
    return () => window.clearInterval(t);
  }, [active, hasBusySubagent]);

  // THE NUMBER IS THE CHILD CHATS, and the subagents are named separately.
  // `rosterAgents` is a union of two populations — the chats spawned above, and
  // the harness subagents from the two loops before them — and sizing the cell
  // with `rosterAgents.length` made one number stand for both. Reported: the
  // cell read `5 agents` over 2 sidebar rows, and the question that came back
  // was whether it counts "some additional primitive that doesn't show up in
  // the sidebar". It did. `chat` is the discriminator the roster already
  // carries: a child chat has somewhere to navigate to, a subagent does not.
  // See live-status.ts for why the number must equal the rows.
  const rosterChats = rosterAgents.filter((a) => a.chat).length;
  const liveLabel = liveStatusLabel({
    // Child chats are NOT passed: the work-drawer button already spins for
    // them. See live-status.ts — this cell now carries only the population
    // that has no row anywhere else.
    subagents: rosterAgents.length - rosterChats,
    turnActive: sending,
  });

  // Harness pick: a `--pick` pane shows the picker here (not the tab bar).
  // Agents start a runner; Terminal / Web view convert the pane (URL chrome
  // auto-focuses when url is null).
  if (pendingPick) {
    return (
      <div
        className="chat-pane"
        data-slack-chat-pane={paneId}
        data-slack-active={active}
        data-slack-session={false}
      >
        {active && <PersonalApprovals paneId={paneId} />}
        {active && <SecretRequests paneId={paneId} active={active} />}
        <div className="chat-empty chat-harness-pick">
          <p className="chat-empty-title">What do you want to open?</p>
          <p className="chat-empty-hint">Pick an agent, or open a terminal / web view</p>
          {/* Same two-step as the empty-chat strip: an agent choice opens the
              launch card (folder + model) rather than starting blind. This
              legacy screen only exists for panes created before the chooser was
              retired, but it must not be the one place with the old behavior. */}
          {staged ? (
            <HarnessLaunchCard
              backend={staged.backend}
              folders={launchOptions?.folders ?? []}
              models={launchOptions?.models[staged.backend] ?? []}
              paneCwd={folder?.cwd ?? null}
              cwd={staged.cwd}
              setCwd={(v) => setStaged((s) => (s ? { ...s, cwd: v } : s))}
              model={staged.model}
              setModel={(v) => setStaged((s) => (s ? { ...s, model: v } : s))}
              busy={pickBusy !== null}
              error={pickError}
              onCancel={() => {
                setStaged(null);
                setPickError(null);
              }}
              onStart={() => void startStaged()}
            />
          ) : (
            <div className="chat-harness-choices">
              {AGENT_BACKENDS.map((b) => (
                <button
                  key={b.id}
                  type="button"
                  className="chat-harness-btn"
                  disabled={pickBusy !== null}
                  aria-busy={pickBusy === b.id}
                  onClick={() => setStaged({ backend: b.id, cwd: folder?.cwd ?? '', model: null })}
                >
                  <AgentBackendLogo backend={b.id} size={22} />
                  <span>{b.label}</span>
                  {pickBusy === b.id ? (
                    <span className="chat-harness-spin" aria-hidden="true" />
                  ) : null}
                </button>
              ))}
            </div>
          )}
          <div className="chat-harness-or">
            {terminalOk ? (
              <button
                type="button"
                className="chat-harness-quiet"
                disabled={pickBusy !== null}
                aria-busy={pickBusy === 'terminal'}
                onClick={() => void chooseTerminal()}
              >
                {pickBusy === 'terminal' ? (
                  <span className="chat-harness-spin" aria-hidden="true" />
                ) : (
                  <SvgTerminalGlyph />
                )}
                <span>Terminal</span>
              </button>
            ) : null}
            <button
              type="button"
              className="chat-harness-quiet"
              disabled={pickBusy !== null}
              aria-busy={pickBusy === 'web'}
              onClick={() => void chooseWeb()}
            >
              {pickBusy === 'web' ? (
                <span className="chat-harness-spin" aria-hidden="true" />
              ) : (
                <SvgGlobe />
              )}
              <span>Web view</span>
            </button>
          </div>
          {pickError ? <p className="chat-harness-error">{pickError}</p> : null}
          {/* A 409 sets convertRefusal, not pickError, and also clears the
              staged card. Without this the refusal was SWALLOWED here: tap a
              harness, press Start, the card closes and the screen is otherwise
              unchanged — which is the original "it doesn't seem to do anything"
              bug, re-created in the one screen whose own comment says it must
              not be the place with the old behaviour. */}
          {convertRefusal ? <p className="chat-harness-error">{convertRefusal}</p> : null}
        </div>
      </div>
    );
  }

  const sessionStrip = (
    <SessionBar
      paneId={paneId}
      folder={folder}
      status={agentStatus}
      {...(session?.assistant ? { assistant: session.assistant } : {})}
      liveLabel={liveLabel}
      agents={rosterAgents}
      onOpenChat={openChat}
      mode={mode}
      stale={staleRunner}
      host={remoteHost}
      rebasing={rebasing}
      rebaseBlocked={rebaseBlocked}
      onRebase={rebase}
      send={(obj) => {
        const sock = wsRef.current;
        if (!sock || sock.readyState !== WebSocket.OPEN) {
          setNotice({ text: 'Not connected — try again in a moment.', tone: 'info' });
          return;
        }
        sock.send(JSON.stringify(obj));
      }}
    />
  );

  /**
   * THE COMPOSER'S TOOLS — one element, placed differently by layout.
   *
   * DESKTOP puts it on a row of its own under the input, with the labels on
   * and the keyboard hint at the far end. TOUCH puts the same element back
   * beside the input, because a phone must not spend a whole row on a single
   * `+`: the row exists to carry three labels and a hint, and a phone is
   * carrying none of those. The mock-up's phone has no tool row for exactly
   * this reason.
   *
   * Three states, and only the first two are about layout:
   *  · collapsed  — one `+` and a sheet (touch, everything idle)
   *  · labelled   — Attach / Fork, named (desktop, everything idle)
   *  · expanded   — the real controls, whenever one of them is LIVE. A
   *    recording is not an action waiting to be taken, it is the thing you are
   *    doing, and its elapsed time and its stop cannot sit behind a `+`.
   */
  const composerTools = collapsedTools ? (
    <div className="chat-tools" ref={toolsRef}>
      <button
        type="button"
        className="chat-attach"
        onClick={() => setToolsOpen((o) => !o)}
        aria-haspopup="menu"
        aria-expanded={toolsOpen}
        aria-label="Add to this message"
        title="Add to this message"
      >
        <SvgPlus />
      </button>
      {toolsOpen ? (
        <div className="chat-tools-sheet" role="menu">
          <button
            type="button"
            role="menuitem"
            className="chat-tools-item"
            onClick={() => {
              setToolsOpen(false);
              fileInputRef.current?.click();
            }}
          >
            <SvgScreenlessAttach />
            Attach a file
          </button>
          {voiceMic && voice.supported ? (
            <button
              type="button"
              role="menuitem"
              className="chat-tools-item"
              onClick={() => {
                setToolsOpen(false);
                voice.start();
              }}
            >
              <SvgMic />
              Dictate
            </button>
          ) : null}
          <button
            type="button"
            role="menuitem"
            className={`chat-tools-item${!forkCap.canFork ? ' -unavailable' : ''}`}
            disabled={forking}
            aria-disabled={!forkCap.canFork || undefined}
            title={
              forkCap.reason ??
              "Fork — a new chat that starts with this chat's full context. This chat keeps running."
            }
            onClick={() => {
              setToolsOpen(false);
              onForkWhole();
            }}
          >
            <SvgFork />
            Fork
          </button>
          {/* ── AND THE SESSION, IN THE SHEET ────────────────────────────
              A phone does not get a tool row: "I don't want that stuff to
              take up another line". The `+` already opens a surface for
              everything you can do to this chat, so the model chip rides it
              too — one more row in a sheet that is only on screen while you
              are using it, rather than a permanent line under the input. */}
          <div className="chat-tools-session">{sessionStrip}</div>
        </div>
      ) : null}
    </div>
  ) : labelledTools ? (
    <>
      <button
        type="button"
        className="chat-tool-btn"
        onClick={() => fileInputRef.current?.click()}
        title="Attach a file"
      >
        <SvgScreenlessAttach />
        Attach
      </button>
      {/* NO DICTATE BUTTON. The mic is the composer's own right-hand button
          while the field is empty (mic → send → queue, as drawn): dictation
          REPLACES typing, where everything else here adds something to a
          message you are writing. */}
      {/* ── Fork ────────────────────────────────────────────────────────
          Replaces `btw…` in the exact same command slot: a new PEER chat that
          carries this chat's real history (copied on disk by the server),
          rather than an empty chat told to read a 200-line tail. Backends that
          cannot be forked (Cursor, Antigravity) stay visible as muted and say
          honestly why on hover or click — never silently opening an empty chat. */}
      <button
        type="button"
        className={`chat-tool-btn${!forkCap.canFork ? ' -unavailable' : ''}`}
        disabled={forking}
        aria-disabled={!forkCap.canFork || undefined}
        onClick={onForkWhole}
        title={
          forkCap.reason ??
          "Fork — a new chat that starts with this chat's full context. This chat keeps running."
        }
      >
        <SvgFork />
        Fork
      </button>
    </>
  ) : (
    <>
      <button
        type="button"
        className="chat-attach"
        onClick={() => fileInputRef.current?.click()}
        aria-label="Attach a file"
        title="Attach a file"
      >
        <SvgAttach />
      </button>
      {voiceMic ? (
        <VoiceControl
          state={voice.state}
          detail={voice.detail}
          status={voice.status}
          supported={voice.supported}
          minutesLeft={voice.minutesLeft}
          elapsedMs={voice.elapsedMs}
          onStart={voice.start}
          onStop={() => voice.stop('user')}
        />
      ) : null}
    </>
  );

  return (
    // Every mention in the log resolves through this: rows are rendered by a
    // memoized component reached from several call sites, and a resolver
    // threaded as a prop through all of them would be a prop on every event
    // shape in the file. The value is memoized, so the transcript re-renders
    // when the CORPUS lands and not on the frames in between.
    <ChatMentionContext.Provider value={mentionContext}>
      <div
        className="chat-pane"
        ref={paneRef}
        onClickCapture={onLinkClick}
        onPointerDownCapture={onLinkPointerDown}
        data-slack-chat-pane={paneId}
        data-slack-active={active}
        data-slack-session={!!session?.current_sid}
      >
        {/* ── THE CHAT'S OWN HEAD ──────────────────────────────────────────
          Where the session lives: its name on the left, Branch and the session
          chip on the right.

          IT TOOK THREE TRIES TO PUT IT HERE. A full-width strip UNDER the
          composer cost a permanent row at the bottom of a phone ("it pushes
          the composer disproportionately upwards"). Hung off the composer's
          top edge it cost no row and painted over the last line of the
          transcript ("a bunch of fixed new elements on the top right of the
          composer"). Folded into the composer's own tool row it was neither,
          and it was still the wrong object: the composer is about the message
          you are writing, and none of this is.

          A head is the ordinary answer and the one the mock-up drew. It is
          ABOUT THE PANE, it is at the top where every other app puts that, and
          the room it costs is taken from the top of a scrolling log rather
          than from the bottom, where the keyboard already is.

          TOUCH SKIPS IT. The app's own top bar is already a header on a phone
          — workspace, chat name, pane controls — and a second one under it
          would be the row this whole exercise is about, moved. */}
        {/* ── WHAT THIS CHAT SET IN MOTION ───────────────────────────────
          The control and the panel. At the pane's top-right, over the log,
          because this app deliberately has no chat head (see ChatPane.css:
          a full-width strip was tried three times and removed) and inventing
          one for a single button would re-import the row cost that was
          deleted.

          Shown in every chat, including one that has never spawned anything:
          a control that appears only once there is something in it cannot be
          learned, and the panel's empty state says what it is for. The badge
          is the part that is conditional — it counts workers still going. */}
        {!nested ? (
          <>
            <button
              type="button"
              className="chat-drawer-open"
              data-running={runningSubs > 0 || backgroundLive > 0 ? 'true' : undefined}
              data-testid="chat-drawer-open"
              aria-expanded={drawerOpen}
              aria-label={drawerTitle}
              title={drawerTitle}
              onClick={() => {
                // Opened while a command runs, it opens ONTO the commands —
                // unless the reader left a sub-chat open in there.
                if (!drawerOpen && backgroundLive > 0)
                  setDrawer((d) => (d.paneId ? d : { tab: 'subchats', paneId: null }));
                setDrawerOpen((o) => !o);
              }}
            >
              <SvgWorkDrawer />
              {/* ── THE BADGE IS A SPINNER WHILE ANYTHING RUNS ──────────
                  It was the count, and the count alone looks the same
                  whether those workers are going or sitting there open. An
                  orbiting ring around the whole button was the first answer
                  and the wrong one — "replace the '1' with a spinner don't
                  spin the whole thing". The badge is already the corner the
                  eye checks, so the motion belongs in it.

                  The number goes while it spins. How MANY is the drawer's
                  own job, one tap away, and it is almost always one; whether
                  work is happening at all is the thing a closed drawer has
                  to be able to say. */}
              {runningSubs > 0 || backgroundLive > 0 ? (
                <span
                  className="chat-drawer-open__count -spinning"
                  aria-label={`${runningSubs + backgroundLive} running`}
                />
              ) : null}
            </button>
            {drawerOpen ? (
              <ChatDrawer
                commands={commandRows}
                outputs={taskOutputs}
                onReadOutput={readTaskOutput}
                tabId={spawnParent ?? tabId}
                corpus={spawnCorpus}
                actions={chatActions}
                tab={drawer.tab}
                onTab={(t) => setDrawer({ tab: t, paneId: null })}
                openPaneId={drawer.paneId}
                onOpenChat={(s) => setDrawer((d) => ({ ...d, paneId: s?.paneId ?? null }))}
                onClose={() => setDrawerOpen(false)}
                onNavigate={(chat) => openChat(chat)}
                // The real chat, mounted in the panel. `nested` is what stops
                // it offering a work drawer of its own inside a 420px column.
                renderChat={({ paneId: kidPane, tabId: kidTab }) => (
                  <ChatPane
                    key={kidPane}
                    paneId={kidPane}
                    tabId={kidTab}
                    active={active}
                    agentNative
                    nested
                  />
                )}
              />
            ) : null}
          </>
        ) : null}
        {/* Keep approval reachable while the chat transport is still connecting. */}
        {active && !composerOpen && <PersonalApprovals paneId={paneId} />}
        {active && !composerOpen && <SecretRequests paneId={paneId} active={active} />}
        {/* Fixed-position, draws nothing until you take the wheel. Mounted here
          rather than beside a card because the card that opened it may scroll
          away — or be unmounted by a poll — while the modal is still open. */}
        {browserModal}
        {sheetLink ? <LinkSheet url={sheetLink} onClose={() => setSheetLink(null)} /> : null}
        {/* We were asked to show WHERE the term is, and could not — so say so.
          Silently landing on an unchanged chat is the one outcome that reads as
          a broken search. Floats over the transcript rather than sitting in the
          flow: inserting a strip would reflow the log and move the very scroll
          position the jump is trying to hold. */}
        {jump && jumpMissed && !jumpTargetId ? (
          <output className="chat-search-missed">
            <span className="chat-search-missed-text" dir="auto">
              {hasMoreOlder
                ? `“${jump.query}” is further back than the history loaded here.`
                : `“${jump.query}” isn’t in this conversation’s messages.`}
            </span>
            {hasMoreOlder ? (
              <button
                type="button"
                className="chat-search-missed-more"
                onClick={() => {
                  // "Keep looking" is a fresh request, so it gets a fresh budget —
                  // re-claiming the same jump resets the controller's page count.
                  scroll.current?.dispatch({ t: 'search-jump' });
                  setJumpMissed(false);
                }}
              >
                Keep looking
              </button>
            ) : null}
            <button
              type="button"
              className="chat-search-missed-close"
              aria-label="Dismiss"
              onClick={clearJump}
            >
              ×
            </button>
          </output>
        ) : null}
        {/* tabIndex=0 because a keydown listener on an element only fires when
          focus is inside it, and this was a plain div: focus sat on <body>, the
          listener never saw a key, and PageDown moved the log 0px. The chat had
          no keyboard scrolling at all. A scrollable region is supposed to be
          focusable for exactly this reason; `role=log` names what it is for a
          screen reader now that it is in the tab order. */}
        <div
          className="chat-scroll"
          ref={scrollRef}
          onScroll={onScroll}
          // biome-ignore lint/a11y/noNoninteractiveTabindex: a SCROLLABLE region must be focusable or it cannot be scrolled by keyboard at all — the inverse of this rule's concern, and what axe's "scrollable-region-focusable" requires.
          tabIndex={0}
          role="log"
          aria-label="Conversation"
        >
          <div className="chat-list">
            {/* Out-of-flow top spinner: kept outside `body`'s useMemo so
              toggling `loadingOlder` mid-scroll never rebuilds the transcript
              tree on a phone. Still a direct child of `.chat-list` (position:
              relative) so it rides with the log at 0px flow height. */}
            {showTranscript && (loadingOlder || hasDeferredOlder) ? (
              <div className="chat-load-earlier-spinner" aria-hidden="true">
                <div className="chat-empty-spinner" />
              </div>
            ) : null}
            {/* ── THE END OF THE AUTOMATIC BUDGET ────────────────────────────
              Not an error and not a spinner: the history is all still there,
              muxpad has simply stopped dragging it in on its own. One click
              grants another whole budget rather than a single page — a reader
              who has said "further back" once is digging, and six clicks to
              cross what the scroll used to cross by itself is the friction this
              is trying not to add. See lib/history-budget. */}
            {showLoadEarlier({
              loaded: events.length,
              grants: olderGrants,
              hasMoreOlder,
            }) ? (
              <div className="chat-earlier">
                <button
                  type="button"
                  className="chat-earlier-btn"
                  onClick={() => {
                    setOlderGrants((n) => n + 1);
                    requestOlder();
                  }}
                  disabled={loadingOlder}
                >
                  {loadingOlder ? 'Loading…' : 'Load earlier messages'}
                </button>
              </div>
            ) : null}
            <ChatLiveContext.Provider value={liveLine}>
              {showTranscript ? body : emptyBody}
            </ChatLiveContext.Provider>
            {/* A DELIVERY IS NOT AN OUTGOING MESSAGE. muxpad hands a worker's
              result to this chat as a user-role message because that is the
              only door into a harness transcript, and echoing it drew a
              bubble on the RIGHT, in the reader's own voice, for the length
              of the turn it started — "as if it's coming from me". The
              transcript rows that replace it are the launch and completion
              cards, which already say it. See `isDeliveryText`; the durable
              queue's preview is filtered on the same rule below. */}
            {optimisticUser && !isDeliveryText(optimisticUser) ? (
              <div className="chat-turn chat-turn-arrive chat-turn-user">
                {/* Drawn as the row that replaces it will be: in a team chat a
                  person's message carries its author ABOVE the bubble, and the
                  server's `[from …]` tag is never words in it. */}
                {echoAuthor && (
                  <div className="chat-author" data-author={echoAuthor}>
                    {echoAuthor}
                  </div>
                )}
                <div className="chat-bubble" dir="auto">
                  {/* `QueuedText`, NOT `UserText`. This echo is the RAW outgoing
                    message, and a cron fire's raw text begins with its marker —
                    so a fire drained from the queue rendered a bubble full of
                    `<muxpad-cron id="…" fold="1">` XML for the length of its
                    turn. The comment at the `turn-start` handler said "a turn
                    nobody started carries no text and sets nothing", and that
                    stopped being true when the queue drain began stamping the
                    text it relayed.
                    Same component the queue preview already uses, for the same
                    reason: the two are the same thing seen a second apart. */}
                  <QueuedText text={echoText ?? optimisticUser} onOpenImage={setOpenImage} />
                </div>
              </div>
            ) : null}
            {agentWorking && !question && (Boolean(streamingText && !voiceOn) || !tailFolded) ? (
              <div className="chat-turn chat-turn-arrive chat-turn-assistant">
                {/* ── A COLUMN, BECAUSE A TURN IS A ROW ─────────────────────
                    `.chat-turn` is `display: flex`, so Stop — added as a
                    sibling of the message — became a flex ITEM beside it and
                    stretched to the turn's full height: a 350px pill floating
                    to the right of a streaming table. "Stop button goes crazy
                    when agent streams response."

                    The message and its Stop are one column inside that row.
                    Wrapped here rather than fixed with `align-self`, because
                    the intent is "at the FOOT of the turn" — which is a
                    stacking order, not a stretch to suppress. */}
                <div className="chat-turn-body">
                  {/* In Chat mode the token stream IS the private scratchpad — the
                  `reply` tool's argument streams as input_json, which the
                  runner does not forward — so showing it would put reasoning on
                  screen live and then take it back at turn end. The working
                  indicator is what a Chat-mode turn shows instead, and it names
                  the running tool so a silent pane never reads as stuck. */}
                  {/* ── AND NOTHING AT ALL WHEN THE FOLD IS SAYING IT ──────
                      `tailFolded` means the log already ends in this turn's
                      own actions, so the live line is riding that fold's head
                      and drawing it again here is the second line this whole
                      change exists to remove. */}
                  {streamingText && !voiceOn ? (
                    <div className="chat-msg">
                      <Markdown text={streamingText} />
                      <span className="chat-cursor" aria-hidden="true" />
                    </div>
                  ) : tailFolded ? null : (
                    <div
                      className="chat-msg chat-working"
                      aria-label={`${assistantLabel(session?.assistant)} is working`}
                    >
                      {/* THE TURN WITH NO FOLD YET. Everything about what
                          this line says — the sentence over the tool name, one
                          line, clamped — is in ChatWorkingLine, which the
                          trailing fold renders too. */}
                      <ChatWorkingLine variant={workingVariant} hint={hint} label={workingLabel} />
                    </div>
                  )}
                  {/* ── STOP IS NOT HERE ANY MORE ────────────────────────────
                      It was a pill at the foot of the running turn, which on a
                      phone meant the fold on the left, a Stop floating alone on
                      the right attached to nothing, and the composer beneath
                      both — three rows of chrome for one running turn.

                      It is the composer's own button now, in the one state
                      where that slot has nothing else to do (a running turn
                      with nothing typed). One place to look, one thing to
                      press, and the log goes back to being a record. */}
                </div>
              </div>
            ) : null}
            {/* A sub-chat's questions first: they are older than anything this
                chat can be asking now, and each names the worker it is from. */}
            {workerQuestions.map((wq) => (
              <QuestionCard
                key={`${wq.from.paneId}:${wq.qid}`}
                pending={wq}
                from={wq.from}
                onOpenFrom={() =>
                  openSubChatOrNavigate({
                    tabId: wq.from.tabId,
                    workspaceSlug: wq.from.workspaceSlug ?? '',
                    tabSlug: wq.from.tabSlug ?? '',
                  })
                }
                onAnswer={(answers) => answerWorkerQuestion(wq, answers)}
                onDismiss={() => dismissQuestion(wq.qid, wq.from.paneId)}
                sending={qSend.sending[cardKey(wq.qid, wq.from.paneId)]?.kind ?? null}
                unconfirmed={qSend.unconfirmed[cardKey(wq.qid, wq.from.paneId)] ?? null}
              />
            ))}
            {question ? (
              <QuestionCard
                key={question.qid}
                pending={question}
                onAnswer={(answers) => answerQuestion(question.qid, answers)}
                onDismiss={() => dismissQuestion(question.qid)}
                sending={qSend.sending[cardKey(question.qid)]?.kind ?? null}
                unconfirmed={qSend.unconfirmed[cardKey(question.qid)] ?? null}
              />
            ) : null}
            {/* Work this chat DIRECTED at another one. Furniture at the foot of
              the log, beside the pending queue, because that is what it is: a
              request IN FLIGHT somewhere else.
              IN FLIGHT IS THE WHOLE LICENCE, and it was not being enforced. A
              card stayed pinned after its report landed — reported, answered,
              done, and still sitting between the last message and the composer
              forever. Reported as "still have this weird thing fixed at the
              bottom". The answer is a real message in the transcript, which is
              where it belongs and where it already was; the card had nothing
              left to say.
              This is the same conclusion the spawn cards reached (see the note
              on `interleaveSpawnCards` above): anything that outlives its moment
              has to move into the log, because a pinned card cannot scroll away
              and so must keep earning its place forever.
              A card nothing ever answered STAYS — it is the only record that the
              request was made, since a direction is not written to this chat's
              transcript — but it says "no answer" and can be dismissed. */}
            {directed
              .filter((d) => !d.reportedAt)
              .map((d) => {
                // LIVE FIRST, snapshot second. `d.chip` is frozen at send time so
                // the card can draw on the first paint after a reload, before
                // `/api/tabs/all` has answered — that is still why it is stored.
                // But it was also the ONLY thing ever rendered, and the comment
                // claiming "the corpus refreshes it when it arrives" had no
                // implementing code: directing work to a done chat left a
                // done-looking card for as long as the card lived, even though the
                // message had just revived its recipient, and a rename or a
                // retirement never reached it either. The tab id is the durable
                // handle; the snapshot is the fallback while there is no corpus.
                const live = transcriptById.get(d.tabId);
                // A card that spins forever is the failure this state exists for:
                // the answer is a MODEL doing as it was asked, so a target that
                // was busy, misread the instruction, crashed, or simply answered
                // in prose without copying the marker left the card turning for
                // the rest of the week.
                const stale = directedIsStale(d);
                return (
                  <ChatMentionCard
                    key={d.id}
                    chat={live?.chip ?? d.chip}
                    sub={d.body}
                    working={!stale}
                    {...(stale ? { state: 'no answer' } : {})}
                    onOpen={() => openChat(live ?? d)}
                    // Dismissible only once it is clearly over: a live request
                    // vanishing under your hand would lose the sentence you sent.
                    {...(stale
                      ? { onDismiss: () => setDirected(removeDirected(paneId, d.id)) }
                      : {})}
                  />
                );
              })}
            {/* Work this chat SPAWNED used to be a block RIGHT HERE — one card
              per live child, pinned above the composer for as long as the child
              ran. It is in the transcript now, at the moment of the spawn (see
              `interleaveSpawnCards` in the body memo above), which is what the
              user asked for: an indication in the chat that you launched
              something, scrolling away with the conversation like any other
              entry, and no longer a second copy of what the status cell's
              "2 agents" says in the same eyeful.

              Nothing replaces it here. A card at the foot of the log is furniture
              by construction — it cannot scroll away, so it has to keep earning
              its place forever, and neither a cap nor an age ever made that true
              (see the history in lib/chat-mention). If you are adding a spawn
              card back to this block, the placement is the bug. */}
            {/* Server-owned pending queue rides at the BOTTOM of the chat —
              pending user bubbles under the latest message + working indicator,
              scrolling with the log. Dashed + muted = "waiting its turn"; edit
              pulls it back to the composer, cancel drops it before it runs. Both
              act on the server, so the change follows you across devices. */}
            {queue
              // A DELIVERY THE CARDS ALREADY COVER IS NOT A PENDING MESSAGE.
              // Its whole row — the dashed bubble, the edit and cancel
              // controls — was a third drawing of a worker that already has a
              // launch card and a completion card carrying its report.
              // Reported as "another pending card which was likely the actual
              // agent response". Same rule as the transcript chip
              // (`dropCardedDeliveries`), applied one layer earlier, because
              // the queue and the echo are what the reader sees FIRST.
              .filter((q) => !isDeliveryText(q.text))
              .map((q) => {
                // ─── A WAITING JOB IS NOT A MESSAGE YOU TYPED ──────────────
                // Everything in this queue used to render in the USER's slot:
                // right-aligned, a dashed version of a sent bubble, with edit
                // and cancel beside it. For a message you typed while the
                // agent was busy that is exactly right — it IS your message,
                // and it has not gone yet.
                //
                // A CRON FIRE is in the same queue and is none of those
                // things. Nobody typed it, it is not addressed to anyone, and
                // the row said only its name: a dashed pill reading
                // `⏱ nightrun-plumbing-test` on the right-hand side with a
                // restore arrow next to it. Reported as "this pending message
                // as if I typed it is just weird — what is it, where is it
                // coming from, what is it trying to say".
                //
                // So it gets the shape of the thing it is: the same quiet
                // sysnote strip the transcript uses for a fire that already
                // ran, saying in words what it is and what it is waiting for.
                // `Edit` is gone with it — restoring a schedule's prompt into
                // your composer is not an operation anybody wants — and
                // `Cancel` becomes SKIP, which is what cancelling one fire of
                // a repeating job actually does.
                const fire = parseCronMarker(q.text);
                if (fire) {
                  return (
                    <div key={q.id} className="chat-turn chat-turn-arrive chat-turn-notice">
                      <div className="chat-sysnote chat-sysnote-cron" title={q.text}>
                        <span className="chat-sysnote-icon" aria-hidden="true">
                          ⏱
                        </span>
                        <span className="chat-sysnote-text">
                          <b>{fire.marker.name}</b> is queued — a scheduled job, waiting for this
                          chat to finish
                        </span>
                        <button
                          type="button"
                          className="chat-sysnote-action"
                          onClick={() => cancelQueued(q.id)}
                          title="Skip this run — the schedule itself is unchanged"
                        >
                          Skip
                        </button>
                      </div>
                    </div>
                  );
                }
                return (
                  <div
                    key={q.id}
                    className="chat-turn chat-turn-arrive chat-turn-user chat-turn-queued"
                  >
                    <div className="chat-queued-actions">
                      <button
                        type="button"
                        className="chat-queued-edit"
                        onClick={() => editQueued(q)}
                        aria-label="Edit — restore to the composer"
                        title="Queued — tap to edit before it sends"
                      >
                        <SvgEdit />
                      </button>
                      <button
                        type="button"
                        className="chat-queued-cancel"
                        onClick={() => cancelQueued(q.id)}
                        aria-label="Cancel this queued message"
                        title="Cancel — remove before it sends"
                      >
                        ✕
                      </button>
                    </div>
                    {queuedTag(q.text) ? (
                      <div className="chat-author" data-author={queuedTag(q.text)?.name}>
                        {queuedTag(q.text)?.name}
                      </div>
                    ) : null}
                    <div className="chat-bubble chat-bubble-queued" dir="auto">
                      <QueuedText text={untaggedText(q.text, team)} onOpenImage={setOpenImage} />
                    </div>
                  </div>
                );
              })}
            {/* ── The composer's reserve, as a SIBLING ──────────────────────────
              The floating composer overlaps the scroller, so the log has to
              reserve its exact measured height or the last message hides behind
              it. That reserve used to be `.chat-list`'s padding-bottom, and
              `.chat-list` is an ancestor of every anchor node in the chat — so
              every time the composer's height moved, the computed `padding`
              change SUPPRESSED the browser's scroll anchoring for that whole
              layout pass. Measured in headless Chromium, unpinned reader,
              480px of growth above them: 0px drift normally, the full 480px the
              moment `.chat-list`'s padding moved in the same pass. And nothing
              else compensates — the hand-rolled compensations were deliberately
              narrowed to "older prepend" and "search fold" once the engine took
              the general case.
              Moving it to the SCROLLER does not help (measured: 480px drift
              there too — the scrolling box is in the anchor node's chain, and
              the spec's suppression triggers run up to and including it). A
              sibling is: its height is nobody's ancestor. Measured 0px drift
              with the reserve growing 96 -> 140 in the same pass as the growth.
              `margin-top` cancels `.chat-list`'s row gap so the resting
              clearance is identical to the padding it replaces (measured: 100px
              either way). No `data-eid`, so it is invisible to the anchor scan
              exactly like the rest of the live furniture below the last row. */}
            <div
              className="chat-composer-reserve"
              aria-hidden="true"
              // …plus the keyboard, on mobile: the scroller's clientHeight does
              // not change when iOS raises one, so without this the last turns
              // sit behind it. `--chat-keyboard-inset` is 0px everywhere else.
              style={
                composerH
                  ? { height: `calc(${composerH + 14}px + var(--chat-keyboard-inset, 0px))` }
                  : undefined
              }
            />
          </div>
        </div>
        {/* ── AND NOT WHILE THE DRAWER IS OVER THE LOG ────────────────────
            It shares the drawer's z-index, so it painted on top of it: a
            jump-to-latest button floating over a panel whose content it cannot
            scroll. The arrow belongs to the transcript, and the transcript is
            behind the drawer — so it goes away with it rather than being
            layered under, which would leave it half-visible past the drawer's
            inset edge. */}
        {showScrollDown && showsScrollArrow(foreground) ? (
          <button
            type="button"
            className="chat-scroll-down"
            // Rides above the composer, so it rides above the keyboard too.
            style={
              composerH
                ? { bottom: `calc(${composerH + 12}px + var(--chat-keyboard-inset, 0px))` }
                : undefined
            }
            onClick={scrollToBottom}
            aria-label="Jump to latest"
            title="Jump to latest"
          >
            ↓
          </button>
        ) : null}
        {openTool ? <ToolModal detail={openTool} onClose={() => setOpenTool(null)} /> : null}
        {openImage ? (
          <ImageModal
            items={openImage.items}
            index={openImage.index}
            onIndex={(i) => setOpenImage((o) => (o ? { ...o, index: i } : o))}
            onClose={() => setOpenImage(null)}
          />
        ) : null}
        {composerOpen ? (
          <div
            className="chat-composer-wrap"
            ref={composerRef}
            // The wrap's measured height, published for the one thing that has
            // to know it in CSS: the mention picker opens UPWARD from here, and
            // without this it has no idea how much room is above it (see
            // ChatMentionPicker.css).
            style={
              composerH
                ? ({
                    '--chat-composer-h': `${composerH}px`,
                    '--chat-composer-top': `${composerTop}px`,
                  } as React.CSSProperties)
                : undefined
            }
          >
            {/* ── THE PINNED CARDS, GLUED TO THE BOTTOM ──────────────────────
              Inside the composer wrap rather than above the scroller, and that
              placement does three jobs at once.
              WHERE YOUR EYE IS. A chat is read at the bottom — that is where
              new messages land and where you are already looking while typing.
              At the top of the log a card is as far from the conversation as it
              is possible to be, and four of them push the thing you are reading
              a third of the way off screen.
              THE KEYBOARD, FREE. The wrap already rides
              `--chat-keyboard-inset`, so the cards lift with the composer on
              iOS instead of hiding behind the software keyboard.
              THE RESERVE, FREE. `composerH` is measured from THIS wrap, and the
              scroller reserves exactly that much at its foot — so a card stack
              that grows pushes the log up by precisely its own height, with no
              second measurement to keep in step. That is the whole reason it is
              a child here and not a sibling pinned at `bottom: composerH`. */}
            <ChatCards
              tabId={tabId}
              live={chatLive}
              // A change request FILLS the composer and stops: only the person
              // knows what the change is, and a card that rewrote itself from
              // one click would be a card nobody could predict.
              onChangeRequest={onCardChangeRequest}
              // A removal SENDS, and only when something still writes the card.
              // The alternative — leaving it in the composer — is a cron that
              // keeps running whenever somebody dismisses a card and walks
              // away, and the card reappearing on its next fire reads as the
              // button not working. `deliver` is the same primitive the
              // composer uses; if it cannot (no runner), the words fall back
              // into the draft rather than being lost.
              onRemoved={onCardRemoved}
            />
            {notice ? (
              <div className={`chat-notice${notice.tone === 'danger' ? ' -danger' : ''}`}>
                {notice.text}
              </div>
            ) : null}
            {voiceMic ? (
              <VoiceBar
                state={voice.state}
                detail={voice.detail}
                status={voice.status}
                supported={voice.supported}
                minutesLeft={voice.minutesLeft}
                elapsedMs={voice.elapsedMs}
                onStart={voice.start}
                onStop={() => voice.stop('user')}
                muted={voice.muted}
                onEnableSound={() => void voice.enableSound()}
                onDismiss={() => voice.stop('user')}
              />
            ) : null}
            {/* Absolutely positioned (see ChatMentionPicker.css): the composer
              wrap's measured height is what reserves room at the foot of the
              transcript, so a picker in its flow would scroll the conversation
              every time you typed `@`. */}
            {mentionOpen ? (
              <ChatMentionPicker
                rows={mentionRows}
                cursor={mentionSafeCursor}
                query={mentionRun?.query ?? ''}
                listId={mentionListId}
                searching={mentionSearching}
                onPick={pickMention}
                onHover={setMentionCursor}
              />
            ) : null}
            {/* ── THE SESSION LINE — folder, model, live state ───────────────────
              UNDER the composer now, not above it. It is reference, not
              conversation: you look at it when you wonder which folder or model
              this chat is on, and the rest of the time it should be the furthest
              thing from the message you are reading. Above the pill it sat
              between the last message and the composer, which is the most
              valuable strip in the pane.
              It stays inside `.chat-composer-wrap` either way: the wrap is what
              `composerRef` measures, and `.chat-composer-reserve` holds that
              height clear at the foot of the log — a strip positioned outside
              the measurement would float over the last message instead. Its
              height is a constant in the stylesheet and it cannot wrap
              (ChatPane.statusline.test.tsx pins both), so it cannot move the
              composer whatever it says. */}
            {/* In the measured wrap: reserves transcript space and follows the keyboard. */}
            {active && <PersonalApprovals paneId={paneId} />}
            {active && <SecretRequests paneId={paneId} active={active} />}
            {/* team-muxpad: an agent here is blocked on the owner's yes/no.
                TEAM ONLY — on a personal install there is no one to wait for,
                the endpoint behind it is not mounted, and rendering it put a
                strip between the Slack notice and the composer that the
                measured-wrap test rightly objected to. */}
            {team &&
              approvals.pending.map((a) => (
                <div key={a.id} className="chat-approval" role="alert">
                  <div className="chat-approval-text">
                    <strong>Approval needed:</strong> {a.summary}
                    {a.detail && <div className="chat-approval-detail">{a.detail}</div>}
                  </div>
                  {readOnlyChat ? (
                    <span className="chat-approval-wait">Waiting for the owner</span>
                  ) : (
                    <div className="chat-approval-actions">
                      <button
                        type="button"
                        onClick={() => void decideApproval(a.id, true).finally(approvals.refresh)}
                      >
                        Approve
                      </button>
                      <button
                        type="button"
                        onClick={() => void decideApproval(a.id, false).finally(approvals.refresh)}
                      >
                        Deny
                      </button>
                    </div>
                  )}
                </div>
              ))}
            {/* team-muxpad: a teammate's chat is watchable, not drivable. */}
            {team && readOnlyChat && (
              <div className="chat-readonly" role="note">
                Read-only — {readOnlyOwner ? `${readOnlyOwner}'s chat` : 'not your chat'}. Only the
                owner or an admin can send to it.
              </div>
            )}
            <div className="chat-composer" hidden={readOnlyChat || undefined}>
              {/* No `capture` attribute, deliberately: with one, iOS goes straight
                to the camera. Without it — and with an `accept` that is not
                image-only — the share sheet offers Photo Library, Take Photo,
                AND Choose File / iCloud, which is the native picker rather than
                anything we have to build. */}
              <input
                ref={fileInputRef}
                type="file"
                accept={ATTACHMENT_ACCEPT}
                multiple
                hidden
                onChange={onPickFiles}
              />
              <div className="chat-composer-main">
                {/* The `+` is here on touch and in the row below on a desktop
                    — see the tool row for why a phone gets no row. */}
                {!labelledTools ? composerTools : null}
                {/* NOTHING ELSE BUT THE FIELD AND ITS BUTTON. The tools used to sit
                    here on touch, because the row below held only a `+` and a
                    row for one button is not worth its height. It holds the
                    session chip and Branch now, so it earns the height on
                    every layout and the tools go back into it — one row, one
                    place, same on both. */}
                <ChatDraft
                  ref={inputRef}
                  className="chat-input"
                  // Shut while the agent under this conversation is being
                  // replaced — see `rebase`.
                  disabled={rebasing}
                  value={input}
                  // The PICKER'S corpus: the live one plus any finished chat you
                  // picked (or the lookup found), so a chosen historical `@Name`
                  // is a chip in the draft rather than reverting to plain text
                  // the moment its query closes — the same rows `mentionedChats`
                  // resolves at send. Identical to `corpus` whenever nothing has
                  // been looked up, which is nearly always.
                  corpus={mentionCorpus}
                  // The combobox arrangement the sidebar's search box uses: the
                  // FIELD keeps focus and points at the active row, so composing
                  // is never interrupted by a list taking the caret. Stated only
                  // while the picker is up — an `aria-activedescendant` pointing
                  // at an id that is not in the document announces nothing.
                  aria={
                    mentionOpen
                      ? {
                          role: 'combobox',
                          'aria-expanded': true,
                          'aria-autocomplete': 'list',
                          'aria-controls': mentionListId,
                          'aria-activedescendant': `${mentionListId}-${mentionSafeCursor}`,
                        }
                      : undefined
                  }
                  onChange={(text, caret) => {
                    setInput(text);
                    // An edit is a NEW draft — the guard above is spent.
                    releaseSendGuard();
                    syncMentionRun(text, caret);
                    // Editing retires a search highlight. Typing into the
                    // composer means you have stopped reading the result you were
                    // brought here for and started using the chat.
                    clearJump();
                  }}
                  // A caret MOVED by an arrow or a click can land inside an
                  // existing `@…`, which has to reopen that run's picker — the
                  // run is defined by where the caret is, not by the end of the
                  // draft. `keyup` rather than `keydown`: the caret has not moved
                  // yet on the way down.
                  onCaret={(text, caret) => syncMentionRun(text, caret)}
                  onPaste={onPaste}
                  onKeyDown={(e) => {
                    // The picker owns the arrows, Enter, Tab and Escape while it
                    // is up — except mid-composition, where an IME owns Enter and
                    // the arrows to choose a candidate and stealing them there
                    // makes the composer unusable in Japanese/Chinese input.
                    if (mentionOpen && !e.nativeEvent.isComposing) {
                      const n = mentionRows.length;
                      if (e.key === 'ArrowDown') {
                        e.preventDefault();
                        setMentionCursor((c) => (Math.min(c, n - 1) + 1) % n);
                        return;
                      }
                      if (e.key === 'ArrowUp') {
                        e.preventDefault();
                        setMentionCursor((c) => (Math.min(c, n - 1) + n - 1) % n);
                        return;
                      }
                      if (e.key === 'Enter' || e.key === 'Tab') {
                        e.preventDefault();
                        const row = mentionRows[mentionSafeCursor];
                        if (row) pickMention(row);
                        return;
                      }
                      if (e.key === 'Escape') {
                        e.preventDefault();
                        closeMentions(true);
                        return;
                      }
                    }
                    // Desktop: Enter sends, Shift+Enter = newline. Mobile: the
                    // on-screen Return key inserts a newline (send is the button) —
                    // otherwise every line break fires off a message.
                    if (e.key === 'Enter' && !e.shiftKey && !isMobileLayout()) {
                      e.preventDefault();
                      sendMessage();
                    }
                  }}
                  placeholder={
                    question
                      ? 'Type an answer, or tap an option…'
                      : // Chat is addressed as Chat. Naming the harness here was
                        // the same slip as the greeting: "Message Claude…" under a
                        // pane that calls itself Chat, in the one mode where the
                        // harness is not a thing the user chose.
                        `Message ${mode === 'chat' ? 'Chat' : assistantLabel(session?.assistant)}…`
                  }
                />
                {sending && !question && !canSend ? (
                  /* ── A RUNNING TURN WITH NOTHING TYPED: THE SLOT IS STOP ───
                     Still ONE button — never two circles, which is the defect
                     that moved Stop out of here in the first place ("you have
                     both a send and a stop button and they're both
                     horizontally presented").

                     What moving it out produced was worse, and a photo of a
                     phone settled it: the fold on the left, a Stop pill
                     floating alone on the right attached to nothing, and the
                     composer under both — three rows of chrome for one
                     running turn. "Look at this soup especially on mobile."

                     The resolution is that the slot is EMPTY of its usual
                     job. This button acts on your draft — send it, queue it —
                     and with nothing typed there is no draft, so it rendered
                     a DISABLED Queue: a dead target in the most valuable
                     36px of the composer, in the one state where there is
                     exactly one thing a person wants to do. Now it is that
                     thing.

                     Type anything and it becomes Queue again (below), which
                     is the draft's own action returning to its own slot. */
                  <button
                    type="button"
                    className="chat-send is-stop"
                    onClick={stop}
                    aria-label="Stop this turn"
                    title="Stop this turn"
                  >
                    <span className="chat-stop-glyph" aria-hidden="true" />
                  </button>
                ) : sending && !question ? (
                  /* Busy + composed text → Queue: the server holds it and
                     feeds it when the agent frees up. */
                  <button
                    type="button"
                    className="chat-send is-queue"
                    onClick={sendMessage}
                    disabled={!canSend}
                    aria-label="Queue message — sends when the agent is free"
                    title={
                      uploadsInFlight
                        ? 'Waiting for uploads to finish — cancel one to queue now'
                        : 'Queue — sends when the agent is free'
                    }
                  >
                    <SvgQueue />
                  </button>
                ) : micInsteadOfSend ? (
                  /* ── MIC → SEND → QUEUE, ONE SLOT ──────────────────────────
                     With nothing typed there is nothing to send, so the slot
                     holds the thing you would do INSTEAD of typing. This is
                     the arrangement the mock-up drew, and it is why Dictate is
                     not a label on the tool row: dictation replaces typing
                     rather than adding to a draft.

                     A disabled Send was the alternative, and it is strictly
                     worse — a dead target in the most valuable 36px of the
                     composer, which is exactly where the one action available
                     to an empty composer should be. */
                  <button
                    type="button"
                    className="chat-mic"
                    onClick={() => voice.start()}
                    aria-label="Dictate"
                    title="Dictate — speak instead of typing"
                  >
                    <SvgMic />
                  </button>
                ) : (
                  <button
                    type="button"
                    className="chat-send"
                    onClick={sendMessage}
                    disabled={!canSend}
                    aria-label={uploadsInFlight ? 'Waiting for uploads' : 'Send'}
                    title={
                      uploadsInFlight
                        ? 'Waiting for uploads to finish — cancel one to send now'
                        : 'Send'
                    }
                  >
                    <span className="chat-send-glyph" aria-hidden="true">
                      ↑
                    </span>
                  </button>
                )}
              </div>
              {/* Attachment previews live INSIDE the composer pill, as a row
                under the input — not a floating strip above it. */}
              {chips.length > 0 ? (
                <>
                  {/* Progress stays inside each preview so completing a
                      small upload never removes a row from the composer.
                      Failures remain visible in words until resolved. */}
                  {uploads.failed > 0 ? (
                    <div className="chat-uploads -failed" role="alert">
                      <span className="chat-uploads-label">{failureLabel}</span>
                    </div>
                  ) : null}
                  <div className="chat-chips">
                    {chips.map((ch) => {
                      const preview = previews.current.get(ch.id);
                      const pct =
                        ch.size > 0
                          ? Math.min(100, (ch.loaded / ch.size) * 100)
                          : ch.state === 'done'
                            ? 100
                            : 0;
                      const busy = ch.state === 'uploading' || ch.state === 'queued';
                      return (
                        <div
                          key={ch.id}
                          className="chat-chip"
                          data-state={ch.state}
                          title={
                            ch.state === 'error'
                              ? `${ch.name} — ${uploadError(new Error(ch.error ?? ''))}`
                              : ch.size > 0
                                ? `${ch.name} · ${formatBytes(ch.size)}`
                                : ch.name
                          }
                        >
                          {preview?.url ? (
                            // AN IMAGE THAT WILL NOT DECODE FALLS BACK TO ITS
                            // LABEL. `type` says image/png and the bytes may
                            // still be unreadable — a truncated file, a HEIC
                            // mislabelled by the picker — and the browser's
                            // answer to that is the broken-image glyph plus
                            // the alt text sprawling out of a 52px tile
                            // (measured, in the live app). Dropping the url
                            // re-renders this chip as the extension badge,
                            // which is the same thing a pdf gets and is
                            // legible.
                            <img
                              className="chat-chip-thumb"
                              src={preview.url}
                              alt={ch.name}
                              onError={() => {
                                const cur = previews.current.get(ch.id);
                                if (!cur?.url) return;
                                URL.revokeObjectURL(cur.url);
                                previews.current.set(ch.id, { ...cur, url: null });
                                // The previews map is a ref, so nothing has
                                // asked React to look at it: re-render through
                                // the queue, which is the component's state.
                                setChips((prev) => [...prev]);
                              }}
                            />
                          ) : (
                            // Everything that is not an image: its extension,
                            // because a broken-image glyph is what an <img>
                            // pointed at a PDF actually draws.
                            <span className="chat-chip-kind" aria-hidden="true">
                              {preview?.kind ?? 'FILE'}
                            </span>
                          )}
                          {busy ? (
                            <span
                              className="chat-chip-progress"
                              role="progressbar"
                              tabIndex={0}
                              aria-label={`Uploading ${ch.name}`}
                              aria-valuemin={0}
                              aria-valuemax={100}
                              aria-valuenow={Math.round(pct)}
                              aria-valuetext={
                                ch.state === 'queued'
                                  ? 'Queued'
                                  : pct >= 100
                                    ? 'Processing'
                                    : `${Math.round(pct)}%`
                              }
                            >
                              <span
                                className="chat-chip-progress-fill"
                                style={{ height: `${pct}%` }}
                              />
                              <span className="chat-chip-progress-label" aria-hidden="true">
                                {ch.state === 'queued' ? 'Queued' : `${Math.round(pct)}%`}
                              </span>
                            </span>
                          ) : null}
                          {ch.state === 'error' || ch.state === 'canceled' ? (
                            <button
                              type="button"
                              className="chat-chip-retry"
                              onClick={() => uploader.retry(ch.id)}
                              aria-label={`Retry ${ch.name}`}
                              title={
                                ch.state === 'canceled'
                                  ? 'Canceled — retry'
                                  : `Failed: ${uploadError(new Error(ch.error ?? ''))} — retry`
                              }
                            >
                              ↻
                            </button>
                          ) : null}
                          <button
                            type="button"
                            className="chat-chip-remove"
                            onClick={() => (busy ? uploader.cancel(ch.id) : removeChip(ch.id))}
                            aria-label={busy ? `Cancel ${ch.name}` : `Remove ${ch.name}`}
                            title={busy ? 'Cancel' : 'Remove'}
                          >
                            ×
                          </button>
                        </div>
                      );
                    })}
                  </div>
                </>
              ) : null}
              {/* ── THE TOOL ROW — DESKTOP ONLY ─────────────────────────
                  Everything that is about this chat rather than about the
                  words in the box: Attach and Fork on the
                  left, the model chip at the far end.

                  A PHONE GETS NO ROW. "I don't want that stuff to take up
                  another line." It does not have to: the `+` beside the input
                  already opens a surface for everything you can do to this
                  chat, so on touch the tools AND the session chip live in
                  that sheet — on screen while you are using it, gone the rest
                  of the time. The row costs a desktop nothing it has a
                  shortage of; a phone it costs the one thing it is short of. */}
              {labelledTools ? (
                <div className="chat-composer-tools">
                  {composerTools}
                  {sessionStrip}
                </div>
              ) : null}
            </div>
          </div>
        ) : null}
      </div>
    </ChatMentionContext.Provider>
  );
});

// Everything that draws an ALREADY-ARRIVED message — rows, bubbles, mention
// chips, media, modals — now lives in ChatTranscript.tsx. It holds no socket,
// no session and no turn state, which is what made it separable from the
// lifecycle above.
