import { ServiceContainer } from '@/lib/services/ServiceContainer';
import { attachmentToolsAvailable } from '@/lib/services/chat/processors/attachmentAccess';
import {
  DocumentsUnreadableError,
  failedDocumentsMessage,
  failedDocumentsNote,
} from '@/lib/services/chat/processors/documentFailure';
import {
  ATTACHMENT_SERVER_ID,
  buildAttachmentServer,
  createAttachmentReader,
} from '@/lib/services/chat/tools/attachmentReader';
import {
  buildDocumentTranslationServer,
  documentTranslationToolFor,
} from '@/lib/services/chat/tools/documentTranslationTool';
import {
  consumeToolBudget,
  reserveToolBudget,
} from '@/lib/services/limits/toolBudget';
import type { M365BuiltinExecutor } from '@/lib/services/m365/tools/executor';
import { createM365ToolExecutor } from '@/lib/services/m365/tools/executor';
import {
  createM365GroupOpener,
  groupsOfPendingCalls,
  offeredM365Groups,
} from '@/lib/services/m365/tools/groupOpener';
import { M365_BUILTIN_SERVER_ID } from '@/lib/services/m365/tools/toolCatalog';
import { M365_OPEN_SERVER_ID } from '@/lib/services/m365/tools/toolGroups';
import type { BuiltinExecutor } from '@/lib/services/mcp/builtinExecutor';
import { createConnectorResolver } from '@/lib/services/mcp/connectorResolution';
import { isHttpsPublicShapedUrl } from '@/lib/services/mcp/mcpUrlGuard';
import {
  MetricsService,
  getAzureMonitorLogger,
} from '@/lib/services/observability';
import { auxiliaryRegion } from '@/lib/services/skills/skillRegion';
import {
  SKILL_SERVER_ID,
  buildSkillServer,
  createSkillToolExecutor,
  restoreAgentSkillState,
} from '@/lib/services/skills/skillTools';

import {
  OMITTED_CONTENT_PLACEHOLDER,
  attachmentReferenceText,
} from '@/lib/utils/server/chat/providerMessages';
import { composeExtractionPrompt } from '@/lib/utils/server/extraction/composeExtractionPrompt';
import { proposeFlatSchema } from '@/lib/utils/server/extraction/proposeFlatSchema';
import { recipesToResponseFormat } from '@/lib/utils/server/extraction/recipeToJsonSchema';
import { sanitizeForLog } from '@/lib/utils/server/log/logSanitization';
import { DOCUMENT_TRANSLATION_SERVER_ID } from '@/lib/utils/shared/chat/documentTranslationToolCalls';

import {
  ExtractionDataset,
  ExtractionResultContent,
  FileMessageContent,
  ImageMessageContent,
  Message,
  TextMessageContent,
} from '@/types/chat';
import { ErrorCode, PipelineError } from '@/types/errors';
import {
  ExtractionRecipe,
  ExtractionRequest,
  ExtractionResponseFormat,
  RecipeField,
} from '@/types/extractionRecipe';

import { StandardChatService } from '../StandardChatService';
import { auxiliaryTurnRouting } from '../auxiliaryTurnRouting';
import { planningTokensPerMinute } from '../enrichers/interpreterCapability';
import { ChatContext } from '../pipeline/ChatContext';
import { BasePipelineStage } from '../pipeline/PipelineStage';
import {
  buildBuiltinM365OpenServer,
  buildBuiltinM365Server,
  partitionBuiltinMcpEntries,
} from './builtinM365Server';

import { env } from '@/config/environment';
import { resolveMcpServers } from '@/config/mcpCatalog';
import { STREAMING_RESPONSE_HEADERS } from '@/lib/constants/streaming';
import { Span, SpanStatusCode, trace } from '@opentelemetry/api';

/** Union of all possible message content types */
type MessageContent =
  | TextMessageContent
  | ImageMessageContent
  | FileMessageContent;

/**
 * Content types that should be passed through to the LLM API.
 * Excludes 'file_url' which is an internal type for file references.
 */
const ALLOWED_CONTENT_TYPES = ['text', 'image_url'];

/**
 * When the tool calls this turn resumes should have returned, so that the
 * model still has its own wait before the stage timer fires. The stage
 * timer covers both (ChatPipeline), and the turn budget says how much of it
 * was set aside for the tools (turnBudget.ts).
 *
 * @param context - The turn, as the stage received it.
 * @returns Epoch milliseconds, or undefined when the stage has no deadline
 *   or no turn budget (nothing to derive a bound from).
 */
export function toolExecutionDeadlineAt(
  context: Pick<ChatContext, 'stageDeadline' | 'turnBudget'>,
): number | undefined {
  if (context.stageDeadline === undefined || !context.turnBudget) {
    return undefined;
  }
  const modelWaitMs =
    context.turnBudget.modelMs - context.turnBudget.resumedToolMs;
  return context.stageDeadline - modelWaitMs;
}

/**
 * StandardChatHandler executes the final chat request.
 *
 * Responsibilities:
 * - Takes processed content and enriched messages
 * - Calls the appropriate chat service (standard or agent)
 * - Returns the Response object
 *
 * Modifies context:
 * - context.response (the final HTTP Response)
 *
 * This is always the LAST stage in the pipeline.
 */
export class StandardChatHandler extends BasePipelineStage {
  readonly name = 'StandardChatHandler';
  private tracer = trace.getTracer('standard-chat-handler');

  constructor(private standardChatService: StandardChatService) {
    super();
  }

  shouldRun(context: ChatContext): boolean {
    // Always run unless agent execution is specified
    return context.executionStrategy !== 'agent';
  }

  protected async executeStage(context: ChatContext): Promise<ChatContext> {
    const startTime = Date.now();

    return await this.tracer.startActiveSpan(
      'chat.execute',
      {
        attributes: {
          'chat.model': context.modelId,
          'chat.message_count': context.messages.length,
          'chat.stream': context.stream,
          'chat.has_rag': !!context.botId,
          'chat.has_files': context.hasFiles,
          'chat.has_images': context.hasImages,
          'user.id': context.user.id,
          'user.email': context.user.mail || 'unknown',
          'user.department': context.user.department || 'unknown',
          'user.company': context.user.companyName || 'unknown',
          'user.job_title': context.user.jobTitle || 'unknown',
        },
      },
      async (span) => {
        try {
          // Extract transcript metadata if available (for audio/video transcriptions)
          const transcript = context.processedContent?.transcripts?.[0]
            ? {
                filename: context.processedContent.transcripts[0].filename,
                transcript: context.processedContent.transcripts[0].transcript,
                languageMetadata:
                  context.processedContent.transcripts[0].languageMetadata,
                processedContent: undefined, // Will be filled by LLM response
              }
            : undefined;

          // Check if we have a transcript with no user message (just transcription request)
          if (transcript) {
            const lastMessage = context.messages[context.messages.length - 1];
            let userText = '';

            // Extract user text from message content
            if (typeof lastMessage.content === 'string') {
              userText = lastMessage.content.trim();
            } else if (Array.isArray(lastMessage.content)) {
              const textContent = lastMessage.content.find(
                (c) => c.type === 'text',
              );
              if (textContent && 'text' in textContent) {
                userText = textContent.text.trim();
              }
            }

            // If user text is empty or just a filename pattern, skip LLM and return transcription only
            const isEmptyOrFilename =
              !userText ||
              /^(?:\[Audio\/Video:\s*[^\]]+\]|\[[^\]]+\])?$/i.test(userText);

            if (isEmptyOrFilename) {
              console.log(
                '[StandardChatHandler] No user message detected, returning transcription only',
              );

              // Create a minimal response that just returns the transcript
              const encoder = new TextEncoder();
              const pendingTranscriptions =
                context.processedContent?.pendingTranscriptions;

              // Get jobId from pending transcriptions for tracking
              const pendingJobId =
                pendingTranscriptions && pendingTranscriptions.length > 0
                  ? pendingTranscriptions[0].jobId
                  : undefined;

              const stream = new ReadableStream({
                start(controller) {
                  // Send metadata with transcript only (no LLM processing)
                  // Include pendingTranscriptions for async batch jobs
                  // Include jobId in transcript metadata for reliable message tracking
                  const metadata: {
                    transcript: {
                      filename: string;
                      transcript: string;
                      processedContent: undefined;
                      jobId?: string;
                      languageMetadata?: typeof transcript.languageMetadata;
                    };
                    pendingTranscriptions?: typeof pendingTranscriptions;
                  } = {
                    transcript: {
                      filename: transcript.filename,
                      transcript: transcript.transcript,
                      processedContent: undefined, // No LLM processing
                      jobId: pendingJobId, // For reliable message update tracking
                      languageMetadata: transcript.languageMetadata,
                    },
                  };
                  if (
                    pendingTranscriptions &&
                    pendingTranscriptions.length > 0
                  ) {
                    metadata.pendingTranscriptions = pendingTranscriptions;
                  }

                  // Send placeholder content FIRST so it becomes the message content
                  // This allows updateMessageWithTranscript to find and replace it later
                  const placeholderContent = transcript.transcript;
                  controller.enqueue(encoder.encode(placeholderContent));

                  // Then send metadata
                  const metadataStr = `\n\n<<<METADATA_START>>>${JSON.stringify(metadata)}<<<METADATA_END>>>`;
                  controller.enqueue(encoder.encode(metadataStr));
                  controller.close();
                },
              });

              return {
                ...context,
                response: new Response(stream, {
                  headers: STREAMING_RESPONSE_HEADERS,
                }),
              };
            }
          }

          // Check if file processing failed and we should return an error response
          const fileProcessingFailed =
            context.processedContent?.metadata?.fileProcessingFailed;
          if (
            fileProcessingFailed &&
            context.errors &&
            context.errors.length > 0
          ) {
            // Log the actual error for debugging (server-side only)
            const fileError = context.errors.find(
              (e) =>
                e.message.includes('transcribe') ||
                e.message.includes('Audio extraction') ||
                e.message.includes('Cannot transcribe') ||
                e.message.includes('does not contain an audio track') ||
                e.message.includes('file'),
            );

            if (fileError) {
              console.error(
                '[StandardChatHandler] File processing failed:',
                fileError.message,
              );
            }

            console.log(
              '[StandardChatHandler] File processing failed, returning error response',
            );

            const encoder = new TextEncoder();
            // Map known error patterns to user-friendly messages
            let errorMessage: string;
            const unreadable = context.errors.find(
              (e): e is DocumentsUnreadableError =>
                e instanceof DocumentsUnreadableError,
            );
            if (unreadable) {
              errorMessage = failedDocumentsMessage(unreadable.failed);
            } else if (
              fileError?.message.includes('does not contain an audio track')
            ) {
              errorMessage =
                'We were unable to detect an audio track in the provided video file. You can try uploading a video with audio or an audio file directly.';
            } else if (fileError?.message.includes('FFmpeg is not available')) {
              errorMessage =
                "We're currently unable to process video files. You can try uploading an audio file instead.";
            } else if (
              fileError?.message.includes('Audio transcription rejected')
            ) {
              // The service refused the request (4xx) — the file itself may be
              // fine, so don't send the user chasing file-format problems.
              errorMessage =
                'The transcription service rejected this request. If you selected a recording language, try auto-detect; otherwise try a different file or format.';
            } else {
              // Default generic message for unknown errors
              errorMessage =
                'We were unable to process the uploaded file. You can try uploading the file again or using a different file format.';
            }

            const stream = new ReadableStream({
              start(controller) {
                controller.enqueue(encoder.encode(errorMessage));
                controller.close();
              },
            });

            return {
              ...context,
              response: new Response(stream, {
                headers: STREAMING_RESPONSE_HEADERS,
              }),
            };
          }

          // Build final messages from enriched messages or processed content
          const messagesToSend = this.buildFinalMessages(context);

          console.log(
            '[StandardChatHandler] Final message count:',
            messagesToSend.length,
          );
          console.log(
            '[StandardChatHandler] Model:',
            sanitizeForLog(context.modelId),
          );
          console.log(
            '[StandardChatHandler] Stream:',
            sanitizeForLog(context.stream),
          );

          // Structured extraction (v1) only runs on the app's default OpenAI
          // client — it cannot route to a custom-source (byom) endpoint yet.
          // Fail closed with the same clean 409 as the chat path instead of
          // silently sending the user's content to an app endpoint (which
          // would violate the byom no-reroute guarantee before erroring).
          if (context.extraction && context.model?.isCustomSourceModel) {
            throw PipelineError.critical(
              ErrorCode.MODEL_UNAVAILABLE,
              'Structured extraction is not available for custom-source models. Select a built-in model to run extraction.',
            );
          }

          // Extraction branch — ExtractionEnricher set `context.extraction`.
          // Bypass the streaming chat path; run the structured-output flow
          // (single call for recipe mode, two-stage for auto mode) and
          // surface the parsed result as `ExtractionResultContent` in the
          // stream's metadata payload.
          if (context.extraction) {
            const extractionResponse = await this.executeExtraction(
              context,
              messagesToSend,
              context.extraction,
              context.responseFormat,
              startTime,
              span,
            );
            return { ...context, response: extractionResponse };
          }

          // Check if RAG is enabled
          const ragConfig = context.processedContent?.metadata?.ragConfig;

          // Extract citations from web search results
          const citations = context.processedContent?.metadata?.citations;

          if (transcript) {
            console.log(
              '[StandardChatHandler] Including transcript metadata:',
              sanitizeForLog(transcript.filename),
            );
          }

          if (citations) {
            console.log(
              '[StandardChatHandler] Including search citations:',
              sanitizeForLog(citations.length),
              'citations',
            );
            console.log(
              '[StandardChatHandler] Citation URLs:',
              citations.map((c: { url?: string }) => c.url),
            );
            console.log(
              '[StandardChatHandler] Citation titles:',
              citations.map((c: { title?: string }) => c.title),
            );
          } else {
            console.log(
              '[StandardChatHandler] No citations found in context.processedContent.metadata',
            );
          }

          // Execute chat
          // Resolve MCP servers ONCE at the entry to the SDK paths: catalog
          // entries get their url/transport from config/mcpCatalog.ts (any
          // client-sent url is ignored), custom entries require the env gate
          // and must pass the SSRF shape check. Invalid entries drop
          // silently — chat never fails because a connector is misconfigured.
          // The builtin M365 marker entry is partitioned OUT first — it must
          // never reach resolveMcpServers' custom-URL branch. The server
          // constructs its synthetic entry itself (url-less, trusted,
          // provenance 'builtin') and builds the request-bound executor the
          // tool loop dispatches to in-process.
          const { builtinRequested, rest: networkMcpEntries } =
            partitionBuiltinMcpEntries(context.mcpServers);
          const resolvedMcpServers = networkMcpEntries.length
            ? resolveMcpServers(
                networkMcpEntries.filter(
                  (entry) => entry.id !== SKILL_SERVER_ID,
                ),
                {
                  allowCustom: env.MCP_CUSTOM_SERVERS_ENABLED,
                  isAllowedCustomUrl: isHttpsPublicShapedUrl,
                  // Admin connectors are access-controlled, so entitlement is
                  // re-checked HERE on every request rather than trusted from
                  // the client's stored settings — which live in localStorage
                  // and long outlive a revoked rule.
                  resolveConnector: await createConnectorResolver(
                    context.session,
                  ),
                },
              )
            : [];

          let builtinExecutor: M365BuiltinExecutor | undefined;
          const builtinExecutors: Record<string, BuiltinExecutor> = {};
          if (builtinRequested && context.session) {
            if (!context.request) {
              // Contexts built without the raw request (tests, non-standard
              // entry points) cannot mint delegated Graph tokens — degrade
              // by skipping the builtin server rather than failing the chat.
              console.warn(
                '[StandardChatHandler] builtin-m365 requested but no request on context; skipping M365 tools',
              );
            } else {
              // Microsoft 365 is presented by groups: nothing is listed
              // until m365_open names a group. A turn resumed after an
              // approval pause starts with the groups of its pending calls.
              const openedGroups = groupsOfPendingCalls(
                (context.mcpPendingToolCalls ?? [])
                  .filter((call) => call.serverId === M365_BUILTIN_SERVER_ID)
                  .map((call) => call.toolName),
              );
              builtinExecutor = createM365ToolExecutor(
                context.request,
                context.session,
                {
                  openedGroups,
                  // Per-key: mail tools draw from their own reads/drafts/
                  // deep-scans budgets (fifth pass); everything else from
                  // the generic key.
                  consumeBudget: (limitKey) =>
                    consumeToolBudget(context, limitKey),
                  // Phishing-screen overrides come from the validated
                  // request payload ONLY (explicit UI action on a flagged
                  // result) — the mail tools never honor tool arguments
                  // for this.
                  screenOverrideIds: context.m365MailScreenOverrides,
                  sharedMailboxes: context.m365SharedMailboxes,
                },
              );
              resolvedMcpServers.push(buildBuiltinM365Server());
              const toolset = builtinExecutor;
              const groupListing = {
                listAvailableTools: () => toolset.listAvailableTools!(),
                listUncheckedGroups: async () =>
                  (await toolset.listUncheckedGroups?.()) ?? [],
              };
              // Determined once, from the user's consent (cached), and
              // given to both the prompt's group list and m365_open, so
              // the turn never describes a group it cannot open.
              const offeredGroups = await offeredM365Groups(groupListing);
              builtinExecutors[M365_OPEN_SERVER_ID] = createM365GroupOpener({
                opened: openedGroups,
                ...groupListing,
                offeredGroups,
              });
              resolvedMcpServers.push(
                buildBuiltinM365OpenServer(offeredGroups),
              );
            }
          }

          // Skill tools: persona turns offer agent-enabled organization
          // skills (docs/SKILLS_DESIGN.md §5.4); standard tool-capable
          // turns let the model load any visible skill itself (§5.6).
          if (context.agentSkillsEnabled || context.standardSkillTools) {
            const executor = await createSkillToolExecutor({
              userMail: context.user.mail ?? undefined,
              forcedIds: context.forcedSkillIds,
              autoEnabled: context.skillsAuto !== false,
              state: await restoreAgentSkillState(
                context.user.id ?? context.user.mail ?? 'unknown',
                context.mcpLoopRound ?? 0,
                context.mcpPendingToolCalls ?? [],
              ),
              citations: citations as
                | import('@/types/rag').Citation[]
                | undefined,
              signal: context.stageSignal,
              region: auxiliaryRegion(
                context.user.region,
                context.hostedRegion,
              ),
              ...(context.standardSkillTools
                ? {
                    scope: { mode: 'standard' as const },
                    personalSkills: context.userSkills,
                    excludeIds: context.standardSkillTools.excludeIds,
                  }
                : { scope: context.skillScope ?? { mode: 'agent' as const } }),
            });
            if (executor) {
              resolvedMcpServers.push(buildSkillServer());
              builtinExecutors[SKILL_SERVER_ID] = executor;
            }
          }

          // Attachment reader: the full text of files the prompt carries
          // only as an excerpt or a summary, read back on demand.
          if (context.attachmentTexts && attachmentToolsAvailable(context)) {
            const reader = createAttachmentReader(context.attachmentTexts);
            if (reader) {
              resolvedMcpServers.push(buildAttachmentServer());
              builtinExecutors[ATTACHMENT_SERVER_ID] = reader;
            }
          }

          // Whole-file translation: listed only when a translatable file is
          // in reach and the turn can run built-in tools. The gate is read
          // from the context alone; no client-sent marker turns it on.
          const translationTool = documentTranslationToolFor(context);
          if (translationTool) {
            resolvedMcpServers.push(buildDocumentTranslationServer());
            builtinExecutors[DOCUMENT_TRANSLATION_SERVER_ID] = translationTool;
          }

          // Custom-source (byom) routing: only the credential middleware can
          // set isCustomSourceModel (InputValidator strips it from the client
          // body), and it always binds endpoint + credential alongside. The
          // defensive throw ensures a byom model can never silently execute
          // against the app's default clients if that invariant breaks.
          if (
            context.model?.isCustomSourceModel &&
            (!context.foundryEndpoint || !context.userCredential)
          ) {
            throw PipelineError.critical(
              ErrorCode.MODEL_UNAVAILABLE,
              'Custom-source model is missing its resolved endpoint or credential',
            );
          }
          const customSource =
            context.model?.isCustomSourceModel &&
            context.foundryEndpoint &&
            context.userCredential
              ? {
                  endpoint: context.foundryEndpoint,
                  credential: context.userCredential,
                }
              : undefined;

          const response = await this.standardChatService.handleChat({
            messages: messagesToSend,
            model: context.model,
            user: context.user,
            systemPrompt: context.systemPrompt,
            temperature: context.temperature,
            stream: context.stream,
            reasoningEffort: context.reasoningEffort,
            verbosity: context.verbosity,
            // Stage timeout → cancel the upstream model call (issue #130).
            signal: context.stageSignal,
            // Loader channel for pre-stream retry / trim notices.
            emitActivity: context.emitActivity,
            botId: ragConfig?.botId,
            telemetry: context.telemetry,
            hostedRegion: context.hostedRegion,
            planningTokensPerMinute: planningTokensPerMinute(context),
            transcript,
            citations,
            tone: context.tone,
            pendingTranscriptions:
              context.processedContent?.pendingTranscriptions,
            streamingSpeed: context.streamingSpeed,
            mcpServers: resolvedMcpServers.length
              ? resolvedMcpServers
              : undefined,
            builtinExecutor,
            builtinExecutors,
            mcpPendingToolCalls: context.mcpPendingToolCalls,
            mcpLoopRound: context.mcpLoopRound,
            mcpMaxRounds:
              context.limits?.ceilings['feature.mcp.roundsPerRequest'],
            // One unit of the daily connector budget per approved remote
            // call; the loop names the key and gives the unit back when
            // the call is never sent (toolLoopCore.ts).
            mcpConsumeBudget: (limitKey) =>
              reserveToolBudget(context, limitKey),
            mcpToolExecutionDeadlineAt: toolExecutionDeadlineAt(context),
            blockedModelIds: context.limits?.blockedModelIds,
            mcpPlan: context.mcpPlan,
            approvalResponses: context.approvalResponses,
            customSource,
            // Phase 2 native code interpreter (Responses path) — staged by
            // ToolRouterEnricher for capable models. Session rides along for
            // generated-file persistence to the user's blob storage.
            nativeCodeInterpreter: context.nativeCodeInterpreter
              ? { ...context.nativeCodeInterpreter, session: context.session }
              : undefined,
          });

          // If we have active file cache updates, token consumption,
          // dropped files, or claim-quote verification chunks this turn,
          // append as metadata at end of stream.
          let finalResponse = response;
          const hasFileUpdates =
            (context.activeFilesCacheUpdates?.length ?? 0) > 0;
          const hasTokensConsumed =
            (context.activeFilesTokensConsumedThisTurn ?? 0) > 0;
          const hasDroppedFiles =
            (context.activeFilesDroppedThisTurn?.length ?? 0) > 0;
          const citationQuoteSources = context.processedContent?.metadata
            ?.citationQuoteSources as Record<string, string> | undefined;
          const hasQuoteSources =
            !!citationQuoteSources &&
            Object.keys(citationQuoteSources).length > 0;
          if (
            context.stream &&
            (hasFileUpdates ||
              hasTokensConsumed ||
              hasDroppedFiles ||
              hasQuoteSources) &&
            response.body
          ) {
            const encoder = new TextEncoder();
            const reader = response.body.getReader();
            const stream = new ReadableStream({
              start: async (controller) => {
                try {
                  while (true) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    controller.enqueue(value);
                  }

                  // Build metadata payload
                  const metadataPayload: Record<string, unknown> = {
                    action: 'file_cache_update',
                  };

                  if (hasFileUpdates) {
                    metadataPayload.fileCacheUpdates = (
                      context.activeFilesCacheUpdates ?? []
                    ).map((u) => ({
                      fileId: u.fileId,
                      processedContent: u.processedContent,
                    }));
                  }

                  if (hasTokensConsumed) {
                    metadataPayload.activeFilesTokensConsumed =
                      context.activeFilesTokensConsumedThisTurn;
                  }

                  if (hasDroppedFiles) {
                    metadataPayload.activeFilesDropped =
                      context.activeFilesDroppedThisTurn;
                  }

                  if (hasQuoteSources) {
                    // Verification corpus for model claim quotes — the
                    // client checks each quoted passage is a verbatim
                    // substring of the cited chunk, then discards this.
                    metadataPayload.citationQuoteSources = citationQuoteSources;
                  }

                  const metadata = `\n\n<<<METADATA_START>>>${JSON.stringify(metadataPayload)}<<<METADATA_END>>>`;
                  controller.enqueue(encoder.encode(metadata));
                } catch (err) {
                  controller.error(err);
                  return;
                }
                controller.close();
              },
            });
            finalResponse = new Response(stream, {
              headers: STREAMING_RESPONSE_HEADERS,
            });
          }

          // Record metrics
          const duration = Date.now() - startTime;
          MetricsService.recordRequest(ragConfig ? 'rag' : 'chat', duration, {
            user: context.user,
            success: true,
            model: context.modelId,
            botId: context.botId,
          });

          // Log to Azure Monitor (fire-and-forget)
          const logger = getAzureMonitorLogger();
          void logger.logChatCompletion({
            user: context.user,
            model: context.modelId,
            messageCount: messagesToSend.length,
            temperature: context.temperature,
            duration,
            hasFiles: context.hasFiles || false,
            hasImages: context.hasImages || false,
            hasRAG: !!ragConfig,
            botId: context.botId,
            reasoningEffort: context.reasoningEffort,
            telemetry: context.telemetry,
          });

          span.setAttribute('chat.final_message_count', messagesToSend.length);
          span.setAttribute('chat.duration_ms', duration);
          span.setStatus({ code: SpanStatusCode.OK });

          return {
            ...context,
            response: finalResponse,
          };
        } catch (error) {
          // Record error metrics
          MetricsService.recordError('chat_execution_failed', {
            user: context.user,
            operation: 'chat',
            model: context.modelId,
            message: error instanceof Error ? error.message : 'Unknown error',
          });

          // Log error to Azure Monitor (fire-and-forget)
          const logger = getAzureMonitorLogger();
          void logger.logError({
            user: context.user,
            errorCode: 'CHAT_EXECUTION_FAILED',
            errorMessage:
              error instanceof Error ? error.message : 'Unknown error',
            stackTrace: error instanceof Error ? error.stack : undefined,
            operation: 'chat',
            model: context.modelId,
            botId: context.botId,
            telemetry: context.telemetry,
          });

          // Check if RAG was being used (need to redeclare since it's outside span scope)
          const ragConfigInError =
            context.processedContent?.metadata?.ragConfig;
          MetricsService.recordRequest(
            ragConfigInError ? 'rag' : 'chat',
            Date.now() - startTime,
            {
              user: context.user,
              success: false,
              model: context.modelId,
              botId: context.botId,
            },
          );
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
   * Builds the final messages array from processed content and enrichments.
   *
   * Enricher output (context.enrichedMessages) and processor output
   * (context.processedContent) compose: enrichedMessages is the base, and
   * processedContent — file summaries, inline files, transcripts, converted
   * images — is injected into the last message on top of it. Both paths
   * supply different things (search context vs. uploaded-file content) and
   * both should reach the model when both are present.
   */
  private buildFinalMessages(context: ChatContext): Message[] {
    const baseMessages = context.enrichedMessages ?? context.messages;

    if (!context.processedContent) {
      return this.stripUnsupportedContentTypes(baseMessages);
    }

    const { fileSummaries, inlineFiles, transcripts, images, failedDocuments } =
      context.processedContent;

    const processedTextParts: string[] = [];

    // Named first, so the model reads what is missing before what is there.
    const failedNote = failedDocumentsNote(failedDocuments ?? []);
    if (failedNote) processedTextParts.push(failedNote);

    if (fileSummaries && fileSummaries.length > 0) {
      // The preamble matters: without it, models given only a condensed
      // summary respond by asking the user to "upload the file" they already
      // uploaded — the raw text simply cannot travel in the context window.
      // With the attachment reader on this turn, the full text is one tool
      // call away; without it, the summaries are all the model can see.
      const fullTextReachable =
        attachmentToolsAvailable(context) &&
        fileSummaries.every((f) => context.attachmentTexts?.[f.filename]);
      processedTextParts.push(
        'The user has ALREADY uploaded the following file(s). The full text was ' +
          'extracted server-side and condensed into the summaries below because ' +
          'it exceeds the context window. ' +
          'Never ask the user to upload, paste, or re-send the file. ' +
          (fullTextReachable
            ? 'Work from these summaries, and when the answer needs a passage, ' +
              'figure or wording they do not contain, find it in the full text ' +
              'with the search_attachment and read_attachment tools.\n\n'
            : 'The raw file cannot be passed to you. Work from these summaries, ' +
              'and if the task genuinely requires the full verbatim text, say ' +
              'that limitation explicitly while still doing your best with what ' +
              'is here.\n\n') +
          fileSummaries
            .map((f) => `[Document summary: ${f.filename}]\n${f.summary}`)
            .join('\n\n'),
      );
    }

    if (inlineFiles && inlineFiles.length > 0) {
      // Same rationale as the summaries preamble: bare fenced text reads as
      // "the user pasted this", and models respond by asking for the file
      // to be uploaded — which the user already did.
      processedTextParts.push(
        'The user has ALREADY uploaded the following file(s); the fenced ' +
          'blocks below are their extracted text (in full unless the block ' +
          'is marked as an excerpt). Never ask the user to ' +
          'upload, paste, or re-send these files — work directly from this ' +
          'content.\n\n' +
          inlineFiles
            .map((f) => '```' + f.filename + '\n' + f.content + '\n```')
            .join('\n\n'),
      );
    }

    if (transcripts && transcripts.length > 0) {
      processedTextParts.push(
        transcripts
          .map((t) => `[Audio/Video: ${t.filename}]\n${t.transcript}`)
          .join('\n\n'),
      );
    }

    const hasImagesToInject = !!(images && images.length > 0);

    if (processedTextParts.length === 0 && !hasImagesToInject) {
      return this.stripUnsupportedContentTypes(baseMessages);
    }

    const messages = [...baseMessages];
    const lastMessage = messages[messages.length - 1];

    if (typeof lastMessage.content === 'string') {
      const merged =
        processedTextParts.length > 0
          ? `${lastMessage.content}\n\n${processedTextParts.join('\n\n')}`
          : lastMessage.content;
      messages[messages.length - 1] = { ...lastMessage, content: merged };
    } else if (Array.isArray(lastMessage.content)) {
      const enrichedContent = [...lastMessage.content];

      const textParts: string[] = [];
      enrichedContent.forEach((c) => {
        if (c.type === 'text' && c.text) {
          textParts.push(c.text);
        }
      });
      textParts.push(...processedTextParts);

      const nonTextContent = enrichedContent.filter(
        (c) => c.type !== 'file_url' && c.type !== 'text',
      );

      // Replace image URLs with converted base64 from context.processedContent.images
      // The processors convert blob storage URLs to base64 data URLs for LLM consumption
      if (hasImagesToInject) {
        let imageIndex = 0;
        for (const item of nonTextContent) {
          if (
            item.type === 'image_url' &&
            'image_url' in item &&
            imageIndex < images!.length
          ) {
            (
              item as {
                type: 'image_url';
                image_url: { url: string; detail?: string };
              }
            ).image_url.url = images![imageIndex].url;
            (
              item as {
                type: 'image_url';
                image_url: { url: string; detail?: string };
              }
            ).image_url.detail = images![imageIndex].detail;
            imageIndex++;
          }
        }
      }

      const finalContent: typeof enrichedContent = [];

      if (textParts.length > 0) {
        finalContent.push({
          type: 'text',
          text: textParts.join('\n\n'),
        });
      }

      finalContent.push(...nonTextContent);

      messages[messages.length - 1] = {
        ...lastMessage,
        content:
          finalContent.length === 1 && finalContent[0].type === 'text'
            ? finalContent[0].text
            : finalContent,
      };
    }

    return this.stripUnsupportedContentTypes(messages);
  }

  /**
   * Executes a structured-data-extraction turn.
   *
   * Recipe mode is one call: the strict `json_schema` extraction emitted
   * by `ExtractionEnricher` runs against the user's model.
   *
   * Auto mode is two stages:
   *   1. Propose a flat schema via `proposeFlatSchema` (a residency-
   *      routed helper-model call). The result is synthesised into a
   *      transient `ExtractionRecipe` (id `auto`) so Stage 2 reuses the
   *      same code path as recipe mode.
   *   2. Run the strict `json_schema` extraction with the synthesised
   *      recipe.
   *
   * The non-streaming result is surfaced through the SSE metadata
   * channel (`extractionResult` key) so the client's existing stream
   * consumer picks it up alongside transcripts and active-file updates.
   */
  private async executeExtraction(
    context: ChatContext,
    messagesToSend: Message[],
    extraction: ExtractionRequest,
    responseFormat: ExtractionResponseFormat | undefined,
    startTime: number,
    span: Span,
  ): Promise<Response> {
    let effectiveExtraction = extraction;
    let effectiveResponseFormat = responseFormat;
    let effectiveSystemPrompt = context.systemPrompt;
    let proposedFields: RecipeField[] | undefined;

    if (extraction.recipes.length === 0) {
      // Stage 1: propose a flat schema from the source material.
      console.log(
        '[StandardChatHandler] Auto-mode stage 1: proposing flat schema',
      );

      // Residency-routed helper call, with the user's chat model as the
      // fallback (see auxiliaryTurnRouting).
      const routing = auxiliaryTurnRouting(context, this.standardChatService);
      const promptParts = this.messagesToPromptParts(messagesToSend);
      proposedFields = await proposeFlatSchema(promptParts, {
        region: routing.region,
        fallback: routing.structuredFallback,
        onUsage: routing.onUsage,
        signal: routing.signal,
      });

      // Synthesise a transient recipe so Stage 2 reuses recipe mode.
      const now = new Date().toISOString();
      const syntheticRecipe: ExtractionRecipe = {
        id: 'auto',
        name: 'Auto-extracted',
        instructions:
          'Extract every record described in the material below using the fields defined for this recipe.',
        fields: proposedFields,
        createdAt: now,
        updatedAt: now,
      };

      effectiveExtraction = {
        recipeIds: ['auto'],
        recipes: [syntheticRecipe],
        autoMode: true,
      };

      const composed = recipesToResponseFormat([syntheticRecipe]);
      effectiveResponseFormat = {
        name: composed.name,
        schema: composed.schema,
        strict: composed.strict,
        recipeOrder: composed.recipeOrder,
        keyByRecipeId: composed.keyByRecipeId,
      };

      // ExtractionEnricher skipped the prompt addendum for auto-mode; add
      // it now that we have a real recipe to describe.
      const addendum = composeExtractionPrompt([syntheticRecipe]);
      effectiveSystemPrompt = context.systemPrompt
        ? `${context.systemPrompt}\n\n${addendum}`
        : addendum;

      console.log(
        `[StandardChatHandler] Auto-mode stage 2: extracting against proposed schema (${proposedFields.length} fields)`,
      );
    }

    if (!effectiveResponseFormat) {
      throw new Error(
        'executeExtraction reached extraction call without a response format (recipe mode expected ExtractionEnricher to set one)',
      );
    }

    const { parsed } = await this.standardChatService.handleExtraction({
      messages: this.stripUnsupportedContentTypes(messagesToSend),
      model: context.model,
      user: context.user,
      systemPrompt: effectiveSystemPrompt,
      responseFormat: effectiveResponseFormat,
    });

    const extractionResult = this.buildExtractionResultContent(
      parsed,
      effectiveExtraction,
      effectiveResponseFormat,
    );

    // Auto mode: stamp the proposed schema onto the dataset so the
    // renderer can offer "Save as recipe".
    if (proposedFields && extractionResult.datasets.length > 0) {
      extractionResult.datasets[0] = {
        ...extractionResult.datasets[0],
        proposedSchema: {
          instructions: effectiveExtraction.recipes[0].instructions,
          fields: proposedFields.map((f) => ({
            name: f.name,
            label: f.label,
            type: f.type,
            required: f.required,
            description: f.description,
          })),
        },
      };
    }

    const totalRows = extractionResult.datasets.reduce(
      (sum, d) => sum + d.rows.length,
      0,
    );

    console.log(
      `[StandardChatHandler] Extraction complete: ${extractionResult.datasets.length} dataset(s), ${totalRows} total row(s)`,
    );

    const duration = Date.now() - startTime;
    MetricsService.recordRequest('chat', duration, {
      user: context.user,
      success: true,
      model: context.modelId,
    });
    span.setAttribute(
      'chat.extraction.dataset_count',
      extractionResult.datasets.length,
    );
    span.setAttribute('chat.extraction.row_count', totalRows);
    span.setAttribute('chat.duration_ms', duration);
    span.setStatus({ code: SpanStatusCode.OK });

    const metadataPayload: Record<string, unknown> = { extractionResult };

    // Include the same active-file passthrough fields the streaming branch
    // emits, so pinning / token-consumption updates round-trip correctly
    // even on an extraction turn.
    if ((context.activeFilesCacheUpdates?.length ?? 0) > 0) {
      metadataPayload.fileCacheUpdates = (
        context.activeFilesCacheUpdates ?? []
      ).map((u) => ({
        fileId: u.fileId,
        processedContent: u.processedContent,
      }));
    }
    if ((context.activeFilesTokensConsumedThisTurn ?? 0) > 0) {
      metadataPayload.activeFilesTokensConsumed =
        context.activeFilesTokensConsumedThisTurn;
    }
    if ((context.activeFilesDroppedThisTurn?.length ?? 0) > 0) {
      metadataPayload.activeFilesDropped = context.activeFilesDroppedThisTurn;
    }

    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        // No text body — the client's stream consumer recognises the
        // `extractionResult` field in the metadata and replaces the
        // assistant message's `content` with it. Leading `\n\n` matches
        // the canonical metadata-block prefix used elsewhere in the
        // pipeline (transcript path, active-file passthrough).
        const metadataStr = `\n\n<<<METADATA_START>>>${JSON.stringify(metadataPayload)}<<<METADATA_END>>>`;
        controller.enqueue(encoder.encode(metadataStr));
        controller.close();
      },
    });

    return new Response(stream, { headers: STREAMING_RESPONSE_HEADERS });
  }

  /**
   * Maps the parsed JSON output of the structured-output call to an
   * `ExtractionResultContent`. One dataset per recipe; auto-mode hits
   * this same path with the synthesised recipe from Stage 1.
   */
  private buildExtractionResultContent(
    parsed: Record<string, unknown>,
    extraction: ExtractionRequest,
    responseFormat: ExtractionResponseFormat,
  ): ExtractionResultContent {
    // One dataset per recipe.
    const keyByRecipeId = responseFormat.keyByRecipeId ?? {};
    const datasets: ExtractionDataset[] = extraction.recipes.map((recipe) => {
      const key = keyByRecipeId[recipe.id];
      const rawRows = key ? parsed[key] : undefined;
      const rows = Array.isArray(rawRows)
        ? (rawRows.filter(
            (r) => r !== null && typeof r === 'object' && !Array.isArray(r),
          ) as Array<Record<string, unknown>>)
        : [];
      return {
        recipeId: recipe.id,
        recipeName: recipe.name,
        fields: recipe.fields.map((f) => ({
          name: f.name,
          label: f.label,
          type: f.type,
          required: f.required,
        })),
        rows,
      };
    });

    return { type: 'extraction_result', datasets };
  }

  /**
   * Flattens chat messages into plain-text fragments for the auto-mode
   * Stage 1 propose call. Each non-empty message becomes one fragment;
   * the caller joins them with blank lines. File content has already
   * been inlined by `FileProcessor` upstream, so this captures the
   * material the user actually wants extracted.
   */
  private messagesToPromptParts(messages: Message[]): string[] {
    const parts: string[] = [];
    for (const message of messages) {
      const text = this.extractTextFromMessage(message);
      if (text.trim().length > 0) {
        parts.push(text);
      }
    }
    return parts;
  }

  private extractTextFromMessage(message: Message): string {
    const content = message.content;
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
      const texts: string[] = [];
      for (const part of content) {
        if (part.type === 'text') {
          texts.push((part as TextMessageContent).text);
        }
      }
      return texts.join('\n');
    }
    if (
      content &&
      typeof content === 'object' &&
      'type' in content &&
      content.type === 'text'
    ) {
      return (content as TextMessageContent).text;
    }
    return '';
  }

  /**
   * Adds an attachment reference to a message's remaining content: appended
   * to its first text part, or as the only text part when it has none.
   *
   * @param content - Content parts left after filtering.
   * @param reference - Reference text, or undefined when no file was removed.
   * @returns New content parts; `content` itself when there is no reference.
   */
  private static withAttachmentReference(
    content: MessageContent[],
    reference: string | undefined,
  ): MessageContent[] {
    if (!reference) return content;
    const textIndex = content.findIndex((c) => c.type === 'text');
    if (textIndex === -1) {
      return [{ type: 'text', text: reference }, ...content];
    }
    const textPart = content[textIndex] as TextMessageContent;
    const text = textPart.text ? `${textPart.text}\n\n${reference}` : reference;
    return content.map((c, i) => (i === textIndex ? { ...textPart, text } : c));
  }

  /**
   * Strips content types not supported by LLM APIs from messages.
   * This is a defensive measure to ensure 'file_url' and other internal
   * content types never reach the API even if upstream processing fails.
   *
   * @param messages - The messages to sanitize
   * @returns Messages with only API-supported content types
   */
  private stripUnsupportedContentTypes(messages: Message[]): Message[] {
    return messages.map((message) => {
      // String content is always valid
      if (typeof message.content === 'string') {
        return message;
      }

      // Non-array content, pass through
      if (!Array.isArray(message.content)) {
        return message;
      }

      // Filter out unsupported content types. Removed files leave a named
      // reference behind (see attachmentReferenceText): a history message
      // that was only an upload must not read as a failed upload.
      const filteredContent = StandardChatHandler.withAttachmentReference(
        message.content.filter((c: MessageContent) =>
          ALLOWED_CONTENT_TYPES.includes(c.type),
        ),
        attachmentReferenceText(message.content),
      );

      // Nothing left and no file to name: keep the turn non-empty.
      if (filteredContent.length === 0) {
        return {
          ...message,
          content: OMITTED_CONTENT_PLACEHOLDER,
        };
      }

      // If only one text item remains, convert to string for simplicity
      if (
        filteredContent.length === 1 &&
        filteredContent[0].type === 'text' &&
        'text' in filteredContent[0]
      ) {
        return {
          ...message,
          content: (filteredContent[0] as TextMessageContent).text,
        };
      }

      return {
        ...message,
        content: filteredContent,
      };
    });
  }
}
