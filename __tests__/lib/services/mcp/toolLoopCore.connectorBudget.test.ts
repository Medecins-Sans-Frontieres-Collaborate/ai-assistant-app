import { policy } from '@/__tests__/lib/services/limits/policyFixtures';
import type { ChatContext } from '@/lib/services/chat/pipeline/ChatContext';
import { reserveToolBudget } from '@/lib/services/limits/toolBudget';
import type { CounterRequest } from '@/lib/services/limits/usageStore';
import type { BuiltinExecutor } from '@/lib/services/mcp/builtinExecutor';
import {
  CONNECTOR_BUDGET_MESSAGE,
  ExecutedToolResult,
  MCP_TOOL_CALLS_PER_DAY_LIMIT_KEY,
  ToolLoopCoreOptions,
  ToolLoopProviderStrategy,
  runToolLoopCore,
} from '@/lib/services/mcp/toolLoopCore';
import { clearToolSchemaCache } from '@/lib/services/mcp/toolSchemaCache';

import { McpPendingToolCall, McpPlan } from '@/types/mcp';

import { getLimitDefinition } from '@/config/limits';
import { ResolvedMcpServer } from '@/config/mcpCatalog';
import { scanStreamEvents } from '@/lib/streamMarkers';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockConnectMcp = vi.hoisted(() => vi.fn());
vi.mock('@/lib/services/mcp/McpClientService', () => ({
  connectMcp: mockConnectMcp,
  isMcpAuthError: vi.fn(() => false),
}));

/** Units used so far today, per counter cell: a stand-in for the usage blob. */
const usedByCell = vi.hoisted(() => new Map<string, number>());
const reservedLimits = vi.hoisted(() => [] as number[]);
vi.mock('@/lib/services/limits/usageStore', () => ({
  reserve: vi.fn(
    async (_subject: string, _kind: string, counters: CounterRequest[]) => {
      for (const counter of counters) {
        reservedLimits.push(counter.limit);
        const used = usedByCell.get(counter.cell) ?? 0;
        if (used + counter.cost > counter.limit) {
          return {
            allowed: false,
            denial: { limitKey: counter.limitKey, limit: counter.limit, used },
          };
        }
      }
      for (const counter of counters) {
        usedByCell.set(
          counter.cell,
          (usedByCell.get(counter.cell) ?? 0) + counter.cost,
        );
      }
      return { allowed: true, debited: counters };
    },
  ),
  release: vi.fn(
    async (_subject: string, _kind: string, counters: CounterRequest[]) => {
      for (const counter of counters) {
        usedByCell.set(
          counter.cell,
          (usedByCell.get(counter.cell) ?? 0) - counter.cost,
        );
      }
    },
  ),
}));

/**
 * The daily connector tool-call limit, enforced in the tool loop where
 * remote connector calls are executed. The hook is the real
 * reserveToolBudget over a policy (what StandardChatHandler binds); only
 * the usage blob is replaced.
 */

const server: ResolvedMcpServer = {
  id: 'lumenhall',
  label: 'Lumenhall',
  url: 'https://acme.lumenhall-cloud.example/api/mcp/search',
  transport: 'streamable-http',
  auth: { style: 'bearer' },
  trusted: true,
  authToken: 'invented-token',
};

function connect(): { callTool: ReturnType<typeof vi.fn> } {
  const connection = {
    listTools: vi.fn(async () => [
      { name: 'search_notes', inputSchema: { type: 'object' } },
    ]),
    getInstructions: () => undefined,
    callTool: vi.fn(async () => ({ text: '3 notes', isError: false })),
    close: vi.fn(async () => {}),
  };
  mockConnectMcp.mockResolvedValue(connection);
  return connection;
}

/** A budget hook bound to a policy that allows `limit` calls a day. */
function budgetOf(limit: number | 'catalog default') {
  const context = {
    limits: {
      policy: policy(
        limit === 'catalog default'
          ? []
          : [{ limitKey: MCP_TOOL_CALLS_PER_DAY_LIMIT_KEY, value: limit }],
        [],
        { mode: 'enforce' },
      ),
      principal: {
        userId: 'oid-1',
        mail: 'ada@example.org',
        domain: 'example.org',
        attributes: [],
        groupIds: [],
      },
      ceilings: {},
      blockedModelIds: [],
    },
  } as unknown as ChatContext;
  return vi.fn((limitKey: string) => reserveToolBudget(context, limitKey));
}

function calls(count: number): McpPendingToolCall[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `call_${index + 1}`,
    serverId: server.id,
    toolName: 'search_notes',
    argumentsJson: JSON.stringify({ query: `q${index + 1}` }),
  }));
}

async function resume(
  pending: McpPendingToolCall[],
  extra: Partial<ToolLoopCoreOptions<string>>,
) {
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
  const response = await runToolLoopCore({
    strategy,
    preparedMessages: ['question'],
    servers: [server],
    loopRound: 1,
    userId: 'user-1',
    usage: { modelId: 'test-model', region: 'EU', onUsage: vi.fn() },
    pendingToolCalls: pending,
    approvalResponses: pending.map((call) => ({
      approval_request_id: call.id,
      approve: true,
    })),
    ...extra,
  });
  const text = await response.text();
  return { text, fedBack, events: scanStreamEvents(text, 0).events };
}

const used = (): number =>
  usedByCell.get(MCP_TOOL_CALLS_PER_DAY_LIMIT_KEY) ?? 0;

describe('daily connector tool-call limit', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearToolSchemaCache();
    usedByCell.clear();
    reservedLimits.length = 0;
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  it('is declared as a daily counter that is unlimited until an admin sets a figure', () => {
    const def = getLimitDefinition(MCP_TOOL_CALLS_PER_DAY_LIMIT_KEY)!;
    expect(def).toMatchObject({
      kind: 'counter',
      window: 'day',
      unit: 'calls',
    });
    // The key meters connectors people already use, so it must not cap them
    // by itself.
    expect(def.defaultValue).toBeNull();
  });

  it('counts each approved call while under the limit', async () => {
    const connection = connect();
    const { fedBack } = await resume(calls(2), { consumeBudget: budgetOf(3) });

    expect(connection.callTool).toHaveBeenCalledTimes(2);
    expect(fedBack.map((result) => result.text)).toEqual([
      '3 notes',
      '3 notes',
    ]);
    expect(used()).toBe(2);
  });

  it('allows the call that reaches the limit exactly', async () => {
    const connection = connect();
    const { fedBack } = await resume(calls(2), { consumeBudget: budgetOf(2) });

    expect(connection.callTool).toHaveBeenCalledTimes(2);
    expect(fedBack.every((result) => !result.isError)).toBe(true);
    expect(used()).toBe(2);
  });

  it('refuses the call over the limit with a message that names no internals', async () => {
    const connection = connect();
    const onToolCall = vi.fn();
    const { text, fedBack, events } = await resume(calls(3), {
      consumeBudget: budgetOf(2),
      onToolCall,
    });

    expect(connection.callTool).toHaveBeenCalledTimes(2);
    expect(fedBack.map((result) => result.isError)).toEqual([
      false,
      false,
      true,
    ]);
    expect(fedBack[2].text).toBe(`Tool failed: ${CONNECTOR_BUDGET_MESSAGE}`);
    expect(CONNECTOR_BUDGET_MESSAGE).not.toContain('feature.');
    expect(CONNECTOR_BUDGET_MESSAGE).not.toMatch(/\d/);
    // The refused call is shown as failed, is not telemetry for an executed
    // call, and the chat itself goes on.
    const records = events.flatMap((event) =>
      event.type === 'tool_call_record' ? [event.payload] : [],
    );
    // Records arrive as calls end, so they are matched by id, not position.
    expect(
      Object.fromEntries(records.map((record) => [record.id, record.status])),
    ).toEqual({
      call_1: 'completed',
      call_2: 'completed',
      call_3: 'failed',
    });
    expect(onToolCall).toHaveBeenCalledTimes(2);
    expect(text).toContain('answer');
    expect(used()).toBe(2);
  });

  it('does not ask the model to retry a call the budget refused', async () => {
    connect();
    usedByCell.set(MCP_TOOL_CALLS_PER_DAY_LIMIT_KEY, 1);
    const plan: McpPlan = {
      steps: [{ description: 'Search', tools: ['search_notes'] }],
      currentStep: 0,
    };
    const { fedBack } = await resume(calls(1), {
      consumeBudget: budgetOf(1),
      existingPlan: plan,
    });

    expect(fedBack[0].text).toBe(`Tool failed: ${CONNECTOR_BUDGET_MESSAGE}`);
    expect(plan.steps[0].retried).not.toBe(true);
  });

  it('does ask for a retry when a call under the limit fails, so the case above is the budget', async () => {
    const connection = connect();
    connection.callTool.mockResolvedValue({ text: 'no access', isError: true });
    const plan: McpPlan = {
      steps: [{ description: 'Search', tools: ['search_notes'] }],
      currentStep: 0,
    };
    await resume(calls(1), { consumeBudget: budgetOf(1), existingPlan: plan });

    expect(plan.steps[0].retried).toBe(true);
  });

  it('charges nothing for denied and unanswered calls', async () => {
    const connection = connect();
    const consumeBudget = budgetOf(5);
    const pending = calls(3);
    await resume(pending, {
      consumeBudget,
      approvalResponses: [
        { approval_request_id: 'call_1', approve: false },
        { approval_request_id: 'call_2', approve: true },
        // call_3 has no answer and is auto-denied.
      ],
    });

    expect(connection.callTool).toHaveBeenCalledTimes(1);
    expect(consumeBudget).toHaveBeenCalledTimes(1);
    expect(used()).toBe(1);
  });

  it('charges nothing for calls that never reach a connector', async () => {
    connect();
    const consumeBudget = budgetOf(5);
    const [unparseable, unknownServer, aborted] = calls(3);
    await resume(
      [
        { ...unparseable, argumentsJson: '{not json' },
        { ...unknownServer, serverId: 'removed-connector' },
      ],
      { consumeBudget },
    );
    expect(consumeBudget).not.toHaveBeenCalled();

    // An unreachable connector: the unit is reserved before the
    // connection is tried, and given back when it fails.
    mockConnectMcp.mockRejectedValue(
      new Error('MCP server "Lumenhall" unreachable (connection error)'),
    );
    const { fedBack } = await resume([aborted], { consumeBudget });
    expect(fedBack[0].text).toContain('unreachable');
    expect(consumeBudget).toHaveBeenCalledTimes(1);
    expect(used()).toBe(0);
  });

  it('does not contact the connector for the call of a person at the limit', async () => {
    // The loop also connects once to list the tools for the model's next
    // round; that connection is the baseline, measured under the limit.
    connect();
    await resume(calls(1), { consumeBudget: budgetOf(5) });
    const connectionsWhenAllowed = mockConnectMcp.mock.calls.length;
    expect(connectionsWhenAllowed).toBeGreaterThan(0);

    vi.clearAllMocks();
    clearToolSchemaCache();
    const connection = connect();
    usedByCell.set(MCP_TOOL_CALLS_PER_DAY_LIMIT_KEY, 2);
    const { fedBack } = await resume(calls(1), { consumeBudget: budgetOf(2) });

    expect(fedBack[0].text).toBe(`Tool failed: ${CONNECTOR_BUDGET_MESSAGE}`);
    expect(connection.callTool).not.toHaveBeenCalled();
    expect(mockConnectMcp.mock.calls.length).toBe(connectionsWhenAllowed - 1);
    expect(used()).toBe(2);
  });

  it('keeps the unit for a call that was sent and then failed in transit', async () => {
    const connection = connect();
    connection.callTool.mockRejectedValue(new Error('socket hang up'));

    const { fedBack } = await resume(calls(1), { consumeBudget: budgetOf(5) });

    // The connector may have run it: charged, never refunded.
    expect(fedBack[0].isError).toBe(true);
    expect(used()).toBe(1);
  });

  it('keeps the plain boolean contract: no refund is attempted without a reservation', async () => {
    mockConnectMcp.mockRejectedValue(new Error('unreachable'));
    const consumeBudget = vi.fn(async () => true);

    const { fedBack } = await resume(calls(1), { consumeBudget });

    expect(fedBack[0].isError).toBe(true);
    expect(consumeBudget).toHaveBeenCalledTimes(1);
  });

  it('does not charge builtin tools, which meter themselves', async () => {
    const consumeBudget = budgetOf(5);
    const executor: BuiltinExecutor = {
      instructions: '',
      listTools: async () => [
        { name: 'calendar_list', inputSchema: { type: 'object' } },
      ],
      callTool: vi.fn(async () => ({ resultText: 'ok', isError: false })),
    };
    const builtin = {
      id: 'builtin-x',
      label: 'Builtin',
      url: '',
      provenance: 'builtin',
      auth: { style: 'none' },
    } as unknown as ResolvedMcpServer;
    await resume(
      [
        {
          id: 'call_b',
          serverId: builtin.id,
          toolName: 'calendar_list',
          argumentsJson: '{}',
        },
      ],
      {
        servers: [builtin],
        builtinExecutors: { [builtin.id]: executor },
        consumeBudget,
      },
    );

    expect(executor.callTool).toHaveBeenCalledTimes(1);
    expect(consumeBudget).not.toHaveBeenCalled();
  });

  it('caps nothing when the policy sets no value: connectors in use keep working', async () => {
    // More calls in one day than any figure a compiled default has used.
    const callsMade = 201;
    const connection = connect();
    const consumeBudget = budgetOf('catalog default');
    const { fedBack } = await resume(calls(callsMade), { consumeBudget });

    expect(consumeBudget).toHaveBeenCalledTimes(callsMade);
    expect(connection.callTool).toHaveBeenCalledTimes(callsMade);
    expect(fedBack.every((result) => !result.isError)).toBe(true);
    // Nothing is reserved against an unlimited key.
    expect(reservedLimits).toEqual([]);
  });

  it('is unmetered without a hook', async () => {
    const connection = connect();
    const { fedBack } = await resume(calls(3), {});

    expect(connection.callTool).toHaveBeenCalledTimes(3);
    expect(fedBack.every((result) => !result.isError)).toBe(true);
    expect(used()).toBe(0);
  });
});
