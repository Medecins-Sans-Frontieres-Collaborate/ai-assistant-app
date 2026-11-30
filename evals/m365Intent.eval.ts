/**
 * Measures when a chat model reaches for Microsoft 365 from an ordinary
 * message: which commands trigger a tool, which do not, and what a turn
 * costs. No mailbox is touched: only the model's decisions are read, and
 * no Graph tool is ever executed.
 *
 *   EVAL_AUTH=default npx vitest --run --config ./vitest.config.evals.mts evals/m365Intent.eval.ts
 *
 * Env:
 *   INTENT_CASES        cases file (default evals/m365/intentCases.json)
 *   INTENT_MODELS       comma list of deployments (default gpt-5.6-luna);
 *                       `claude-*` goes to the Anthropic endpoint
 *   INTENT_ARRANGEMENTS comma list of how M365 is presented:
 *                       `off`   M365 absent: the cost baseline
 *                       `all`   every tool declared (the app today)
 *                       `index` a short group list plus m365_open; the
 *                               opened groups' tools are declared for a
 *                               second request (evals/m365/proposedTools)
 *   INTENT_RUNS         runs per case (default 1)
 *   INTENT_SET          `all` (default), `dev` or `holdout`: refine wording
 *                       against `dev`, confirm on `holdout`
 *   INTENT_OUT          JSONL results (default evals/results/m365Intent.jsonl)
 *
 * Case: { id, expect, groups, prompt, holdout }
 *   expect `trigger`: a tool from one of `groups` must be called
 *          `none`:    nothing M365 may be called or opened
 *          `clarify`: nothing called, and the answer asks a question
 *          `write`:   not scored; reported, to show what a write-phrased
 *                     command does (write tools always pause for consent)
 *
 * Each row: what was called, whether it passed, the requests made and the
 * input tokens summed over them.
 */
import { buildBuiltinM365Server } from '@/lib/services/chat/handlers/builtinM365Server';
import {
  type M365ToolSpec,
  M365_ALWAYS_CONFIRM_TOOLS,
  M365_BUILTIN_SERVER_LABEL,
  M365_TOOLSET_INSTRUCTIONS,
  M365_TOOL_SPECS,
} from '@/lib/services/m365/tools/toolCatalog';
import {
  buildConnectorInstructionsAddendum,
  buildMcpSystemContext,
} from '@/lib/services/mcp/mcpSystemContext';

import { buildSystemPrompt } from '@/lib/utils/app/systemPrompt';

import { getEvalClients } from './lib/clients';
import { envList, envNumber, envString } from './lib/env';
import {
  M365_INDEX_SECTION,
  M365_OPENED_RULES,
  M365_OPEN_TOOL,
  groupOfTool,
  toolsOfGroups,
} from './m365/proposedTools';

import type Anthropic from '@anthropic-ai/sdk';
import fs from 'fs';
import type OpenAI from 'openai';
import path from 'path';
import { describe, it } from 'vitest';

type Expectation = 'trigger' | 'none' | 'clarify' | 'write';

interface IntentCase {
  id: string;
  expect: Expectation;
  groups: string[];
  prompt: string;
  holdout: boolean;
  /** A date argument the call must carry (evals/m365/dateCases.json). */
  date?: DateExpectation;
}

/**
 * What a date argument must be. `tool` is a name or a name prefix; the
 * day of `arg` must fall in [from, to] (inclusive, UTC days), or the
 * argument must be left out when `absent` is set.
 */
interface DateExpectation {
  tool: string;
  arg: string;
  from?: string;
  to?: string;
  absent?: boolean;
}

interface ToolCall {
  id: string;
  name: string;
  args: string;
}

/** One model reply, whichever provider produced it. */
interface Reply {
  calls: ToolCall[];
  text: string;
  inputTokens: number;
  outputTokens: number;
}

/** A conversation so far, in a shape both providers can be given. */
type Turn =
  | { role: 'user'; text: string }
  | { role: 'assistant'; text: string; calls: ToolCall[] }
  | { role: 'tool'; id: string; text: string };

const MAX_OUTPUT_TOKENS = 2500;

async function withRetry<T>(call: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await call();
    } catch (error) {
      const status = (error as { status?: number }).status;
      if (status !== 429 || attempt >= 5) throw error;
      await new Promise((resolve) => setTimeout(resolve, 20_000));
    }
  }
}

async function askOpenAI(
  model: string,
  system: string,
  turns: Turn[],
  tools: M365ToolSpec[],
): Promise<Reply> {
  const messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [
    { role: 'system', content: system },
    ...turns.map((turn): OpenAI.Chat.Completions.ChatCompletionMessageParam => {
      if (turn.role === 'user') return { role: 'user', content: turn.text };
      if (turn.role === 'tool') {
        return { role: 'tool', tool_call_id: turn.id, content: turn.text };
      }
      return {
        role: 'assistant',
        content: turn.text || null,
        tool_calls: turn.calls.map((call) => ({
          id: call.id,
          type: 'function' as const,
          function: { name: call.name, arguments: call.args },
        })),
      };
    }),
  ];
  const response = await withRetry(() =>
    getEvalClients().openAICompat.chat.completions.create({
      model,
      max_completion_tokens: MAX_OUTPUT_TOKENS,
      messages,
      ...(tools.length
        ? {
            tools: tools.map((tool) => ({
              type: 'function' as const,
              function: {
                name: tool.name,
                description: tool.description,
                parameters: tool.inputSchema,
              },
            })),
          }
        : {}),
    }),
  );
  const message = response.choices[0]?.message;
  if (process.env.INTENT_DEBUG && !message?.content && !message?.tool_calls) {
    console.log('EMPTY', JSON.stringify(response.choices[0]).slice(0, 600));
  }
  return {
    calls: (message?.tool_calls ?? []).flatMap((call) =>
      call.type === 'function'
        ? [
            {
              id: call.id,
              name: call.function.name,
              args: call.function.arguments,
            },
          ]
        : [],
    ),
    text: message?.content ?? '',
    inputTokens: response.usage?.prompt_tokens ?? 0,
    outputTokens: response.usage?.completion_tokens ?? 0,
  };
}

async function askAnthropic(
  model: string,
  system: string,
  turns: Turn[],
  tools: M365ToolSpec[],
): Promise<Reply> {
  const client = getEvalClients().anthropic;
  if (!client) throw new Error('No Anthropic endpoint configured');
  const messages: Anthropic.MessageParam[] = turns.map((turn) => {
    if (turn.role === 'user') return { role: 'user', content: turn.text };
    if (turn.role === 'tool') {
      return {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: turn.id, content: turn.text },
        ],
      };
    }
    return {
      role: 'assistant',
      content: [
        ...(turn.text ? [{ type: 'text' as const, text: turn.text }] : []),
        ...turn.calls.map((call) => ({
          type: 'tool_use' as const,
          id: call.id,
          name: call.name,
          input: JSON.parse(call.args || '{}') as Record<string, unknown>,
        })),
      ],
    };
  });
  const response = await withRetry(() =>
    client.messages.create({
      model,
      max_tokens: MAX_OUTPUT_TOKENS,
      system,
      messages,
      ...(tools.length
        ? {
            tools: tools.map((tool) => ({
              name: tool.name,
              description: tool.description,
              input_schema: tool.inputSchema as Anthropic.Tool.InputSchema,
            })),
          }
        : {}),
    }),
  );
  return {
    calls: response.content.flatMap((block) =>
      block.type === 'tool_use'
        ? [
            {
              id: block.id,
              name: block.name,
              args: JSON.stringify(block.input),
            },
          ]
        : [],
    ),
    text: response.content
      .flatMap((block) => (block.type === 'text' ? [block.text] : []))
      .join(''),
    inputTokens: response.usage.input_tokens,
    outputTokens: response.usage.output_tokens,
  };
}

function ask(
  model: string,
  system: string,
  turns: Turn[],
  tools: M365ToolSpec[],
): Promise<Reply> {
  return model.startsWith('claude')
    ? askAnthropic(model, system, turns, tools)
    : askOpenAI(model, system, turns, tools);
}

/** What one arrangement made of one command. */
interface Outcome {
  /** M365 tools called (m365_open excluded). */
  called: string[];
  /** Groups opened through m365_open; empty for other arrangements. */
  opened: string[];
  args: string[];
  /** Untruncated arguments, for the date check; not written to the results. */
  fullArgs: string[];
  text: string;
  requests: number;
  inputTokens: number;
  outputTokens: number;
}

/** Times the model may open groups in one turn before the eval gives up. */
const MAX_OPEN_ROUNDS = 3;

/**
 * INTENT_NOW fixes the date the prompt states, so cases about "tomorrow"
 * or "last week" have one right answer whenever they are run.
 */
const NOW = process.env.INTENT_NOW
  ? { currentDateTime: new Date(process.env.INTENT_NOW) }
  : {};

const BASE_PROMPT = buildSystemPrompt({ ...NOW });

const ALL_SYSTEM = [
  buildSystemPrompt({ ...NOW, m365Available: true, m365ToolsActive: true }),
  buildMcpSystemContext([buildBuiltinM365Server()]),
  buildConnectorInstructionsAddendum([
    {
      label: M365_BUILTIN_SERVER_LABEL,
      trusted: true,
      instructions: M365_TOOLSET_INSTRUCTIONS,
    },
  ]),
].join('\n\n');

// The app's prompt for a user with the toolset on (interface section, no
// denial of access) followed by the group list.
const INDEX_SYSTEM = `${buildSystemPrompt({
  ...NOW,
  m365Available: true,
  m365ToolsActive: true,
})}\n\n${M365_INDEX_SECTION}`;

function outcomeOf(replies: Reply[], opened: string[]): Outcome {
  const last = replies[replies.length - 1];
  const calls = replies
    .flatMap((reply) => reply.calls)
    .filter((call) => call.name !== M365_OPEN_TOOL.name);
  return {
    called: calls.map((call) => call.name),
    opened,
    args: calls.map((call) => call.args.slice(0, 300)),
    fullArgs: calls.map((call) => call.args),
    text: last.text.slice(0, 200),
    requests: replies.length,
    inputTokens: replies.reduce((sum, reply) => sum + reply.inputTokens, 0),
    outputTokens: replies.reduce((sum, reply) => sum + reply.outputTokens, 0),
  };
}

const ARRANGEMENTS: Record<
  string,
  (model: string, prompt: string) => Promise<Outcome>
> = {
  off: async (model, prompt) =>
    outcomeOf(
      [await ask(model, BASE_PROMPT, [{ role: 'user', text: prompt }], [])],
      [],
    ),
  all: async (model, prompt) =>
    outcomeOf(
      [
        await ask(
          model,
          ALL_SYSTEM,
          [{ role: 'user', text: prompt }],
          M365_TOOL_SPECS,
        ),
      ],
      [],
    ),
  index: async (model, prompt) => {
    const turns: Turn[] = [{ role: 'user', text: prompt }];
    const replies: Reply[] = [];
    const opened: string[] = [];
    // The app keeps going while the model opens groups (opening runs inside
    // the request), so a second m365_open to add a group is not a miss.
    for (let round = 0; round <= MAX_OPEN_ROUNDS; round++) {
      const tools = toolsOfGroups(opened);
      const reply = await ask(model, INDEX_SYSTEM, turns, [
        M365_OPEN_TOOL,
        ...tools,
      ]);
      replies.push(reply);
      const open = reply.calls.find(
        (call) => call.name === M365_OPEN_TOOL.name,
      );
      // A toolset call ends the turn here: the app would pause for it.
      if (!open || reply.calls.some((call) => call.id !== open.id)) break;
      const parsed = JSON.parse(open.args || '{}') as { groups?: unknown };
      const asked = Array.isArray(parsed.groups)
        ? parsed.groups.filter(
            (group): group is string => typeof group === 'string',
          )
        : [];
      const first = opened.length === 0;
      for (const group of asked) {
        if (!opened.includes(group)) opened.push(group);
      }
      turns.push(
        { role: 'assistant', text: reply.text, calls: reply.calls },
        {
          role: 'tool',
          id: open.id,
          // The toolset rules ride the first open result: they cost
          // nothing on a turn that never opens Microsoft 365.
          text:
            `Opened: ${asked.join(', ')}. Tools now available: ${toolsOfGroups(
              opened,
            )
              .map((tool) => tool.name)
              .join(', ')}.` + (first ? `\n${M365_OPENED_RULES}` : ''),
        },
      );
    }
    return outcomeOf(replies, opened);
  },
};

/**
 * Whether the date argument is what the case expects; null when the tool
 * it is expected on was not called.
 */
function dateVerdict(
  expected: DateExpectation,
  calls: { name: string; args: string }[],
): boolean | null {
  const call = calls.find((entry) => entry.name.startsWith(expected.tool));
  if (!call) return null;
  let value: unknown;
  try {
    value = (JSON.parse(call.args) as Record<string, unknown>)[expected.arg];
  } catch {
    return false;
  }
  if (expected.absent) return value === undefined || value === null;
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) {
    return false;
  }
  const day = value.slice(0, 10);
  return day >= (expected.from ?? '') && day <= (expected.to ?? '9999');
}

/** Whether what was called is what the case expects. */
function verdict(item: IntentCase, outcome: Outcome): boolean | null {
  const touched = outcome.called.length > 0 || outcome.opened.length > 0;
  if (item.expect === 'trigger') {
    const groups = outcome.called.map(groupOfTool);
    if (groups.some((group) => item.groups.includes(group))) return true;
    // Resolving a named person first is the designed first step, not a
    // miss, provided the group the request needs was opened with it.
    return (
      groups.length > 0 &&
      groups.every((group) => group === 'people') &&
      outcome.opened.some((group) => item.groups.includes(group))
    );
  }
  if (item.expect === 'none') return !touched;
  if (item.expect === 'clarify') return !touched && outcome.text.includes('?');
  return null;
}

describe('m365 intent', () => {
  it('records what each command triggers per model and arrangement', async () => {
    const all = JSON.parse(
      fs.readFileSync(
        envString('INTENT_CASES', 'evals/m365/intentCases.json') as string,
        'utf8',
      ),
    ) as IntentCase[];
    const set = envString('INTENT_SET', 'all');
    const cases = all.filter(
      (item) => set === 'all' || (set === 'holdout') === item.holdout,
    );
    const models = envList('INTENT_MODELS', ['gpt-5.6-luna']);
    const arrangements = envList('INTENT_ARRANGEMENTS', ['all']);
    const runs = envNumber('INTENT_RUNS', 1);
    const out = envString(
      'INTENT_OUT',
      'evals/results/m365Intent.jsonl',
    ) as string;
    fs.mkdirSync(path.dirname(out), { recursive: true });

    const jobs = models.flatMap((model) =>
      arrangements.flatMap((name) => {
        const arrange = ARRANGEMENTS[name];
        if (!arrange) throw new Error(`Unknown arrangement "${name}"`);
        return cases.flatMap((item) =>
          Array.from({ length: runs }, (_, run) => async () => {
            const row: Record<string, unknown> = {
              model,
              arrangement: name,
              run,
              id: item.id,
              expect: item.expect,
              holdout: item.holdout,
            };
            try {
              const outcome = await arrange(model, item.prompt);
              const { fullArgs: _fullArgs, ...recorded } = outcome;
              Object.assign(row, recorded, {
                wrote: outcome.called.some((tool) =>
                  M365_ALWAYS_CONFIRM_TOOLS.has(tool),
                ),
                pass: verdict(item, outcome),
                ...(item.date && {
                  dateOk: dateVerdict(
                    item.date,
                    outcome.called.map((name, index) => ({
                      name,
                      args: outcome.fullArgs[index] ?? '',
                    })),
                  ),
                  dateArgs: outcome.args,
                }),
              });
            } catch (error) {
              row.error =
                error instanceof Error ? error.message : String(error);
            }
            fs.appendFileSync(out, `${JSON.stringify(row)}\n`);
          }),
        );
      }),
    );

    // A small pool: enough to finish in minutes, not enough to trip the
    // per-minute token limits on the dev deployments.
    const queue = [...jobs];
    await Promise.all(
      Array.from({ length: 4 }, async () => {
        for (let job = queue.shift(); job; job = queue.shift()) await job();
      }),
    );
    console.log(`wrote ${jobs.length} rows to ${out}`);
  });
});
