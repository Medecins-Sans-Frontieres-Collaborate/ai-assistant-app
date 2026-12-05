import { runAnthropicMcpToolLoop } from '@/lib/services/mcp/AnthropicMcpToolLoopService';
import type { McpToolCallResult } from '@/lib/services/mcp/McpClientService';
import { runMcpToolLoop } from '@/lib/services/mcp/McpToolLoopService';
import { POLL_INITIAL_INTERVAL_MS } from '@/lib/services/mcp/pollContinuation';
import {
  ExecutedToolResult,
  MCP_TOOL_CALLS_PER_DAY_LIMIT_KEY,
  TOOL_CALL_BUDGET_MS,
  ToolLoopCoreOptions,
  ToolLoopProviderStrategy,
  WAITING_FOR_TOOL_RESULT_ACTIVITY_KEY,
  runToolLoopCore,
} from '@/lib/services/mcp/toolLoopCore';
import { toModelToolName } from '@/lib/services/mcp/toolNameMapping';
import { clearToolSchemaCache } from '@/lib/services/mcp/toolSchemaCache';

import { parseMetadataFromContent } from '@/lib/utils/app/metadata';

import { McpPendingToolCall } from '@/types/mcp';

import { ResolvedMcpServer } from '@/config/mcpCatalog';
import { StreamEvent, scanStreamEvents } from '@/lib/streamMarkers';
import type Anthropic from '@anthropic-ai/sdk';
import type OpenAI from 'openai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockConnectMcp = vi.hoisted(() => vi.fn());
vi.mock('@/lib/services/mcp/McpClientService', () => ({
  connectMcp: mockConnectMcp,
  isMcpAuthError: vi.fn(() => false),
}));
vi.mock('@/config/mcpConnectorPresets', async (importOriginal) => {
  const { withTestConnectorTemplates } =
    await import('@/__tests__/fixtures/mcp/connectorTemplates');
  return withTestConnectorTemplates(await importOriginal());
});

/**
 * Poll continuation inside the tool loop: a declared start tool, once
 * approved, is followed to its result in the same call. Remote connector
 * calls only ever execute on the approval-resume path; what the first round
 * has to prove is that nothing runs there and that each tool still asks.
 */

/** A user's instance of the invented template's start-and-poll surface. */
const notebookServer: ResolvedMcpServer = {
  id: 'lumenhall-1',
  label: 'Lumenhall notebooks',
  url: 'https://acme.lumenhall-cloud.example/api/mcp/notebooks/n1?view=mcp',
  transport: 'sse',
  auth: { style: 'bearer' },
  trusted: false,
  authToken: 'invented-token',
  templateSurface: { templateKey: 'lumenhall', surfaceKey: 'notebook' },
};
/** The same tools on a server that declares no pair. */
const plainServer: ResolvedMcpServer = {
  ...notebookServer,
  id: 'plain-1',
  label: 'Plain notebooks',
  templateSurface: undefined,
};

const POLL_ARGUMENTS = { run_id: 'run-7', notebook: 'sales' };
const POLL_MODEL_NAME = toModelToolName(notebookServer.id, 'notebook_poll');

function structured(
  structuredContent: Record<string, unknown>,
): McpToolCallResult {
  return {
    text: JSON.stringify(structuredContent),
    isError: false,
    structuredContent,
  };
}
const STARTED = structured({ run: { id: 'run-7', state: 'QUEUED' } });
const RUNNING = structured({ run: { id: 'run-7', state: 'RUNNING' } });
const DONE = structured({
  run: { id: 'run-7', state: 'DONE' },
  rows: [{ region: 'North', total: 12 }],
});

type ToolScript = () => Promise<McpToolCallResult> | McpToolCallResult;

/** A connector shared by every connection the loop opens in one test. */
function fakeConnector(tools: Record<string, ToolScript>) {
  const calls: { name: string; args: unknown }[] = [];
  const connection = {
    listTools: vi.fn(async () =>
      ['notebook_run', 'notebook_poll', 'notebook_cancel'].map((name) => ({
        name,
        inputSchema: { type: 'object' },
      })),
    ),
    getInstructions: () => undefined,
    callTool: vi.fn(async (name: string, args: unknown) => {
      calls.push({ name, args });
      const tool = tools[name];
      if (!tool) throw new Error(`unexpected tool ${name}`);
      return tool();
    }),
    close: vi.fn(async () => {}),
  };
  mockConnectMcp.mockResolvedValue(connection);
  return { calls, names: () => calls.map((call) => call.name) };
}

function pollsOf(...results: McpToolCallResult[]): ToolScript {
  let index = 0;
  return () => results[index++] ?? RUNNING;
}

/** A strategy that records what the model is given and answers in text. */
function recordingStrategy() {
  const fedBack: ExecutedToolResult[] = [];
  const strategy: ToolLoopProviderStrategy<string> = {
    reconstructTranscript: (messages) => messages,
    appendToolResults: (messages, results) => {
      fedBack.push(...results);
      return messages;
    },
    runModelRound: async (_m, _s, _allow, write, started) => {
      started?.();
      write('answer');
      return { finishedWithToolUse: false, calls: [], usage: null };
    },
  };
  return { strategy, fedBack };
}

function pendingCall(
  toolName: string,
  args: Record<string, unknown>,
  serverId: string = notebookServer.id,
): McpPendingToolCall {
  return {
    id: `call_${toolName}`,
    serverId,
    toolName,
    argumentsJson: JSON.stringify(args),
  };
}

const START_CALL = pendingCall('notebook_run', {
  notebook: 'sales',
  query: 'totals by region',
});

function resumeOptions(
  strategy: ToolLoopProviderStrategy<string>,
  pending: McpPendingToolCall[],
  extra?: Partial<ToolLoopCoreOptions<string>>,
): ToolLoopCoreOptions<string> {
  return {
    strategy,
    preparedMessages: ['question'],
    servers: [notebookServer, plainServer],
    loopRound: 1,
    userId: 'user-1',
    usage: { modelId: 'test-model', region: 'EU', onUsage: vi.fn() },
    pendingToolCalls: pending,
    approvalResponses: pending.map((call) => ({
      approval_request_id: call.id,
      approve: true,
    })),
    ...extra,
  };
}

/** Runs a resume to its end, letting every poll wait elapse. */
async function runResume(
  options: ToolLoopCoreOptions<string>,
): Promise<{ text: string; events: StreamEvent[] }> {
  const pending = runToolLoopCore(options);
  await vi.advanceTimersByTimeAsync(TOOL_CALL_BUDGET_MS);
  const text = await (await pending).text();
  return { text, events: scanStreamEvents(text, 0).events };
}

function recordsOf(events: StreamEvent[]) {
  return events.flatMap((event) =>
    event.type === 'tool_call_record' ? [event.payload] : [],
  );
}

describe('poll continuation on the approval-resume path', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearToolSchemaCache();
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('follows an approved start call to the poll that finishes, as one call', async () => {
    const connector = fakeConnector({
      notebook_run: () => STARTED,
      notebook_poll: pollsOf(RUNNING, RUNNING, DONE),
    });
    const { strategy, fedBack } = recordingStrategy();
    const consumeBudget = vi.fn(async () => true);
    const onToolCall = vi.fn();

    const { text, events } = await runResume(
      resumeOptions(strategy, [START_CALL], { consumeBudget, onToolCall }),
    );

    expect(connector.names()).toEqual([
      'notebook_run',
      'notebook_poll',
      'notebook_poll',
      'notebook_poll',
    ]);
    expect(connector.calls[1].args).toEqual(POLL_ARGUMENTS);
    // One result for the one pending call, holding the finished job.
    expect(fedBack).toEqual([
      { call: START_CALL, text: DONE.text, isError: false },
    ]);
    // One record for the user, named after the tool they approved.
    const records = recordsOf(events);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      id: START_CALL.id,
      name: 'notebook_run',
      status: 'completed',
      output: DONE.text,
    });
    expect(events.filter((e) => e.type === 'consent_request')).toHaveLength(0);
    // Counted, and reported, once.
    expect(consumeBudget).toHaveBeenCalledTimes(1);
    expect(consumeBudget).toHaveBeenCalledWith(
      MCP_TOOL_CALLS_PER_DAY_LIMIT_KEY,
    );
    expect(onToolCall).toHaveBeenCalledTimes(1);
    // The loader says what it is waiting for.
    const waiting = events.flatMap((event) =>
      event.type === 'agent_activity' &&
      event.payload.key === WAITING_FOR_TOOL_RESULT_ACTIVITY_KEY
        ? [event.payload.params]
        : [],
    );
    expect(waiting).toHaveLength(3);
    expect(waiting[0]).toEqual({
      tool: 'notebook_run',
      service: 'Lumenhall notebooks',
      seconds: '0',
    });
    expect(text).toContain('answer');
  });

  it('feeds a failed job back as a failed call', async () => {
    const failed = structured({
      run: { id: 'run-7', state: 'FAILED' },
      message: 'Table sales.totals does not exist',
    });
    fakeConnector({
      notebook_run: () => STARTED,
      notebook_poll: pollsOf(RUNNING, failed),
    });
    const { strategy, fedBack } = recordingStrategy();

    const { events } = await runResume(resumeOptions(strategy, [START_CALL]));

    expect(fedBack).toHaveLength(1);
    expect(fedBack[0].isError).toBe(true);
    expect(fedBack[0].text).toContain('Tool failed:');
    expect(fedBack[0].text).toContain('Table sales.totals does not exist');
    expect(recordsOf(events)[0].status).toBe('failed');
  });

  it('returns the handle when the job outlasts the per-call budget, and does not cancel', async () => {
    const connector = fakeConnector({
      notebook_run: () => STARTED,
      notebook_poll: pollsOf(),
      notebook_cancel: () => ({ text: 'cancelled', isError: false }),
    });
    const { strategy, fedBack } = recordingStrategy();

    const { text, events } = await runResume(
      resumeOptions(strategy, [START_CALL]),
    );

    expect(fedBack).toHaveLength(1);
    expect(fedBack[0].isError).toBe(false);
    expect(fedBack[0].text).toContain('still running');
    expect(fedBack[0].text).toContain(
      `call ${POLL_MODEL_NAME} with these arguments: ${JSON.stringify(POLL_ARGUMENTS)}`,
    );
    // The continuation ended itself: the loop's own cut-off never fired.
    expect(text).not.toContain('did not finish within');
    expect(recordsOf(events)[0].status).toBe('completed');
    expect(connector.names()).not.toContain('notebook_cancel');
    expect(connector.names().length).toBeGreaterThan(10);
    // The turn goes on: the model answers with the handle in hand.
    expect(text).toContain('answer');
  });

  describe('under a stage timer shorter than the per-call budget', () => {
    /** The default model timeout: the stage is abandoned at this point. */
    const STAGE_TIMEOUT_MS = 90_000;
    /** What the turn sets aside for the model's first byte. */
    const MODEL_WAIT_MS = 30_000;

    /** Aborts the loop's signal the way the pipeline's stage timer does. */
    function stageTimer(): AbortSignal {
      const abort = new AbortController();
      setTimeout(
        () => abort.abort(new Error('Stage exceeded timeout')),
        STAGE_TIMEOUT_MS,
      );
      return abort.signal;
    }

    /** A poll tool whose job finishes this long after the test starts. */
    function finishesAfter(ms: number): ToolScript {
      const finishedAt = Date.now() + ms;
      return () => (Date.now() >= finishedAt ? DONE : RUNNING);
    }

    it('hands the job over before the timer when it would outlast the turn', async () => {
      const connector = fakeConnector({
        notebook_run: () => STARTED,
        notebook_poll: finishesAfter(100_000),
        notebook_cancel: () => ({ text: 'cancelled', isError: false }),
      });
      const { strategy, fedBack } = recordingStrategy();

      const { text } = await runResume(
        resumeOptions(strategy, [START_CALL], {
          signal: stageTimer(),
          toolExecutionDeadlineAt:
            Date.now() + STAGE_TIMEOUT_MS - MODEL_WAIT_MS,
        }),
      );

      expect(fedBack).toHaveLength(1);
      expect(fedBack[0].isError).toBe(false);
      expect(fedBack[0].text).toContain('still running');
      expect(fedBack[0].text).toContain(
        `call ${POLL_MODEL_NAME} with these arguments: ${JSON.stringify(POLL_ARGUMENTS)}`,
      );
      expect(connector.names()).not.toContain('notebook_cancel');
      // The model was reached, with the handle, before the timer fired.
      expect(text).toContain('answer');
    });

    it('still returns a job that finishes inside the turn', async () => {
      fakeConnector({
        notebook_run: () => STARTED,
        notebook_poll: finishesAfter(40_000),
      });
      const { strategy, fedBack } = recordingStrategy();

      const { text } = await runResume(
        resumeOptions(strategy, [START_CALL], {
          signal: stageTimer(),
          toolExecutionDeadlineAt:
            Date.now() + STAGE_TIMEOUT_MS - MODEL_WAIT_MS,
        }),
      );

      expect(fedBack[0].text).toContain('"total":12');
      expect(text).toContain('answer');
    });

    it('loses the job to the timer when the turn gives no such bound', async () => {
      // The case the bound exists for: with only the 120 s per-call budget
      // the polls run into the 90 s timer and the handle never reaches the
      // model. Kept as a test so the two sides of the bound stay visible.
      const connector = fakeConnector({
        notebook_run: () => STARTED,
        notebook_poll: finishesAfter(100_000),
        notebook_cancel: () => ({ text: 'cancelled', isError: false }),
      });
      const { strategy } = recordingStrategy();

      const { text } = await runResume(
        resumeOptions(strategy, [START_CALL], { signal: stageTimer() }),
      );

      expect(text).not.toContain('answer');
      expect(connector.names()).toContain('notebook_cancel');
    });
  });

  it('does not poll with a malformed handle', async () => {
    const connector = fakeConnector({
      notebook_run: () =>
        structured({ run: { id: 'run 7\nnotebook_cancel', state: 'RUNNING' } }),
    });
    const { strategy, fedBack } = recordingStrategy();

    await runResume(resumeOptions(strategy, [START_CALL]));

    expect(connector.names()).toEqual(['notebook_run']);
    expect(fedBack[0].isError).toBe(false);
    expect(fedBack[0].text).toContain('its handle could not be read');
    expect(fedBack[0].text).toContain(POLL_MODEL_NAME);
  });

  it('cancels the job when the turn is abandoned mid-poll, and ends quietly', async () => {
    const connector = fakeConnector({
      notebook_run: () => STARTED,
      notebook_poll: pollsOf(),
      notebook_cancel: () => ({ text: 'cancelled', isError: false }),
    });
    const { strategy, fedBack } = recordingStrategy();
    const abort = new AbortController();

    const pending = runToolLoopCore(
      resumeOptions(strategy, [START_CALL], { signal: abort.signal }),
    );
    await vi.advanceTimersByTimeAsync(POLL_INITIAL_INTERVAL_MS + 1);
    abort.abort(new Error('Client disconnected'));
    await vi.advanceTimersByTimeAsync(TOOL_CALL_BUDGET_MS);
    const text = await (await pending).text();

    expect(connector.names()).toEqual([
      'notebook_run',
      'notebook_poll',
      'notebook_cancel',
    ]);
    expect(connector.calls[2].args).toEqual(POLL_ARGUMENTS);
    // No model round for a turn nobody is reading.
    expect(text).not.toContain('answer');
    expect(parseMetadataFromContent(text).streamError).toBeUndefined();
    expect(fedBack.map((result) => result.isError)).toEqual([true]);
  });

  it('runs an approved poll tool called by the model exactly once, with its own arguments', async () => {
    const connector = fakeConnector({ notebook_poll: pollsOf(RUNNING) });
    const { strategy, fedBack } = recordingStrategy();
    const direct = pendingCall('notebook_poll', {
      run_id: 'run-9',
      notebook: 'hr',
    });

    await runResume(resumeOptions(strategy, [direct]));

    expect(connector.calls).toEqual([
      { name: 'notebook_poll', args: { run_id: 'run-9', notebook: 'hr' } },
    ]);
    expect(fedBack).toEqual([
      { call: direct, text: RUNNING.text, isError: false },
    ]);
  });

  it('does not follow the same tool name on a server without the declaration', async () => {
    const connector = fakeConnector({ notebook_run: () => STARTED });
    const { strategy, fedBack } = recordingStrategy();

    await runResume(
      resumeOptions(strategy, [
        pendingCall('notebook_run', { notebook: 'sales' }, plainServer.id),
      ]),
    );

    expect(connector.names()).toEqual(['notebook_run']);
    expect(fedBack[0].text).toBe(STARTED.text);
  });

  it('runs nothing for a denied start call', async () => {
    const connector = fakeConnector({ notebook_run: () => STARTED });
    const { strategy, fedBack } = recordingStrategy();
    const consumeBudget = vi.fn(async () => true);

    await runResume(
      resumeOptions(strategy, [START_CALL], {
        consumeBudget,
        approvalResponses: [
          { approval_request_id: START_CALL.id, approve: false },
        ],
      }),
    );

    expect(connector.calls).toEqual([]);
    expect(consumeBudget).not.toHaveBeenCalled();
    expect(fedBack[0].text).toBe('The user declined this tool call.');
  });
});

describe('poll continuation on the first round', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearToolSchemaCache();
    vi.stubEnv('AUTH_SECRET', 'test-secret');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  /** A first round in which the model asks for the given tools. */
  async function firstRound(toolNames: string[]): Promise<StreamEvent[]> {
    const strategy: ToolLoopProviderStrategy<string> = {
      reconstructTranscript: (messages) => messages,
      appendToolResults: (messages) => messages,
      runModelRound: async (_m, _s, _allow, _write, started) => {
        started?.();
        return {
          finishedWithToolUse: true,
          calls: toolNames.map((name) => ({
            id: `call_${name}`,
            name: toModelToolName(notebookServer.id, name),
            argumentsJson: JSON.stringify({ notebook: 'sales', run_id: 'r' }),
          })),
          usage: null,
        };
      },
    };
    const response = await runToolLoopCore({
      strategy,
      preparedMessages: ['question'],
      servers: [notebookServer],
      loopRound: 0,
      userId: 'user-1',
      usage: { modelId: 'test-model', region: 'EU', onUsage: vi.fn() },
      consumeBudget: vi.fn(async () => true),
    });
    return scanStreamEvents(await response.text(), 0).events;
  }

  it('asks once for a declared start tool and runs nothing before approval', async () => {
    const connector = fakeConnector({ notebook_run: () => STARTED });

    const events = await firstRound(['notebook_run']);

    const consent = events.filter((e) => e.type === 'consent_request');
    expect(consent).toHaveLength(1);
    expect(consent[0].payload).toMatchObject({
      approval_request_id: 'call_notebook_run',
      tool_name: 'notebook_run',
    });
    expect(connector.calls).toEqual([]);
    expect(recordsOf(events)).toEqual([]);
  });

  it('still asks for the poll and cancel tools when the model calls them directly', async () => {
    const connector = fakeConnector({});

    const events = await firstRound(['notebook_poll', 'notebook_cancel']);

    const consent = events.filter((e) => e.type === 'consent_request');
    expect(consent.map((e) => e.payload.approval_request_id)).toEqual([
      'call_notebook_poll',
      'call_notebook_cancel',
    ]);
    expect(connector.calls).toEqual([]);
  });
});

describe('poll continuation through both provider loops', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearToolSchemaCache();
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const approvals = [{ approval_request_id: START_CALL.id, approve: true }];

  it('OpenAI loop: the model receives the finished job as the one tool result', async () => {
    const connector = fakeConnector({
      notebook_run: () => STARTED,
      notebook_poll: pollsOf(RUNNING, RUNNING, DONE),
    });
    type Chunk = OpenAI.Chat.Completions.ChatCompletionChunk;
    const chunks = [
      { choices: [{ index: 0, delta: { content: 'Twelve.' } }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
    ] as Chunk[];
    const handler = {
      executeRequest: vi.fn(async () => ({
        async *[Symbol.asyncIterator]() {
          for (const chunk of chunks) yield chunk;
        },
      })),
    };

    const pending = runMcpToolLoop({
      handler: handler as never,
      preparedMessages: [{ role: 'user', content: 'totals by region?' }],
      buildParams: (messages) => ({
        model: 'gpt-test',
        messages,
        stream: true,
      }),
      servers: [notebookServer],
      loopRound: 1,
      userId: 'user-1',
      usage: { modelId: 'gpt-test', region: null, onUsage: vi.fn() },
      pendingToolCalls: [START_CALL],
      approvalResponses: approvals,
    });
    await vi.advanceTimersByTimeAsync(TOOL_CALL_BUDGET_MS);
    const text = await (await pending).text();

    expect(connector.names()).toEqual([
      'notebook_run',
      'notebook_poll',
      'notebook_poll',
      'notebook_poll',
    ]);
    const sent = (
      handler.executeRequest.mock.calls as unknown as [
        OpenAI.Chat.Completions.ChatCompletionCreateParamsStreaming,
      ][]
    )[0][0];
    const toolMessages = sent.messages.filter((m) => m.role === 'tool');
    expect(toolMessages).toEqual([
      { role: 'tool', tool_call_id: START_CALL.id, content: DONE.text },
    ]);
    expect(text).toContain('Twelve.');
  });

  it('Anthropic loop: the model receives the finished job as the one tool result', async () => {
    const connector = fakeConnector({
      notebook_run: () => STARTED,
      notebook_poll: pollsOf(RUNNING, RUNNING, DONE),
    });
    const events = [
      {
        type: 'message_start',
        message: { usage: { input_tokens: 5, output_tokens: 0 } },
      },
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: 'Twelve.' },
      },
      {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn' },
        usage: { output_tokens: 2 },
      },
    ] as unknown as Anthropic.RawMessageStreamEvent[];
    const handler = {
      executeStreamingRequest: vi.fn(async () => ({
        async *[Symbol.asyncIterator]() {
          for (const event of events) yield event;
        },
      })),
    };

    const pending = runAnthropicMcpToolLoop({
      handler: handler as never,
      preparedMessages: [{ role: 'user', content: 'totals by region?' }],
      buildParams: (messages) => ({
        model: 'claude-test',
        messages,
        max_tokens: 100,
        stream: true,
      }),
      servers: [notebookServer],
      loopRound: 1,
      userId: 'user-1',
      usage: { modelId: 'claude-test', region: null, onUsage: vi.fn() },
      pendingToolCalls: [START_CALL],
      approvalResponses: approvals,
    });
    await vi.advanceTimersByTimeAsync(TOOL_CALL_BUDGET_MS);
    const text = await (await pending).text();

    expect(connector.names()).toEqual([
      'notebook_run',
      'notebook_poll',
      'notebook_poll',
      'notebook_poll',
    ]);
    const sent = (
      handler.executeStreamingRequest.mock.calls as unknown as [
        Anthropic.MessageCreateParamsStreaming,
      ][]
    )[0][0];
    const toolResults = sent.messages.flatMap((message) =>
      Array.isArray(message.content)
        ? message.content.filter((block) => block.type === 'tool_result')
        : [],
    );
    expect(toolResults).toHaveLength(1);
    expect(toolResults[0]).toMatchObject({ tool_use_id: START_CALL.id });
    expect(JSON.stringify(toolResults[0])).toContain('North');
    expect(text).toContain('Twelve.');
  });
});
