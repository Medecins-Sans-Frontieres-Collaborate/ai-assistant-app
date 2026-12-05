import { shrinkTranscriptForOverflow } from '@/lib/services/chat/contextOverflowRecovery';
import { AnthropicFoundryHandler } from '@/lib/services/chat/handlers/AnthropicFoundryHandler';
import {
  continuationNudge,
  normalizeAnthropicStop,
} from '@/lib/services/chat/streamContinuation';

import { TokenUsageMetadata } from '@/lib/utils/app/metadata';

import { ApprovalResponse } from '@/types/chat';
import { McpPendingToolCall, McpPlan } from '@/types/mcp';
import { Citation } from '@/types/rag';

import {
  executedResultsToUserMessage,
  mcpToolsToAnthropicTools,
  reconstructAnthropicTranscript,
} from './anthropicToolMappers';
import { createAnthropicToolUseAccumulator } from './anthropicToolUseAccumulator';
import {
  AssembledRound,
  ServerWithTools,
  ToolLoopCoreOptions,
  ToolLoopProviderStrategy,
  runToolLoopCore,
} from './toolLoopCore';

import { ResolvedMcpServer } from '@/config/mcpCatalog';
import type Anthropic from '@anthropic-ai/sdk';

/**
 * The native MCP tool loop for Anthropic Claude models — the Anthropic
 * provider strategy over runToolLoopCore. Same stateless pause/resume
 * protocol as the OpenAI loop; only the transcript shapes (tool_use /
 * tool_result blocks) and stream accumulation differ.
 *
 * THINKING GUARD: MCP turns MUST keep extended thinking disabled — the
 * stateless pause/resume cannot round-trip the signed thinking blocks
 * Anthropic requires when continuing a tool-use turn from a
 * client-persisted, text-only transcript. Enforced by the `buildParams`
 * closure in StandardChatService, which omits `reasoningEffort`: the handler
 * only attaches a `thinking` param when an effort above `minimal` is passed,
 * so a tool-loop request never carries one. Plain (non-MCP) Claude turns DO
 * request thinking when the user raises effort — keep that argument out of
 * this path.
 */

export interface AnthropicMcpToolLoopOptions {
  handler: AnthropicFoundryHandler;
  preparedMessages: Anthropic.MessageParam[];
  buildParams: (
    messages: Anthropic.MessageParam[],
  ) => Anthropic.MessageCreateParamsStreaming;
  servers: ResolvedMcpServer[];
  pendingToolCalls?: McpPendingToolCall[];
  approvalResponses?: ApprovalResponse[];
  loopRound: number;
  /** Admin-configured round cap (docs/LIMITS.md); absent → MAX_TOOL_ROUNDS. */
  maxRounds?: number;
  userId: string;
  citations?: Citation[];
  usage: {
    modelId: string;
    region: 'US' | 'EU' | null;
    onUsage: (usage: TokenUsageMetadata) => void;
  };
  /** Telemetry sink for each executed tool call (see ToolLoopCoreOptions). */
  onToolCall?: ToolLoopCoreOptions<unknown>['onToolCall'];
  /** Turn planning (see ToolLoopCoreOptions). */
  planner?: ToolLoopCoreOptions<Anthropic.MessageParam>['planner'];
  existingPlan?: McpPlan;
  userMessageText?: string;
  /** In-process executor for builtin-provenance servers (see ToolLoopCoreOptions). */
  builtinExecutor?: ToolLoopCoreOptions<Anthropic.MessageParam>['builtinExecutor'];
  builtinExecutors?: ToolLoopCoreOptions<Anthropic.MessageParam>['builtinExecutors'];
  maxImmediateRounds?: number;
  /** Daily connector call budget hook (see ToolLoopCoreOptions). */
  consumeBudget?: ToolLoopCoreOptions<Anthropic.MessageParam>['consumeBudget'];
  /** When resumed tool calls must hand over (see ToolLoopCoreOptions). */
  toolExecutionDeadlineAt?: number;
  /** Aborts every model round (see McpToolLoopOptions.signal). */
  signal?: AbortSignal;
}

function buildAnthropicStrategy(
  options: AnthropicMcpToolLoopOptions,
): ToolLoopProviderStrategy<Anthropic.MessageParam> {
  // Connector-provided usage notes (sanitized by the core). Anthropic keeps
  // the system prompt out of the transcript, so the addendum is folded into
  // params.system on every round rather than into a message.
  let systemAddendum = '';
  let lastDeclaredTools: Anthropic.Tool[] = [];

  return {
    applySystemAddendum(addendum) {
      systemAddendum = addendum;
    },

    reconstructTranscript(messages, pending) {
      return reconstructAnthropicTranscript(messages, pending);
    },

    appendToolResults(messages, results) {
      // Anthropic requires ONE user message of tool_result blocks that
      // immediately follows the assistant tool_use message and covers every
      // tool_use id — executedResultsToUserMessage guarantees both.
      return [...messages, executedResultsToUserMessage(results)];
    },

    appendContinuation(messages, partialText, reason) {
      // Strict alternation holds: the transcript ends with a user message
      // (prompt or tool results), then assistant partial, then user nudge.
      return [
        ...messages,
        { role: 'assistant', content: partialText },
        { role: 'user', content: continuationNudge(reason) },
      ];
    },

    shrinkForOverflow(messages) {
      // A real user message is role:'user' whose content is text — a
      // tool_result carrier has an array containing tool_result blocks.
      return shrinkTranscriptForOverflow(
        messages,
        (message) =>
          message.role === 'user' &&
          (typeof message.content === 'string' ||
            !message.content.some((block) => block.type === 'tool_result')),
      );
    },

    async runModelRound(
      messages,
      serversWithTools: ServerWithTools[],
      allowToolUse,
      write,
      onModelStarted,
    ): Promise<AssembledRound> {
      const params = options.buildParams(messages);
      if (systemAddendum) {
        params.system =
          typeof params.system === 'string'
            ? `${params.system}\n\n${systemAddendum}`
            : params.system === undefined
              ? systemAddendum
              : [...params.system, { type: 'text', text: systemAddendum }];
      }
      const anthropicTools = serversWithTools.flatMap(({ server, tools }) =>
        mcpToolsToAnthropicTools(server.id, tools),
      );
      if (anthropicTools.length > 0) {
        lastDeclaredTools = anthropicTools;
        // Unlike OpenAI, tools must STAY declared past the round cap: the
        // resume transcript contains tool_use/tool_result blocks, and
        // Anthropic rejects such transcripts when no tools are declared.
        // tool_choice 'none' is how a capped round forbids further calls.
        params.tools = anthropicTools;
        if (!allowToolUse) {
          params.tool_choice = { type: 'none' };
        }
      } else if (lastDeclaredTools.length) {
        // An internal read-only executor can exhaust its budget mid-request.
        // Retain legal transcript declarations, but force the final answer.
        params.tools = lastDeclaredTools;
        params.tool_choice = { type: 'none' };
      } else {
        const historyTools = serversWithTools.flatMap(
          ({ server, transcriptTools }) =>
            mcpToolsToAnthropicTools(server.id, transcriptTools ?? []),
        );
        if (historyTools.length) {
          params.tools = historyTools;
          params.tool_choice = { type: 'none' };
        }
      }

      const eventStream = await options.handler.executeStreamingRequest(
        params,
        options.signal,
      );
      // Headers are in: the model has started. Signal BEFORE consuming.
      onModelStarted?.();

      const accumulator = createAnthropicToolUseAccumulator();
      for await (const event of eventStream) {
        write(accumulator.ingest(event));
      }

      return {
        finishedWithToolUse: accumulator.stopReason === 'tool_use',
        finish: normalizeAnthropicStop(accumulator.stopReason),
        calls: accumulator.toolUses(),
        usage: accumulator.usage
          ? {
              promptTokens: accumulator.usage.inputTokens,
              completionTokens: accumulator.usage.outputTokens,
              totalTokens:
                accumulator.usage.inputTokens + accumulator.usage.outputTokens,
            }
          : null,
        thinking: accumulator.thinking || undefined,
      };
    },
  };
}

export async function runAnthropicMcpToolLoop(
  options: AnthropicMcpToolLoopOptions,
): Promise<Response> {
  return runToolLoopCore<Anthropic.MessageParam>({
    strategy: buildAnthropicStrategy(options),
    preparedMessages: options.preparedMessages,
    servers: options.servers,
    pendingToolCalls: options.pendingToolCalls,
    approvalResponses: options.approvalResponses,
    loopRound: options.loopRound,
    maxRounds: options.maxRounds,
    userId: options.userId,
    citations: options.citations,
    usage: options.usage,
    onToolCall: options.onToolCall,
    planner: options.planner,
    existingPlan: options.existingPlan,
    userMessageText: options.userMessageText,
    builtinExecutor: options.builtinExecutor,
    builtinExecutors: options.builtinExecutors,
    maxImmediateRounds: options.maxImmediateRounds,
    consumeBudget: options.consumeBudget,
    toolExecutionDeadlineAt: options.toolExecutionDeadlineAt,
    signal: options.signal,
  });
}
