import { toolExecutionDeadlineAt } from '@/lib/services/chat/handlers/StandardChatHandler';
import {
  STAGE_TIMEOUTS,
  resolveStageTimeouts,
} from '@/lib/services/chat/pipeline/ChatPipeline';
import {
  BASE_TURN_BUDGET,
  ROUTER_DECISION_MS,
  TURN_TIMER_CEILING_MS,
  TurnWorkload,
  WEB_SEARCH_MAX_MS,
  planTurnBudget,
} from '@/lib/services/chat/pipeline/turnBudget';
import { resumedToolBudgetMs } from '@/lib/services/chat/pipeline/turnWorkload';
import {
  TOOL_CALL_BUDGET_MS,
  TOOL_CALL_CONCURRENCY,
} from '@/lib/services/mcp/toolLoopCore';

import { describe, expect, it } from 'vitest';

const plain: TurnWorkload = {
  documents: 0,
  subToolInterpreter: false,
  nativeInterpreter: false,
  webSearch: false,
  modelTimeoutMs: 90_000,
  resumedToolMs: 0,
};

describe('planTurnBudget', () => {
  it('keeps exactly the compiled defaults for a plain question', () => {
    expect(planTurnBudget(plain)).toEqual({
      ...BASE_TURN_BUDGET,
      modelMs: 90_000,
      resumedToolMs: 0,
    });
  });

  it('adds the time of resumed tool calls on top of the model wait', () => {
    const budget = planTurnBudget({ ...plain, resumedToolMs: 120_000 });
    // 90 s for the model stays whole; the tools get their own 120 s.
    expect(budget.modelMs).toBe(210_000);
    expect(budget.resumedToolMs).toBe(120_000);
    expect(budget.modelMs - budget.resumedToolMs).toBe(90_000);
    // Nothing before the model handler is touched.
    expect(budget.preModelMs).toBe(BASE_TURN_BUDGET.preModelMs);
  });

  it('lets the tools give way under the ceiling, never the model', () => {
    const budget = planTurnBudget({
      ...plain,
      modelTimeoutMs: 540_000,
      resumedToolMs: 120_000,
    });
    expect(budget.modelMs).toBe(TURN_TIMER_CEILING_MS);
    expect(budget.resumedToolMs).toBe(60_000);
  });

  it('gives the five-document review headroom over its measured ~160 s', () => {
    const budget = planTurnBudget({
      ...plain,
      documents: 5,
      subToolInterpreter: true,
    });
    expect(budget.interpreterMs).toBe(270_000);
    expect(budget.toolStageMs).toBeGreaterThan(budget.interpreterMs);
    expect(budget.preModelMs).toBeGreaterThan(budget.toolStageMs);
  });

  it('never drops the interpreter below today’s 235 s for small turns', () => {
    const budget = planTurnBudget({
      ...plain,
      documents: 1,
      subToolInterpreter: true,
    });
    expect(budget.interpreterMs).toBe(BASE_TURN_BUDGET.interpreterMs);
  });

  it('budgets search and code in sequence when both may run', () => {
    const budget = planTurnBudget({
      ...plain,
      documents: 5,
      subToolInterpreter: true,
      webSearch: true,
    });
    expect(budget.toolStageMs).toBeGreaterThanOrEqual(
      ROUTER_DECISION_MS + WEB_SEARCH_MAX_MS + budget.interpreterMs,
    );
  });

  it('caps each timer at the ceiling however many files', () => {
    const budget = planTurnBudget({
      ...plain,
      documents: 40,
      subToolInterpreter: true,
    });
    expect(budget.interpreterMs).toBe(TURN_TIMER_CEILING_MS);
    expect(budget.fileStageMs).toBe(TURN_TIMER_CEILING_MS);
    expect(budget.modelMs).toBeLessThanOrEqual(TURN_TIMER_CEILING_MS);
  });

  it('does not extend the tool stage for a native interpreter turn', () => {
    const budget = planTurnBudget({
      ...plain,
      documents: 5,
      nativeInterpreter: true,
    });
    // Code runs inside the model's own streamed response there.
    expect(budget.toolStageMs).toBe(BASE_TURN_BUDGET.toolStageMs);
    expect(budget.modelMs).toBe(140_000);
  });

  it('raises the model floor for heavy turns but never lowers the user’s timeout', () => {
    expect(
      planTurnBudget({ ...plain, webSearch: true, modelTimeoutMs: 30_000 })
        .modelMs,
    ).toBe(120_000);
    expect(
      planTurnBudget({ ...plain, webSearch: true, modelTimeoutMs: 300_000 })
        .modelMs,
    ).toBe(300_000);
    expect(planTurnBudget({ ...plain, modelTimeoutMs: 30_000 }).modelMs).toBe(
      30_000,
    );
  });
});

describe('resolveStageTimeouts with a turn budget', () => {
  it('applies the scaled stages and model timeout', () => {
    const budget = planTurnBudget({
      ...plain,
      documents: 10,
      subToolInterpreter: true,
    });
    const timeouts = resolveStageTimeouts(90_000, budget);
    expect(timeouts.ToolRouterEnricher).toBe(budget.toolStageMs);
    expect(timeouts.FileProcessor).toBe(budget.fileStageMs);
    expect(timeouts.StandardChatHandler).toBe(budget.modelMs);
    expect(timeouts.RAGEnricher).toBe(STAGE_TIMEOUTS.RAGEnricher);
  });

  it('is unchanged without a budget', () => {
    expect(resolveStageTimeouts(undefined)).toBe(STAGE_TIMEOUTS);
  });
});

describe('time for resumed tool calls', () => {
  it('is nothing for a turn that resumes no call', () => {
    expect(resumedToolBudgetMs(0)).toBe(0);
  });

  it('is one per-call budget for as many calls as run at once', () => {
    expect(resumedToolBudgetMs(1)).toBe(TOOL_CALL_BUDGET_MS);
    expect(resumedToolBudgetMs(TOOL_CALL_CONCURRENCY)).toBe(
      TOOL_CALL_BUDGET_MS,
    );
    expect(resumedToolBudgetMs(TOOL_CALL_CONCURRENCY + 1)).toBe(
      2 * TOOL_CALL_BUDGET_MS,
    );
  });

  it('covers a start-and-poll call under the default model timeout', () => {
    // The bracket this exists for: one resumed call may run its whole
    // per-call budget and the model still has the user's 90 s afterwards.
    const budget = planTurnBudget({
      ...plain,
      resumedToolMs: resumedToolBudgetMs(1),
    });
    const stageStartedAt = 1_000_000;
    const deadline = toolExecutionDeadlineAt({
      stageDeadline: stageStartedAt + budget.modelMs,
      turnBudget: budget,
    });
    expect(deadline).toBe(stageStartedAt + TOOL_CALL_BUDGET_MS);
    expect(stageStartedAt + budget.modelMs - deadline!).toBe(
      plain.modelTimeoutMs,
    );
  });

  it('leaves tools no time when the turn set none aside', () => {
    // A resume the budget did not see: the job is handed over at once
    // rather than polled into the model's wait.
    const budget = planTurnBudget(plain);
    expect(
      toolExecutionDeadlineAt({ stageDeadline: 5_000_000, turnBudget: budget }),
    ).toBe(5_000_000 - plain.modelTimeoutMs);
  });

  it('gives no bound without a stage deadline or a turn budget', () => {
    expect(toolExecutionDeadlineAt({})).toBeUndefined();
    expect(toolExecutionDeadlineAt({ stageDeadline: 1 })).toBeUndefined();
  });
});
