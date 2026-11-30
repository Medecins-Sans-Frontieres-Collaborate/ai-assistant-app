'use client';

import toast from 'react-hot-toast';

import { notifyLimitsChanged } from '@/client/hooks/settings/limitsUxEvents';
import {
  effectiveInterpreterMode as applyInterpreterLimitGate,
  effectiveSearchMode as applySearchLimitGate,
  getToolLimitGatesSnapshot,
} from '@/client/hooks/settings/useAgentToolGates';

import { LimitDenialMetadata } from '@/client/services/api/errors';
import {
  forceSessionExpiredSignOut,
  isSessionExpiredApiError,
} from '@/client/services/auth/sessionExpiry';
import {
  LocalRuntimeError,
  localChatService,
} from '@/client/services/chat/LocalChatService';
import { updateConversationCompaction } from '@/client/services/compactionService';
import { ensureFreshOauthToken } from '@/client/services/mcp/mcpOauth';
import { extractMemories } from '@/client/services/memoryService';
import { generateConversationTitle } from '@/client/services/titleService';
import {
  M365_BUILTIN_SERVER_ID,
  M365_BUILTIN_SERVER_LABEL,
} from '@/lib/services/m365/tools/toolCatalog';
import { isLocalModel } from '@/lib/services/models/localModels';

import { isDecoupledAgentAttachment } from '@/lib/utils/app/agentAttachment';
import { VALIDATION_LIMITS } from '@/lib/utils/app/const';
import {
  PendingTranscriptionInfo,
  TokenUsageMetadata,
} from '@/lib/utils/app/metadata';
import { buildConversationContextSections } from '@/lib/utils/app/systemPrompt';
import { getCompactionBoundary } from '@/lib/utils/shared/chat/conversationCompaction';
import { fallbackRequirementsForTurn } from '@/lib/utils/shared/chat/fallbackRequirements';
import { findMessageIndexForApprovalId } from '@/lib/utils/shared/chat/findMessageIndexForApprovalId';
import { applyMcpPin } from '@/lib/utils/shared/chat/mcpPin';
import { MessageContentAnalyzer } from '@/lib/utils/shared/chat/messageContentAnalyzer';
import {
  createMessageGroup,
  entryToDisplayMessage,
  flattenEntriesForAPI,
  messageToVersion,
} from '@/lib/utils/shared/chat/messageVersioning';
import { windowMessagesForAPI } from '@/lib/utils/shared/chat/messageWindowing';
import { clampModelTimeoutSeconds } from '@/lib/utils/shared/chat/modelTimeout';
import {
  appliedSkillVersionsFromToolCalls,
  attachAppliedSkillVersions,
  mergeSkillRequestMetadata,
  requestedSkillsForMessage,
  skillSelectionForRequest,
  skillVersionsForRequest,
} from '@/lib/utils/shared/chat/skillSelection';
import {
  StreamInterruptedError,
  StreamParser,
} from '@/lib/utils/shared/chat/streamParser';
import { isModelSelectableInRegion } from '@/lib/utils/shared/modelRegion';

import { AgentType } from '@/types/agent';
import {
  ActiveFile,
  ApprovalResponse,
  ConsentRequest,
  Conversation,
  Message,
  MessageErrorInfo,
  MessageType,
  ToolCallRecord,
} from '@/types/chat';
import { ErrorCode } from '@/types/errors';
import { ExtractionRequest } from '@/types/extractionRecipe';
import { InterpreterMode } from '@/types/interpreterMode';
import {
  OpenAIModel,
  OpenAIModelID,
  OpenAIModels,
  fallbackModelID,
} from '@/types/openai';
import { Citation } from '@/types/rag';
import { SearchMode, normalizeSearchMode } from '@/types/searchMode';
import { PrecomputedSearchResults } from '@/types/webSearch';

import { useChatInputStore } from './chatInputStore';
import { useConversationStore } from './conversationStore';
import { MAX_MEMORY_TEXT_LENGTH, useMemoryStore } from './memoryStore';
import { useSettingsStore } from './settingsStore';
import { useUIStore } from './uiStore';

import { ApiError, chatService } from '@/client/services';
import { getFallbackModel, isModelDisabled } from '@/config/models';
import {
  GENERATED_FILE_ACTIVATION_MAX_BYTES,
  generatedFileBlobId,
  isTextLikeGeneratedFile,
} from '@/lib/constants/generatedFiles';
import { getOrganizationAgentById } from '@/lib/organizationAgents';
import {
  ConsentRequestPayload,
  SearchInterimPayload,
} from '@/lib/streamMarkers';
import { create } from 'zustand';

/** Sentinel key for OAuth resume state when a server has no label. */
const NO_SERVER_LABEL = '__no_label__';

/**
 * Consecutive identical failures in one conversation before the error
 * banner escalates ("this conversation may be corrupted — start a fresh
 * one" + debug-info download). Exported so the banner component and tests
 * share the boundary.
 */
export const REPEATED_FAILURE_THRESHOLD = 3;

/**
 * Clamps the user-adjustable context window size. Mirrors the settingsStore
 * setter's bounds; the upper bound matters because the server rejects
 * requests with more than MAX_API_MESSAGES messages.
 */
function clampContextWindowSize(size: number | undefined): number {
  return Math.min(
    Math.max(size ?? VALIDATION_LIMITS.CLIENT_MAX_MESSAGES, 20),
    VALIDATION_LIMITS.MAX_API_MESSAGES,
  );
}

/** The key of a conversation's current turn: its id and message count. */
function turnKeyOf(conversation: Conversation): string {
  return `${conversation.id}:${conversation.messages.length}`;
}

/**
 * The filter labels to send with this request when it is the pending retry
 * of a filter-stopped turn of `conversation`; clears the pending retry
 * either way, so no later request carries it.
 */
function takeFilterRetry(conversation: Conversation): string[] | undefined {
  const pending = useChatStore.getState().pendingFilterRetry;
  if (!pending) return undefined;
  useChatStore.setState({ pendingFilterRetry: null });
  return pending.turn === turnKeyOf(conversation) ? pending.filters : undefined;
}

/** `text` without `suffix` at its end (and the space before it). */
function withoutSuffix(text: string, suffix: string | undefined): string {
  return suffix && text.endsWith(suffix)
    ? text.slice(0, text.length - suffix.length).trimEnd()
    : text;
}

/**
 * What a failure says about its cause, for the saved partial message.
 *
 * @returns The code, class and blocking filters the server reported, or
 *   undefined when the failure carried none of them.
 */
function errorInfoOf(error: unknown): MessageErrorInfo | undefined {
  if (!(error instanceof StreamInterruptedError)) return undefined;
  const info: MessageErrorInfo = {
    ...(error.code ? { code: error.code } : {}),
    ...(error.kind ? { kind: error.kind } : {}),
    ...(error.filterStop?.filters?.length
      ? { filters: error.filterStop.filters }
      : {}),
  };
  return Object.keys(info).length > 0 ? info : undefined;
}

/**
 * The user message a failed turn should replay. Walks backwards so any
 * partial assistant entry left behind by the failure is skipped.
 */
function trailingUserMessage(conversation: Conversation): Message | undefined {
  const flat = flattenEntriesForAPI(conversation.messages);
  for (let i = flat.length - 1; i >= 0; i--) {
    if (flat[i].role === 'user') return flat[i];
  }
  return undefined;
}

/**
 * Fallback-resolution context from the client's live state: the discovery-
 * served model list (so the fallback never targets an undeployed model),
 * the user's configured default model (tried first — the most predictable
 * substitute), the user's region, and the capabilities the turn needs.
 * Every chatStore fallback lookup goes
 * through this so the chain tracks the dynamic model system instead of the
 * static catalog.
 */
function dynamicFallbackOpts(conversation: Conversation) {
  const settings = useSettingsStore.getState();
  return {
    availableModels: settings.models.length > 0 ? settings.models : undefined,
    preferredDefaultId: settings.defaultModelId || null,
    userRegion: settings.userRegion ?? null,
    // What the turn needs from its rescuer (code interpreter, vision), so a
    // file-generation turn never silently lands on a model that can only
    // pretend to make the file.
    requirements: fallbackRequirementsForTurn({
      interpreterMode: useChatInputStore.getState().interpreterMode,
      entries: conversation.messages,
    }),
  };
}

/** Returns a new Set without `item`, or the same set when `item` isn't present
 *  (so an unchanged value keeps its reference and avoids a needless re-render). */
function setWithout<T>(set: Set<T>, item: T): Set<T> {
  if (!set.has(item)) return set;
  const next = new Set(set);
  next.delete(item);
  return next;
}

/**
 * Builds the finalized assistant message from streamed content, attaching tool
 * calls and consent requests only when present. Shared by the send, retry, and
 * approval-resume paths so they stay consistent.
 */
/**
 * Auto-activate the text-like files an interpreter run produced this turn
 * (issue #126). Their bytes are already in the user's upload storage; as
 * active files the server extracts their text into the next turn's context
 * instead of the model only ever seeing a download link and asking the user
 * to "provide" a file it wrote itself. Images are already inlined as
 * previews; large files stay download-only (the model still learns their
 * names from the server-side manifest). Bounded by the active-file slot cap
 * and dedupe in `activateFile`.
 */
function activateGeneratedFiles(
  conversationStore: ReturnType<typeof useConversationStore.getState>,
  conversationId: string,
  assistantMessage: Message,
): void {
  const now = new Date().toISOString();
  for (const record of assistantMessage.toolCalls ?? []) {
    for (const file of record.generated_files ?? []) {
      if (file.is_image) continue;
      if (!isTextLikeGeneratedFile(file.filename, file.mime_type)) continue;
      if (
        file.size_bytes !== undefined &&
        file.size_bytes > GENERATED_FILE_ACTIVATION_MAX_BYTES
      ) {
        continue;
      }
      const blobId = generatedFileBlobId(file.url);
      if (!blobId) continue;
      conversationStore.activateFile(conversationId, {
        id: `generated-${blobId}`,
        url: file.url,
        originalFilename: file.filename,
        addedAt: now,
        sourceMessageId: assistantMessage.id ?? '',
        status: 'idle',
        mimeType: file.mime_type,
        ...(file.size_bytes !== undefined && { sizeBytes: file.size_bytes }),
      });
    }
  }
}

function buildAssistantMessage(
  streamParser: StreamParser,
  finalContent: string,
  toolCalls?: ToolCallRecord[],
  consentRequests?: ConsentRequest[],
  usage?: TokenUsageMetadata,
): Message {
  const assistantMessage = streamParser.toMessage(finalContent);
  if (toolCalls && toolCalls.length > 0) {
    assistantMessage.toolCalls = toolCalls;
  }
  if (consentRequests && consentRequests.length > 0) {
    assistantMessage.consentRequests = consentRequests;
  }
  if (usage) {
    assistantMessage.usage = usage;
  }
  return assistantMessage;
}

/**
 * A message typed while a response was still streaming in the same
 * conversation. Held here (not persisted) until the stream settles, then
 * sent by useChatActions in order. Cancelling returns the text to the
 * composer.
 */
export interface QueuedSend {
  message: Message;
  conversationId: string;
  searchMode?: SearchMode;
  initialActiveFiles?: ActiveFile[];
}

interface ChatStore {
  // State
  currentMessage: Message | undefined;
  isStreaming: boolean;
  streamingContent: string;
  streamingConversationId: string | null;
  /** Messages waiting for the current stream to finish (FIFO). */
  queuedSends: QueuedSend[];
  citations: Citation[];
  error: string | null;
  /**
   * Structured server error code accompanying `error` (e.g. FILE_NOT_FOUND
   * for an expired attachment). Lets components render localized,
   * code-specific copy instead of the raw server string. Null whenever
   * `error` is null or the failure carried no code.
   */
  errorCode: string | null;
  /**
   * Parsed `metadata` of the most recent admin usage-limit 403
   * (`RATE_LIMIT_QUOTA_EXCEEDED`), kept next to `errorCode` so the error
   * card can pick copy and actions by denial shape (per-model, feature
   * gate, overall cap) and show a localized reset countdown. Null for every
   * other error; cleared by the next send and by every error clear.
   */
  lastDenial: LimitDenialMetadata | null;
  stopRequested: boolean;
  loadingMessage: string | null;
  /**
   * Interpolation params for `loadingMessage` when the translation key has
   * placeholders (e.g. {tool} for "Using {tool}…"). Set alongside
   * `loadingMessage` from live agent-activity markers carrying params.
   */
  loadingMessageParams: Record<string, string> | undefined;
  /** Live consent prompts during streaming, already extracted from markers. */
  streamingConsentRequests: ConsentRequestPayload[];
  /** Live tool call records during streaming; rendered as the summary. */
  streamingToolCalls: ToolCallRecord[];
  /**
   * Interim headlines from a combined (Bing + news) search — rendered on
   * the in-progress message with a "Summarize from headlines" action while
   * the Bing leg is still running.
   */
  streamingInterimSearch: SearchInterimPayload | null;
  /** Search mode of the in-flight turn, kept for headline resends. */
  streamingSearchMode: SearchMode | undefined;
  /**
   * One-shot echo payload for a "Summarize from headlines" resend; consumed
   * (and cleared) by the next sendChatRequest.
   */
  pendingPrecomputedSearchResults: PrecomputedSearchResults | null;
  abortController: AbortController | null;

  // Retry-related state
  isRetrying: boolean;
  retryWithFallback: boolean;
  originalModelId: string | null;
  /**
   * The fallback-chain model that actually produced the successful retry —
   * the switch prompt and acceptModelSwitch must reference this model, not
   * the first entry of the chain, since the chain may have advanced.
   */
  /**
   * The turn (conversation id and message count) already sent a second
   * time after a content-filter stop, so it is not sent a third.
   */
  filterRetriedTurn: string | null;
  /**
   * The retry about to be sent for a filter-stopped turn: the filters the
   * server named, which travel with that one request so the model is told
   * what stopped it. Taken (and cleared) when the request is built.
   */
  pendingFilterRetry: { turn: string; filters: string[] } | null;
  successfulFallbackModelId: string | null;
  showModelSwitchPrompt: boolean;
  failedConversation: Conversation | null;
  failedSearchMode: SearchMode | undefined;
  successfulRetryConversationId: string | null;
  /**
   * False when the current error is not safely retriable (e.g. the server
   * rejected the request because a message in this conversation's history
   * is corrupted — regenerating would fail the same way). The UI uses this
   * to hide the Regenerate button.
   */
  errorIsRecoverable: boolean;
  /**
   * One-shot model-timeout override for the NEXT send, in seconds (issue
   * #130). Set by retryFailedWithLongerTimeout, consumed (and cleared) by
   * sendChatRequest so it can never leak into a later, unrelated turn.
   */
  pendingTimeoutSeconds: number | null;
  /**
   * The model timeout the most recent send actually used, in seconds. The
   * error card derives its "wait up to N and try again" offer from this —
   * the failed turn's own timeout, not whatever Settings says now.
   */
  lastRequestTimeoutSeconds: number | null;

  // Regeneration state for message versioning
  regeneratingIndex: number | null;

  /**
   * IDs of active files that were not injected on the most recent turn,
   * keyed by conversation ID. The `last` in the name is from the *next*
   * send's perspective: the server emits these as
   * `ChatContext.activeFilesDroppedThisTurn` on completion, this store
   * keeps them around as "last turn" until the *next* successful turn
   * populates them again. They are intentionally NOT cleared on send
   * start — if a stream fails mid-flight, the previous turn's badges
   * stay visible so the user keeps an accurate picture.
   */
  lastTurnDroppedActiveFileIds: Record<string, string[]>;

  /**
   * Consecutive-identical-failure streak per conversation, keyed by
   * conversation id. Incremented at every terminal banner-set site (same
   * message → count+1, different message → restart at 1), cleared when a
   * turn for that conversation succeeds. Page-load scoped like the rest of
   * this store — a streak is a live-session signal, not durable history.
   * `errorCode` is the latest structured code, kept for the debug bundle;
   * matching is on the message string only.
   */
  errorStreaks: Record<
    string,
    { message: string; errorCode: string | null; count: number }
  >;

  /**
   * Map of MCP approval_request_id → user decision (true=approve). Resolved
   * approvals are stored here so the consent card can render its "Approved"
   * / "Denied" terminal state without re-prompting. Reset per page load —
   * the durable copy lives on the source message in the conversation store.
   */
  submittedApprovals: Map<string, boolean>;
  /** Set of approval_request_id currently in flight (card UI shows spinner). */
  submittingApprovals: Set<string>;
  /** Approval ids that errored or were aborted. Prevents the auto-approve
   *  effect from retrying the same id indefinitely after a failure. */
  failedApprovals: Set<string>;
  /**
   * Map of MCP approval_request_id → argument JSON the user edited on the
   * consent card (sixth pass: per-item toggles on a `tasks_create` batch).
   * The native resume is stateless — the server executes the `argumentsJson`
   * the CLIENT echoes back in `mcpPendingToolCalls` — so a per-item edit is
   * expressed purely as an override applied when that payload is assembled.
   * Entries are consumed (dropped) once their resume succeeds; a failed
   * resume keeps them so the card's retry resends the same edited batch.
   */
  approvalArgumentOverrides: Map<string, string>;

  /**
   * Per-server "Continue in flight" markers, keyed by server label
   * (empty string for null/unknown server). The next assistant message
   * for a given server either contains real content (sign-in succeeded
   * — clear the key) or another `oauth_consent_request` (sign-in didn't
   * complete — the card uses the matching key to switch to "incomplete
   * sign-in" framing). Keyed by server so a multi-server chat (e.g.
   * NetSuite + Salesforce) doesn't lose state when one in-flight resume
   * overwrites another.
   */
  pendingOAuthResume: Record<string, { at: number }>;

  setPendingOAuthResume: (info: { serverLabel: string | null } | null) => void;
  clearPendingOAuthResumeFor: (serverLabel: string | null) => void;
  /** Drops the failed-approval guard set. Called on conversation switch so
   *  prior failures don't persistently block auto-approve on the same id. */
  clearFailedApprovals: () => void;

  // Actions
  setRegeneratingIndex: (index: number | null) => void;
  setLastTurnDroppedActiveFileIds: (
    conversationId: string,
    fileIds: string[],
  ) => void;
  /** Extends or restarts the conversation's failure streak (see errorStreaks). */
  recordErrorStreak: (
    conversationId: string,
    message: string,
    errorCode: string | null,
  ) => void;
  /** Drops the conversation's failure streak (a turn succeeded). */
  clearErrorStreak: (conversationId: string) => void;
  /**
   * Classifies a terminal failure as an admin usage-limit denial or not,
   * and applies the denial side effects (streak reset, limits refetch).
   * Shared by the first-attempt and fallback-retry error paths so the two
   * cannot drift. `denial` is null when the 403 body carried no usable
   * metadata — the card then falls back to the server sentence.
   */
  noteQuotaDenial: (
    error: unknown,
    errorCode: string | undefined,
    conversationId: string | undefined,
  ) => { isQuotaDenial: boolean; denial: LimitDenialMetadata | null };
  /** Queue a message to send once the current stream in its conversation settles. */
  queueSend: (entry: QueuedSend) => void;
  /** Drop one queued message (by reference) and return it, or null. */
  removeQueuedSend: (entry: QueuedSend) => QueuedSend | null;
  /** Take the oldest queued message for a conversation, or null. */
  shiftQueuedSend: (conversationId: string) => QueuedSend | null;
  setCurrentMessage: (message: Message | undefined) => void;
  setIsStreaming: (isStreaming: boolean) => void;
  setStreamingContent: (content: string) => void;
  appendStreamingContent: (chunk: string) => void;
  setCitations: (citations: Citation[]) => void;
  setError: (error: string | null) => void;
  clearError: () => void;
  requestStop: () => void;
  resetStop: () => void;
  resetChat: () => void;
  setLoadingMessage: (
    message: string | null,
    params?: Record<string, string>,
  ) => void;
  sendMessage: (
    message: Message,
    conversation: Conversation,
    searchMode?: SearchMode,
  ) => Promise<void>;

  // Helper methods for sendMessage
  initializeStreamingState: (
    conversationId: string,
    loadingMessage: string,
  ) => void;
  scheduleLoadingMessage: (loadingMessage: string) => NodeJS.Timeout;
  sendChatRequest: (
    conversation: Conversation,
    searchMode?: SearchMode,
    approvalResponses?: ApprovalResponse[],
  ) => Promise<ReadableStream<Uint8Array>>;

  /**
   * Submits a user decision for an MCP tool-approval prompt. Sends the
   * approval response back through the chat pipeline so the server can
   * resume the agent's response stream. The conversation's source message
   * is updated via `recordApprovalOutcome` on the conversation store after
   * the stream finalizes successfully.
   *
   * `source` records *how* the approval resolved — manual click vs an
   * `alwaysApprove*` match — so the tool usage summary can label
   * auto-approved calls accordingly and the consent card can suppress
   * its display when the user never had a choice.
   *
   * `modifiedArgumentsJson` lets the card narrow what an approval actually
   * runs (batch consent cards with items unchecked). It replaces the pending
   * call's arguments in the resume payload; other pending calls are
   * untouched. Ignored for denials — a denied call never executes.
   */
  submitApproval: (
    approvalRequestId: string,
    approve: boolean,
    conversation: Conversation,
    sourceMessageIndex?: number,
    source?: 'manual' | 'auto-approved' | 'auto-denied',
    modifiedArgumentsJson?: string,
  ) => Promise<void>;
  processStream: (
    stream: ReadableStream<Uint8Array>,
    streamParser: StreamParser,
    showLoadingTimeout: NodeJS.Timeout | null,
    options?: {
      /** Read-inactivity watchdog (ms); 0/undefined disables it. */
      stallMs?: number;
    },
  ) => Promise<{
    finalContent: string;
    threadId?: string;
    pendingTranscriptions?: PendingTranscriptionInfo[];
    fileCacheUpdates?: Array<{
      fileId: string;
      processedContent: {
        type: 'document' | 'transcript' | 'image';
        content: string;
        summary?: string;
        tokenEstimate: number;
        tokenEstimateEncoding?: string;
        processedAt: string;
      };
    }>;
    activeFilesTokensConsumed?: number;
    activeFilesDropped?: string[];
    /** Real per-request token usage reported by the server, when available. */
    usage?: TokenUsageMetadata;
    /** MCP tool calls observed in the stream, for the post-stream summary. */
    toolCalls?: ToolCallRecord[];
    /** Consent prompts emitted in the stream — persisted onto the assistant
     *  message so a card-only turn still renders after finalization. */
    consentRequests?: ConsentRequest[];
  }>;
  finalizeMessage: (
    assistantMessage: Message,
    conversation: Conversation,
    threadId?: string,
    pendingTranscriptions?: PendingTranscriptionInfo[],
  ) => Promise<void>;
  generateConversationName: (firstUserMessage: Message) => string | null;
  clearStreamingState: () => void;
  handleSendError: (
    error: unknown,
    conversation?: Conversation,
    searchMode?: SearchMode,
    options?: {
      /**
       * `false` forbids the silent fallback-model resend regardless of the
       * error class: an approval resend (the pending tool round would be
       * dropped and a fresh turn run on another model) and failures AFTER
       * a stream completed (re-sending would duplicate a successful turn).
       */
      allowFallback?: boolean;
    },
  ) => void;

  // Retry-related actions
  retryWithFallbackModel: (
    conversation: Conversation,
    searchMode?: SearchMode,
    attemptedModelIds?: string[],
  ) => Promise<void>;
  /**
   * Re-sends the trailing user message of the failed conversation. Used
   * when the stream errored before any assistant content arrived —
   * `handleRegenerate` is a no-op in that case because there's no
   * assistant group to append a version to.
   */
  retryFailedRequest: () => Promise<void>;
  /**
   * "Turn off <feature> and resend" for a feature-gate denial: the gated
   * tool was the only reason the request failed, so switching it off and
   * replaying the turn is the one-click fix.
   *
   * `webSearch`/`codeInterpreter` flip only the chat-input store's LIVE mode
   * (plus the explicit `searchMode` argument to `sendMessage`) — never the
   * conversation's persisted `defaultSearchMode`/`defaultInterpreterMode`,
   * and never the user's global settings default. `ChatInput` resets the
   * whole composer (draft, attachments, in-flight uploads) whenever either
   * conversation field changes, so persisting the flip here would wipe
   * whatever the user typed while the denial card was showing; the
   * composer stays off for the rest of this session, matching a manual
   * toggle, and re-derives from the (unchanged) persisted default on the
   * next reload or conversation switch.
   *
   * `mcp` has no single toggle to flip, so it disables every currently
   * enabled MCP server (plus the built-in M365 toolset) for this
   * conversation via `disabledMcpServerIds` and clears any focus pin —
   * this field isn't read by the composer-reset effect, so it can be
   * persisted immediately.
   */
  resendWithoutFeature: (
    feature: 'webSearch' | 'codeInterpreter' | 'mcp',
  ) => Promise<void>;
  /**
   * User-initiated retry of the failed turn on the next fallback-chain
   * model. Unlike the automatic fallback (network/5xx failures only),
   * this is offered in the error UI for EVERY recoverable failure —
   * including server-reported mid-stream ones, where switching model is a
   * deliberate user choice rather than a silent substitution.
   */
  retryFailedWithFallbackModel: () => Promise<void>;
  /**
   * User-initiated retry of the failed turn on the SAME model with a longer
   * model timeout (issue #130) — the answer to "the model did not start in
   * time" when the user would rather wait than switch. One-shot: the
   * override applies to this send only; Settings owns the default.
   */
  retryFailedWithLongerTimeout: (timeoutSeconds: number) => Promise<void>;
  /**
   * "Summarize from headlines now": aborts the in-flight combined search
   * (Bing still running) and resends the same user message with the
   * already-received interim headlines echoed back — the server merges
   * them as the search result without searching again.
   */
  summarizeFromHeadlines: () => Promise<void>;
  /**
   * "Keep searching" after a multi-step search ended short: sends `text`
   * as a new user message in the conversation. The server recognises the
   * request from the previous turn's search-state record and continues
   * that search rather than starting over.
   */
  continueSearch: (conversationId: string, text: string) => Promise<void>;
  dismissModelSwitchPrompt: () => void;
  acceptModelSwitch: (alwaysSwitch?: boolean) => void;

  // Pending transcription state (for async chunked/batch transcription)
  pendingConversationTranscription: {
    conversationId: string;
    jobId: string;
    messageIndex: number;
    filename: string;
    blobPath?: string; // Only for batch jobs
    startedAt: number;
    /** Total chunks, if this is a chunked job — used to scale client timeout. */
    totalChunks?: number;
    languageMetadata?: import('@/lib/constants/transcriptionLanguages').TranscriptionLanguageMetadata;
    progress?: {
      completed: number;
      total: number;
    };
    /**
     * True when the status channel has had several consecutive failures but
     * hasn't yet given up — surfaced as a "Reconnecting…" hint in the UI so
     * the user knows we're still trying, rather than silently spinning.
     */
    isReconnecting?: boolean;
  } | null;
  setConversationTranscriptionPending: (
    info: {
      conversationId: string;
      jobId: string;
      messageIndex: number;
      filename: string;
      blobPath?: string;
      totalChunks?: number;
      languageMetadata?: import('@/lib/constants/transcriptionLanguages').TranscriptionLanguageMetadata;
    } | null,
  ) => void;
  updateTranscriptionProgress: (completed: number, total: number) => void;
  setTranscriptionReconnecting: (isReconnecting: boolean) => void;
}

/**
 * Failures that would fail identically on ANY model — never worth a silent
 * fallback-model resend. Shared by the first attempt (handleSendError) and
 * the fallback chain so the two paths cannot drift: 4xx other than a model
 * rate limit (our own per-user limits ride 429 too, see isRateLimitError),
 * and a server-reported in-band stream failure the server did not flag as
 * retry-worthy (the stream was already underway — tool calls may have run).
 */
export const isNonRetryableSendError = (error: unknown): boolean =>
  (error instanceof ApiError &&
    error.isClientError() &&
    (error.status !== 429 || error.isRateLimitError())) ||
  (error instanceof StreamInterruptedError && !error.retry);

/**
 * Browser network-failure strings are not for humans: Firefox throws
 * NS_ERROR_* codes (e.g. NS_ERROR_NET_PARTIAL_TRANSFER when the server
 * aborts mid-stream), Chrome says "Failed to fetch", Safari "Load failed".
 * Reword them all; with partial state, point at the partial result instead.
 */
const OPAQUE_NETWORK_ERROR_RE =
  /network ?error|fetch failed|failed to fetch|load failed|NS_ERROR|error in body stream/i;
export const rewordOpaqueNetworkError = (
  message: string,
  hasPartialState: boolean,
): string =>
  OPAQUE_NETWORK_ERROR_RE.test(message)
    ? hasPartialState
      ? 'The agent stopped responding before finishing. Some tool calls may have completed — see the partial result.'
      : 'The connection was interrupted before the response finished. Check your connection and try again.'
    : message;

/**
 * Client-side read-inactivity watchdog. The server writes a keepalive
 * marker whenever it has been silent for ~20 s, so a cloud stream that
 * delivers NOTHING for this long is dead (Wi-Fi gone, cellular stall, proxy
 * cut) even though the browser has not errored the fetch yet — on some
 * stacks that takes 10+ minutes, with the loader spinning throughout.
 * Local runtimes get no watchdog: they send no heartbeat and a cold model
 * load can legitimately take longer than this.
 */
export const STREAM_STALL_MS = 90_000;
export const STREAM_STALLED_CODE = 'STREAM_STALLED';
export const STREAM_OFFLINE_CODE = 'STREAM_OFFLINE';

export const useChatStore = create<ChatStore>((set, get) => ({
  // Initial state
  currentMessage: undefined,
  isStreaming: false,
  streamingContent: '',
  streamingConversationId: null,
  queuedSends: [],
  citations: [],
  error: null,
  errorCode: null,
  lastDenial: null,
  stopRequested: false,
  loadingMessage: null,
  loadingMessageParams: undefined,
  streamingConsentRequests: [],
  streamingToolCalls: [],
  streamingInterimSearch: null,
  streamingSearchMode: undefined,
  pendingPrecomputedSearchResults: null,
  abortController: null,

  // Retry-related initial state
  isRetrying: false,
  retryWithFallback: false,
  filterRetriedTurn: null,
  pendingFilterRetry: null,
  originalModelId: null,
  successfulFallbackModelId: null,
  showModelSwitchPrompt: false,
  failedConversation: null,
  failedSearchMode: undefined,
  successfulRetryConversationId: null,
  errorIsRecoverable: true,
  pendingTimeoutSeconds: null,
  lastRequestTimeoutSeconds: null,

  // Regeneration initial state
  regeneratingIndex: null,

  // Pending transcription initial state
  pendingConversationTranscription: null,

  // Dropped active file IDs by conversation (most recent turn only)
  lastTurnDroppedActiveFileIds: {},
  errorStreaks: {},
  submittedApprovals: new Map<string, boolean>(),
  submittingApprovals: new Set<string>(),
  failedApprovals: new Set<string>(),
  approvalArgumentOverrides: new Map<string, string>(),
  pendingOAuthResume: {},

  setPendingOAuthResume: (info) =>
    set((state) => {
      if (info === null) return { pendingOAuthResume: {} };
      // Sentinel for the null-serverLabel case so two unrelated flows
      // without a label can't collide on the empty-string key.
      const key = info.serverLabel ?? NO_SERVER_LABEL;
      return {
        pendingOAuthResume: {
          ...state.pendingOAuthResume,
          [key]: { at: Date.now() },
        },
      };
    }),

  clearPendingOAuthResumeFor: (serverLabel) =>
    set((state) => {
      const key = serverLabel ?? NO_SERVER_LABEL;
      if (!state.pendingOAuthResume[key]) return state;
      const next = { ...state.pendingOAuthResume };
      delete next[key];
      return { pendingOAuthResume: next };
    }),

  clearFailedApprovals: () =>
    set((state) => {
      if (state.failedApprovals.size === 0) return state;
      return { failedApprovals: new Set() };
    }),

  // Actions
  setRegeneratingIndex: (index) => set({ regeneratingIndex: index }),
  recordErrorStreak: (conversationId, message, errorCode) =>
    set((state) => {
      const prev = state.errorStreaks[conversationId];
      return {
        errorStreaks: {
          ...state.errorStreaks,
          [conversationId]:
            prev?.message === message
              ? { message, errorCode, count: prev.count + 1 }
              : { message, errorCode, count: 1 },
        },
      };
    }),

  clearErrorStreak: (conversationId) =>
    set((state) => {
      if (!(conversationId in state.errorStreaks)) return state;
      const next = { ...state.errorStreaks };
      delete next[conversationId];
      return { errorStreaks: next };
    }),

  noteQuotaDenial: (error, errorCode, conversationId) => {
    if (errorCode !== ErrorCode.RATE_LIMIT_QUOTA_EXCEEDED) {
      return { isQuotaDenial: false, denial: null };
    }
    // Any streak built up before the cap was hit is moot: the escalation
    // copy is about corrupted conversations, and a quota is not one.
    if (conversationId) get().clearErrorStreak(conversationId);
    // The server just proved the client's picture of the user's limits is
    // stale — ask the picker and the limits query to refetch so the model
    // grays out / disappears immediately rather than on the next focus.
    notifyLimitsChanged();
    return {
      isQuotaDenial: true,
      denial: error instanceof ApiError ? error.limitDenial : null,
    };
  },

  setLastTurnDroppedActiveFileIds: (conversationId, fileIds) =>
    set((state) => {
      const next = { ...state.lastTurnDroppedActiveFileIds };
      if (fileIds.length === 0) delete next[conversationId];
      else next[conversationId] = fileIds;
      return { lastTurnDroppedActiveFileIds: next };
    }),

  queueSend: (entry) =>
    set((state) => ({ queuedSends: [...state.queuedSends, entry] })),

  removeQueuedSend: (entry) => {
    if (!get().queuedSends.includes(entry)) return null;
    set((state) => ({
      queuedSends: state.queuedSends.filter((item) => item !== entry),
    }));
    return entry;
  },

  shiftQueuedSend: (conversationId) => {
    const entry =
      get().queuedSends.find(
        (item) => item.conversationId === conversationId,
      ) ?? null;
    if (entry) {
      set((state) => ({
        queuedSends: state.queuedSends.filter((item) => item !== entry),
      }));
    }
    return entry;
  },

  setCurrentMessage: (message) => set({ currentMessage: message }),

  setIsStreaming: (isStreaming) => set({ isStreaming }),

  setStreamingContent: (content) => set({ streamingContent: content }),

  appendStreamingContent: (chunk) =>
    set((state) => ({
      streamingContent: state.streamingContent + chunk,
    })),

  setCitations: (citations) => set({ citations }),

  setError: (error) => set({ error, errorCode: null, lastDenial: null }),

  clearError: () => set({ error: null, errorCode: null, lastDenial: null }),

  requestStop: () => {
    const { abortController } = get();
    // Flag BEFORE aborting: the abort path keeps the partial answer only
    // for a user-initiated stop (internal abort-and-resend flows must not
    // leave a stray partial message behind).
    set({ stopRequested: true });
    if (abortController) {
      console.log('[chatStore] Aborting stream...');
      abortController.abort();
    }
  },

  resetStop: () => set({ stopRequested: false }),

  setLoadingMessage: (message, params) =>
    set({ loadingMessage: message, loadingMessageParams: params }),

  resetChat: () =>
    set({
      currentMessage: undefined,
      isStreaming: false,
      streamingContent: '',
      streamingConversationId: null,
      citations: [],
      error: null,
      errorCode: null,
      lastDenial: null,
      stopRequested: false,
      loadingMessage: null,
      loadingMessageParams: undefined,
      streamingConsentRequests: [],
      streamingToolCalls: [],
      streamingInterimSearch: null,
      streamingSearchMode: undefined,
      pendingPrecomputedSearchResults: null,
      abortController: null,
      // Reset retry state
      isRetrying: false,
      retryWithFallback: false,
      originalModelId: null,
      successfulFallbackModelId: null,
      showModelSwitchPrompt: false,
      failedConversation: null,
      failedSearchMode: undefined,
      successfulRetryConversationId: null,
      errorIsRecoverable: true,
      // Reset regeneration state
      regeneratingIndex: null,
      // Reset pending transcription state
      pendingConversationTranscription: null,
    }),

  setConversationTranscriptionPending: (info) =>
    set({
      pendingConversationTranscription: info
        ? { ...info, startedAt: Date.now() }
        : null,
    }),

  updateTranscriptionProgress: (completed, total) =>
    set((state) => ({
      pendingConversationTranscription: state.pendingConversationTranscription
        ? {
            ...state.pendingConversationTranscription,
            progress: { completed, total },
          }
        : null,
    })),

  setTranscriptionReconnecting: (isReconnecting) =>
    set((state) => ({
      pendingConversationTranscription: state.pendingConversationTranscription
        ? { ...state.pendingConversationTranscription, isReconnecting }
        : null,
    })),

  sendMessage: async (message, conversation, searchMode) => {
    // One stream at a time. The composer is locked while streaming, but
    // "Generate response" in ANOTHER conversation (or a programmatic send)
    // could start a second stream: both would write the shared streaming
    // slices and the first one's teardown would wipe the second's state.
    if (get().isStreaming) {
      console.warn(
        '[chatStore.sendMessage] Ignored: a response is already streaming',
      );
      toast.error('Wait for the current response to finish, or stop it first.');
      return;
    }
    console.log('[chatStore.sendMessage] Message toneId:', message.toneId);
    // Log messages - convert entries to display messages for logging
    const flatMessages = flattenEntriesForAPI(conversation.messages);
    console.log(
      '[chatStore.sendMessage] All messages:',
      flatMessages.map((m) => ({ role: m.role, toneId: m.toneId })),
    );

    let showLoadingTimeout: NodeJS.Timeout | null = null;
    // Set once the stream has fully arrived: an exception after that point
    // (local persistence, usage bookkeeping) must not re-send the turn.
    let streamSettled = false;

    try {
      // Use analyzer to determine loading message key (for translation in UI)
      const analyzer = new MessageContentAnalyzer(message);
      const loadingMessage = analyzer.getLoadingMessageKey();

      // Initialize streaming state
      get().initializeStreamingState(conversation.id, loadingMessage);
      // Remember the turn's search mode so a "Summarize from headlines"
      // resend can replay it faithfully.
      set({ streamingSearchMode: searchMode });

      // Schedule loading message display (only if response is slow)
      showLoadingTimeout = get().scheduleLoadingMessage(loadingMessage);

      // Prepare and send the API request
      const stream = await get().sendChatRequest(conversation, searchMode);

      // Process the stream
      const streamParser = new StreamParser();
      const {
        finalContent,
        threadId,
        pendingTranscriptions,
        fileCacheUpdates,
        activeFilesTokensConsumed,
        activeFilesDropped,
        usage,
        toolCalls,
        consentRequests,
      } = await get().processStream(stream, streamParser, showLoadingTimeout, {
        stallMs: isLocalModel(conversation.model) ? 0 : STREAM_STALL_MS,
      });
      streamSettled = true;

      // Record real token usage for the local Usage & impact stats. Keyed by
      // the payload's served model/region — never the conversation's model
      // (the server fallback chain may have switched).
      // Local models are excluded from the aggregate: tokenUsageStats drives
      // the Usage & Impact emissions view, and inference on the user's own
      // hardware has no cloud cost or MSF-attributable footprint to report.
      // The per-message `usage` still rides the metadata block, so per-message
      // token display is unaffected.
      if (usage && !isLocalModel(conversation.model)) {
        useSettingsStore.getState().recordTokenUsage(usage);
      }

      // Create assistant message
      const assistantMessage = buildAssistantMessage(
        streamParser,
        finalContent,
        toolCalls,
        consentRequests,
        usage,
      );

      // Surface files that were excluded from this turn's context so the
      // ActiveFilesPanel can flag them — without this the user has no
      // way to tell that an active file silently fell out of context.
      get().setLastTurnDroppedActiveFileIds(
        conversation.id,
        activeFilesDropped ?? [],
      );

      // Handle pending transcriptions (async batch jobs for large files)
      if (pendingTranscriptions && pendingTranscriptions.length > 0) {
        // Get the message index for the user message (will be at current length - 1)
        // The assistant message will be added next, so the pending info should reference the user message
        const messageIndex = conversation.messages.length;
        const pending = pendingTranscriptions[0]; // Handle first pending transcription
        get().setConversationTranscriptionPending({
          conversationId: conversation.id,
          jobId: pending.jobId,
          messageIndex,
          filename: pending.filename,
          blobPath: pending.blobPath,
          totalChunks: pending.totalChunks,
          languageMetadata: pending.languageMetadata,
        });
      }

      // Finalize: update conversation, auto-name if needed
      await get().finalizeMessage(
        assistantMessage,
        conversation,
        threadId,
        pendingTranscriptions,
      );

      // Apply file cache updates to conversation store
      const conversationStore = useConversationStore.getState();
      if (fileCacheUpdates && fileCacheUpdates.length > 0) {
        for (const u of fileCacheUpdates) {
          if (u?.fileId && u?.processedContent) {
            conversationStore.updateFileProcessedContent(
              conversation.id,
              u.fileId,
              u.processedContent as any,
            );
          }
        }
      }

      // Auto-activate transcript as active file (sync transcription path)
      const transcript = streamParser.getTranscript();
      const isSyncTranscript =
        transcript?.transcript &&
        !transcript.transcript.startsWith('[Transcription in progress');

      if (isSyncTranscript) {
        const tokenEstimate = Math.ceil(transcript.transcript.length / 4);
        const activeFile: ActiveFile = {
          id: `transcript-sync-${Date.now()}`,
          url: `transcript://sync/${encodeURIComponent(transcript.filename)}`,
          originalFilename: `${transcript.filename}.transcript.txt`,
          addedAt: new Date().toISOString(),
          sourceMessageId: '',
          status: 'ready',
          pinned: false,
          processedContent: {
            type: 'transcript',
            content: transcript.transcript,
            languageMetadata: transcript.languageMetadata,
            tokenEstimate,
            processedAt: new Date().toISOString(),
          },
        };
        conversationStore.activateFile(conversation.id, activeFile);
      }

      // Deduct active files session quota
      if (activeFilesTokensConsumed && activeFilesTokensConsumed > 0) {
        conversationStore.deductActiveFilesTokens(
          conversation.id,
          activeFilesTokensConsumed,
        );
      }

      // Track successful model usage for ordering stability
      const { recordSuccessfulModelUsage } = useSettingsStore.getState();
      recordSuccessfulModelUsage(conversation.model.id);

      // Clear state
      get().clearStreamingState();

      // Clean up timeout
      if (showLoadingTimeout) {
        clearTimeout(showLoadingTimeout);
      }
    } catch (error) {
      console.error('sendMessage error:', error);

      // Clean up timeout
      if (showLoadingTimeout) {
        clearTimeout(showLoadingTimeout);
      }

      get().handleSendError(error, conversation, searchMode, {
        allowFallback: !streamSettled,
      });
    }
  },

  // Helper methods for sendMessage

  initializeStreamingState: (
    conversationId: string,
    loadingMessage: string,
  ) => {
    // Create new AbortController for this request
    const abortController = new AbortController();

    set({
      isStreaming: true,
      streamingContent: '',
      streamingConversationId: conversationId,
      error: null,
      errorCode: null,
      // Every send (first attempt, fallback retry, resend) starts with a
      // clean denial slate — a stale one would mislabel the next failure.
      lastDenial: null,
      citations: [],
      loadingMessage: null, // Start with null, will be set after delay
      loadingMessageParams: undefined,
      streamingConsentRequests: [],
      streamingToolCalls: [],
      streamingInterimSearch: null,
      stopRequested: false,
      abortController,
    });

    // Dismiss any open stop-generation confirmation modal — a stale dialog
    // for the prior stream could otherwise be confirmed and accidentally
    // cancel the new request.
    useUIStore.getState().setStopGenerationConfirmSource(null);
  },

  scheduleLoadingMessage: (loadingMessage: string): NodeJS.Timeout => {
    // 150ms balances flash-prevention against perceived responsiveness.
    const loadingDelay = 150;
    return setTimeout(() => {
      const currentState = get();
      if (currentState.isStreaming && !currentState.streamingContent) {
        set({ loadingMessage });
      }
    }, loadingDelay);
  },

  sendChatRequest: async (
    conversation: Conversation,
    searchMode?: SearchMode,
    approvalResponses?: ApprovalResponse[],
  ): Promise<ReadableStream<Uint8Array>> => {
    const live = useConversationStore
      .getState()
      .conversations.find((item) => item.id === conversation.id);
    if (live)
      conversation = {
        ...conversation,
        messages: mergeSkillRequestMetadata(
          conversation.messages,
          live.messages,
        ),
      };
    const settings = useSettingsStore.getState();
    const modelSupportsStreaming = conversation.model.stream !== false;

    // Model start timeout (issue #130): a one-shot "wait longer" override
    // wins over the Settings default, and is consumed here so it can never
    // apply to a later turn. Recorded so the error card can offer the next
    // escalation relative to what THIS send actually used.
    const { pendingTimeoutSeconds } = get();
    const timeoutSeconds = clampModelTimeoutSeconds(
      pendingTimeoutSeconds ?? settings.modelTimeoutSeconds,
    );
    set({
      pendingTimeoutSeconds: null,
      lastRequestTimeoutSeconds: timeoutSeconds,
    });

    // Get latest model config - if model no longer exists, use fallback
    // Organization agents (org-*) and custom agents (custom-*) are dynamically created
    // and won't be in the static OpenAIModels map - use the conversation model directly
    const isOrganizationAgent =
      conversation.model.id.startsWith('org-') ||
      conversation.model.isOrganizationAgent;
    const isCustomAgent =
      conversation.model.id.startsWith('custom-') ||
      conversation.model.isCustomAgent;
    // Custom-source (byom) models are user-discovered and never in the static
    // map or the app's live model list — pass them through verbatim like
    // agents; the server re-resolves them under the user's own ARM RBAC.
    const isCustomSourceModel =
      conversation.model.id.startsWith('byom-') ||
      conversation.model.isCustomSourceModel === true;

    let latestModelConfig: OpenAIModel | undefined =
      OpenAIModels[conversation.model.id as OpenAIModelID];

    // Discovered models (from /api/models) aren't in the static OpenAIModels
    // map, so consult the live model list before treating the model as removed.
    if (
      !latestModelConfig &&
      !isOrganizationAgent &&
      !isCustomAgent &&
      !isCustomSourceModel
    ) {
      const matched = settings.models.find(
        (m) => m.id === conversation.model.id,
      );
      // Re-validate against the ring gate AND the region gate before
      // accepting: a discovered model that's now disabled (ring-gated off,
      // flagged isDisabled) or not usable from the user's region (EU users
      // may only use EU-hosted models; US users can use anything via
      // cross-region routing) must fall through to the fallback-model path
      // rather than being sent as-is and failing at request time. The check
      // runs on `matched` (the live list entry), never on the conversation's
      // stale model snapshot.
      if (
        matched &&
        !isModelDisabled(matched.id) &&
        !matched.isDisabled &&
        isModelSelectableInRegion(matched, settings.userRegion)
      ) {
        latestModelConfig = matched;
      }
    }

    if (
      !latestModelConfig &&
      !isOrganizationAgent &&
      !isCustomAgent &&
      !isCustomSourceModel
    ) {
      console.warn(
        `[chatStore] Model "${conversation.model.id}" no longer exists, using fallback model`,
      );
      // The user's default leads (via preferredDefaultId), then the dynamic
      // chain over the served list; the static ultimate fallback only
      // matters when the live list is empty AND the chain resolves nothing.
      const rescuedModel =
        getFallbackModel(
          [conversation.model.id],
          [],
          dynamicFallbackOpts(conversation),
        ) ?? OpenAIModels[fallbackModelID];

      if (!rescuedModel) {
        throw new Error(
          `No valid model available. Requested: ${conversation.model.id}`,
        );
      }
      latestModelConfig = rescuedModel;
    }

    // For organization/custom agents and custom-source (byom) models, use the
    // conversation model directly (it already has full config)
    // For base models, merge with latest config from OpenAIModels
    const modelToSend =
      isOrganizationAgent || isCustomAgent || isCustomSourceModel
        ? conversation.model
        : { ...conversation.model, ...latestModelConfig };

    // Native-MCP approval resume detection: the consent requests persisted on
    // the trailing assistant message carry a server_id when they came from
    // the native tool loop (Foundry-agent approvals don't). The two resume
    // protocols differ: Foundry keeps state server-side (thread), the native
    // loop is stateless and needs the full transcript + pending calls back.
    const flatMessages = flattenEntriesForAPI(conversation.messages);
    const lastFlatMessage = flatMessages[flatMessages.length - 1];
    const mcpPendingConsents =
      approvalResponses?.length && lastFlatMessage?.role === 'assistant'
        ? (lastFlatMessage.consentRequests ?? []).filter(
            (c) =>
              c.kind === 'approval' && c.server_id && c.approval_request_id,
          )
        : [];
    const isMcpResume =
      mcpPendingConsents.length > 0 &&
      approvalResponses!.some((a) =>
        mcpPendingConsents.some(
          (c) => c.approval_request_id === a.approval_request_id,
        ),
      );

    // Approval-resume (Foundry): the server only uses the approval items;
    // skip the (otherwise unused) message windowing pass and send just the
    // trailing entry to satisfy non-empty-array validators downstream.
    // Native-MCP resume sends the FULL windowed transcript instead — the
    // stateless server reconstructs the tool-call round from it.
    const isFoundryApprovalResume = !!approvalResponses?.length && !isMcpResume;
    const contextWindowSize = clampContextWindowSize(
      settings.contextWindowSize,
    );
    const messagesForAPI = isFoundryApprovalResume
      ? flatMessages.slice(-1)
      : windowMessagesForAPI(flatMessages, contextWindowSize);

    // Compaction summary rides along whenever windowing actually dropped
    // messages. It may lag the boundary by a few messages (summaries refresh
    // post-stream) — acceptable staleness by design — but must never LEAD the
    // transcript being sent: mid-conversation regenerates (and stale
    // failed-send retries) pass only a prefix of the conversation, and a
    // summary covering messages beyond that prefix would leak the very
    // content being replaced. Never attached on the Foundry approval-resume
    // path: the thread keeps full server-side history.
    const conversationSummary =
      !isFoundryApprovalResume &&
      conversation.compaction?.summary &&
      conversation.compaction.upToEntryIndex <= flatMessages.length &&
      getCompactionBoundary(flatMessages, contextWindowSize) > 0
        ? conversation.compaction.summary
        : undefined;

    // Memories require BOTH the user opt-in and the LD flag mirror —
    // flipping the flag off stops memories from being SENT, not just shown.
    // memoryCapturePaused is deliberately NOT checked here: pausing stops new
    // memories being learned, it does not stop the saved ones being used.
    // Same Foundry approval-resume exclusion as the summary. Select the 60
    // most recently UPDATED (the store array is insertion-ordered and
    // updateMemory edits in place, so a tail slice would drop freshly
    // corrected facts while keeping stale ones — and would contradict
    // capMemories' evict-oldest-by-updatedAt policy). The length cap is
    // belt-and-suspenders: an over-length entry (e.g. hand-edited
    // localStorage) must degrade, never 400 the whole chat request on the
    // server's per-memory cap.
    const memoryTexts =
      !isFoundryApprovalResume &&
      settings.memoriesEnabled &&
      settings.memoriesFlagEnabled
        ? [...useMemoryStore.getState().memories]
            .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt))
            .slice(-60)
            .map((m) => m.text.slice(0, MAX_MEMORY_TEXT_LENGTH))
        : [];

    // Echo the whole pending batch back (not just the answered ones): the
    // server auto-denies unanswered calls, mirroring the Foundry behavior.
    // Card-side argument edits (per-item batch toggles) are applied here and
    // only here: the stateless loop executes exactly the argumentsJson we
    // echo, so an override narrows the call without any server change.
    const argumentOverrides = get().approvalArgumentOverrides;
    const mcpPendingToolCalls = isMcpResume
      ? mcpPendingConsents.map((c) => ({
          id: c.approval_request_id!,
          serverId: c.server_id!,
          toolName: c.tool_name ?? '',
          argumentsJson:
            argumentOverrides.get(c.approval_request_id!) ??
            c.tool_arguments ??
            '{}',
          // Echo the server's continuation proof so the resume is not
          // metered as a fresh message (lib/services/limits/continuationToken.ts).
          ...(c.continuation_token
            ? { continuationToken: c.continuation_token }
            : {}),
        }))
      : undefined;
    // Plan echo: the turn plan persisted on the same message that carries
    // the pending consents — progress and retry state survive the pause.
    const mcpPlan =
      isMcpResume && lastFlatMessage?.mcpPlan
        ? lastFlatMessage.mcpPlan
        : undefined;
    // Round counter for the server's loop cap. Each consent round appends one
    // assistant message, so the trailing-assistant run length approximates
    // the round index (validator clamps at 10 anyway).
    const mcpLoopRound = isMcpResume
      ? Math.min(
          10,
          flatMessages.length -
            1 -
            flatMessages.findLastIndex((m) => m.role !== 'assistant'),
        )
      : undefined;

    // Get the toneId from the latest user message and look up the full tone object
    const latestUserMessage = messagesForAPI
      .filter((m) => m.role === 'user')
      .pop();
    const tone = latestUserMessage?.toneId
      ? settings.tones.find((t) => t.id === latestUserMessage.toneId)
      : undefined;

    if (latestUserMessage?.toneId && tone) {
      console.log('[chatStore.sendChatRequest] Sending full tone object:', {
        id: tone.id,
        name: tone.name,
        hasVoiceRules: !!tone.voiceRules,
      });
    }

    // Get abort signal from store
    const { abortController } = get();

    // Local-runtime models are served BROWSER-DIRECT over loopback and never
    // reach /api/chat — the app is deployed, so a server-side fetch to
    // localhost would hit the container, not the user's machine.
    //
    // Branching here, rather than at the chatService.chat() call below, is
    // deliberate: everything between this point and there is server-pipeline
    // setup that a local model can't use, and the MCP block in particular
    // performs LIVE OAuth token refreshes against servers this request will
    // never contact. We keep the work above (windowing, compaction summary,
    // memories, tone) because it is all pure and equally valid here.
    if (isLocalModel(modelToSend)) {
      // Rebuild the parts of the server's system prompt that are pure text.
      // Mirrors ToneService.applyTone, then reuses the shared section builder
      // so the summary/memories block stays byte-identical to the server's.
      let localPrompt = settings.systemPrompt ?? '';
      if (tone?.voiceRules) {
        localPrompt = `${localPrompt}\n\n# Writing Style\n${tone.voiceRules}`;
      }
      const contextSections = buildConversationContextSections(
        conversationSummary,
        memoryTexts,
      );
      if (contextSections) {
        localPrompt = `${localPrompt}\n\n${contextSections}`.trim();
      }

      return await localChatService.chat(modelToSend, messagesForAPI, {
        port: modelToSend.localRuntime
          ? settings.localRuntimePorts[modelToSend.localRuntime]
          : undefined,
        prompt: localPrompt,
        temperature: settings.temperature,
        signal: abortController?.signal,
      });
    }

    // Prompt-agent personas (admin-defined, server-generated 'prompt-' ids)
    // execute on the standard path with normal web-search behavior — they are
    // not in the static registry, so the allowWebSearch lookup below would
    // otherwise strip searchMode for them.
    const isPromptAgentPersona =
      conversation.model.id.startsWith('org-prompt-');
    // Admin-authored org RAG agents are not in the static registry; their
    // gates ride the model object (set by ModelSelect from /api/agents).
    // When the model carries a boolean it wins — for overrides of static
    // ids it is fresher than the bundled config.
    const orgAgentSearchAllowed = isPromptAgentPersona
      ? // Search is on for a persona unless its owner switched it off.
        conversation.model.allowWebSearch !== false
      : isOrganizationAgent && conversation.model.id.startsWith('org-')
        ? typeof conversation.model.allowWebSearch === 'boolean'
          ? conversation.model.allowWebSearch
          : getOrganizationAgentById(conversation.model.id.slice('org-'.length))
              ?.allowWebSearch === true
        : false;
    const isAgentInvocation = isOrganizationAgent || isCustomAgent;
    // The retired AGENT routing reads as INTELLIGENT (normalizeSearchMode).
    const effectiveSearchMode =
      isAgentInvocation && !orgAgentSearchAllowed
        ? undefined
        : normalizeSearchMode(searchMode);

    // Interpreter mode rides the same org-agent gate as search: static org
    // agents only run code when their config opts in (allowCodeInterpreter,
    // re-checked server-side); prompt-agent personas behave like plain
    // models. Read from the chat-input store (per-conversation, like
    // extraction) rather than threaded through call signatures.
    const interpreterMode = useChatInputStore.getState().interpreterMode;
    const orgAgentInterpreterAllowed = isPromptAgentPersona
      ? true
      : isOrganizationAgent && conversation.model.id.startsWith('org-')
        ? typeof conversation.model.allowCodeInterpreter === 'boolean'
          ? conversation.model.allowCodeInterpreter
          : getOrganizationAgentById(conversation.model.id.slice('org-'.length))
              ?.allowCodeInterpreter === true
        : false;
    const effectiveInterpreterMode =
      isAgentInvocation && !orgAgentInterpreterAllowed
        ? undefined
        : interpreterMode;

    // Native MCP servers for this turn. Skipped for agent invocations (the
    // Foundry runtime does its own tool orchestration). Curated entries need
    // a token to be useful; arbitrary entries additionally require BOTH the
    // user opt-in and the LaunchDarkly flag mirror — flipping the flag off
    // stops arbitrary servers from being SENT, not just shown.
    const mcpCandidates = isAgentInvocation
      ? []
      : settings.mcpServers
          .filter((s) => s.enabled)
          // Per-conversation opt-outs from the connector tray.
          .filter((s) => !conversation.disabledMcpServerIds?.includes(s.id))
          .filter(
            (s) =>
              s.catalogKey ||
              // Connectors are server-resolved and access-checked; the
              // arbitrary-URL flag does not apply to them.
              s.connectorId ||
              (settings.allowArbitraryMcpServers &&
                settings.mcpArbitraryFlagEnabled),
          );
    // Per-server auth: oauth servers refresh through the proxy first (single-
    // flight) and are EXCLUDED when no live access token exists (needsReauth);
    // bearer/header servers need their token; 'none' servers go bare.
    const networkMcpEntries = (
      await Promise.all(
        mcpCandidates.map(async (s) => {
          let effectiveToken: string | undefined;
          if (s.authMode === 'oauth') {
            effectiveToken = await ensureFreshOauthToken(s);
            if (!effectiveToken) return null;
          } else if (s.authMode === 'none') {
            effectiveToken = undefined;
          } else {
            if (!s.authToken && (s.catalogKey || s.connectorId)) return null;
            effectiveToken = s.authToken;
          }
          return {
            id: s.id,
            name: s.name,
            // The server resolves curated and connector URLs itself; sending
            // one would be ignored anyway (spoof-proofing).
            url: s.catalogKey || s.connectorId ? undefined : s.url,
            authToken: effectiveToken,
            catalogKey: s.catalogKey,
            connectorId: s.connectorId,
          };
        }),
      )
    ).filter((s): s is NonNullable<typeof s> => s !== null);

    // Builtin Microsoft 365 toolset: a url-less, token-less marker entry the
    // server resolves in-process. Gated on the LD flag mirror, the per-user
    // M365 connection, the global toolset toggle, and the per-chat opt-out —
    // and skipped for agent invocations like every other MCP entry.
    const m365ToolsActive =
      !isAgentInvocation &&
      settings.m365ToolsFlagEnabled &&
      settings.m365Connected &&
      settings.m365ToolsUserEnabled &&
      !conversation.disabledMcpServerIds?.includes(M365_BUILTIN_SERVER_ID);
    // The focus pin applies to the COMBINED list, so pinning the M365 row
    // (or any connector) narrows the turn to just that server's tools.
    const mcpServersToSend = applyMcpPin(
      m365ToolsActive
        ? [
            ...networkMcpEntries,
            {
              id: M365_BUILTIN_SERVER_ID,
              name: M365_BUILTIN_SERVER_LABEL,
              builtin: true,
            },
          ]
        : networkMcpEntries,
      // A pinned connector focuses the turn: only its tools are declared.
      conversation.pinnedMcpServerId,
    );

    // Admin usage-limit gates (docs/LIMITS_USER_FACING_UX.md §7.4/§3c): the
    // composer can SHOW a blocked tool as Off/locked, but the request must
    // actually carry it as Off — createLimitsMiddleware 403s the whole
    // message otherwise, on a persisted Always/Auto default or a still-on
    // connector the tray disabled visually but never wrote to storage.
    // `getToolLimitGatesSnapshot()` reads the latest gates any mounted
    // composer surface (ToolModeControls/Dropdown/ConnectorPinTray) has
    // published; it fails open (nothing blocked) before any of them render.
    const toolLimitGates = getToolLimitGatesSnapshot();
    const searchModeForRequest = applySearchLimitGate(
      effectiveSearchMode,
      toolLimitGates,
    );
    const interpreterModeForRequest =
      effectiveInterpreterMode === undefined
        ? undefined
        : applyInterpreterLimitGate(effectiveInterpreterMode, toolLimitGates);
    const mcpServersForRequest = toolLimitGates.mcp.blocked
      ? []
      : mcpServersToSend;

    // Resolve extraction payload from the chat-input store + the persisted
    // recipes. Extraction mode is ephemeral (per-conversation) and recipes
    // travel inline because the server has no recipe store.
    const inputState = useChatInputStore.getState();

    const sourceUserIndex = conversation.messages.findLastIndex(
      (entry) => 'role' in entry && entry.role === 'user',
    );
    const sourceUser =
      sourceUserIndex >= 0 ? conversation.messages[sourceUserIndex] : undefined;
    const savedRequests =
      sourceUser && 'role' in sourceUser
        ? sourceUser.requestedSkillIds
        : undefined;
    const requested = requestedSkillsForMessage(
      savedRequests,
      inputState.forcedSkillIds,
      !!approvalResponses?.length,
    );
    const skillSelection = skillSelectionForRequest(
      conversation.pinnedSkillIds,
      requested,
    );
    // Regeneration replays the skill versions that ran the first time
    // (docs/SKILLS_DESIGN.md §5.7); a fresh picker choice runs current ones.
    const skillVersions = skillVersionsForRequest(
      sourceUser && 'role' in sourceUser
        ? sourceUser.appliedSkillVersions
        : undefined,
      skillSelection.forcedSkillIds,
      inputState.forcedSkillIds.length === 0 || !!approvalResponses?.length,
    );
    if (inputState.forcedSkillIds.length > 0 && !approvalResponses?.length) {
      // Persist only ids, never instruction bodies. Update the live store,
      // not the request's possibly truncated regeneration snapshot.
      const current = useConversationStore
        .getState()
        .conversations.find((item) => item.id === conversation.id);
      if (current && sourceUser && 'role' in sourceUser) {
        const messages = current.messages.map((entry, index) => {
          const match = sourceUser.id
            ? 'role' in entry && entry.id === sourceUser.id
            : index === sourceUserIndex &&
              'role' in entry &&
              entry.role === 'user' &&
              entry.content === sourceUser.content;
          return match ? { ...entry, requestedSkillIds: requested } : entry;
        });
        useConversationStore
          .getState()
          .updateConversation(conversation.id, { messages });
      }
      inputState.clearForcedSkillIds();
    }
    let extraction: ExtractionRequest | undefined;
    if (inputState.extractionMode) {
      const selectedRecipes = settings.savedStructures.filter((r) =>
        inputState.extractionRecipeIds.includes(r.id),
      );
      if (selectedRecipes.length > 0) {
        extraction = {
          recipeIds: selectedRecipes.map((r) => r.id),
          recipes: selectedRecipes,
        };
      } else {
        extraction = {
          recipeIds: [],
          recipes: [],
          autoMode: true,
        };
      }
    }

    // Cross-region routing: the conversation's explicit choice wins;
    // otherwise a US user on an EU-only model implicitly targets EU (the
    // model has no home-region instance to hit). EU users send nothing —
    // the server forces EU for them regardless.
    const liveModelEntry = settings.models.find((m) => m.id === modelToSend.id);
    const hostedRegion =
      conversation.hostedRegion ??
      (settings.userRegion === 'US' &&
      liveModelEntry?.hostedIn?.length &&
      !liveModelEntry.hostedIn.includes('US')
        ? 'EU'
        : undefined);

    // One-shot echo for "Summarize from headlines" resends: consume the
    // pending payload so it can never leak into a later, unrelated send.
    const { pendingPrecomputedSearchResults } = get();
    if (pendingPrecomputedSearchResults) {
      set({ pendingPrecomputedSearchResults: null });
    }

    return await chatService.chat(modelToSend, messagesForAPI, {
      prompt: settings.systemPrompt,
      temperature: settings.temperature,
      stream: modelSupportsStreaming,
      botId: conversation.bot,
      conversationId: conversation.id,
      // Decoupled attachment (capabilities tray): a bot riding a REAL model
      // is an explicit attach; legacy `org-`-shaped models keep the
      // historical scoped resolution instead.
      agentAttached: isDecoupledAgentAttachment(conversation) || undefined,
      threadId: conversation.threadId,
      reasoningEffort:
        conversation.reasoningEffort || modelToSend.reasoningEffort,
      verbosity: conversation.verbosity || modelToSend.verbosity,
      timeoutMs: timeoutSeconds * 1000,
      searchMode: searchModeForRequest,
      // Advanced search tuning only travels when search can actually run.
      webSearchOptions:
        searchModeForRequest === SearchMode.INTELLIGENT ||
        searchModeForRequest === SearchMode.ALWAYS
          ? settings.webSearchOptions
          : undefined,
      precomputedSearchResults: pendingPrecomputedSearchResults ?? undefined,
      interpreterMode: interpreterModeForRequest,
      // Present only on the one retry of a filter-stopped turn.
      filterRetry: takeFilterRetry(conversation),
      hostedRegion,
      tone, // Pass the full tone object
      signal: abortController?.signal, // Pass abort signal
      streamingSpeed: settings.streamingSpeed, // Pass streaming speed configuration
      includeUserInfoInPrompt: settings.includeUserInfoInPrompt,
      // Only a user who has Microsoft 365 hears about it in the prompt.
      m365Available:
        (settings.m365InterfaceFlagEnabled && settings.m365Connected) ||
        undefined,
      preferredName: settings.preferredName,
      userContext: settings.userContext,
      displayNamePreference: settings.displayNamePreference,
      customDisplayName: settings.customDisplayName,
      activeFiles: conversation.activeFiles,
      activeFilesTokensUsed: conversation.activeFilesTokensUsed ?? 0,
      autoInjectPinnedImages: settings.autoInjectPinnedImages,
      agentSourcePath: modelToSend.agentSource,
      modelSourcePath: modelToSend.modelSource,
      approvalResponses,
      mcpServers: mcpServersForRequest.length
        ? mcpServersForRequest
        : undefined,
      mcpPendingToolCalls,
      mcpLoopRound,
      mcpPlan,
      // Fifth pass: screen overrides ride the conversation (explicit UI
      // action on a flagged record); shared mailboxes ride settings. Sent
      // only when the builtin M365 server is in play — which it never is
      // once `mcp.blocked` cleared the list above.
      m365MailScreenOverrides:
        mcpServersForRequest.some(
          (entry) => 'builtin' in entry && entry.builtin,
        ) && conversation.m365MailScreenOverrides?.length
          ? conversation.m365MailScreenOverrides.slice(0, 20)
          : undefined,
      m365SharedMailboxes:
        mcpServersForRequest.some(
          (entry) => 'builtin' in entry && entry.builtin,
        ) && settings.m365SharedMailboxes?.length
          ? settings.m365SharedMailboxes
          : undefined,
      extraction,
      ...skillSelection,
      ...(skillVersions ? { skillVersions } : {}),
      skillsAuto: settings.skillsAutoEnabled,
      userSkills:
        conversation.bot ||
        modelToSend.agentId ||
        isOrganizationAgent ||
        isCustomAgent ||
        !settings.skillsAutoEnabled
          ? undefined
          : settings.userSkills?.filter(
              (skill) => skill.enabled && skill.activation !== 'off',
            ),
      conversationSummary,
      memories: memoryTexts.length > 0 ? memoryTexts : undefined,
    });
  },

  processStream: async (
    stream: ReadableStream<Uint8Array>,
    streamParser: StreamParser,
    showLoadingTimeout: NodeJS.Timeout | null,
    options?: { stallMs?: number },
  ): Promise<{
    finalContent: string;
    threadId?: string;
    pendingTranscriptions?: PendingTranscriptionInfo[];
    fileCacheUpdates?: Array<{
      fileId: string;
      processedContent: {
        type: 'document' | 'transcript' | 'image';
        content: string;
        summary?: string;
        tokenEstimate: number;
        tokenEstimateEncoding?: string;
        processedAt: string;
      };
    }>;
    activeFilesTokensConsumed?: number;
    activeFilesDropped?: string[];
    usage?: TokenUsageMetadata;
    toolCalls?: ToolCallRecord[];
    consentRequests?: ConsentRequest[];
  }> => {
    const reader = stream.getReader();

    // Read-inactivity watchdog (see STREAM_STALL_MS). A stalled read is
    // surfaced as a NON-retryable interruption: the partial answer and tool
    // records are kept and shown, no fallback-model resend. The browser's
    // `offline` event ends the wait immediately — the socket is gone, there
    // is nothing to wait for.
    const stallMs = options?.stallMs ?? 0;
    const readChunk = (): Promise<ReadableStreamReadResult<Uint8Array>> => {
      if (!stallMs) return reader.read();
      return new Promise((resolve, reject) => {
        let settled = false;
        const win = typeof window !== 'undefined' ? window : undefined;
        const cleanup = () => {
          clearTimeout(timer);
          win?.removeEventListener('offline', onOffline);
        };
        const fail = (message: string, code: string) => {
          if (settled) return;
          settled = true;
          cleanup();
          void reader.cancel().catch(() => {});
          reject(new StreamInterruptedError(message, code));
        };
        const onOffline = () =>
          fail(
            'Your device went offline before the response finished. Reconnect and try again.',
            STREAM_OFFLINE_CODE,
          );
        const timer = setTimeout(
          () =>
            fail(
              'The connection went quiet and the response did not finish. Check your connection and try again.',
              STREAM_STALLED_CODE,
            ),
          stallMs,
        );
        win?.addEventListener('offline', onOffline);
        reader.read().then(
          (result) => {
            if (settled) return;
            settled = true;
            cleanup();
            resolve(result);
          },
          (error: unknown) => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(error);
          },
        );
      });
    };

    // Coalesce burst chunks into one paint per frame (~60fps). Falls back
    // to sync `set` when requestAnimationFrame isn't available (SSR/tests).
    const canRAF =
      typeof globalThis !== 'undefined' &&
      typeof (globalThis as { requestAnimationFrame?: unknown })
        .requestAnimationFrame === 'function';
    let pendingFrame = 0;
    type PendingPatch = {
      streamingContent?: string;
      citations?: Citation[];
      loadingMessage?: string | null;
      loadingMessageParams?: Record<string, string>;
    };
    let pendingPatch: PendingPatch | null = null;
    const flush = () => {
      pendingFrame = 0;
      if (pendingPatch) {
        const patch = pendingPatch;
        pendingPatch = null;
        set(patch);
      }
    };
    const enqueuePatch = (patch: PendingPatch) => {
      pendingPatch = pendingPatch ? { ...pendingPatch, ...patch } : patch;
      if (!canRAF) {
        flush();
        return;
      }
      if (pendingFrame !== 0) return;
      pendingFrame = (
        globalThis as unknown as {
          requestAnimationFrame: (cb: (ts: number) => void) => number;
        }
      ).requestAnimationFrame(flush);
    };

    // The parser's `action` is sticky (the latest marker seen), so track
    // what was applied: a label is (re)shown only when the activity CHANGES,
    // and cleared only when visible text actually grows — a marker chunk's
    // own whitespace must not count as new text.
    let appliedActivity: string | null = null;
    let visibleTextLength = 0;

    while (true) {
      const { done, value } = await readChunk();

      if (done) {
        break;
      }

      const result = streamParser.processChunk(value, { stream: true });

      // Activity updates bypass the rAF batch — rare and need to land fast.
      // Applied even after text has streamed: in a multi-round turn the
      // model may answer, then call tools / search again, and the header
      // must say so instead of freezing on "Thinking…". New text clears the
      // label again (below).
      const activitySignature = result.action
        ? `${result.action}|${JSON.stringify(result.actionParams ?? {})}`
        : null;
      const newActivity =
        activitySignature !== null && activitySignature !== appliedActivity;
      if (newActivity) {
        appliedActivity = activitySignature;
        // A pending (rAF-deferred) text patch may still carry an older
        // "clear the label" — drop it so it cannot overwrite this newer
        // label when it flushes.
        // (Cast: TS narrows the closure-assigned `pendingPatch` to never.)
        const pending = pendingPatch as PendingPatch | null;
        if (pending) {
          delete pending.loadingMessage;
          delete pending.loadingMessageParams;
        }
        set({
          loadingMessage: result.action,
          loadingMessageParams: result.actionParams,
        });
      }

      // Server-emitted outcomes (today: auto-denies on a new turn). Write
      // to the in-memory map and to the source message so reload doesn't
      // re-prompt.
      if (result.newOutcomes.length > 0) {
        set((state) => {
          const next = new Map(state.submittedApprovals);
          for (const o of result.newOutcomes) {
            next.set(o.approval_request_id, o.approve);
          }
          return { submittedApprovals: next };
        });

        const conversationId = get().streamingConversationId;
        if (conversationId) {
          const conversationStore = useConversationStore.getState();
          const conv = conversationStore.conversations.find(
            (c) => c.id === conversationId,
          );
          if (conv) {
            for (const o of result.newOutcomes) {
              const idx = findMessageIndexForApprovalId(
                conv,
                o.approval_request_id,
              );
              if (idx !== null) {
                conversationStore.recordApprovalOutcome(
                  conversationId,
                  idx,
                  o.approval_request_id,
                  o.approve,
                  o.approve ? 'auto-approved' : 'auto-denied',
                );
              }
            }
          }
        }
      }

      // Separate slices so consent + tool-call subtrees don't re-render
      // on text chunks. Skipped when nothing changed (Zustand strict eq).
      if (result.consentChanged) {
        set({ streamingConsentRequests: streamParser.getConsentRequests() });
      }
      if (result.toolCallsChanged) {
        set({ streamingToolCalls: streamParser.getToolCallRecords?.() ?? [] });
      }
      if (result.searchInterimChanged) {
        set({ streamingInterimSearch: streamParser.getSearchInterim() });
      }

      // Clear loading timeout once content arrives
      if (result.hasReceivedContent && showLoadingTimeout) {
        clearTimeout(showLoadingTimeout);
        showLoadingTimeout = null;
      }

      const currentState = get();
      // Text arriving means the model is writing: drop the activity label.
      // A label set by a later tool round (no new text) stays until the
      // next text chunk.
      const trimmedLength = result.displayText.trim().length;
      const textGrew = trimmedLength > visibleTextLength;
      visibleTextLength = Math.max(visibleTextLength, trimmedLength);
      const shouldClearLoading =
        textGrew && !newActivity && currentState.loadingMessage !== null;

      if (
        result.contentChanged ||
        result.citationsChanged ||
        shouldClearLoading
      ) {
        // Only carry the label keys when actually clearing: a deferred
        // patch restating the CURRENT label would clobber an activity
        // marker that lands before the frame flushes.
        const patch: PendingPatch = { streamingContent: result.displayText };
        if (shouldClearLoading) {
          patch.loadingMessage = null;
          patch.loadingMessageParams = undefined;
        }
        if (result.citationsChanged) {
          patch.citations = result.citations;
        }
        enqueuePatch(patch);
      }
    }

    // Flush so we don't drop the last text chunk.
    if (pendingPatch) {
      flush();
    }
    if (pendingFrame !== 0 && canRAF) {
      (
        globalThis as unknown as {
          cancelAnimationFrame: (h: number) => void;
        }
      ).cancelAnimationFrame(pendingFrame);
      pendingFrame = 0;
    }

    // Finalize stream
    const finalContent = streamParser.finalize();

    // Auth-classified MCP tool failures flip the connector to needs-reauth
    // so the Connectors row shows "Reconnect" without waiting for the next
    // settings-time validation.
    for (const record of streamParser.getToolCallRecords?.() ?? []) {
      if (record.error_kind !== 'auth' || !record.server_id) continue;
      const settingsState = useSettingsStore.getState();
      const serverConfig = settingsState.mcpServers.find(
        (s) => s.id === record.server_id,
      );
      if (serverConfig?.authMode === 'oauth' && serverConfig.oauth) {
        settingsState.updateMcpServer(serverConfig.id, {
          oauth: {
            ...serverConfig.oauth,
            accessToken: undefined,
            needsReauth: true,
          },
        });
      }
    }

    // A cleanly-ended stream can still report failure in-band (terminal
    // `streamError` metadata — e.g. the MCP tool loop crashing mid-round).
    // Raised AFTER the needs-reauth pass above so connector state still
    // updates; the callers' error paths surface it with whatever partial
    // tool records / consent cards are in the streaming slices.
    const streamError = streamParser.getStreamError?.();
    if (streamError) {
      throw new StreamInterruptedError(
        streamError.message,
        streamError.code,
        streamError.retry === true,
        streamError.fileUrl,
        streamError.kind,
        {
          filters: streamError.filters,
          discard: streamError.discard,
          retrySame: streamError.retrySame,
        },
      );
    }

    return {
      finalContent,
      threadId: streamParser.getThreadId(),
      pendingTranscriptions: streamParser.getPendingTranscriptions(),
      fileCacheUpdates: streamParser.getFileCacheUpdates?.(),
      activeFilesTokensConsumed: streamParser.getActiveFilesTokensConsumed?.(),
      activeFilesDropped: streamParser.getActiveFilesDropped?.(),
      usage: streamParser.getUsage?.(),
      toolCalls: streamParser.getToolCallRecords?.(),
      consentRequests: streamParser.getConsentRequests?.(),
    };
  },

  finalizeMessage: async (
    assistantMessage: Message,
    conversation: Conversation,
    threadId?: string,
    pendingTranscriptions?: PendingTranscriptionInfo[],
  ) => {
    const conversationStore = useConversationStore.getState();
    const { regeneratingIndex } = get();
    const hasPendingTranscription =
      pendingTranscriptions && pendingTranscriptions.length > 0;

    // A completed turn ends the conversation's failure streak. Guarded:
    // handleSendError also finalizes a PARTIAL message flagged `error:
    // true`, and a failed turn must not reset its own streak.
    if (assistantMessage.error !== true) {
      get().clearErrorStreak(conversation.id);
    }

    activateGeneratedFiles(
      conversationStore,
      conversation.id,
      assistantMessage,
    );

    const appliedSkillVersions = appliedSkillVersionsFromToolCalls(
      assistantMessage.toolCalls,
    );
    if (regeneratingIndex !== null) {
      // Adding a new version to an existing message group
      const version = messageToVersion(assistantMessage);
      conversationStore.addMessageVersion(
        conversation.id,
        regeneratingIndex,
        version,
      );
      if (appliedSkillVersions) {
        const live = useConversationStore
          .getState()
          .conversations.find((item) => item.id === conversation.id);
        if (live)
          conversationStore.updateConversation(conversation.id, {
            messages: attachAppliedSkillVersions(
              live.messages,
              appliedSkillVersions,
              regeneratingIndex,
            ),
          });
      }
      // Clear regenerating index
      set({ regeneratingIndex: null });
    } else {
      // Creating a new assistant message group
      const newGroup = createMessageGroup(assistantMessage);
      const updates: Partial<Conversation> = {
        messages: [
          ...attachAppliedSkillVersions(
            mergeSkillRequestMetadata(
              conversation.messages,
              useConversationStore
                .getState()
                .conversations.find((item) => item.id === conversation.id)
                ?.messages ?? [],
            ),
            appliedSkillVersions,
          ),
          newGroup,
        ],
        ...(threadId ? { threadId } : {}),
      };

      // Auto-name conversation if still untitled (empty string or legacy "New Conversation")
      if (
        (conversation.name === '' ||
          conversation.name === 'New Conversation') &&
        conversation.messages.length > 0
      ) {
        // Set immediate fallback title (sync) for instant feedback
        const firstMessage = entryToDisplayMessage(conversation.messages[0]);
        const fallbackName = get().generateConversationName(firstMessage);
        if (fallbackName) {
          updates.name = fallbackName;
          updates.nameAutoGenerated = true;
        }

        // Defer AI title generation if transcription is pending
        // The polling hook will generate the title after transcription completes
        if (hasPendingTranscription) {
          console.log(
            '[ChatStore] Deferring title generation until transcription completes',
          );
          // Use filename as temporary title if available
          if (pendingTranscriptions[0]?.filename) {
            updates.name = pendingTranscriptions[0].filename;
            updates.nameAutoGenerated = true;
          }
        } else if (!isLocalModel(conversation.model)) {
          // Local conversations keep the sync fallback name set above and
          // never call the cloud titler: shipping the transcript to a server
          // model just to name it would defeat the point of running the chat
          // on the user's own machine.
          //
          // Generate AI title async (fire and forget - updates when ready)
          const conversationId = conversation.id;
          const messageGroups = [
            ...conversation.messages,
            createMessageGroup(assistantMessage),
          ];

          generateConversationTitle(messageGroups)
            .then((result) => {
              if (!result?.title) return;
              // Re-read before writing: the user may have renamed the
              // conversation during the round trip, and a background titler
              // must never clobber a name they chose.
              const latest = useConversationStore
                .getState()
                .conversations.find((c) => c.id === conversationId);
              if (!latest || !latest.nameAutoGenerated) return;
              conversationStore.updateConversation(conversationId, {
                name: result.title,
                nameAutoGenerated: true,
              });
            })
            .catch((error) => {
              console.error('[ChatStore] Failed to generate AI title:', error);
            });
        }
      }

      conversationStore.updateConversation(conversation.id, updates);
    }

    // Post-exchange best-effort maintenance, fire-and-forget like title
    // generation above. Unlike titles, these are NOT deferred while a
    // transcription is pending — they operate on whatever text exists now.
    // Read the finalized conversation back from the store so both the
    // new-message and regeneration branches see the persisted state.
    const finalConversation = useConversationStore
      .getState()
      .conversations.find((c) => c.id === conversation.id);
    // Both of these POST the transcript to server endpoints (/api/chat/
    // summarize and /api/chat/memories). Skipped entirely for local models,
    // for the same reason as the titler above — the conversation stays on the
    // user's machine. The cost is that long local conversations get windowed
    // without a summary, and no memories are extracted from them.
    if (finalConversation && !isLocalModel(conversation.model)) {
      const settings = useSettingsStore.getState();
      const flat = flattenEntriesForAPI(finalConversation.messages);
      const contextWindowSize = clampContextWindowSize(
        settings.contextWindowSize,
      );
      const boundary = getCompactionBoundary(flat, contextWindowSize);
      if (boundary > (finalConversation.compaction?.upToEntryIndex ?? 0)) {
        void updateConversationCompaction(
          finalConversation,
          flat,
          contextWindowSize,
        );
      }
      // memoryCapturePaused gates capture ONLY — see the injection block
      // above, which deliberately keeps sending what is already saved.
      if (
        settings.memoriesEnabled &&
        settings.memoriesFlagEnabled &&
        !settings.memoryCapturePaused
      ) {
        void extractMemories(finalConversation, flat);
      }
    }
  },

  generateConversationName: (firstUserMessage: Message): string | null => {
    if (!firstUserMessage || firstUserMessage.role !== 'user') return null;

    const analyzer = new MessageContentAnalyzer(firstUserMessage);

    // Try to get filename from first file
    const files = analyzer.extractFileUrls();
    if (files.length > 0 && files[0].originalFilename) {
      return files[0].originalFilename;
    }

    // Fallback to text content (first 50 chars)
    const text = analyzer.extractText();
    if (text) {
      const content = text.split('\n')[0];
      return content.length > 50 ? content.substring(0, 50) + '...' : content;
    }

    return null;
  },

  clearStreamingState: () => {
    // `pendingOAuthResume` outlives this — the next OAuthConsentCard reads
    // it to render "sign-in incomplete" framing, then clears its own entry.
    set({
      isStreaming: false,
      streamingContent: '',
      streamingConversationId: null,
      loadingMessage: null,
      loadingMessageParams: undefined,
      streamingConsentRequests: [],
      streamingToolCalls: [],
      streamingInterimSearch: null,
      streamingSearchMode: undefined,
      abortController: null,
      stopRequested: false,
    });
  },

  handleSendError: (
    error: unknown,
    conversation?: Conversation,
    searchMode?: SearchMode,
    options?: { allowFallback?: boolean },
  ) => {
    // Check if this is an abort error (user clicked stop)
    if (error instanceof Error && error.name === 'AbortError') {
      console.log('[chatStore] Request was aborted by user');
      // A user-initiated Stop keeps what has arrived so far — the text,
      // tool records and consent cards — as a plain assistant message:
      // two minutes of answer must not vanish because the user had enough.
      // Internal abort-and-resend flows (e.g. "Summarize from headlines")
      // abort without stopRequested and keep nothing.
      const {
        stopRequested,
        streamingToolCalls: stoppedToolCalls,
        streamingConsentRequests: stoppedConsentRequests,
        streamingContent: stoppedContent,
      } = get();
      if (
        stopRequested &&
        conversation &&
        (stoppedContent.trim().length > 0 || stoppedToolCalls.length > 0)
      ) {
        void get().finalizeMessage(
          {
            role: 'assistant',
            content: stoppedContent,
            messageType: MessageType.TEXT,
            toolCalls:
              stoppedToolCalls.length > 0 ? stoppedToolCalls : undefined,
            consentRequests:
              stoppedConsentRequests.length > 0
                ? (stoppedConsentRequests as Message['consentRequests'])
                : undefined,
          },
          conversation,
        );
      }
      set({
        isStreaming: false,
        streamingContent: '',
        streamingConversationId: null,
        loadingMessage: null,
        streamingInterimSearch: null,
        streamingToolCalls: [],
        streamingConsentRequests: [],
        abortController: null,
        stopRequested: false,
        error: null, // Don't show error for user-initiated stops
        errorCode: null,
        isRetrying: false,
      });
      return;
    }

    // A 401 whose code says the session itself is dead (e.g. token refresh
    // failing after a client-secret rotation). No banner could help — every
    // retry fails identically until the user signs in again. The submitted
    // question is already safe: handleSend persists it to the conversation
    // store (localStorage) BEFORE the request fires, and signOut doesn't
    // clear localStorage — after re-login the trailing user message shows
    // the "Generate response" button. Settle streaming state quietly, then
    // force re-authentication; the signin page shows the SessionExpired card.
    if (isSessionExpiredApiError(error)) {
      console.error('[chatStore] Session expired — forcing sign-out');
      set({
        isStreaming: false,
        streamingContent: '',
        streamingConversationId: null,
        loadingMessage: null,
        streamingInterimSearch: null,
        streamingToolCalls: [],
        streamingConsentRequests: [],
        abortController: null,
        stopRequested: false,
        isRetrying: false,
        error: null, // no dead-end banner — we navigate to signin instead
        errorCode: null,
        failedConversation: null,
        failedSearchMode: undefined,
      });
      forceSessionExpiredSignOut();
      return;
    }

    // Check if we should attempt auto-retry with a fallback model.
    // Client errors (4xx) other than 429 would fail identically on any
    // model — bad payload, auth, corrupted history — so don't fall back.
    // 5xx, rate limits, and network errors are worth trying another model.
    //
    // Curated/custom agents are NEVER retried — the agent's tools,
    // instructions, and connections are the whole point of choosing it.
    //
    // Local-runtime models are never retried either, and for a stronger
    // reason: the fallback is a CLOUD model, so retrying would ship a
    // conversation the user deliberately kept on their own machine off to
    // Azure. A local failure must surface as a local failure.
    const { isRetrying } = get();
    // Server-reported mid-stream failures (streamError metadata) are not
    // silently retried on a fallback model: the stream was already underway
    // — tool calls may have run — and the user has been staring at a
    // loader; surface the failure with its partial context immediately.
    // EXCEPT when the server flagged `retry`: the partial is a broken
    // promise (a generated file that doesn't exist, or no content at all),
    // so a fallback retry is forced — keeping it would be worse.
    // The 429 exemption exists for MODEL-level rate limits (an Azure TPM
    // ceiling), which another model genuinely can absorb. Our own per-USER
    // limits — the burst limiter and admin usage limits — are keyed on the
    // user, so every fallback model hits them identically: retrying the chain
    // just fires N doomed requests and delays the message the user needs to
    // see. Identified by error code, since status cannot tell them apart.
    const isNonRetryableClientError = isNonRetryableSendError(error);
    const forcedRetry = error instanceof StreamInterruptedError && error.retry;

    // Capture partial stream state BEFORE deciding on a fallback resend:
    // tool calls and consent prompts that completed before the failure must
    // be shown to the user so the failure has context — and a turn that
    // already ran tools must NOT be silently re-run on another model (the
    // tools would run twice and the partial answer would vanish). That is
    // exactly what an opaque network break mid-tool-loop looks like.
    const {
      streamingToolCalls: partialToolCalls,
      streamingConsentRequests: partialConsentRequests,
      streamingContent: partialContent,
    } = get();
    const hasPartialState =
      partialToolCalls.length > 0 ||
      partialConsentRequests.length > 0 ||
      partialContent.trim().length > 0;
    const modelId = conversation?.model?.id ?? '';
    const isNonFallbackModel =
      conversation?.model?.isOrganizationAgent ||
      conversation?.model?.isCustomAgent ||
      modelId.startsWith('org-') ||
      modelId.startsWith('foundry-') ||
      modelId.startsWith('custom-') ||
      isLocalModel(conversation?.model);
    const nextFallbackModel = conversation
      ? getFallbackModel(
          [conversation.model.id],
          [],
          dynamicFallbackOpts(conversation),
        )
      : null;
    // A response the provider's content filter stopped while it was being
    // written depends on what the model happened to write, so the same
    // request often goes through the second time. It is sent again ONCE,
    // to the SAME model (a filtered turn is never moved to another model),
    // and the stopped partial is dropped rather than saved beside it.
    const filterStop =
      error instanceof StreamInterruptedError ? error.filterStop : undefined;
    const turnKey = conversation ? turnKeyOf(conversation) : null;
    const retryMessage = conversation
      ? trailingUserMessage(conversation)
      : undefined;
    if (
      filterStop?.retrySame &&
      options?.allowFallback !== false &&
      !isRetrying &&
      conversation &&
      retryMessage &&
      turnKey &&
      turnKey !== get().filterRetriedTurn
    ) {
      console.log('[chatStore] Content filter stop: one same-model retry');
      get().clearStreamingState();
      set({
        filterRetriedTurn: turnKey,
        pendingFilterRetry: {
          turn: turnKey,
          filters: filterStop.filters ?? [],
        },
        error: null,
        errorCode: null,
      });
      toast('The content filter stopped the response. Trying once more.');
      void get().sendMessage(retryMessage, conversation, searchMode);
      return;
    }

    // "Prefer my selected model" (issue #130): the user opted out of silent
    // model switching. The failure surfaces with the manual "Try with
    // <model>" action still on the card.
    const { preferSelectedModel } = useSettingsStore.getState();

    if (
      options?.allowFallback !== false &&
      !isNonRetryableClientError &&
      (!hasPartialState || forcedRetry) &&
      !isNonFallbackModel &&
      !isRetrying &&
      !preferSelectedModel &&
      conversation &&
      nextFallbackModel
    ) {
      console.log(
        '[chatStore] Attempting auto-retry with fallback model:',
        nextFallbackModel.id,
      );
      // Store failed conversation for regenerate button
      set({
        failedConversation: conversation,
        failedSearchMode: searchMode,
      });
      get().retryWithFallbackModel(conversation, searchMode);
      return;
    }

    // Extract user-friendly error message
    let errorMessage = 'Failed to send message';
    let errorIsRecoverable = true;
    if (error instanceof LocalRuntimeError) {
      // Each of these has a different fix, and the user is the only one who
      // can apply it — collapsing them into a generic failure would strand
      // them. Note 'not_running' deliberately names the browser-permission
      // cause too: a denied Local Network Access prompt and a refused
      // connection are indistinguishable from JS.
      const runtimeName = conversation?.model?.localRuntimeLabel ?? 'runtime';
      switch (error.reason) {
        case 'not_running':
          errorMessage = `Couldn't reach ${runtimeName}. Check that it's running, and that your browser hasn't blocked local network access for this site.`;
          break;
        case 'cors_blocked':
          errorMessage = `${runtimeName} is running but is refusing requests from this site. Allow this origin in its CORS settings, then detect again.`;
          break;
        case 'model_missing':
          errorMessage = `${runtimeName} no longer has this model loaded. Re-run detection to refresh the list.`;
          break;
        default:
          errorMessage = `${runtimeName} returned an error. Check its logs for details.`;
      }
      console.error('[chatStore] Local runtime error:', error.reason);
    } else if (error instanceof ApiError) {
      errorMessage = error.getUserMessage();
      errorIsRecoverable = !error.isCorruptedHistoryError();
      console.error('API Error:', {
        status: error.status,
        message: error.message,
      });
    } else if (error instanceof Error) {
      errorMessage = error.message;
    }

    // Structured code accompanying the failure — from the in-band stream
    // error (streaming path) or the JSON error body (HTTP path).
    const structuredCode =
      error instanceof StreamInterruptedError
        ? error.code
        : error instanceof ApiError
          ? (error.response?.code as string | undefined)
          : undefined;

    // An expired attachment (FILE_NOT_FOUND) needs repair, not just a
    // banner: the dead `file_url` lives in the persisted history, so every
    // future turn would re-validate the missing blob and fail identically.
    // Flag the file in the Active Files tray and strip the dead reference,
    // so "Try again" (and every later turn) sends a clean history.
    let conversationForRetry = conversation || null;
    if (structuredCode === ErrorCode.FILE_NOT_FOUND && conversation) {
      let failedFileUrl =
        error instanceof StreamInterruptedError
          ? error.fileUrl
          : error instanceof ApiError
            ? ((error.response?.metadata?.fileUrl ??
                error.response?.details?.[0]?.metadata?.fileUrl) as
                | string
                | undefined)
            : undefined;
      // Defensive: if the server didn't name the file, target the most
      // recent attachment in history — the conversation must never stay
      // permanently broken.
      if (!failedFileUrl) {
        const flat = flattenEntriesForAPI(conversation.messages);
        for (let i = flat.length - 1; i >= 0 && !failedFileUrl; i--) {
          const content = flat[i].content;
          if (flat[i].role !== 'user' || !Array.isArray(content)) continue;
          const filePart = content.find((p) => p.type === 'file_url');
          if (filePart && 'url' in filePart) failedFileUrl = filePart.url;
        }
      }
      if (failedFileUrl) {
        const conversationStore = useConversationStore.getState();
        conversationStore.markActiveFileError(
          conversation.id,
          failedFileUrl,
          errorMessage,
        );
        conversationStore.stripExpiredFileFromMessages(
          conversation.id,
          failedFileUrl,
        );
        // The snapshot captured at send time still contains the dead
        // file_url — retryFailedRequest replays it verbatim, so refresh it
        // to the sanitized conversation.
        conversationForRetry =
          useConversationStore
            .getState()
            .conversations.find((c) => c.id === conversation.id) ??
          conversation;
      }
    }

    errorMessage = rewordOpaqueNetworkError(errorMessage, hasPartialState);

    // Persist the partial assistant message so the tool summary survives
    // the failure, instead of vanishing with the streaming slices.
    if (hasPartialState && conversation) {
      const partialMessage: Message = {
        role: 'assistant',
        content: withoutSuffix(partialContent, filterStop?.discard),
        messageType: MessageType.TEXT,
        error: true,
        errorInfo: errorInfoOf(error),
        toolCalls: partialToolCalls.length > 0 ? partialToolCalls : undefined,
        consentRequests:
          partialConsentRequests.length > 0
            ? (partialConsentRequests as Message['consentRequests'])
            : undefined,
      };
      void get().finalizeMessage(partialMessage, conversation);
    }

    // An admin usage-limit denial is a policy outcome, not a broken
    // conversation: it must never feed the repeated-failure escalation
    // ("this conversation may be corrupted") and it invalidates the client's
    // picture of what the user may still use.
    const quotaDenial = get().noteQuotaDenial(
      error,
      structuredCode,
      conversation?.id,
    );

    // One user-visible failure = one streak increment (the escalation
    // trigger). Only this terminal set counts — the abort/session-expired/
    // auto-fallback early returns above never show a banner.
    if (conversation && !quotaDenial.isQuotaDenial) {
      get().recordErrorStreak(
        conversation.id,
        errorMessage,
        structuredCode ?? null,
      );
    }

    // Show error and store conversation for regenerate
    set({
      error: errorMessage,
      errorCode: structuredCode ?? null,
      lastDenial: quotaDenial.denial,
      isStreaming: false,
      streamingContent: '',
      streamingConversationId: null,
      loadingMessage: null,
      streamingToolCalls: [],
      streamingConsentRequests: [],
      abortController: null,
      stopRequested: false,
      isRetrying: false,
      // A failed regeneration must not leave the next fresh send finalizing
      // as a version of the old answer (and pinning skill versions onto the
      // wrong user message).
      regeneratingIndex: null,
      failedConversation: conversationForRetry,
      failedSearchMode: searchMode,
      errorIsRecoverable,
    });
  },

  retryWithFallbackModel: async (
    conversation: Conversation,
    searchMode?: SearchMode,
    attemptedModelIds: string[] = [conversation.model.id],
  ) => {
    // Set once the fallback stream has fully arrived — a failure after that
    // point must not cascade to the next chain model (see sendMessage).
    let streamSettled = false;
    const fallbackModel = getFallbackModel(
      attemptedModelIds,
      [],
      dynamicFallbackOpts(conversation),
    );
    if (!fallbackModel) {
      console.error(
        '[chatStore] Fallback chain exhausted, attempted:',
        attemptedModelIds,
      );
      // Shared by banner and streak so the two can't drift apart — streak
      // matching is on the exact message string.
      const exhaustedMessage = 'Failed to send message. Please try again.';
      get().recordErrorStreak(conversation.id, exhaustedMessage, null);
      set({
        error: exhaustedMessage,
        errorCode: null,
        isStreaming: false,
        isRetrying: false,
      });
      return;
    }

    // Show toast notification
    const toastId = toast.loading(`Retrying with ${fallbackModel.name}...`);

    // Store original model for the switch prompt
    const originalModelId = conversation.model.id;

    // Create conversation with fallback model
    const retryConversation: Conversation = {
      ...conversation,
      model: fallbackModel,
    };

    set({
      isRetrying: true,
      originalModelId,
      error: null,
    });

    let showLoadingTimeout: NodeJS.Timeout | null = null;

    try {
      // Use analyzer to determine loading message key (for translation in UI)
      // Flatten messages to find user messages
      const flatMessages = flattenEntriesForAPI(conversation.messages);
      const lastUserMessage = flatMessages
        .filter((m) => m.role === 'user')
        .pop();

      if (!lastUserMessage) {
        throw new Error('No user message found');
      }

      const analyzer = new MessageContentAnalyzer(lastUserMessage);
      const loadingMessage = analyzer.getLoadingMessageKey();

      // Initialize streaming state
      get().initializeStreamingState(retryConversation.id, loadingMessage);
      set({ streamingSearchMode: searchMode });

      // Schedule loading message display
      showLoadingTimeout = get().scheduleLoadingMessage(loadingMessage);

      // Send request with fallback model
      const stream = await get().sendChatRequest(retryConversation, searchMode);

      // Process the stream
      const streamParser = new StreamParser();
      const {
        finalContent,
        threadId,
        pendingTranscriptions,
        fileCacheUpdates,
        activeFilesTokensConsumed,
        activeFilesDropped,
        usage,
        toolCalls,
        consentRequests,
      } = await get().processStream(stream, streamParser, showLoadingTimeout, {
        stallMs: isLocalModel(fallbackModel) ? 0 : STREAM_STALL_MS,
      });
      streamSettled = true;

      // Record real token usage for the local Usage & impact stats. Keyed by
      // the payload's served model/region — never the conversation's model
      // (the server fallback chain may have switched).
      // Local models are excluded from the aggregate: tokenUsageStats drives
      // the Usage & Impact emissions view, and inference on the user's own
      // hardware has no cloud cost or MSF-attributable footprint to report.
      // The per-message `usage` still rides the metadata block, so per-message
      // token display is unaffected.
      if (usage && !isLocalModel(conversation.model)) {
        useSettingsStore.getState().recordTokenUsage(usage);
      }

      // Create assistant message
      const assistantMessage = buildAssistantMessage(
        streamParser,
        finalContent,
        toolCalls,
        consentRequests,
        usage,
      );

      // Surface dropped files (see send path for context).
      get().setLastTurnDroppedActiveFileIds(
        conversation.id,
        activeFilesDropped ?? [],
      );

      // Handle pending transcriptions (async batch jobs for large files)
      if (pendingTranscriptions && pendingTranscriptions.length > 0) {
        const messageIndex = conversation.messages.length;
        const pending = pendingTranscriptions[0];
        get().setConversationTranscriptionPending({
          conversationId: conversation.id,
          jobId: pending.jobId,
          messageIndex,
          filename: pending.filename,
          blobPath: pending.blobPath,
          totalChunks: pending.totalChunks,
          languageMetadata: pending.languageMetadata,
        });
      }

      // Finalize: update conversation with original model (not fallback)
      // The message was generated with fallback but we keep the conversation model unchanged
      await get().finalizeMessage(
        assistantMessage,
        conversation,
        threadId,
        pendingTranscriptions,
      );

      const conversationStore = useConversationStore.getState();
      if (fileCacheUpdates && fileCacheUpdates.length > 0) {
        for (const u of fileCacheUpdates) {
          if (u?.fileId && u?.processedContent) {
            conversationStore.updateFileProcessedContent(
              conversation.id,
              u.fileId,
              u.processedContent as any,
            );
          }
        }
      }

      // Auto-activate transcript as active file (sync transcription path)
      const transcript = streamParser.getTranscript();
      const isSyncTranscript =
        transcript?.transcript &&
        !transcript.transcript.startsWith('[Transcription in progress');

      if (isSyncTranscript) {
        const tokenEstimate = Math.ceil(transcript.transcript.length / 4);
        const activeFile: ActiveFile = {
          id: `transcript-sync-${Date.now()}`,
          url: `transcript://sync/${encodeURIComponent(transcript.filename)}`,
          originalFilename: `${transcript.filename}.transcript.txt`,
          addedAt: new Date().toISOString(),
          sourceMessageId: '',
          status: 'ready',
          pinned: false,
          processedContent: {
            type: 'transcript',
            content: transcript.transcript,
            languageMetadata: transcript.languageMetadata,
            tokenEstimate,
            processedAt: new Date().toISOString(),
          },
        };
        conversationStore.activateFile(conversation.id, activeFile);
      }

      // Deduct active files session quota
      if (activeFilesTokensConsumed && activeFilesTokensConsumed > 0) {
        conversationStore.deductActiveFilesTokens(
          conversation.id,
          activeFilesTokensConsumed,
        );
      }

      // Clear streaming state and show success
      get().clearStreamingState();

      // Dismiss loading toast and show success
      toast.success(`Request completed with ${fallbackModel.name}`, {
        id: toastId,
      });

      // Show model switch prompt - store conversation ID for model switching
      set({
        isRetrying: false,
        retryWithFallback: true,
        successfulFallbackModelId: fallbackModel.id,
        showModelSwitchPrompt: true,
        successfulRetryConversationId: conversation.id,
        failedConversation: null,
        failedSearchMode: undefined,
      });

      // Clean up timeout
      if (showLoadingTimeout) {
        clearTimeout(showLoadingTimeout);
      }
    } catch (retryError) {
      console.error('[chatStore] Retry with fallback also failed:', retryError);

      // Clean up timeout
      if (showLoadingTimeout) {
        clearTimeout(showLoadingTimeout);
      }

      // User clicked stop mid-retry — don't continue the chain or show errors
      if (retryError instanceof Error && retryError.name === 'AbortError') {
        toast.dismiss(toastId);
        get().clearStreamingState();
        set({ isRetrying: false, error: null });
        return;
      }

      // Try the next model in the fallback chain, unless this failure would
      // hit every model the same way — same classifier as the first attempt
      // (4xx other than model rate limiting, server-reported in-band stream
      // failures), plus: a stream that already completed is never re-sent,
      // and a partial answer with tool calls is kept rather than re-run.
      const {
        streamingToolCalls: chainPartialToolCalls,
        streamingContent: chainPartialContent,
      } = get();
      const chainHasPartialState =
        chainPartialToolCalls.length > 0 ||
        chainPartialContent.trim().length > 0;
      const forcedRetry =
        retryError instanceof StreamInterruptedError && retryError.retry;
      const nextAttemptedIds = [...attemptedModelIds, fallbackModel.id];

      if (
        !streamSettled &&
        !isNonRetryableSendError(retryError) &&
        (!chainHasPartialState || forcedRetry) &&
        getFallbackModel(
          nextAttemptedIds,
          [],
          dynamicFallbackOpts(conversation),
        )
      ) {
        toast.dismiss(toastId);
        return get().retryWithFallbackModel(
          conversation,
          searchMode,
          nextAttemptedIds,
        );
      }

      // Dismiss loading toast
      toast.error(`Retry with ${fallbackModel.name} also failed`, {
        id: toastId,
      });

      // Extract error message
      let errorMessage = 'Failed to send message';
      if (retryError instanceof ApiError) {
        errorMessage = retryError.getUserMessage();
      } else if (retryError instanceof Error) {
        errorMessage = retryError.message;
      }
      errorMessage = rewordOpaqueNetworkError(
        errorMessage,
        chainHasPartialState,
      );
      // Keep the partial answer (tool records included) so the failure has
      // context, exactly as the first attempt does.
      if (chainHasPartialState) {
        void get().finalizeMessage(
          {
            role: 'assistant',
            content: chainPartialContent,
            messageType: MessageType.TEXT,
            error: true,
            toolCalls:
              chainPartialToolCalls.length > 0
                ? chainPartialToolCalls
                : undefined,
          },
          conversation,
        );
      }
      const retryErrorCode =
        retryError instanceof ApiError
          ? ((retryError.response?.code as string | undefined) ?? null)
          : null;

      // Same exclusion as the first-attempt path: a usage-limit denial on
      // a fallback model is not a corrupted conversation.
      const quotaDenial = get().noteQuotaDenial(
        retryError,
        retryErrorCode ?? undefined,
        conversation.id,
      );
      if (!quotaDenial.isQuotaDenial) {
        get().recordErrorStreak(conversation.id, errorMessage, retryErrorCode);
      }

      // Show error with regenerate option
      set({
        error: errorMessage,
        errorCode: retryErrorCode,
        lastDenial: quotaDenial.denial,
        isStreaming: false,
        streamingContent: '',
        streamingConversationId: null,
        loadingMessage: null,
        abortController: null,
        stopRequested: false,
        isRetrying: false,
        retryWithFallback: false,
        originalModelId: null,
      });
    }
  },

  retryFailedWithFallbackModel: async () => {
    const { failedConversation, failedSearchMode } = get();
    if (!failedConversation) return;
    set({
      error: null,
      errorCode: null,
      errorIsRecoverable: true,
    });
    await get().retryWithFallbackModel(failedConversation, failedSearchMode);
  },

  retryFailedWithLongerTimeout: async (timeoutSeconds) => {
    if (!get().failedConversation) return;
    // Consumed by the sendChatRequest that retryFailedRequest triggers.
    set({ pendingTimeoutSeconds: clampModelTimeoutSeconds(timeoutSeconds) });
    await get().retryFailedRequest();
    // retryFailedRequest can return without sending (no trailing user
    // message); the one-shot must not survive to an unrelated turn.
    if (get().pendingTimeoutSeconds !== null) {
      set({ pendingTimeoutSeconds: null });
    }
  },

  retryFailedRequest: async () => {
    const { failedConversation, failedSearchMode } = get();
    if (!failedConversation) return;

    const userMessage = trailingUserMessage(failedConversation);
    if (!userMessage) return;

    set({
      error: null,
      errorCode: null,
      lastDenial: null,
      failedConversation: null,
      failedSearchMode: undefined,
      errorIsRecoverable: true,
    });

    await get().sendMessage(userMessage, failedConversation, failedSearchMode);
  },

  resendWithoutFeature: async (feature) => {
    const { failedConversation, failedSearchMode } = get();
    if (!failedConversation) return;

    const userMessage = trailingUserMessage(failedConversation);
    if (!userMessage) return;

    const conversationStore = useConversationStore.getState();
    const inputStore = useChatInputStore.getState();
    let resendConversation: Conversation = failedConversation;
    let searchMode = failedSearchMode;
    if (feature === 'webSearch') {
      // The turn's search mode travels as an argument (composer state), so
      // it is overridden here directly. Deliberately NOT persisted onto
      // `conversation.defaultSearchMode` — see the action's docstring.
      inputStore.setSearchMode(SearchMode.OFF);
      searchMode = SearchMode.OFF;
    } else if (feature === 'codeInterpreter') {
      // sendChatRequest reads the interpreter mode from the chat-input store
      // at send time, so flipping it there is what actually changes the
      // request. Deliberately NOT persisted onto
      // `conversation.defaultInterpreterMode` — see the action's docstring.
      inputStore.setInterpreterMode(InterpreterMode.OFF);
    } else {
      // 'mcp': no single toggle exists, so drop every currently enabled
      // server (curated + the M365 builtin toolset) for this conversation.
      // `mcpServersToSend` is empty exactly when `disabledMcpServerIds`
      // covers every enabled server and nothing is pinned, which is what
      // the server's `context.mcpServers.length > 0` gate checks.
      const settings = useSettingsStore.getState();
      const enabledServerIds = settings.mcpServers
        .filter((s) => s.enabled)
        .map((s) => s.id);
      const disabledMcpServerIds = Array.from(
        new Set([
          ...(failedConversation.disabledMcpServerIds ?? []),
          ...enabledServerIds,
          M365_BUILTIN_SERVER_ID,
        ]),
      );
      conversationStore.updateConversation(failedConversation.id, {
        disabledMcpServerIds,
        pinnedMcpServerId: undefined,
      });
      resendConversation = {
        ...failedConversation,
        disabledMcpServerIds,
        pinnedMcpServerId: undefined,
      };
    }

    set({
      error: null,
      errorCode: null,
      lastDenial: null,
      failedConversation: null,
      failedSearchMode: undefined,
      errorIsRecoverable: true,
    });

    await get().sendMessage(userMessage, resendConversation, searchMode);
  },

  summarizeFromHeadlines: async () => {
    const {
      isStreaming,
      streamingInterimSearch,
      streamingConversationId,
      streamingSearchMode,
      abortController,
    } = get();
    if (!isStreaming || !streamingInterimSearch || !streamingConversationId) {
      return;
    }
    const conversation = useConversationStore
      .getState()
      .conversations.find((c) => c.id === streamingConversationId);
    if (!conversation) return;

    // Capture before aborting — the abort teardown clears the streaming
    // slices (including the interim payload).
    const payload: PrecomputedSearchResults = {
      queries: streamingInterimSearch.queries,
      entries: streamingInterimSearch.entries,
      ...(streamingInterimSearch.kind
        ? { kind: streamingInterimSearch.kind }
        : {}),
    };
    const searchMode = streamingSearchMode ?? SearchMode.INTELLIGENT;

    console.log(
      '[chatStore] Answer from interim results: aborting the running search and resending with the echoed entries',
    );
    abortController?.abort();

    // Wait for the aborted request's teardown to finish (its catch path
    // resets the streaming state) so it can't clobber the resend's fresh
    // state. Bounded — if teardown somehow never lands, bail rather than
    // fire a second request on top of a live one.
    const deadline = Date.now() + 5000;
    while (get().isStreaming && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    if (get().isStreaming) {
      console.warn(
        '[chatStore] Summarize from headlines: stream teardown timed out; not resending',
      );
      return;
    }

    // The aborted turn never finalized an assistant message, so the
    // conversation still ends with the user message — resend it (same
    // shape as retryFailedRequest).
    const flat = flattenEntriesForAPI(conversation.messages);
    let userMessage: Message | undefined;
    for (let i = flat.length - 1; i >= 0; i--) {
      if (flat[i].role === 'user') {
        userMessage = flat[i];
        break;
      }
    }
    if (!userMessage) return;

    set({ pendingPrecomputedSearchResults: payload });
    try {
      await get().sendMessage(userMessage, conversation, searchMode);
    } finally {
      // Normally consumed by sendChatRequest; clear defensively in case
      // the send failed before reaching it.
      if (get().pendingPrecomputedSearchResults) {
        set({ pendingPrecomputedSearchResults: null });
      }
    }
  },

  continueSearch: async (conversationId, text) => {
    if (get().isStreaming) return;
    const conversationStore = useConversationStore.getState();
    const conversation = conversationStore.conversations.find(
      (c) => c.id === conversationId,
    );
    if (!conversation) return;
    const message: Message = {
      role: 'user',
      content: text,
      messageType: undefined,
    };
    const updated = {
      ...conversation,
      messages: [...conversation.messages, message],
    };
    conversationStore.updateConversation(conversationId, {
      messages: updated.messages,
    });
    await get().sendMessage(message, updated, conversation.defaultSearchMode);
  },

  dismissModelSwitchPrompt: () => {
    set({
      showModelSwitchPrompt: false,
      originalModelId: null,
      successfulFallbackModelId: null,
      retryWithFallback: false,
      successfulRetryConversationId: null,
    });
  },

  acceptModelSwitch: (alwaysSwitch?: boolean) => {
    const settings = useSettingsStore.getState();
    const conversationStore = useConversationStore.getState();
    const { successfulRetryConversationId, successfulFallbackModelId } = get();

    // Switch to the chain model that actually produced the successful retry
    const switchedModelId = (successfulFallbackModelId ||
      fallbackModelID) as OpenAIModelID;

    // Set fallback as default model for new conversations
    settings.setDefaultModelId(switchedModelId);

    // If alwaysSwitch, persist auto-switch preference for future failures
    if (alwaysSwitch) {
      settings.setAutoSwitchOnFailure(true);
    }

    // Update current conversation model using the stored ID
    if (successfulRetryConversationId) {
      const fallbackModel = OpenAIModels[switchedModelId];
      if (fallbackModel) {
        conversationStore.updateConversation(successfulRetryConversationId, {
          model: fallbackModel,
        });
      }
    }

    set({
      showModelSwitchPrompt: false,
      originalModelId: null,
      successfulFallbackModelId: null,
      retryWithFallback: false,
      successfulRetryConversationId: null,
    });
  },

  submitApproval: async (
    approvalRequestId,
    approve,
    conversation,
    sourceMessageIndex,
    source,
    modifiedArgumentsJson,
  ) => {
    // Record the card's argument edit BEFORE the batch gate: the deciding
    // click may only be an interim decision (early return below), and the
    // sibling click that finally dispatches must still find this override.
    if (approve && modifiedArgumentsJson !== undefined) {
      set((state) => {
        const next = new Map(state.approvalArgumentOverrides);
        next.set(approvalRequestId, modifiedArgumentsJson);
        return { approvalArgumentOverrides: next };
      });
    }

    // ── MULTI-TOOL BATCH GATE (native MCP only) ──────────────────────────
    // A native consent round can pause on SEVERAL pending calls at once, and
    // the stateless resume must carry a decision for every one of them — the
    // server auto-denies any call without an explicit response. Dispatching
    // on the first click would therefore silently deny the siblings
    // (approve get_me → get_teams auto-denied). So decisions are recorded
    // one at a time WITHOUT resuming, and the LAST undecided approval
    // dispatches the whole batch. Foundry approvals (no server_id) keep
    // per-approval dispatch — their thread holds state server-side.
    const sourceIdx =
      sourceMessageIndex ??
      findMessageIndexForApprovalId(conversation, approvalRequestId) ??
      undefined;
    const sourceDisplay =
      sourceIdx !== undefined && conversation.messages[sourceIdx]
        ? entryToDisplayMessage(conversation.messages[sourceIdx])
        : undefined;
    const batchConsents = (sourceDisplay?.consentRequests ?? []).filter(
      (c) => c.kind === 'approval' && !!c.server_id && !!c.approval_request_id,
    );
    const isNativeBatch = batchConsents.some(
      (c) => c.approval_request_id === approvalRequestId,
    );
    if (isNativeBatch) {
      const persisted = sourceDisplay?.approvalOutcomes ?? {};
      const undecidedSiblings = batchConsents.filter(
        (c) =>
          c.approval_request_id !== approvalRequestId &&
          !get().submittedApprovals.has(c.approval_request_id!) &&
          !(c.approval_request_id! in persisted),
      );
      if (undecidedSiblings.length > 0) {
        // Interim decision: record + persist so the card flips, but hold the
        // resume until the batch is complete. Idempotent per id.
        let recorded = false;
        set((state) => {
          if (
            state.submittedApprovals.has(approvalRequestId) ||
            state.submittingApprovals.has(approvalRequestId)
          ) {
            return state;
          }
          recorded = true;
          const submitted = new Map(state.submittedApprovals);
          submitted.set(approvalRequestId, approve);
          return {
            submittedApprovals: submitted,
            failedApprovals: setWithout(
              state.failedApprovals,
              approvalRequestId,
            ),
          };
        });
        if (recorded && sourceIdx !== undefined) {
          useConversationStore
            .getState()
            .recordApprovalOutcome(
              conversation.id,
              sourceIdx,
              approvalRequestId,
              approve,
              source,
            );
        }
        return;
      }
    }

    // Atomic check-and-lock. An approval submit starts a brand-new stream
    // (initializeStreamingState + sendChatRequest), so only ONE may run at a
    // time: if a chat is already streaming, or another approval is mid-flight,
    // launching a second would clobber the shared abortController and double
    // up finalizeMessage. Multiple idle cards can fire together (shared keydown
    // listener, or several auto-approve effects in one commit) and each reads
    // pre-lock state, so the guard must be a single synchronous set() that both
    // tests and claims the lock. Callers that lose the race are simply ignored;
    // the user (or the auto-approve effect) can submit the next one once this
    // stream settles.
    let acquired = false;
    set((state) => {
      if (
        state.isStreaming ||
        state.submittingApprovals.size > 0 ||
        state.submittingApprovals.has(approvalRequestId) ||
        state.submittedApprovals.has(approvalRequestId)
      ) {
        return state;
      }
      acquired = true;
      const next = new Set(state.submittingApprovals);
      next.add(approvalRequestId);
      return { submittingApprovals: next };
    });
    if (!acquired) {
      return;
    }

    // Promote submitting → submitted, drop any failed-guard entry, persist the
    // outcome on the source message, and tear down streaming state. Shared by
    // the success path and the "duplicate (already recorded)" path.
    const finalizeSubmitted = () => {
      // Ids whose pending calls this resume consumed — their argument
      // overrides have been sent and must not leak into a later round.
      const dispatchedIds = isNativeBatch
        ? batchConsents.map((c) => c.approval_request_id!)
        : [approvalRequestId];
      set((state) => {
        const submitted = new Map(state.submittedApprovals);
        submitted.set(approvalRequestId, approve);
        const submitting = new Set(state.submittingApprovals);
        submitting.delete(approvalRequestId);
        const overrides = new Map(state.approvalArgumentOverrides);
        for (const id of dispatchedIds) overrides.delete(id);
        return {
          submittedApprovals: submitted,
          submittingApprovals: submitting,
          failedApprovals: setWithout(state.failedApprovals, approvalRequestId),
          approvalArgumentOverrides: overrides,
        };
      });
      if (sourceMessageIndex !== undefined) {
        useConversationStore
          .getState()
          .recordApprovalOutcome(
            conversation.id,
            sourceMessageIndex,
            approvalRequestId,
            approve,
            source,
          );
      }
      get().clearStreamingState();
    };

    let showLoadingTimeout: NodeJS.Timeout | null = null;

    try {
      const loadingMessage = approve
        ? 'chat.consent.submittingApproval'
        : 'chat.consent.submittingDenial';

      get().initializeStreamingState(conversation.id, loadingMessage);
      showLoadingTimeout = get().scheduleLoadingMessage(loadingMessage);

      // Native batch: every pending call gets its recorded decision (this
      // click supplied the last one). Anything unrecorded — impossible via
      // the gate above, but a hand-edited blob could get here — falls to
      // an explicit deny rather than the server's silent auto-deny sweep.
      const { submittedApprovals: decided } = get();
      const approvalResponses = isNativeBatch
        ? batchConsents.map((c) => ({
            approval_request_id: c.approval_request_id!,
            approve:
              c.approval_request_id === approvalRequestId
                ? approve
                : (decided.get(c.approval_request_id!) ??
                  sourceDisplay?.approvalOutcomes?.[c.approval_request_id!] ??
                  false),
          }))
        : [{ approval_request_id: approvalRequestId, approve }];

      const stream = await get().sendChatRequest(
        conversation,
        undefined,
        approvalResponses,
      );

      const streamParser = new StreamParser();
      const {
        finalContent,
        threadId,
        pendingTranscriptions,
        usage,
        toolCalls,
        consentRequests,
      } = await get().processStream(stream, streamParser, showLoadingTimeout, {
        stallMs: isLocalModel(conversation.model) ? 0 : STREAM_STALL_MS,
      });

      // Local models are excluded from the aggregate: tokenUsageStats drives
      // the Usage & Impact emissions view, and inference on the user's own
      // hardware has no cloud cost or MSF-attributable footprint to report.
      // The per-message `usage` still rides the metadata block, so per-message
      // token display is unaffected.
      if (usage && !isLocalModel(conversation.model)) {
        useSettingsStore.getState().recordTokenUsage(usage);
      }

      const assistantMessage = buildAssistantMessage(
        streamParser,
        finalContent,
        toolCalls,
        consentRequests,
        usage,
      );

      await get().finalizeMessage(
        assistantMessage,
        conversation,
        threadId,
        pendingTranscriptions,
      );

      // Promote submitting → submitted and persist (a successful retry also
      // clears any prior `failedApprovals` entry so auto-approve unblocks).
      finalizeSubmitted();

      if (showLoadingTimeout) {
        clearTimeout(showLoadingTimeout);
      }
    } catch (error) {
      console.error('submitApproval error:', error);

      if (showLoadingTimeout) {
        clearTimeout(showLoadingTimeout);
      }

      // Foundry says the approval is already recorded. From our side that's
      // effectively a success — promote to "submitted" and persist, so the
      // auto-approve effect doesn't re-fire in a loop on the same id.
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      const isDuplicate = /Duplicate MCP approval response/i.test(errorMessage);

      if (isDuplicate) {
        finalizeSubmitted();
        return;
      }

      // Real failure (network, abort, server error): record it so the
      // auto-approve effect doesn't keep retrying the same id, and clear
      // the submitting marker so the user can manually retry from the card.
      set((state) => {
        const submitting = new Set(state.submittingApprovals);
        submitting.delete(approvalRequestId);
        const failed = new Set(state.failedApprovals);
        failed.add(approvalRequestId);
        return { submittingApprovals: submitting, failedApprovals: failed };
      });

      // Never fall back to another model here: the resend would drop the
      // pending tool round (no approvalResponses) and run a fresh turn on a
      // different model. Surface the failure; the card offers a manual retry.
      get().handleSendError(error, conversation, undefined, {
        allowFallback: false,
      });
    }
  },
}));
