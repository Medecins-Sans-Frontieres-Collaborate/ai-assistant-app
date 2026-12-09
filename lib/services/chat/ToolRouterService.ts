import {
  type AuxiliaryModelExecutor,
  AuxiliaryUnavailableError,
} from '@/lib/services/auxiliary/AuxiliaryModelExecutor';
import { AuxiliaryCompletionService } from '@/lib/services/auxiliary/auxiliaryCompletion';
import { matchesAuxiliarySchema } from '@/lib/services/auxiliary/schemaValidation';
import {
  type AuxiliaryOperation,
  DEFAULT_AUXILIARY_ROUTING_MODEL,
} from '@/lib/services/auxiliary/types';
import {
  MAX_SEARCH_SITES,
  agentSearchGuidancePrompt,
  normalizeSearchSites,
  restrictQueriesToSites,
} from '@/lib/services/chat/routing/agentSearchGuidance';
import {
  DOCUMENT_TRANSLATION_CALL_TOKENS,
  DOCUMENT_TRANSLATION_DECISION_TIMEOUT_MS,
  DOCUMENT_TRANSLATION_DECISION_TOKENS,
  WANTS_DOCUMENT_TRANSLATION_FIELD,
  WANTS_DOCUMENT_TRANSLATION_SCHEMA,
  documentTranslationIntentPrompt,
} from '@/lib/services/chat/routing/documentTranslationIntent';
import {
  STRUCTURED_DECISION_FALLBACK_TIMEOUT_MS,
  type StructuredDecisionFallback,
} from '@/lib/services/chat/routing/structuredDecisionFallback';
import {
  SkillRoutingEntry,
  selectedSkillIds,
  skillRoutingPrompt,
  skillRoutingSchema,
} from '@/lib/services/skills/skillRouting';
import { SKILL_LIMITS } from '@/lib/services/skills/types';

import type { AuxiliaryFailureReason } from '@/types/chat';
import type { AuxiliaryUsageSink } from '@/types/chat';
import {
  Message,
  ToolRouterRequest,
  ToolRouterResponse,
  ToolType,
} from '@/types/chat';
import { WEB_SEARCH_CATEGORIES, isWebSearchCategory } from '@/types/webSearch';

import { TrimTarget, WORDS_PER_PAGE } from './tools/documentTrim/trimDetector';

import { SpanStatusCode, trace } from '@opentelemetry/api';
import { OpenAI } from 'openai';

/** Classifier output for the document-trim intent (strict schema). */
interface TrimClassification {
  lengthLimitIsForNewDeliverable: boolean;
  isLengthReductionRequest: boolean;
  isLengthIncreaseRequest: boolean;
  targetIsAttachedDocument: boolean;
  targetValue: number;
  targetUnit: 'words' | 'characters' | 'pages' | 'percent_to_keep' | 'none';
}

const TRIM_CLASSIFY_SCHEMA = {
  type: 'object',
  properties: {
    // First on purpose: the model commits to "what is this length about?"
    // before it can pattern-match "4 pages" + attached file into a trim.
    lengthLimitIsForNewDeliverable: {
      type: 'boolean',
      description:
        'True when the length mentioned is a LIMIT for NEW content the assistant is asked to write — a report, memo, review, analysis or summary built from the documents (e.g. "maximum four pages", "en 2 pages max"). False when the user asks to shorten the attached file itself.',
    },
    isLengthReductionRequest: {
      type: 'boolean',
      description:
        'True ONLY when the last user message asks to reduce/shorten something to an explicit target length.',
    },
    isLengthIncreaseRequest: {
      type: 'boolean',
      description:
        'True ONLY when the last user message asks to lengthen/expand the attached document to an explicit target length (e.g. "étoffe ce document à 3000 mots", "double its length").',
    },
    targetIsAttachedDocument: {
      type: 'boolean',
      description:
        'True when the thing being shortened is the attached document file itself. False when it is text written or pasted directly into the conversation (a draft the user typed, a previous assistant reply, quoted text).',
    },
    targetValue: {
      type: 'number',
      description:
        'The numeric target (word/character/page count, or percent of the original length to reach — below 100 to reduce, above 100 to expand, e.g. 200 for "double it"). 0 when not a length-change request.',
    },
    targetUnit: {
      type: 'string',
      enum: ['words', 'characters', 'pages', 'percent_to_keep', 'none'],
      description: '"none" when not a length-change request.',
    },
  },
  required: [
    'lengthLimitIsForNewDeliverable',
    'isLengthReductionRequest',
    'isLengthIncreaseRequest',
    'targetIsAttachedDocument',
    'targetValue',
    'targetUnit',
  ],
  additionalProperties: false,
} as const;

/**
 * ToolRouterService
 *
 * Determines which tools are needed using the auxiliary routing policy.
 * Defaults to GPT-5.6 Luna unless an administrator overrides the selection.
 */
/**
 * Legacy classifier for isolated/injectable clients. Production resolves the
 * environment's auxiliary policy and actual deployment capabilities instead.
 */
export const AUXILIARY_ROUTER_MODEL = DEFAULT_AUXILIARY_ROUTING_MODEL;

/** Thrown when a region-pinned call has no regional client to run on. */
export class AuxiliaryEndpointMissingError extends Error {
  constructor(public readonly region: 'US' | 'EU') {
    super(
      `No ${region} auxiliary model endpoint configured. Set AZURE_AI_FOUNDRY_ENDPOINT_${region} (or AZURE_OPENAI_ENDPOINT_${region}), or declare AZURE_DEFAULT_REGION=${region} when the default endpoints live there.`,
    );
    this.name = 'AuxiliaryEndpointMissingError';
  }
}

/**
 * Classifies a failed auxiliary call so the log line names the remedy
 * instead of a bare SDK message. A 404 on a region-pinned call almost
 * always means the account behind that region has no
 * AUXILIARY_ROUTER_MODEL deployment; 401/403 means the app identity lacks
 * a data-plane role on that account.
 */
export function describeAuxiliaryFailure(
  error: unknown,
  region?: 'US' | 'EU',
): { reason: AuxiliaryFailureReason; message: string } {
  const where = region
    ? `the ${region} auxiliary endpoint`
    : 'the default endpoint';
  if (error instanceof AuxiliaryUnavailableError) {
    const reason: AuxiliaryFailureReason = [
      'endpoint_missing',
      'deployment_missing',
      'unauthorized',
      'timeout',
    ].includes(error.reason)
      ? (error.reason as AuxiliaryFailureReason)
      : 'provider';
    return {
      reason,
      message: `Configured auxiliary model chain unavailable on ${where} (${error.reason}). Check Models and readiness in Admin.`,
    };
  }
  if (error instanceof AuxiliaryEndpointMissingError) {
    return { reason: 'endpoint_missing', message: error.message };
  }
  const status =
    typeof error === 'object' && error !== null && 'status' in error
      ? Number((error as { status?: unknown }).status)
      : undefined;
  const text = error instanceof Error ? error.message : String(error);
  if (status === 404 || /DeploymentNotFound/i.test(text)) {
    return {
      reason: 'deployment_missing',
      message: `${AUXILIARY_ROUTER_MODEL} is not deployed on ${where} (${text}). Deploy it in that account.`,
    };
  }
  if (status === 401 || status === 403) {
    return {
      reason: 'unauthorized',
      message: `The app identity cannot call ${where} (${status}): grant it a Cognitive Services data-plane role on that account. (${text})`,
    };
  }
  if (
    (error instanceof Error && /abort/i.test(error.name)) ||
    /timed? ?out|APIConnectionTimeoutError/i.test(text)
  ) {
    return { reason: 'timeout', message: `${where} timed out: ${text}` };
  }
  return { reason: 'provider', message: `${where} failed: ${text}` };
}

export class ToolRouterService {
  private tracer = trace.getTracer('tool-router-service');

  /** The shared helper-model path on the executor; absent without one. */
  private readonly completions?: AuxiliaryCompletionService;

  constructor(
    private openAIClient: OpenAI,
    private regionalClient?: (region: 'US' | 'EU') => OpenAI | undefined,
    executor?: AuxiliaryModelExecutor,
  ) {
    this.completions = executor
      ? new AuxiliaryCompletionService(executor)
      : undefined;
  }

  /**
   * One auxiliary decision call, through the shared helper-model path
   * (AuxiliaryCompletionService): the region's auxiliary chain, then the
   * caller's chat-model fallback when supplied, both held to
   * acceptDecision. Without an executor (readiness probe capture, tests)
   * the plain regional client stands in for the chain.
   *
   * @throws The ORIGINAL auxiliary error when no path produced a valid
   *         decision, so the caller's degraded-routing log names the cause.
   */
  private async complete(
    region: 'US' | 'EU' | undefined,
    operation: AuxiliaryOperation,
    params: OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming,
    options?: {
      signal?: AbortSignal;
      timeout?: number;
      onUsage?: AuxiliaryUsageSink;
      fallback?: StructuredDecisionFallback;
    },
  ): Promise<OpenAI.Chat.Completions.ChatCompletion> {
    const completions =
      this.completions ??
      new AuxiliaryCompletionService(undefined, () => this.clientFor(region));
    const answer = await completions.completeJson({
      operation,
      region: region ?? 'EU',
      params,
      accept: (response) =>
        ToolRouterService.acceptDecision(operation, params, response),
      timeoutMs: options?.timeout ?? SKILL_LIMITS.routingTimeoutMs,
      // A chat model may be large; it keeps its own budget rather than
      // whatever the auxiliary chain left over.
      fallbackTimeoutMs: STRUCTURED_DECISION_FALLBACK_TIMEOUT_MS,
      signal: options?.signal,
      onUsage: options?.onUsage,
      fallback: options?.fallback,
    });
    if (answer.source === 'chat_model')
      ToolRouterService.markDecidedBy(operation, 'chat_model');
    return answer.value;
  }

  /**
   * Records which model made a decision on the active span. Telemetry is
   * best-effort: a tracing failure must never discard a valid decision.
   */
  private static markDecidedBy(
    operation: AuxiliaryOperation,
    decider: 'chat_model',
  ): void {
    try {
      trace
        .getActiveSpan?.()
        ?.setAttribute(`tool_router.${operation}_decided_by`, decider);
    } catch {
      // Tracing unavailable; the log line above already names the decider.
    }
  }

  /**
   * Accepts a decision response only when it is a JSON object of the
   * requested shape: the schema and the operation's required booleans.
   * For 'tools', two fields may degrade on their own without cancelling
   * the rest of the reply: the skills field is left out of the check
   * altogether, and the whole-file translation answer may be absent when
   * it only rides along (omittableToolFields). Shared by the auxiliary
   * chain and the chat-model fallback so both are held to the same
   * contract.
   *
   * @returns The response, or undefined when it must be rejected.
   */
  private static acceptDecision(
    operation: AuxiliaryOperation,
    params: OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming,
    response: OpenAI.Chat.Completions.ChatCompletion,
  ): OpenAI.Chat.Completions.ChatCompletion | undefined {
    const text = response.choices[0]?.message.content;
    if (!text) return undefined;
    try {
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== 'object') return undefined;
      if (
        params.response_format?.type === 'json_schema' &&
        params.response_format.json_schema.schema
      ) {
        const schema = params.response_format.json_schema.schema;
        if (operation === 'tools') {
          const value = { ...parsed };
          delete value.relevantSkills;
          const properties = {
            ...(schema.properties as Record<string, unknown>),
          };
          delete properties.relevantSkills;
          const omittable = ToolRouterService.omittableToolFields(params);
          const required = (schema.required as string[]).filter(
            (key) => key !== 'relevantSkills' && !omittable.includes(key),
          );
          if (
            !matchesAuxiliarySchema(value, {
              ...schema,
              properties,
              required,
            })
          )
            return undefined;
        } else if (!matchesAuxiliarySchema(parsed, schema)) return undefined;
      }
      if (operation === 'skills' && !Array.isArray(parsed.relevantSkills))
        return undefined;
      // A 'tools' call that asks only whether the turn wants a whole-file
      // translation (classifyDocumentTranslation) declares no search field;
      // its one boolean is already held by the schema check above.
      if (
        operation === 'tools' &&
        ToolRouterService.decidesWebSearch(params) &&
        typeof parsed.needsWebSearch !== 'boolean'
      )
        return undefined;
      if (
        operation === 'trim' &&
        (typeof parsed.isLengthReductionRequest !== 'boolean' ||
          typeof parsed.targetIsAttachedDocument !== 'boolean')
      )
        return undefined;
      return response;
    } catch {
      return undefined;
    }
  }

  /**
   * The fields a 'tools' reply may leave out without being rejected. The
   * whole-file translation answer is one when it rides along with the
   * search decision (determineTool): it is read on its own afterwards, and
   * a reply without it carries no translation answer while its search and
   * code decisions stand. A value that is present must still be a boolean.
   * In the one-field call (classifyDocumentTranslation) the field is the
   * decision, and stays required.
   *
   * @param params - The decision call as sent.
   * @returns The names of the fields whose absence is accepted.
   */
  private static omittableToolFields(
    params: OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming,
  ): string[] {
    return ToolRouterService.decidesWebSearch(params)
      ? [WANTS_DOCUMENT_TRANSLATION_FIELD]
      : [];
  }

  /**
   * Whether a decision call asks for `needsWebSearch`: every call without
   * a schema, and every schema that declares the field.
   */
  private static decidesWebSearch(
    params: OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming,
  ): boolean {
    if (params.response_format?.type !== 'json_schema') return true;
    const properties = params.response_format.json_schema.schema?.properties;
    return (
      !properties ||
      Object.hasOwn(properties as Record<string, unknown>, 'needsWebSearch')
    );
  }

  private warnedUsFallback = false;

  /**
   * EU-pinned requests never fall back to the unpinned default client — EU
   * is the residency-constrained direction. A US pin without a US client
   * uses the default set, exactly as chat does for US users
   * (resolveChatRegion → null → default clients); US data may flow to the
   * default endpoints wherever they live.
   */
  private clientFor(region?: 'US' | 'EU'): OpenAI {
    if (!region) return this.openAIClient;
    const client = this.regionalClient?.(region);
    if (client) return client;
    if (region === 'US') {
      if (!this.warnedUsFallback) {
        this.warnedUsFallback = true;
        console.warn(
          '[ToolRouterService] No US auxiliary endpoint configured; US-pinned routing uses the default endpoint.',
        );
      }
      return this.openAIClient;
    }
    throw new AuxiliaryEndpointMissingError(region);
  }

  /**
   * Skills-only fallback for turns without a normal router call. Uses the
   * same catalog contract as determineTool, never executes search or code.
   * Returns degraded on timeout/provider failure so explicit skills survive.
   */
  async determineSkills(request: {
    timeoutMs?: number;
    onUsage?: AuxiliaryUsageSink;
    messages: Message[];
    currentMessage: string;
    skillCatalog: SkillRoutingEntry[];
    signal?: AbortSignal;
    region?: 'US' | 'EU';
  }): Promise<
    Pick<
      ToolRouterResponse,
      'relevantSkills' | 'degraded' | 'degradedReason' | 'degradedRegion'
    >
  > {
    const catalog = request.skillCatalog.slice(
      0,
      SKILL_LIMITS.maxRouterCatalog,
    );
    if (!catalog.length) return { relevantSkills: [] };
    try {
      const recent = this.getRecentMessages(request.messages, 6);
      const response = await this.complete(
        request.region,
        'skills',
        {
          model: AUXILIARY_ROUTER_MODEL,
          messages: [
            {
              role: 'system',
              content:
                'Select useful organization skills.' +
                skillRoutingPrompt(catalog),
            },
            ...recent.slice(0, -1).map((message) => ({
              role:
                message.role === 'assistant'
                  ? ('assistant' as const)
                  : ('user' as const),
              content: this.extractTextContent(message.content).slice(0, 6000),
            })),
            { role: 'user', content: request.currentMessage.slice(0, 12000) },
          ],
          reasoning_effort: 'minimal',
          max_completion_tokens: 256,
          response_format: {
            type: 'json_schema',
            json_schema: {
              name: 'skill_selection',
              strict: true,
              schema: {
                type: 'object',
                properties: { relevantSkills: skillRoutingSchema(catalog) },
                required: ['relevantSkills'],
                additionalProperties: false,
              },
            },
          },
        },
        {
          signal: request.signal,
          timeout: Math.max(
            1,
            Math.min(
              SKILL_LIMITS.routingTimeoutMs,
              request.timeoutMs ?? SKILL_LIMITS.routingTimeoutMs,
            ),
          ),
          onUsage: request.onUsage,
        },
      );
      const result = JSON.parse(
        response.choices[0]?.message?.content || 'null',
      );
      if (!Array.isArray(result?.relevantSkills))
        throw new Error('Missing skill selection');
      return {
        relevantSkills: selectedSkillIds(result.relevantSkills, catalog),
      };
    } catch (error) {
      const failure = describeAuxiliaryFailure(error, request.region);
      console.error(
        `[ToolRouterService] Skill selection unavailable (${failure.reason}): ${failure.message}`,
      );
      return {
        relevantSkills: [],
        degraded: true,
        degradedReason: failure.reason,
        degradedRegion: request.region,
      };
    }
  }

  /**
   * Decides ONE thing for a turn on which the tool router does not
   * otherwise run: whether the user's last message asks for an attached
   * file to be translated as a whole file. Same wording and same schema
   * field as determineTool asks with `documentTranslationCandidates`
   * (documentTranslationIntent.ts), so the two cannot drift apart.
   *
   * One helper-model call on the routing chain ('tools' operation), and
   * best-effort: a short deadline (DOCUMENT_TRANSLATION_DECISION_TIMEOUT_MS)
   * and no second chance on the user's chat model. These are turns that
   * asked for no tool, and a failure only means the tool is not offered,
   * so the turn is not held back for a full chat-model call to decide it.
   *
   * @param request.messages - The conversation; only the last few messages
   *   are sent, and the last one is replaced by `currentMessage`.
   * @param request.currentMessage - The text of the user's last message.
   * @param request.candidates - The files the tool could translate, made
   *   safe for a prompt (fileNameForModel). Empty: no call is made.
   * @returns True or false as the model decided; null when there was
   *   nothing to ask, or the call failed or timed out. A failure is logged
   *   with its kind only (no message text) and never thrown: the caller
   *   treats null as "not asked".
   */
  async classifyDocumentTranslation(request: {
    onUsage?: AuxiliaryUsageSink;
    messages: Message[];
    currentMessage: string;
    candidates: readonly string[];
    region?: 'US' | 'EU';
    signal?: AbortSignal;
  }): Promise<boolean | null> {
    if (request.candidates.length === 0) return null;
    try {
      const recentMessages = this.getRecentMessages(request.messages, 6);
      const lastIndex = recentMessages.length - 1;
      const response = await this.complete(
        request.region,
        'tools',
        {
          model: AUXILIARY_ROUTER_MODEL,
          messages: [
            {
              role: 'system' as const,
              content: `You decide one thing about the user's LAST message.\n\n${documentTranslationIntentPrompt(request.candidates)}`,
            },
            ...recentMessages.map((msg, index) => ({
              role: msg.role as 'user' | 'assistant' | 'system',
              content:
                index === lastIndex
                  ? request.currentMessage
                  : typeof msg.content === 'string'
                    ? msg.content
                    : this.extractTextContent(msg.content),
            })),
            ...(recentMessages.length === 0
              ? [{ role: 'user' as const, content: request.currentMessage }]
              : []),
          ],
          reasoning_effort: 'minimal',
          max_completion_tokens: DOCUMENT_TRANSLATION_CALL_TOKENS,
          response_format: {
            type: 'json_schema',
            json_schema: {
              name: 'document_translation_intent',
              strict: true,
              schema: {
                type: 'object',
                properties: {
                  [WANTS_DOCUMENT_TRANSLATION_FIELD]:
                    WANTS_DOCUMENT_TRANSLATION_SCHEMA,
                },
                required: [WANTS_DOCUMENT_TRANSLATION_FIELD],
                additionalProperties: false,
              },
            },
          },
        },
        {
          signal: request.signal,
          timeout: DOCUMENT_TRANSLATION_DECISION_TIMEOUT_MS,
          onUsage: request.onUsage,
        },
      );
      const parsed = JSON.parse(response.choices[0]?.message?.content || '{}');
      const wanted = parsed?.[WANTS_DOCUMENT_TRANSLATION_FIELD];
      return typeof wanted === 'boolean' ? wanted : null;
    } catch (error) {
      // The turn goes on without the tool. The failure kind names the
      // remedy; the message text is left out so no user content is logged.
      const failure = describeAuxiliaryFailure(error, request.region);
      console.error(
        `[ToolRouterService] Whole-file translation decision unavailable (${failure.reason}); the tool is not offered this turn`,
      );
      return null;
    }
  }

  /**
   * Multilingual intent classification for the dedicated document-trim
   * pipeline. Called ONLY when the factual precondition holds (a trimmable
   * document is attached to the conversation) — the classifier answers the
   * language-dependent half: did the user ask to reduce that document to a
   * target length, and what is the target? Users write in any of the app's
   * 33 languages, so this is deliberately an LLM call, not a keyword match.
   *
   * Returns a resolved TrimTarget, or null (not a trim request, or the
   * classifier failed — the turn then degrades to normal routing).
   */
  async classifyDocumentTrim(request: {
    onUsage?: AuxiliaryUsageSink;
    messages: Message[];
    currentMessage: string;
    documentFilename: string;
    region?: 'US' | 'EU';
    signal?: AbortSignal;
    /** The user's chat model, used if the auxiliary chain fails. */
    decisionFallback?: StructuredDecisionFallback;
  }): Promise<TrimTarget | null> {
    try {
      const recentMessages = this.getRecentMessages(request.messages, 6);
      const lastIndex = recentMessages.length - 1;

      const systemPrompt = `You classify whether the user's LAST message asks to REDUCE (or, the mirror case, EXPAND) an attached document to a target length. The attached document is: ${request.documentFilename}

Users write in ANY language — classify by MEANING, never by keywords.

isLengthReductionRequest is true ONLY when the message asks to shorten/trim/condense something AND gives an explicit target:
- a count of words, characters, or pages ("à 6000 mots", "auf 3000 Wörter kürzen", "reducir a 5 páginas"), or
- a fraction/percentage of the original ("cut it in half" → 50 percent_to_keep; "reduce by 30%" → 70 percent_to_keep; "देखें आधा कर दो" → 50 percent_to_keep).
Follow-up phrasings count when the conversation shows a pending trim request ("please do it", "vas-y").

It is FALSE for: summarizing, critiquing, translating, expanding, formatting, questions about the document, or length mentions that are not reduction targets ("the doc is 6000 words — fix the typos").
It is also FALSE when the length is a limit for a NEW deliverable the user asks you to create from the attached documents — a review, report, memo or analysis ("create a Word report, maximum four pages", "rédige une note de 2 pages à partir de ces rapports"). Writing a new document of a given length is not shortening the attached one; set lengthLimitIsForNewDeliverable true.

targetIsAttachedDocument identifies WHAT is being shortened. It is true only when the request refers to the attached document file (${request.documentFilename}). It is FALSE when the user wants to shorten text that lives in the conversation itself — a draft they typed or pasted into the chat, a previous assistant answer, a quoted passage — even if a file was uploaded earlier in the conversation. When the last messages revolve around conversation text rather than the file, the file is not the target.

isLengthIncreaseRequest is the mirror case: true ONLY when the message asks to lengthen/expand the attached document to an explicit target (a count, or a multiple such as "double it" → 200 percent_to_keep). Never set both.
When either is true: set targetValue and targetUnit. When both are false: targetValue 0, targetUnit "none".`;

      const response = await this.complete(
        request.region,
        'trim',
        {
          model: AUXILIARY_ROUTER_MODEL,
          messages: [
            { role: 'system' as const, content: systemPrompt },
            ...recentMessages.map((msg, index) => ({
              role: msg.role as 'user' | 'assistant' | 'system',
              content:
                index === lastIndex
                  ? request.currentMessage
                  : typeof msg.content === 'string'
                    ? msg.content
                    : this.extractTextContent(msg.content),
            })),
          ],
          reasoning_effort: 'minimal',
          max_completion_tokens: 60,
          response_format: {
            type: 'json_schema',
            json_schema: {
              name: 'document_trim_classification',
              strict: true,
              schema: TRIM_CLASSIFY_SCHEMA as unknown as Record<
                string,
                unknown
              >,
            },
          },
        },
        {
          signal: request.signal,
          timeout: SKILL_LIMITS.routingTimeoutMs,
          onUsage: request.onUsage,
          fallback: request.decisionFallback,
        },
      );

      const raw = response.choices[0]?.message?.content;
      if (!raw) return null;
      const parsed = JSON.parse(raw) as TrimClassification;
      return ToolRouterService.toTrimTarget(parsed);
    } catch (error) {
      // Degrade to normal routing — a dead classifier must not block chat.
      console.error(
        '[ToolRouterService] Document-trim classification failed:',
        error instanceof Error ? error.message : error,
      );
      return null;
    }
  }

  /** Deterministic unit mapping — arithmetic stays out of the model. */
  private static toTrimTarget(
    classification: TrimClassification,
  ): TrimTarget | null {
    const {
      lengthLimitIsForNewDeliverable,
      isLengthReductionRequest,
      isLengthIncreaseRequest,
      targetIsAttachedDocument,
      targetValue,
      targetUnit,
    } = classification;
    // Exactly one direction, or neither: contradictory flags are treated as
    // "not a length request" rather than guessed at.
    const expand =
      isLengthIncreaseRequest === true && !isLengthReductionRequest;
    // Both halves must hold: a length target alone is not enough — the
    // pipeline exists to preserve FILE formatting, so shortening text that
    // lives in the chat (a pasted draft, a prior answer) must stay a normal
    // chat turn even while a trimmable file sits earlier in the conversation.
    // A page limit on a NEW deliverable ("create a report, max four pages")
    // is never a trim, whatever the other fields say: on 2026-11-07 such a
    // request was trimmed instead of analysed, so no code ran and no report
    // was produced.
    if (
      lengthLimitIsForNewDeliverable === true ||
      (!isLengthReductionRequest && !expand) ||
      (isLengthReductionRequest && isLengthIncreaseRequest === true) ||
      !targetIsAttachedDocument ||
      targetUnit === 'none' ||
      !Number.isFinite(targetValue) ||
      targetValue <= 0
    ) {
      return null;
    }
    const target = ((): TrimTarget | null => {
      switch (targetUnit) {
        case 'words':
          return {
            kind: 'absolute',
            unit: 'words',
            target: Math.round(targetValue),
            approx: false,
          };
        case 'characters':
          return {
            kind: 'absolute',
            unit: 'characters',
            target: Math.round(targetValue),
            approx: false,
          };
        case 'pages':
          return {
            kind: 'absolute',
            unit: 'words',
            target: Math.round(targetValue * WORDS_PER_PAGE),
            approx: true,
          };
        case 'percent_to_keep':
          // A ratio must move the length the requested way: below 100 % to
          // reduce, above it to expand.
          if (expand ? targetValue <= 100 : targetValue >= 100) return null;
          return { kind: 'ratio', keep: targetValue / 100, approx: true };
        default:
          return null;
      }
    })();
    if (!target) return null;
    return expand ? { ...target, direction: 'expand' } : target;
  }

  /**
   * Determines which tools are needed for the current message.
   *
   * @param request - ToolRouterRequest with messages and forceWebSearch flag
   * @returns ToolRouterResponse with tools array and optional searchQuery
   */
  async determineTool(request: ToolRouterRequest): Promise<ToolRouterResponse> {
    return await this.tracer.startActiveSpan(
      'tool_router.determine',
      {
        attributes: {
          'tool_router.force_web_search': request.forceWebSearch || false,
          'tool_router.message_length': request.currentMessage.length,
          'tool_router.has_user_provided_content':
            request.hasUserProvidedContent || false,
        },
      },
      async (span) => {
        try {
          const {
            currentMessage,
            forceWebSearch,
            forceCodeInterpreter,
            hasPriorSearchCitations,
            hasPriorSearchState,
            hasUserProvidedContent,
            hasAccountTools,
            hasDocumentTranslationTool,
            documentTranslationCandidates,
            searchDecided,
            searchFanOut,
            agentGuidance,
          } = request;
          // The agent's knowledge search is judged only when one ran for
          // this turn; instructions alone still steer the search decision.
          const judgesKnowledge = agentGuidance?.knowledge !== undefined;
          const considerCodeExecution =
            request.considerCodeExecution || forceCodeInterpreter;
          // Asked only when the tool is not listed yet and a translatable
          // file is in reach: otherwise the prompt and schema are unchanged.
          const asksDocumentTranslation =
            (documentTranslationCandidates?.length ?? 0) > 0;

          // Forced modes skip the AI decision entirely. Both tools can be
          // forced at once (search ALWAYS + interpreter ALWAYS) — return
          // both; the enricher executes them in sequence.
          if (forceWebSearch || forceCodeInterpreter) {
            const tools: ToolType[] = [];
            if (forceWebSearch) tools.push('web_search');
            if (forceCodeInterpreter) tools.push('code_interpreter');
            console.log(
              `[ToolRouterService] Forced tools [${tools.join(', ')}], skipping AI decision`,
            );
            span.setAttribute(
              'tool_router.decision',
              `forced_${tools.join('_')}`,
            );
            span.setStatus({ code: SpanStatusCode.OK });
            return {
              tools,
              searchQuery: forceWebSearch ? currentMessage : undefined,
              codeTask: forceCodeInterpreter ? currentMessage : undefined,
              reasoning: 'Forced tool mode',
            };
          }

          // Use an efficient model to determine if web search is needed
          // This uses the standard OpenAI client which can route to any model
          try {
            // Anchor the router in real time: without this the model's
            // training-era sense of "now" leaks stale years into generated
            // queries (e.g. appending "2024 2025" to a 2026 question).
            const now = new Date();
            const currentYear = now.getFullYear();
            const currentDate = now.toISOString().slice(0, 10);

            const codeExecutionPromptSection = considerCodeExecution
              ? `

You ALSO determine if sandboxed code execution (Python) would materially improve the answer.

The user message may be followed by bracketed context lines: file/summary/transcript EXCERPTS, and an attachment manifest ("[Files attached to the current message: …]" / "[Files uploaded earlier in this conversation: …]"). When the user says "this", "the document", or "the file", they mean those attached files — including ones uploaded on an earlier turn. The sandbox receives the real files, so a task on a previously uploaded file is fully executable.

Code execution is needed for:
- Data analysis over attached files or pasted tabular data (CSV, Excel, JSON)
- Chart / plot / visualization generation
- Non-trivial calculations, statistics, simulations, or numeric verification
- File transformations (parse, filter, aggregate, convert, export)
- Producing downloadable files (Excel, CSV, Word, charts) from data or content in the conversation — e.g. "export this as a spreadsheet", "make a document out of these notes"
- Editing an ATTACHED document into a new version of itself — shortening or trimming it to a target length (words, characters, or pages), lengthening or expanding it, restructuring, reformatting, converting, or translating it as a whole — the deliverable is a new file in the original format
- Changing an attached presentation, spreadsheet, or dataset in any way (slides, titles, cells, sheets) — these can only be delivered as a file

Code execution is NOT needed for:
- Writing code examples or tutorials for the user to run themselves
- Explaining concepts, debugging by inspection, code review
- Simple arithmetic a model can do reliably
- Pure text tasks answered directly in chat (writing, translating, or summarizing pasted text)
- Questions about, summaries of, or extractions from an attachment or an attached web page — the answer is text in chat
- Rewording, polishing, correcting, shortening, translating, or replying to a SHORT MESSAGE that happens to be attached — an email, chat message, letter, note, post, or pasted text saved as a file. The user will paste the result somewhere, so the deliverable is text in chat, not a file
- Improving a sentence, paragraph, or passage of an attached document when the user does not ask for the document back

Decide by the DELIVERABLE, not by whether a file is attached: is the user expecting a FILE back, or TEXT in the chat?
- An explicit request for a file, document, download, or "the updated version" always means a file — even for a short message
- A whole-document edit of a formatted document (report, memo, proposal, policy, CV) means a file, whether the target is expressed in words, characters, or pages
- Otherwise prefer text in chat: an unwanted file hides the answer behind a download

IMPORTANT: Always provide codeTask in your response:
- If needsCodeExecution is true, provide a self-contained task description (what to compute/produce, referencing attached files by their exact names from the manifest — current-turn OR earlier-turn)
- If needsCodeExecution is false, provide an empty string`
              : '';

            const providedContentPromptSection = hasUserProvidedContent
              ? `

CRITICAL: The user supplied their own source material this turn (uploaded files and/or a large pasted text block) that they want processed. Default to needsWebSearch=false — pulling in web results would dilute the sources they provided. Set needsWebSearch=true ONLY when the message EXPLICITLY asks to search the web or bring in external/up-to-date information (e.g. "search for...", "look this up online", "find recent news about...", "compare this with current data"). Summarizing, analyzing, translating, rewriting, extracting from, or answering questions about the provided material is NOT a search request, even when that material mentions current events.`
              : '';

            const accountToolsPromptSection = hasAccountTools
              ? `

The assistant can itself look things up in the user's own Microsoft 365 account this turn: their email, calendar, Teams meeting transcripts, Teams chats, OneDrive and SharePoint files, colleagues and tasks. A request to find, read, check or summarise something of theirs there ("find the deck I edited last week", "did Ana reply?", "what's on my calendar?") needs NEITHER tool: needsWebSearch=false${considerCodeExecution ? ' and needsCodeExecution=false' : ''}. Decide as usual only for a part of the message that separately asks for web information${considerCodeExecution ? ' or for a computation, chart or file to be produced' : ''}.`
              : '';

            const documentTranslationPromptSection = hasDocumentTranslationTool
              ? `

The assistant can itself translate an attached document as a whole file this turn, keeping its layout (Word, Excel, PowerPoint, PDF and similar), and hand the user the translated file. A request to translate an attached file or document into another language ("translate this report into French", "I need this deck in Spanish") needs NEITHER tool: needsWebSearch=false${considerCodeExecution ? ' and needsCodeExecution=false, even though the result is a file' : ''}. Decide as usual only for a part of the message that separately asks for web information${considerCodeExecution ? ' or for a computation, a chart or another kind of file' : ''}.`
              : '';

            const documentTranslationIntentSection = asksDocumentTranslation
              ? `\n\n${documentTranslationIntentPrompt(
                  documentTranslationCandidates ?? [],
                  {
                    decidesWebSearch: true,
                    decidesCodeExecution: considerCodeExecution,
                  },
                )}`
              : '';

            const followUpPromptSection = hasPriorSearchCitations
              ? `

This conversation already contains web-search results with cited articles. ALSO decide searchFollowUp:
- true when the user is asking for more detail, clarification, or analysis of those previously cited articles/results ("what did the Reuters piece say", "more on the second article", "summarize those sources") — the system will fetch the cited articles' full text
- false when the question is a new topic or needs fresh information (use needsWebSearch for that)
- Both can be true when the user wants deeper detail AND new information`
              : '';

            const continuePromptSection = hasPriorSearchState
              ? `

The previous answer came from a web search that stopped before it found what was asked. ALSO decide searchContinue:
- true when the user asks to keep looking, try again, search more, or otherwise continue that same search ("keep searching", "try harder", "look again", "any luck with other sources?") — needsWebSearch must then be true as well
- false when the question is a new topic or a different request`
              : '';

            const searchDecidedPromptSection = searchDecided
              ? `

The user has switched web search ON for this message: it WILL run. needsWebSearch MUST be true — your job here is to plan the best possible search (queries, recency, breadth, category), not to decide whether to search.`
              : '';

            const fanOutInstruction = searchFanOut
              ? `- additionalSearchQueries: 0 to 4 EXTRA queries that run in parallel with searchQuery and widen coverage. YOU decide how many: none for a single-fact lookup one query answers ("population of Kenya"); 1-2 for a question with a couple of facets; 3-4 for broad, open-ended, comparative or research questions. Each extra query must retrieve DIFFERENT results — a distinct facet, sub-topic, entity, time frame or alternative terminology (e.g. "what is happening in Sudan" → searchQuery "Sudan", extras "Sudan conflict RSF", "Sudan humanitarian crisis", "Sudan peace talks"). When the topic is local to a non-English-speaking region, one extra query in that region's main language often surfaces better local sources. Never add rewordings or synonyms of a query you already have; each follows the same 3-8 keyword rules`
              : `- additionalSearchQueries: almost always EMPTY — one query should cover the question whenever possible. Populate ONLY when the message contains multiple clearly SEPARABLE information needs that no single query can cover (e.g. "compare the France strikes with the Germany rail dispute" → one extra query). Max 4 extra queries; each follows the same 3-8 keyword rules. Never split one topic into variations of the same query`;

            const catalog =
              request.skillCatalog?.slice(0, SKILL_LIMITS.maxRouterCatalog) ??
              [];
            const systemPrompt = `You are a tool router that determines if web search is needed.

Today's date is ${currentDate}. The current year is ${currentYear}.

Analyze the user's message in the context of the conversation and determine if it requires current, real-time information from the web.

Web search is needed for:
- Current events, news, recent developments
- Real-time data (weather, stock prices, scores)
- Recent information (released after ${currentYear - 1})
- Specific facts that change frequently
- Comparisons requiring current data

Web search is NOT needed for:
- General knowledge, concepts, explanations
- Code writing, debugging, tutorials
- Mathematical calculations
- Creative writing, brainstorming
- Personal advice, opinions
- Questions about uploaded files or images${providedContentPromptSection}${searchDecidedPromptSection}

IMPORTANT: Always provide searchQuery in your response:
- If needsWebSearch is true, provide a CONCISE search-engine query: 3-8 keywords, ONE topic, no question words ("what", "where", "why"), no filler ("current updates", "reasons", "dates"). Bad: "latest protests in India what are they about where are they happening dates reasons current updates". Good: "India protests ${currentYear}"
- Years in queries: do NOT append a year by default. Append the current year (${currentYear}) ONLY when the question implies recency (news, "latest", ongoing events). Use a past year ONLY when the user explicitly asks about that period. Never append speculative, future, or multiple years.
- Never put meta words in the query — "news", "latest", "updates", "headlines", "today", "current events". They match news-site HOMEPAGES instead of stories. Express recency through searchRecency instead. An open-ended "what is happening in India" is searchQuery "India", searchRecency "week", searchCategory "news"
- When the subject shares its name with something better known (a documentary and a blockbuster, a town and a person, a paper and a product), keep the distinguishing details the user gave in the query — the year, the kind of thing, the topic, the place — so the results are about the right one: "Winter Soldier 1972 documentary Vietnam veterans", not "Winter Soldier"
- If needsWebSearch is false, provide an empty string
- searchLanguage: the ISO 639-1 code of the language you wrote searchQuery in ("en", "fr", "es"); "auto" only if unsure

Also tune the search when needsWebSearch is true:
- searchRecency: "day" for breaking news/live data, "week" or "month" for recent developments, "none" when age doesn't matter
- searchComprehensive: true for research-style questions wanting breadth (comparisons, overviews, "what are my options"), false for single-fact lookups
- searchCategory: which kind of source answers best — "news" for current events, recent developments and open-ended "what is happening in/with X" questions; "science" for medical, clinical, public-health and academic research questions (journals, studies, MSF research publications); "it" for programming, software and technical documentation; "humanitarian" for humanitarian crises, operations and datasets (displacement, outbreaks, country situations); "general" for everything else or when unsure
${fanOutInstruction}${followUpPromptSection}${continuePromptSection}${codeExecutionPromptSection}${accountToolsPromptSection}${documentTranslationPromptSection}${documentTranslationIntentSection}${catalog.length ? skillRoutingPrompt(catalog) : ''}${agentGuidance ? agentSearchGuidancePrompt(agentGuidance) : ''}`;

            // Include recent conversation history for context-aware decisions
            // Take last 3 message pairs (6 messages max) to keep it efficient
            const recentMessages = this.getRecentMessages(request.messages, 6);

            // Build messages array with conversation context. The LAST
            // message is replaced by `currentMessage`: the enricher-built
            // routing input carrying what the raw message text cannot —
            // file/summary excerpts and the attachment manifest. Without
            // that substitution the classifier sees "trim this to 6k words"
            // with no evidence any file exists, and can only classify it as
            // a pure text task.
            const lastIndex = recentMessages.length - 1;
            const conversationMessages = [
              { role: 'system' as const, content: systemPrompt },
              ...recentMessages.map((msg, index) => ({
                role: msg.role as 'user' | 'assistant' | 'system',
                content:
                  index === lastIndex
                    ? request.currentMessage
                    : typeof msg.content === 'string'
                      ? msg.content
                      : this.extractTextContent(msg.content),
              })),
              ...(recentMessages.length === 0
                ? [{ role: 'user' as const, content: request.currentMessage }]
                : []),
            ];

            console.log('[ToolRouterService] Using conversation context:', {
              messagesCount: recentMessages.length,
              lastMessage: currentMessage.substring(0, 100),
            });

            // gpt-5.4-nano: cheapest/fastest tier for the routing decision.
            // reasoning_effort minimal + a small token cap keeps latency low.
            // The cap grows when code execution is considered because the
            // schema then carries a codeTask sentence as well.
            const schemaProperties: Record<string, unknown> = {
              // Declared first so the model commits to this reading before
              // it decides the search that depends on it.
              ...(judgesKnowledge
                ? {
                    knowledgeBaseAnswers: {
                      type: 'boolean',
                      description:
                        "Whether the agent's retrieved knowledge-base passages contain the specific information the user's last message asks for",
                    },
                  }
                : {}),
              // Asked as its own yes/no, before the search decision: left
              // implicit, the topic limit was honoured in one language and
              // skipped in another for the same question.
              ...(agentGuidance
                ? {
                    instructionsAllowSearch: {
                      type: 'boolean',
                      description:
                        "Whether the agent owner's instructions permit a web search for the topic of the user's last message. False when they limit web search to certain topics and this one is outside them, or when they forbid web search. True when the topic is one they allow, or when they say nothing about web search",
                    },
                  }
                : {}),
              // Before the tool decisions: a whole-file translation is
              // neither a search nor a code run, and they read this first.
              ...(asksDocumentTranslation
                ? {
                    [WANTS_DOCUMENT_TRANSLATION_FIELD]:
                      WANTS_DOCUMENT_TRANSLATION_SCHEMA,
                  }
                : {}),
              needsWebSearch: {
                type: 'boolean',
                description: 'Whether web search is needed for this query',
              },
              searchQuery: {
                type: 'string',
                description:
                  'Concise search-engine query (3-8 keywords, one topic, no question words) if web search is needed, empty string otherwise',
              },
              searchRecency: {
                type: 'string',
                enum: ['day', 'week', 'month', 'none'],
                description:
                  'How recent results must be when searching; "none" when age does not matter',
              },
              searchComprehensive: {
                type: 'boolean',
                description:
                  'Whether the question wants breadth (many sources) rather than a single fact',
              },
              searchCategory: {
                type: 'string',
                enum: WEB_SEARCH_CATEGORIES,
                description:
                  'Kind of source that answers best; "general" when unsure',
              },
              searchLanguage: {
                type: 'string',
                description:
                  'ISO 639-1 code of the language searchQuery is written in, or "auto"',
              },
              additionalSearchQueries: {
                type: 'array',
                items: { type: 'string' },
                maxItems: 4,
                description: searchFanOut
                  ? 'Extra parallel queries covering DIFFERENT facets of the question (0-4); empty for single-fact lookups'
                  : 'Usually empty. Extra queries ONLY for clearly separable aspects one query cannot cover (max 4)',
              },
            };
            if (agentGuidance) {
              schemaProperties.searchSites = {
                type: 'array',
                items: { type: 'string' },
                maxItems: MAX_SEARCH_SITES,
                description:
                  'Bare domains the agent instructions restrict the web search to; empty when they name none or no search is needed',
              };
            }
            const requiredFields = [
              ...(judgesKnowledge ? ['knowledgeBaseAnswers'] : []),
              ...(agentGuidance
                ? ['instructionsAllowSearch', 'searchSites']
                : []),
              ...(asksDocumentTranslation
                ? [WANTS_DOCUMENT_TRANSLATION_FIELD]
                : []),
              'needsWebSearch',
              'searchQuery',
              'searchRecency',
              'searchComprehensive',
              'searchCategory',
              'searchLanguage',
              'additionalSearchQueries',
            ];
            if (hasPriorSearchCitations) {
              schemaProperties.searchFollowUp = {
                type: 'boolean',
                description:
                  'Whether the question is a follow-up about the previously cited search results/articles',
              };
              requiredFields.push('searchFollowUp');
            }
            if (hasPriorSearchState) {
              schemaProperties.searchContinue = {
                type: 'boolean',
                description:
                  "Whether the user is asking to continue the previous turn's unfinished web search",
              };
              requiredFields.push('searchContinue');
            }
            if (considerCodeExecution) {
              schemaProperties.needsCodeExecution = {
                type: 'boolean',
                description:
                  'Whether sandboxed code execution is needed for this query',
              };
              schemaProperties.codeTask = {
                type: 'string',
                description:
                  'Self-contained task for the code interpreter if needed, empty string otherwise',
              };
              requiredFields.push('needsCodeExecution', 'codeTask');
            }

            if (catalog.length) {
              schemaProperties.relevantSkills = skillRoutingSchema(catalog);
              requiredFields.push('relevantSkills');
            }
            const response = await this.complete(
              request.region,
              'tools',
              {
                model: AUXILIARY_ROUTER_MODEL,
                messages: conversationMessages,
                reasoning_effort: 'minimal',
                // +60 headroom for the (usually empty) additionalSearchQueries
                // array — a populated fan-out is a few short keyword strings.
                max_completion_tokens:
                  (considerCodeExecution ? 290 : 210) +
                  (hasPriorSearchCitations ? 20 : 0) +
                  (hasPriorSearchState ? 20 : 0) +
                  // searchLanguage is a two-letter code.
                  12 +
                  // A planned fan-out is up to four more keyword queries.
                  (searchFanOut ? 80 : 0) +
                  // An agent's site limits can need one query per site,
                  // plus the knowledgeBaseAnswers flag.
                  (agentGuidance ? 100 : 0) +
                  (asksDocumentTranslation
                    ? DOCUMENT_TRANSLATION_DECISION_TOKENS
                    : 0) +
                  (catalog.length ? 256 : 0),
                response_format: {
                  type: 'json_schema',
                  json_schema: {
                    name: 'tool_router_response',
                    strict: true,
                    schema: {
                      type: 'object',
                      properties: schemaProperties,
                      required: requiredFields,
                      additionalProperties: false,
                    },
                  },
                },
              },
              catalog.length
                ? {
                    signal: request.signal,
                    timeout: SKILL_LIMITS.routingTimeoutMs,
                    onUsage: request.onUsage,
                    fallback: request.decisionFallback,
                  }
                : {
                    signal: request.signal,
                    onUsage: request.onUsage,
                    fallback: request.decisionFallback,
                  },
            );

            const result = JSON.parse(
              response.choices[0].message.content || '{}',
            );
            const relevantSkills = selectedSkillIds(
              result.relevantSkills,
              catalog,
            );
            // A missing/unusable skill selection must not cancel the tools
            // decision in the same response: search and code execution
            // stand, and only the skill side is reported as degraded.
            const skillSelectionDegraded =
              catalog.length > 0 && !Array.isArray(result.relevantSkills);
            const knowledgeBaseAnswers =
              judgesKnowledge &&
              typeof result.knowledgeBaseAnswers === 'boolean'
                ? { knowledgeBaseAnswers: result.knowledgeBaseAnswers }
                : {};
            const documentTranslationDecision =
              asksDocumentTranslation &&
              typeof result[WANTS_DOCUMENT_TRANSLATION_FIELD] === 'boolean'
                ? {
                    wantsDocumentTranslation:
                      result[WANTS_DOCUMENT_TRANSLATION_FIELD] === true,
                  }
                : {};
            if (skillSelectionDegraded) {
              console.warn(
                '[ToolRouterService] Skill selection missing from the tool router response; tools decision kept, skills treated as degraded',
              );
              span.setAttribute('tool_router.skills_degraded', true);
            }
            if (catalog.length)
              span.setAttribute('tool_router.skills', relevantSkills);

            console.log('[ToolRouterService] AI decision:', result);
            // An agent's document search that could not run says nothing
            // about what the documents hold, so the model's decision to
            // fall back to the web is overruled: answering from the web
            // could bypass documents that do have the answer. Enforced
            // here because the model alone held this rule only most of the
            // time. A search the user switched on (below) still runs.
            if (agentGuidance?.knowledge?.status === 'failed') {
              result.needsWebSearch = false;
            }
            // The owner's topic limit binds whatever else the model wrote:
            // a question it judged outside the allowed topics is not
            // searched, and neither is one the user asks to have searched.
            if (agentGuidance && result.instructionsAllowSearch === false) {
              result.needsWebSearch = false;
            }
            // The search was decided upstream; the model only planned it.
            if (searchDecided) result.needsWebSearch = true;

            span.setAttribute(
              'tool_router.needs_web_search',
              result.needsWebSearch,
            );
            span.setAttribute(
              'tool_router.needs_code_execution',
              result.needsCodeExecution ?? false,
            );
            span.setStatus({ code: SpanStatusCode.OK });

            const tools: ToolType[] = [];
            if (result.needsWebSearch) {
              span.setAttribute('tool_router.search_query', result.searchQuery);
              tools.push('web_search');
            }
            if (considerCodeExecution && result.needsCodeExecution) {
              tools.push('code_interpreter');
            }

            // Follow-up classification is independent of the tools array:
            // "summarize those articles" needs the cited-source fetch even
            // when no fresh search is warranted.
            const searchFollowUp =
              hasPriorSearchCitations === true &&
              result.searchFollowUp === true;
            // Continuing an unfinished search implies searching.
            const searchContinue =
              hasPriorSearchState === true && result.searchContinue === true;
            if (searchContinue && !tools.includes('web_search')) {
              tools.push('web_search');
            }
            const searchLanguage =
              typeof result.searchLanguage === 'string' &&
              /^[a-z]{2}(-[A-Z]{2})?$/.test(result.searchLanguage)
                ? result.searchLanguage
                : undefined;

            // Fan-out: primary query first, then any genuinely separable
            // extra aspects. Deduped, blank-filtered, hard-capped at 5.
            const primaryQuery = result.needsWebSearch
              ? result.searchQuery || currentMessage
              : undefined;
            const searchSites =
              agentGuidance && result.needsWebSearch
                ? normalizeSearchSites(result.searchSites)
                : [];
            const plannedQueries = primaryQuery
              ? [
                  primaryQuery,
                  ...(Array.isArray(result.additionalSearchQueries)
                    ? result.additionalSearchQueries.filter(
                        (q: unknown): q is string =>
                          typeof q === 'string' &&
                          q.trim().length > 0 &&
                          q.trim() !== primaryQuery,
                      )
                    : []),
                ].slice(0, 5)
              : undefined;
            // An agent's website limit is applied here, in code, rather
            // than left to the model to write into each query.
            const searchQueries = plannedQueries
              ? restrictQueriesToSites(plannedQueries, searchSites)
              : undefined;

            if (tools.length > 0 || searchFollowUp) {
              const recency = result.searchRecency;
              return {
                tools,
                relevantSkills,
                ...(skillSelectionDegraded ? { skillSelectionDegraded } : {}),
                ...knowledgeBaseAnswers,
                ...documentTranslationDecision,
                ...(searchSites.length ? { searchSites } : {}),
                searchQuery: searchQueries?.[0] ?? primaryQuery,
                searchQueries,
                searchRecency:
                  result.needsWebSearch &&
                  (recency === 'day' ||
                    recency === 'week' ||
                    recency === 'month')
                    ? recency
                    : undefined,
                searchComprehensive:
                  result.needsWebSearch && result.searchComprehensive === true,
                searchCategory:
                  result.needsWebSearch &&
                  isWebSearchCategory(result.searchCategory)
                    ? result.searchCategory
                    : undefined,
                searchFollowUp,
                searchContinue,
                searchLanguage,
                codeTask:
                  considerCodeExecution && result.needsCodeExecution
                    ? result.codeTask || currentMessage
                    : undefined,
                reasoning: 'Tools recommended by AI',
              };
            }

            return {
              tools: [] as ToolType[],
              relevantSkills,
              ...(skillSelectionDegraded ? { skillSelectionDegraded } : {}),
              ...knowledgeBaseAnswers,
              ...documentTranslationDecision,
              reasoning: 'No tools needed',
            };
          } catch (error) {
            // Make the silent-degradation path loud. If gpt-5.4-nano ever
            // rejects `reasoning_effort: 'minimal'` or the JSON schema
            // changes shape, every routing decision falls back to "no
            // search" — which is a real regression, not just a transient
            // failure. Mark it on the span so it surfaces in telemetry,
            // and log with enough detail to diagnose without re-running.
            const failure = describeAuxiliaryFailure(error, request.region);
            const errMessage = failure.message;
            console.error(
              `[ToolRouterService] Falling back to no-tools (web_search disabled) — ${failure.reason}: ${errMessage}`,
            );
            span.recordException(error as Error);
            span.setAttribute('tool_router.fallback', 'error');
            span.setAttribute('tool_router.fallback_reason', errMessage);
            span.setAttribute('tool_router.fallback_kind', failure.reason);
            if (request.region)
              span.setAttribute('tool_router.region', request.region);
            return {
              tools: [],
              degraded: true,
              degradedReason: failure.reason,
              degradedRegion: request.region,
              reasoning: 'Error determining tools, proceeding without search',
            };
          }
        } catch (error) {
          span.recordException(error as Error);
          span.setStatus({
            code: SpanStatusCode.ERROR,
            message: error instanceof Error ? error.message : 'Unknown error',
          });
          throw error;
        } finally {
          span.end();
        }
      },
    );
  }

  /**
   * Gets the most recent messages from the conversation for context.
   * Limits to maxMessages to keep the tool routing efficient.
   */
  private getRecentMessages(
    messages: Message[],
    maxMessages: number,
  ): Message[] {
    if (messages.length <= maxMessages) {
      return messages;
    }
    return messages.slice(-maxMessages);
  }

  /**
   * Extracts text content from complex message content structures.
   * Handles string, array, and object content types.
   */
  private extractTextContent(content: Message['content']): string {
    if (typeof content === 'string') {
      return content;
    }

    if (Array.isArray(content)) {
      const textParts = content
        .filter((c) => c.type === 'text')
        .map((c) => ('text' in c ? c.text : ''));
      return textParts.join('\n');
    }

    return 'text' in content ? content.text : '';
  }
}
