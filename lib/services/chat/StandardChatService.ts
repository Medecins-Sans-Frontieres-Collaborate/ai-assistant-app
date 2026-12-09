import { Session } from 'next-auth';

import { ContextBudgetService } from '@/lib/services/contextBudget/ContextBudgetService';
import type { ToolBudgetReservation } from '@/lib/services/limits/toolBudget';
import type { M365BuiltinExecutor } from '@/lib/services/m365/tools/executor';
import { runAnthropicMcpToolLoop } from '@/lib/services/mcp/AnthropicMcpToolLoopService';
import { planMcpSteps } from '@/lib/services/mcp/McpPlannerService';
import { runMcpToolLoop } from '@/lib/services/mcp/McpToolLoopService';
import type { BuiltinExecutor } from '@/lib/services/mcp/builtinExecutor';
import { sanitizeMcpPlan } from '@/lib/services/mcp/mcpPlan';
import { appendMcpSystemContext } from '@/lib/services/mcp/mcpSystemContext';
import {
  MetricsService,
  getAzureMonitorLogger,
} from '@/lib/services/observability';
import {
  ToolCallTelemetry,
  recordTokenUsage,
  recordToolCall,
} from '@/lib/services/observability/tokenUsageRecorder';
import { SKILL_SERVER_ID } from '@/lib/services/skills/skillTools';

import { OPENAI_API_VERSION } from '@/lib/utils/app/const';
import {
  PendingTranscriptionInfo,
  TranscriptMetadata,
} from '@/lib/utils/app/metadata';
import { TokenUsageMetadata } from '@/lib/utils/app/metadata';
import { createAnthropicStreamProcessor } from '@/lib/utils/app/stream/anthropicStreamProcessor';
import { createResponsesStreamProcessor } from '@/lib/utils/app/stream/responsesStreamProcessor';
import {
  UsageContext,
  createAzureOpenAIStreamProcessor,
} from '@/lib/utils/app/stream/streamProcessor';
import { getMessagesToSend } from '@/lib/utils/server/chat/chat';
import {
  perfLog,
  sanitizeForLog,
} from '@/lib/utils/server/log/logSanitization';
import { getGlobalTiktoken } from '@/lib/utils/server/tiktoken/tiktokenCache';
import { resolveReasoningEffort } from '@/lib/utils/shared/chat/reasoningEffort';
import { resolveChatRegion } from '@/lib/utils/shared/modelRegion';
import { applyAdmissionCeiling } from '@/lib/utils/shared/modelThroughput';
import { UserRegion } from '@/lib/utils/shared/region';

import { RequestTelemetry } from '@/lib/types/logging';
import { ApprovalResponse, Message } from '@/types/chat';
import { ExtractionResponseFormat } from '@/types/extractionRecipe';
import { McpPendingToolCall, McpPlan } from '@/types/mcp';
import { OpenAIModel, supportsForcedToolChoice } from '@/types/openai';
import { Citation } from '@/types/rag';
import { Tone } from '@/types/tone';

import { ModelSelector, StreamingService, ToneService } from '../shared';
import {
  auxiliaryRegionForTurn,
  structuredFallbackForTurn,
} from './auxiliaryTurnRouting';
import {
  MAX_OVERFLOW_SHRINKS,
  shrinkChatHistoryForOverflow,
} from './contextOverflowRecovery';
import { INTERPRETER_UNAVAILABLE_NOTICE } from './enrichers/interpreterCapability';
import { AnthropicFoundryHandler } from './handlers/AnthropicFoundryHandler';
import { HandlerFactory } from './handlers/HandlerFactory';
import type { ModelHandler } from './handlers/ModelHandler';
import { ResponsesApiHandler } from './handlers/ResponsesApiHandler';
import {
  MODEL_RETRY_ACTIVITY_KEY,
  RetryNotice,
  WithModelRetryOptions,
  retryActivityParams,
  withModelRetry,
} from './modelRetry';
import { classifyProviderError } from './providerErrors';
import {
  STRUCTURED_DECISION_FALLBACK_TIMEOUT_MS,
  StructuredDecisionParams,
  StructuredDecisionProvider,
  StructuredDecisionResult,
  StructuredDecisionTarget,
  decisionToolInstruction,
  extractJsonObject,
  fallbackDecisionMaxTokens,
  schemaInstruction,
  toAnthropicMessages,
} from './routing/structuredDecisionFallback';
import {
  StreamContinuation,
  TRIM_CONTEXT_ACTIVITY_KEY,
  continuationNudge,
} from './streamContinuation';
import type {
  TextCompletionProvider,
  TextCompletionRequest,
  TextCompletionTarget,
} from './textCompletion';
import {
  CodeInterpreterInputFile,
  persistContainerFiles,
} from './tools/CodeInterpreterTool';

import { env } from '@/config/environment';
import { ResolvedMcpServer } from '@/config/mcpCatalog';
import { getFallbackModel, isDeploymentNotFoundError } from '@/config/models';
import { STREAMING_RESPONSE_HEADERS } from '@/lib/constants/streaming';
import { AnthropicFoundry } from '@anthropic-ai/foundry-sdk';
import type Anthropic from '@anthropic-ai/sdk';
import { TokenCredential, getBearerTokenProvider } from '@azure/identity';
import OpenAI, { AzureOpenAI } from 'openai';
import { performance } from 'perf_hooks';

/**
 * Streaming speed configuration for smooth text output.
 */
export interface StreamingSpeedConfig {
  charsPerBatch: number;
  delayMs: number;
}

/**
 * Per-request routing for a custom-source (byom) model: the user's own
 * Foundry account endpoint plus their own credential, both resolved and
 * allow-list-checked by the credential middleware.
 */
export interface CustomSourceRouting {
  /** Account data-plane base, e.g. https://{account}.services.ai.azure.com */
  endpoint: string;
  /** Per-user credential bound by the credential middleware. */
  credential: TokenCredential;
}

/**
 * Request parameters for standard chat.
 */
export interface StandardChatRequest {
  messages: Message[];
  model: OpenAIModel;
  user: Session['user'];
  systemPrompt: string;
  temperature?: number;
  stream?: boolean;
  reasoningEffort?: 'minimal' | 'low' | 'medium' | 'high';
  verbosity?: 'low' | 'medium' | 'high';
  /**
   * Aborted when the pipeline stage times out (issue #130). Passed to the
   * upstream create call so the model request is cancelled rather than
   * left running; once aborted, every fallback path below rethrows instead
   * of starting a fresh upstream call the caller will never consume.
   */
  signal?: AbortSignal;
  /**
   * Loader activity channel (ChatContext.emitActivity). Used for the
   * "retrying in N s" / "trimming history" notices that happen BEFORE the
   * model stream exists — once it does, the stream processors write their
   * own markers.
   */
  emitActivity?: (
    key: string,
    params?: Record<string, string>,
  ) => void | Promise<void>;
  botId?: string;
  /** Per-request agent + correlation telemetry (see ChatContext.telemetry). */
  telemetry?: RequestTelemetry;
  transcript?: TranscriptMetadata;
  citations?: Citation[]; // Web search citations to include in response
  tone?: Tone; // Full tone object from client
  pendingTranscriptions?: PendingTranscriptionInfo[]; // Async batch transcription jobs
  streamingSpeed?: StreamingSpeedConfig; // Smooth streaming speed configuration
  /** Requested hosting region (cross-region routing); EU users are forced to EU. */
  hostedRegion?: UserRegion;
  /**
   * Throughput each model call of this turn may plan with: the serving
   * deployment's TPM limit, split across the calls a native interpreter
   * turn makes (planningTokensPerMinute). Caps the planned window via
   * applyAdmissionCeiling; undefined = no cap.
   */
  planningTokensPerMinute?: number;
  /**
   * Native MCP tool loop inputs (already catalog-resolved + SSRF-guarded by
   * StandardChatHandler). Empty/absent = MCP inactive, zero behavior change.
   */
  mcpServers?: ResolvedMcpServer[];
  mcpPendingToolCalls?: McpPendingToolCall[];
  mcpLoopRound?: number;
  /**
   * In-process executor for `provenance: 'builtin'` entries in mcpServers
   * (the M365 toolset). Built by StandardChatHandler, request-bound — never
   * cached across requests.
   */
  builtinExecutor?: M365BuiltinExecutor;
  builtinExecutors?: Record<string, BuiltinExecutor>;
  /**
   * Admin-configured cap from `feature.mcp.roundsPerRequest` (docs/LIMITS.md),
   * resolved once in createLimitsMiddleware. Absent → the compiled default.
   */
  mcpMaxRounds?: number;
  /**
   * Daily budget hook for remote connector tool calls
   * (`feature.mcp.toolCallsPerDay`), bound to the request's resolved limits
   * by StandardChatHandler. Absent means unmetered. A reservation (not a
   * plain boolean) lets the loop give the unit back for a call that was
   * never sent.
   */
  mcpConsumeBudget?: (
    limitKey: string,
  ) => Promise<boolean | ToolBudgetReservation>;
  /**
   * Epoch milliseconds by which resumed connector tool calls should have
   * returned, leaving the model its own wait inside the stage timer (see
   * ToolLoopCoreOptions.toolExecutionDeadlineAt). Absent: no such bound.
   */
  mcpToolExecutionDeadlineAt?: number;
  /**
   * Models this caller is blocked from by admin usage limits
   * (docs/LIMITS.md). Excluded from the DeploymentNotFound fallback chain so
   * a per-user model restriction cannot be routed around.
   */
  blockedModelIds?: string[];
  /** Turn plan echoed by the client on approval resume (re-sanitized here). */
  mcpPlan?: McpPlan;
  approvalResponses?: ApprovalResponse[];
  /**
   * Custom-source (byom) routing. When present, the service builds a
   * per-request client set against this endpoint/credential instead of the
   * region singletons, DISABLES the DeploymentNotFound fallback chain (no
   * silent reroute to app-hosted models), and skips hostedRegion resolution
   * (the endpoint is explicit — the user's own resource).
   */
  customSource?: CustomSourceRouting;
  /**
   * Native code interpreter for the Responses path (Phase 2): attach the
   * `code_interpreter` tool in-turn instead of the enricher round-trip.
   * `inputFiles` are raw attachment bytes; `session` scopes generated-file
   * persistence to the user's blob storage. Never log this object.
   */
  nativeCodeInterpreter?: {
    forced: boolean;
    inputFiles: CodeInterpreterInputFile[];
    session: Session;
  };
}

/** Region-pinned clients supplied by the container (all optional — see ServiceContainer). */
export interface RegionClientResolver {
  (region: UserRegion): {
    azureOpenAIClient?: AzureOpenAI;
    openAIClient?: OpenAI;
    anthropicFoundryClient?: AnthropicFoundry;
  };
}

/**
 * Service responsible for handling standard (non-RAG, non-agent) chat completions.
 *
 * Handles:
 * - Model selection and validation
 * - Tone application
 * - Message preparation with token limits
 * - Provider-specific request execution (Azure OpenAI, DeepSeek, etc.)
 * - Streaming and non-streaming responses
 * - Logging
 *
 * Uses dependency injection for all dependencies.
 */
export class StandardChatService
  implements StructuredDecisionProvider, TextCompletionProvider
{
  private azureOpenAIClient: AzureOpenAI;
  private openAIClient: OpenAI;
  private anthropicFoundryClient: AnthropicFoundry | undefined;
  private modelSelector: ModelSelector;
  private toneService: ToneService;
  private streamingService: StreamingService;
  private getRegionClients: RegionClientResolver | undefined;

  constructor(
    azureOpenAIClient: AzureOpenAI,
    openAIClient: OpenAI,
    anthropicFoundryClient: AnthropicFoundry | undefined,
    modelSelector: ModelSelector,
    toneService: ToneService,
    streamingService: StreamingService,
    getRegionClients?: RegionClientResolver,
  ) {
    this.azureOpenAIClient = azureOpenAIClient;
    this.openAIClient = openAIClient;
    this.anthropicFoundryClient = anthropicFoundryClient;
    this.modelSelector = modelSelector;
    this.toneService = toneService;
    this.streamingService = streamingService;
    this.getRegionClients = getRegionClients;
  }

  /**
   * Picks the client set for this request's resolved region. `null` region
   * (no preference, non-EU user) or a missing region-specific client keeps
   * the injected default — per-SDK graceful fallback, chat never breaks on
   * missing regional configuration.
   */
  private resolveClients(region: UserRegion | null): {
    azureOpenAIClient: AzureOpenAI;
    openAIClient: OpenAI;
    anthropicFoundryClient: AnthropicFoundry | undefined;
  } {
    const regional =
      region && this.getRegionClients ? this.getRegionClients(region) : null;
    return {
      azureOpenAIClient: regional?.azureOpenAIClient ?? this.azureOpenAIClient,
      openAIClient: regional?.openAIClient ?? this.openAIClient,
      anthropicFoundryClient:
        regional?.anthropicFoundryClient ?? this.anthropicFoundryClient,
    };
  }

  /**
   * Residency guard: a region-pinned request must have that region's client
   * for the model's SDK. The unpinned default endpoints are never a
   * residency fallback.
   *
   * @throws When `region` is set and has no client for `config.sdk`.
   */
  private assertRegionalClient(
    config: OpenAIModel,
    region: UserRegion | null,
  ): void {
    if (!region) return;
    const regional = this.getRegionClients?.(region);
    const available =
      config.sdk === 'anthropic-foundry'
        ? regional?.anthropicFoundryClient
        : config.sdk === 'azure-openai'
          ? regional?.azureOpenAIClient
          : regional?.openAIClient;
    if (!available)
      throw new Error(
        `No ${region} endpoint configured for ${config.sdk ?? 'OpenAI-compatible'} inference. Unpinned default endpoints are not a residency fallback.`,
      );
  }

  /**
   * Makes one structured routing decision with the user's chat model, under
   * the same region resolution and residency guard as the chat answer
   * itself. Used only when the auxiliary model chain has failed (see
   * lib/services/chat/routing/structuredDecisionFallback.ts).
   *
   * Per SDK: Azure OpenAI is held to the JSON schema by the API; Anthropic
   * answers through a tool whose input schema is the decision schema (the
   * call is forced where the model accepts that, and asked for in the
   * prompt where it does not: `supportsForcedToolChoice`); other
   * OpenAI-compatible Foundry models get the schema in the system prompt
   * and their reply is parsed tolerantly. The caller validates.
   *
   * @param target - The chat model and the caller's residency.
   * @param params - The router's request (messages, json_schema, budget).
   * @param signal - Aborts the call (stage timeout, client disconnect).
   * @returns The JSON text, the answering model and its usage.
   * @throws When the region has no client for the model, the call fails,
   *         or the reply carries no JSON object.
   */
  async completeStructuredDecision(
    target: StructuredDecisionTarget,
    params: StructuredDecisionParams,
    signal?: AbortSignal,
  ): Promise<StructuredDecisionResult> {
    const { model } = target;
    const region = resolveChatRegion(target.userRegion, target.hostedRegion);
    this.assertRegionalClient(model, region);
    const clients = this.resolveClients(region);
    const deployment = model.deploymentName || model.id;
    const format =
      params.response_format?.type === 'json_schema'
        ? params.response_format.json_schema
        : undefined;
    const schema = (format?.schema ?? { type: 'object' }) as Record<
      string,
      unknown
    >;
    const maxTokens = fallbackDecisionMaxTokens(
      params.max_completion_tokens ?? params.max_tokens,
      model.tokenLimit,
    );
    const timeout = AbortSignal.timeout(
      STRUCTURED_DECISION_FALLBACK_TIMEOUT_MS,
    );
    const callSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;

    if (HandlerFactory.isAnthropicModel(model)) {
      const client = clients.anthropicFoundryClient;
      if (!client)
        throw new Error('No Anthropic Foundry client configured for decision');
      const toolName = format?.name ?? 'decision';
      const { system, messages } = toAnthropicMessages(params.messages);
      // Newer Claude models answer a forced call with a 400, so for them the
      // tool is offered under `auto` and the prompt asks for the call. `auto`
      // cannot guarantee one: a decision written as text is still accepted
      // below, and anything else fails this fallback as before.
      const isForced = supportsForcedToolChoice(model);
      const response = await client.messages.create(
        {
          model: deployment,
          max_tokens: maxTokens,
          system: isForced
            ? system
            : [system, decisionToolInstruction(toolName)]
                .filter(Boolean)
                .join('\n\n'),
          messages,
          tools: [
            {
              name: toolName,
              description: 'Record the decision.',
              input_schema: schema as Anthropic.Tool.InputSchema,
            },
          ],
          tool_choice: isForced
            ? { type: 'tool', name: toolName }
            : { type: 'auto', disable_parallel_tool_use: true },
        },
        { signal: callSignal },
      );
      const call = response.content.find(
        (block): block is Anthropic.ToolUseBlock =>
          block.type === 'tool_use' && block.name === toolName,
      );
      const text = call
        ? JSON.stringify(call.input)
        : extractJsonObject(
            response.content
              .filter(
                (block): block is Anthropic.TextBlock => block.type === 'text',
              )
              .map((block) => block.text)
              .join('\n'),
          );
      if (!text) throw new Error(`${model.id} returned no decision`);
      return {
        text,
        model,
        region,
        usage: {
          promptTokens: response.usage.input_tokens,
          completionTokens: response.usage.output_tokens,
          totalTokens:
            response.usage.input_tokens + response.usage.output_tokens,
        },
      };
    }

    // Azure OpenAI takes the OpenAI-native fields. Third-party serving
    // containers on the Foundry OpenAI-compatible endpoint validate the
    // body strictly (Pydantic extra="forbid"): Mistral-Large-3 422s on
    // `max_completion_tokens` (observed 2026-11-07), so they get only the
    // classic chat-completions fields.
    const schemaHeld = model.sdk === 'azure-openai';
    const effort = schemaHeld
      ? resolveReasoningEffort(model, 'low')
      : undefined;
    const client = schemaHeld
      ? clients.azureOpenAIClient
      : clients.openAIClient;
    const response = await client.chat.completions.create(
      schemaHeld
        ? {
            model: deployment,
            messages: params.messages,
            max_completion_tokens: maxTokens,
            response_format: params.response_format,
            ...(effort ? { reasoning_effort: effort } : {}),
          }
        : {
            model: deployment,
            messages: [
              ...params.messages,
              { role: 'system', content: schemaInstruction(schema) },
            ],
            max_tokens: maxTokens,
          },
      { signal: callSignal },
    );
    const text = extractJsonObject(response.choices[0]?.message.content);
    if (!text) throw new Error(`${model.id} returned no JSON decision`);
    return {
      text,
      model,
      region,
      usage: response.usage
        ? {
            promptTokens: response.usage.prompt_tokens,
            completionTokens: response.usage.completion_tokens,
            totalTokens: response.usage.total_tokens,
          }
        : undefined,
    };
  }

  /**
   * Runs one plain-text, non-streaming completion on a chat model, under the
   * same routing as the chat answer: custom-source models on the user's own
   * account and credential, everything else on the resolved region's clients
   * behind the residency guard. Used by pipeline stages that need a model
   * call of their own (the large-document summarizer).
   *
   * Per SDK: Anthropic models take the Messages API; Azure OpenAI takes the
   * OpenAI-native fields; other OpenAI-compatible Foundry models get only
   * the classic chat-completions fields, since their serving containers
   * reject unknown keys (Mistral-Large-3 422s on `max_completion_tokens`).
   *
   * @param target - The chat model and the caller's residency / custom source.
   * @param request - System and user prompt, output budget, temperature.
   * @param signal - Aborts the call.
   * @returns The reply text, trimmed (may be empty).
   * @throws When the region has no client for the model's SDK, or the call fails.
   */
  async completeText(
    target: TextCompletionTarget,
    request: TextCompletionRequest,
    signal?: AbortSignal,
  ): Promise<string> {
    const { model, customSource } = target;
    let clients: ReturnType<StandardChatService['resolveClients']>;
    if (customSource) {
      clients = await this.buildCustomSourceClients(customSource);
    } else {
      const region = resolveChatRegion(target.userRegion, target.hostedRegion);
      this.assertRegionalClient(model, region);
      clients = this.resolveClients(region);
    }
    const deployment = model.deploymentName || model.id;
    const temperature =
      model.supportsTemperature === false ? undefined : request.temperature;
    const temperatureField = temperature === undefined ? {} : { temperature };
    const reasoningEffort = resolveReasoningEffort(
      model,
      request.reasoningEffort,
    );

    if (HandlerFactory.isAnthropicModel(model)) {
      const client = clients.anthropicFoundryClient;
      if (!client)
        throw new Error(
          `No Anthropic Foundry client configured for ${model.id}`,
        );
      const response = await client.messages.create(
        {
          model: deployment,
          max_tokens: request.maxTokens,
          system: request.systemPrompt,
          messages: [{ role: 'user', content: request.userPrompt }],
          ...temperatureField,
        },
        { signal },
      );
      return response.content
        .map((block) => (block.type === 'text' ? block.text : ''))
        .join('')
        .trim();
    }

    const messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [
      { role: 'system', content: request.systemPrompt },
      { role: 'user', content: request.userPrompt },
    ];
    const response =
      model.sdk === 'azure-openai'
        ? await clients.azureOpenAIClient.chat.completions.create(
            {
              model: deployment,
              messages,
              max_completion_tokens: request.maxTokens,
              ...temperatureField,
              ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
              ...(request.user?.id ? { user: request.user.id } : {}),
            },
            { signal },
          )
        : await clients.openAIClient.chat.completions.create(
            {
              model: deployment,
              messages,
              max_tokens: request.maxTokens,
              ...temperatureField,
            },
            { signal },
          );
    return response.choices[0]?.message?.content?.trim() ?? '';
  }

  /**
   * Builds a one-off client set for a custom-source (byom) request. All three
   * SDK paths authenticate with the USER's credential against the USER's own
   * account — the app's default/region clients are never touched, so a byom
   * request can't silently execute against an app-hosted deployment.
   *
   * The OpenAI-compatible client has no token-provider hook, so a bearer is
   * fetched up front (best effort — an auth failure surfaces to the user).
   */
  private async buildCustomSourceClients(source: CustomSourceRouting): Promise<{
    azureOpenAIClient: AzureOpenAI;
    openAIClient: OpenAI;
    anthropicFoundryClient: AnthropicFoundry;
  }> {
    const tokenProvider = getBearerTokenProvider(
      source.credential,
      'https://cognitiveservices.azure.com/.default',
    );
    const bearer = await tokenProvider();
    return {
      // The Azure OpenAI SDK targets the Cognitive Services alias of the
      // same account (Foundry accounts expose both hostnames).
      azureOpenAIClient: new AzureOpenAI({
        baseURL: '',
        endpoint: source.endpoint.replace(
          '.services.ai.azure.com',
          '.cognitiveservices.azure.com',
        ),
        azureADTokenProvider: tokenProvider,
        apiVersion: OPENAI_API_VERSION,
      }),
      openAIClient: new OpenAI({
        baseURL: `${source.endpoint}/openai/v1/`,
        apiKey: bearer,
      }),
      anthropicFoundryClient: new AnthropicFoundry({
        azureADTokenProvider: async () => tokenProvider(),
        baseURL: `${source.endpoint}/anthropic`,
      }),
    };
  }

  /**
   * The authoritative server-side sink for one request's real token usage:
   * computes the emissions estimate and fire-and-forgets the TokenUsage log
   * event + OTel counters. Never throws (a telemetry failure must not break
   * chat) and never delays the response path.
   */
  /**
   * Retry options for one model call: every wait is announced on the
   * loader (so the user sees "retrying" instead of a frozen spinner), logged
   * with the provider error kind, and counted.
   */
  private retryOptions(
    request: Pick<StandardChatRequest, 'signal' | 'emitActivity'>,
    modelId: string,
  ): WithModelRetryOptions {
    return {
      signal: request.signal,
      onRetry: (notice: RetryNotice) => {
        console.warn(
          `[StandardChatService] ${sanitizeForLog(modelId)}: model call failed (${notice.error.kind}${notice.error.status ? ` ${notice.error.status}` : ''}); retrying in ${notice.delayMs} ms (attempt ${notice.attempt})`,
        );
        MetricsService.recordModelRecovery('retry', notice.error.kind);
        void request.emitActivity?.(
          MODEL_RETRY_ACTIVITY_KEY,
          retryActivityParams(notice),
        );
      },
      onGiveUp: (decision) => {
        console.warn(
          `[StandardChatService] ${sanitizeForLog(modelId)}: giving up after ${decision.error.kind} (${decision.reason})`,
        );
        MetricsService.recordModelRecovery('give_up', decision.error.kind);
      },
    };
  }

  /**
   * Context-overflow recovery shared by every path: when the provider says
   * the prompt is too long, drop the oldest half of the droppable history
   * and let the caller rebuild its request. Returns null once the budget of
   * shrinks is spent or nothing more can be dropped — the overflow then
   * surfaces to the user with its own message.
   */
  private shrinkForOverflow(
    error: unknown,
    messages: Message[],
    shrinksSoFar: number,
    request: Pick<StandardChatRequest, 'emitActivity'>,
    modelId: string,
  ): Message[] | null {
    if (shrinksSoFar >= MAX_OVERFLOW_SHRINKS) return null;
    if (classifyProviderError(error).kind !== 'context_overflow') return null;
    const shrunk = shrinkChatHistoryForOverflow(messages);
    if (!shrunk) return null;
    console.warn(
      `[StandardChatService] ${sanitizeForLog(modelId)}: provider rejected the prompt as too long; retrying with ${shrunk.length} of ${messages.length} messages`,
    );
    MetricsService.recordModelRecovery('trim', 'context_overflow');
    void request.emitActivity?.(TRIM_CONTEXT_ACTIVITY_KEY);
    return shrunk;
  }

  private recordUsage(
    usage: TokenUsageMetadata,
    servedConfig: OpenAIModel,
    user: Session['user'],
    streamed: boolean,
    telemetry?: RequestTelemetry,
  ): void {
    recordTokenUsage(usage, servedConfig, user, streamed, telemetry);
  }

  private recordToolCall(
    info: ToolCallTelemetry,
    modelConfig: OpenAIModel,
    user: Session['user'],
    telemetry?: RequestTelemetry,
  ): void {
    recordToolCall(info, modelConfig.id, user, telemetry);
  }

  /**
   * Handles a structured-data-extraction request. Bypasses the streaming /
   * tone / token-budget machinery in `handleChat` — extraction is always a
   * single non-streaming call (v1 doesn't stream partial JSON) and the
   * system prompt was already composed upstream by `ExtractionEnricher`.
   *
   * Strict mode passes `response_format: { type: 'json_schema', json_schema: { name, strict, schema } }`.
   * Auto mode (no schema, just a propose-your-own-structure prompt) uses
   * `response_format: { type: 'json_object' }` instead.
   *
   * @returns Parsed JSON object emitted by the model (untyped — caller maps
   *          it to `ExtractionDataset[]` using the recipe metadata).
   */
  public async handleExtraction(request: {
    messages: Message[];
    model: OpenAIModel;
    user: Session['user'];
    systemPrompt: string;
    responseFormat: ExtractionResponseFormat;
  }): Promise<{ parsed: Record<string, unknown>; raw: string }> {
    const { modelId, modelConfig } = this.modelSelector.selectModel(
      request.model,
      request.messages,
    );

    console.log(
      `[StandardChatService] Extraction call: model=${sanitizeForLog(modelId)} strict=${request.responseFormat.strict} keys=${Object.keys(
        (
          request.responseFormat.schema as {
            properties?: Record<string, unknown>;
          }
        )?.properties ?? {},
      ).join(',')}`,
    );

    const apiMessages = [
      { role: 'system' as const, content: request.systemPrompt },
      ...request.messages.map((m) => ({
        role: m.role as 'user' | 'assistant' | 'system',
        content:
          typeof m.content === 'string'
            ? m.content
            : Array.isArray(m.content)
              ? m.content
                  .filter((c) => c.type === 'text')
                  .map((c) => (c as { text: string }).text)
                  .join('\n\n')
              : '',
      })),
    ];

    const responseFormat = request.responseFormat.strict
      ? ({
          type: 'json_schema',
          json_schema: {
            name: request.responseFormat.name,
            strict: true,
            schema: request.responseFormat.schema,
          },
        } as const)
      : ({ type: 'json_object' } as const);

    const response = await this.openAIClient.chat.completions.create({
      model: modelConfig.id,
      messages: apiMessages,
      response_format: responseFormat,
    });

    const raw = response.choices[0]?.message?.content ?? '{}';
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      console.error(
        '[StandardChatService] Extraction JSON parse failed:',
        err,
        'raw:',
        sanitizeForLog(raw.slice(0, 500)),
      );
      throw new Error('Failed to parse structured extraction output as JSON');
    }

    return { parsed, raw };
  }

  /**
   * Handles a standard chat request.
   *
   * @param request - The chat request parameters
   * @returns Response with streaming or JSON content
   */
  public async handleChat(request: StandardChatRequest): Promise<Response> {
    const startTime = Date.now();
    const perfStart = performance.now();

    // Select appropriate model (may upgrade for images, validate, etc.)
    const perfModelStart = performance.now();
    const selected = this.modelSelector.selectModel(
      request.model,
      request.messages,
    );
    const { modelId } = selected;
    // Plan within the serving deployment's admission ceiling: the catalog
    // window can exceed what a small deployment admits per request, and an
    // over-ceiling request is 429'd on every retry. The TPM was measured for
    // the REQUESTED deployment, so a selector swap (vision upgrade) skips it.
    const modelConfig =
      modelId === request.model.id
        ? applyAdmissionCeiling(
            selected.modelConfig,
            request.planningTokensPerMinute,
          )
        : selected.modelConfig;
    if (modelConfig.maxLength < selected.modelConfig.maxLength) {
      console.log(
        `[StandardChatService] ${sanitizeForLog(modelId)}: window capped ${selected.modelConfig.maxLength} -> ${modelConfig.maxLength} tokens by deployment throughput (${request.planningTokensPerMinute} TPM per model call)`,
      );
    }
    perfLog(
      'StandardChatService.selectModel',
      perfModelStart,
      `→ ${sanitizeForLog(modelId)}`,
    );

    // Apply tone to system prompt if specified
    const perfToneStart = performance.now();
    const enhancedPrompt = this.toneService.applyTone(
      request.tone,
      request.systemPrompt,
    );
    perfLog('StandardChatService.applyTone', perfToneStart);
    if (request.tone) {
      console.log('[StandardChatService] Applied tone:', request.tone.name);
      console.log(
        '[StandardChatService] Enhanced prompt length:',
        enhancedPrompt.length,
        'Original:',
        request.systemPrompt.length,
      );
    }

    // Determine streaming and temperature based on model
    const { stream, temperature } = this.streamingService.getStreamConfig(
      modelId,
      request.stream ?? true,
      request.temperature,
      modelConfig,
    );

    // Trim the history to the model's budget (admin-configurable; see
    // lib/services/contextBudget/types.ts). Use cached Tiktoken instance
    // for better performance.
    const perfMsgStart = performance.now();
    const encoding = await getGlobalTiktoken();
    const promptTokens = encoding.encode(enhancedPrompt);
    const budgets = ContextBudgetService.getInstance();
    await budgets.ensureFresh();
    const budget = budgets.getBudget(modelConfig);
    let messagesToSend = await getMessagesToSend(
      request.messages,
      encoding,
      promptTokens.length,
      budget.tokens,
      request.user,
      {
        minRecentMessages: budget.minRecentMessages,
        windowTokens: budget.windowTokens,
      },
    );
    perfLog(
      'StandardChatService.prepareMessages',
      perfMsgStart,
      `(${messagesToSend.length} messages)`,
    );
    if (messagesToSend.length < request.messages.length) {
      // The one line that makes a "the model forgot what we said" report
      // diagnosable: how much of the conversation actually reached it.
      console.log(
        `[context] ${sanitizeForLog(modelConfig.id)}: sending ${messagesToSend.length} of ${request.messages.length} messages ` +
          `(history budget ${budget.tokens} tokens incl. ${promptTokens.length} prompt tokens; window ${budget.windowTokens})`,
      );
    }
    // Don't free() - encoding is shared across requests

    // Resolve which region's clients to use (cross-region routing). EU users
    // are always forced to EU inside resolveChatRegion, whatever the client
    // sent; null keeps the default clients (pre-cross-region behavior).
    // Custom-source (byom) requests skip region resolution entirely — the
    // endpoint is explicit (the user's own resource) — and get a per-request
    // client set bound to the user's own credential.
    const customSource = request.customSource;
    const chatRegion = customSource
      ? null
      : resolveChatRegion(
          request.user?.region as UserRegion | undefined,
          request.hostedRegion,
        );
    const clients = customSource
      ? await this.buildCustomSourceClients(customSource)
      : this.resolveClients(chatRegion);
    const requireRegionalClient = (config: OpenAIModel) => {
      if (customSource) return;
      this.assertRegionalClient(config, chatRegion);
    };
    requireRegionalClient(modelConfig);
    if (customSource) {
      console.log(
        `[StandardChatService] Routing chat to custom-source endpoint: ${customSource.endpoint}`,
      );
    } else if (chatRegion) {
      console.log(
        `[StandardChatService] Routing chat to ${chatRegion} region endpoints`,
      );
    }

    // Claude + MCP: native Anthropic tool loop (streaming, tools-capable
    // models only — the same gate the OpenAI-family branch below applies).
    // Non-stream or non-supportsTools Claude falls through to the plain
    // Anthropic path with MCP silently ignored.
    // Turn-planning inputs for MCP loops: the last user message's text (for
    // the planner) and the client-echoed plan (approval resume), defensively
    // re-sanitized — it round-trips through the browser.
    const mcpUserMessageText = this.lastUserMessageText(messagesToSend);
    const mcpExistingPlan = request.mcpPlan
      ? (sanitizeMcpPlan(request.mcpPlan) ?? undefined)
      : undefined;
    // Planning is a helper-model call: the residency-routed auxiliary chain,
    // then this turn's chat model (app-hosted models only).
    const mcpPlanner = (
      userMessage: string,
      serversWithTools: Parameters<typeof planMcpSteps>[1],
    ) =>
      planMcpSteps(userMessage, serversWithTools, {
        region: auxiliaryRegionForTurn(request),
        fallback: structuredFallbackForTurn(
          {
            model: customSource ? undefined : modelConfig,
            user: request.user,
            hostedRegion: request.hostedRegion,
          },
          this,
        ),
        onUsage: (usage, model) =>
          recordTokenUsage(
            usage,
            model,
            request.user,
            false,
            request.telemetry,
          ),
        signal: request.signal,
      });

    if (
      HandlerFactory.isAnthropicModel(modelConfig) &&
      request.mcpServers?.length &&
      stream &&
      modelConfig.supportsTools
    ) {
      return this.handleAnthropicMcpChat(
        messagesToSend,
        modelConfig,
        // Tell the model its connectors are real and how the tool loop
        // behaves (approval pauses, denials, round budget).
        appendMcpSystemContext(enhancedPrompt, request.mcpServers),
        temperature,
        request,
        clients.anthropicFoundryClient,
        chatRegion,
        {
          planner: request.mcpServers?.some(
            (server) => server.id !== SKILL_SERVER_ID,
          )
            ? mcpPlanner
            : undefined,
          existingPlan: mcpExistingPlan,
          userMessageText: mcpUserMessageText,
        },
      );
    }

    // Check if this is an Anthropic model (different API)
    if (HandlerFactory.isAnthropicModel(modelConfig)) {
      return this.handleAnthropicChat(
        messagesToSend,
        modelConfig,
        enhancedPrompt,
        temperature,
        stream,
        request.user,
        request.transcript,
        request.citations,
        clients.anthropicFoundryClient,
        chatRegion,
        request.telemetry,
        request.reasoningEffort,
        request.signal,
        request,
      );
    }

    // Native MCP tool loop — only when the request carries resolved servers,
    // we're streaming, and the model does tool calling. Everything else
    // (non-stream, unsupported model like DeepSeek R1) silently ignores MCP
    // and takes the plain path below. Note: MCP turns deliberately opt out
    // of the DeploymentNotFound fallback chain (v1 simplification) — a
    // missing deployment surfaces as an error instead of falling back.
    if (request.mcpServers?.length && stream && modelConfig.supportsTools) {
      const handler = HandlerFactory.getHandler(
        modelConfig,
        clients.azureOpenAIClient,
        clients.openAIClient,
      );
      const preparedMessages = handler.prepareMessages(
        messagesToSend,
        // Tell the model its connectors are real and how the tool loop
        // behaves (approval pauses, denials, round budget).
        appendMcpSystemContext(enhancedPrompt, request.mcpServers),
        modelConfig,
      );
      const mcpEffort = modelConfig.supportsReasoningEffort
        ? request.reasoningEffort
        : undefined;
      console.log(
        `[StandardChatService] MCP tool loop active (${request.mcpServers.length} servers, round ${request.mcpLoopRound ?? 0}) for ${sanitizeForLog(modelConfig.id)}`,
      );
      return runMcpToolLoop({
        handler,
        preparedMessages,
        buildParams: (msgs) =>
          handler.buildRequestParams(
            handler.getModelIdForRequest(modelConfig.id, modelConfig),
            msgs,
            temperature,
            request.user,
            true,
            modelConfig,
            request.reasoningEffort,
            request.verbosity,
          ) as OpenAI.Chat.Completions.ChatCompletionCreateParamsStreaming,
        servers: request.mcpServers,
        builtinExecutor: request.builtinExecutor,
        builtinExecutors: request.builtinExecutors,
        signal: request.signal,
        pendingToolCalls: request.mcpPendingToolCalls,
        approvalResponses: request.approvalResponses,
        loopRound: request.mcpLoopRound ?? 0,
        maxRounds: request.mcpMaxRounds,
        consumeBudget: request.mcpConsumeBudget,
        toolExecutionDeadlineAt: request.mcpToolExecutionDeadlineAt,
        userId: request.user?.id ?? request.user?.mail ?? 'unknown',
        citations: request.citations,
        planner: request.mcpServers.some(
          (server) => server.id !== SKILL_SERVER_ID,
        )
          ? mcpPlanner
          : undefined,
        existingPlan: mcpExistingPlan,
        userMessageText: mcpUserMessageText,
        onToolCall: (info) =>
          this.recordToolCall(
            info,
            modelConfig,
            request.user,
            request.telemetry,
          ),
        usage: {
          modelId: modelConfig.id,
          region: chatRegion,
          reasoningEffort: mcpEffort,
          onUsage: (usage) =>
            this.recordUsage(
              usage,
              modelConfig,
              request.user,
              true,
              request.telemetry,
            ),
        },
      });
    }

    // Responses API path — flagged azure-openai models (GPT reasoning
    // family). Exposes reasoning summaries as visible thinking, which
    // chat.completions never returns. Custom-source (byom) requests stay on
    // chat.completions (their per-request clients aren't validated for the
    // Responses surface). Failures before the stream starts degrade to the
    // chat.completions path below — the flag is a preference, never a wall.
    if (
      modelConfig.supportsResponsesApi &&
      modelConfig.sdk === 'azure-openai' &&
      !customSource
    ) {
      // A missing deployment (catalog model not deployed on this endpoint)
      // must not silently cost the turn its native code interpreter: retry
      // the RESPONSES path on the fallback chain so the sandbox tool
      // survives the model switch. Only when no Responses-capable fallback
      // remains does the turn degrade to chat.completions below.
      let responsesConfig: OpenAIModel = modelConfig;
      const responsesAttempted: string[] = [];
      for (;;) {
        responsesAttempted.push(responsesConfig.id);
        try {
          return await this.handleResponsesApiChat(
            messagesToSend,
            responsesConfig,
            enhancedPrompt,
            temperature,
            stream,
            request,
            clients.azureOpenAIClient ?? this.azureOpenAIClient,
            chatRegion,
          );
        } catch (error) {
          // The stage timed out and cancelled this call: the caller has
          // already reported the failure, so a fresh chat.completions call
          // here would only burn tokens on an answer nobody reads.
          if (request.signal?.aborted) throw error;
          const message =
            error instanceof Error ? error.message : String(error);
          if (isDeploymentNotFoundError(error)) {
            const fallback = getFallbackModel(
              responsesAttempted,
              request.blockedModelIds,
            );
            if (
              fallback?.supportsResponsesApi &&
              fallback.sdk === 'azure-openai'
            ) {
              console.warn(
                `[StandardChatService] Responses deployment for ${sanitizeForLog(responsesConfig.id)} not found; retrying Responses path on ${sanitizeForLog(fallback.id)}.`,
              );
              responsesConfig = fallback;
              continue;
            }
          }
          console.warn(
            `[StandardChatService] Responses API failed for ${sanitizeForLog(responsesConfig.id)}; falling back to chat.completions:`,
            message,
          );
          break;
        }
      }
    }

    // A turn that staged the native interpreter but degraded to
    // chat.completions has NO execution tool — while the system prompt's
    // interpreter section still advertises file generation. Withdraw the
    // claim explicitly, or the model narrates having "created" files it
    // cannot possibly produce.
    const effectiveSystemPrompt = request.nativeCodeInterpreter
      ? `${enhancedPrompt}\n\n${INTERPRETER_UNAVAILABLE_NOTICE}`
      : enhancedPrompt;

    // Select a handler (OpenAI-compatible) and execute. If the model's
    // deployment is missing in the endpoint this request was routed to
    // (DeploymentNotFound — e.g. a region with a half-applied infra change),
    // fall back through the configured chain instead of hard-failing. The
    // fallback chain is OpenAI-compatible only, so the same handler-selection
    // logic applies to each attempt.
    const attemptedModelIds: string[] = [];
    let activeConfig: OpenAIModel = modelConfig;
    let overflowShrinks = 0;
    let response:
      | OpenAI.Chat.Completions.ChatCompletion
      | AsyncIterable<OpenAI.Chat.Completions.ChatCompletionChunk>;
    // The handler + prepared transcript that produced `response`, kept for
    // the stream's continuation hook (resume after an interruption or an
    // output-limit finish on the SAME model).
    let servedHandler!: ModelHandler;
    let servedMessages!: OpenAI.Chat.Completions.ChatCompletionMessageParam[];

    for (;;) {
      requireRegionalClient(activeConfig);
      if (!attemptedModelIds.includes(activeConfig.id))
        attemptedModelIds.push(activeConfig.id);

      const handler = HandlerFactory.getHandler(
        activeConfig,
        clients.azureOpenAIClient,
        clients.openAIClient,
      );

      console.log(
        `[StandardChatService] Using ${HandlerFactory.getHandlerName(activeConfig)} for model: ${sanitizeForLog(activeConfig.id)}`,
      );

      // Prepare messages + params using handler-specific logic
      const preparedMessages = handler.prepareMessages(
        messagesToSend,
        effectiveSystemPrompt,
        activeConfig,
      );
      const requestParams = handler.buildRequestParams(
        handler.getModelIdForRequest(activeConfig.id, activeConfig),
        preparedMessages,
        temperature,
        request.user,
        stream,
        activeConfig,
        request.reasoningEffort,
        request.verbosity,
      );

      // Execute request. Rate limits, 5xx and connection failures are
      // retried in place with backoff (modelRetry.ts) — the loader shows
      // each wait — before any fallback-model logic runs.
      const perfExecStart = performance.now();
      try {
        response = await withModelRetry(
          () => handler.executeRequest(requestParams, stream, request.signal),
          this.retryOptions(request, activeConfig.id),
        );
        servedHandler = handler;
        servedMessages = preparedMessages;
        perfLog('StandardChatService.executeRequest', perfExecStart);
        break;
      } catch (error) {
        if (request.signal?.aborted) throw error;
        // Prompt too long for the model: drop old history and try again
        // (bounded) before surfacing the overflow.
        const shrunk = this.shrinkForOverflow(
          error,
          messagesToSend,
          overflowShrinks,
          request,
          activeConfig.id,
        );
        if (shrunk) {
          overflowShrinks += 1;
          messagesToSend = shrunk;
          continue;
        }
        // Custom-source requests never fall back: a missing deployment on the
        // user's own account must surface, not silently reroute to app models.
        if (customSource || !isDeploymentNotFoundError(error)) throw error;

        const fallback = getFallbackModel(
          attemptedModelIds,
          request.blockedModelIds,
        );
        if (!fallback) {
          console.error(
            `[StandardChatService] Deployment for ${sanitizeForLog(activeConfig.id)} not found and fallback chain exhausted; surfacing error.`,
          );
          throw error;
        }
        console.warn(
          `[StandardChatService] Deployment for ${sanitizeForLog(activeConfig.id)} not found in region; falling back to ${sanitizeForLog(fallback.id)}.`,
        );
        activeConfig = fallback;
      }
    }

    // Usage attribution context: MUST reference activeConfig (the model the
    // fallback chain actually served), the resolved region, and the effort
    // that was actually applied.
    const servedConfig = activeConfig;
    const appliedEffort = servedConfig.supportsReasoningEffort
      ? request.reasoningEffort
      : undefined;
    const usageContext: UsageContext = {
      modelId: servedConfig.id,
      region: chatRegion,
      reasoningEffort: appliedEffort,
      onUsage: (usage) =>
        this.recordUsage(
          usage,
          servedConfig,
          request.user,
          true,
          request.telemetry,
        ),
    };

    // Return appropriate response format
    if (stream) {
      // Mid-answer recovery: after an interruption or an output-limit
      // finish, re-ask the SAME model with the partial answer and a
      // "continue" nudge appended, so the text the client already has is
      // kept (and no tool re-runs on a fallback model).
      const continuation: StreamContinuation<OpenAI.Chat.Completions.ChatCompletionChunk> =
        {
          resume: async (partialText, reason) => {
            const continued: OpenAI.Chat.Completions.ChatCompletionMessageParam[] =
              partialText.trim()
                ? [
                    ...servedMessages,
                    { role: 'assistant', content: partialText },
                    { role: 'user', content: continuationNudge(reason) },
                  ]
                : servedMessages;
            const params = servedHandler.buildRequestParams(
              servedHandler.getModelIdForRequest(servedConfig.id, servedConfig),
              continued,
              temperature,
              request.user,
              true,
              servedConfig,
              request.reasoningEffort,
              request.verbosity,
            );
            MetricsService.recordModelRecovery(
              reason === 'length' ? 'continue' : 'resume',
              reason === 'length' ? 'output_limit' : 'incomplete_stream',
            );
            return (await withModelRetry(
              () => servedHandler.executeRequest(params, true, request.signal),
              this.retryOptions(request, servedConfig.id),
            )) as AsyncIterable<OpenAI.Chat.Completions.ChatCompletionChunk>;
          },
        };
      const processedStream = createAzureOpenAIStreamProcessor(
        response as AsyncIterable<OpenAI.Chat.Completions.ChatCompletionChunk>,
        undefined, // ragService
        undefined, // stopConversationRef
        request.transcript, // transcript metadata
        request.citations, // web search citations
        request.pendingTranscriptions, // async batch transcription jobs
        usageContext,
        { continuation },
      );

      perfLog('StandardChatService.handleChat total', perfStart, '(stream)');
      return new Response(processedStream, {
        headers: STREAMING_RESPONSE_HEADERS,
      });
    } else {
      const completion = response as OpenAI.Chat.Completions.ChatCompletion;

      // Non-streaming completions carry usage on the object directly.
      let usage: TokenUsageMetadata | undefined;
      if (completion.usage) {
        usage = {
          promptTokens: completion.usage.prompt_tokens ?? 0,
          completionTokens: completion.usage.completion_tokens ?? 0,
          totalTokens: completion.usage.total_tokens ?? 0,
          modelId: servedConfig.id,
          region: chatRegion,
          reasoningEffort: appliedEffort,
        };
        this.recordUsage(
          usage,
          servedConfig,
          request.user,
          false,
          request.telemetry,
        );
      }

      perfLog(
        'StandardChatService.handleChat total',
        perfStart,
        '(non-stream)',
      );
      return new Response(
        JSON.stringify({
          text: completion.choices[0]?.message?.content,
          ...(usage ? { usage } : {}),
        }),
        { headers: { 'Content-Type': 'application/json' } },
      );
    }
  }

  /**
   * Plain chat over the Azure OpenAI Responses API (flagged models).
   * Reasoning summaries stream live as inline <think> text; usage and
   * citations ride the same terminal metadata block as chat.completions.
   * Throws on pre-stream failures so the caller can degrade to the
   * chat.completions path.
   */
  private async handleResponsesApiChat(
    messages: Message[],
    modelConfig: OpenAIModel,
    systemPrompt: string,
    temperature: number,
    stream: boolean,
    request: StandardChatRequest,
    client: AzureOpenAI,
    chatRegion: UserRegion | null,
  ): Promise<Response> {
    const handler = new ResponsesApiHandler(client);
    const input = handler.prepareInput(messages);
    const appliedEffort = modelConfig.supportsReasoningEffort
      ? request.reasoningEffort
      : undefined;

    // Native code interpreter (Phase 2): upload the raw attachments and
    // attach the tool in-turn. env gate re-checked here — the client toggle
    // alone must never enable execution. Streaming only: the non-streaming
    // path has no post-stream hook to persist container files, so it keeps
    // plain chat (the enricher round-trip covers non-streaming turns).
    const nativeCI =
      request.nativeCodeInterpreter && env.CODE_INTERPRETER_ENABLED && stream
        ? request.nativeCodeInterpreter
        : undefined;
    const ciFileIds = nativeCI
      ? await handler.uploadInputFiles(nativeCI.inputFiles)
      : [];

    const params = handler.buildRequestParams(
      modelConfig,
      input,
      systemPrompt,
      temperature,
      stream,
      appliedEffort,
      modelConfig.supportsVerbosity ? request.verbosity : undefined,
      nativeCI
        ? {
            fileIds: ciFileIds,
            filenames: nativeCI.inputFiles.map((f) => f.filename),
            forced: nativeCI.forced,
          }
        : undefined,
    );

    console.log(
      `[StandardChatService] Using ResponsesApiHandler for model: ${sanitizeForLog(modelConfig.id)} (effort: ${appliedEffort ?? 'default'}, codeInterpreter: ${nativeCI ? 'native' : 'off'})`,
    );

    if (stream) {
      let events: Awaited<ReturnType<typeof handler.executeStreaming>>;
      const retryOptions = this.retryOptions(request, modelConfig.id);
      try {
        events = await withModelRetry(
          () => handler.executeStreaming(params, request.signal),
          retryOptions,
        );
      } catch (error) {
        // The uploads outlive a failed create call — clean up before the
        // caller retries on a fallback deployment (which re-uploads).
        if (ciFileIds.length > 0) void handler.deleteInputFiles(ciFileIds);
        throw error;
      }
      // Mid-answer recovery on the same model. Declined when the native
      // code interpreter is attached: a continuation call would start a
      // fresh container and could not see the files of the first one.
      const continuation: StreamContinuation<OpenAI.Responses.ResponseStreamEvent> =
        {
          resume: async (partialText, reason) => {
            if (nativeCI) return null;
            const continued: OpenAI.Responses.ResponseInput = partialText.trim()
              ? [
                  ...input,
                  { role: 'assistant', content: partialText },
                  { role: 'user', content: continuationNudge(reason) },
                ]
              : input;
            MetricsService.recordModelRecovery(
              reason === 'length' ? 'continue' : 'resume',
              reason === 'length' ? 'output_limit' : 'incomplete_stream',
            );
            return withModelRetry(
              () =>
                handler.executeStreaming(
                  { ...params, input: continued },
                  request.signal,
                ),
              retryOptions,
            );
          },
        };
      const processedStream = createResponsesStreamProcessor(
        events,
        request.transcript,
        request.citations,
        request.pendingTranscriptions,
        {
          modelId: modelConfig.id,
          region: chatRegion,
          reasoningEffort: appliedEffort,
          onUsage: (usage) =>
            this.recordUsage(
              usage,
              modelConfig,
              request.user,
              true,
              request.telemetry,
            ),
        },
        nativeCI
          ? {
              persistFiles: async (citations) => {
                try {
                  return await persistContainerFiles(
                    client as unknown as OpenAI,
                    citations,
                    nativeCI.session,
                  );
                } finally {
                  // Inputs were copied into the container; clean up the
                  // Foundry file-storage originals once the run is done.
                  void handler.deleteInputFiles(ciFileIds);
                }
              },
            }
          : undefined,
        // The processor reports mid-stream failures in-band to the client
        // with a generic message; the raw upstream detail is only durable
        // here (console output is not collected in production).
        (failure) =>
          void getAzureMonitorLogger().logError({
            user: request.user,
            errorCode: failure.code,
            errorMessage: failure.detail,
            operation: 'responsesStream',
            model: modelConfig.id,
          }),
        continuation,
      );
      return new Response(processedStream, {
        headers: STREAMING_RESPONSE_HEADERS,
      });
    }

    const completion = await withModelRetry(
      () => handler.executeNonStreaming(params, request.signal),
      this.retryOptions(request, modelConfig.id),
    );
    const thinking = handler.extractReasoningSummary(completion);

    let usage: TokenUsageMetadata | undefined;
    if (completion.usage) {
      usage = {
        promptTokens: completion.usage.input_tokens ?? 0,
        completionTokens: completion.usage.output_tokens ?? 0,
        totalTokens: completion.usage.total_tokens ?? 0,
        modelId: modelConfig.id,
        region: chatRegion,
        reasoningEffort: appliedEffort,
      };
      this.recordUsage(
        usage,
        modelConfig,
        request.user,
        false,
        request.telemetry,
      );
    }

    return new Response(
      JSON.stringify({
        text: completion.output_text,
        ...(thinking ? { thinking } : {}),
        ...(usage ? { usage } : {}),
      }),
      { headers: { 'Content-Type': 'application/json' } },
    );
  }

  /**
   * Handles chat requests for Anthropic Claude models.
   * Uses the Anthropic Messages API which has a different structure than OpenAI.
   */
  /**
   * Claude + native MCP: mirrors handleAnthropicChat's preamble (client
   * resolution, handler construction, message prep) and hands off to the
   * Anthropic tool loop. Kept separate so the plain Anthropic path stays
   * byte-identical when MCP is inactive.
   */
  private async handleAnthropicMcpChat(
    messages: Message[],
    modelConfig: OpenAIModel,
    systemPrompt: string,
    temperature: number,
    request: StandardChatRequest,
    anthropicClient: AnthropicFoundry | undefined,
    chatRegion: UserRegion | null,
    planning?: {
      planner: Parameters<typeof runAnthropicMcpToolLoop>[0]['planner'];
      existingPlan?: McpPlan;
      userMessageText?: string;
    },
  ): Promise<Response> {
    const client = anthropicClient ?? this.anthropicFoundryClient;
    if (!client) {
      console.error(
        '[StandardChatService] Anthropic client not configured. Set AZURE_AI_FOUNDRY_ANTHROPIC_ENDPOINT.',
      );
      return new Response(
        JSON.stringify({
          error: 'Claude models not configured. Contact administrator.',
        }),
        { status: 503, headers: { 'Content-Type': 'application/json' } },
      );
    }

    const handler = new AnthropicFoundryHandler(client);
    const preparedMessages = handler.prepareMessages(messages, modelConfig);
    console.log(
      `[StandardChatService] MCP tool loop active (${request.mcpServers?.length ?? 0} servers, round ${request.mcpLoopRound ?? 0}) for Anthropic model ${sanitizeForLog(modelConfig.id)}`,
    );

    return runAnthropicMcpToolLoop({
      handler,
      preparedMessages,
      buildParams: (msgs) =>
        handler.buildStreamingRequestParams(
          modelConfig.id,
          msgs,
          systemPrompt,
          temperature,
          request.user,
          modelConfig,
        ),
      servers: request.mcpServers ?? [],
      builtinExecutor: request.builtinExecutor,
      builtinExecutors: request.builtinExecutors,
      signal: request.signal,
      pendingToolCalls: request.mcpPendingToolCalls,
      approvalResponses: request.approvalResponses,
      loopRound: request.mcpLoopRound ?? 0,
      maxRounds: request.mcpMaxRounds,
      consumeBudget: request.mcpConsumeBudget,
      toolExecutionDeadlineAt: request.mcpToolExecutionDeadlineAt,
      userId: request.user?.id ?? request.user?.mail ?? 'unknown',
      citations: request.citations,
      planner: planning?.planner,
      existingPlan: planning?.existingPlan,
      userMessageText: planning?.userMessageText,
      onToolCall: (info) =>
        this.recordToolCall(info, modelConfig, request.user, request.telemetry),
      usage: {
        modelId: modelConfig.id,
        region: chatRegion,
        onUsage: (usage) =>
          this.recordUsage(
            usage,
            modelConfig,
            request.user,
            true,
            request.telemetry,
          ),
      },
    });
  }

  /** Text of the last user message, for the MCP turn planner. */
  private lastUserMessageText(messages: Message[]): string | undefined {
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i];
      if (message.role !== 'user') continue;
      if (typeof message.content === 'string') return message.content;
      if (Array.isArray(message.content)) {
        const text = message.content
          .map((c) => (c.type === 'text' && 'text' in c ? c.text : ''))
          .filter(Boolean)
          .join('\n');
        return text || undefined;
      }
      return undefined;
    }
    return undefined;
  }

  private async handleAnthropicChat(
    messages: Message[],
    modelConfig: OpenAIModel,
    systemPrompt: string,
    temperature: number,
    stream: boolean,
    user: Session['user'],
    transcript?: TranscriptMetadata,
    citations?: Citation[],
    anthropicClient?: AnthropicFoundry,
    chatRegion: UserRegion | null = null,
    telemetry?: RequestTelemetry,
    reasoningEffort?: 'minimal' | 'low' | 'medium' | 'high',
    signal?: AbortSignal,
    /** Loader channel for retry / trim notices (see StandardChatRequest). */
    recovery: Pick<StandardChatRequest, 'signal' | 'emitActivity'> = {
      signal,
    },
  ): Promise<Response> {
    const client = anthropicClient ?? this.anthropicFoundryClient;
    // Validate Anthropic client is configured
    if (!client) {
      console.error(
        '[StandardChatService] Anthropic client not configured. Set AZURE_AI_FOUNDRY_ANTHROPIC_ENDPOINT.',
      );
      return new Response(
        JSON.stringify({
          error: 'Claude models not configured. Contact administrator.',
        }),
        { status: 503, headers: { 'Content-Type': 'application/json' } },
      );
    }

    const handler = new AnthropicFoundryHandler(client);

    console.log(
      `[StandardChatService] Using AnthropicFoundryHandler for model: ${sanitizeForLog(modelConfig.id)}`,
    );

    // Prepare messages for Anthropic format. Rebuilt when the provider
    // rejects the prompt as too long and the history is shrunk.
    let historyMessages = messages;
    let preparedMessages = handler.prepareMessages(
      historyMessages,
      modelConfig,
    );
    const retryOptions = this.retryOptions(recovery, modelConfig.id);

    if (stream) {
      let response: Awaited<ReturnType<typeof handler.executeStreamingRequest>>;
      let overflowShrinks = 0;
      for (;;) {
        // Build streaming request parameters
        const requestParams = handler.buildStreamingRequestParams(
          modelConfig.id,
          preparedMessages,
          systemPrompt,
          temperature,
          user,
          modelConfig,
          reasoningEffort,
        );
        try {
          // Execute streaming request (rate limits / 5xx / connection
          // failures retried in place with backoff).
          response = await withModelRetry(
            () => handler.executeStreamingRequest(requestParams, signal),
            retryOptions,
          );
          break;
        } catch (error) {
          if (signal?.aborted) throw error;
          const shrunk = this.shrinkForOverflow(
            error,
            historyMessages,
            overflowShrinks,
            recovery,
            modelConfig.id,
          );
          if (!shrunk) throw error;
          overflowShrinks += 1;
          historyMessages = shrunk;
          preparedMessages = handler.prepareMessages(
            historyMessages,
            modelConfig,
          );
        }
      }

      // Mid-answer recovery on the SAME model (see streamContinuation.ts):
      // the partial answer becomes an assistant turn, a "continue" nudge a
      // user turn — Anthropic requires strict alternation, which this
      // preserves (prepared history ends with the user's message).
      const continuation: StreamContinuation<Anthropic.RawMessageStreamEvent> =
        {
          resume: async (partialText, reason) => {
            const continued: Anthropic.MessageParam[] = partialText.trim()
              ? [
                  ...preparedMessages,
                  { role: 'assistant', content: partialText },
                  { role: 'user', content: continuationNudge(reason) },
                ]
              : preparedMessages;
            const params = handler.buildStreamingRequestParams(
              modelConfig.id,
              continued,
              systemPrompt,
              temperature,
              user,
              modelConfig,
              reasoningEffort,
            );
            MetricsService.recordModelRecovery(
              reason === 'length' ? 'continue' : 'resume',
              reason === 'length' ? 'output_limit' : 'incomplete_stream',
            );
            return withModelRetry(
              () => handler.executeStreamingRequest(params, signal),
              retryOptions,
            );
          },
        };

      // Process the stream with Anthropic-specific processor. Claude models
      // don't use the fallback chain, so modelConfig IS the served model.
      // reasoningEffort here reflects the extended-thinking budget tier the
      // handler applied (undefined/minimal = thinking off).
      const processedStream = createAnthropicStreamProcessor(
        response,
        undefined, // stopConversationRef
        transcript,
        citations,
        {
          modelId: modelConfig.id,
          region: chatRegion,
          reasoningEffort:
            modelConfig.supportsExtendedThinking &&
            reasoningEffort &&
            reasoningEffort !== 'minimal'
              ? reasoningEffort
              : undefined,
          onUsage: (usage) =>
            this.recordUsage(usage, modelConfig, user, true, telemetry),
        },
        { continuation },
      );

      return new Response(processedStream, {
        headers: STREAMING_RESPONSE_HEADERS,
      });
    } else {
      // Build non-streaming request parameters
      const requestParams = handler.buildNonStreamingRequestParams(
        modelConfig.id,
        preparedMessages,
        systemPrompt,
        temperature,
        user,
        modelConfig,
        reasoningEffort,
      );

      // Execute non-streaming request
      const message = await withModelRetry(
        () => handler.executeRequest(requestParams, signal),
        retryOptions,
      );

      // Extract text content from response
      const textContent = handler.extractTextContent(message);
      const thinkingContent = handler.extractThinkingContent(message);

      // Build response with optional thinking metadata
      const responseData: {
        text: string;
        thinking?: string;
        usage?: TokenUsageMetadata;
      } = {
        text: textContent,
      };
      if (thinkingContent) {
        responseData.thinking = thinkingContent;
      }
      if (message.usage) {
        responseData.usage = {
          promptTokens: message.usage.input_tokens ?? 0,
          completionTokens: message.usage.output_tokens ?? 0,
          totalTokens:
            (message.usage.input_tokens ?? 0) +
            (message.usage.output_tokens ?? 0),
          modelId: modelConfig.id,
          region: chatRegion,
        };
        this.recordUsage(
          responseData.usage,
          modelConfig,
          user,
          false,
          telemetry,
        );
      }

      return new Response(JSON.stringify(responseData), {
        headers: { 'Content-Type': 'application/json' },
      });
    }
  }
}
