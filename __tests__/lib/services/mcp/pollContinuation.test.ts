import type { McpToolCallResult } from '@/lib/services/mcp/McpClientService';
import {
  POLL_BACKOFF_FACTOR,
  POLL_CANCEL_TIMEOUT_MS,
  POLL_INITIAL_INTERVAL_MS,
  POLL_MAX_INTERVAL_MS,
  findStartPollPair,
  runStartPollCall,
} from '@/lib/services/mcp/pollContinuation';

import { LUMENHALL_TEMPLATE } from '@/__tests__/fixtures/mcp/connectorTemplates';
import type { McpTemplateStartPollPair } from '@/config/mcpConnectorPresets';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/config/mcpConnectorPresets', async (importOriginal) => {
  const { withTestConnectorTemplates } =
    await import('@/__tests__/fixtures/mcp/connectorTemplates');
  return withTestConnectorTemplates(await importOriginal());
});

const PAIR: McpTemplateStartPollPair = LUMENHALL_TEMPLATE.surfaces.find(
  (surface) => surface.key === 'notebook',
)!.metadata!.startPollPairs![0];

/** The budget the tests give one call. */
const BUDGET_MS = 60_000;
const START_ARGUMENTS = { notebook: 'sales', query: 'totals by region' };
const POLL_ARGUMENTS = { run_id: 'run-7', notebook: 'sales' };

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

type ToolScript = (
  args: unknown,
  timeoutMs?: number,
) => Promise<McpToolCallResult> | McpToolCallResult;

/** A connector whose tools answer from a script, recording every call. */
function fakeConnector(tools: Record<string, ToolScript>) {
  const calls: { name: string; args: unknown; timeoutMs?: number }[] = [];
  return {
    calls,
    names: () => calls.map((call) => call.name),
    callTool: vi.fn(async (name: string, args: unknown, timeoutMs?: number) => {
      calls.push({ name, args, timeoutMs });
      const tool = tools[name];
      if (!tool) throw new Error(`unexpected tool ${name}`);
      return tool(args, timeoutMs);
    }),
  };
}

/** A poll tool that answers the listed results in turn, then keeps running. */
function pollsOf(...results: McpToolCallResult[]): ToolScript {
  let index = 0;
  return () => results[index++] ?? RUNNING;
}

function run(
  connector: ReturnType<typeof fakeConnector>,
  extra?: { signal?: AbortSignal; onProgress?: (seconds: number) => void },
): Promise<McpToolCallResult> {
  return runStartPollCall({
    connection: connector,
    pair: PAIR,
    startArguments: START_ARGUMENTS,
    deadlineAt: Date.now() + BUDGET_MS,
    pollToolModelName: 'lumenhall__notebook_poll',
    ...extra,
  });
}

describe('findStartPollPair', () => {
  const server = {
    templateSurface: { templateKey: 'lumenhall', surfaceKey: 'notebook' },
  };

  it('finds the declaration for a start tool of a template surface', () => {
    expect(findStartPollPair(server, 'notebook_run')?.pollTool).toBe(
      'notebook_poll',
    );
  });

  it('finds nothing for the poll tool, another tool, or another server', () => {
    expect(findStartPollPair(server, 'notebook_poll')).toBeUndefined();
    expect(findStartPollPair(server, 'notebook_cancel')).toBeUndefined();
    expect(findStartPollPair({}, 'notebook_run')).toBeUndefined();
    expect(
      findStartPollPair(
        { templateSurface: { templateKey: 'lumenhall', surfaceKey: 'search' } },
        'notebook_run',
      ),
    ).toBeUndefined();
  });
});

describe('runStartPollCall', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('returns the result of the poll that finishes, here the third', async () => {
    const connector = fakeConnector({
      notebook_run: () => STARTED,
      notebook_poll: pollsOf(RUNNING, RUNNING, DONE),
    });
    const progress: number[] = [];
    const pending = run(connector, { onProgress: (s) => progress.push(s) });
    await vi.advanceTimersByTimeAsync(BUDGET_MS);

    await expect(pending).resolves.toEqual(DONE);
    expect(connector.names()).toEqual([
      'notebook_run',
      'notebook_poll',
      'notebook_poll',
      'notebook_poll',
    ]);
    // The start call carries the approved arguments untouched; every poll
    // carries only what the template says: the handle and one start argument.
    expect(connector.calls[0].args).toEqual(START_ARGUMENTS);
    for (const call of connector.calls.slice(1)) {
      expect(call.args).toEqual(POLL_ARGUMENTS);
    }
    expect(progress).toHaveLength(3);
  });

  it('waits with backoff between polls, up to the longest wait', async () => {
    const times: number[] = [];
    const startedAt = Date.now();
    const connector = fakeConnector({
      notebook_run: () => STARTED,
      notebook_poll: () => {
        times.push(Date.now() - startedAt);
        return RUNNING;
      },
    });
    const pending = run(connector);
    await vi.advanceTimersByTimeAsync(BUDGET_MS);
    await pending;

    const waits = times.map((time, index) => time - (times[index - 1] ?? 0));
    expect(waits[0]).toBe(POLL_INITIAL_INTERVAL_MS);
    expect(waits[1]).toBe(POLL_INITIAL_INTERVAL_MS * POLL_BACKOFF_FACTOR);
    expect(Math.max(...waits)).toBe(POLL_MAX_INTERVAL_MS);
  });

  it('reports a failed job as an error with the poll result', async () => {
    const failed = structured({
      run: { id: 'run-7', state: 'FAILED' },
      message: 'Table sales.totals does not exist',
    });
    const connector = fakeConnector({
      notebook_run: () => STARTED,
      notebook_poll: pollsOf(RUNNING, failed),
    });
    const pending = run(connector);
    await vi.advanceTimersByTimeAsync(BUDGET_MS);

    const result = await pending;
    expect(result.isError).toBe(true);
    expect(result.text).toContain('Table sales.totals does not exist');
    expect(connector.names()).not.toContain('notebook_cancel');
  });

  it('hands the handle to the model when the budget runs out, without cancelling', async () => {
    const connector = fakeConnector({
      notebook_run: () => STARTED,
      notebook_poll: pollsOf(),
      notebook_cancel: () => ({ text: 'cancelled', isError: false }),
    });
    const startedAt = Date.now();
    const pending = run(connector);
    await vi.advanceTimersByTimeAsync(BUDGET_MS);

    const result = await pending;
    // Returned before the deadline, not cut off by it.
    expect(Date.now() - startedAt).toBeLessThanOrEqual(BUDGET_MS);
    expect(result.isError).toBe(false);
    expect(result.text).toContain('still running');
    expect(result.text).toContain('status: RUNNING');
    expect(result.text).toContain(
      'call lumenhall__notebook_poll with these arguments: {"run_id":"run-7","notebook":"sales"}',
    );
    expect(connector.names().filter((n) => n === 'notebook_poll').length).toBe(
      connector.calls.length - 1,
    );
    expect(connector.names()).not.toContain('notebook_cancel');
  });

  it('treats a poll cut off at the deadline as still running', async () => {
    const connector = fakeConnector({
      notebook_run: () => STARTED,
      // Hangs until the timeout the continuation asked for, like the client.
      notebook_poll: (_args, timeoutMs) =>
        new Promise((_, reject) => {
          setTimeout(
            () => reject(new Error('MCP call timed out')),
            timeoutMs ?? 0,
          );
        }),
    });
    const pending = runStartPollCall({
      connection: connector,
      pair: PAIR,
      startArguments: START_ARGUMENTS,
      // Shorter than one poll call may take.
      deadlineAt: Date.now() + 10_000,
    });
    await vi.advanceTimersByTimeAsync(10_000);

    const result = await pending;
    expect(result.isError).toBe(false);
    expect(result.text).toContain('still running');
    expect(result.text).toContain('call notebook_poll with these arguments');
  });

  it('reports a poll that cannot be made, with the handle', async () => {
    const connector = fakeConnector({
      notebook_run: () => STARTED,
      notebook_poll: () => {
        throw new Error('MCP server "Lumenhall" unreachable (HTTP 502)');
      },
    });
    const pending = run(connector);
    await vi.advanceTimersByTimeAsync(BUDGET_MS);

    const result = await pending;
    expect(result.isError).toBe(true);
    expect(result.text).toContain('HTTP 502');
    expect(result.text).toContain('"run_id":"run-7"');
    expect(connector.names()).toEqual(['notebook_run', 'notebook_poll']);
  });

  it('keeps the handle when a poll returns a tool error', async () => {
    const connector = fakeConnector({
      notebook_run: () => STARTED,
      notebook_poll: () => ({
        text: 'Rate limit exceeded, retry later',
        isError: true,
      }),
    });
    const pending = run(connector);
    await vi.advanceTimersByTimeAsync(BUDGET_MS);

    const result = await pending;
    expect(result.isError).toBe(true);
    // The connector's own words, then how to look at the job again.
    expect(result.text).toContain('Rate limit exceeded, retry later');
    expect(result.text).toContain('may still be running');
    expect(result.text).toContain(
      `call lumenhall__notebook_poll with these arguments: ${JSON.stringify(POLL_ARGUMENTS)}`,
    );
    expect(connector.names()).toEqual(['notebook_run', 'notebook_poll']);
  });

  it('adds no poll hint to a start call that itself returns a tool error', async () => {
    const connector = fakeConnector({
      notebook_run: () => ({ text: 'Permission denied', isError: true }),
    });

    const result = await run(connector);

    expect(result).toEqual({ text: 'Permission denied', isError: true });
  });

  it.each([
    ['with spaces', 'run 7; drop'],
    ['with a line break', 'run-7\nnotebook_cancel'],
    ['too long', 'r'.repeat(300)],
  ])('does not follow a running job whose handle is %s', async (_, id) => {
    const connector = fakeConnector({
      notebook_run: () => structured({ run: { id, state: 'RUNNING' } }),
    });
    const result = await run(connector);

    expect(connector.names()).toEqual(['notebook_run']);
    expect(result.isError).toBe(false);
    expect(result.text).toContain('its handle could not be read');
    expect(result.text).toContain('lumenhall__notebook_poll');
  });

  it('does not follow when a start argument to copy is not a plain value', async () => {
    const connector = fakeConnector({ notebook_run: () => STARTED });
    const result = await runStartPollCall({
      connection: connector,
      pair: PAIR,
      startArguments: { notebook: { name: 'sales' } },
      deadlineAt: Date.now() + BUDGET_MS,
    });

    expect(connector.names()).toEqual(['notebook_run']);
    expect(result.text).toContain('its handle could not be read');
  });

  it('returns a synchronous answer (no status, no handle) untouched', async () => {
    const answer = { text: 'North: 12', isError: false };
    const connector = fakeConnector({ notebook_run: () => answer });

    await expect(run(connector)).resolves.toBe(answer);
    expect(connector.names()).toEqual(['notebook_run']);
  });

  it('returns a start result that is already finished or failed without polling', async () => {
    const finished = fakeConnector({ notebook_run: () => DONE });
    await expect(run(finished)).resolves.toBe(DONE);

    const startError = { text: 'Notebook not found', isError: true };
    const failing = fakeConnector({ notebook_run: () => startError });
    await expect(run(failing)).resolves.toBe(startError);

    const rejected = fakeConnector({
      notebook_run: () => structured({ state: 'CANCELLED' }),
    });
    expect((await run(rejected)).isError).toBe(true);
    for (const connector of [finished, failing, rejected]) {
      expect(connector.names()).toEqual(['notebook_run']);
    }
  });

  it('follows a start result that has a handle but no status', async () => {
    const connector = fakeConnector({
      notebook_run: () => ({ text: 'Started. run id: run-7', isError: false }),
      notebook_poll: pollsOf(DONE),
    });
    const pending = run(connector);
    await vi.advanceTimersByTimeAsync(BUDGET_MS);

    await expect(pending).resolves.toEqual(DONE);
    expect(connector.calls[1].args).toEqual(POLL_ARGUMENTS);
  });

  it('cancels the job when the turn is abandoned between polls', async () => {
    const connector = fakeConnector({
      notebook_run: () => STARTED,
      notebook_poll: pollsOf(),
      notebook_cancel: () => ({ text: 'cancelled', isError: false }),
    });
    const abort = new AbortController();
    const pending = run(connector, { signal: abort.signal });
    const outcome = pending.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(POLL_INITIAL_INTERVAL_MS + 1);
    abort.abort(new Error('Client disconnected'));
    await vi.advanceTimersByTimeAsync(1);

    expect(await outcome).toEqual(new Error('Client disconnected'));
    expect(connector.names()).toEqual([
      'notebook_run',
      'notebook_poll',
      'notebook_cancel',
    ]);
    const cancel = connector.calls[2];
    expect(cancel.args).toEqual(POLL_ARGUMENTS);
    expect(cancel.timeoutMs).toBe(POLL_CANCEL_TIMEOUT_MS);
    // And nothing more is polled afterwards.
    await vi.advanceTimersByTimeAsync(BUDGET_MS);
    expect(connector.calls).toHaveLength(3);
  });

  it('cancels when the turn is abandoned while a poll is in flight', async () => {
    const connector = fakeConnector({
      notebook_run: () => STARTED,
      notebook_poll: () => new Promise(() => {}),
      notebook_cancel: () => ({ text: 'cancelled', isError: false }),
    });
    const abort = new AbortController();
    const outcome = run(connector, { signal: abort.signal }).catch(
      (error: unknown) => error,
    );
    await vi.advanceTimersByTimeAsync(POLL_INITIAL_INTERVAL_MS + 1);
    abort.abort(new Error('Client disconnected'));
    await vi.advanceTimersByTimeAsync(1);

    expect(await outcome).toEqual(new Error('Client disconnected'));
    expect(connector.names()).toEqual([
      'notebook_run',
      'notebook_poll',
      'notebook_cancel',
    ]);
  });

  it('still ends the turn when the cancel call itself fails', async () => {
    const connector = fakeConnector({
      notebook_run: () => STARTED,
      notebook_poll: pollsOf(),
      notebook_cancel: () => {
        throw new Error('cancel refused');
      },
    });
    const abort = new AbortController();
    const outcome = run(connector, { signal: abort.signal }).catch(
      (error: unknown) => error,
    );
    await vi.advanceTimersByTimeAsync(POLL_INITIAL_INTERVAL_MS + 1);
    abort.abort(new Error('Client disconnected'));
    await vi.advanceTimersByTimeAsync(1);

    expect(await outcome).toEqual(new Error('Client disconnected'));
  });

  it('has nothing to cancel when the turn is abandoned before a handle exists', async () => {
    const connector = fakeConnector({
      notebook_run: () => new Promise(() => {}),
      notebook_cancel: () => ({ text: 'cancelled', isError: false }),
    });
    const abort = new AbortController();
    const outcome = run(connector, { signal: abort.signal }).catch(
      (error: unknown) => error,
    );
    abort.abort(new Error('Client disconnected'));

    expect(await outcome).toEqual(new Error('Client disconnected'));
    expect(connector.names()).toEqual(['notebook_run']);
  });

  it('does not cancel a pair that declares no cancel tool', async () => {
    const connector = fakeConnector({
      notebook_run: () => STARTED,
      notebook_poll: pollsOf(),
    });
    const abort = new AbortController();
    const outcome = runStartPollCall({
      connection: connector,
      pair: { ...PAIR, cancelTool: undefined },
      startArguments: START_ARGUMENTS,
      deadlineAt: Date.now() + BUDGET_MS,
      signal: abort.signal,
    }).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(POLL_INITIAL_INTERVAL_MS + 1);
    abort.abort(new Error('Client disconnected'));

    expect(await outcome).toEqual(new Error('Client disconnected'));
    expect(connector.names()).toEqual(['notebook_run', 'notebook_poll']);
  });
});
