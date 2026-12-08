import { Session } from 'next-auth';

import {
  FILTER_LABEL_PATTERN,
  MAX_FILTER_LABELS,
} from '@/lib/services/chat/contentFilterVerdict';
import {
  SkillReferenceIdSchema,
  UserSkillsRequestSchema,
} from '@/lib/services/skills/types';

import { VALIDATION_LIMITS } from '@/lib/utils/app/const';
import { isBlobNotFoundError } from '@/lib/utils/server/blob/storageErrors';
import { mcpTemplateReferenceSchema } from '@/lib/utils/shared/mcp/templateReferenceSchema';
import { SEARCH_STATE_RECORD_NAME } from '@/lib/utils/shared/searchState';

import { ChatBody, Message } from '@/types/chat';
import { ErrorCode, PipelineError } from '@/types/errors';
import { ExtractionRequest } from '@/types/extractionRecipe';
import { InterpreterMode } from '@/types/interpreterMode';
import {
  MAX_PLAN_STEPS,
  MAX_PLAN_STEP_DESCRIPTION_CHARS,
  MAX_PLAN_STEP_TOOLS,
} from '@/types/mcp';
import { OpenAIModel } from '@/types/openai';
import { SearchMode, normalizeSearchMode } from '@/types/searchMode';
import { Tone } from '@/types/tone';
import {
  LEGACY_BING_PROVIDERS,
  MAX_SEARCH_RESULT_COUNT,
  MIN_SEARCH_RESULT_COUNT,
  PrecomputedSearchResults,
  WEB_SEARCH_PROVIDER_OPTIONS,
  WebSearchOptions,
} from '@/types/webSearch';

import { z } from 'zod';

/**
 * Custom URL validator that accepts both HTTP(S) URLs and data: URLs.
 * This is needed because:
 * - Blob storage URLs are HTTP(S) and should be validated normally
 * - Base64 data URLs (data:image/...) are valid for images in conversation history
 *
 * @param errorMessage - The error message to display on validation failure
 */
const urlOrDataUrl = (errorMessage: string) =>
  z.string().refine(
    (val) => {
      // Accept data: URLs (base64 encoded images/files)
      if (val.startsWith('data:')) return true;
      // Accept relative API URLs (internal file references like /api/file/*)
      if (val.startsWith('/api/')) return true;
      // Otherwise, validate as standard URL
      try {
        new URL(val);
        return true;
      } catch {
        return false;
      }
    },
    { message: errorMessage },
  );

/**
 * Filename charset guard. Rejects control characters (C0 + DEL) and path
 * separators. Keeps Unicode letters, marks, digits, punctuation, spaces — so
 * international filenames like "Q1 Revenue (Español).xlsx" are accepted.
 */
const isSafeFilename = (s: string): boolean => {
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
    const ch = s[i];
    if (ch === '/' || ch === '\\') return false;
  }
  return true;
};

const MessageContentSchema = z.union([
  z.string().max(100000, 'Message content too long'),
  z.array(
    z.union([
      z.object({
        type: z.literal('text'),
        text: z.string().max(50000, 'Text content too long (max 50,000 chars)'),
      }),
      z.object({
        type: z.literal('image_url'),
        image_url: z.object({
          url: urlOrDataUrl('Invalid image URL'),
          detail: z.enum(['auto', 'low', 'high']).optional(),
        }),
      }),
      z.object({
        type: z.literal('file_url'),
        url: urlOrDataUrl('Invalid file URL'),
        // Optional client-supplied metadata. We validate defensively but use
        // `.catch(undefined)` so a weird-but-non-malicious value doesn't
        // reject the whole chat request — downstream code treats these as
        // optional and falls back sensibly (blobId, Whisper auto-detect, no
        // prompt hint). Path separators and control chars are still rejected
        // for originalFilename because loadDocument uses its extension.
        originalFilename: z
          .string()
          .min(1)
          .max(255)
          .refine(isSafeFilename)
          .refine((s) => s !== '.' && s !== '..')
          .optional()
          .catch(undefined),
        // Whisper includes 3-letter tokens such as haw. Preserve existing
        // region compatibility; normalize case without silently dropping haw.
        transcriptionLanguage: z
          .string()
          .trim()
          .transform((s) => s.toLowerCase().replace('_', '-'))
          .pipe(z.string().regex(/^(?:[a-z]{2}(-[a-z]{2})?|haw)$/))
          .optional()
          .catch(undefined),
        transcriptionPrompt: z.string().max(2000).optional().catch(undefined),
        // Engine choice; unknown values fall back to the whisper default.
        transcriptionEngine: z
          .enum(['whisper', 'azureSpeech'])
          .optional()
          .catch(undefined),
        // Speaker separation; anything but a real boolean is dropped (off).
        separateSpeakers: z.boolean().optional().catch(undefined),
      }),
      z.object({
        type: z.literal('thinking'),
        thinking: z.string(),
      }),
    ]),
  ),
]);

/**
 * A file the code interpreter produced on an earlier turn (issue #126).
 * Only the reference survives the boundary — the bytes live in the user's
 * blob storage and are read back by the active-file processor or the
 * interpreter remount, never trusted from the request.
 */
const GeneratedFileRefSchema = z.object({
  url: z.string().max(512),
  filename: z.string().max(255),
  mime_type: z.string().max(128),
  is_image: z.boolean(),
  size_bytes: z.number().int().nonnegative().optional(),
});

/** Longest file name a translation reference may carry. */
const TRANSLATION_FILENAME_MAX_CHARS = 255;
/** Longest address or storage path a translation reference may carry. */
const TRANSLATION_PATH_MAX_CHARS = 2048;
/** Longest id, code, label or timestamp a translation reference may carry. */
const TRANSLATION_LABEL_MAX_CHARS = 128;
/** Longest Microsoft Graph id (they run to about 150 characters). */
const TRANSLATION_GRAPH_ID_MAX_CHARS = 512;

/** The fields a finished and a pending translation reference share. */
const translationReferenceFields = {
  jobId: z.string().max(TRANSLATION_LABEL_MAX_CHARS),
  originalFilename: z.string().max(TRANSLATION_FILENAME_MAX_CHARS),
  originalFileUrl: z.string().max(TRANSLATION_PATH_MAX_CHARS),
  translatedFilename: z.string().max(TRANSLATION_FILENAME_MAX_CHARS),
  targetLanguage: z.string().max(TRANSLATION_LABEL_MAX_CHARS),
  targetLanguageName: z.string().max(TRANSLATION_LABEL_MAX_CHARS),
  fileExtension: z.string().max(TRANSLATION_LABEL_MAX_CHARS),
};

/**
 * The translation a `translate_document` tool call started or finished
 * (DocumentTranslationResultReference). Display data for the card under
 * the reply: the server never reads a file through it, so it is only
 * bounded here. The pending shape is tried first; it alone has `async`.
 */
const DocumentTranslationResultSchema = z.union([
  z.object({
    ...translationReferenceFields,
    async: z.literal(true),
    submittedAt: z.string().max(TRANSLATION_LABEL_MAX_CHARS),
  }),
  // No `blobPath`: the storage path is the server's alone and is no longer
  // put on a record. One still stored on an older record is dropped here
  // like any unknown key, not rejected.
  z.object({
    ...translationReferenceFields,
    expiresAt: z.string().max(TRANSLATION_LABEL_MAX_CHARS),
    m365Source: z
      .object({
        driveId: z.string().max(TRANSLATION_GRAPH_ID_MAX_CHARS),
        parentItemId: z.string().max(TRANSLATION_GRAPH_ID_MAX_CHARS),
      })
      .optional(),
  }),
]);

/**
 * Persisted tool-call record on an assistant message. Kept to the fields
 * later turns act on (which files exist); tool arguments/output are display
 * data and are stripped here.
 */
const ToolCallRecordSchema = z
  .object({
    id: z.string().max(200),
    name: z.string().max(200),
    server_label: z.string().max(200).nullable().optional(),
    // Display JSON, kept for ONE record only: a multi-step search's outcome
    // record carries the search's state here so the next turn can continue
    // it (lib/utils/shared/searchState.ts). Bounded; an oversize value is
    // dropped, never rejected.
    arguments: z.string().max(8000).nullable().optional().catch(undefined),
    status: z
      .enum(['completed', 'failed', 'incomplete', 'in_progress'])
      .optional(),
    generated_files: z.array(GeneratedFileRefSchema).max(50).optional(),
    // A malformed reference is dropped on its own: it must not cost the
    // message its other records (the generated-file list above).
    document_translation:
      DocumentTranslationResultSchema.optional().catch(undefined),
  })
  .transform((record) =>
    record.name === SEARCH_STATE_RECORD_NAME
      ? record
      : { ...record, arguments: undefined },
  );

/**
 * Zod schema for a single message.
 */
const MessageSchema = z.object({
  role: z.enum(['user', 'assistant', 'system']),
  content: MessageContentSchema,
  // messageType is optional metadata for frontend UI hints - not validated
  messageType: z.string().optional(),
  // Optional metadata fields
  toneId: z.string().nullable().optional(),
  promptId: z.string().nullable().optional(),
  promptVariables: z.record(z.string(), z.string()).optional(),
  // Artifact context for code editor
  artifactContext: z
    .object({
      fileName: z.string(),
      language: z.string(),
      code: z.string().max(100000, 'Artifact code too long'),
    })
    .optional(),
  // Citations from web search
  citations: z.array(z.any()).optional(),
  // Thinking content for reasoning models
  thinking: z.string().optional(),
  // Transcript metadata for audio/video
  transcript: z.any().optional(),
  // Error flag
  error: z.boolean().optional(),
  // Tool-call records of earlier assistant turns: the model must know which
  // files it generated (issue #126). Unknown records are dropped, not fatal.
  toolCalls: z.array(ToolCallRecordSchema).max(100).optional().catch(undefined),
});

/**
 * Zod schema for OpenAI model configuration.
 *
 * NOTE: `foundryEndpoint` is intentionally NOT validated here even though it
 * exists on the OpenAIModel type. Anything the client sends in that field is
 * stripped at the schema boundary; the chat pipeline resolves the endpoint
 * server-side from the per-user discovery cache (AgentDiscoveryService) so
 * the OBO bearer token can never be redirected to an attacker-controlled host.
 */
const OpenAIModelSchema = z.object({
  id: z.string().min(1, 'Model ID is required'),
  name: z.string().min(1, 'Model name is required'),
  maxLength: z.number().positive().optional(),
  tokenLimit: z.number().positive().optional(),
  // Agent-specific fields (for custom agents and built-in agents)
  isAgent: z.boolean().optional(),
  isCustomAgent: z.boolean().optional(),
  isOrganizationAgent: z.boolean().optional(),
  agentId: z.string().optional(),
  agentVersion: z.string().optional(),
  // Add other fields as needed but keep them optional
  // to avoid breaking existing code
}) as z.ZodType<OpenAIModel>;

/**
 * Zod schema for Tone configuration.
 */
const ToneSchema = z.object({
  id: z.string().min(1, 'Tone ID is required'),
  name: z.string().min(1, 'Tone name is required'),
  description: z.string(),
  voiceRules: z.string().max(10000, 'Voice rules too long (max 10,000 chars)'),
  examples: z.string().optional(),
  tags: z.array(z.string()).optional(),
  createdAt: z.string(),
  updatedAt: z.string().optional(),
  folderId: z.string().nullable(),
  model: OpenAIModelSchema.optional(),
  templateId: z.string().optional(),
  templateName: z.string().optional(),
  importedAt: z.string().optional(),
});

/**
 * Zod schema for streaming speed configuration.
 */
const StreamingSpeedSchema = z.object({
  charsPerBatch: z.number().int().min(1).max(20),
  delayMs: z.number().int().min(1).max(100),
});

// Minimal schema for ActiveFile to allow optional validation
const ActiveFileProcessedContentSchema = z
  .object({
    type: z.enum(['document', 'transcript', 'image']),
    content: z.string(),
    summary: z.string().optional(),
    tokenEstimate: z.number().int().nonnegative(),
    tokenEstimateEncoding: z.string().optional(),
    processedAt: z.string(),
  })
  .partial({ summary: true, tokenEstimateEncoding: true });

/**
 * Zod schemas for structured data extraction. Mirrors the types in
 * `@/types/extractionRecipe`. Caps:
 *  - Up to 3 recipes per request (UI enforces this too).
 *  - Up to 30 fields per recipe (defensive — typical recipes have 4-8).
 *  - Recipe `name`/`instructions` capped at 200 / 4000 chars to keep
 *    system-prompt growth bounded.
 */
const RecipeFieldSchema = z.object({
  id: z.string().min(1).max(100),
  name: z
    .string()
    .min(1, 'Field name is required')
    .max(64, 'Field name too long (max 64 chars)')
    .regex(
      /^[a-z][a-z0-9_]*$/,
      'Field name must be snake_case (start with letter, lowercase + digits + underscore)',
    ),
  label: z.string().max(120).optional(),
  type: z.enum([
    'text',
    'number',
    'date',
    'boolean',
    'enum',
    'list<text>',
    'list<number>',
  ]),
  description: z.string().max(500).optional(),
  required: z.boolean().optional(),
  enumValues: z.array(z.string().min(1).max(120)).max(50).optional(),
});

const ExtractionRecipeSchema = z.object({
  id: z.string().min(1).max(100),
  name: z.string().min(1, 'Recipe name is required').max(200),
  description: z.string().max(500).optional(),
  instructions: z.string().min(1, 'Instructions are required').max(4000),
  fields: z
    .array(RecipeFieldSchema)
    .max(30, 'Too many fields (max 30 per recipe)'),
  createdAt: z.string(),
  updatedAt: z.string(),
  sourceHint: z
    .enum(['pdf', 'transcript', 'spreadsheet', 'web', 'any'])
    .optional(),
  templateId: z.string().optional(),
  templateName: z.string().optional(),
  importedAt: z.string().optional(),
});

const ExtractionRequestSchema = z
  .object({
    recipeIds: z.array(z.string().min(1).max(100)).max(3),
    recipes: z
      .array(ExtractionRecipeSchema)
      .max(3, 'Up to 3 recipes per extraction'),
    autoMode: z.boolean().optional(),
  })
  .refine((v) => v.autoMode === true || v.recipes.length > 0, {
    message: 'extraction must include at least one recipe or set autoMode=true',
  });

/** Longest file name kept from a client-sent file entry. */
const MAX_FILENAME_CHARS = 255;

/** Longest extension kept when a long name is cut (".docx", ".xliff"). */
const MAX_KEPT_EXTENSION_CHARS = 16;

/** The name used when nothing of a file's own name or address is usable. */
const UNNAMED_FILE = 'file';

/**
 * Cuts a name to MAX_FILENAME_CHARS without losing its extension: the stem
 * is shortened and the extension kept, because the extension is what
 * decides how a file is treated (whether it can be translated, how it is
 * read). Cut on whole characters, so no surrogate pair is split.
 */
const cutFilename = (name: string): string => {
  if (name.length <= MAX_FILENAME_CHARS) return name;
  const dot = name.lastIndexOf('.');
  const extension =
    dot > 0 && name.length - dot <= MAX_KEPT_EXTENSION_CHARS
      ? name.slice(dot)
      : '';
  let stem = '';
  for (const character of extension ? name.slice(0, dot) : name) {
    if (stem.length + character.length + extension.length > MAX_FILENAME_CHARS)
      break;
    stem += character;
  }
  return stem + extension;
};

/**
 * A client-sent file name brought within the bounds a message attachment's
 * name must meet (isSafeFilename, MAX_FILENAME_CHARS): control characters
 * and path separators are removed and the rest is cut to length, keeping
 * the extension.
 *
 * Used where the name is required, so an odd one cannot be dropped the way
 * the optional message field drops it, and rejecting it would refuse the
 * whole chat request over a stored file's name.
 *
 * @returns The safe name; empty when no character of it could be kept.
 */
const toSafeFilename = (name: string): string =>
  cutFilename(
    Array.from(name)
      .filter((character) => isSafeFilename(character))
      .join(''),
  );

/**
 * The name a file has at its address: the last path segment of its URL,
 * made safe. For an active file whose own name had nothing usable in it.
 *
 * @returns The name, or UNNAMED_FILE when the URL gives none (a data URL,
 *   an address without a path segment).
 */
const filenameFromUrl = (url: string): string => {
  if (url.startsWith('data:')) return UNNAMED_FILE;
  // Read from the text: stored files have app-relative addresses
  // (/api/file/<name>), which the URL parser refuses without a base.
  const path = url.split(/[?#]/, 1)[0];
  let segment = path.split('/').filter(Boolean).pop() ?? '';
  try {
    segment = decodeURIComponent(segment);
  } catch {
    // A malformed escape: the segment is used as it is written.
  }
  return toSafeFilename(segment) || UNNAMED_FILE;
};

const ActiveFileSchema = z
  .object({
    id: z.string(),
    url: urlOrDataUrl('Invalid file URL'),
    // The name is repeated to the model (the active-file context, the
    // translation tool's file list), so it gets the same bounds as a message
    // attachment's name.
    originalFilename: z.string().transform(toSafeFilename),
    addedAt: z.string(),
    sourceMessageId: z.string(),
    status: z.enum(['idle', 'processing', 'ready', 'error']),
    lastUsedAt: z.string().optional(),
    errorMessage: z.string().optional(),
    pinned: z.boolean().optional(),
    autoPinned: z.boolean().optional(),
    processedContent: ActiveFileProcessedContentSchema.optional(),
    mimeType: z.string().optional(),
    sizeBytes: z.number().int().nonnegative().optional(),
    sha256: z.string().optional(),
  })
  // A name with nothing usable in it is replaced by the one at the file's
  // address: the pipeline never sees an active file without a name.
  .transform((file) =>
    file.originalFilename
      ? file
      : { ...file, originalFilename: filenameFromUrl(file.url) },
  );

/**
 * Zod schema for the main chat request body.
 */
const ChatBodySchema = z
  .object({
    model: OpenAIModelSchema,
    messages: z
      .array(MessageSchema)
      .min(1, 'At least one message is required')
      .max(
        VALIDATION_LIMITS.MAX_API_MESSAGES,
        `Too many messages (max ${VALIDATION_LIMITS.MAX_API_MESSAGES})`,
      ),
    prompt: z
      .string()
      .max(10000, 'System prompt too long (max 10,000 chars)')
      .optional(),
    temperature: z
      .number()
      .min(0, 'Temperature must be >= 0')
      .max(2, 'Temperature must be <= 2')
      .optional(),
    stream: z.boolean().optional().default(true),
    reasoningEffort: z.enum(['minimal', 'low', 'medium', 'high']).optional(),
    verbosity: z.enum(['low', 'medium', 'high']).optional(),
    // Model start timeout (issue #130). Deliberately NOT range-checked
    // here: requestParsingMiddleware clamps it, so an older client or a
    // hand-edited value degrades to the nearest bound instead of a 400.
    timeoutMs: z
      .number()
      .finite('Timeout must be a finite number')
      .positive('Timeout must be positive')
      .optional(),
    botId: z.string().max(100, 'Bot ID too long').optional(),
    // Telemetry-only correlation id (conversation.id); never routes anything.
    conversationId: z.string().max(100, 'Conversation ID too long').optional(),
    // Explicit agent-attachment signal (capabilities tray): the user attached
    // botId's agent to this conversation, independent of the model. Unlocks
    // the server-side agent resolution that is otherwise scoped to legacy
    // `org-<botId>` model ids — old clients never send it, so a stale bot on
    // a pre-tray conversation can't hijack an explicitly selected model.
    agentAttached: z.boolean().optional(),
    // The retired AGENT value still arrives from older clients and
    // persisted conversations; it is read as INTELLIGENT.
    searchMode: z
      .nativeEnum(SearchMode)
      .optional()
      .transform(normalizeSearchMode),
    webSearchOptions: z
      .object({
        resultCount: z
          .number()
          .int()
          .min(MIN_SEARCH_RESULT_COUNT)
          .max(MAX_SEARCH_RESULT_COUNT),
        freshness: z.enum(['auto', 'day', 'week', 'month', 'any']),
        // Optional for backward compatibility (older clients omit it);
        // sanitizeWebSearchOptions falls back to the store default
        // (DEFAULT_WEB_SEARCH_OPTIONS.provider) server-side.
        // The two earlier Bing names older clients still send read as
        // 'bing' (normalizeWebSearchProvider); unknown values are rejected.
        provider: z.preprocess(
          (value) =>
            typeof value === 'string' && LEGACY_BING_PROVIDERS.includes(value)
              ? 'bing'
              : value,
          z
            .enum(
              WEB_SEARCH_PROVIDER_OPTIONS as [
                (typeof WEB_SEARCH_PROVIDER_OPTIONS)[number],
                ...typeof WEB_SEARCH_PROVIDER_OPTIONS,
              ],
            )
            .optional(),
        ),
        // Optional for the same reason; absent means on. Must be listed —
        // zod strips unknown keys, which would silently re-enable it.
        multiStep: z.boolean().optional(),
      })
      .optional(),
    // "Summarize from headlines" resend: the interim headlines the client
    // already received for THIS message, echoed back so the server merges
    // them as the search result instead of searching again (stateless
    // server — same echo pattern as mcpPlan). Bounded: display data only.
    // URLs are http(s)-only — they end up as clickable citations, so
    // javascript:/data: schemes must be rejected at the boundary.
    precomputedSearchResults: z
      .object({
        queries: z.array(z.string().max(500)).min(1).max(5),
        entries: z
          .array(
            z.object({
              title: z.string().max(500),
              url: z
                .string()
                .max(2000)
                .regex(/^https?:\/\//i, 'Must be an http(s) URL'),
              date: z.string().max(100),
              sourceName: z.string().max(200).optional(),
              sourceUrl: z
                .string()
                .max(2000)
                .regex(/^https?:\/\//i, 'Must be an http(s) URL')
                .optional(),
              snippet: z.string().max(1500).optional(),
            }),
          )
          .min(1)
          .max(MAX_SEARCH_RESULT_COUNT),
        kind: z.enum(['combined', 'multiStep']).optional(),
      })
      .optional(),
    interpreterMode: z.nativeEnum(InterpreterMode).optional(),
    // The one retry of a turn a content filter stopped: the filter labels
    // the server reported, written into the model's instructions.
    filterRetry: z
      .array(z.string().regex(FILTER_LABEL_PATTERN))
      .max(MAX_FILTER_LABELS)
      .optional(),
    // MCP turn plan echoed on approval resume (stateless server). Bounded
    // here; StandardChatService re-sanitizes before use.
    mcpPlan: z
      .object({
        steps: z
          .array(
            z.object({
              description: z.string().max(MAX_PLAN_STEP_DESCRIPTION_CHARS),
              tools: z.array(z.string().max(128)).max(MAX_PLAN_STEP_TOOLS),
              retried: z.boolean().optional(),
            }),
          )
          .max(MAX_PLAN_STEPS),
        currentStep: z
          .number()
          .int()
          .min(0)
          .max(MAX_PLAN_STEPS - 1),
      })
      .optional(),
    // Which region's hosted instance to chat with (cross-region routing).
    // Validated as a strict enum; the server additionally forces EU users to
    // EU in resolveChatRegion regardless of this value.
    hostedRegion: z.enum(['US', 'EU']).optional(),
    threadId: z.string().max(100, 'Thread ID too long').optional(),
    forcedAgentType: z.string().max(50, 'Agent type too long').optional(),
    tone: ToneSchema.optional(), // Full tone object from client
    streamingSpeed: StreamingSpeedSchema.optional(), // Smooth streaming speed configuration
    includeUserInfoInPrompt: z.boolean().optional(), // Include user info in system prompt
    // Whether the prompt may mention Microsoft 365 at all.
    m365Available: z.boolean().optional(),
    preferredName: z
      .string()
      .max(100, 'Preferred name too long (max 100 chars)')
      .optional(),
    userContext: z
      .string()
      .max(2000, 'User context too long (max 2,000 chars)')
      .optional(),
    displayNamePreference: z
      .enum(['firstName', 'lastName', 'fullName', 'custom', 'none'])
      .optional(),
    customDisplayName: z
      .string()
      .max(100, 'Custom display name too long (max 100 chars)')
      .optional(),
    // ARM resource path of the Foundry project for the agent being invoked.
    // Server validates against `isValidFoundryResourcePath` in the chat
    // middleware before using it as a cache key disambiguator or discovery
    // scope. RBAC is enforced by ARM via the user's own OBO token.
    agentSourcePath: z.string().max(512).optional(),
    // ARM resource path of the user-added custom model source for a `byom-*`
    // model. Same trust model as agentSourcePath: the server validates it
    // against `isValidFoundryResourcePath` and re-resolves the deployment
    // under the user's own OBO token — never used as routing config directly.
    modelSourcePath: z.string().max(512).optional(),
    // MCP tool-approval decisions for in-flight `mcp_approval_request` items
    // the agent surfaced. Each entry maps `approval_request_id` to a boolean
    // approve/deny. Capped at 16 to avoid pathological payloads — Foundry
    // typically emits one approval at a time.
    approvalResponses: z
      .array(
        z.object({
          approval_request_id: z.string().min(1).max(256),
          approve: z.boolean(),
        }),
      )
      .max(16)
      .optional(),
    // Native MCP tool loop (direct SDK paths). NOTE: authToken values must
    // never be logged or echoed in validation errors — Zod messages here
    // reference field paths only.
    mcpServers: z
      .array(
        z
          .object({
            id: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
            name: z.string().min(1).max(100),
            catalogKey: z.string().max(64).optional(),
            // Admin-connector entries (server-resolved + access-checked, like
            // catalogKey). Mirrors app/api/mcp/tools/route.ts.
            connectorId: z.string().max(64).optional(),
            // First-party builtin toolset marker (builtin-m365) — the server
            // constructs the synthetic entry itself; no url/token ride along.
            builtin: z.boolean().optional(),
            url: z
              .string()
              .max(2048)
              .refine(
                (value) => {
                  try {
                    return new URL(value).protocol === 'https:';
                  } catch {
                    return false;
                  }
                },
                { message: 'MCP server url must be https' },
              )
              .optional(),
            // Template instance: keys and field values only; the server
            // derives the URL (resolveTemplateInstance).
            template: mcpTemplateReferenceSchema.optional(),
            authToken: z.string().max(8192).optional(), // OAuth access tokens (JWTs) can exceed 4KB
          })
          .strict(),
      )
      .max(5)
      .optional(),
    // Tool calls from the previous round, echoed back with approvals so the
    // stateless server can reconstruct the transcript. Client-tamperable by
    // design (the user is the principal); still size-capped and re-parsed.
    mcpPendingToolCalls: z
      .array(
        z
          .object({
            id: z.string().min(1).max(256),
            serverId: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
            toolName: z.string().min(1).max(256),
            argumentsJson: z.string().max(20000),
            // Server-signed continuation proof (limits/continuationToken.ts);
            // verified, never trusted, by the limits middleware.
            continuationToken: z.string().max(4096).optional(),
          })
          .strict(),
      )
      .max(10)
      .optional(),
    // Client-supplied and therefore NOT what decides whether a round is
    // metered — that is the signed token above (see createLimitsMiddleware).
    mcpLoopRound: z.number().int().min(0).max(10).optional(),
    // Mail-screen override ids (fifth-pass hostile-mail hardening): message
    // ids the user explicitly revealed via the flagged-result UI control.
    // The M365 executor honors ONLY this payload field — never a tool
    // argument — so an injected email cannot self-unlock. Charset mirrors
    // graphApi's GRAPH_ID_REGEX (not imported: graphApi statically pulls
    // next-auth, which must stay out of this module graph).
    m365MailScreenOverrides: z
      .array(z.string().regex(/^[A-Za-z0-9!$_.,=-]{1,512}$/))
      .max(20)
      .optional(),
    // Shared mailbox addresses the user configured (Settings → Connections).
    // The mail tools only ever target addresses on this list.
    m365SharedMailboxes: z
      .array(z.string().email().max(320))
      .max(10)
      .optional(),
    isEditorOpen: z.boolean().optional(),
    activeFiles: z.array(ActiveFileSchema).max(50).optional(),
    activeFilesTokensUsed: z.number().int().min(0).optional(),
    autoInjectPinnedImages: z.boolean().optional(),
    extraction: ExtractionRequestSchema.optional(),
    // Best-effort summary of messages dropped by client-side context
    // windowing (conversation compaction) — rendered into the system prompt.
    conversationSummary: z
      .string()
      .max(8000, 'Conversation summary too long (max 8,000 chars)')
      .optional(),
    // Long-term user memory snippets (Memories feature) — rendered into the
    // system prompt.
    memories: z
      .array(z.string().max(600, 'Memory too long (max 600 chars)'))
      .max(60, 'Too many memories (max 60)')
      .optional(),
    // Explicit skill use (docs/SKILLS_DESIGN.md §5.1). Id charset mirrors
    // the Agent Skills name rules (SkillIdSchema); resolution against the
    // caller's visible catalog happens in SkillEnricher.
    // User preference (docs/SKILLS_DESIGN.md §5.1): false only REDUCES what
    // the turn receives, so it is safe to take from the client.
    skillsAuto: z.boolean().optional(),
    forcedSkillIds: z
      .array(SkillReferenceIdSchema)
      .max(3, 'Too many forced skills (max 3)')
      .optional(),
    pinnedSkillIds: z.array(SkillReferenceIdSchema).max(3).optional(),
    // Version pins for requested skills (docs/SKILLS_DESIGN.md §5.7): the
    // server only ever uses them to pick an OLDER stored version of a skill
    // the caller can already see, so they are safe to take from the client.
    skillVersions: z
      .record(SkillReferenceIdSchema, z.string().datetime())
      .refine((pins) => Object.keys(pins).length <= 3, {
        message: 'Too many skill version pins (max 3)',
      })
      .optional(),
    userSkills: UserSkillsRequestSchema.optional(),
  })
  .strict()
  .refine(
    (body) =>
      (body.pinnedSkillIds ?? []).every((id) =>
        body.forcedSkillIds?.includes(id),
      ),
    {
      message: 'Pinned skills must also be explicitly selected',
      path: ['pinnedSkillIds'],
    },
  ); // Reject unknown properties and inconsistent attribution

/**
 * InputValidator validates and sanitizes incoming chat requests.
 *
 * Security features:
 * - Validates all input against schemas
 * - Prevents oversized requests
 * - Sanitizes URLs
 * - Rejects malformed data
 * - Prevents injection attacks
 */
export class InputValidator {
  /**
   * Validates a chat request body.
   *
   * @param body - The raw request body
   * @returns The validated and typed ChatBody
   * @throws PipelineError if validation fails
   */
  public validateChatRequest(body: unknown): ChatBody & {
    searchMode?: SearchMode;
    webSearchOptions?: WebSearchOptions;
    precomputedSearchResults?: PrecomputedSearchResults;
    interpreterMode?: InterpreterMode;
    filterRetry?: string[];
    threadId?: string;
    forcedAgentType?: string;
    tone?: Tone;
    extraction?: ExtractionRequest;
  } {
    try {
      const result = ChatBodySchema.safeParse(body);

      if (!result.success) {
        const firstError = result.error.issues[0];
        const errorMessage = firstError
          ? `${firstError.path.join('.')}: ${firstError.message}`
          : 'Invalid request body';

        throw PipelineError.critical(
          ErrorCode.VALIDATION_FAILED,
          `Chat request validation failed: ${errorMessage}`,
          {
            validationErrors: result.error.issues,
          },
        );
      }

      // Cast to include key property (it's auto-generated in the actual request)
      return result.data as ChatBody & {
        searchMode?: SearchMode;
        webSearchOptions?: WebSearchOptions;
        precomputedSearchResults?: PrecomputedSearchResults;
        interpreterMode?: InterpreterMode;
        filterRetry?: string[];
        threadId?: string;
        forcedAgentType?: string;
        extraction?: ExtractionRequest;
      };
    } catch (error) {
      if (error instanceof PipelineError) {
        throw error;
      }

      throw PipelineError.critical(
        ErrorCode.VALIDATION_FAILED,
        'Failed to validate chat request',
        {
          originalError: error instanceof Error ? error.message : String(error),
        },
        error instanceof Error ? error : undefined,
      );
    }
  }

  /**
   * Validates that a file URL is from an allowed domain.
   * Prevents SSRF attacks.
   *
   * @param url - The file URL to validate
   * @returns true if valid, false otherwise
   */
  public isValidFileUrl(url: string): boolean {
    try {
      const parsedUrl = new URL(url);

      // Only allow blob URLs from Azure Blob Storage
      const allowedHosts = [
        '.blob.core.windows.net',
        'localhost', // For local development
      ];

      const isAllowed = allowedHosts.some((host) =>
        parsedUrl.hostname.endsWith(host),
      );

      if (!isAllowed) {
        console.warn(
          `[InputValidator] Rejected file URL from unauthorized host: ${parsedUrl.hostname}`,
        );
        return false;
      }

      return true;
    } catch {
      return false;
    }
  }

  /**
   * Sanitizes a string to prevent injection attacks.
   * Removes potentially dangerous characters.
   *
   * @param input - The string to sanitize
   * @param maxLength - Maximum allowed length
   * @returns Sanitized string
   */
  public sanitizeString(input: string, maxLength: number = 10000): string {
    // Trim and limit length
    let sanitized = input.trim().slice(0, maxLength);

    // Remove null bytes (potential injection vector)
    sanitized = sanitized.replace(/\0/g, '');

    return sanitized;
  }

  /**
   * Validates the total size of a request.
   * Prevents memory exhaustion attacks.
   *
   * Note: This limit is for the JSON request body only (messages + metadata).
   * Actual file/image/audio data is uploaded separately via /api/file/upload.
   * The chat endpoint only receives URLs.
   *
   * @param body - The request body
   * @param maxSize - Maximum allowed size in bytes (defaults to VALIDATION_LIMITS.REQUEST_BODY_MAX_BYTES)
   * @returns true if size is acceptable
   */
  public validateRequestSize(
    body: unknown,
    maxSize: number = VALIDATION_LIMITS.REQUEST_BODY_MAX_BYTES,
  ): boolean {
    try {
      const size = JSON.stringify(body).length;

      if (size > maxSize) {
        console.warn(
          `[InputValidator] Request size ${size} bytes exceeds maximum ${maxSize} bytes`,
        );
        return false;
      }

      return true;
    } catch {
      return false;
    }
  }

  /**
   * Validates file size before downloading.
   * Prevents OOM crashes from large files being loaded into memory.
   *
   * This validation happens BEFORE downloading the file from blob storage,
   * so we only fetch metadata (Content-Length) without downloading the actual content.
   *
   * @param fileUrl - The blob storage URL
   * @param user - User session for authentication
   * @param getFileSizeFn - Function to get file size (dependency injection for testing)
   * @param maxSize - Maximum allowed file size in bytes (defaults to VALIDATION_LIMITS.FILE_DOWNLOAD_MAX_BYTES)
   * @throws PipelineError.critical if file exceeds size limit
   */
  public async validateFileSize(
    fileUrl: string,
    user: Session['user'],
    getFileSizeFn: (url: string, user: Session['user']) => Promise<number>,
    maxSize: number = VALIDATION_LIMITS.FILE_DOWNLOAD_MAX_BYTES,
  ): Promise<void> {
    try {
      const fileSize = await getFileSizeFn(fileUrl, user);

      if (fileSize > maxSize) {
        const fileSizeMB = (fileSize / (1024 * 1024)).toFixed(2);
        const maxSizeMB = (maxSize / (1024 * 1024)).toFixed(2);

        throw PipelineError.critical(
          ErrorCode.VALIDATION_FAILED,
          `File size ${fileSizeMB}MB exceeds maximum allowed size of ${maxSizeMB}MB`,
          {
            fileUrl,
            fileSize,
            maxSize,
          },
        );
      }

      console.log(
        `[InputValidator] File size validation passed: ${(fileSize / (1024 * 1024)).toFixed(2)}MB`,
      );
    } catch (error) {
      if (error instanceof PipelineError) {
        throw error;
      }

      if (isBlobNotFoundError(error)) {
        throw expiredFilePipelineError(fileUrl, error);
      }

      throw PipelineError.critical(
        ErrorCode.VALIDATION_FAILED,
        'Failed to validate file size',
        {
          fileUrl,
          originalError: error instanceof Error ? error.message : String(error),
        },
        error instanceof Error ? error : undefined,
      );
    }
  }
}

/**
 * The blob backing a `file_url` is gone — uploads live in a container with a
 * lifecycle delete rule, so this normally means the file expired. Thrown with
 * a DISTINCT code (vs the generic VALIDATION_FAILED) and the offending
 * `fileUrl` in metadata so the client can flag the file in the Active Files
 * tray and strip the dead reference instead of failing every future turn.
 * The message is streamed to the user verbatim — keep it client-safe.
 */
export function expiredFilePipelineError(
  fileUrl: string,
  error: unknown,
): PipelineError {
  return PipelineError.critical(
    ErrorCode.FILE_NOT_FOUND,
    'An attached file is no longer available — uploaded files are stored for a limited time. Send your message without it, or upload the file again.',
    {
      fileUrl,
      originalError: error instanceof Error ? error.message : String(error),
    },
    error instanceof Error ? error : undefined,
  );
}
