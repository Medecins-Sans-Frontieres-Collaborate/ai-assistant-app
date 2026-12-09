import {
  TokenUsageMetadata,
  TranscriptMetadata,
} from '@/lib/utils/app/metadata';

import { ExtractionRequest } from './extractionRecipe';
import { OpenAIModel } from './openai';
import { Citation } from './rag';
import { DisplayNamePreference, StreamingSpeedConfig } from './settings';
import { Tone } from './tone';

// Type-only import: erased at build time, so client bundles don't pull in
// lib/streamMarkers — but ToolCallRecord stays tied to its marker payload.
import type { ToolCallRecordPayload } from '@/lib/streamMarkers';

export enum MessageType {
  TEXT = 'TEXT',
  IMAGE = 'IMAGE',
  AUDIO = 'AUDIO',
  VIDEO = 'VIDEO',
  FILE = 'FILE',
}

export interface ImageMessageContent {
  type: 'image_url';
  image_url: {
    url: string;
    detail: 'auto' | 'high' | 'low';
  };
}

export interface RequestResult {
  controller: AbortController;
  body: string;
  response: Response;
}

export interface ChatRequestResult extends RequestResult {
  hasComplexContent: boolean;
  setOnAbort?: (callback: () => void) => void;
}

/*
 * This is an arbitrary content type since we are just using it to handle
 * the retrieval and parsing on the server-side. This is unlike ImageMessageContent,
 * which is a genuine type that some gpt models can handle directly
 */
export interface FileMessageContent {
  type: 'file_url';
  url: string;
  originalFilename?: string;
  /** Whisper language token code (e.g., 'en', 'ht', 'so', 'haw'). Undefined = auto-detect */
  transcriptionLanguage?: string;
  /** Optional context/instructions to improve transcription accuracy */
  transcriptionPrompt?: string;
  /** Chosen transcription engine. Undefined = whisper. */
  transcriptionEngine?: import('@/lib/constants/transcriptionLanguages').TranscriptionEngine;
  /**
   * Ask for "Speaker N: ..." paragraphs. Implies the Azure Speech engine,
   * the only one that can tell speakers apart, whatever `transcriptionEngine`
   * says. Undefined = no separation.
   */
  separateSpeakers?: boolean;
}

export interface TextMessageContent {
  type: 'text';
  text: string;
}

export interface ThinkingContent {
  type: 'thinking';
  thinking: string;
}

/**
 * Result of a structured-data-extraction turn (server-emitted only).
 *
 * `datasets` is the parsed JSON output of the strict json_schema call,
 * one entry per recipe in request-time order. `rows` is the array
 * returned by the model for that recipe; `fields` mirrors the recipe's
 * field list so the table renderer can lay out columns without round-
 * tripping to the client store.
 *
 * `proposedSchema` is set only in auto mode — the model invented a
 * structure for the material and the renderer offers "Save as recipe".
 */
export interface ExtractionDataset {
  recipeId: string;
  recipeName: string;
  fields: Array<{
    name: string;
    label?: string;
    type: string;
    required?: boolean;
  }>;
  rows: Array<Record<string, unknown>>;
  /** Auto-mode only: structure the model proposed. */
  proposedSchema?: {
    instructions?: string;
    fields: Array<{
      name: string;
      label?: string;
      type: string;
      required?: boolean;
      description?: string;
    }>;
  };
}

export interface ExtractionResultContent {
  type: 'extraction_result';
  datasets: ExtractionDataset[];
  /** Optional model-emitted note about the extraction (caveats, gaps). */
  note?: string;
}

export interface Message extends MessageToolArtifacts {
  /** Stable id for referencing messages (optional until migration runs) */
  id?: string;
  /**
   * Microsoft 365 daily digest carried by this assistant message
   * (docs/M365_DAILY_DIGEST.md): the job while it runs, the result once
   * done. `content` holds the markdown twin for follow-up turns.
   */
  digest?: import('./m365Digest').DigestMessageState;
  role: Role;
  content:
    | string
    | Array<TextMessageContent | FileMessageContent>
    | Array<TextMessageContent | ImageMessageContent>
    | Array<TextMessageContent | FileMessageContent | ImageMessageContent> // Support mixed content (images + files + text)
    | TextMessageContent
    | ExtractionResultContent;
  messageType: MessageType | ChatInputSubmitTypes | undefined;
  citations?: Citation[];
  thinking?: string;
  transcript?: TranscriptMetadata;
  error?: boolean; // Indicates if the message generation failed
  /** Why it failed, when the server said (see MessageErrorInfo). */
  errorInfo?: MessageErrorInfo;
  toneId?: string | null; // Custom tone/voice profile to apply
  promptId?: string | null; // Saved prompt that was used
  /** Browser-only one-shot skill references, replayed for retry/regeneration. */
  requestedSkillIds?: string[];
  /**
   * Skill id → `updatedAt` of the organization skill version that ran for
   * this message, read back from the turn's `use_skills` record. Regeneration
   * sends them as `skillVersions` so the same body is replayed
   * (docs/SKILLS_DESIGN.md §5.7).
   */
  appliedSkillVersions?: Record<string, string>;
  promptVariables?: { [key: string]: string }; // Variable values used in the prompt
  artifactContext?: {
    // Artifact being edited when message was sent
    fileName: string;
    language: string;
    code: string;
  };
  /** Pending batch transcription job ID (for async transcription >25MB files) */
  pendingTranscriptionJobId?: string;
  /** Filename being transcribed (for UI display during pending state) */
  pendingTranscriptionFilename?: string;
  /** Blob path for cleanup after transcription completes */
  pendingTranscriptionBlobPath?: string;
}

/**
 * The shape we persist on a message for a tool call. Identical to the wire
 * payload — aliased rather than re-declared so the two can't drift.
 */
export type ToolCallRecord = ToolCallRecordPayload;

/**
 * Tool/approval/consent artifacts attached to an assistant turn. Shared by
 * `Message` (legacy single-message) and `AssistantMessageVersion` (regenerated
 * versions) so the two stay in lockstep.
 */
export interface MessageToolArtifacts {
  /**
   * Outcomes for MCP tool-approval prompts that originated in this turn.
   * Keyed by `approval_request_id`; value is the user's decision (true=approve,
   * false=deny). Persisted so reloading the conversation doesn't show the card
   * in pending state again.
   */
  approvalOutcomes?: Record<string, boolean>;
  /**
   * How each approval was resolved. Parallel to `approvalOutcomes` and used by
   * the consent card to suppress display for auto-approved tools (those already
   * appear in the tool usage summary instead).
   */
  approvalSources?: Record<string, 'manual' | 'auto-approved' | 'auto-denied'>;
  /**
   * Persisted records of MCP tool calls that ran while generating this turn.
   * Renders as the collapsed "Used N tools" summary below the assistant text.
   */
  toolCalls?: ToolCallRecord[];
  /**
   * MCP turn plan captured from the stream. Echoed back to the (stateless)
   * server on approval resume so plan progress survives the pause.
   */
  mcpPlan?: import('./mcp').McpPlan;
  /**
   * Persisted consent / OAuth prompts emitted during this turn. Saved so a turn
   * that contained only a consent card (no assistant text) still renders its
   * card after the stream finalizes and on conversation reload.
   */
  consentRequests?: ConsentRequest[];
  /**
   * Real token usage reported by the provider for the request that produced
   * this turn. Absent on turns from before usage tracking existed — those are
   * back-calculated from text for emissions estimates (see usageBackfill).
   */
  usage?: TokenUsageMetadata;
}

/**
 * Persisted shape of a consent / approval prompt. Flat (not discriminated)
 * so the existing ConsentCard prop shape can satisfy it directly.
 */
export interface ConsentRequest {
  kind: 'oauth' | 'approval';
  consent_url?: string;
  approval_request_id?: string;
  server_label?: string | null;
  /**
   * Native-MCP server id (McpServerConfig.id) for tool-loop approvals; the
   * client uses it to rebuild `mcpPendingToolCalls` on resume. Absent on
   * Foundry-agent approvals.
   */
  server_id?: string | null;
  tool_name?: string | null;
  tool_arguments?: string | null;
  /** Server-signed continuation proof, echoed on resume (see streamMarkers). */
  continuation_token?: string | null;
}

export type Role = 'system' | 'assistant' | 'user';

export type ChatInputSubmitTypes = 'TEXT' | 'IMAGE' | 'FILE' | 'MULTI_FILE';

/**
 * Why a failed assistant message failed, as the server classified it. Kept
 * on the saved message so the cause survives the error banner: a
 * conversation exported for a bug report then says what stopped the turn.
 * Names only, never content.
 */
export interface MessageErrorInfo {
  /** The structured error code, such as `MODEL_CONTENT_FILTERED`. */
  code?: string;
  /** The failure class (lib/services/chat/providerErrors.ts). */
  kind?: string;
  /** The content filters that blocked, when a filter stopped the turn. */
  filters?: string[];
}

/**
 * Represents a single assistant message version.
 * Used when the user regenerates responses - each regeneration creates a new version.
 */
export interface AssistantMessageVersion extends MessageToolArtifacts {
  /** See Message.digest. */
  digest?: import('./m365Digest').DigestMessageState;
  content:
    | string
    | Array<TextMessageContent | FileMessageContent>
    | Array<TextMessageContent | ImageMessageContent>
    | Array<TextMessageContent | FileMessageContent | ImageMessageContent>
    | TextMessageContent
    | ExtractionResultContent;
  messageType: MessageType | ChatInputSubmitTypes | undefined;
  citations?: Citation[];
  thinking?: string;
  transcript?: TranscriptMetadata;
  error?: boolean;
  /** See Message.errorInfo. */
  errorInfo?: MessageErrorInfo;
  createdAt: string; // ISO timestamp for when this version was generated
}

/**
 * Groups multiple assistant response versions for a single user message.
 * The activeIndex determines which version is currently displayed.
 */
export interface AssistantMessageGroup {
  type: 'assistant_group';
  activeIndex: number;
  versions: AssistantMessageVersion[];
}

/**
 * Union type for conversation message entries.
 * Supports both legacy flat Message objects and new grouped assistant responses.
 */
export type ConversationEntry = Message | AssistantMessageGroup;

/**
 * Type guard to check if an entry is an AssistantMessageGroup.
 */
export function isAssistantMessageGroup(
  entry: ConversationEntry,
): entry is AssistantMessageGroup {
  return (
    typeof entry === 'object' &&
    entry !== null &&
    'type' in entry &&
    (entry as AssistantMessageGroup).type === 'assistant_group'
  );
}

/**
 * Type guard to check if an entry is a legacy Message (not a group).
 */
export function isLegacyMessage(entry: ConversationEntry): entry is Message {
  return !isAssistantMessageGroup(entry);
}

/**
 * Version info for display in the UI.
 */
export interface VersionInfo {
  current: number; // 1-indexed for display
  total: number;
  hasMultiple: boolean;
}

export interface ChatBody {
  model: OpenAIModel;
  messages: Message[];
  key: string;
  prompt: string;
  temperature: number;
  botId: string | undefined;
  /**
   * Explicit agent-attachment signal: botId was attached to the
   * conversation via the capabilities tray, independent of the model.
   * See InputValidator's ChatBodySchema for the server-side contract.
   */
  agentAttached?: boolean;
  /** Telemetry-only correlation id (conversation.id); never used for routing. */
  conversationId?: string;
  stream?: boolean;
  threadId?: string; // Azure AI Agent thread ID
  reasoningEffort?: 'minimal' | 'low' | 'medium' | 'high'; // For GPT-5 and o3 models
  verbosity?: 'low' | 'medium' | 'high'; // For GPT-5 models
  /**
   * How long the server may wait for the model to START responding, in
   * milliseconds (issue #130). Clamped server-side to the bounds in
   * lib/utils/shared/chat/modelTimeout.ts; absent = the compiled default.
   * Never applies once the response stream has started.
   */
  timeoutMs?: number;
  forcedAgentType?: string; // Force routing to specific agent type (e.g., 'web_search')
  /**
   * Which region's hosted instance this conversation chats with
   * (cross-region routing). Client preference only: the server forces EU
   * users to EU regardless (resolveChatRegion).
   */
  hostedRegion?: 'US' | 'EU';
  isEditorOpen?: boolean; // Indicates if code editor is currently open
  tone?: Tone; // Full tone object (if tone is selected)
  streamingSpeed?: StreamingSpeedConfig; // Smooth streaming speed configuration
  includeUserInfoInPrompt?: boolean; // Include user name/title/dept in system prompt
  /** Microsoft 365 is enabled for the organization and connected by this user. */
  m365Available?: boolean;
  preferredName?: string; // User's preferred name (overrides profile displayName)
  userContext?: string; // Additional user context for the AI
  displayNamePreference?: DisplayNamePreference; // For deriving name fallback
  customDisplayName?: string; // Custom display name from General Settings
  // Active files to include in context (optional)
  activeFiles?: ActiveFile[];
  activeFilesTokensUsed?: number; // Cumulative tokens consumed by active files
  /**
   * Whether pinned-image active files should be re-injected into this turn's
   * last user message. Defaults to `true` server-side if absent. See
   * `lib/services/chat/processors/ActiveFileInjector.ts` for the injection
   * branch and the AnthropicHandler caveat.
   */
  autoInjectPinnedImages?: boolean;
  /**
   * ARM resource path of the Foundry project that hosts the agent being
   * invoked. Disambiguates same-named agents across projects in the server
   * cache and scopes lazy discovery to a single ARM call on cache miss.
   * Server validates against `isValidFoundryResourcePath` before use; an
   * invalid or absent value falls back to the regional default.
   */
  agentSourcePath?: string;
  /**
   * ARM resource path of the user-added Foundry account a custom-source
   * (`byom-`) model belongs to. Same trust model as `agentSourcePath`: the
   * server re-validates the path, strips it to the account, and re-resolves
   * the deployment under the user's own ARM OBO token before any routing.
   */
  modelSourcePath?: string;
  /**
   * MCP tool-approval responses to submit alongside (or in lieu of) a new
   * user message. When this is non-empty the server skips creating a new
   * user-message conversation item and instead posts `mcp_approval_response`
   * items, then resumes the agent's response stream. See AIFoundryAgentHandler.
   */
  approvalResponses?: ApprovalResponse[];
  /**
   * MCP servers whose tools the model may call this turn (native MCP tool
   * loop in the direct SDK paths — NOT the Foundry agent path). Assembled
   * client-side from the Connectors settings. Curated entries carry a
   * catalogKey and the server ignores any client-sent url for them.
   */
  mcpServers?: import('./mcp').McpServerRequestEntry[];
  /**
   * Tool calls the model requested last round, echoed back with the user's
   * approvalResponses so the stateless server can reconstruct the transcript
   * and execute approved calls. Built from persisted consent requests.
   */
  mcpPendingToolCalls?: import('./mcp').McpPendingToolCall[];
  /** 0-based MCP tool-loop round counter; the server caps it (see loop). */
  mcpLoopRound?: number;
  /**
   * Message ids whose phishing-screen flag the user explicitly overrode
   * ("show it anyway") via the flagged tool-record UI. Persisted in
   * conversation state client-side and echoed on each request; the M365
   * mail tools honor ONLY this payload field, never a tool argument. Caps:
   * 20 ids x 512 chars, Graph-id charset (enforced in InputValidator).
   */
  m365MailScreenOverrides?: string[];
  /** Shared mailbox addresses the user configured (fifth pass tier 3). */
  m365SharedMailboxes?: string[];
  /**
   * MCP turn plan echoed back on approval resume so plan progress survives
   * the stateless pause (same protocol as mcpPendingToolCalls).
   */
  mcpPlan?: import('./mcp').McpPlan;
  /**
   * Structured data extraction payload. Up to 3 recipes; the chat pipeline
   * picks this up via `ExtractionEnricher` and issues a strict JSON-schema
   * call (`StandardChatHandler` honours `context.responseFormat`).
   */
  extraction?: ExtractionRequest;
  /**
   * Best-effort summary of earlier messages dropped by client-side context
   * windowing (conversation compaction). Rendered into the system prompt
   * server-side. Cap 8,000 chars (enforced in InputValidator).
   */
  conversationSummary?: string;
  /**
   * Long-term user memory snippets (Memories feature, LD-gated client-side).
   * Rendered into the system prompt server-side. Caps: 60 items x 600 chars
   * (enforced in InputValidator).
   */
  memories?: string[];
  /**
   * Skill ids the user explicitly invoked for this message (composer skill
   * picker — docs/SKILLS_DESIGN.md §5.1). Resolved server-side against the
   * caller's VISIBLE skill catalog; unknown/hidden ids are dropped with a
   * visible notice, never an error. Cap: 3 (enforced in InputValidator).
   */
  forcedSkillIds?: string[];
  /** Subset of forcedSkillIds persisted on the conversation, for attribution. */
  pinnedSkillIds?: string[];
  /**
   * Version pins for requested skills on regeneration (§5.7): the server
   * replays the pinned stored version when it still exists, else the
   * current one with a visible note. Never widens access.
   */
  skillVersions?: Record<string, string>;
  /** Enabled browser-local personal skills; validated as untrusted user instructions. */
  userSkills?: import('@/lib/services/skills/types').UserSkill[];
  /**
   * The user's Settings toggle for automatic skill selection (default on).
   * False only reduces what the turn receives — docs/SKILLS_DESIGN.md §5.1a.
   */
  skillsAuto?: boolean;
}

/**
 * One MCP tool-approval decision the user has submitted from the consent
 * card. The id is the `approval_request_id` Foundry surfaced when it
 * emitted the `mcp_approval_request` output item.
 */
export interface ApprovalResponse {
  approval_request_id: string;
  approve: boolean;
}

export interface Conversation {
  id: string;
  name: string;
  messages: ConversationEntry[];
  model: OpenAIModel;
  prompt: string;
  temperature: number;
  folderId: string | null;
  /**
   * Attached agent id (org/prompt/m365/orgr/static ids; sent as `botId`).
   * Historically written only as a mirror of an agent-shaped `model.id`;
   * since the capabilities tray it is independently settable, so a bot
   * alongside a REAL model means "agent attached to this conversation"
   * (the request then carries `agentAttached: true`).
   */
  bot?: string;
  /**
   * Real model id remembered when attaching a Foundry agent swapped the
   * conversation model onto the agent's synthesized entry; detach restores
   * it. Absent for knowledge/persona attachments (model never changes).
   */
  agentPrevModelId?: string;
  createdAt?: string;
  updatedAt?: string;
  threadId?: string; // Azure AI Agent thread ID
  reasoningEffort?: 'minimal' | 'low' | 'medium' | 'high'; // For GPT-5 and o3 models
  verbosity?: 'low' | 'medium' | 'high'; // For GPT-5 models
  defaultSearchMode?: import('./searchMode').SearchMode; // Default search mode for this conversation
  defaultInterpreterMode?: import('./interpreterMode').InterpreterMode; // Default code-interpreter mode for this conversation
  /**
   * Which region's hosted instance this conversation chats with. Set from
   * the details panel (US users, dually-hosted models) or implicitly when a
   * US user selects an EU-only model. EU users never carry a US value — the
   * server forces EU regardless.
   */
  hostedRegion?: 'US' | 'EU';
  /**
   * McpServerConfig.id of a connector this conversation is FOCUSED on: when
   * set (and the server is still enabled), only that connector's tools are
   * declared to the model — other connected servers are omitted for the
   * turn. Cleared from the chip in the chat input. A stale id (server
   * removed/disabled) is ignored rather than blocking the chat.
   */
  pinnedMcpServerId?: string;
  /** Skills used on every standard-chat turn until unpinned. Local-only ids. */
  pinnedSkillIds?: string[];
  /**
   * McpServerConfig.ids switched off FOR THIS CONVERSATION in the connector
   * tray. Purely subtractive on top of the global enabled set — a server
   * disabled globally stays off regardless, and re-enabling globally does
   * not resurrect it in chats that opted out. Unknown/stale ids are inert.
   */
  disabledMcpServerIds?: string[];
  /**
   * Message ids whose phishing-screen flag the user explicitly overrode via
   * the tool-record affordance (fifth pass). Sent with every request so the
   * mail tools can label-and-show those bodies; never model-writable.
   */
  m365MailScreenOverrides?: string[];
  // Active file context (optional; initialized via migration)
  activeFiles?: ActiveFile[];
  activeFilesTokenBudget?: number;
  activeFilesPriority?: 'recent' | 'pinned' | 'sizeAsc';
  activeFilesMaxCount?: number;
  activeFilesTokensUsed?: number; // cumulative tokens consumed, starts at 0
  /**
   * Tool names this conversation auto-approves on sight (no card prompt).
   * Set when the user picks "Always approve this tool" from a consent card.
   */
  alwaysApproveTools?: string[];
  /**
   * If true, every MCP tool-approval prompt in this conversation auto-approves
   * without surfacing a card. Set via "Always approve all tools".
   */
  alwaysApproveAllTools?: boolean;
  /**
   * True when `name` was produced by auto-titling rather than typed by the
   * user. Auto-namers may upgrade an auto-generated name (a truncation
   * being replaced by a written title, a workflow's first upload being
   * replaced by the document's own heading) but must never overwrite a name
   * the user chose. Absent is treated as user-set, so conversations named
   * before this field existed are left alone.
   */
  nameAutoGenerated?: boolean;
  /**
   * Workflow specialization. Absent = normal chat. Settable while the
   * conversation is still empty (WorkflowTabs lets the user switch modes);
   * the first message settles it, after which conversationStore strips
   * attempts to mutate it.
   */
  conversationType?: import('./workflow').ConversationWorkflowType;
  /**
   * Workflow-specific persisted state; its `kind` must match
   * `conversationType`. Write via conversationStore.updateWorkflowState only.
   */
  workflowState?: import('./workflow').WorkflowState;
  /**
   * Per-run token spend of the workflow workspace, newest last and capped at
   * WORKFLOW_USAGE_LEDGER_LIMIT (docs/WORKFLOW_EMISSIONS_DESIGN.md §4c).
   *
   * Type-agnostic ON PURPOSE — it lives here rather than inside each of the
   * five WorkflowState shapes, which are already under a size guard and would
   * each need their own copy. Raw counts only; CO2e is computed at display
   * time. Write via conversationStore.recordWorkflowRunUsage.
   */
  workflowUsage?: import('./workflowUsage').WorkflowRunUsage[];
  /**
   * Conversation compaction state. `summary` covers entries
   * `1..upToEntryIndex-1` (exclusive index; entry 0 is always sent verbatim).
   * Entry indices map 1:1 to flattened message indices.
   */
  compaction?: {
    summary: string;
    upToEntryIndex: number;
    updatedAt: string;
  };
}

export type FileFieldValue =
  | FileMessageContent
  | FileMessageContent[]
  | ImageMessageContent
  | ImageMessageContent[]
  | (FileMessageContent | ImageMessageContent)[]
  | null;

export type ImageFieldValue =
  | ImageMessageContent
  | ImageMessageContent[]
  | null;

/**
 * Status of a file during upload/processing workflow
 */
export type UploadStatus =
  | 'pending'
  | 'uploading'
  | 'extracting' // Video: extracting audio before upload
  | 'completed'
  | 'failed';

/**
 * Status of async transcription jobs (batch API).
 * `cancelled` is distinct from `failed` so the UI can render a neutral tile
 * instead of the red "failed" state when the user aborted the job.
 */
export type TranscriptionJobStatus =
  | 'pending'
  | 'processing'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface FilePreview {
  name: string;
  type: string;
  status: UploadStatus;
  previewUrl: string;
  /**
   * Server-side URL set after a successful upload (e.g. `/api/file/{hash}.{ext}`).
   * Used by `removeFile` to match a preview against entries in `imageFieldValue`
   * — `previewUrl` is a `blob:` URL and never equals the server URL stored on
   * `ImageMessageContent.image_url.url`.
   */
  uploadedUrl?: string;
  file?: File; // Optional: Store the original File object for local operations (e.g., opening in code editor)
  // Transcription tracking for batch jobs
  transcriptionJobId?: string;
  transcriptionStatus?: TranscriptionJobStatus;
  // Transcription options (for audio/video files)
  transcriptionLanguage?: string; // Whisper token code. Undefined = auto-detect
  transcriptionPrompt?: string; // Optional context/instructions for Whisper
  transcriptionEngine?: import('@/lib/constants/transcriptionLanguages').TranscriptionEngine; // Undefined = whisper
  separateSpeakers?: boolean; // "Speaker N: ..." paragraphs; implies azureSpeech when sent. Undefined = off
  /**
   * The recording is known to have several speakers (a Teams meeting
   * recording): `separateSpeakers` is switched on for the user as soon as
   * they choose a recording language that supports it, never before, so a
   * recording sent without a language is transcribed exactly as usual. Cleared
   * when the user turns the option off. Not sent to the server.
   */
  speakerSeparationSuggested?: boolean;
  // Original video info (when audio was extracted)
  extractedFromVideo?: {
    originalName: string;
    originalSize: number;
    extractedSize: number;
  };
  /**
   * Set when this attachment came from a pasted or entered link rather than a
   * picked file. Drives the link badge on the tile.
   */
  sourceUrl?: string;
  /**
   * Localized reason the page behind `sourceUrl` could not be retrieved.
   *
   * The attachment is still valid and still sent — its content is a document
   * explaining this failure — so `status` stays `completed` and submission is
   * never blocked. This field exists purely to mark the tile, and must not be
   * conflated with `status: 'failed'`, which means the *upload* itself broke.
   */
  sourceError?: string;
}

// Tool Router Types
export type ToolType = 'web_search' | 'code_interpreter';

/** Why an auxiliary routing call (ToolRouterService) could not produce a decision. */
export type AuxiliaryFailureReason =
  | 'endpoint_missing'
  | 'deployment_missing'
  | 'unauthorized'
  | 'timeout'
  | 'provider';

/** Per-request sink for actual auxiliary provider usage, including fallback attempts. */
export type AuxiliaryUsageSink = (
  usage: TokenUsageMetadata,
  model: OpenAIModel,
  region: 'EU' | 'US' | null,
) => void;

export interface ToolRouterResponse {
  tools: ToolType[];
  /** Validated ids from the request's access-filtered skill catalog. */
  relevantSkills?: string[];
  searchQuery?: string;
  /**
   * Full ordered query list for multi-aspect questions (first entry ===
   * searchQuery). Usually length 1 — the router is instructed to prefer a
   * single query and only split genuinely separable information needs.
   * Hard-capped at 5.
   */
  searchQueries?: string[];
  /**
   * Recency the query implies ('day' for breaking news, 'week'/'month' for
   * recent developments). Only meaningful when tools includes 'web_search'
   * and the user's freshness setting is 'auto'.
   */
  searchRecency?: 'day' | 'week' | 'month';
  /**
   * True for research-style questions that benefit from MORE sources than
   * the configured default (comparisons, surveys, "give me an overview").
   */
  searchComprehensive?: boolean;
  /**
   * Topic of the search, selecting the SearXNG engine category (general
   * web, news, science, it, humanitarian). Other providers ignore it.
   */
  searchCategory?: import('./webSearch').WebSearchCategory;
  /**
   * True when the user is asking a follow-up about search results already
   * cited earlier in the conversation — the enricher then re-fetches those
   * cited articles for their full text instead of (or before) running a
   * fresh search. Only produced when the request offered prior citations.
   */
  searchFollowUp?: boolean;
  /**
   * True when the user asks to keep looking after an earlier turn's
   * multi-step search ended short — the enricher then continues that
   * search from its saved state. Only produced when the request offered a
   * prior search state.
   */
  searchContinue?: boolean;
  /**
   * ISO 639-1 language of the planned query ("en", "fr"), so the search
   * backend does not have to guess it from a keyword bag. Absent = auto.
   */
  searchLanguage?: string;
  /**
   * What the interpreter should do, phrased as a self-contained task.
   * Present when tools includes 'code_interpreter'.
   */
  codeTask?: string;
  /**
   * Whether the user's last message asks for an attached file to be
   * translated as a whole file (or with its formatting kept), as opposed
   * to a question about it, a summary, or a passage to translate in chat.
   * Only produced when the request carried `documentTranslationCandidates`
   * and the classifier answered; absent on a failed (degraded) call.
   */
  wantsDocumentTranslation?: boolean;
  /**
   * True when the classifier call itself failed and the empty tools list is
   * a FALLBACK, not a decision. Callers surface this to the user — a dead
   * router (expired credential, schema rejection) must not be
   * indistinguishable from "no tools needed".
   */
  degraded?: boolean;
  /**
   * Why the classifier degraded (ToolRouterService.describeAuxiliaryFailure)
   * and which region-pinned endpoint failed, when the call was pinned. The
   * enricher names the region in the activity marker so an EU-only outage
   * is distinguishable from a global one.
   */
  degradedReason?: AuxiliaryFailureReason;
  degradedRegion?: 'US' | 'EU';
  /**
   * The tools decision stands but the skill selection in the same response
   * was unusable. Kept apart from `degraded` so a skills-only problem never
   * cancels web search or code execution; SkillEnricher treats it as
   * degraded routing (keeps the base platform help, reports the outage).
   */
  skillSelectionDegraded?: boolean;
  /**
   * The classifier's read of whether the agent's retrieved passages answer
   * the question. Only produced when the request carried `agentGuidance`
   * with a knowledge search; it is the condition behind an owner's
   * "otherwise search the web" rule.
   */
  knowledgeBaseAnswers?: boolean;
  /**
   * Websites the agent's rules restrict this search to (bare hostnames).
   * `searchQuery`/`searchQueries` are already restricted to them; the list
   * is carried so searches planned later in the turn can be held to it too.
   */
  searchSites?: string[];
  reasoning?: string; // Optional reasoning for debugging
}

export interface ToolRouterRequest {
  onUsage?: AuxiliaryUsageSink;
  messages: Message[];
  currentMessage: string;
  /** Resolved server-side residency, never an unchecked client override. */
  region?: 'US' | 'EU';
  /** Already access-filtered, auto-only metadata; forced skills excluded. */
  skillCatalog?: import('@/lib/services/skills/skillRouting').SkillRoutingEntry[];
  signal?: AbortSignal;
  /**
   * The user's chat model as a second chance when the auxiliary routing
   * chain is unavailable (structuredDecisionFallback.ts). Absent → an
   * auxiliary failure degrades to "no tools", as before.
   */
  decisionFallback?: import('@/lib/services/chat/routing/structuredDecisionFallback').StructuredDecisionFallback;
  forceWebSearch?: boolean; // When true, always use web search (search mode enabled)
  forceCodeInterpreter?: boolean; // When true, always run the code interpreter (InterpreterMode.ALWAYS)
  /**
   * Whether the router should even CONSIDER code execution. False when
   * interpreterMode is OFF (or the feature is env-disabled) so the
   * classifier prompt/schema stay identical to the pre-interpreter shape.
   */
  considerCodeExecution?: boolean;
  /**
   * Whether earlier assistant turns carry web-search citations the user
   * could be following up on. Gates the searchFollowUp classification so
   * the prompt/schema stay unchanged for citation-less conversations.
   */
  hasPriorSearchCitations?: boolean;
  /**
   * Whether the previous assistant turn's multi-step search ended short
   * (limit / gave up / degraded), so "keep looking" can be classified as a
   * continuation of it. Gates the searchContinue classification.
   */
  hasPriorSearchState?: boolean;
  /**
   * Whether the user supplied their own source material this turn
   * (uploaded files/images/audio or a large pasted text block). The
   * classifier then defaults to needsWebSearch=false — web results would
   * dilute the provided sources — unless the message explicitly asks for
   * a search. SearchMode.ALWAYS bypasses the classifier entirely and is
   * unaffected.
   */
  hasUserProvidedContent?: boolean;
  /**
   * The chat model can look up the user's own Microsoft 365 account this
   * turn (the built-in toolset is on). The classifier then leaves requests
   * about their mail, calendar, chats, files, colleagues and tasks to it,
   * instead of answering "find the deck I edited" with a web search or a
   * code run. Absent or false: the classifier is not told about it.
   */
  hasAccountTools?: boolean;
  /**
   * The chat model can translate an attached document as a whole file this
   * turn (the `translate_document` tool is listed: see
   * documentTranslationToolAvailable). The classifier then leaves "translate
   * this file into French" to it, instead of sending the request to a code
   * run or a web search. Absent or false: the classifier is not told.
   */
  hasDocumentTranslationTool?: boolean;
  /**
   * Set (and non-empty) when the `translate_document` tool is NOT listed
   * yet and whether to list it depends on what the user asks: the names of
   * the attached files it could translate, already made safe for a prompt
   * (fileNameForModel). The classifier then also answers
   * `wantsDocumentTranslation`. Never set together with
   * `hasDocumentTranslationTool`: both come from documentTranslationRouterHint.
   * Absent or empty: the prompt and the schema are unchanged.
   */
  documentTranslationCandidates?: string[];
  /**
   * The search is already decided (Search Mode ALWAYS) but the backend is a
   * keyword engine that needs PLANNED queries — the raw user prompt makes a
   * poor query there. The classifier still runs, with needsWebSearch pinned
   * true, purely to produce queries, recency, category and fan-out.
   */
  searchDecided?: boolean;
  /**
   * Whether the search backend welcomes multi-query fan-out (our own
   * SearXNG instance: parallel requests are cheap and unthrottled). The
   * router may then plan 1-5 queries covering different angles. False keeps
   * the conservative "almost always one query" wording the rate-limited
   * public feeds need.
   */
  searchFanOut?: boolean;
  /**
   * The answering agent's own web-search rules and this turn's knowledge
   * search outcome. When present the classifier follows the owner's
   * instructions (fallback search when the knowledge base lacks the answer,
   * site and topic limits) instead of the generic lists alone, and reports
   * `knowledgeBaseAnswers`. Absent → the prompt and schema are unchanged.
   */
  agentGuidance?: import('@/lib/services/chat/routing/agentSearchGuidance').AgentSearchGuidance;
}

// Persistent File Context types
export interface ActiveFile {
  id: string; // Unique identifier (e.g., hash of URL + originalFilename)
  url: string;
  originalFilename: string;
  addedAt: string; // ISO timestamp
  sourceMessageId: string; // Stable message id

  // Lifecycle & UX
  status: 'idle' | 'processing' | 'ready' | 'error';
  lastUsedAt?: string;
  errorMessage?: string;
  pinned?: boolean;
  /**
   * True when `pinned` came from the "auto-pin uploads" setting rather than
   * the user pinning this file. Auto-pinned files give way to newer uploads
   * at the active-file cap (see evictActiveFilesOverCap); cleared as soon
   * as the user pins or unpins the file themselves.
   */
  autoPinned?: boolean;

  // Cached processed content (populated after first use)
  processedContent?: {
    type: 'document' | 'transcript' | 'image';
    content: string; // Extracted text or transcript
    summary?: string; // Optional summarized content for large docs
    tokenEstimate: number;
    tokenEstimateEncoding?: string;
    processedAt: string; // ISO timestamp
    languageMetadata?: import('@/lib/constants/transcriptionLanguages').TranscriptionLanguageMetadata;
  };

  // Metadata
  mimeType?: string;
  sizeBytes?: number;
  sha256?: string; // Optional integrity/dedup signal
}
