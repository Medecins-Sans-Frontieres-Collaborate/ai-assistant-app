import { shrinkTranscriptForOverflow } from '@/lib/services/chat/contextOverflowRecovery';
import { ModelHandler } from '@/lib/services/chat/handlers/ModelHandler';
import {
  continuationNudge,
  normalizeOpenAIFinish,
} from '@/lib/services/chat/streamContinuation';

import { TokenUsageMetadata } from '@/lib/utils/app/metadata';

import { ApprovalResponse } from '@/types/chat';
import { McpPendingToolCall, McpPlan } from '@/types/mcp';
import { Citation } from '@/types/rag';

import { toolResultToMessage } from './mcpEventMappers';
import { createToolCallAccumulator } from './openaiToolCallAccumulator';
import {
  AssembledRound,
  ExecutedToolResult,
  ServerWithTools,
  ToolLoopCoreOptions,
  ToolLoopProviderStrategy,
  runToolLoopCore,
} from './toolLoopCore';
import { reconstructTranscript } from './toolLoopReducer';
import { mcpToolsToOpenAITools } from './toolNameMapping';
import {
  REASONING_EFFORT_WITH_TOOLS,
  isToolReasoningConflict,
} from './toolReasoningConflict';

import { ResolvedMcpServer } from '@/config/mcpCatalog';
import type OpenAI from 'openai';

/**
 * The native MCP tool loop for OpenAI-family models (chat.completions) — the
 * OpenAI provider strategy over runToolLoopCore. See toolLoopCore.ts for the
 * loop mechanics (LIST_TOOLS → RESUME → MODEL_ROUND → PAUSE/DONE, stateless
 * pause/resume mirroring the Foundry agent path).
 *
 * Deliberate v1 limits:
 * - MCP turns bypass createAzureOpenAIStreamProcessor: text deltas pass
 *   through raw and usage/citations ride the terminal metadata block.
 *   (<think> parsing is a non-issue — R1-style models don't support tools.)
 * - MCP turns opt out of the DeploymentNotFound fallback chain.
 * - Anthropic models take runAnthropicMcpToolLoop instead (see
 *   AnthropicMcpToolLoopService.ts).
 */

export interface McpToolLoopOptions {
  handler: ModelHandler;
  preparedMessages: OpenAI.Chat.Completions.ChatCompletionMessageParam[];
  buildParams: (
    messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[],
  ) => OpenAI.Chat.Completions.ChatCompletionCreateParamsStreaming;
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
    reasoningEffort?: 'minimal' | 'low' | 'medium' | 'high';
    onUsage: (usage: TokenUsageMetadata) => void;
  };
  /** Telemetry sink for each executed tool call (see ToolLoopCoreOptions). */
  onToolCall?: ToolLoopCoreOptions<unknown>['onToolCall'];
  /** Turn planning (see ToolLoopCoreOptions). */
  planner?: ToolLoopCoreOptions<OpenAIMessage>['planner'];
  existingPlan?: McpPlan;
  userMessageText?: string;
  /** In-process executor for builtin-provenance servers (see ToolLoopCoreOptions). */
  builtinExecutor?: ToolLoopCoreOptions<OpenAIMessage>['builtinExecutor'];
  builtinExecutors?: ToolLoopCoreOptions<OpenAIMessage>['builtinExecutors'];
  maxImmediateRounds?: number;
  /** Daily connector call budget hook (see ToolLoopCoreOptions). */
  consumeBudget?: ToolLoopCoreOptions<OpenAIMessage>['consumeBudget'];
  /** When resumed tool calls must hand over (see ToolLoopCoreOptions). */
  toolExecutionDeadlineAt?: number;
  /**
   * Aborts every model round (pipeline stage timeout / request guard,
   * issue #130) so a turn the client was already told failed does not
   * keep calling the model.
   */
  signal?: AbortSignal;
}

type OpenAIMessage = OpenAI.Chat.Completions.ChatCompletionMessageParam;

/**
 * Deployments seen refusing tools alongside a reasoning effort (see
 * toolReasoningConflict). Learned at runtime, per server process, so the
 * refused first attempt is paid once rather than on every turn.
 */
const modelsNeedingReasoningOffWithTools = new Set<string>();

function buildOpenAIStrategy(
  options: McpToolLoopOptions,
): ToolLoopProviderStrategy<OpenAIMessage> {
  // Connector-provided usage notes (sanitized by the core) — folded into the
  // system message of every model round once LIST_TOOLS has run.
  let systemAddendum = '';

  const withSystemAddendum = (messages: OpenAIMessage[]): OpenAIMessage[] => {
    if (!systemAddendum) return messages;
    const systemIndex = messages.findIndex(
      (message) =>
        message.role === 'system' && typeof message.content === 'string',
    );
    if (systemIndex === -1) {
      return [{ role: 'system', content: systemAddendum }, ...messages];
    }
    return messages.map((message, index) =>
      index === systemIndex
        ? { ...message, content: `${message.content}\n\n${systemAddendum}` }
        : message,
    );
  };

  return {
    applySystemAddendum(addendum) {
      systemAddendum = addendum;
    },

    reconstructTranscript(messages, pending) {
      return reconstructTranscript(messages, pending);
    },

    appendToolResults(messages, results: ExecutedToolResult[]) {
      // OpenAI matches results to calls by tool_call_id, one role:'tool'
      // message per result; order is irrelevant but kept for readability.
      return [
        ...messages,
        ...results.map((result) =>
          toolResultToMessage(result.call, result.text),
        ),
      ];
    },

    appendContinuation(messages, partialText, reason) {
      return [
        ...messages,
        { role: 'assistant', content: partialText },
        { role: 'user', content: continuationNudge(reason) },
      ];
    },

    shrinkForOverflow(messages) {
      // A real user message is role:'user' (tool results are role:'tool').
      return shrinkTranscriptForOverflow(
        messages,
        (message) => message.role === 'user',
      );
    },

    async runModelRound(
      messages,
      serversWithTools: ServerWithTools[],
      allowToolUse,
      write,
      onModelStarted,
    ): Promise<AssembledRound> {
      const params = options.buildParams(withSystemAddendum(messages));
      const openAITools = serversWithTools.flatMap(({ server, tools }) =>
        mcpToolsToOpenAITools(server.id, tools),
      );
      // Past the round cap the tools STAY declared and tool_choice 'none'
      // forbids further calls: the prompt prefix (system + tool schemas)
      // is then byte-identical to earlier rounds and stays cache-eligible,
      // and the model can still refer to the tools it used by name.
      if (openAITools.length > 0) {
        params.tools = openAITools;
        if (!allowToolUse) params.tool_choice = 'none';
      }

      const reasoningOffKnown = modelsNeedingReasoningOffWithTools.has(
        params.model,
      );
      if (reasoningOffKnown && openAITools.length > 0) {
        params.reasoning_effort = REASONING_EFFORT_WITH_TOOLS as never;
      }
      const requestRound = () =>
        options.handler.executeRequest(params, true, options.signal) as Promise<
          AsyncIterable<OpenAI.Chat.Completions.ChatCompletionChunk>
        >;
      let completionStream: AsyncIterable<OpenAI.Chat.Completions.ChatCompletionChunk>;
      try {
        completionStream = await requestRound();
      } catch (error) {
        // The refusal arrives before any output, so repeating the request
        // with reasoning off is invisible to the user. The deployment is
        // remembered, so later rounds and turns skip the refused attempt.
        if (reasoningOffKnown || !isToolReasoningConflict(error)) {
          throw error;
        }
        console.warn(
          '[McpToolLoop] Model rejects tools with reasoning_effort; retrying this turn with reasoning off',
        );
        modelsNeedingReasoningOffWithTools.add(params.model);
        params.reasoning_effort = REASONING_EFFORT_WITH_TOOLS as never;
        completionStream = await requestRound();
      }
      // Headers are in: the model has started. Signal BEFORE consuming.
      onModelStarted?.();

      const accumulator = createToolCallAccumulator();
      for await (const chunk of completionStream) {
        write(accumulator.ingest(chunk));
      }

      return {
        finishedWithToolUse: accumulator.finishReason === 'tool_calls',
        finish: normalizeOpenAIFinish(accumulator.finishReason),
        calls: accumulator.toolCalls(),
        usage: accumulator.usage
          ? {
              promptTokens: accumulator.usage.prompt_tokens ?? 0,
              completionTokens: accumulator.usage.completion_tokens ?? 0,
              totalTokens: accumulator.usage.total_tokens ?? 0,
            }
          : null,
      };
    },
  };
}

export async function runMcpToolLoop(
  options: McpToolLoopOptions,
): Promise<Response> {
  return runToolLoopCore<OpenAIMessage>({
    strategy: buildOpenAIStrategy(options),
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
