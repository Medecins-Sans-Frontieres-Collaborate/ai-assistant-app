import {
  buildBuiltinM365OpenServer,
  buildBuiltinM365Server,
} from '@/lib/services/chat/handlers/builtinM365Server';
import type { M365BuiltinExecutor } from '@/lib/services/m365/tools/executor';
import { createM365GroupOpener } from '@/lib/services/m365/tools/groupOpener';
import { M365_BUILTIN_SERVER_ID } from '@/lib/services/m365/tools/toolCatalog';
import {
  type M365Group,
  M365_OPEN_SERVER_ID,
  groupOfTool,
} from '@/lib/services/m365/tools/toolGroups';
import {
  type ServerWithTools,
  type ToolLoopProviderStrategy,
  runToolLoopCore,
} from '@/lib/services/mcp/toolLoopCore';
import { toModelToolName } from '@/lib/services/mcp/toolNameMapping';

import { scanStreamEvents } from '@/lib/streamMarkers';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/services/mcp/McpClientService', () => ({
  connectMcp: vi.fn(),
  isMcpAuthError: () => false,
}));

const usage = {
  modelId: 'test-model',
  region: 'EU' as const,
  onUsage: vi.fn(),
};
const CONSENTED = ['mail_search', 'calendar_list_events', 'tasks_list'].map(
  (name) => ({ name, inputSchema: { type: 'object' } }),
);

/** The Microsoft 365 pair as the chat handler wires it. */
function m365(initial: M365Group[] = []) {
  const opened = new Set<M365Group>(initial);
  const toolset: M365BuiltinExecutor = {
    instructions: '',
    dynamicTools: true,
    listAvailableTools: async () => CONSENTED,
    listTools: async () =>
      CONSENTED.filter((tool) => opened.has(groupOfTool(tool.name))),
    callTool: vi.fn(async () => ({ resultText: 'ok', isError: false })),
  };
  return {
    servers: [buildBuiltinM365Server(), buildBuiltinM365OpenServer()],
    builtinExecutor: toolset,
    builtinExecutors: {
      [M365_OPEN_SERVER_ID]: createM365GroupOpener({
        opened,
        listAvailableTools: async () => CONSENTED,
      }),
    },
  };
}

/** The tool names declared to the model in one round. */
const declared = (servers: ServerWithTools[]) =>
  servers.flatMap(({ tools }) => tools.map((tool) => tool.name));

/** A model that makes `rounds[n]` on its nth round, then answers. */
function scriptedModel(rounds: { name: string; args: string }[][]) {
  const seen: string[][] = [];
  const strategy: ToolLoopProviderStrategy<string> = {
    reconstructTranscript: (messages) => messages,
    appendToolResults: (messages, results) => [
      ...messages,
      ...results.map((result) => result.text),
    ],
    runModelRound: async (_messages, servers, _allow, write, started) => {
      started?.();
      seen.push(declared(servers));
      const calls = rounds[seen.length - 1];
      if (!calls) {
        write('Answer');
        return { finishedWithToolUse: false, calls: [], usage: null };
      }
      return {
        finishedWithToolUse: true,
        calls: calls.map((call, index) => ({
          id: `call-${seen.length}-${index}`,
          name: call.name,
          argumentsJson: call.args,
        })),
        usage: null,
      };
    },
  };
  return { strategy, seen };
}

const OPEN = toModelToolName(M365_OPEN_SERVER_ID, 'm365_open');

describe('Microsoft 365 presented by groups, in the tool loop', () => {
  beforeEach(() => vi.clearAllMocks());

  it('declares only m365_open on a turn that has nothing to do with it', async () => {
    const { strategy, seen } = scriptedModel([]);
    const planner = vi.fn(async () => null);
    const response = await runToolLoopCore({
      ...m365(),
      strategy,
      preparedMessages: [],
      loopRound: 0,
      userId: 'user',
      usage,
      planner,
      userMessageText: 'What is the capital of Chad?',
    });
    expect(await response.text()).toContain('Answer');
    expect(seen).toEqual([['m365_open']]);
    // No helper-model planning call is spent on a turn with no tools to plan.
    expect(planner).not.toHaveBeenCalled();
  });

  it('declares a group’s tools from the round after it is opened, with no approval pause for opening', async () => {
    const { strategy, seen } = scriptedModel([
      [{ name: OPEN, args: '{"groups":["mail"]}' }],
    ]);
    const response = await runToolLoopCore({
      ...m365(),
      strategy,
      preparedMessages: [],
      loopRound: 0,
      userId: 'user',
      usage,
    });
    const { events } = scanStreamEvents(await response.text(), 0);
    expect(seen).toEqual([['m365_open'], ['mail_search', 'm365_open']]);
    expect(events.filter((event) => event.type === 'consent_request')).toEqual(
      [],
    );
  });

  it('still pauses for approval on a tool of the opened group', async () => {
    const setup = m365();
    const { strategy } = scriptedModel([
      [{ name: OPEN, args: '{"groups":["mail"]}' }],
      [
        {
          name: toModelToolName(M365_BUILTIN_SERVER_ID, 'mail_search'),
          args: '{"query":"budget"}',
        },
      ],
    ]);
    const response = await runToolLoopCore({
      ...setup,
      strategy,
      preparedMessages: [],
      loopRound: 0,
      userId: 'user',
      usage,
    });
    const { events } = scanStreamEvents(await response.text(), 0);
    const consent = events.filter((event) => event.type === 'consent_request');
    expect(consent).toHaveLength(1);
    expect(consent[0].payload.tool_name).toBe('mail_search');
    expect(setup.builtinExecutor.callTool).not.toHaveBeenCalled();
  });

  it('starts a resumed turn with the groups of its pending calls declared', async () => {
    const { strategy, seen } = scriptedModel([]);
    const response = await runToolLoopCore({
      ...m365(['calendar']),
      strategy,
      preparedMessages: [],
      loopRound: 1,
      userId: 'user',
      usage,
    });
    await response.text();
    expect(seen).toEqual([['calendar_list_events', 'm365_open']]);
  });
});
