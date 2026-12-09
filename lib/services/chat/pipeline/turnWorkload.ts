import {
  interpreterRequested,
  nativeInterpreterCapable,
} from '@/lib/services/chat/enrichers/interpreterCapability';
import { searchRequested } from '@/lib/services/chat/enrichers/searchRequest';
import { selectInterpreterInputRefs } from '@/lib/services/chat/tools/interpreterInputRefs';
import {
  TOOL_CALL_BUDGET_MS,
  TOOL_CALL_CONCURRENCY,
} from '@/lib/services/mcp/toolLoopCore';

import type { ChatContext } from './ChatContext';
import {
  BASE_TURN_BUDGET,
  TurnBudget,
  TurnWorkload,
  planTurnBudget,
} from './turnBudget';

/**
 * The longest the tool calls a turn resumes may run: the tool loop runs
 * them TOOL_CALL_CONCURRENCY at a time and gives each TOOL_CALL_BUDGET_MS.
 * Every held call is counted, approved or not: a denied one costs no time,
 * and a longer timer costs nothing unless the work runs that long.
 *
 * @param pendingToolCalls - How many calls the request resumes.
 * @returns Milliseconds; 0 when the turn resumes nothing.
 */
export function resumedToolBudgetMs(pendingToolCalls: number): number {
  const calls = Math.max(0, Math.floor(pendingToolCalls));
  return Math.ceil(calls / TOOL_CALL_CONCURRENCY) * TOOL_CALL_BUDGET_MS;
}

/**
 * Reads a turn's workload from its context, with the SAME predicates the
 * pipeline acts on (interpreter requested, native capability, search
 * requested, files the sandbox would mount), so the budget always covers
 * what the turn will actually try.
 *
 * @param context - The turn after request parsing (messages, modes, model).
 * @param modelTimeoutMs - The user's clamped model timeout.
 */
export function turnWorkloadFromContext(
  context: ChatContext,
  modelTimeoutMs: number,
): TurnWorkload {
  const interpreter = interpreterRequested(context);
  const native = interpreter && nativeInterpreterCapable(context);
  const documents = interpreter
    ? selectInterpreterInputRefs({
        messages: context.messages ?? [],
        activeFiles: context.activeFiles,
      }).length
    : 0;
  return {
    documents,
    subToolInterpreter: interpreter && !native,
    nativeInterpreter: native,
    webSearch: searchRequested(context),
    modelTimeoutMs,
    resumedToolMs: resumedToolBudgetMs(
      context.mcpPendingToolCalls?.length ?? 0,
    ),
  };
}

/**
 * The turn's budget (see turnBudget.ts), logged when it departs from the
 * compiled defaults so a long-running turn can be explained afterwards.
 */
export function planTurnBudgetFor(
  context: ChatContext,
  modelTimeoutMs: number,
): TurnBudget {
  const workload = turnWorkloadFromContext(context, modelTimeoutMs);
  const budget = planTurnBudget(workload);
  if (
    budget.toolStageMs > BASE_TURN_BUDGET.toolStageMs ||
    budget.interpreterMs > BASE_TURN_BUDGET.interpreterMs ||
    budget.modelMs > modelTimeoutMs
  ) {
    console.log(
      `[TurnBudget] ${JSON.stringify(workload)} → ${JSON.stringify(budget)}`,
    );
  }
  return budget;
}
