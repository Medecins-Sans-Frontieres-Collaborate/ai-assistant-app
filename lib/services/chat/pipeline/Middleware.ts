import { Session } from 'next-auth';
import { NextRequest } from 'next/server';

import {
  AgentAccessService,
  emitAccessAudit,
} from '@/lib/services/agentAccess/AgentAccessService';
import {
  M365_AGENT_SOURCE,
  ORG_AGENT_SOURCE,
  PROMPT_AGENT_SOURCE,
} from '@/lib/services/agentAccess/types';
import { AgentDiscoveryService } from '@/lib/services/agents/AgentDiscoveryService';
import { OfficeResolver } from '@/lib/services/auth/OfficeResolver';
import { UserTokenProvider } from '@/lib/services/auth/UserTokenProvider';
import { createAppIdentityCredential } from '@/lib/services/auth/appIdentityCredential';
import { createFoundryTokenCredential } from '@/lib/services/auth/foundryCredential';
import { partitionBuiltinMcpEntries } from '@/lib/services/chat/handlers/builtinM365Server';
import { continuationServerCount } from '@/lib/services/chat/pipeline/continuationServers';
import { InputValidator } from '@/lib/services/chat/validators/InputValidator';
import { isVerifiedContinuation } from '@/lib/services/limits/continuationToken';
import {
  LimitCheckResult,
  applyMode,
  checkCeiling,
  checkGate,
  currentPolicy,
  denialMessage,
  effectiveCeiling,
  meteredCells,
} from '@/lib/services/limits/enforcement';
import { isModelBlocked } from '@/lib/services/limits/modelAvailability';
import { recordModelUsage } from '@/lib/services/limits/modelUsageTally';
import { resetAt } from '@/lib/services/limits/periods';
import { buildPrincipal } from '@/lib/services/limits/principal';
import { capOf } from '@/lib/services/limits/recordedCap';
import {
  ResolvedLimit,
  activeDelegationIds,
  counterCellName,
} from '@/lib/services/limits/resolver';
import { checkTokenBudget } from '@/lib/services/limits/tokenDebit';
import { reserve } from '@/lib/services/limits/usageStore';
import { checkAgentSourceAccess } from '@/lib/services/m365/agentSourceAccess';
import { M365Error } from '@/lib/services/m365/graphApi';
import { resolveUserGroupIds } from '@/lib/services/m365/groupMembership';
import { resolveCustomSourceModel } from '@/lib/services/models/customModelSources';
import { resolveServingTokensPerMinute } from '@/lib/services/models/deploymentThroughput';
import { resolveOrgAgentById } from '@/lib/services/orgAgents/orgAgentRegistry';
import { ModelSelector, RateLimiter } from '@/lib/services/shared';

import {
  SystemPromptOptions,
  buildSystemPrompt,
} from '@/lib/utils/app/systemPrompt';
import { getUserDisplayName } from '@/lib/utils/app/user/displayName';
import { getMessageContentTypes } from '@/lib/utils/server/chat/chat';
import { sanitizeForLog } from '@/lib/utils/server/log/logSanitization';
import {
  isValidFoundryResourcePath,
  stripToAccountPath,
} from '@/lib/utils/shared/armPath';
import { countDocumentAttachments } from '@/lib/utils/shared/chat/attachmentCounts';
import { clampModelTimeoutMs } from '@/lib/utils/shared/chat/modelTimeout';
import { isAllowedFoundryHost } from '@/lib/utils/shared/foundryHostAllowlist';
import { resolveChatRegion } from '@/lib/utils/shared/modelRegion';
import { UserRegion } from '@/lib/utils/shared/region';

import { RequestTelemetry } from '@/lib/types/logging';
import { ChatBody } from '@/types/chat';
import { ErrorCode, PipelineError } from '@/types/errors';
import { InterpreterMode } from '@/types/interpreterMode';
import { OpenAIModel, OpenAIModelID, OpenAIModels } from '@/types/openai';
import { SearchMode } from '@/types/searchMode';

import { ChatContext } from './ChatContext';

import { auth, getAccessTokenForOBO } from '@/auth';
import { env } from '@/config/environment';
import {
  getDeclaredFallbackIds,
  getDefaultModel,
  getFallbackChain,
} from '@/config/models';
import { getOrganizationAgentById } from '@/lib/organizationAgents';
import { TokenCredential } from '@azure/identity';
import { randomUUID } from 'crypto';

/**
 * Middleware function that processes a request and returns partial ChatContext.
 */
export type Middleware = (req: NextRequest) => Promise<Partial<ChatContext>>;

/**
 * Applies a chain of middleware functions to build the initial ChatContext.
 *
 * @param req - The incoming NextRequest
 * @param middlewares - Array of middleware functions
 * @returns The constructed ChatContext
 */
export async function applyMiddleware(
  req: NextRequest,
  middlewares: Middleware[],
): Promise<ChatContext> {
  let context: Partial<ChatContext> = {};

  for (const middleware of middlewares) {
    const partial = await middleware(req);
    context = { ...context, ...partial };
  }

  // Validate required fields
  if (!context.session)
    throw new Error('Authentication middleware did not set session');
  if (!context.model)
    throw new Error('Request parsing middleware did not set model');
  if (!context.messages)
    throw new Error('Request parsing middleware did not set messages');

  return context as ChatContext;
}

/**
 * Authentication middleware.
 * Validates the user session and adds it to context.
 */
export const authMiddleware: Middleware = async (req) => {
  const session: Session | null = await auth();

  if (!session) {
    throw PipelineError.critical(
      ErrorCode.AUTH_FAILED,
      'Unauthorized: No valid session found',
    );
  }

  // A session whose access-token refresh failed (rotated client secret,
  // revoked refresh token — auth.ts sets 'RefreshAccessTokenError' or
  // 'RefreshTokenMissing') still decodes and would otherwise sail through,
  // only to fail unpredictably downstream. Reject it here with a DISTINCT
  // code so the client can force a sign-out instead of a dead-end banner.
  if (session.error) {
    throw PipelineError.critical(
      ErrorCode.AUTH_SESSION_EXPIRED,
      'Session expired: access-token refresh failed. Sign in again.',
      { sessionError: session.error },
    );
  }

  return {
    session,
    user: session.user,
  };
};

/**
 * Rate limiting middleware factory.
 * Checks if the user has exceeded their rate limit.
 *
 * Requires session to be set by authMiddleware.
 */
export const createRateLimitMiddleware = (
  context: Partial<ChatContext>,
): Partial<ChatContext> => {
  if (!context.user?.id) {
    throw PipelineError.critical(
      ErrorCode.AUTH_FAILED,
      'Rate limiting requires authenticated user',
    );
  }

  // Get rate limiter instance (100 requests per minute by default)
  const rateLimiter = RateLimiter.getInstance(100, 1);

  // Enforce rate limit (throws if exceeded)
  const rateLimitResult = rateLimiter.enforceLimit(context.user.id);

  console.log(
    `[RateLimitMiddleware] User ${context.user.id}: ${rateLimitResult.remaining}/${rateLimitResult.limit} remaining`,
  );

  return {
    // Store rate limit info in context for potential use in response headers
    rateLimitInfo: rateLimitResult,
  };
};

/**
 * Request parsing middleware.
 * Parses the request body and validates it using InputValidator.
 */
export const requestParsingMiddleware: Middleware = async (req) => {
  try {
    const rawBody = await req.json();

    // Validate request size (10MB for JSON body - actual files uploaded separately)
    const validator = new InputValidator();
    if (!validator.validateRequestSize(rawBody)) {
      throw PipelineError.critical(
        ErrorCode.VALIDATION_FAILED,
        'Request body too large (max 10MB)',
      );
    }

    // Validate and parse body
    const body = validator.validateChatRequest(rawBody);

    const {
      model,
      messages,
      prompt,
      temperature,
      stream = true,
      reasoningEffort,
      verbosity,
      timeoutMs,
      botId,
      conversationId,
      agentAttached,
      searchMode,
      webSearchOptions,
      precomputedSearchResults,
      interpreterMode,
      filterRetry,
      hostedRegion,
      threadId,
      forcedAgentType,
      tone,
      streamingSpeed,
      includeUserInfoInPrompt,
      m365Available,
      preferredName,
      userContext,
      displayNamePreference,
      customDisplayName,
      agentSourcePath,
      modelSourcePath,
      approvalResponses,
      mcpServers,
      mcpPendingToolCalls,
      mcpLoopRound,
      mcpPlan,
      m365MailScreenOverrides,
      m365SharedMailboxes,
      extraction,
      conversationSummary,
      memories,
      forcedSkillIds,
      pinnedSkillIds,
      skillVersions,
      userSkills,
      skillsAuto,
      activeFiles,
      activeFilesTokensUsed,
      autoInjectPinnedImages,
    } = body;

    if (mcpServers?.length) {
      // Redacted summary ONLY — entries can carry auth tokens.
      console.log('[Middleware] MCP servers on request:', {
        count: mcpServers.length,
        catalogKeys: mcpServers
          .map((s: { catalogKey?: string }) => s.catalogKey)
          .filter(Boolean),
        hasCustom: mcpServers.some(
          (s: { catalogKey?: string }) => !s.catalogKey,
        ),
        pendingToolCalls: mcpPendingToolCalls?.length ?? 0,
        loopRound: mcpLoopRound ?? 0,
      });
    }

    if (tone) {
      console.log('[Middleware] Received tone from client:', {
        id: tone.id,
        name: tone.name,
        hasVoiceRules: !!tone.voiceRules,
      });
    }

    // Store raw user prompt - system prompt will be built in buildChatContext
    // after auth middleware has provided user info
    return {
      requestId: randomUUID(),
      model,
      messages,
      rawUserPrompt: prompt,
      includeUserInfoInPrompt,
      m365Available,
      preferredName,
      userContext,
      displayNamePreference,
      customDisplayName,
      agentSourcePath,
      modelSourcePath,
      approvalResponses,
      mcpServers,
      mcpPendingToolCalls,
      mcpLoopRound,
      mcpPlan,
      // Explicit UI action ids for flagged mail (validated shape/caps in
      // InputValidator) — consumed by the builtin M365 executor only.
      m365MailScreenOverrides,
      m365SharedMailboxes,
      temperature,
      stream,
      reasoningEffort,
      verbosity,
      // Model start timeout (issue #130): the client's preference, clamped
      // to the shared bounds. The client is never trusted for the ceiling.
      modelTimeoutMs:
        timeoutMs === undefined ? undefined : clampModelTimeoutMs(timeoutMs),
      botId,
      conversationId,
      agentAttached,
      searchMode,
      webSearchOptions,
      precomputedSearchResults,
      interpreterMode,
      filterRetry,
      hostedRegion,
      threadId,
      forcedAgentType,
      tone,
      streamingSpeed,
      // Structured extraction payload (optional). Up to 3 recipes; the
      // ExtractionEnricher composes the JSON-schema response format.
      extraction,
      conversationSummary,
      memories,
      // Explicit skill use (docs/SKILLS_DESIGN.md §5.1) — resolved against
      // the user's visible catalog by SkillEnricher; forcing is never an
      // access bypass.
      forcedSkillIds,
      pinnedSkillIds,
      skillVersions,
      userSkills,
      skillsAuto,
      // Active files from the client (validated shape/caps in
      // InputValidator). Consumed by ActiveFileProcessor/ActiveFileInjector;
      // this hand-off was lost in a large sync commit (2b5da4db1), which
      // left activated files — including auto-activated generated files —
      // invisible to the model (issue #152).
      activeFiles,
      activeFilesTokensUsed,
      autoInjectPinnedImages,
    };
  } catch (error) {
    if (error instanceof PipelineError) {
      throw error;
    }
    if (error instanceof SyntaxError) {
      throw PipelineError.critical(
        ErrorCode.VALIDATION_FAILED,
        'Invalid JSON in request body',
        { originalError: error.message },
        error,
      );
    }
    throw PipelineError.critical(
      ErrorCode.VALIDATION_FAILED,
      'Failed to parse request body',
      { originalError: error instanceof Error ? error.message : String(error) },
      error instanceof Error ? error : undefined,
    );
  }
};

/**
 * Factory for content analysis middleware that needs access to parsed messages.
 */
export const createContentAnalysisMiddleware = (
  context: Partial<ChatContext>,
): Partial<ChatContext> => {
  if (!context.messages) {
    throw new Error('Messages must be parsed before content analysis');
  }

  const lastMessage = context.messages[context.messages.length - 1];
  const contentTypes = getMessageContentTypes(lastMessage.content);

  return {
    contentTypes,
    hasFiles: contentTypes.has('file') || contentTypes.has('audio'),
    hasImages: contentTypes.has('image'),
    hasAudio: contentTypes.has('audio'), // Audio files detected separately by analyzer
  };
};

/**
 * Factory for system prompt middleware that builds the final system prompt.
 * Runs after auth so user info is available if needed.
 */
export const createSystemPromptMiddleware = (
  context: Partial<ChatContext>,
): Partial<ChatContext> => {
  const options: SystemPromptOptions = {
    userPrompt: context.rawUserPrompt,
    conversationSummary: context.conversationSummary,
    memories: context.memories,
    // Capability awareness: with the interpreter on, models should OFFER
    // code execution and file generation (e.g. "export this conversation's
    // data as a spreadsheet") instead of claiming they can't produce files.
    filterRetry: context.filterRetry,
    codeInterpreterAvailable:
      env.CODE_INTERPRETER_ENABLED &&
      (context.interpreterMode === InterpreterMode.INTELLIGENT ||
        context.interpreterMode === InterpreterMode.ALWAYS),
    // Parallel section for auto web search: how to answer WITH injected
    // results (ground + cite) vs. a normal turn WITHOUT them (no live
    // data — don't fabricate currency). AGENT mode is excluded: those
    // turns execute on the Foundry agent path with its own instructions.
    webSearchActive:
      context.searchMode === SearchMode.INTELLIGENT ||
      context.searchMode === SearchMode.ALWAYS,
    m365Available: context.m365Available,
    m365ToolsActive: partitionBuiltinMcpEntries(context.mcpServers)
      .builtinRequested,
  };

  // Add user info if enabled and user is available
  if (context.includeUserInfoInPrompt && context.user) {
    // Compute effective name with fallback chain:
    // 1. Chat Settings preferredName (explicit override)
    // 2. General Settings derived name (displayNamePreference + customDisplayName)
    // 3. Profile displayName (fallback)
    const effectiveName =
      context.preferredName ||
      getUserDisplayName(
        context.user,
        context.displayNamePreference,
        context.customDisplayName,
      ) ||
      context.user.displayName;

    options.userInfo = {
      name: effectiveName,
      title: context.user.jobTitle,
      email: context.user.mail,
      department: context.user.department,
      additionalContext: context.userContext,
    };
  }

  return {
    systemPrompt: buildSystemPrompt(options),
  };
};

/**
 * A TokenCredential that always throws on use. Installed on fail-closed paths
 * so the Foundry handler cannot silently fall back to its own
 * DefaultAzureCredential — the app identity carries broader RBAC than any
 * individual user and using it would bypass the per-user RBAC guarantee
 * documented in AGENT_ACCESS_MANAGEMENT.md §2.
 */
const createDeniedUserCredential = (): TokenCredential => ({
  getToken: async () => {
    throw new Error(
      'User identity required: unable to acquire OBO token. Sign out and back in, then try again.',
    );
  },
});

/**
 * Result for a fail-closed exit from credential resolution. In production we
 * install a throwing credential so a Foundry agent never executes under the app
 * identity; in development we leave the credential undefined so the handler's
 * DefaultAzureCredential fallback keeps local workflows working without an OBO
 * setup. An optional resolved endpoint is passed through for logging/context.
 */
const failClosedResult = (foundryEndpoint?: string): Partial<ChatContext> =>
  process.env.NODE_ENV === 'production'
    ? { userCredential: createDeniedUserCredential(), foundryEndpoint }
    : {};

/**
 * Access-control denial for an agent invocation
 * (docs/AGENT_ACCESS_CONTROL.md). This is POLICY, not credential plumbing:
 * unlike `failClosedResult` it blocks in EVERY environment (no dev
 * app-identity leniency) and surfaces an accurate message instead of an
 * opaque credential failure. AGENT_UNAVAILABLE maps to a clean 409 in the
 * chat route's PipelineError handling.
 */
const agentAccessDenied = (
  decision: 'deny' | 'unavailable',
  reason: string,
): PipelineError =>
  PipelineError.critical(
    ErrorCode.AGENT_UNAVAILABLE,
    agentAccessDeniedMessage(decision, reason),
    { accessDecision: decision, accessReason: reason },
  );

/**
 * User-facing copy per denial reason. The M365 layer-2 reasons name the
 * action the USER can take (re-sign-in, wait for consent, request file
 * access) — the generic "rules unavailable / contact your administrator"
 * sentences are wrong for them and were the tester-visible symptom of
 * "the feature is not connected to my account".
 */
const agentAccessDeniedMessage = (
  decision: 'deny' | 'unavailable',
  reason: string,
): string => {
  switch (reason) {
    case 'm365-not_connected':
      return 'Your Microsoft 365 session is unavailable for this agent. Sign out and back in, then try again.';
    case 'm365-consent_missing':
      return 'Your organisation has not yet approved the Microsoft 365 permissions this agent needs.';
    case 'm365-no-file-access':
      return "You don't have access to any of this agent's files. Open the agent to see which files and request access from their owners.";
    default:
      return decision === 'unavailable'
        ? 'Agent access rules are currently unavailable, so this agent cannot be invoked right now. Please try again shortly.'
        : 'Access to this agent is restricted. Contact your administrator if you believe you should have access.';
  }
};

/**
 * 409-style conflict for a custom-source (byom) model that cannot be invoked.
 * Unlike agents, byom has NO app-identity fallback in any environment: falling
 * back would silently reroute the request to an app-hosted deployment, which
 * violates the byom trust model (the user's own ARM RBAC is the authorization).
 */
const customSourceModelUnavailable = (reason: string): PipelineError =>
  PipelineError.critical(
    ErrorCode.MODEL_UNAVAILABLE,
    'The selected custom-source model is unavailable. Re-select it from its model source and try again.',
    { reason },
  );

/**
 * Resolves credentials + config for a custom-source (byom) model.
 *
 * The client's model object is NEVER trusted (InputValidator strips the
 * routing fields from it anyway) — the gate is the top-level validated
 * `modelSourcePath` plus the `byom-` id prefix, and the served config is
 * re-resolved from live ARM deployment discovery under the user's own OBO
 * token. `resolveCustomSourceModel` also enforces the id/source hash
 * integrity, so a tampered id or a foreign source path resolves to null.
 *
 * PROD fails closed with a 409-style MODEL_UNAVAILABLE on any failure; dev
 * may fall back to the app identity credential so local workflows run
 * without an OBO setup (mirroring the agent-path dev fallback).
 */
const resolveCustomSourceContext = async (
  context: Partial<ChatContext>,
  req: NextRequest,
): Promise<Partial<ChatContext>> => {
  const isProd = process.env.NODE_ENV === 'production';
  const modelId = context.modelId!;
  const modelSourcePath = context.modelSourcePath!;

  if (!isValidFoundryResourcePath(modelSourcePath)) {
    throw customSourceModelUnavailable('invalid_source_path');
  }
  if (!context.session) {
    throw customSourceModelUnavailable('no_session');
  }

  // ARM token under the user's identity — ARM RBAC on the source account is
  // the authorization for byom models.
  let appAccessToken: string | null = null;
  let devFallbackCredential: TokenCredential | undefined;
  let armToken: string;
  try {
    appAccessToken = await getAccessTokenForOBO(req);
    if (!appAccessToken) throw new Error('No OBO token');
    armToken =
      await UserTokenProvider.getInstance().getArmToken(appAccessToken);
  } catch (e) {
    if (isProd) {
      console.error(
        '[CredentialMiddleware] OBO ARM token failed in prod for custom-source model; failing closed:',
        e instanceof Error ? e.message : e,
      );
      throw customSourceModelUnavailable('obo_failed');
    }
    console.warn(
      '[CredentialMiddleware] OBO unavailable (dev), resolving custom-source model with app identity',
    );
    devFallbackCredential = await createAppIdentityCredential();
    const armTokenResponse = await devFallbackCredential.getToken(
      'https://management.azure.com/.default',
    );
    if (!armTokenResponse) {
      throw customSourceModelUnavailable('no_arm_token');
    }
    armToken = armTokenResponse.token;
  }

  let resolved;
  try {
    resolved = await resolveCustomSourceModel(
      armToken,
      modelId,
      modelSourcePath,
    );
  } catch (e) {
    // Discovery errors (ARM 4xx/5xx, network) propagate from the resolver —
    // surface them as the same clean conflict instead of an opaque 500.
    console.error(
      '[CredentialMiddleware] Custom-source model discovery failed:',
      e instanceof Error ? e.message : e,
    );
    throw customSourceModelUnavailable('discovery_failed');
  }
  if (!resolved) {
    // Hash-integrity mismatch, or the deployment doesn't exist / isn't
    // visible to this identity's ARM RBAC. Surface a clean conflict in every
    // environment — there is nothing valid to fall back to.
    throw customSourceModelUnavailable('not_resolved');
  }

  // Account data-plane base derived from the validated ARM path (never from
  // the request body). Allow-list checked before binding any credential.
  const accountPath = stripToAccountPath(modelSourcePath);
  const accountName = accountPath.slice(accountPath.lastIndexOf('/') + 1);
  const foundryEndpoint = `https://${accountName}.services.ai.azure.com`;
  if (!isAllowedFoundryHost(foundryEndpoint)) {
    console.error(
      `[CredentialMiddleware] Refusing to bind credential to disallowed custom-source host: ${foundryEndpoint}`,
    );
    throw customSourceModelUnavailable('disallowed_host');
  }

  let userCredential: TokenCredential;
  try {
    if (!appAccessToken) throw new Error('No OBO token');
    const foundryToken =
      await UserTokenProvider.getInstance().getFoundryToken(appAccessToken);
    userCredential = createFoundryTokenCredential(foundryToken);
  } catch (e) {
    if (isProd) {
      console.error(
        `[CredentialMiddleware] Foundry OBO failed in prod for custom-source host ${foundryEndpoint}; failing closed:`,
        e instanceof Error ? e.message : e,
      );
      throw customSourceModelUnavailable('obo_failed');
    }
    console.log(
      `[CredentialMiddleware] Foundry OBO unavailable (dev), using app identity for ${foundryEndpoint}`,
    );
    userCredential =
      devFallbackCredential ?? (await createAppIdentityCredential());
  }

  console.log(
    `[CredentialMiddleware] Custom-source model resolved: ${sanitizeForLog(resolved.id)} @ ${foundryEndpoint}`,
  );

  // Overwrite model/modelId with the server-resolved config — downstream
  // stages must never execute against the client-supplied model object.
  return {
    model: resolved,
    modelId: resolved.id,
    foundryEndpoint,
    userCredential,
  };
};

/**
 * Factory for credential middleware that acquires OBO credentials for Foundry agent calls.
 * Only runs when the selected model is a Foundry agent — standard model calls don't need per-user auth.
 *
 * Acquires:
 * - A Foundry-scoped OBO token (wrapped as TokenCredential) for agent invocations
 * - The regional Foundry endpoint based on user's region (GDPR compliance)
 */
export const createCredentialMiddleware = async (
  context: Partial<ChatContext>,
  req: NextRequest,
): Promise<Partial<ChatContext>> => {
  const accessService = AgentAccessService.getInstance();

  // Access guard for prompt-agent invocations (MANDATORY — botId is
  // client-controlled and discovery filtering is UX only). Runs FIRST,
  // before the byom early-return and the Foundry classification below, so
  // NO model-classification path can carry a prompt-agent botId past the
  // guard: a client pairing a restricted prompt botId with a byom- model id
  // or a Foundry-shaped model object must still be evaluated here.
  // Re-resolves from botId so the guard holds even for contexts that
  // skipped model selection. Ids are server-generated `prompt-<hex>`
  // (lib/services/agentAccess/types.ts), so the prefix check is reliable
  // and keeps static RAG botIds (e.g. 'msf_communications') off the
  // access-service path entirely.
  // Mirrors the Foundry guard: deny AND 'unavailable' (no last-known-good
  // ruleset) block in EVERY environment — POLICY, not credential plumbing.
  if (
    accessService.isEnabled() &&
    (context.promptAgent || context.botId?.startsWith('prompt-'))
  ) {
    await accessService.ensureFresh();
    const promptAgent =
      context.promptAgent ??
      (context.botId ? accessService.getPromptAgentById(context.botId) : null);
    if (!promptAgent && accessService.getSnapshot().rulesUnavailable) {
      // Fail closed while NO snapshot was ever loaded (cold start + storage
      // outage): the botId claims a prompt agent but neither the record nor
      // the rules can be verified, so block — same contract as the Foundry
      // guard — instead of silently degrading to a vanilla chat rendered
      // under the persona's name. When a snapshot IS present, an
      // unknown/deleted `prompt-` botId falls through silently below — same
      // silent-degrade as removed static agents.
      emitAccessAudit({
        user: context.user,
        telemetry: auditTelemetry(context),
        userMail: context.user?.mail,
        agentName: context.botId!,
        source: PROMPT_AGENT_SOURCE,
        decision: 'unavailable',
        reason: 'rules-unavailable',
      });
      console.error(
        '[CredentialMiddleware] Agent access unavailable (rules-unavailable) for prompt-agent invocation; blocking',
      );
      throw agentAccessDenied('unavailable', 'rules-unavailable');
    }
    if (promptAgent) {
      const decision = accessService.evaluateAccess({
        userMail: context.user?.mail,
        source: PROMPT_AGENT_SOURCE,
        agentName: promptAgent.id,
      });
      emitAccessAudit({
        user: context.user,
        telemetry: auditTelemetry(context),
        userMail: context.user?.mail,
        agentName: promptAgent.id,
        source: PROMPT_AGENT_SOURCE,
        decision: decision.decision,
        reason: decision.reason,
      });
      if (decision.decision !== 'allow') {
        console.error(
          `[CredentialMiddleware] Agent access ${decision.decision} (${decision.reason}) for prompt-agent invocation; blocking`,
        );
        throw agentAccessDenied(decision.decision, decision.reason);
      }
    }
  }

  // M365 file-backed agents: the same layer-1 guard as prompt agents, PLUS
  // the layer-2 content trim (docs/M365_SECOND_PASS_AGENTS_DESIGN.md): the
  // requesting user's OWN Graph token must open at least one of the agent's
  // sources, and retrieval downstream is hard-filtered to that subset via
  // context.m365AccessibleSourceIds. This runs in middleware (not the
  // enricher) because middleware can reject the request — the pipeline
  // swallows stage errors — and the model must never be called for a user
  // with zero accessible sources.
  // The layer-2 verdict is carried onto the returned context below; the
  // branch must NOT return early — byom resolution and the Foundry
  // classification further down still apply to an M365 agent attached to
  // a byom-/Foundry model (an early return left such requests without
  // any credential resolution).
  let m365Access: Partial<ChatContext> = {};
  if (
    accessService.isEnabled() &&
    (context.m365Agent || context.botId?.startsWith('m365-'))
  ) {
    await accessService.ensureFresh();
    const m365Agent =
      context.m365Agent ??
      (context.botId ? accessService.getM365AgentById(context.botId) : null);
    if (!m365Agent && accessService.getSnapshot().rulesUnavailable) {
      emitAccessAudit({
        user: context.user,
        telemetry: auditTelemetry(context),
        userMail: context.user?.mail,
        agentName: context.botId!,
        source: M365_AGENT_SOURCE,
        decision: 'unavailable',
        reason: 'rules-unavailable',
      });
      console.error(
        '[CredentialMiddleware] Agent access unavailable (rules-unavailable) for m365-agent invocation; blocking',
      );
      throw agentAccessDenied('unavailable', 'rules-unavailable');
    }
    if (m365Agent) {
      const decision = accessService.evaluateAccess({
        userMail: context.user?.mail,
        source: M365_AGENT_SOURCE,
        agentName: m365Agent.id,
      });
      emitAccessAudit({
        user: context.user,
        telemetry: auditTelemetry(context),
        userMail: context.user?.mail,
        agentName: m365Agent.id,
        source: M365_AGENT_SOURCE,
        decision: decision.decision,
        reason: decision.reason,
      });
      if (decision.decision !== 'allow') {
        console.error(
          `[CredentialMiddleware] Agent access ${decision.decision} (${decision.reason}) for m365-agent invocation; blocking`,
        );
        throw agentAccessDenied(decision.decision, decision.reason);
      }

      // Layer 2 — trim to the sources the user's own token can open. Audit
      // records counts only, never file names or content.
      try {
        const access = await checkAgentSourceAccess(
          req,
          context.user?.id ?? context.session?.user?.id ?? 'unknown',
          m365Agent,
        );
        console.log(
          `[agent-access-audit] m365-layer2 agent=${sanitizeForLog(m365Agent.id)} accessible=${access.accessibleSourceIds.length}/${m365Agent.sources.length} folderItems=${access.accessibleFolderItems.length}`,
        );
        if (access.accessibleSourceIds.length === 0) {
          throw agentAccessDenied('deny', 'm365-no-file-access');
        }
        m365Access = {
          m365AccessibleSourceIds: access.accessibleSourceIds,
          m365AccessibleFolderItems: access.accessibleFolderItems,
        };
      } catch (error) {
        if (error instanceof M365Error) {
          // No usable Graph session (not connected / consent pending):
          // fail closed with the unavailable copy — the preflight endpoint
          // gives the client the actionable connect/request-access UX.
          throw agentAccessDenied('unavailable', `m365-${error.kind}`);
        }
        throw error;
      }
    }
  }

  const credentials = await resolveCredentialContext(
    context,
    req,
    accessService,
  );
  return { ...m365Access, ...credentials };
};

/**
 * Everything after the prompt/M365 guards: org-agent guard, byom
 * resolution, Foundry classification + OBO credential binding. Split out so
 * the M365 layer-2 result can be merged with whatever this resolves.
 */
const resolveCredentialContext = async (
  context: Partial<ChatContext>,
  req: NextRequest,
  accessService: AgentAccessService,
): Promise<Partial<ChatContext>> => {
  // Org RAG agents: the same layer-1 guard as prompt agents. Admin records
  // (server-generated `orgr-` ids or overrides of static config ids) are
  // evaluated against the rule stored under `org-agent::<id>`; a STATIC
  // config agent with no record is evaluated under the very same key, so
  // an admin can restrict a built-in agent without overriding it (no rule
  // → allow, so this is a no-op until a rule exists). The cold-start
  // Unresolved `orgr-` ids fail closed below. Static agents are also
  // evaluated, including when rules are unavailable: a storage outage must
  // never bypass an administrator's restriction or manual invalidation.
  if (accessService.isEnabled() && context.botId) {
    await accessService.ensureFresh();
    const orgRecord = accessService.getOrgAgentById(context.botId);
    if (
      !orgRecord &&
      context.botId.startsWith('orgr-') &&
      accessService.getSnapshot().rulesUnavailable
    ) {
      emitAccessAudit({
        user: context.user,
        telemetry: auditTelemetry(context),
        userMail: context.user?.mail,
        agentName: context.botId,
        source: ORG_AGENT_SOURCE,
        decision: 'unavailable',
        reason: 'rules-unavailable',
      });
      console.error(
        '[CredentialMiddleware] Agent access unavailable (rules-unavailable) for org-agent invocation; blocking',
      );
      throw agentAccessDenied('unavailable', 'rules-unavailable');
    }
    const staticAgent = orgRecord
      ? null
      : getOrganizationAgentById(context.botId);
    if (orgRecord || staticAgent) {
      const agentName = orgRecord ? orgRecord.id : staticAgent!.id;
      const decision = accessService.evaluateAccess({
        userMail: context.user?.mail,
        source: ORG_AGENT_SOURCE,
        agentName,
      });
      emitAccessAudit({
        user: context.user,
        telemetry: auditTelemetry(context),
        userMail: context.user?.mail,
        agentName,
        source: ORG_AGENT_SOURCE,
        decision: decision.decision,
        reason: decision.reason,
      });
      if (decision.decision !== 'allow') {
        console.error(
          `[CredentialMiddleware] Agent access ${decision.decision} (${decision.reason}) for org-agent invocation; blocking`,
        );
        throw agentAccessDenied(decision.decision, decision.reason);
      }
    }
  }

  // Custom-source (byom) models: gate on the top-level validated
  // modelSourcePath + the byom- id prefix — never on flags inside the parsed
  // model object (InputValidator strips them from the client body).
  if (context.modelId?.startsWith('byom-')) {
    // A byom id with no source path can never be resolved and must NOT fall
    // through to standard routing (in any environment): the client-supplied
    // placeholder config would execute against the app's default clients and
    // the DeploymentNotFound fallback would silently reroute to an app model.
    if (!context.modelSourcePath) {
      throw customSourceModelUnavailable('missing_source_path');
    }
    return resolveCustomSourceContext(context, req);
  }

  // Only acquire OBO credentials for Foundry agent calls
  const isFoundryAgent =
    (context.model?.isOrganizationAgent === true ||
      context.modelId?.startsWith('foundry-')) &&
    !!context.model?.agentId;

  if (!isFoundryAgent) {
    // Access guard for agent-mode invocations that are NOT classified as
    // Foundry agents (docs/AGENT_ACCESS_CONTROL.md). A client can send an
    // `org-`/`custom-` model id with an `agentId` while omitting
    // `isOrganizationAgent`: that skips the Foundry branch below, yet
    // createModelSelectionMiddleware still sets agentMode, AgentEnricher
    // promotes it to executionStrategy='agent', and AIFoundryAgentHandler
    // falls back to the app's default endpoint + DefaultAzureCredential. So
    // every agentMode + agentId invocation must be evaluated here too. These
    // paths never resolve a verified source path, so the unresolved-source
    // semantics apply (source: null — the user must satisfy every rule
    // matching this agentName under any source). byom- models returned
    // earlier and stay out of scope by design. When the feature is disabled,
    // isEnabled() is false and none of this runs.
    const nonFoundryAgentName = context.model?.agentId;
    if (context.agentMode && nonFoundryAgentName) {
      if (accessService.isEnabled()) {
        await accessService.ensureFresh();
        const decision = accessService.evaluateAccess({
          userMail: context.user?.mail,
          source: null,
          agentName: nonFoundryAgentName,
        });
        emitAccessAudit({
          user: context.user,
          telemetry: auditTelemetry(context),
          userMail: context.user?.mail,
          agentName: nonFoundryAgentName,
          source: null,
          decision: decision.decision,
          reason: decision.reason,
        });
        if (decision.decision !== 'allow') {
          console.error(
            `[CredentialMiddleware] Agent access ${decision.decision} (${decision.reason}) for non-Foundry-classified agent invocation; blocking`,
          );
          throw agentAccessDenied(decision.decision, decision.reason);
        }
      }
    }

    // The prompt-agent access guard already ran at the top of this
    // middleware (before any model classification), so nothing else to
    // check for standard-model requests.
    return {};
  }

  if (!context.session) {
    console.warn(
      '[CredentialMiddleware] No session available for OBO token acquisition',
    );
    // Fail closed in prod: a Foundry agent must not run under the app identity.
    return failClosedResult();
  }

  try {
    // Acquire the app's OBO access token once — both lazy discovery and the
    // credential binding below need it, and the fetch is the same either way.
    const appAccessToken = await getAccessTokenForOBO(req);

    // Resolve the Foundry endpoint server-side. The request body's
    // `model.foundryEndpoint` is NEVER trusted — using it would let a client
    // redirect their own (or another user's) OBO bearer token to an
    // attacker-controlled host. Instead, we look up the endpoint that was
    // recorded for this specific user when /api/agents discovery succeeded
    // (where ARM RBAC is the trust boundary). Static org agents and the
    // discovery cache fall back to the office/regional default.
    const userMail = context.user?.mail;
    const agentName = context.model?.agentId;
    const region = context.user?.region || 'EU';

    // Validate the body-supplied source-path hint before any use. An invalid
    // path is silently ignored; the resolver falls back to regional default.
    const sourcePath =
      context.agentSourcePath &&
      isValidFoundryResourcePath(context.agentSourcePath)
        ? context.agentSourcePath
        : null;

    const discoveryService = AgentDiscoveryService.getInstance();
    let resolvedEndpoint =
      userMail && agentName && sourcePath
        ? discoveryService.lookupUserAgentEndpoint(
            userMail,
            agentName,
            sourcePath,
          )
        : null;

    // Cache miss path — likely a server restart, or first chat with an agent
    // discovered on another instance. Discover JUST the one source path the
    // client supplied (RBAC enforced by both OBO tokens). The Foundry token
    // is required alongside ARM: new-model agents only exist on the data
    // plane, so an ARM-only re-discovery could never re-anchor their
    // endpoints after a restart. On success we populate cache + retry the
    // lookup; on failure we fall through to the regional default.
    if (!resolvedEndpoint && userMail && agentName && sourcePath) {
      try {
        if (appAccessToken) {
          const tokenProvider = UserTokenProvider.getInstance();
          const [armToken, discoveryFoundryToken] = await Promise.all([
            tokenProvider.getArmToken(appAccessToken),
            tokenProvider.getFoundryToken(appAccessToken).catch(() => null),
          ]);
          const { agents } = await discoveryService.listUserAgents(
            armToken,
            sourcePath,
            discoveryFoundryToken,
            userMail,
          );
          for (const agent of agents) {
            discoveryService.cacheUserAgentEndpoint(
              userMail,
              agent.agentName,
              sourcePath,
              agent.foundryEndpoint,
            );
          }
          resolvedEndpoint = discoveryService.lookupUserAgentEndpoint(
            userMail,
            agentName,
            sourcePath,
          );
        }
      } catch (e) {
        console.warn(
          '[CredentialMiddleware] Lazy discovery failed:',
          e instanceof Error ? e.message : e,
        );
      }
    }

    const fallbackEndpoint = OfficeResolver.getFoundryEndpoint(region);
    const foundryEndpoint = resolvedEndpoint ?? fallbackEndpoint;

    // Defense-in-depth: even though we never source the endpoint from the
    // request body, the discovered endpoint comes from an ARM API response —
    // enforce a strict host allow-list before binding the OBO credential.
    if (!isAllowedFoundryHost(foundryEndpoint)) {
      console.error(
        `[CredentialMiddleware] Refusing to bind OBO credential to disallowed host: ${foundryEndpoint}`,
      );
      // Fail closed in prod rather than letting the handler fall back to the
      // app identity against its own default endpoint.
      return failClosedResult();
    }

    // App-layer agent access guard (docs/AGENT_ACCESS_CONTROL.md). Runs
    // after agentName/sourcePath/endpoint resolution and before ANY
    // credential selection, so the dev app-identity fallback path is also
    // guarded. This re-checks on every invocation — neither the 24h
    // endpoint trust-anchor cache nor lazy discovery can keep a revoked
    // user invoking. 'unavailable' (enabled + no last-known-good ruleset)
    // blocks too. A denial is POLICY, not credential plumbing: it throws an
    // explicit access-denied PipelineError in EVERY environment (no
    // failClosedResult dev carve-out — that leniency is only for OBO/host
    // plumbing failures).
    if (accessService.isEnabled() && agentName) {
      await accessService.ensureFresh();
      // Only trust the client-supplied source path when endpoint resolution
      // verified the agent exists there under the user's own ARM RBAC;
      // otherwise apply the unresolved-source semantics (must satisfy every
      // rule for this agentName under any source).
      const accessSource = resolvedEndpoint ? sourcePath : null;
      const decision = accessService.evaluateAccess({
        userMail,
        source: accessSource,
        agentName,
      });
      emitAccessAudit({
        user: context.user,
        telemetry: auditTelemetry(context),
        userMail,
        agentName,
        source: accessSource,
        decision: decision.decision,
        reason: decision.reason,
      });
      if (decision.decision !== 'allow') {
        console.error(
          `[CredentialMiddleware] Agent access ${decision.decision} (${decision.reason}); blocking agent invocation`,
        );
        throw agentAccessDenied(decision.decision, decision.reason);
      }
    }

    // Try OBO first for per-user Foundry access, fall back to DefaultAzureCredential
    let userCredential: TokenCredential | undefined;

    try {
      if (!appAccessToken) throw new Error('No OBO token');

      const tokenProvider = UserTokenProvider.getInstance();
      const foundryToken = await tokenProvider.getFoundryToken(appAccessToken);

      userCredential = createFoundryTokenCredential(foundryToken);

      console.log(
        `[CredentialMiddleware] OBO credential acquired, endpoint: ${foundryEndpoint}`,
      );
    } catch (e) {
      // In production, install a credential that throws on use rather than
      // letting the handler silently fall back to its own DefaultAzureCredential.
      // The handler's fallback runs under the app's identity, which has broader
      // RBAC than any individual user — bypassing the per-user RBAC guarantee
      // in AGENT_ACCESS_MANAGEMENT.md §2. Surface as an auth error to the user.
      // Dev leaves userCredential undefined so the handler's fallback works.
      if (process.env.NODE_ENV === 'production') {
        console.error(
          `[CredentialMiddleware] OBO failed in prod for ${foundryEndpoint}; refusing app-identity fallback:`,
          e instanceof Error ? e.message : e,
        );
        userCredential = createDeniedUserCredential();
      } else {
        console.log(
          `[CredentialMiddleware] OBO unavailable (dev), using default credential for ${foundryEndpoint}`,
        );
      }
    }

    return {
      userCredential,
      foundryEndpoint,
    };
  } catch (error) {
    // Deliberate policy errors (the access-denied throw above) must propagate
    // untouched — downgrading them to failClosedResult would reopen the dev
    // app-identity execution path an access denial is meant to block.
    if (error instanceof PipelineError) {
      throw error;
    }
    console.error(
      '[CredentialMiddleware] Failed to acquire credential:',
      error,
    );
    // Fail closed in prod: any unexpected resolution error must not let the
    // handler fall back to the app identity (per-user RBAC bypass). Dev keeps
    // the DefaultAzureCredential fallback so local workflows still run.
    return failClosedResult();
  }
};

/**
 * Factory for model selection middleware that needs access to model and messages.
 */
export const createModelSelectionMiddleware = async (
  context: Partial<ChatContext>,
): Promise<Partial<ChatContext>> => {
  if (!context.model || !context.messages) {
    throw new Error('Model and messages must be parsed before model selection');
  }

  const modelSelector = new ModelSelector();
  const { modelId, modelConfig } = modelSelector.selectModel(
    context.model,
    context.messages,
  );

  // Agent mode — execution inside the Foundry Agent Service — is for REAL
  // agents only:
  // 1. Custom agents always use agent mode
  // 2. Organization/Foundry agents with agentId always use agent mode
  //    Check both the model property AND the model ID prefix (the property may
  //    not survive serialization through conversation storage)
  // (The retired "Agent" search routing, which sent plain-model chats to a
  // hand-made Foundry agent, is normalized away by the validator.)
  const isOrgAgent =
    modelConfig.isOrganizationAgent === true ||
    modelId.startsWith('foundry-') ||
    modelId.startsWith('org-');
  const agentMode =
    modelConfig.isCustomAgent === true ||
    modelId.startsWith('custom-') ||
    (isOrgAgent && !!modelConfig.agentId);

  const selection: Partial<ChatContext> = {
    modelSelector,
    modelId,
    model: modelConfig,
    agentMode,
  };

  // Prompt-agent resolution (docs/AGENT_ACCESS_CONTROL.md): when the
  // agent-access feature is enabled and botId names a stored prompt agent,
  // record the persona on the context and SWAP the model to the admin-chosen
  // OpenAIModels config, so sdk/deploymentName/tokenLimit are real and the
  // configured model actually executes (unlike static org agents, whose
  // baseModelId is client-side cosmetics riding the DeploymentNotFound
  // fallback chain). agentMode stays as computed above (false — prompt
  // agents never carry an agentId) and model.agentId is NEVER set: that
  // would misroute the request into the Foundry execution path.
  //
  // Scoped to requests whose MODEL actually selects the prompt agent
  // (`org-<botId>`) — OR that carry the explicit `agentAttached` signal from
  // the capabilities tray (the user attached the agent to the conversation
  // independent of the model). Without either, conversation.bot is treated
  // as potentially stale: it is sent on every request and, pre-tray,
  // survived model switches that don't go through ModelSelect
  // (WorkflowModelSelect / useModelSelection update the model without
  // clearing bot), so a stale botId must never hijack an explicitly
  // selected different model — in particular it must never swap a
  // byom-/foundry- selection onto an app-hosted deployment. Old clients
  // never send agentAttached, so their stale bots stay inert. The `prompt-`
  // prefix check (ids are server-generated `prompt-<hex>`) also keeps
  // static RAG botIds off the access-service path entirely — no
  // ensureFresh() on their hot path.
  const explicitlyAttached = context.agentAttached === true;
  const accessService = AgentAccessService.getInstance();
  if (
    context.botId?.startsWith('prompt-') &&
    (modelId === `org-${context.botId}` || explicitlyAttached) &&
    accessService.isEnabled()
  ) {
    await accessService.ensureFresh();
    const promptAgent = accessService.getPromptAgentById(context.botId);
    if (promptAgent) {
      selection.promptAgent = promptAgent;
      // Force agentMode off: standard model configs legitimately carry an
      // `agentId` (intelligent-search agent name), and agentMode + agentId
      // would promote the request to executionStrategy='agent' — the exact
      // Foundry misroute a prompt agent must never take.
      selection.agentMode = false;
      const configured = OpenAIModels[promptAgent.modelId as OpenAIModelID] as
        | OpenAIModel
        | undefined;
      if (configured) {
        selection.modelId = configured.id;
        selection.model = configured;
      } else {
        // Admin-pinned model vanished from the config at runtime — keep the
        // existing default-model behavior but make the mismatch loud.
        console.error(
          `[ModelSelectionMiddleware] Prompt agent ${sanitizeForLog(promptAgent.id)} references unknown model '${sanitizeForLog(promptAgent.modelId)}'; keeping default model behavior`,
        );
      }
      console.log(
        `[ModelSelectionMiddleware] Resolved prompt agent ${sanitizeForLog(promptAgent.id)} → model ${sanitizeForLog(selection.modelId ?? modelId)}`,
      );
    }
  }

  // M365 file-backed agent resolution — same shape and same guards as the
  // prompt-agent branch above (a request is one or the other; both key on
  // `org-<botId>`). Differences: `chatModelId: null` means "ride the
  // default" (the agent tracks catalog upgrades), and the RAG retrieval
  // happens later in M365AgentEnricher rather than via a system prompt.
  // Knowledge agents are "uses your model" under explicit attachment: when
  // the tray attached the agent alongside a REAL model, that model wins and
  // the admin chatModelId acts only as the legacy-selection default.
  const legacyM365Selection = modelId === `org-${context.botId}`;
  if (
    context.botId?.startsWith('m365-') &&
    (legacyM365Selection || explicitlyAttached) &&
    accessService.isEnabled()
  ) {
    await accessService.ensureFresh();
    const m365Agent = accessService.getM365AgentById(context.botId);
    if (m365Agent) {
      selection.m365Agent = m365Agent;
      // Same Foundry-misroute protection as prompt agents.
      selection.agentMode = false;
      if (!legacyM365Selection) {
        // Explicit attachment with a real model: retrieval enriches the
        // request's own model — no swap.
      } else if (m365Agent.chatModelId) {
        const configured = OpenAIModels[
          m365Agent.chatModelId as OpenAIModelID
        ] as OpenAIModel | undefined;
        if (configured) {
          selection.modelId = configured.id;
          selection.model = configured;
        } else {
          console.error(
            `[ModelSelectionMiddleware] M365 agent ${sanitizeForLog(m365Agent.id)} references unknown model '${sanitizeForLog(m365Agent.chatModelId)}'; keeping default model behavior`,
          );
        }
      } else {
        const defaultId = getDefaultModel();
        const fallback = OpenAIModels[defaultId as OpenAIModelID] as
          | OpenAIModel
          | undefined;
        if (fallback) {
          selection.modelId = fallback.id;
          selection.model = fallback;
        }
      }
      console.log(
        `[ModelSelectionMiddleware] Resolved m365 agent ${sanitizeForLog(m365Agent.id)} → model ${sanitizeForLog(selection.modelId ?? modelId)}`,
      );
    }
  }

  // Admin-authored org RAG agent resolution — same shape as the prompt/m365
  // branches, keyed on an admin RECORD existing for this botId (`orgr-` ids
  // or overrides of static config ids). Static agents WITHOUT a record keep
  // their historical behavior (client-side baseModelId cosmetics riding the
  // DeploymentNotFound fallback); with a record, the admin-chosen base model
  // (or the catalog default) actually executes. This puts overridden static
  // botIds on the access-service path — deliberate: an override cannot be
  // honored without consulting the store.
  const legacyOrgSelection = modelId === `org-${context.botId}`;
  if (
    context.botId &&
    !context.botId.startsWith('prompt-') &&
    !context.botId.startsWith('m365-') &&
    (legacyOrgSelection || explicitlyAttached) &&
    accessService.isEnabled()
  ) {
    await accessService.ensureFresh();
    const orgRecord = accessService.getOrgAgentById(context.botId);
    if (
      orgRecord &&
      orgRecord.enabled &&
      orgRecord.validation.status === 'ok'
    ) {
      // Same Foundry-misroute protection as prompt agents.
      selection.agentMode = false;
      // Knowledge agents are "uses your model" under explicit attachment:
      // the admin baseModelId only replaces the legacy fake `org-` model.
      if (legacyOrgSelection) {
        const chosenId = orgRecord.baseModelId ?? getDefaultModel();
        const configured = OpenAIModels[chosenId as OpenAIModelID] as
          | OpenAIModel
          | undefined;
        if (configured) {
          selection.modelId = configured.id;
          selection.model = configured;
        } else {
          console.error(
            `[ModelSelectionMiddleware] Org agent ${sanitizeForLog(orgRecord.id)} references unknown model '${sanitizeForLog(chosenId)}'; keeping default model behavior`,
          );
        }
      }
      console.log(
        `[ModelSelectionMiddleware] Resolved org agent ${sanitizeForLog(orgRecord.id)} → model ${sanitizeForLog(selection.modelId ?? modelId)}`,
      );
    }
  }

  return selection;
};

/**
 * Correlation-only telemetry for access-guard audit rows. The guards run
 * BEFORE createTelemetryMiddleware (they can reject the request), so the
 * agent kind/name are not resolved yet — the guard supplies its own agent
 * identity; this just carries the ids that tie the row to the request.
 */
function auditTelemetry(context: Partial<ChatContext>): RequestTelemetry {
  return {
    botId: context.botId,
    conversationId: context.conversationId,
    requestId: context.requestId,
    loopRound: context.mcpLoopRound,
  };
}

/**
 * Builds `context.telemetry` — the per-request agent + correlation context
 * that every Azure Monitor event for this request carries.
 *
 * ⚠ MUST run AFTER createModelSelectionMiddleware and
 * createCredentialMiddleware: it reports what the pipeline ACTUALLY resolved
 * (promptAgent / m365Agent / Foundry agentMode / org RAG agent), not what the
 * client asked for. `agentApplied: false` with a botId means the client sent
 * a bot the server ignored (stale/unattached, deleted, failed validation) —
 * the case that previously logged an indistinguishable BotId.
 *
 * Never throws: telemetry must not be able to fail a chat request.
 */
export const createTelemetryMiddleware = async (
  context: Partial<ChatContext>,
): Promise<Partial<ChatContext>> => {
  const requestId = context.requestId ?? randomUUID();
  const telemetry: RequestTelemetry = {
    botId: context.botId,
    conversationId: context.conversationId,
    requestId,
    loopRound: context.mcpLoopRound,
  };

  try {
    const botId = context.botId;
    if (context.promptAgent) {
      Object.assign(telemetry, {
        agentKind: 'prompt',
        agentName: context.promptAgent.name,
        agentSource: 'admin',
        agentApplied: true,
      } satisfies Partial<RequestTelemetry>);
    } else if (context.m365Agent) {
      Object.assign(telemetry, {
        agentKind: 'm365',
        agentName: context.m365Agent.name,
        agentSource: 'admin',
        agentApplied: true,
      } satisfies Partial<RequestTelemetry>);
    } else if (context.agentMode && context.model?.agentId) {
      // Foundry agent execution path (AgentEnricher → AgentChatHandler).
      Object.assign(telemetry, {
        agentKind: 'foundry',
        agentName: context.model.name || context.model.agentId,
        agentSource: context.agentSourcePath ?? 'catalog',
        agentApplied: true,
      } satisfies Partial<RequestTelemetry>);
    } else if (botId?.startsWith('prompt-')) {
      Object.assign(telemetry, { agentKind: 'prompt', agentApplied: false });
    } else if (botId?.startsWith('m365-')) {
      Object.assign(telemetry, { agentKind: 'm365', agentApplied: false });
    } else if (botId) {
      // Static / admin org RAG agent. RAGEnricher runs for ANY remaining
      // botId and resolves through the same registry (cached), so this
      // mirrors exactly whether retrieval will happen.
      const resolved = await resolveOrgAgentById(botId);
      if (resolved) {
        const accessService = AgentAccessService.getInstance();
        const adminRecord = accessService.isEnabled()
          ? accessService.getOrgAgentById(botId)
          : null;
        Object.assign(telemetry, {
          agentKind: 'rag',
          agentName: resolved.name,
          agentSource: adminRecord ? 'admin' : 'static',
          agentApplied: true,
        } satisfies Partial<RequestTelemetry>);
      } else {
        Object.assign(telemetry, { agentKind: 'rag', agentApplied: false });
      }
    }
  } catch (error) {
    console.warn(
      '[TelemetryMiddleware] Agent resolution for telemetry failed; logging correlation ids only:',
      error instanceof Error ? error.message : error,
    );
  }

  return { requestId, telemetry };
};

/**
 * Counts one chat message against the per-model usage tally
 * (lib/services/limits/modelUsageTally.ts). Storage-free and never throws.
 *
 * Follows the counters' own rules for what a message is: a verified
 * tool-loop continuation is the same message as the turn that started it,
 * and a byom model runs on the user's own account, so neither is counted.
 */
function tallyChatRequest(context: ChatContext, timezone: string): void {
  const userId = context.user?.id;
  if (!userId || !context.modelId) return;
  if (context.modelId.startsWith('byom-')) return;
  if (
    isVerifiedContinuation(
      userId,
      context.mcpLoopRound,
      context.mcpPendingToolCalls,
      continuationServerCount(context),
    )
  ) {
    return;
  }
  recordModelUsage(
    userId,
    context.modelId,
    { requests: 1 },
    { series: context.model?.series, timezone },
  );
}

/**
 * Resolves admin-configured usage limits for this caller and REJECTS the
 * request when one is exceeded (docs/LIMITS.md).
 *
 * ⚠ MUST run LAST in buildChatContext, after createCredentialMiddleware.
 * Three reasons, all load-bearing:
 *  1. `modelId`/`model` are final here — including byom and prompt-agent
 *     swaps — so a per-model limit is checked against the model that will
 *     actually be served, not the one the client asked for.
 *  2. `searchMode` / `interpreterMode` / `mcpServers` are populated, so the
 *     feature gates can see what this request will actually do.
 *  3. Nothing after it in buildChatContext can throw (only metrics init and
 *     a console.log follow), so a counter reservation can never be stranded
 *     by a later stage failing. The chat route's catch block receives only
 *     the error and never the context, so a compensating release() called
 *     from there would be unreachable — running last removes the need for one.
 *
 * Fails OPEN on any internal error: a quota is a cost control, and a storage
 * blip must not become a chat outage. Denials are surfaced as
 * RATE_LIMIT_QUOTA_EXCEEDED, which the route maps to 403 (NOT 429 — see the
 * comment there).
 */
export async function createLimitsMiddleware(
  context: ChatContext,
): Promise<Partial<ChatContext>> {
  try {
    const policy = await currentPolicy();
    // No policy authored (or never loaded): everything resolves to the
    // compiled catalog defaults, i.e. unlimited — nothing to check or count.
    if (policy === null) {
      tallyChatRequest(context, 'UTC');
      return {};
    }

    const principal = buildPrincipal({ user: context.user } as Session);
    const modelId = context.modelId;
    const series = context.model?.series;
    // The delegations this principal is inside — scanned ONCE here and
    // threaded through every resolution below (and, via ChatContext.limits,
    // through the tool budgets later in the request). Before this each of
    // the ~16 cell resolutions per request rescanned every jurisdiction.
    const active = activeDelegationIds(policy, principal);

    // byom models run against the USER'S OWN Foundry account under their own
    // OBO token and cost the org nothing, so per-model caps are skipped
    // unless an admin opts in.
    const byomExempt =
      !policy?.countByomUsage && (modelId?.startsWith('byom-') ?? false);

    const gates: Array<[string, boolean]> = [
      ['feature.webSearch.enabled', isSearchActive(context.searchMode)],
      [
        'feature.codeInterpreter.enabled',
        context.interpreterMode !== undefined &&
          context.interpreterMode !== InterpreterMode.OFF,
      ],
      ['feature.mcp.enabled', (context.mcpServers?.length ?? 0) > 0],
    ];

    // Model availability first: it is the limit an admin is most likely to
    // have set, and the clearest thing to tell a user.
    if (!byomExempt) {
      const modelGate = checkGate(
        policy,
        principal,
        'model.allowed',
        modelId,
        series,
        active,
      );
      throwIfDenied(modelGate, context);
    }

    for (const [limitKey, inUse] of gates) {
      if (!inUse) continue;
      throwIfDenied(
        checkGate(policy, principal, limitKey, undefined, undefined, active),
        context,
      );
    }

    // Documents on the message being sent (the composer checks the same
    // number before upload; this is the server-side control). Only the
    // newest message: earlier turns were admitted when they were sent.
    const documentCount = countDocumentAttachments(context.messages?.at(-1));
    if (documentCount > 0) {
      throwIfDenied(
        checkCeiling(
          policy,
          principal,
          'feature.upload.documentsPerMessage',
          documentCount,
          active,
        ),
        context,
      );
    }

    // ── Counters. `chat.messagesPerDay`, `model:<id>.requests` and
    //    `family:<series>.requests` are CONJUNCTIVE — all must pass — and are
    //    debited in ONE compare-and-swap so a request can never consume one
    //    budget without the other.
    //
    //    An MCP tool-loop continuation is the same logical message as the turn
    //    that started it, so only round 0 is counted; otherwise a single
    //    question costs a user five messages. "Continuation" is decided by
    //    the server-signed token on every pending call, NOT by the client's
    //    round counter alone — a bare `mcpLoopRound: 1` used to skip every
    //    counter (lib/services/limits/continuationToken.ts). A round that
    //    fails verification is metered as a new message, never rejected.
    let dayCounters: Readonly<Record<string, number>> | undefined;
    // No subject id → nothing to count under (the same fail-open guardLimit
    // takes); gates above still applied. Unreachable with Entra in practice.
    const countable = principal.userId !== '';
    const isToolLoopContinuation = isVerifiedContinuation(
      principal.userId,
      context.mcpLoopRound,
      context.mcpPendingToolCalls,
      continuationServerCount(context),
    );
    if (!isToolLoopContinuation && countable) {
      const cells = [
        ...meteredCells(
          policy,
          principal,
          'chat.messagesPerDay',
          undefined,
          undefined,
          active,
        ),
        ...(byomExempt
          ? []
          : meteredCells(
              policy,
              principal,
              'model.requests',
              modelId,
              series,
              active,
            )),
      ];
      if (cells.length > 0) {
        const reservation = await reserve(
          principal.userId,
          'day',
          cells.map((cell) => ({
            cell: counterCellName(cell),
            cost: 1,
            limit: cell.value as number,
            limitKey: cell.limitKey,
            source: cell.source,
            cap: capOf(cell),
            ...(cell.modelId ? { modelId: cell.modelId } : {}),
            ...(cell.series ? { series: cell.series } : {}),
          })),
          {
            timezone: policy?.timezone ?? 'UTC',
            failMode: policy?.failMode ?? 'open',
          },
        );
        dayCounters = reservation.counters;
        if (!reservation.allowed && reservation.denial) {
          throwIfDenied(
            applyMode(policy, principal, {
              limitKey: reservation.denial.limitKey,
              limit: reservation.denial.limit,
              used: reservation.denial.used,
              ...(reservation.denial.unavailable ? { unavailable: true } : {}),
              resetAt: reservation.denial.resetAt,
              source: (reservation.denial.source ??
                'global') as ResolvedLimit['source'],
              ...(reservation.denial.modelId
                ? { modelId: reservation.denial.modelId }
                : {}),
              ...(reservation.denial.series
                ? { series: reservation.denial.series }
                : {}),
            }),
            context,
          );
        }
      }
    }

    // Pre-flight token budget: read-only, and only reaches storage when a
    // token limit is actually configured for this principal. Soft by nature —
    // see lib/services/limits/tokenDebit.ts.
    if (!isToolLoopContinuation && countable) {
      // The day ledger was just read (and written) by the reservation above;
      // the pre-flight reuses it rather than downloading the same blob again.
      const overBudget = await checkTokenBudget(context.user, {
        dayCounters,
        active,
      });
      if (overBudget) {
        throwIfDenied(
          applyMode(policy, principal, {
            limitKey: overBudget.limitKey,
            limit: overBudget.limit,
            used: overBudget.used,
            ...(overBudget.unavailable ? { unavailable: true } : {}),
            resetAt: resetAt(
              overBudget.limitKey === 'chat.tokensPerMonth' ? 'month' : 'day',
              policy?.timezone ?? 'UTC',
            ),
            source: overBudget.source,
          }),
          context,
        );
      }
    }

    // Every check passed (or was only observed): this message will be
    // served. Tallied for everyone, capped or not, so the admin views can
    // say how a model is used by the unlimited majority too.
    tallyChatRequest(context, policy.timezone);

    // Ceilings downstream code CLAMPS to rather than rejecting on.
    const ceilings: Record<string, number> = {};
    for (const key of ['feature.mcp.roundsPerRequest']) {
      const value = effectiveCeiling(policy, principal, key, active);
      if (value !== undefined) ceilings[key] = value;
    }

    // Precompute which fallback targets this caller is blocked from, so a
    // DeploymentNotFound retry cannot silently reroute to a model an admin
    // denied them. `isModelBlocked` resolves the ONE merged model + family
    // availability cell (resolveModelGate) — the same resolution `checkGate`
    // uses at send time and `/api/models` uses in the picker (docs/LIMITS.md
    // "Model approval") — so a family-level `model.allowed=false` keeps
    // every member out of the fallback chain unless a model rule overrides
    // it, exactly as the send decides. Pure resolution — no storage, no
    // per-model round trip.
    // Candidates = the chain plus the targets the requested model declares
    // (fallbackModelIds), which getFallbackModel tries first.
    const fallbackCandidateIds = [
      ...new Set([
        ...getDeclaredFallbackIds([context.modelId]),
        ...getFallbackChain(),
      ]),
    ];
    const blockedModelIds = policy
      ? fallbackCandidateIds.filter((id) =>
          isModelBlocked(
            policy,
            principal,
            id,
            OpenAIModels[id as OpenAIModelID]?.series,
            active,
          ),
        )
      : [];

    return {
      limits: {
        policy,
        principal,
        active,
        ceilings,
        blockedModelIds,
        ...(byomExempt ? { byomExempt } : {}),
      },
    };
  } catch (error) {
    if (error instanceof PipelineError) throw error;
    // FAIL OPEN — see the module docblock in LimitsService.
    console.error(
      `[limits] middleware FAIL-OPEN (request allowed): ${sanitizeForLog(error)}`,
    );
    return {};
  }
}

function isSearchActive(searchMode: SearchMode | undefined): boolean {
  return searchMode !== undefined && searchMode !== SearchMode.OFF;
}

/**
 * Converts a denial into the pipeline error the route renders. Observe mode
 * never reaches here with `allowed: false`, so the mode switch stays in one
 * place (applyMode) rather than being re-implemented per call site.
 */
function throwIfDenied(result: LimitCheckResult, context: ChatContext): void {
  if (result.allowed || !result.denial) return;
  const { denial } = result;
  // The MESSAGE is what the user reads (ApiError.getUserMessage surfaces it
  // verbatim for rate-limit codes); the METADATA is for support and the
  // client's error card. The internal limit key stays out of the sentence.
  throw PipelineError.critical(
    ErrorCode.RATE_LIMIT_QUOTA_EXCEEDED,
    denialMessage(denial),
    {
      limitKey: denial.limitKey,
      limit: denial.limit,
      ...(denial.used !== undefined ? { used: denial.used } : {}),
      ...(denial.resetAt ? { resetAt: denial.resetAt } : {}),
      ...(denial.modelId ? { modelId: denial.modelId } : {}),
      ...(denial.series ? { series: denial.series } : {}),
      requestModelId: context.modelId,
    },
  );
}

/**
 * Builds the initial ChatContext from a NextRequest.
 * Applies all standard middleware and returns a fully initialized context.
 */
/**
 * Resolves the throughput (TPM) limit of the deployment that will serve this
 * request, so downstream stages plan requests within its admission ceiling
 * (lib/utils/shared/modelThroughput.ts). Without it a large-file turn on a
 * small deployment is rejected with 429 on every attempt and the client
 * silently ends the turn on a fallback model.
 *
 * Runs after createCredentialMiddleware (the model is final). Only catalog
 * models are looked up — agents, custom-source and local models have no app
 * deployment to measure. The region mirrors StandardChatService's routing:
 * EU users always EU, otherwise the requested hosting region, otherwise the
 * user's home region (US when unknown). Never throws.
 */
export async function createThroughputMiddleware(
  context: Partial<ChatContext>,
): Promise<Partial<ChatContext>> {
  const modelId = context.modelId;
  // Catalog-only: byom-/org-/custom-/local ids are never catalog keys.
  if (!modelId || !OpenAIModels[modelId as OpenAIModelID]) return {};
  if (context.model?.isCustomSourceModel) return {};
  const userRegion = context.user?.region as UserRegion | undefined;
  const region =
    resolveChatRegion(userRegion, context.hostedRegion) ?? userRegion ?? 'US';
  const servingTokensPerMinute = await resolveServingTokensPerMinute(
    modelId,
    region,
  );
  if (servingTokensPerMinute === undefined) return {};
  console.log(
    `[ThroughputMiddleware] ${sanitizeForLog(modelId)} in ${region}: ${servingTokensPerMinute} TPM`,
  );
  return { servingTokensPerMinute };
}

export async function buildChatContext(req: NextRequest): Promise<ChatContext> {
  // Apply initial middleware
  let context = await applyMiddleware(req, [
    authMiddleware,
    requestParsingMiddleware,
  ]);

  // Keep the raw request on the context: request-bound in-process tools
  // (builtin M365 executor) mint delegated Graph tokens from it.
  context.request = req;

  // Group-membership warm-up MUST precede createCredentialMiddleware and
  // createLimitsMiddleware: both evaluate group-scoped rules via sync cache
  // reads (getCachedGroupIdsForMail / getCachedGroupIdsForUser). Never
  // throws; a no-op while the 10-minute TTL holds.
  await resolveUserGroupIds(req, context.session ?? null);

  // Apply middleware that depends on previous middleware
  context = {
    ...context,
    ...createRateLimitMiddleware(context),
  };

  // Build system prompt after auth (so user info is available)
  context = {
    ...context,
    ...createSystemPromptMiddleware(context),
  };

  context = {
    ...context,
    ...createContentAnalysisMiddleware(context),
  };

  context = {
    ...context,
    ...(await createModelSelectionMiddleware(context)),
  };

  // Acquire per-user OBO credentials for Foundry agent calls (after model selection)
  context = {
    ...context,
    ...(await createCredentialMiddleware(context, req)),
  };

  // Deployment throughput ceiling for request planning (model is final).
  context = {
    ...context,
    ...(await createThroughputMiddleware(context)),
  };

  context = {
    ...context,
    ...(await createTelemetryMiddleware(context)),
  };

  // Usage limits LAST: the model is final, the feature flags are populated,
  // and nothing after this can throw. See createLimitsMiddleware.
  context = {
    ...context,
    ...(await createLimitsMiddleware(context)),
  };

  // Initialize metrics
  context.metrics = {
    startTime: Date.now(),
    stageTimings: new Map(),
  };

  console.log('[Middleware] ChatContext built:', {
    modelId: context.modelId,
    messageCount: context.messages.length,
    contentTypes: Array.from(context.contentTypes),
    hasFiles: context.hasFiles,
    hasImages: context.hasImages,
    hasAudio: context.hasAudio,
    botId: context.botId,
    searchMode: context.searchMode,
    agentMode: context.agentMode,
  });

  return context;
}
