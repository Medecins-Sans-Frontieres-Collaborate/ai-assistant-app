import type { McpToolCallResult } from '@/lib/services/mcp/McpClientService';
import { POLL_INITIAL_INTERVAL_MS } from '@/lib/services/mcp/pollContinuation';
import {
  ExecutedToolResult,
  MCP_TOOL_CALLS_PER_DAY_LIMIT_KEY,
  TOOL_CALL_BUDGET_MS,
  ToolLoopCoreOptions,
  ToolLoopProviderStrategy,
  runToolLoopCore,
} from '@/lib/services/mcp/toolLoopCore';
import { toModelToolName } from '@/lib/services/mcp/toolNameMapping';
import { clearToolSchemaCache } from '@/lib/services/mcp/toolSchemaCache';

import { isHttpsPublicShapedUrl } from '@/lib/utils/server/net/publicUrlGuard';

import { McpPendingToolCall } from '@/types/mcp';

import { ResolvedMcpServer, resolveMcpServers } from '@/config/mcpCatalog';
import { StreamEvent, scanStreamEvents } from '@/lib/streamMarkers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockConnectMcp = vi.hoisted(() => vi.fn());
vi.mock('@/lib/services/mcp/McpClientService', () => ({
  connectMcp: mockConnectMcp,
  isMcpAuthError: vi.fn(() => false),
}));

/**
 * The start-and-poll pairs the SHIPPED Databricks template declares, driven
 * through the tool loop against a fake connector. The connector's results
 * follow the shapes in the vendor's public documentation ("Genie One MCP
 * server", "Databricks SQL MCP server"); every id and value is invented.
 * Nothing here talks to a workspace, so this proves the declaration and the
 * loop agree with the documented shape, not that the shape is what a real
 * workspace sends.
 */

const WORKSPACE_FIELDS = {
  'workspace-host': 'adb-1234567890123456.7.azuredatabricks.net',
  'workspace-id': '1234567890123456',
};

/** A user's instance, resolved exactly as a chat request resolves it. */
function resolveInstance(id: string, surface: string): ResolvedMcpServer {
  const [server] = resolveMcpServers(
    [
      {
        id,
        name: `Databricks ${surface}`,
        template: { key: 'databricks', surface, fields: WORKSPACE_FIELDS },
        authToken: 'invented-token-value',
      },
    ],
    { allowCustom: true, isAllowedCustomUrl: isHttpsPublicShapedUrl },
  );
  if (!server) throw new Error(`the ${surface} instance did not resolve`);
  return server;
}

const genieServer = resolveInstance('dbx-genie', 'genie');
const sqlServer = resolveInstance('dbx-sql', 'sql');

/** Genie: text for people plus structuredContent, as the page's example reads. */
function genieResult(
  structuredContent: Record<string, unknown>,
  text: string,
): McpToolCallResult {
  return { text, isError: false, structuredContent };
}
/** SQL: "Each tool returns JSON text that includes statement_id and status.state". */
function sqlResult(body: Record<string, unknown>): McpToolCallResult {
  return { text: JSON.stringify(body), isError: false };
}

const GENIE_IDS = {
  conversation_id: '01f0c0ffee0011ee8a7b5d2f9c3e4a10',
  response_id: '01f0c0ffee0022ee9b8c6e3fad4f5b21',
};
const GENIE_STARTED = genieResult(
  { ...GENIE_IDS, status: 'in_progress' },
  'Genie is working on your question.',
);
const GENIE_WORKING = genieResult(
  {
    ...GENIE_IDS,
    status: 'in_progress',
    progress_steps: ['Searching tables', 'Writing SQL'],
  },
  'Genie is writing SQL.',
);
const GENIE_ANSWER =
  'Total sales last month were 1,284,300 across 4 regions.\n<!-- Tool-call IDs: pub_7c1e_output -->';
const GENIE_COMPLETED = genieResult(
  {
    ...GENIE_IDS,
    status: 'completed',
    final_answer: 'Total sales last month were 1,284,300 across 4 regions.',
    query_items: [{ item_id: 'pub_7c1e_output' }],
  },
  GENIE_ANSWER,
);

const STATEMENT_ID = '01f0beef-1a2b-3c4d-5e6f-708192a3b4c5';
const SQL_PENDING = sqlResult({
  statement_id: STATEMENT_ID,
  status: { state: 'PENDING' },
});
const SQL_RUNNING = sqlResult({
  statement_id: STATEMENT_ID,
  status: { state: 'RUNNING' },
});
const SQL_SUCCEEDED = sqlResult({
  statement_id: STATEMENT_ID,
  status: { state: 'SUCCEEDED' },
  result: { data_typed_array: [{ values: [{ str: '1' }] }] },
});

type ToolScript = () => McpToolCallResult;

function fakeConnector(tools: Record<string, ToolScript>) {
  const calls: { name: string; args: unknown }[] = [];
  mockConnectMcp.mockResolvedValue({
    listTools: vi.fn(async () =>
      Object.keys(tools).map((name) => ({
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
  });
  return { calls, names: () => calls.map((call) => call.name) };
}

/** Returns the scripted results in order, then repeats the last one. */
function inTurn(...results: McpToolCallResult[]): ToolScript {
  let index = 0;
  return () => results[Math.min(index++, results.length - 1)];
}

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
  server: ResolvedMcpServer,
  toolName: string,
  args: Record<string, unknown>,
): McpPendingToolCall {
  return {
    id: `call_${toolName}`,
    serverId: server.id,
    toolName,
    argumentsJson: JSON.stringify(args),
  };
}

function resumeOptions(
  strategy: ToolLoopProviderStrategy<string>,
  pending: McpPendingToolCall[],
  extra?: Partial<ToolLoopCoreOptions<string>>,
): ToolLoopCoreOptions<string> {
  return {
    strategy,
    preparedMessages: ['question'],
    servers: [genieServer, sqlServer],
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

const ASK = pendingCall(genieServer, 'genie_ask', {
  question: 'What were total sales last month?',
});
const QUERY =
  'SELECT region, SUM(total) AS total\nFROM sales.orders\nGROUP BY region';

describe('the Databricks start-and-poll pairs in the tool loop', () => {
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

  it('resolves both instances with the template surface the loop reads', () => {
    expect(genieServer.templateSurface).toEqual({
      templateKey: 'databricks',
      surfaceKey: 'genie',
    });
    expect(sqlServer.templateSurface?.surfaceKey).toBe('sql');
  });

  it('follows one approved genie_ask to the completed answer, as one call', async () => {
    const connector = fakeConnector({
      genie_ask: () => GENIE_STARTED,
      genie_poll_response: inTurn(
        GENIE_WORKING,
        GENIE_WORKING,
        GENIE_COMPLETED,
      ),
      genie_cancel_response: () => ({ text: 'cancelled', isError: false }),
    });
    const { strategy, fedBack } = recordingStrategy();
    const consumeBudget = vi.fn(async () => true);

    const { events } = await runResume(
      resumeOptions(strategy, [ASK], { consumeBudget }),
    );

    expect(connector.names()).toEqual([
      'genie_ask',
      'genie_poll_response',
      'genie_poll_response',
      'genie_poll_response',
    ]);
    // Both handles, read from structuredContent, and nothing else.
    for (const poll of connector.calls.slice(1)) {
      expect(poll.args).toEqual(GENIE_IDS);
    }
    expect(fedBack).toEqual([
      { call: ASK, text: GENIE_ANSWER, isError: false },
    ]);
    const records = recordsOf(events);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      id: ASK.id,
      name: 'genie_ask',
      status: 'completed',
    });
    // One approval already given, no further card, one call on the day's count.
    expect(events.filter((e) => e.type === 'consent_request')).toHaveLength(0);
    expect(consumeBudget).toHaveBeenCalledTimes(1);
    expect(consumeBudget).toHaveBeenCalledWith(
      MCP_TOOL_CALLS_PER_DAY_LIMIT_KEY,
    );
  });

  it('returns an incomplete Genie answer as it is, not as a failure', async () => {
    const incomplete = genieResult(
      { ...GENIE_IDS, status: 'incomplete', final_answer: 'Partial: 3 of 4.' },
      'Partial: 3 of 4 regions answered.',
    );
    fakeConnector({
      genie_ask: () => GENIE_STARTED,
      genie_poll_response: inTurn(GENIE_WORKING, incomplete),
    });
    const { strategy, fedBack } = recordingStrategy();

    await runResume(resumeOptions(strategy, [ASK]));

    expect(fedBack).toEqual([
      { call: ASK, text: 'Partial: 3 of 4 regions answered.', isError: false },
    ]);
  });

  it('feeds a failed Genie response back as a failed call', async () => {
    fakeConnector({
      genie_ask: () => GENIE_STARTED,
      genie_poll_response: inTurn(
        genieResult(
          { ...GENIE_IDS, status: 'failed' },
          'Genie could not answer: no table matches "sales".',
        ),
      ),
    });
    const { strategy, fedBack } = recordingStrategy();

    const { events } = await runResume(resumeOptions(strategy, [ASK]));

    expect(fedBack[0].isError).toBe(true);
    expect(fedBack[0].text).toContain('no table matches');
    expect(recordsOf(events)[0].status).toBe('failed');
  });

  it('asks Genie to cancel, with both handles, when the turn is abandoned', async () => {
    const connector = fakeConnector({
      genie_ask: () => GENIE_STARTED,
      genie_poll_response: inTurn(GENIE_WORKING),
      genie_cancel_response: () => ({ text: 'cancelled', isError: false }),
    });
    const { strategy } = recordingStrategy();
    const abort = new AbortController();

    const pending = runToolLoopCore(
      resumeOptions(strategy, [ASK], { signal: abort.signal }),
    );
    await vi.advanceTimersByTimeAsync(POLL_INITIAL_INTERVAL_MS + 1);
    abort.abort(new Error('Client disconnected'));
    await vi.advanceTimersByTimeAsync(TOOL_CALL_BUDGET_MS);
    await (await pending).text();

    expect(connector.calls.at(-1)).toEqual({
      name: 'genie_cancel_response',
      args: GENIE_IDS,
    });
  });

  it('hands back the poll tool and both handles when Genie outlasts the budget', async () => {
    const connector = fakeConnector({
      genie_ask: () => GENIE_STARTED,
      genie_poll_response: inTurn(GENIE_WORKING),
      genie_cancel_response: () => ({ text: 'cancelled', isError: false }),
    });
    const { strategy, fedBack } = recordingStrategy();

    await runResume(resumeOptions(strategy, [ASK]));

    expect(fedBack[0].isError).toBe(false);
    expect(fedBack[0].text).toContain(
      `call ${toModelToolName(genieServer.id, 'genie_poll_response')} with these arguments: ${JSON.stringify(GENIE_IDS)}`,
    );
    expect(connector.names()).not.toContain('genie_cancel_response');
  });

  it.each(['execute_sql', 'execute_sql_read_only'])(
    'follows %s through PENDING and RUNNING to the rows, reading JSON text',
    async (startTool) => {
      const connector = fakeConnector({
        [startTool]: () => SQL_PENDING,
        poll_sql_result: inTurn(SQL_PENDING, SQL_RUNNING, SQL_SUCCEEDED),
      });
      const { strategy, fedBack } = recordingStrategy();
      const call = pendingCall(sqlServer, startTool, { query: QUERY });

      await runResume(resumeOptions(strategy, [call]));

      expect(connector.calls).toEqual([
        { name: startTool, args: { query: QUERY } },
        { name: 'poll_sql_result', args: { statement_id: STATEMENT_ID } },
        { name: 'poll_sql_result', args: { statement_id: STATEMENT_ID } },
        { name: 'poll_sql_result', args: { statement_id: STATEMENT_ID } },
      ]);
      expect(fedBack).toEqual([
        { call, text: SQL_SUCCEEDED.text, isError: false },
      ]);
    },
  );

  it('does not poll a statement that finished in the start call', async () => {
    const connector = fakeConnector({
      execute_sql: () => SQL_SUCCEEDED,
      poll_sql_result: () => SQL_SUCCEEDED,
    });
    const { strategy, fedBack } = recordingStrategy();
    const call = pendingCall(sqlServer, 'execute_sql', { query: 'SELECT 1' });

    await runResume(resumeOptions(strategy, [call]));

    expect(connector.names()).toEqual(['execute_sql']);
    expect(fedBack[0].text).toBe(SQL_SUCCEEDED.text);
  });

  it.each(['FAILED', 'CANCELED'])(
    'feeds a statement that ends %s back as a failed call',
    async (state) => {
      fakeConnector({
        execute_sql: () => SQL_PENDING,
        poll_sql_result: inTurn(
          sqlResult({
            statement_id: STATEMENT_ID,
            status: {
              state,
              error: { message: 'TABLE_OR_VIEW_NOT_FOUND: sales.orders' },
            },
          }),
        ),
      });
      const { strategy, fedBack } = recordingStrategy();
      const call = pendingCall(sqlServer, 'execute_sql', { query: QUERY });

      const { events } = await runResume(resumeOptions(strategy, [call]));

      expect(fedBack[0].isError).toBe(true);
      expect(fedBack[0].text).toContain('TABLE_OR_VIEW_NOT_FOUND');
      expect(recordsOf(events)[0].status).toBe('failed');
    },
  );

  it('runs poll_sql_result once when the model calls it itself', async () => {
    const connector = fakeConnector({ poll_sql_result: () => SQL_RUNNING });
    const { strategy, fedBack } = recordingStrategy();
    const direct = pendingCall(sqlServer, 'poll_sql_result', {
      statement_id: STATEMENT_ID,
    });

    await runResume(resumeOptions(strategy, [direct]));

    expect(connector.names()).toEqual(['poll_sql_result']);
    expect(fedBack[0].text).toBe(SQL_RUNNING.text);
  });
});
