import { createBlobStorageClient } from '@/lib/services/blobStorageFactory';
import { partitionBuiltinMcpEntries } from '@/lib/services/chat/handlers/builtinM365Server';
import { DOCUMENT_TRANSLATION_AVAILABLE_NOTICE } from '@/lib/services/chat/routing/documentTranslationIntent';
import {
  documentTranslationOffer,
  documentTranslationRouterHint,
  documentTranslationToolAvailable,
} from '@/lib/services/chat/tools/documentTranslationAccess';
import { consumeToolBudget } from '@/lib/services/limits/toolBudget';
import { getAzureMonitorLogger } from '@/lib/services/observability';
import { recordTokenUsage } from '@/lib/services/observability/tokenUsageRecorder';
import { peekOrgAgentById } from '@/lib/services/orgAgents/orgAgentRegistry';
import { getSkillRoutingCatalog } from '@/lib/services/skills/skillCatalog';
import { auxiliaryRegion } from '@/lib/services/skills/skillRegion';
import { WebSearchConfigService } from '@/lib/services/webSearch/config/WebSearchConfigService';
import { ResolvedMultiStepConfig } from '@/lib/services/webSearch/config/types';

import { getUserIdFromSession } from '@/lib/utils/app/user/session';
import { BlobProperty } from '@/lib/utils/server/blob/blob';
import { loadDocument } from '@/lib/utils/server/file/fileHandling';
import { getContentType } from '@/lib/utils/server/file/mimeTypes';
import { sanitizeForLog } from '@/lib/utils/server/log/logSanitization';
import {
  SEARCH_STATE_RECORD_LABEL,
  SEARCH_STATE_RECORD_NAME,
  decodeSearchState,
  encodeSearchState,
  isContinuableSearchState,
} from '@/lib/utils/shared/searchState';

import { FileMessageContent, Message, ToolRouterResponse } from '@/types/chat';
import { InterpreterMode } from '@/types/interpreterMode';
import { OpenAIModel, OpenAIModelID, OpenAIModels } from '@/types/openai';
import { Citation } from '@/types/rag';
import { SearchMode } from '@/types/searchMode';
import {
  MAX_SEARCH_RESULT_COUNT,
  PrecomputedSearchResults,
  ResolvedWebSearchProvider,
  SearchHeadlineEntry,
  WebSearchCategory,
  sanitizeWebSearchOptions,
} from '@/types/webSearch';

import { ToolRouterService } from '../ToolRouterService';
import { structuredFallbackForTurn } from '../auxiliaryTurnRouting';
import { ChatContext, shouldExecuteAsAgent } from '../pipeline/ChatContext';
import { STAGE_TIMEOUTS } from '../pipeline/ChatPipeline';
import { BasePipelineStage } from '../pipeline/PipelineStage';
import { fullTextAccess } from '../processors/attachmentAccess';
import { excerptInlineFilesForReaccess } from '../processors/mountedFileExcerpt';
import {
  type AgentSearchGuidance,
  agentEmptySearchNotice,
  agentSearchGuidance,
  questionWithinSites,
} from '../routing/agentSearchGuidance';
import {
  agentWebSearchReason,
  mergeWebCitations,
  noWebSearchReminder,
  sourceProvenanceNote,
} from '../routing/sourceProvenance';
import type {
  StructuredDecisionFallback,
  StructuredDecisionProvider,
} from '../routing/structuredDecisionFallback';
import {
  CodeInterpreterInputFile,
  CodeInterpreterResult,
  CodeInterpreterTool,
} from '../tools/CodeInterpreterTool';
import { ToolResult, WebSearchToolParams } from '../tools/Tool';
import {
  WebSearchTool,
  resolveDefaultWebSearchProvider,
} from '../tools/WebSearchTool';
import { fetchArticleText, readCitedSources } from '../tools/citedSourceReader';
import {
  checkDocumentLength,
  runDocumentTrim,
} from '../tools/documentTrim/DocumentTrimPipeline';
import {
  TrimTarget,
  TrimmableDocument,
  pickTrimmableDocument,
} from '../tools/documentTrim/trimDetector';
import {
  INTERPRETER_STAGING_MAX_BYTES,
  selectInterpreterInputRefs,
} from '../tools/interpreterInputRefs';
import {
  MultiStepResult,
  PriorSearchState,
  buildMultiStepDigest,
  buildOutcomeNote,
  runMultiStepSearch,
  toPriorSearchState,
} from '../tools/multiStepSearch';
import { buildNewsResult } from '../tools/newsSearch';
import { SearchAssessor } from '../tools/searchAssessor';
import {
  WEB_ENGINE_CATEGORY,
  getSearxngCapabilities,
} from '../tools/searxngCapabilities';
import {
  SearxngSearchOutcome,
  describeSearchHealth,
  isSearxngConfigured,
  isSearxngThrottled,
  searchHealthReport,
} from '../tools/searxngSearch';
import {
  INTERPRETER_UNAVAILABLE_NOTICE,
  interpreterAdvertisedButUnavailable,
  interpreterRequested,
  nativeInterpreterCapable,
} from './interpreterCapability';
import { prependContextToMessage } from './messageContext';
import { searchRequested } from './searchRequest';

import { env } from '@/config/environment';
import { emitSearchInterim, emitToolCallRecord } from '@/lib/streamMarkers';

/**
 * ToolRouterEnricher adds intelligent tool routing capabilities.
 *
 * Responsibilities:
 * - Determines if web search / code execution is needed (INTELLIGENT modes)
 * - Forces web search (SearchMode.ALWAYS) and/or code execution
 *   (InterpreterMode.ALWAYS)
 * - Executes search and the code interpreter as tools
 * - Adds tool results to messages; emits the interpreter's TOOL_CALL_RECORD
 *   (code + output + generated files) onto the response stream
 *
 * Modifies context:
 * - context.enrichedMessages (adds tool results)
 *
 * Note: This enricher runs AFTER content processing, so it can work with:
 * - Raw text queries
 * - Queries about uploaded files
 * - Queries about images
 * - Queries about transcribed audio
 */
export class ToolRouterEnricher extends BasePipelineStage {
  readonly name = 'ToolRouterEnricher';

  // Fail-fast budget for the search round-trip. The user sees NO answer
  // tokens until pre-routing finishes, so a slow search stalls the whole
  // answer. Env-tunable (WEB_SEARCH_TIMEOUT_MS, default 120s — Foundry
  // search agent runs typically need 35-90s); on timeout the turn degrades
  // to a knowledge answer with an honest notice instead of blocking for
  // the full stage budget.
  private static readonly SEARCH_TIMEOUT_MS = env.WEB_SEARCH_TIMEOUT_MS;

  // Code execution legitimately runs long (package imports, real data
  // crunching) — keep a generous budget, just under the stage timeout so
  // failures degrade via our catch instead of being killed silently.
  private static readonly INTERPRETER_TIMEOUT_MS =
    STAGE_TIMEOUTS.ToolRouterEnricher - 5000;

  /**
   * This turn's sub-tool interpreter (and document-trim) budget: scaled to
   * the files it mounts (pipeline/turnBudget.ts), never below the compiled
   * default. The tool stage's own timeout is sized to cover it.
   */
  private static interpreterTimeoutMs(context: ChatContext): number {
    return Math.max(
      ToolRouterEnricher.INTERPRETER_TIMEOUT_MS,
      context.turnBudget?.interpreterMs ?? 0,
    );
  }

  // "Executed by" label on the search tool record for feed-based providers
  // (the Bing executor replaces its own with the deployment it ran on).
  private static readonly PROVIDER_LABELS: Record<
    ResolvedWebSearchProvider,
    string
  > = {
    searxng: 'SearXNG',
    news: 'GDELT + Google News',
    gdelt: 'GDELT',
    'google-news': 'Google News',
    bing: 'Bing',
    combined: 'Bing + Google News',
  };

  /**
   * The executor to record: what the search result reports about itself
   * (Bing names the deployment it resolved), else the provisional label.
   * A combined result keeps its feed half in the name when headlines were
   * actually merged in.
   */
  private static executorOf(
    result: { metadata?: Record<string, unknown> },
    provisional: string,
  ): string {
    const reported = result.metadata?.executor;
    if (typeof reported !== 'string') return provisional;
    return provisional === 'Bing + Google News' && result.metadata?.merged
      ? `${reported} + Google News`
      : reported;
  }

  /**
   * The record's "what went wrong" suffix: a combined search whose Bing
   * leg failed, or a SearXNG search another backend answered for (Bing
   * first, the news feeds when Bing cannot run — WebSearchTool's
   * searxngFallback), or one whose web engines did not answer.
   */
  private static degradedNoteOf(result: {
    metadata?: Record<string, unknown>;
  }): string {
    const meta = result.metadata ?? {};
    if (meta.bingFailed) return ' (Bing failed — Google News headlines only)';
    if (meta.searxngFallback) {
      return meta.fallbackProvider === 'bing'
        ? ' (MSF web search unavailable — Bing used instead)'
        : ' (MSF web search unavailable — news feeds used instead)';
    }
    if (meta.searxngDegraded) {
      return ' (MSF web search engines did not answer — news and reference engines only)';
    }
    return '';
  }

  // Multi-step search (docs/WEB_SEARCH_MULTI_STEP.md). The loop ends on its
  // own deadline and hands back what it gathered; the margin keeps a step
  // that overruns from losing everything to the outer search timeout.
  private static readonly MULTI_STEP_TIMEOUT_MARGIN_MS = 15_000;
  private static readonly PAGE_READ_TIMEOUT_MS = 10_000;
  // Earlier turns the assessor sees, so "this book" / "that policy" resolve.
  private static readonly ASSESSOR_CONTEXT_MESSAGES = 4;
  private static readonly ASSESSOR_CONTEXT_CHARS = 500;
  // The interim panel shows what the search has so far; the echo-back
  // schema caps what it may return (MAX_SEARCH_RESULT_COUNT entries, 5
  // queries), and a "brief description" is enough while waiting.
  private static readonly INTERIM_SNIPPET_CHARS = 220;
  // With a loop behind it, the first round is narrow: the router may plan
  // up to five facets, but each query fans out to every general engine of
  // a shared, easily throttled instance. Two to start; the loop adds
  // facets one at a time only if the assessor asks.
  private static readonly MULTI_STEP_FIRST_ROUND_QUERIES = 2;
  // Per-user pacing across turns (per replica): a "keep searching" loop
  // must not be able to burn the shared engines.
  private static readonly USER_SEARCH_WINDOW_MS = 60_000;
  private static readonly USER_SEARCHES_PER_WINDOW = 8;
  private static recentSearchesByUser = new Map<string, number[]>();
  // Tool-record ids must be unique within a turn; a multi-step search emits
  // several records, possibly within the same millisecond.
  private static searchRecordSeq = 0;

  private toolRouterService: ToolRouterService;
  private webSearchTool: WebSearchTool;
  private codeInterpreterTool: CodeInterpreterTool;
  private searchAssessor?: SearchAssessor;
  private decisionProvider?: StructuredDecisionProvider;

  constructor(
    toolRouterService: ToolRouterService,
    // Absent → every search is single-step (the pre-multi-step behaviour).
    searchAssessor?: SearchAssessor,
    // Absent → an auxiliary routing outage degrades to "no tools".
    decisionProvider?: StructuredDecisionProvider,
  ) {
    super();
    this.toolRouterService = toolRouterService;
    this.webSearchTool = new WebSearchTool();
    this.codeInterpreterTool = new CodeInterpreterTool();
    this.searchAssessor = searchAssessor;
    this.decisionProvider = decisionProvider;
  }

  /**
   * The routing second chance for this turn: the user's own chat model,
   * under the turn's residency (see structuredFallbackForTurn).
   */
  private decisionFallbackFor(
    context: ChatContext,
  ): StructuredDecisionFallback | undefined {
    return structuredFallbackForTurn(context, this.decisionProvider);
  }

  /**
   * Whether web search is requested for this turn (mode + org-agent gate).
   * Prompt agents also arrive via botId but ride the standard execution
   * path — tools must behave exactly as for a plain model, so they take the
   * standard mode check instead of the static org-agent gate (mirrors
   * RAGEnricher's `!context.promptAgent` guard).
   */
  private searchRequested(context: ChatContext): boolean {
    return searchRequested(context);
  }

  private nativeInterpreterCapable(context: ChatContext): boolean {
    return nativeInterpreterCapable(context);
  }

  private interpreterRequested(context: ChatContext): boolean {
    return interpreterRequested(context);
  }

  /**
   * Runs when a tool may be routed (search or code execution requested),
   * and also when neither is but the turn has one decision left to make:
   * whether it asks for a whole-file translation, on a model where the
   * translation tool is listed only on request.
   */
  shouldRun(context: ChatContext): boolean {
    return (
      this.toolsRequested(context) ||
      documentTranslationOffer(context) === 'on-request'
    );
  }

  /** Whether web search or code execution is requested for this turn. */
  private toolsRequested(context: ChatContext): boolean {
    return this.searchRequested(context) || this.interpreterRequested(context);
  }

  /** Typed prompts this long are almost certainly pasted-in material. */
  private static readonly PASTED_CONTENT_MIN_CHARS = 1000;

  /**
   * Whether the user supplied their own source material this turn —
   * uploaded files/images/audio on the current message, processed file
   * content, or a text block large enough that it was clearly pasted, not
   * typed. The router classifier then defaults to NOT searching so web
   * results don't dilute the provided sources; only an explicit in-message
   * search request (or SearchMode.ALWAYS, which never reaches the
   * classifier) overrides that.
   */
  private hasUserProvidedContent(
    context: ChatContext,
    rawUserPrompt: string,
  ): boolean {
    if (context.hasFiles || context.hasImages || context.hasAudio) return true;
    const processed = context.processedContent;
    if (
      processed &&
      ((processed.fileSummaries?.length ?? 0) > 0 ||
        (processed.inlineFiles?.length ?? 0) > 0 ||
        (processed.transcripts?.length ?? 0) > 0)
    ) {
      return true;
    }
    return rawUserPrompt.length >= ToolRouterEnricher.PASTED_CONTENT_MIN_CHARS;
  }

  /**
   * Whether this request continues a round of the tool loop instead of
   * opening a turn: it resumes calls that were held for approval, or its
   * last message is not the user's (the paused round's reply comes last).
   * Nothing is routed for such a request. Routing reads the LAST message,
   * which would be the assistant's own sentence: a search decided from it
   * would run and be written into the assistant's message, and a native
   * interpreter turn would download every attachment again only to drop
   * it. The round's tools were decided when the turn opened.
   *
   * @param context - The chat context of the request.
   * @returns True for a continued round. Pure: no I/O.
   */
  private static continuesToolLoopRound(context: ChatContext): boolean {
    if (context.mcpPendingToolCalls?.length) return true;
    const messages = context.messages ?? [];
    return messages[messages.length - 1]?.role !== 'user';
  }

  protected async executeStage(context: ChatContext): Promise<ChatContext> {
    const toolsRouted =
      this.toolsRequested(context) &&
      !ToolRouterEnricher.continuesToolLoopRound(context)
        ? await this.routeTools(context)
        : context;
    const routed = this.applyRouterNotes(
      ToolRouterEnricher.withoutNativeInterpreterForTranslation(
        await this.decideDocumentTranslation(toolsRouted),
      ),
    );
    // The system prompt advertised file generation whenever the interpreter
    // mode is on. If this turn's model cannot run code natively and no
    // sub-tool run happened, withdraw that claim, or the model narrates a
    // file it never made (a "[blocked]" download link).
    if (
      interpreterAdvertisedButUnavailable(routed, shouldExecuteAsAgent(routed))
    ) {
      console.log(
        '[ToolRouterEnricher] No code ran for a non-native model; withdrawing the file-generation claim',
      );
      // A turn that lists the translation tool can still produce that one
      // file: say so, or the notice talks the model out of the tool, or
      // out of the file the tool has just handed over. Keyed on the tool
      // being listed, whatever listed it: the router's yes, a resumed
      // approval (the round that reports the result), or a model on which
      // the tool is always listed.
      const translationNotice = documentTranslationToolAvailable(routed)
        ? `\n\n${DOCUMENT_TRANSLATION_AVAILABLE_NOTICE}`
        : '';
      return {
        ...routed,
        systemPrompt: `${routed.systemPrompt}\n\n${INTERPRETER_UNAVAILABLE_NOTICE}${translationNotice}`,
      };
    }
    return routed;
  }

  /**
   * Records the pre-model answer to "does this turn ask for a whole-file
   * translation?" on the context, and logs it. The log line carries the
   * outcome and who was asked, never the message or a file name.
   *
   * @param context - A turn whose translation tool is listed on request.
   * @param wanted - The model's answer; null when the call failed or
   *   timed out, which is recorded as "not requested".
   * @param askedIn - Whether the answer came with the tool router's own
   *   decision or from the one-field call.
   */
  private static withDocumentTranslationDecision(
    context: ChatContext,
    wanted: boolean | null,
    askedIn: 'tool router call' | 'own call',
  ): ChatContext {
    if (wanted === null) {
      console.warn(
        `[ToolRouterEnricher] Whole-file translation decision unavailable (${askedIn}); translate_document is not offered and the turn stays on the Responses path`,
      );
    } else {
      console.log(
        `[ToolRouterEnricher] Whole-file translation requested: ${wanted} (${askedIn})${wanted ? '; translate_document is offered and the turn takes the tool loop' : ''}`,
      );
    }
    return { ...context, documentTranslationRequested: wanted === true };
  }

  /**
   * Makes the translation decision for a turn that needs one and did not
   * get it from the tool router's own call: the router was skipped (search
   * and code execution off, forced, or deferred to the native interpreter)
   * or returned early. One helper-model call, only on turns where a
   * translatable file is in reach and the tool is listed on request
   * (documentTranslationOffer). Every other turn is returned unchanged.
   *
   * The call is best-effort (ToolRouterService.classifyDocumentTranslation:
   * a short deadline, no second chance on the user's chat model). A failed
   * or timed-out call leaves the tool off and the turn on the Responses
   * path. It is logged and not shown: these are turns on which the person
   * may have switched every tool off, and "tool routing unavailable" would
   * report a tool they never asked for.
   */
  private async decideDocumentTranslation(
    context: ChatContext,
  ): Promise<ChatContext> {
    if (documentTranslationOffer(context) !== 'on-request') return context;
    // Answered already, inside the router's combined decision.
    if (context.documentTranslationRequested !== undefined) return context;
    // A code run (the document-trim pipeline) already did this turn's work
    // on the file: there is no translation left to ask about.
    if (context.codeInterpreterAttempted) return context;

    // The user's own words: the enriched copy of the last message may
    // already carry search results or tool output in front of them.
    const lastMessage = context.messages[context.messages.length - 1];
    const wanted = await this.toolRouterService.classifyDocumentTranslation({
      onUsage: (usage, model) =>
        recordTokenUsage(usage, model, context.user, false, context.telemetry),
      messages: context.messages,
      currentMessage: this.extractTextFromContent(lastMessage.content),
      candidates:
        documentTranslationRouterHint(context).documentTranslationCandidates ??
        [],
      region: auxiliaryRegion(context.user.region, context.hostedRegion),
      signal: context.stageSignal,
    });
    return ToolRouterEnricher.withDocumentTranslationDecision(
      context,
      wanted,
      'own call',
    );
  }

  /**
   * A turn that lists the translation tool runs on the chat.completions
   * tool loop, which cannot carry the native code interpreter. When the
   * enricher had already staged that interpreter, withdraw it together
   * with the notes that only describe its sandbox, so the model is not
   * told about a sandbox the turn no longer has. The system prompt's claim
   * is withdrawn by executeStage (interpreterAdvertisedButUnavailable).
   * Every other turn is returned unchanged, a resumed round included:
   * nothing is staged for it (continuesToolLoopRound).
   */
  private static withoutNativeInterpreterForTranslation(
    context: ChatContext,
  ): ChatContext {
    if (
      !context.nativeCodeInterpreter ||
      !documentTranslationToolAvailable(context)
    ) {
      return context;
    }
    console.log(
      '[ToolRouterEnricher] Whole-file translation tool listed; native code interpreter withdrawn for this turn (tool loop)',
    );
    const sandboxNotes = new Set(context.nativeInterpreterNotes ?? []);
    const routerNotes = (context.routerNotes ?? []).filter(
      (note) => !sandboxNotes.has(note),
    );
    return {
      ...context,
      nativeCodeInterpreter: undefined,
      nativeInterpreterNotes: undefined,
      routerNotes: routerNotes.length ? routerNotes : undefined,
    };
  }

  /** Prepends the accumulated `routerNotes` to the last message, once. */
  private applyRouterNotes(context: ChatContext): ChatContext {
    if (!context.routerNotes?.length) return context;
    const messages = context.enrichedMessages || context.messages;
    const last = messages[messages.length - 1];
    return {
      ...context,
      enrichedMessages: [
        ...messages.slice(0, -1),
        this.prependContextToMessage(last, context.routerNotes.join('\n\n')),
      ],
      routerNotes: undefined,
    };
  }

  /** Returns `context` with `note` appended to its router notes. */
  private static withRouterNote(
    context: ChatContext,
    note: string | undefined,
  ): ChatContext {
    return note
      ? { ...context, routerNotes: [...(context.routerNotes ?? []), note] }
      : context;
  }

  /**
   * Note for attachments the sandbox could not load this turn, so the model
   * never claims to have read them with code (an excerpt may still say the
   * full file is "available to your code interpreter").
   */
  private static unmountedFilesNote(unmounted: string[]): string | undefined {
    if (unmounted.length === 0) return undefined;
    return (
      `Note: these attached files could not be loaded into the code interpreter this turn (size budget or read error): ${unmounted.join(', ')}. ` +
      'Do not claim to have opened them with code; work only from the text provided for them in this conversation, and say so if that limits the answer.'
    );
  }

  /**
   * Note naming the files that are mounted in the sandbox although their
   * text is not in this turn's prompt (active files over the per-turn token
   * budget). Nothing else tells the model they exist, and without it the
   * model reports earlier uploads as unavailable.
   */
  private static mountedWithoutTextNote(
    filenames: string[],
  ): string | undefined {
    if (filenames.length === 0) return undefined;
    return (
      `Note: these files from earlier in the conversation are mounted in the code interpreter, but their text is not included in this turn's context (context budget): ${filenames.join(', ')}. ` +
      'They are available: open them with code whenever the task involves them, and never ask the user to upload them again.'
    );
  }

  /**
   * On an M365 agent turn that ends up without a web search, says so right
   * next to the user's message (sourceProvenance.ts: noWebSearchReminder).
   * Other turns are returned unchanged.
   */
  private static withNoWebSearchReminder(context: ChatContext): ChatContext {
    // With the web closed for the turn (owner switch or search mode) the
    // agent's own stage has already placed the note; do not repeat it.
    if (!context.m365Agent || !searchRequested(context)) return context;
    const messages = context.enrichedMessages || context.messages;
    const last = messages[messages.length - 1];
    if (!last || last.role !== 'user') return context;
    const reminder = noWebSearchReminder(
      context.processedContent?.metadata?.citations ?? [],
    );
    return {
      ...context,
      enrichedMessages: [
        ...messages.slice(0, -1),
        prependContextToMessage(last, reminder),
      ],
    };
  }

  /**
   * The instruction that keeps an agent's own documents and web findings
   * apart in the answer's wording (sourceProvenance.ts). Empty on turns
   * without a knowledge base.
   */
  private static provenanceNote(
    context: ChatContext,
    existingCitations: Citation[],
    webCount: number,
  ): string {
    const note = sourceProvenanceNote({
      existing: existingCitations,
      webCount,
      knowledgeSearch: context.agentKnowledge?.status ?? 'none',
    });
    return note ? `\n\n${note}` : '';
  }

  /**
   * The note for the model when a search ran and found nothing usable. A
   * plain model is told to answer from its own knowledge; an agent bound to
   * its owner's instructions reports the miss and follows those instead.
   */
  private static emptySearchNotice(context: ChatContext): string {
    const agentGuidance = agentSearchGuidance(context);
    if (agentGuidance) return agentEmptySearchNotice(agentGuidance);
    return (
      `Note: a live web search ran for this request but found no useful sources. ` +
      `Mention that ONCE, briefly. Then answer the user's ACTUAL question confidently from your own knowledge, as specifically as you can. ` +
      `If you do not have specific knowledge of the event or fact being asked about, say so in one sentence and suggest narrowing the question — ` +
      `do NOT pad the answer with generic background, and do not apologize repeatedly or speculate about why the search failed.`
    );
  }

  /**
   * The conversation the router classifies. When the turn carries an
   * agent's knowledge search, the router receives the passages through
   * `agentGuidance`, so the retrieval stage's system message (the same
   * passages wrapped in answer-writing rules) is left out: it would only
   * reach the router in conversations short enough to fit its history
   * window, making the decision depend on conversation length.
   */
  private static routerConversation(
    messages: Message[],
    agentGuidance: AgentSearchGuidance | undefined,
  ): Message[] {
    if (!agentGuidance?.knowledge) return messages;
    return messages.filter((message) => message.role !== 'system');
  }

  /** Decides and runs this turn's tools (search, sub-tool interpreter). */
  private async routeTools(context: ChatContext): Promise<ChatContext> {
    // Start with current messages (may already be enriched by RAG)
    const baseMessages = context.enrichedMessages || context.messages;

    // Extract the last message text for tool routing decision
    const lastMessage = baseMessages[baseMessages.length - 1];
    let currentMessage = this.extractTextFromContent(lastMessage.content);
    // Capture the raw user prompt before file/transcript context gets
    // merged in below. The router LLM benefits from seeing the enriched
    // context, but a literal web search query should be just what the user
    // typed — pasting a 50-page document as the search query bloats input
    // tokens and confuses the search backend.
    const rawUserPrompt = currentMessage;

    // Include processed file EXCERPTS and an attachment manifest in the
    // routing input. Excerpts (not full content): the classifier only needs
    // to know what the material is about — feeding a whole manuscript
    // buried the user's 8-word request under ~20k tokens, which both cost
    // real money per turn and made the nano model miss the intent. The
    // manifest is what lets it resolve "this"/"the document" to an uploaded
    // file (including files attached on EARLIER turns) when classifying
    // file-transformation requests.
    const EXCERPT_CHARS = 1500;
    if (context.processedContent) {
      const additionalContext: string[] = [];

      // Add file summary excerpts
      if (context.processedContent.fileSummaries) {
        const summaries = context.processedContent.fileSummaries
          .map(
            (f) =>
              `[Document summary excerpt: ${f.filename}]\n${ToolRouterEnricher.truncate(f.summary, EXCERPT_CHARS)}`,
          )
          .join('\n\n');
        additionalContext.push(summaries);
      }

      // Add inline file content excerpts
      if (context.processedContent.inlineFiles) {
        const inlineText = context.processedContent.inlineFiles
          .map(
            (f) =>
              `[File excerpt: ${f.filename}]\n${ToolRouterEnricher.truncate(f.content, EXCERPT_CHARS)}`,
          )
          .join('\n\n');
        additionalContext.push(inlineText);
      }

      // Add transcript excerpts
      if (context.processedContent.transcripts) {
        const transcripts = context.processedContent.transcripts
          .map(
            (t) =>
              `[Audio/Video excerpt: ${t.filename}]\n${ToolRouterEnricher.truncate(t.transcript, EXCERPT_CHARS)}`,
          )
          .join('\n\n');
        additionalContext.push(transcripts);
      }

      // Merge with user's message
      if (additionalContext.length > 0) {
        currentMessage = `${currentMessage}\n\n${additionalContext.join('\n\n')}`;
      }
    }

    // Attachment manifest — filenames only, split by recency. Follow-up
    // turns ("now actually do it") carry no attachments on the last message,
    // so without the prior-turns line the router has no way to know a
    // transformable file exists in the conversation at all.
    const attachmentManifest = this.collectAttachmentManifest(context);
    if (attachmentManifest.currentTurn.length > 0) {
      currentMessage += `\n\n[Files attached to the current message: ${attachmentManifest.currentTurn.join(', ')}]`;
    }
    if (attachmentManifest.priorTurns.length > 0) {
      currentMessage += `\n\n[Files uploaded earlier in this conversation: ${attachmentManifest.priorTurns.join(', ')}]`;
    }

    const searchRequested = this.searchRequested(context);
    const interpreterRequestedAny = this.interpreterRequested(context);

    // Dedicated document-trim path. The trigger is split by nature:
    // FACTUAL precondition (a trimmable document is attached — language-
    // independent) is checked deterministically; INTENT ("did the user ask
    // to reduce it to a target length?") is classified by a dedicated nano
    // LLM call, because users write in any of the app's 33 languages and
    // keyword matching cannot be multilingual. Once triggered, EXECUTION is
    // fully deterministic (plan → mechanical sandbox application) — no
    // model decides whether to run. Sits before the native deferral and the
    // agent skip on purpose: a classified trim request names the tool's job
    // explicitly, mirroring the forced-tool precedent. Permission gates
    // (env kill switch, InterpreterMode, org-agent opt-in) still apply via
    // interpreterRequestedAny.
    if (interpreterRequestedAny) {
      const trimDocument = pickTrimmableDocument(attachmentManifest);
      if (trimDocument) {
        const trimTarget = await this.toolRouterService.classifyDocumentTrim({
          onUsage: (usage, model) =>
            recordTokenUsage(
              usage,
              model,
              context.user,
              false,
              context.telemetry,
            ),
          messages: baseMessages,
          currentMessage,
          decisionFallback: this.decisionFallbackFor(context),
          documentFilename: trimDocument.filename,
          region: auxiliaryRegion(context.user.region, context.hostedRegion),
          signal: context.stageSignal,
        });
        if (trimTarget?.direction === 'expand') {
          // No expansion pipeline: the model lengthens the document itself.
          // Measure first so it never pads a document that is already long
          // enough, and knows the real starting length when it is not.
          context = ToolRouterEnricher.withRouterNote(
            context,
            await this.describeExpansionRequest(
              context,
              trimDocument.filename,
              trimTarget,
            ),
          );
        } else if (trimTarget) {
          // The trim pipeline runs code and reports its own outcome.
          return {
            ...(await this.executeDocumentTrim(
              context,
              trimTarget,
              trimDocument,
            )),
            codeInterpreterAttempted: true,
          };
        }
      }
    }

    // Phase 2 routing: a natively-capable picked model runs the tool
    // IN-TURN on the Responses path — no round-trip, no pre-classification
    // (the model itself decides when to execute). The enricher only stages
    // the raw attachment bytes and flags the turn; incapable models keep
    // the Phase 1 sub-tool round-trip below.
    const nativeInterpreter =
      interpreterRequestedAny && this.nativeInterpreterCapable(context);
    if (nativeInterpreter) {
      console.log(
        '[ToolRouterEnricher] Native code interpreter — deferring to the Responses path',
      );
      const staged = await this.stageInterpreterInputFiles(context);
      const sandboxNotes = [
        ToolRouterEnricher.unmountedFilesNote(staged.unmounted),
        ToolRouterEnricher.mountedWithoutTextNote(staged.mountedWithoutText),
      ].filter((note): note is string => note !== undefined);
      context = {
        ...context,
        nativeCodeInterpreter: {
          forced: context.interpreterMode === InterpreterMode.ALWAYS,
          inputFiles: staged.files,
        },
        // Remembered apart, so they can be dropped with the interpreter if
        // the turn leaves the Responses path for a whole-file translation.
        ...(sandboxNotes.length
          ? { nativeInterpreterNotes: sandboxNotes }
          : {}),
      };
      for (const note of sandboxNotes) {
        context = ToolRouterEnricher.withRouterNote(context, note);
      }
    }
    const interpreterRequested = interpreterRequestedAny && !nativeInterpreter;

    // "Always search" forces a search for a plain model. On an M365 agent
    // it does not: the owner's instructions decide when the agent may go to
    // the web and on which websites, and a user setting must not widen
    // that (a forced search on a handbook agent would cite whatever the
    // open web returns). There the mode means "search is available".
    const forceWebSearch =
      searchRequested &&
      context.searchMode === SearchMode.ALWAYS &&
      !context.m365Agent;
    const forceInterpreter =
      interpreterRequested &&
      context.interpreterMode === InterpreterMode.ALWAYS;

    // Skip routing when the chat is going to run as a Foundry agent —
    // agents have their own `web_search_call` tool and decide for themselves
    // when to use it. Pre-routing duplicates work and adds ~5s of latency
    // per request. Forced modes override: the user explicitly asked for the
    // tool this turn. Predicate is shared with AgentEnricher to prevent the
    // two enrichers from drifting apart.
    if (shouldExecuteAsAgent(context) && !forceWebSearch && !forceInterpreter) {
      console.log(
        '[ToolRouterEnricher] Skipping pre-routing — agent will decide via its own tools',
      );
      return context;
    }

    // "Summarize from headlines" resend: the client aborted a combined
    // search mid-Bing and echoed back the interim headlines it already
    // showed. Those ARE the search result for this turn — no router call,
    // no fresh search. A forced interpreter still runs afterwards.
    if (searchRequested && context.precomputedSearchResults?.entries.length) {
      let workingContext = await this.applyPrecomputedSearchResults(
        context,
        context.precomputedSearchResults,
      );
      if (forceInterpreter) {
        workingContext = await this.executeCodeInterpreter(
          workingContext,
          rawUserPrompt,
        );
      }
      return workingContext;
    }

    // Forced tools skip the gpt-5.4-nano router call (saves ~1-2s of
    // latency). The classifier only runs for tools still in INTELLIGENT
    // mode; forced decisions are unioned in afterwards.
    const undecidedSearch = searchRequested && !forceWebSearch;
    const undecidedInterpreter = interpreterRequested && !forceInterpreter;
    // Our own SearXNG instance is a keyword engine with cheap parallel
    // requests: the router plans 1-5 queries for it, and a FORCED search
    // still gets planned (the raw user prompt is a poor keyword query —
    // the Bing agent paths expand it themselves, SearXNG cannot).
    const plansQueries =
      searchRequested && this.resolveSearchProvider(context) === 'searxng';
    const agentGuidance = agentSearchGuidance(context);
    // An agent's rules can limit WHERE a search looks, so a forced search
    // is planned for agent turns on every backend.
    const planForcedSearch = forceWebSearch && plansQueries;
    // Citations from the most recent searched turn: follow-up questions
    // about that data are answered by re-fetching THOSE articles rather
    // than searching fresh (same sources, full depth).
    const priorCitations = searchRequested
      ? ToolRouterEnricher.latestCitations(baseMessages)
      : [];
    // A multi-step search that ended short on the previous turn can be
    // continued: "keep looking" resumes it rather than starting over.
    const priorSearch = searchRequested
      ? ToolRouterEnricher.latestSearchState(baseMessages)
      : null;
    let decided: ToolRouterResponse = { tools: [] };
    if (undecidedSearch || undecidedInterpreter || planForcedSearch) {
      const skillCatalog = getSkillRoutingCatalog(
        context.skillCatalog ?? [],
        context.forcedSkillIds ?? [],
        currentMessage,
      );
      // One rule (documentTranslationOffer) for what the router is told
      // about the translation tool and for what the handler lists.
      const translationHint = documentTranslationRouterHint(context);
      decided = await this.toolRouterService.determineTool({
        onUsage: (usage, model) =>
          recordTokenUsage(
            usage,
            model,
            context.user,
            false,
            context.telemetry,
          ),
        messages: ToolRouterEnricher.routerConversation(
          baseMessages,
          agentGuidance,
        ),
        currentMessage,
        region: auxiliaryRegion(context.user.region, context.hostedRegion),
        decisionFallback: this.decisionFallbackFor(context),
        forceWebSearch: false,
        // Owner rules only bear on a search that is still undecided or
        // being planned; an interpreter-only decision stays generic.
        ...(agentGuidance && undecidedSearch ? { agentGuidance } : {}),
        considerCodeExecution: undecidedInterpreter,
        hasPriorSearchCitations: undecidedSearch && priorCitations.length > 0,
        hasPriorSearchState: undecidedSearch && priorSearch !== null,
        hasUserProvidedContent:
          undecidedSearch &&
          this.hasUserProvidedContent(context, rawUserPrompt),
        hasAccountTools: partitionBuiltinMcpEntries(context.mcpServers)
          .builtinRequested,
        // Listed already: the router leaves translation requests to it.
        // Listed on request: the router also answers whether this turn
        // asks for a whole-file translation, in this same call.
        ...translationHint,
        searchDecided: planForcedSearch,
        searchFanOut: plansQueries,
        ...(skillCatalog.length
          ? { skillCatalog, signal: context.stageSignal }
          : {}),
      });
      // The router may answer its own questions and leave this field out
      // (ToolRouterService.omittableToolFields). That is not a "no": the
      // decision stays open and decideDocumentTranslation asks on its own.
      // Only a failed router call is recorded as "not requested" here, so
      // a helper that is down is not asked twice.
      const translationAnswer = decided.wantsDocumentTranslation;
      if (
        translationHint.documentTranslationCandidates?.length &&
        (typeof translationAnswer === 'boolean' || decided.degraded)
      ) {
        context = ToolRouterEnricher.withDocumentTranslationDecision(
          context,
          translationAnswer ?? null,
          'tool router call',
        );
      }
      if (skillCatalog.length) {
        context = {
          ...context,
          skillRouting: {
            relevantSkills: decided.relevantSkills ?? [],
            degraded: decided.degraded || decided.skillSelectionDegraded,
            degradedReason: decided.degradedReason,
            degradedRegion: decided.degradedRegion,
          },
        };
      }
      if (decided.knowledgeBaseAnswers !== undefined) {
        // The one line that explains an agent's fallback search (or its
        // absence) when reading a turn's log.
        console.log(
          `[ToolRouterEnricher] Agent knowledge base answers the question: ${decided.knowledgeBaseAnswers}; web search decided: ${decided.tools.includes('web_search')}`,
        );
      }
    } else {
      console.log(
        '[ToolRouterEnricher] All requested tools forced; skipping router decision',
      );
    }

    // A dead classifier (expired credential, schema rejection, outage) must
    // be VISIBLE: without this marker, "router errored and fell back" and
    // "router decided no tools" produce byte-identical streams, and users
    // debug the wrong thing. The turn still proceeds without tools.
    if (decided.degraded) {
      // Name the pinned region when there is one: "EU routing is down" and
      // "routing is down" call for different fixes (a missing regional
      // deployment or role vs. a global outage).
      if (decided.degradedRegion) {
        await context.emitActivity?.(
          'chat.activity.toolRoutingUnavailableInRegion',
          { region: decided.degradedRegion },
        );
      } else {
        await context.emitActivity?.('chat.activity.toolRoutingUnavailable');
      }
    }

    const tools = new Set(
      decided.tools.filter(
        (t) =>
          (t === 'web_search' && undecidedSearch) ||
          (t === 'code_interpreter' && undecidedInterpreter),
      ),
    );
    if (forceWebSearch) tools.add('web_search');
    if (forceInterpreter) tools.add('code_interpreter');

    // Use the raw user prompt (no merged file/transcript context) for
    // forced runs so the tool backend gets a clean query/task. The tool's
    // own model can refine it further if needed.
    // A forced search uses the planned queries when the router produced
    // them; a failed/absent plan degrades to the raw prompt as before.
    const useRawPrompt =
      forceWebSearch && !(planForcedSearch && decided.searchQuery);
    const toolResponse: ToolRouterResponse = {
      tools: [...tools],
      searchQuery: useRawPrompt ? rawUserPrompt : decided.searchQuery,
      searchQueries: useRawPrompt ? undefined : decided.searchQueries,
      // Dynamic tuning only comes from the classifier; forced searches have
      // no router read and fall back to the user's configured options.
      searchRecency: decided.searchRecency,
      searchComprehensive: decided.searchComprehensive,
      searchCategory: decided.searchCategory,
      searchFollowUp: decided.searchFollowUp,
      searchContinue: decided.searchContinue,
      searchLanguage: decided.searchLanguage,
      searchSites: decided.searchSites,
      codeTask: forceInterpreter ? rawUserPrompt : decided.codeTask,
    };

    // If no tools needed, return unchanged context. A follow-up on cited
    // sources counts as work even when no fresh search is warranted.
    const followUpRequested =
      toolResponse.searchFollowUp === true && priorCitations.length > 0;
    if (toolResponse.tools.length === 0 && !followUpRequested) {
      return ToolRouterEnricher.withNoWebSearchReminder(context);
    }

    let workingContext = context;

    // Follow-up on previously cited sources: fetch THOSE articles' content
    // first. When it yields text, it REPLACES a fresh search — the user is
    // asking about data already on the table, and a new search could return
    // entirely different sources.
    let followUpSatisfied = false;
    if (followUpRequested) {
      const { context: followUpContext, fetchedCount } =
        await this.executeCitedSourceFollowUp(workingContext, priorCitations);
      workingContext = followUpContext;
      followUpSatisfied = fetchedCount > 0;
    }

    // Execute web search if needed. Effective tuning = the user's settings
    // (bounded server-side) plus the router's per-message signals: with
    // freshness 'auto' the router's recency read applies, and research-style
    // questions widen the source cap beyond the configured default.
    if (toolResponse.tools.includes('web_search') && !followUpSatisfied) {
      const options = sanitizeWebSearchOptions(context.webSearchOptions);
      const provider = this.resolveSearchProvider(context);
      const freshness =
        options.freshness === 'auto'
          ? (toolResponse.searchRecency ?? 'any')
          : options.freshness;
      const resultCount = toolResponse.searchComprehensive
        ? Math.min(MAX_SEARCH_RESULT_COUNT, Math.max(options.resultCount, 12))
        : options.resultCount;

      // Why the search ran, kept with the search's record so a reader can
      // see that an agent fell back to the web and within which limits.
      const webSearchReason = context.m365Agent
        ? agentWebSearchReason({
            agentName: context.m365Agent.name,
            knowledgeSearch: context.agentKnowledge?.status ?? 'none',
            knowledgeBaseAnswers: decided.knowledgeBaseAnswers,
            sites: toolResponse.searchSites ?? [],
          })
        : undefined;
      workingContext = await this.executeWebSearch(
        { ...workingContext, webSearchReason },
        toolResponse.searchQueries?.length
          ? toolResponse.searchQueries
          : [toolResponse.searchQuery || currentMessage],
        {
          resultCount,
          freshness,
          provider,
          // Research-style questions justify waiting on every news feed;
          // single-fact lookups answer from the fastest one.
          deep: toolResponse.searchComprehensive === true,
          category: toolResponse.searchCategory,
          question: questionWithinSites(
            rawUserPrompt,
            toolResponse.searchSites ?? [],
          ),
          language: toolResponse.searchLanguage,
          continuation:
            toolResponse.searchContinue && priorSearch
              ? priorSearch
              : undefined,
        },
      );
    }

    // Execute the code interpreter if needed. Runs AFTER search so its
    // merged context (executed results) sits closest to the user's message.
    if (toolResponse.tools.includes('code_interpreter')) {
      workingContext = await this.executeCodeInterpreter(
        workingContext,
        toolResponse.codeTask || rawUserPrompt,
      );
    }

    return workingContext;
  }

  /**
   * User-selected backend wins; 'auto' defers to the deployment default
   * (Bing; WEB_SEARCH_PROVIDER env pins it).
   */
  private resolveSearchProvider(
    context: ChatContext,
  ): ResolvedWebSearchProvider {
    const { provider } = sanitizeWebSearchOptions(context.webSearchOptions);
    return provider === 'auto' ? resolveDefaultWebSearchProvider() : provider;
  }

  /**
   * Runs the web-search tool and merges results into the last user message.
   * Returns the context unchanged when search is unavailable; on failure
   * merges a failure notice instead so the model levels with the user.
   */
  private async executeWebSearch(
    context: ChatContext,
    searchQueries: string[],
    tuning: {
      resultCount: number;
      freshness: 'day' | 'week' | 'month' | 'any';
      provider: ResolvedWebSearchProvider;
      deep: boolean;
      category?: WebSearchCategory;
      /** The user's own words — what a multi-step search is assessed against. */
      question: string;
      /** Router-named language of the query (ISO 639-1). */
      language?: string;
      /** An unfinished search from an earlier turn that this one continues. */
      continuation?: PriorSearchState;
    },
  ): Promise<ChatContext> {
    // Usage limit (docs/LIMITS.md). DEGRADE, DO NOT ABORT: by the time an
    // enricher runs, the streaming Response has already been returned and the
    // HTTP status is committed to 200. Killing the turn because an optional
    // accelerator ran out of budget would surface as an opaque failure AND
    // waste the tokens already spent — so the search is skipped, the user is
    // told, and the model answers from what it has.
    if (!(await consumeToolBudget(context, 'feature.webSearch.callsPerDay'))) {
      await context.emitActivity?.('chat.activity.webSearchLimitReached');
      return context;
    }

    const baseMessages = context.enrichedMessages || context.messages;
    // Primary query drives the Bing path and single-query providers; the
    // full list fans out across parallel Google News legs. Record/notice
    // strings show every query so multi-aspect runs stay legible.
    const searchQuery = searchQueries[0];
    const queryLabel = searchQueries.join(' | ');
    console.log(
      `[ToolRouterEnricher] Executing web search via ${tuning.provider}: "${queryLabel}" (queries: ${searchQueries.length}, sources: ${tuning.resultCount}, freshness: ${tuning.freshness})`,
    );

    const startTime = Date.now();
    // What "executed the search" means for the tool record: the feed(s)
    // themselves, or Bing — whose executor reports the deployment it
    // resolved (the record then reads "Bing (gpt-5.4)"); until then the
    // provisional label is the provider name.
    const executorLabel =
      ToolRouterEnricher.PROVIDER_LABELS[tuning.provider] ?? tuning.provider;
    {
      try {
        // Tell the client what we're doing — showing the ACTUAL query makes
        // the multi-second wait feel purposeful instead of stuck.
        await context.emitActivity?.(
          searchQueries.length > 1
            ? 'chat.activity.searchingWebForMultiple'
            : 'chat.activity.searchingWebFor',
          searchQueries.length > 1
            ? {
                count: String(searchQueries.length),
                query: ToolRouterEnricher.truncate(searchQuery, 40),
              }
            : { query: ToolRouterEnricher.truncate(searchQuery, 60) },
        );

        const searchParams: WebSearchToolParams = {
          searchQuery,
          searchQueries,
          user: context.user,
          resultCount: tuning.resultCount,
          freshness: tuning.freshness,
          provider: tuning.provider,
          deep: tuning.deep,
          category: tuning.category,
          // Combined provider: stream the fast leg's headlines to the
          // client while Bing runs — renders the interim list with the
          // "Summarize from headlines" action.
          onInterimResults:
            tuning.provider === 'combined' && context.emitMarker
              ? (entries) => {
                  // Best-effort side channel: a rejected emit (client
                  // gone, stream closed) must neither surface as an
                  // unhandled rejection nor affect the search itself.
                  context.emitMarker!(
                    emitSearchInterim({ queries: searchQueries, entries }),
                  ).catch((error) => {
                    console.warn(
                      '[ToolRouterEnricher] Interim headlines emit failed (ignored):',
                      error instanceof Error ? error.message : error,
                    );
                  });
                }
              : undefined,
          // Progress phases from inside the sub-call (searching → reading
          // sources → …). The generic searchingWeb key is skipped so it
          // never overwrites the query-specific loader above.
          onActivity: (key, params) => {
            if (key !== 'chat.activity.searchingWeb') {
              void context.emitActivity?.(key, params);
            }
          },
          // A Bing search is the user's spend like any other model call:
          // same telemetry row, same emissions estimate, same quota debit.
          onUsage: (usage, modelId, region) =>
            recordTokenUsage(
              { ...usage, modelId, region },
              OpenAIModels[modelId as OpenAIModelID] ?? {
                id: modelId,
                name: modelId,
                maxLength: 0,
                tokenLimit: 0,
              },
              context.user,
              false,
              context.telemetry,
            ),
        };

        // SearXNG searches run multi-step unless an admin or the user
        // switched that off: an assessor may follow the first results with
        // further searches or page reads, within its own step and time caps.
        const multiStep = await this.resolveMultiStep(context, tuning.provider);

        // Stops a multi-step search once this race is over (or the stage is
        // torn down): a loop that lost to the timeout must not keep
        // searching, nor emit step records into a stream the model is about
        // to write to.
        const searchAbort = new AbortController();
        const onStageAbort = () => searchAbort.abort();
        if (context.stageSignal?.aborted) searchAbort.abort();
        context.stageSignal?.addEventListener('abort', onStageAbort, {
          once: true,
        });

        // The single-step call listens too: a Bing search that lost the
        // race must not keep running (and spending) in the background.
        searchParams.signal = searchAbort.signal;

        let searchTimer: ReturnType<typeof setTimeout> | undefined;
        const searchResult = await Promise.race([
          multiStep
            ? this.executeMultiStepSearch(context, searchParams, multiStep, {
                startTime,
                queryLabel,
                executorLabel,
                question: tuning.question,
                language: tuning.language,
                continuation: tuning.continuation,
                signal: searchAbort.signal,
              })
            : this.webSearchTool.execute(searchParams),
          new Promise<never>((_, reject) => {
            searchTimer = setTimeout(() => {
              const err = new Error('Web search timed out');
              (err as { isSearchTimeout?: boolean }).isSearchTimeout = true;
              reject(err);
            }, ToolRouterEnricher.SEARCH_TIMEOUT_MS);
          }),
        ]).finally(() => {
          if (searchTimer) clearTimeout(searchTimer);
          searchAbort.abort();
          context.stageSignal?.removeEventListener('abort', onStageAbort);
        });

        console.log(
          `[ToolRouterEnricher] Search completed: ${searchResult.text.length} chars, ${searchResult.citations?.length || 0} citations`,
        );
        console.log(
          '[ToolRouterEnricher] Search result citations detail:',
          JSON.stringify(searchResult.citations, null, 2),
        );

        // Zero citations = the search found nothing usable (this branch also
        // catches WebSearchTool's swallowed-error path, which returns an
        // error note with an empty citations array). Merging a "Web Search
        // results" block around nothing makes the model waffle — instead,
        // tell it plainly to answer from knowledge with ONE honest caveat,
        // and record the empty outcome so the user sees why.
        if ((searchResult.citations?.length ?? 0) === 0) {
          console.warn(
            '[ToolRouterEnricher] Search returned no sources; answering from model knowledge',
          );
          // A multi-step search records each of its steps as it goes.
          if (!searchResult.metadata?.recordsEmitted) {
            await this.emitSearchRecord(
              context,
              queryLabel,
              ToolRouterEnricher.executorOf(searchResult, executorLabel),
              '0 sources found',
              null,
              Date.now() - startTime,
            );
          }

          const emptyNotice: string =
            searchResult.metadata?.emptyNotice ??
            ToolRouterEnricher.emptySearchNotice(context);
          const lastMsg = baseMessages[baseMessages.length - 1];
          return {
            ...context,
            enrichedMessages: [
              ...baseMessages.slice(0, -1),
              this.prependContextToMessage(lastMsg, emptyNotice),
            ],
          };
        }

        // Get existing RAG citations to calculate correct numbering
        const existingCitations =
          context.processedContent?.metadata?.citations || [];
        const citationOffset = existingCitations.length;

        // Cap search result text + citation count before synthesis. Without
        // this, a long search summary (10KB+) and a citations array of 20+
        // entries balloon the input prompt — slower synthesis, more cost,
        // and harder for the model to attend to the actual user question.
        // The citation cap is the user's configured source count (router-
        // widened for research questions); the text budget scales with it
        // so deeper searches keep proportionally more summary.
        const MAX_SEARCH_CITATIONS = tuning.resultCount;
        // A multi-step digest also carries text read from result pages and
        // states its own (bounded) budget.
        const MAX_SEARCH_TEXT_CHARS: number =
          searchResult.metadata?.textBudgetChars ??
          Math.min(16000, 4000 + MAX_SEARCH_CITATIONS * 800);
        const rawSearchText =
          searchResult.text.length > MAX_SEARCH_TEXT_CHARS
            ? searchResult.text.slice(0, MAX_SEARCH_TEXT_CHARS) +
              '\n\n[…search results truncated for length]'
            : searchResult.text;

        // Normalize the sub-tool's citations before numbering, and REMAP
        // every [N] reference in the summary text to the FINAL numbering so
        // the text refs and the source list can never disagree (the failure
        // mode: text citing [1][3][5] while the sources panel showed
        // [2][4][6] phantom pairs from the agent's marker/annotation split):
        //  - drop URL-less label-only entries (unusable as sources)
        //  - dedupe by URL (both duplicate numbers remap to one entry)
        //  - cap at MAX_SEARCH_CITATIONS (refs past the cap are stripped)
        const cleanedCitations: NonNullable<typeof searchResult.citations> = [];
        const renumbering = new Map<number, number>();
        // URL-less entries are inline-marker phantoms whose real source is
        // the NEXT url-bearing entry (the agent emits marker → annotation
        // in pairs) — their numbers remap to that entry so text refs like
        // [1][3][5] resolve instead of being stripped.
        let pendingPhantomNumbers: number[] = [];
        for (const citation of searchResult.citations ?? []) {
          if (!citation.url) {
            pendingPhantomNumbers.push(citation.number);
            continue;
          }
          const existingIdx = cleanedCitations.findIndex(
            (c) => c.url === citation.url,
          );
          let mappedNumber: number | undefined;
          if (existingIdx >= 0) {
            mappedNumber = citationOffset + existingIdx + 1;
          } else if (cleanedCitations.length < MAX_SEARCH_CITATIONS) {
            cleanedCitations.push(citation);
            mappedNumber = citationOffset + cleanedCitations.length;
          }
          // Beyond the cap: no mapping — the references are stripped below
          // (the surrounding sentence still reads correctly without them).
          if (mappedNumber !== undefined) {
            renumbering.set(citation.number, mappedNumber);
            for (const phantom of pendingPhantomNumbers) {
              renumbering.set(phantom, mappedNumber);
            }
          }
          pendingPhantomNumbers = [];
        }
        const truncatedCitations = cleanedCitations;
        const truncatedSearchText = rawSearchText.replace(
          /\[(\d+)\]/g,
          (_match, n) => {
            const mapped = renumbering.get(Number(n));
            return mapped !== undefined ? `[${mapped}]` : '';
          },
        );

        // All citations were URL-less phantoms — same outcome as an empty
        // search: answer from knowledge with one honest caveat.
        if (truncatedCitations.length === 0) {
          console.warn(
            '[ToolRouterEnricher] Search citations were all unusable; answering from model knowledge',
          );
          const emptyNotice = ToolRouterEnricher.emptySearchNotice(context);
          const lastMsgEmpty = baseMessages[baseMessages.length - 1];
          return {
            ...context,
            enrichedMessages: [
              ...baseMessages.slice(0, -1),
              this.prependContextToMessage(lastMsgEmpty, emptyNotice),
            ],
          };
        }

        // Build search context to prepend to the last user message
        // We merge search results INTO the user message instead of using a separate
        // system message, because Anthropic's API only supports 'user' and 'assistant'
        // roles — system messages are stripped by the Anthropic handler.
        // Citation numbers must match the merged citation numbers (RAG first, then web)
        const citationReferences = truncatedCitations.length
          ? truncatedCitations
              .map(
                (c, idx) => `[${citationOffset + idx + 1}] ${c.title || c.url}`,
              )
              .join('\n')
          : '';

        const searchContext = `Web Search results:\n\n${truncatedSearchText}\n\nAvailable sources:\n${citationReferences}\n\nIMPORTANT: When referencing these sources in your response, use citation markers in SEPARATE brackets like [1][2][3] - never group them like [1,2,3]. Do NOT include source information (URLs, titles, or dates) in your response text. The citation details will be displayed separately to the user.${ToolRouterEnricher.provenanceNote(context, existingCitations, truncatedCitations.length)}`;

        // Merge search context into the last user message so it works with ALL
        // model providers (OpenAI, Anthropic, DeepSeek, Llama, etc.)
        const lastMsg = baseMessages[baseMessages.length - 1];
        const enrichedLastMessage = this.prependContextToMessage(
          lastMsg,
          searchContext,
        );

        const enrichedMessages = [
          ...baseMessages.slice(0, -1),
          enrichedLastMessage,
        ];
        // Use the truncated citation list so the UI citations match the
        // numbered references in `citationReferences` above. Extra citations
        // (beyond the truncation cap) won't have numbered references in the
        // prompt and would render as orphans.
        const newCitations = truncatedCitations;

        const mergedCitations = mergeWebCitations(
          existingCitations,
          newCitations,
        );

        console.log(
          '[ToolRouterEnricher] Merging citations - existing:',
          existingCitations.length,
          'new:',
          newCitations.length,
          'total:',
          mergedCitations.length,
        );

        // Persistent record — parity with the code interpreter: users see
        // WHAT was searched, which model ran it, and how long it took, in
        // the same "Used N tools" strip. A combined search whose Bing leg
        // failed says so — the source count alone would overstate coverage;
        // so does a SearXNG search another backend answered for.
        const degradedNote = ToolRouterEnricher.degradedNoteOf(searchResult);
        if (!searchResult.metadata?.recordsEmitted) {
          await this.emitSearchRecord(
            context,
            queryLabel,
            ToolRouterEnricher.executorOf(searchResult, executorLabel),
            `${truncatedCitations.length} source${truncatedCitations.length === 1 ? '' : 's'} found${degradedNote}`,
            null,
            Date.now() - startTime,
          );
        }

        return {
          ...context,
          enrichedMessages,
          processedContent: {
            ...context.processedContent,
            metadata: {
              ...context.processedContent?.metadata,
              citations: mergedCitations,
            },
          },
        };
      } catch (error) {
        const timedOut =
          (error as { isSearchTimeout?: boolean })?.isSearchTimeout === true;
        console.error(
          `[ToolRouterEnricher] Web search ${timedOut ? 'timed out' : 'failed'}:`,
          error,
        );

        await this.emitSearchRecord(
          context,
          queryLabel,
          executorLabel,
          null,
          timedOut ? 'Web search timed out' : 'Web search failed',
          Date.now() - startTime,
        );

        // Still answer, but tell the model the search didn't return —
        // and forbid the generic-background filler that makes these
        // answers feel valueless.
        const failureNotice =
          `Note: a live web search was attempted for this request but it ${timedOut ? 'timed out' : 'failed'}, so no live results are available. ` +
          `Mention that ONCE, briefly. Then answer the user's ACTUAL question from your knowledge as specifically as you can. ` +
          `If you do not have specific knowledge of the event or fact being asked about, say so in one sentence and suggest retrying the search or narrowing the question — ` +
          `do NOT pad the answer with generic background loosely related to the topic.`;

        const lastMsg = baseMessages[baseMessages.length - 1];
        const enrichedLastMessage = this.prependContextToMessage(
          lastMsg,
          failureNotice,
        );

        return {
          ...context,
          enrichedMessages: [...baseMessages.slice(0, -1), enrichedLastMessage],
        };
      }
    }
  }

  /**
   * Effective multi-step settings for this turn, or null for a single-step
   * search. Multi-step needs MSF's own SearXNG instance (cheap follow-up
   * requests, real result URLs to read) and an assessor; an admin can turn
   * it off for everyone, a user for themselves.
   */
  private async resolveMultiStep(
    context: ChatContext,
    provider: ResolvedWebSearchProvider,
  ): Promise<ResolvedMultiStepConfig | null> {
    if (
      provider !== 'searxng' ||
      !this.searchAssessor ||
      !isSearxngConfigured()
    ) {
      return null;
    }
    if (!sanitizeWebSearchOptions(context.webSearchOptions).multiStep) {
      return null;
    }
    const service = WebSearchConfigService.getInstance();
    await service.ensureFresh();
    const config = service.getMultiStep();
    return config.enabled ? config : null;
  }

  /**
   * Multi-step SearXNG search: the planned first search, then the
   * assess-and-continue loop (tools/multiStepSearch.ts). Returns the same
   * ToolResult shape every provider does, so numbering, capping and merging
   * stay in executeWebSearch. Each step is recorded for the user as it
   * completes (`recordsEmitted`).
   *
   * Degradations are the single-step ones: instance down → Bing, else the
   * news feeds; nothing found after every step → the same (knowledge
   * answer for science/it when only the feeds remain); assessor
   * unavailable → the plain first-search result.
   */
  private async executeMultiStepSearch(
    context: ChatContext,
    params: WebSearchToolParams,
    config: ResolvedMultiStepConfig,
    run: {
      startTime: number;
      queryLabel: string;
      executorLabel: string;
      question: string;
      language?: string;
      continuation?: PriorSearchState;
      /** Aborted when the caller stops waiting for this search. */
      signal: AbortSignal;
    },
  ): Promise<ToolResult> {
    const resultCount = params.resultCount ?? 8;
    const userId = getUserIdFromSession(context.session);
    // Continuation: the state says what was searched; this turn's own words
    // ("keep looking") are not a query, so the loop starts at the assessor
    // against the ORIGINAL question.
    const continuation = run.continuation;
    const question = continuation?.question ?? run.question;
    const queries = continuation
      ? []
      : (params.searchQueries?.length
          ? params.searchQueries
          : [params.searchQuery]
        ).slice(0, ToolRouterEnricher.MULTI_STEP_FIRST_ROUND_QUERIES);

    // Follow-ups go to the instance's web engines alone where it tags
    // them (docs/WEB_SEARCH_DEAD_END_PROPOSAL.md §H); discovery is cached
    // and tolerant, so this costs nothing per search.
    const capabilities = await getSearxngCapabilities();
    const narrowCategory = capabilities?.categories.has(WEB_ENGINE_CATEGORY)
      ? WEB_ENGINE_CATEGORY
      : undefined;

    const records: Promise<void>[] = [];
    let initial: SearxngSearchOutcome | null = null;
    if (!continuation) {
      try {
        initial = await this.webSearchTool.searchSearxngEntries(queries, {
          resultCount,
          freshness: params.freshness ?? 'any',
          category: params.category,
          deep: params.deep ?? false,
          language: run.language,
        });
      } catch (error) {
        console.warn(
          '[ToolRouterEnricher] SearXNG search failed; falling back:',
          error instanceof Error ? error.message : error,
        );
        return this.webSearchTool.searxngFallback(params);
      }
      ToolRouterEnricher.noteUserSearch(userId, queries.length);
      const health = initial.health;
      records.push(
        this.emitSearchRecord(
          context,
          queries.join(' | '),
          run.executorLabel,
          `${initial.entries.length} source${initial.entries.length === 1 ? '' : 's'} found${
            health?.webCoverage === false
              ? ` — web engines did not answer (${describeSearchHealth(health)})`
              : ''
          }`,
          null,
          Date.now() - run.startTime,
        ),
      );
    }

    // What the search has so far, shown while the assessor and any further
    // steps run — with an "answer from these now" escape hatch (the same
    // echo-back the combined search uses). Re-emitted as steps add to it.
    const showInterim = (
      entries: SearchHeadlineEntry[],
      queriesSoFar: string[],
    ) => {
      if (!context.emitMarker || run.signal.aborted || entries.length === 0) {
        return;
      }
      context
        .emitMarker(
          emitSearchInterim({
            kind: 'multiStep',
            queries: queriesSoFar.slice(0, 5),
            entries: entries.slice(0, MAX_SEARCH_RESULT_COUNT).map((entry) => ({
              ...entry,
              ...(entry.snippet
                ? {
                    snippet:
                      entry.snippet.length >
                      ToolRouterEnricher.INTERIM_SNIPPET_CHARS
                        ? `${entry.snippet
                            .slice(
                              0,
                              ToolRouterEnricher.INTERIM_SNIPPET_CHARS - 1,
                            )
                            .trimEnd()}…`
                        : entry.snippet,
                  }
                : {}),
            })),
          }),
        )
        .catch((error) => {
          console.warn(
            '[ToolRouterEnricher] Interim results emit failed (ignored):',
            error instanceof Error ? error.message : error,
          );
        });
    };
    if (initial) showInterim(initial.entries, queries);

    const baseMessages = context.enrichedMessages || context.messages;
    const recentContext = baseMessages
      .slice(0, -1)
      .filter((msg) => msg.role === 'user' || msg.role === 'assistant')
      .slice(-ToolRouterEnricher.ASSESSOR_CONTEXT_MESSAGES)
      .map((msg) => ({
        role: msg.role as 'user' | 'assistant',
        text: ToolRouterEnricher.truncate(
          this.extractTextFromContent(msg.content).replace(/\s+/g, ' '),
          ToolRouterEnricher.ASSESSOR_CONTEXT_CHARS,
        ),
      }))
      .filter((turn) => turn.text.length > 0);

    const assessor = this.searchAssessor!;
    const result = await runMultiStepSearch(
      {
        question,
        recentContext,
        initialQueries: queries,
        initial,
        category: params.category,
        resultCount,
        config,
        prior: continuation,
        deadline:
          run.startTime +
          Math.max(
            0,
            Math.min(
              config.timeBudgetSeconds * 1000,
              ToolRouterEnricher.SEARCH_TIMEOUT_MS -
                ToolRouterEnricher.MULTI_STEP_TIMEOUT_MARGIN_MS,
            ),
          ),
        signal: run.signal,
      },
      {
        search: (followUpQueries, options) => {
          ToolRouterEnricher.noteUserSearch(userId, followUpQueries.length);
          const { narrow, ...rest } = options;
          return this.webSearchTool.searchSearxngEntries(followUpQueries, {
            ...rest,
            // A follow-up on the general web goes to the web engines only.
            category:
              narrow &&
              narrowCategory &&
              (rest.category === undefined || rest.category === 'general')
                ? narrowCategory
                : rest.category,
            deep: false,
            language: run.language,
          });
        },
        // Upstream throttling reported by the instance, or this user
        // already searching a lot: no follow-ups for now.
        searchAllowed: () =>
          !isSearxngThrottled() && ToolRouterEnricher.userMaySearch(userId),
        readPage: async (url) =>
          (await fetchArticleText(url, ToolRouterEnricher.PAGE_READ_TIMEOUT_MS))
            ?.text ?? null,
        assess: (input, timeoutMs) =>
          assessor.assess(input, {
            modelId: config.assessorModelId,
            // The user's own region: an EU user's question is assessed on
            // the EU account, where the regional deployments also live.
            region: auxiliaryRegion(context.user.region, context.hostedRegion),
            signal: run.signal,
            timeoutMs,
            // Assessor calls are the user's spend like any other model
            // call: same telemetry row, same quota debit.
            onUsage: (usage, model, region) =>
              recordTokenUsage(
                { ...usage, modelId: model.id, region },
                model,
                context.user,
                false,
                context.telemetry,
              ),
          }),
        onActivity: (key, activityParams) => {
          if (run.signal.aborted) return;
          void context.emitActivity?.(key, activityParams);
        },
        onProgress: showInterim,
        onStep: (step) => {
          if (run.signal.aborted) return;
          records.push(
            this.emitSearchRecord(
              context,
              step.label,
              step.kind === 'read' ? 'page reader' : run.executorLabel,
              step.outcome,
              step.error,
              step.durationMs,
              { kind: step.kind, why: step.why, strategy: step.strategy },
            ),
          );
        },
      },
    );
    // The outcome record: one line for the user, and — in its arguments —
    // the state a later "keep searching" turn continues from.
    const state = toPriorSearchState(result, question, continuation);
    records.push(
      this.emitSearchStateRecord(context, result, encodeSearchState(state)),
    );
    await Promise.all(records);
    console.log(
      `[ToolRouterEnricher] Multi-step search ended "${result.outcome}"${result.stopReason ? ` (${result.stopReason})` : ''}: ${result.stepsUsed} step(s), ${result.searchCount} search(es), ${result.pagesRead} page(s) read, ${result.entries.length} source(s) kept, ${result.usefulCount} useful${result.webCoverageLost ? ', web coverage lost' : ''}`,
    );
    // Lost web coverage or a throttling signal at any point: an incident
    // record with enough to act on (engines, reasons, per-leg timings), in
    // Azure Monitor next to the other search events. Whatever the outcome.
    if (result.webCoverageLost || result.lastHealth?.throttled) {
      ToolRouterEnricher.logDegradedSearch(
        context,
        result,
        params,
        run.language,
      );
    }

    // The web engines did not answer: another backend is a second opinion,
    // exactly as when the instance is down — Bing where it can run, else
    // the keyless news feeds (Google News + GDELT: headlines only, news
    // only, so presented as what they are and skipped for science/IT
    // questions; see searxngFallback).
    if (result.outcome === 'degraded') {
      const fallback = await this.fallbackForDegraded(context, result, params);
      if (fallback) {
        ToolRouterEnricher.logMultiStepSearch(
          context,
          result,
          question,
          Boolean(continuation),
          fallback.metadata?.fallbackProvider === 'bing' ? 'bing' : 'feeds',
        );
        return fallback;
      }
    }
    ToolRouterEnricher.logMultiStepSearch(
      context,
      result,
      question,
      Boolean(continuation),
      result.outcome === 'degraded' ? 'none' : undefined,
    );

    if (result.entries.length === 0) {
      // Nothing to cite, but the assessor identified what to ask (or the
      // search ended short on a continuation): put that to the user
      // instead of answering from thin air or from news headlines.
      if (result.outcome === 'ask_user' || continuation || result.assessed) {
        return {
          text: '',
          citations: [],
          metadata: {
            recordsEmitted: true,
            emptyNotice: `Note: a live web search ran for this request but found no useful sources. ${buildOutcomeNote(result)}`,
          },
        };
      }
      return this.webSearchTool.searxngFallback(params);
    }

    const digest = buildMultiStepDigest(result);
    // Results found but none about the subject: described, not cited.
    if (digest.citations.length === 0) {
      return {
        text: '',
        citations: [],
        metadata: {
          recordsEmitted: true,
          emptyNotice: `Note: a live web search ran for this request but found no sources about the subject. ${digest.text}`,
        },
      };
    }
    const pageChars = result.entries.reduce(
      (sum, entry) => sum + (result.pageText.get(entry.url)?.length ?? 0),
      0,
    );
    return {
      text: digest.text,
      citations: digest.citations,
      metadata: {
        recordsEmitted: true,
        multiStepOutcome: result.outcome,
        textBudgetChars: Math.min(
          30000,
          6000 + result.entries.length * 800 + pageChars,
        ),
      },
    };
  }

  /**
   * The previous assistant turn's unfinished multi-step search, if any —
   * carried in its outcome tool record (lib/utils/shared/searchState.ts).
   * Only the LAST assistant message counts: "keep looking" refers to the
   * search the user just saw end.
   */
  private static latestSearchState(
    messages: Message[],
  ): PriorSearchState | null {
    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i];
      if (msg.role !== 'assistant') continue;
      for (const record of msg.toolCalls ?? []) {
        const state = decodeSearchState(record);
        if (state) return isContinuableSearchState(state) ? state : null;
      }
      return null;
    }
    return null;
  }

  /** Records a search for the per-user pacing window. */
  private static noteUserSearch(userId: string, count: number): void {
    const now = Date.now();
    const cutoff = now - ToolRouterEnricher.USER_SEARCH_WINDOW_MS;
    const recent = (
      ToolRouterEnricher.recentSearchesByUser.get(userId) ?? []
    ).filter((at) => at > cutoff);
    for (let i = 0; i < count; i += 1) recent.push(now);
    ToolRouterEnricher.recentSearchesByUser.set(userId, recent);
    // Bound the map: idle users drop out.
    if (ToolRouterEnricher.recentSearchesByUser.size > 1000) {
      for (const [id, times] of ToolRouterEnricher.recentSearchesByUser) {
        if (!times.some((at) => at > cutoff)) {
          ToolRouterEnricher.recentSearchesByUser.delete(id);
        }
      }
    }
  }

  /** Whether this user may run another follow-up search right now. */
  private static userMaySearch(userId: string): boolean {
    const cutoff = Date.now() - ToolRouterEnricher.USER_SEARCH_WINDOW_MS;
    const recent = ToolRouterEnricher.recentSearchesByUser.get(userId) ?? [];
    return (
      recent.filter((at) => at > cutoff).length <
      ToolRouterEnricher.USER_SEARCHES_PER_WINDOW
    );
  }

  /** Test seam only. */
  static __resetSearchPacingForTests(): void {
    ToolRouterEnricher.recentSearchesByUser.clear();
  }

  /**
   * The search's outcome as one more tool record — what the user sees as
   * "how did the search end", and (in `arguments`) what a later turn
   * continues from.
   */
  private async emitSearchStateRecord(
    context: ChatContext,
    result: MultiStepResult,
    encodedState: string,
  ): Promise<void> {
    if (!context.emitMarker) return;
    const outcomeLine: Record<MultiStepResult['outcome'], string> = {
      answered: 'The results answered the question',
      ask_user: 'Needs a detail from you',
      gave_up: `Not found${result.reason ? ` — ${result.reason}` : ''}`,
      degraded: `Web search engines did not answer${result.lastHealth ? ` (${describeSearchHealth(result.lastHealth)})` : ''}`,
      limit: `Stopped before finding it${result.reason ? ` — still missing: ${result.reason}` : ''}`,
      unassessed: 'Results returned without assessment',
    };
    ToolRouterEnricher.searchRecordSeq += 1;
    await context.emitMarker(
      emitToolCallRecord({
        id: `web-search-${Date.now()}-${ToolRouterEnricher.searchRecordSeq}`,
        name: SEARCH_STATE_RECORD_NAME,
        server_label: SEARCH_STATE_RECORD_LABEL,
        arguments: encodedState,
        status: 'completed',
        output: `${outcomeLine[result.outcome]} · ${result.searchCount} search${result.searchCount === 1 ? '' : 'es'}${result.pagesRead > 0 ? `, ${result.pagesRead} page${result.pagesRead === 1 ? '' : 's'} read` : ''}`,
        error: null,
      }),
    );
  }

  /**
   * One telemetry row per multi-step search (docs/WEB_SEARCH_DEAD_END_PROPOSAL.md
   * §F): how it ended, how much it took, and whether the backend answered —
   * the number this feature is meant to drive down is searches that end
   * short with nothing useful. Best effort; never awaited.
   */
  /**
   * Another backend as a fallback for a degraded search (searxngFallback:
   * Bing, else the news feeds). A Bing answer stands on its own, with a
   * note. A feeds answer is merged — the note, any SearXNG sources the
   * assessor did judge useful, then the headlines. Null when the fallback
   * had nothing either.
   */
  private async fallbackForDegraded(
    context: ChatContext,
    result: MultiStepResult,
    params: WebSearchToolParams,
  ): Promise<ToolResult | null> {
    const startTime = Date.now();
    let fallback: ToolResult;
    try {
      fallback = await this.webSearchTool.searxngFallback(params);
    } catch (error) {
      console.warn(
        '[ToolRouterEnricher] Fallback for a degraded search failed:',
        error instanceof Error ? error.message : error,
      );
      return null;
    }
    const viaBing = fallback.metadata?.fallbackProvider === 'bing';
    const citations = fallback.citations ?? [];
    const healthNote = result.lastHealth
      ? ` (${describeSearchHealth(result.lastHealth)})`
      : '';
    await this.emitSearchRecord(
      context,
      params.searchQueries?.join(' | ') ?? params.searchQuery,
      viaBing
        ? ToolRouterEnricher.executorOf(
            fallback,
            ToolRouterEnricher.PROVIDER_LABELS.bing,
          )
        : ToolRouterEnricher.PROVIDER_LABELS.news,
      `${citations.length} source${citations.length === 1 ? '' : 's'} from ${viaBing ? 'Bing' : 'the news feeds'} (MSF web search engines did not answer)`,
      null,
      Date.now() - startTime,
    );
    if (citations.length === 0) return null;

    const budget = (count: number) => Math.min(30000, 6000 + count * 800);
    if (viaBing) {
      // Bing's summary cites inline; nothing is merged ahead of it, so its
      // numbering stands as is (the caller offsets).
      const note =
        `Search note: the web search engines behind MSF's search service did not answer for this request${healthNote}, ` +
        `so the search was run on Bing instead. Mention that ONCE, briefly. ` +
        `Answer only what the results genuinely support; never present a guess as a finding.`;
      return {
        text: `${note}\n\n${fallback.text}`,
        citations,
        metadata: {
          ...fallback.metadata,
          recordsEmitted: true,
          multiStepOutcome: result.outcome,
          textBudgetChars: budget(citations.length),
        },
      };
    }

    // SearXNG sources the assessor did rank (reference engines can still
    // answer a "what is X" question) come first; the feeds' digest follows
    // with continued numbering. Numbering is local — the caller offsets.
    const kept =
      result.usefulCount > 0
        ? buildMultiStepDigest(result, { omitOutcomeNote: true })
        : { text: '', citations: [] };
    const offset = kept.citations.length;
    const feedText = fallback.text.replace(
      /^\[(\d+)\]/gm,
      (_match, n) => `[${Number(n) + offset}]`,
    );
    const note =
      `Search note: the web search engines behind the search service did not answer for this request${healthNote}, ` +
      `so the news feeds (Google News and GDELT) were searched instead. They index NEWS ARTICLES only, as headlines and short snippets — ` +
      `they cannot show product listings, official documents or reference pages, so their results may be beside the point. ` +
      `Say plainly that the web search service was degraded for this request and that these results come from news feeds; ` +
      `answer only what they genuinely support; never present a guess as a finding; and say that searching again in a few minutes usually works.`;
    return {
      text: [note, kept.text, feedText].filter(Boolean).join('\n\n'),
      citations: [
        ...kept.citations,
        ...citations.map((citation, idx) => ({
          ...citation,
          number: offset + idx + 1,
        })),
      ],
      metadata: {
        recordsEmitted: true,
        multiStepOutcome: result.outcome,
        searxngFallback: true,
        fallbackProvider: 'news',
        textBudgetChars: budget(offset + citations.length),
      },
    };
  }

  /**
   * An incident record for a search whose web engines did not answer or
   * refused the egress IP: the per-leg diagnostic (queries, categories,
   * timings, engines and their reasons, replica) in the SearchError table,
   * where the other search failures live. Best effort; never awaited.
   */
  private static logDegradedSearch(
    context: ChatContext,
    result: MultiStepResult,
    params: WebSearchToolParams,
    language?: string,
  ): void {
    const health = result.lastHealth;
    if (!health) return;
    try {
      const report = searchHealthReport(health, {
        queries: result.queries,
        categories: [...new Set(health.legs.map((leg) => leg.category))],
        freshness: params.freshness ?? 'any',
        language,
        resultCount: result.entries.length,
      });
      console.warn(
        `[ToolRouterEnricher] ${health.webCoverage === false ? 'WEB_SEARCH_DEGRADED' : 'WEB_SEARCH_THROTTLED'} outcome=${result.outcome} ${JSON.stringify(report)}`,
      );
      void getAzureMonitorLogger().logSearchError({
        user: context.user,
        query: result.queries.join(' | '),
        indexName: 'searxng',
        errorCode:
          health.webCoverage === false
            ? 'WEB_SEARCH_DEGRADED'
            : 'WEB_SEARCH_THROTTLED',
        errorMessage: JSON.stringify({ outcome: result.outcome, ...report }),
        botId: context.botId,
        telemetry: context.telemetry,
      });
    } catch {
      // Telemetry must never affect the turn.
    }
  }

  private static logMultiStepSearch(
    context: ChatContext,
    result: MultiStepResult,
    question: string,
    continuation: boolean,
    fallback?: 'bing' | 'feeds' | 'none',
  ): void {
    try {
      void getAzureMonitorLogger().logCustomMetric({
        user: context.user,
        metricName: 'multi_step_search',
        metricValue: result.stepsUsed,
        metricUnit: 'steps',
        tags: {
          outcome: result.outcome,
          stopReason: result.stopReason ?? '',
          searches: String(result.searchCount),
          pagesRead: String(result.pagesRead),
          useful: String(result.usefulCount),
          kept: String(result.entries.length),
          strategies: result.strategies.join(','),
          webCoverage:
            result.lastHealth?.webCoverage === null ||
            result.lastHealth === null
              ? 'unknown'
              : result.webCoverageLost
                ? 'lost'
                : 'ok',
          continuation: String(continuation),
          questionChars: String(question.length),
          ...(fallback ? { fallback } : {}),
        },
      });
    } catch {
      // Telemetry must never affect the turn.
    }
  }

  /**
   * Most recent assistant turn's citations — the sources a follow-up
   * question would be referring to.
   */
  private static latestCitations(messages: Message[]): Citation[] {
    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i];
      if (msg.role === 'assistant' && (msg.citations?.length ?? 0) > 0) {
        return msg.citations!;
      }
    }
    return [];
  }

  /**
   * Follow-up path: fetch the previously cited articles' full content and
   * merge it into the prompt the same way search results merge — same
   * sources the user already saw, but with real article text instead of
   * headlines. Returns fetchedCount so the caller can decide whether a
   * fresh search is still needed as a fallback.
   */
  private async executeCitedSourceFollowUp(
    context: ChatContext,
    priorCitations: Citation[],
  ): Promise<{ context: ChatContext; fetchedCount: number }> {
    const baseMessages = context.enrichedMessages || context.messages;
    const startTime = Date.now();
    console.log(
      `[ToolRouterEnricher] Follow-up on ${priorCitations.length} previously cited sources`,
    );
    await context.emitActivity?.('chat.activity.readingCitedSources', {
      count: String(Math.min(priorCitations.length, 5)),
    });

    try {
      const digest = await readCitedSources(priorCitations);
      if (digest.fetchedCount === 0) {
        console.warn(
          '[ToolRouterEnricher] No cited articles were readable; falling back',
        );
        await this.emitSearchRecord(
          context,
          'Re-read previously cited articles',
          'Cited sources',
          '0 articles readable',
          null,
          Date.now() - startTime,
        );
        return { context, fetchedCount: 0 };
      }

      const existingCitations =
        context.processedContent?.metadata?.citations || [];
      const citationOffset = existingCitations.length;
      // Digest numbering is local [1..n]; shift it when RAG citations
      // already occupy the low numbers.
      const digestText =
        citationOffset > 0
          ? digest.text.replace(
              /\[(\d+)\]/g,
              (_match, n) => `[${Number(n) + citationOffset}]`,
            )
          : digest.text;

      const references = digest.citations
        .map((c, idx) => `[${citationOffset + idx + 1}] ${c.title || c.url}`)
        .join('\n');
      const followUpBlock = `${digestText}\n\nAvailable sources:\n${references}\n\nIMPORTANT: When referencing these sources in your response, use citation markers in SEPARATE brackets like [1][2][3] - never group them like [1,2,3]. Do NOT include source information (URLs, titles, or dates) in your response text. The citation details will be displayed separately to the user.${ToolRouterEnricher.provenanceNote(context, existingCitations, digest.citations.length)}`;

      const lastMsg = baseMessages[baseMessages.length - 1];
      const enrichedMessages = [
        ...baseMessages.slice(0, -1),
        this.prependContextToMessage(lastMsg, followUpBlock),
      ];
      const mergedCitations = mergeWebCitations(
        existingCitations,
        digest.citations,
      );

      await this.emitSearchRecord(
        context,
        'Re-read previously cited articles',
        'Cited sources',
        `${digest.fetchedCount} of ${digest.attemptedCount} articles read`,
        null,
        Date.now() - startTime,
      );

      return {
        context: {
          ...context,
          enrichedMessages,
          processedContent: {
            ...context.processedContent,
            metadata: {
              ...context.processedContent?.metadata,
              citations: mergedCitations,
            },
          },
        },
        fetchedCount: digest.fetchedCount,
      };
    } catch (error) {
      console.error(
        '[ToolRouterEnricher] Cited-source follow-up failed:',
        error,
      );
      await this.emitSearchRecord(
        context,
        'Re-read previously cited articles',
        'Cited sources',
        null,
        'Article fetch failed',
        Date.now() - startTime,
      );
      return { context, fetchedCount: 0 };
    }
  }

  /**
   * "Summarize from headlines" path: the client echoed back the interim
   * headlines it received during an aborted combined search. Rebuild the
   * digest from those entries and merge it exactly like a fresh search
   * result — no router call, no network. Entries arrived through
   * InputValidator's bounded schema and originally came from our own
   * interim emission.
   */
  private async applyPrecomputedSearchResults(
    context: ChatContext,
    precomputed: PrecomputedSearchResults,
  ): Promise<ChatContext> {
    const baseMessages = context.enrichedMessages || context.messages;
    const startTime = Date.now();
    const options = sanitizeWebSearchOptions(context.webSearchOptions);
    const entries = precomputed.entries.slice(0, options.resultCount);
    const queryLabel = precomputed.queries.join(' | ');
    console.log(
      `[ToolRouterEnricher] Summarizing from ${entries.length} echoed headlines (no fresh search)`,
    );

    // Echoes from a multi-step search are web results, not news headlines.
    const fromMultiStep = precomputed.kind === 'multiStep';
    const digest = buildNewsResult(
      entries,
      precomputed.queries.map((q) => `"${q}"`).join('; '),
      fromMultiStep ? 'web' : 'news',
    );

    const existingCitations =
      context.processedContent?.metadata?.citations || [];
    const citationOffset = existingCitations.length;
    // Digest numbering is local [1..n]; shift it when RAG citations
    // already occupy the low numbers. Anchored to line starts — that is
    // where buildNewsResult puts its markers — so bracketed numbers
    // INSIDE headline titles/snippets are never rewritten.
    const digestText =
      citationOffset > 0
        ? digest.text.replace(
            /^\[(\d+)\]/gm,
            (_match, n) => `[${Number(n) + citationOffset}]`,
          )
        : digest.text;

    const references = digest.citations
      .map((c, idx) => `[${citationOffset + idx + 1}] ${c.title || c.url}`)
      .join('\n');
    const searchContext = `Web Search results:\n\n${digestText}\n\nAvailable sources:\n${references}\n\nIMPORTANT: When referencing these sources in your response, use citation markers in SEPARATE brackets like [1][2][3] - never group them like [1,2,3]. Do NOT include source information (URLs, titles, or dates) in your response text. The citation details will be displayed separately to the user.${ToolRouterEnricher.provenanceNote(context, existingCitations, digest.citations.length)}`;

    const lastMsg = baseMessages[baseMessages.length - 1];
    const enrichedMessages = [
      ...baseMessages.slice(0, -1),
      this.prependContextToMessage(lastMsg, searchContext),
    ];
    const mergedCitations = mergeWebCitations(
      existingCitations,
      digest.citations,
    );

    await this.emitSearchRecord(
      context,
      queryLabel,
      fromMultiStep
        ? ToolRouterEnricher.PROVIDER_LABELS.searxng
        : 'Google News',
      `${digest.citations.length} source${digest.citations.length === 1 ? '' : 's'} from earlier ${fromMultiStep ? 'results' : 'headlines'}`,
      null,
      Date.now() - startTime,
    );

    return {
      ...context,
      enrichedMessages,
      processedContent: {
        ...context.processedContent,
        metadata: {
          ...context.processedContent?.metadata,
          citations: mergedCitations,
        },
      },
    };
  }

  /**
   * Emits the web search's persistent TOOL_CALL_RECORD (same channel and
   * shape the code interpreter uses). The full result text lives in the
   * merged prompt + citations — the record carries the query and a short
   * outcome so the tool strip stays scannable.
   */
  private async emitSearchRecord(
    context: ChatContext,
    query: string,
    executingModelId: string | undefined,
    outcome: string | null,
    error: string | null,
    durationMs: number,
    // Multi-step follow-up steps: what was opened instead of searched, the
    // assessor's stated reason for taking the step, and the kind of change
    // a follow-up search made.
    step?: { kind: 'search' | 'read'; why?: string; strategy?: string },
  ): Promise<void> {
    if (!context.emitMarker) return;

    const MAX_QUERY_CHARS = 500;
    const subject = ToolRouterEnricher.truncate(query, MAX_QUERY_CHARS);
    // An agent turn's search says, next to what it found, why the agent
    // went to the web at all (follow-up steps state their own reason).
    const agentReason = step ? undefined : context.webSearchReason;
    const outcomeWithReason =
      outcome && agentReason ? `${outcome}\n${agentReason}` : outcome;
    ToolRouterEnricher.searchRecordSeq += 1;
    await context.emitMarker(
      emitToolCallRecord({
        id: `web-search-${Date.now()}-${ToolRouterEnricher.searchRecordSeq}`,
        name: 'web_search',
        server_label: executingModelId
          ? `Web Search (${executingModelId})`
          : 'Web Search',
        arguments: JSON.stringify({
          ...(step?.kind === 'read' ? { pages: subject } : { query: subject }),
          ...(step?.strategy ? { strategy: step.strategy } : {}),
          ...(step?.why ? { why: step.why } : {}),
        }),
        status: error ? 'failed' : 'completed',
        output: outcomeWithReason,
        error,
        duration_ms: durationMs,
      }),
    );
  }

  /**
   * Runs the code interpreter for `task` and merges the executed results
   * into the last user message. Emits a TOOL_CALL_RECORD (code, output,
   * generated files) onto the response stream so the client renders the
   * run below the assistant message. Failures degrade to a merged notice —
   * the chat itself never fails because the sandbox did.
   */
  /**
   * Dedicated deterministic length-transformation path: Stage-1 LLM edit
   * plan → Stage-2 mechanical sandbox execution on the ORIGINAL bytes.
   * Shares the interpreter's budget, record, and context-merge plumbing so
   * rendering (GeneratedFilesPanel, tool strip) is unchanged.
   */
  private async executeDocumentTrim(
    context: ChatContext,
    target: TrimTarget,
    document: TrimmableDocument,
  ): Promise<ChatContext> {
    // Same degrade-don't-abort contract (and the same daily budget) as the
    // general interpreter path.
    if (
      !(await consumeToolBudget(context, 'feature.codeInterpreter.runsPerDay'))
    ) {
      await context.emitActivity?.('chat.activity.codeInterpreterLimitReached');
      return context;
    }

    const baseMessages = context.enrichedMessages || context.messages;
    const startTime = Date.now();
    console.log(
      `[ToolRouterEnricher] Executing document trim for ${sanitizeForLog(document.filename)}`,
    );

    try {
      const inputFiles = await this.collectInterpreterInputFiles(context);
      const documentFile = inputFiles.find(
        (f) => f.filename.toLowerCase() === document.filename.toLowerCase(),
      );
      if (!documentFile) {
        throw new Error(`Attachment bytes not found for ${document.filename}`);
      }

      const extractedText = await this.resolveExtractedText(
        context,
        documentFile,
      );

      let trimTimer: ReturnType<typeof setTimeout> | undefined;
      const result = await Promise.race([
        runDocumentTrim({
          document: documentFile,
          format: document.format,
          extractedText,
          target,
          session: context.session,
          interpreterTool: this.codeInterpreterTool,
          // Slightly under the outer race below so the pipeline's own
          // deadline handling (retry containment, recovery) always wins.
          budgetMs: ToolRouterEnricher.interpreterTimeoutMs(context) - 5000,
          onActivity: (key, params) => {
            void context.emitActivity?.(key, params);
          },
        }),
        new Promise<never>((_, reject) => {
          trimTimer = setTimeout(() => {
            reject(new Error('Document trim timed out'));
          }, ToolRouterEnricher.interpreterTimeoutMs(context));
        }),
      ]).finally(() => {
        if (trimTimer) clearTimeout(trimTimer);
      });

      if (result.alreadyWithinTarget) {
        // Nothing ran and nothing was produced: no tool record, and an
        // explicit note so the model reports "no change needed" rather
        // than a failure or an imaginary file.
        const note =
          `Note: the attached document "${document.filename}" already has about ${result.countBefore} ${result.unit} of body text ` +
          `(protected sections such as references excluded), which is within the requested target of ${result.targetCount} ${result.unit}. ` +
          'No shortened file was produced because no change is needed. Tell the user this plainly, do not claim a file was created, ' +
          'and offer to shorten it further if they want a lower target.';
        const lastMsg = baseMessages[baseMessages.length - 1];
        return {
          ...context,
          enrichedMessages: [
            ...baseMessages.slice(0, -1),
            this.prependContextToMessage(lastMsg, note),
          ],
        };
      }

      await this.emitInterpreterRecord(
        context,
        result,
        null,
        Date.now() - startTime,
      );

      const lastMsg = baseMessages[baseMessages.length - 1];
      const enrichedLastMessage = this.prependContextToMessage(
        lastMsg,
        this.buildInterpreterContext(result),
      );
      return {
        ...context,
        enrichedMessages: [...baseMessages.slice(0, -1), enrichedLastMessage],
      };
    } catch (error) {
      console.error('[ToolRouterEnricher] Document trim failed:', error);

      await this.emitInterpreterRecord(
        context,
        null,
        'Document trim failed',
        Date.now() - startTime,
      );

      // Honest failure: the picked model must not invent a download.
      const failureNotice =
        `Note: an automatic length reduction of "${document.filename}" was attempted for this request but it FAILED — no trimmed file exists. ` +
        `Tell the user plainly that the document could not be trimmed this time, do not claim any file was produced, and offer to retry.`;
      const lastMsg = baseMessages[baseMessages.length - 1];
      const enrichedLastMessage = this.prependContextToMessage(
        lastMsg,
        failureNotice,
      );
      return {
        ...context,
        enrichedMessages: [...baseMessages.slice(0, -1), enrichedLastMessage],
      };
    }
  }

  /**
   * Measures the attached document for an expansion request and phrases
   * the result for the model. Fails soft: if the bytes or text cannot be
   * read, the turn proceeds without a note.
   *
   * @param context - The current chat context.
   * @param filename - The attached document the user wants lengthened.
   * @param target - The classified expansion target.
   * @returns A note to prepend to the user's message, or undefined.
   */
  private async describeExpansionRequest(
    context: ChatContext,
    filename: string,
    target: TrimTarget,
  ): Promise<string | undefined> {
    try {
      const inputFiles = await this.collectInterpreterInputFiles(context);
      const documentFile = inputFiles.find(
        (f) => f.filename.toLowerCase() === filename.toLowerCase(),
      );
      if (!documentFile) return undefined;
      const check = checkDocumentLength(
        await this.resolveExtractedText(context, documentFile),
        target,
        'expand',
      );
      console.log(
        `[ToolRouterEnricher] Expansion request for ${sanitizeForLog(filename)}: ${check.current} vs target ${check.target} ${check.unit} (already met: ${check.alreadyMet})`,
      );
      const measured = `the attached document "${filename}" currently has about ${check.current} ${check.unit} of body text (protected sections such as references excluded); the requested length is about ${check.target} ${check.unit}.`;
      return check.alreadyMet
        ? `Note: ${measured} It already meets that length. Do not pad it to reach a number — tell the user it already meets the target and ask whether they want a longer target or specific sections developed.`
        : `Note: ${measured} Lengthen it by about ${check.target - check.current} ${check.unit} with substantive content, and deliver it in the same format as the original.`;
    } catch (error) {
      console.warn(
        '[ToolRouterEnricher] Could not measure document for expansion request:',
        error instanceof Error ? error.message : error,
      );
      return undefined;
    }
  }

  /**
   * Planning input for the trim pipeline: the already-extracted inline text
   * when FileProcessor produced it this turn, else a fresh extraction from
   * the raw bytes (follow-up turns, or files that went the summarize path —
   * a relevance summary cannot anchor verbatim edit operations).
   */
  private async resolveExtractedText(
    context: ChatContext,
    documentFile: CodeInterpreterInputFile,
  ): Promise<string> {
    const inline = context.processedContent?.inlineFiles?.find(
      (f) => f.filename.toLowerCase() === documentFile.filename.toLowerCase(),
    );
    // An excerpt is not the document: planning edits against it would
    // trim (and measure) only its first few thousand tokens.
    if (inline?.content && !inline.isExcerpt) return inline.content;

    const file = new File(
      [new Uint8Array(documentFile.data)],
      documentFile.filename,
      {},
    );
    return await loadDocument(file);
  }

  private async executeCodeInterpreter(
    context: ChatContext,
    task: string,
  ): Promise<ChatContext> {
    // Same degrade-don't-abort contract as web search above.
    if (
      !(await consumeToolBudget(context, 'feature.codeInterpreter.runsPerDay'))
    ) {
      await context.emitActivity?.('chat.activity.codeInterpreterLimitReached');
      return context;
    }

    const baseMessages = context.enrichedMessages || context.messages;
    const startTime = Date.now();
    console.log('[ToolRouterEnricher] Executing code interpreter');

    // Interpreter runs take multiple seconds — keep the loader honest. (The
    // client adds its own live elapsed counter to any chat.activity.* text,
    // so one marker is enough for the whole non-streaming sandbox call.)
    await context.emitActivity?.('chat.activity.runningCode');

    try {
      const staged = await this.stageInterpreterInputFiles(context);
      const inputFiles = staged.files;
      // Both the success and failure returns below spread `context`.
      context = ToolRouterEnricher.withRouterNote(
        context,
        ToolRouterEnricher.unmountedFilesNote(staged.unmounted),
      );
      context = ToolRouterEnricher.withRouterNote(
        context,
        ToolRouterEnricher.mountedWithoutTextNote(staged.mountedWithoutText),
      );

      let interpreterTimer: ReturnType<typeof setTimeout> | undefined;
      const result = await Promise.race([
        this.codeInterpreterTool.execute({
          task,
          session: context.session,
          inputFiles,
        }),
        new Promise<never>((_, reject) => {
          interpreterTimer = setTimeout(() => {
            const err = new Error('Code interpreter timed out');
            (err as { isInterpreterTimeout?: boolean }).isInterpreterTimeout =
              true;
            reject(err);
          }, ToolRouterEnricher.interpreterTimeoutMs(context));
        }),
      ]).finally(() => {
        if (interpreterTimer) clearTimeout(interpreterTimer);
      });

      console.log(
        `[ToolRouterEnricher] Code interpreter completed: ${result.codeRuns.length} runs, ${result.generatedFiles.length} generated files, ${result.text.length} chars`,
      );

      await this.emitInterpreterRecord(
        context,
        result,
        null,
        Date.now() - startTime,
      );

      const lastMsg = baseMessages[baseMessages.length - 1];
      const enrichedLastMessage = this.prependContextToMessage(
        lastMsg,
        this.buildInterpreterContext(result),
      );
      return {
        ...ToolRouterEnricher.excerptReadAttachments(
          context,
          inputFiles.map((file) => file.filename),
        ),
        enrichedMessages: [...baseMessages.slice(0, -1), enrichedLastMessage],
        codeInterpreterAttempted: true,
      };
    } catch (error) {
      const timedOut =
        (error as { isInterpreterTimeout?: boolean })?.isInterpreterTimeout ===
        true;
      console.error(
        `[ToolRouterEnricher] Code interpreter ${timedOut ? 'timed out' : 'failed'}:`,
        error,
      );

      await this.emitInterpreterRecord(
        context,
        null,
        timedOut ? 'Code execution timed out' : 'Code execution failed',
        Date.now() - startTime,
      );

      // Still answer, but tell the model the code didn't run.
      const failureNotice =
        `Note: sandboxed code execution was attempted for this request but it ${timedOut ? 'timed out' : 'failed'}, so no executed results are available. ` +
        `Answer as best you can without them and clearly tell the user the code could not be run.`;
      const lastMsg = baseMessages[baseMessages.length - 1];
      const enrichedLastMessage = this.prependContextToMessage(
        lastMsg,
        failureNotice,
      );
      return {
        ...context,
        enrichedMessages: [...baseMessages.slice(0, -1), enrichedLastMessage],
        codeInterpreterAttempted: true,
      };
    }
  }

  /**
   * Emits the interpreter's persistent TOOL_CALL_RECORD onto the response
   * stream (same channel the MCP tool loop uses, so the client's existing
   * parser/persistence/rendering applies). No-op when the route didn't
   * install emitMarker (e.g. non-streaming tests).
   */
  private async emitInterpreterRecord(
    context: ChatContext,
    result: CodeInterpreterResult | null,
    error: string | null,
    durationMs: number,
  ): Promise<void> {
    if (!context.emitMarker) return;

    const MAX_CODE_CHARS = 6000;
    const MAX_OUTPUT_CHARS = 4000;
    const code = (result?.codeRuns ?? [])
      .map((r) => r.code)
      .filter(Boolean)
      .join('\n\n# --- next execution ---\n\n');
    const logs = (result?.codeRuns ?? [])
      .map((r) => r.logs)
      .filter(Boolean)
      .join('\n');
    const output = [logs, result?.text].filter(Boolean).join('\n\n');

    await context.emitMarker(
      emitToolCallRecord({
        id: `code-interpreter-${Date.now()}`,
        name: 'code_interpreter',
        // Surface WHICH model executed the code: the round-trip runs on the
        // interpreter sub-tool model, not the conversation's picked model
        // (renders as "via Code Interpreter (gpt-5.2)" in the tool summary).
        server_label: `Code Interpreter (${env.CODE_INTERPRETER_MODEL})`,
        arguments: code
          ? JSON.stringify({
              code: ToolRouterEnricher.truncate(code, MAX_CODE_CHARS),
            })
          : null,
        status: error ? 'failed' : 'completed',
        output: output
          ? ToolRouterEnricher.truncate(output, MAX_OUTPUT_CHARS)
          : null,
        error,
        duration_ms: durationMs,
        ...(result?.generatedFiles?.length
          ? { generated_files: result.generatedFiles }
          : {}),
      }),
    );
  }

  /**
   * Builds the context block merged into the last user message so the
   * PICKED model can answer from the executed results (the round-trip that
   * lets models without native code execution still benefit — criterion:
   * route to a capable model, then continue with the picked one).
   */
  private buildInterpreterContext(result: CodeInterpreterResult): string {
    const MAX_TEXT_CHARS = 8000;
    const text = ToolRouterEnricher.truncate(result.text, MAX_TEXT_CHARS);
    const fileList = result.generatedFiles.length
      ? `\n\nGenerated files: ${result.generatedFiles
          .map((f) => f.filename)
          .join(
            ', ',
          )}. These are already displayed to the user with previews/download links — refer to them by filename and do NOT fabricate links or re-print their contents. ` +
        // On 2026-11-07 a multi-document review came back as a finished
        // .docx, and the answering model then wrote a second, longer
        // analysis in chat (calling the file "generated previously"),
        // contradicting a value in it and offering to shrink the margins.
        // The interpreter read the full sources; the answering model only
        // has excerpts, so its re-analysis is both redundant and less exact.
        `When a generated file is the deliverable the user asked for, it is complete: it was built from the full source files. ` +
        `Reply briefly — what the file covers and any limitations or open questions reported in the results above — and stop. ` +
        `Do not redo, extend or restate its analysis in chat, do not describe it as an earlier version, and do not suggest smaller fonts, margins or spacing.`
      : '';
    return (
      `Code execution results (a sandboxed Python interpreter ran for this request; ` +
      `the executed code and its raw output are shown to the user separately, so do not repeat the code unless asked):\n\n` +
      `${text}${fileList}`
    );
  }

  /**
   * Filenames of `file_url` attachments across the conversation, split into
   * the current (last) message vs. earlier turns. Router input only — lets
   * the classifier resolve "this document" on follow-up turns where the
   * last message itself carries no attachment.
   */
  private collectAttachmentManifest(context: ChatContext): {
    currentTurn: string[];
    priorTurns: string[];
  } {
    const namesOf = (content: Message['content']): string[] =>
      Array.isArray(content)
        ? content.flatMap((c) => {
            if (c.type !== 'file_url') return [];
            const f = c as FileMessageContent;
            return [
              f.originalFilename || f.url?.split('/').pop() || 'uploaded file',
            ];
          })
        : [];

    const messages = context.messages;
    const currentTurn = namesOf(messages[messages.length - 1]?.content);
    const priorTurns: string[] = [];
    for (let i = messages.length - 2; i >= 0; i--) {
      for (const name of namesOf(messages[i]?.content)) {
        if (!priorTurns.includes(name) && !currentTurn.includes(name)) {
          priorTurns.push(name);
        }
      }
    }
    return { currentTurn, priorTurns };
  }

  /**
   * Loads the RAW bytes of the files in scope for this turn from blob
   * storage for the sandbox. Raw bytes matter: the interpreter must parse
   * the actual CSV/XLSX, not the text summary the file pipeline produced.
   * Which files: the latest attachments, then the conversation's active
   * files (so an upload from an earlier turn is openable, whether or not
   * its text fit this turn's prompt), then earlier generated files — see
   * selectInterpreterInputRefs. Reads `context.messages` (not
   * enrichedMessages) because processors may have rewritten attachment
   * entries there.
   */
  private async collectInterpreterInputFiles(
    context: ChatContext,
  ): Promise<CodeInterpreterInputFile[]> {
    return (await this.stageInterpreterInputFiles(context)).files;
  }

  /**
   * Loads the selected files for the sandbox within
   * INTERPRETER_STAGING_MAX_BYTES. A file that does not fit is skipped and
   * the rest still load (one large file used to stop every file after it);
   * skipped and unreadable files are reported so the model can be told.
   *
   * @returns The loaded files, the names of selected files not loaded, and
   *          the names of loaded files whose text is not in the prompt.
   */
  private async stageInterpreterInputFiles(context: ChatContext): Promise<{
    files: CodeInterpreterInputFile[];
    unmounted: string[];
    mountedWithoutText: string[];
  }> {
    const refs = selectInterpreterInputRefs({
      messages: context.messages,
      activeFiles: context.activeFiles,
      droppedActiveFileIds: context.activeFilesDroppedThisTurn,
    });
    if (refs.length === 0) {
      return { files: [], unmounted: [], mountedWithoutText: [] };
    }

    const userId = getUserIdFromSession(context.session);
    const blobStorageClient = createBlobStorageClient(context.session);
    const files: CodeInterpreterInputFile[] = [];
    const unmounted: string[] = [];
    const mountedWithoutText: string[] = [];
    let totalBytes = 0;

    for (const ref of refs) {
      try {
        const data = (await blobStorageClient.get(
          `${userId}/uploads/${ref.location}/${ref.id}`,
          BlobProperty.BLOB,
        )) as Buffer;
        if (!Buffer.isBuffer(data)) {
          unmounted.push(ref.filename);
          continue;
        }
        if (totalBytes + data.length > INTERPRETER_STAGING_MAX_BYTES) {
          console.warn(
            `[ToolRouterEnricher] ${sanitizeForLog(ref.filename)} exceeds the remaining interpreter staging budget; skipping it`,
          );
          unmounted.push(ref.filename);
          continue;
        }
        totalBytes += data.length;
        const extension = ref.filename.split('.').pop() ?? '';
        files.push({
          filename: ref.filename,
          data,
          mimeType: getContentType(extension),
        });
        if (ref.textOmittedFromPrompt) mountedWithoutText.push(ref.filename);
      } catch (err) {
        // A missing blob must not sink the run — the interpreter still gets
        // the task plus whatever attachments DID load.
        console.warn(
          `[ToolRouterEnricher] Could not load attachment for interpreter: ${ref.filename}:`,
          err instanceof Error ? err.message : err,
        );
        unmounted.push(ref.filename);
      }
    }
    return { files, unmounted, mountedWithoutText };
  }

  /**
   * After the sub-tool interpreter has read the mounted attachments in
   * full, the answering model needs their results, not a second full copy
   * of every file: large ones become excerpts (with the full text kept for
   * the attachment reader tools). Only when those tools can reach the
   * model — otherwise an excerpt would be a dead end, and the full text
   * stays inline exactly as before.
   *
   * @param context - The turn after the interpreter ran.
   * @param mountedFilenames - The files the sandbox actually received.
   */
  private static excerptReadAttachments(
    context: ChatContext,
    mountedFilenames: readonly string[],
  ): ChatContext {
    const inlineFiles = context.processedContent?.inlineFiles;
    if (!inlineFiles?.length || mountedFilenames.length === 0) return context;
    if (fullTextAccess(context) !== 'tool') return context;
    const excerpted = excerptInlineFilesForReaccess(
      inlineFiles,
      new Set(mountedFilenames.map((name) => name.toLowerCase())),
      'tool',
    );
    const shortened = Object.keys(excerpted.fullTexts);
    if (shortened.length === 0) return context;
    console.log(
      `[ToolRouterEnricher] Excerpting ${shortened.length} attachment(s) the interpreter read in full; full text served by the attachment reader`,
    );
    return {
      ...context,
      processedContent: {
        ...context.processedContent,
        inlineFiles: excerpted.inlineFiles,
      },
      attachmentTexts: { ...context.attachmentTexts, ...excerpted.fullTexts },
    };
  }

  private static truncate(text: string, maxChars: number): string {
    return text.length > maxChars
      ? `${text.slice(0, maxChars)}\n\n[…truncated for length]`
      : text;
  }

  /** See {@link prependContextToMessage} (messageContext.ts). */
  private prependContextToMessage(message: Message, context: string): Message {
    return prependContextToMessage(message, context);
  }

  /**
   * Extracts text from complex message content.
   */
  private extractTextFromContent(content: Message['content']): string {
    if (typeof content === 'string') {
      return content;
    }

    if (Array.isArray(content)) {
      const textContent = content.find((c) => c.type === 'text');
      return textContent && 'text' in textContent
        ? textContent.text
        : '[non-text content]';
    }

    return 'text' in content ? content.text : '[non-text content]';
  }
}
