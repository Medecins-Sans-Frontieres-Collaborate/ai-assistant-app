import { sleepWithSignal } from '@/lib/services/chat/modelRetry';
import type {
  McpConnection,
  McpToolCallResult,
} from '@/lib/services/mcp/McpClientService';

import {
  isSafeHandleValue,
  readJobState,
  readResultValue,
} from '@/lib/utils/shared/mcp/toolResultReader';

import {
  ResolvedMcpServer,
  getServerTemplateSurface,
} from '@/config/mcpCatalog';
import type { McpTemplateStartPollPair } from '@/config/mcpConnectorPresets';

/**
 * Poll continuation: one approved "start" call that the server follows to
 * its result.
 *
 * Some connectors split one question into a tool that starts a job and
 * returns a handle, and a tool that is called again and again until the job
 * is done. Left to the model, one question costs several approval cards and
 * most of the tool rounds of a message. A connector template can therefore
 * declare such a pair (config/mcpConnectorPresets.ts), and the tool loop
 * then runs the polls itself, inside the start call the user approved.
 *
 * What makes that safe, and must stay true:
 *
 * - Polls happen ONLY here, as part of an approved start call. A poll tool
 *   the model calls by name goes through approval like any other tool; this
 *   file is never involved.
 * - The poll arguments are built by the server from the template alone:
 *   handles read out of the start result, and named arguments of the
 *   approved start call. The model and the connector cannot add to them, and
 *   a handle is refused unless it is a short printable value.
 * - Nothing from a template is executed. Reading a handle or a status is a
 *   JSON pointer or a regular expression (toolResultReader.ts).
 * - The cancel tool is called only when the turn is abandoned (the abort
 *   signal). A time budget that runs out leaves the job running and hands
 *   the handle to the model, which may poll once more on a later round.
 */

/** Wait before the first poll. */
export const POLL_INITIAL_INTERVAL_MS = 1_000;
/** Each wait is this many times the previous one. */
export const POLL_BACKOFF_FACTOR = 1.5;
/** Longest wait between two polls. */
export const POLL_MAX_INTERVAL_MS = 8_000;
/** Time one poll call may take, when the budget leaves that much. */
export const POLL_CALL_TIMEOUT_MS = 30_000;
/** No further poll is started with less time than this left. */
export const POLL_MIN_REMAINING_MS = 1_000;
/** Time the cancel call may take when a turn is abandoned. */
export const POLL_CANCEL_TIMEOUT_MS = 5_000;
/**
 * How long before the loop's own per-call budget the continuation stops, so
 * that it returns the handle itself instead of being cut off without one.
 */
export const POLL_BUDGET_MARGIN_MS = 5_000;
/** How much of the last poll text the "still running" result quotes. */
const MAX_QUOTED_STATUS_CHARS = 500;

/** The one connection method the continuation needs. */
export type PollConnection = Pick<McpConnection, 'callTool'>;

export interface StartPollCallOptions {
  connection: PollConnection;
  pair: McpTemplateStartPollPair;
  /** The arguments of the start call, exactly as the user approved them. */
  startArguments: Record<string, unknown>;
  /** Epoch milliseconds by which a result must be returned. */
  deadlineAt: number;
  /** The poll tool's name as the model knows it, for the hand-over text. */
  pollToolModelName?: string;
  /** Aborts when the turn is abandoned; the job is then cancelled. */
  signal?: AbortSignal;
  /** Called before each wait with the seconds spent so far. */
  onProgress?: (elapsedSeconds: number) => void;
}

/**
 * Finds the start-and-poll declaration for a tool of a server.
 *
 * @param server - The resolved connector.
 * @param toolName - The tool the model called.
 * @returns The declaration when the server came from a template surface
 *   that names this tool as a start tool, otherwise undefined.
 */
export function findStartPollPair(
  server: Pick<ResolvedMcpServer, 'templateSurface'>,
  toolName: string,
): McpTemplateStartPollPair | undefined {
  return getServerTemplateSurface(
    server,
  )?.surface.metadata?.startPollPairs?.find(
    (pair) => pair.startTool === toolName,
  );
}

/**
 * Builds the poll arguments from the start result and the start arguments.
 *
 * @returns The arguments, or null when a handle is missing or not a short
 *   printable value, or a start argument to copy is not a scalar.
 */
function buildPollArguments(
  pair: McpTemplateStartPollPair,
  startResult: McpToolCallResult,
  startArguments: Record<string, unknown>,
): Record<string, string | number | boolean> | null {
  const pollArguments: Record<string, string | number | boolean> = {};
  for (const entry of pair.pollArguments) {
    if ('fromResult' in entry) {
      const handle = readResultValue(startResult, entry.fromResult);
      if (handle === null || !isSafeHandleValue(handle)) return null;
      pollArguments[entry.argument] = handle;
      continue;
    }
    const copied = startArguments[entry.fromStartArgument];
    if (
      typeof copied !== 'string' &&
      typeof copied !== 'number' &&
      typeof copied !== 'boolean'
    ) {
      return null;
    }
    pollArguments[entry.argument] = copied;
  }
  return pollArguments;
}

/** Rejects as soon as the signal aborts, without waiting for the promise. */
function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  return new Promise<T>((resolve, reject) => {
    const abortReason = (): unknown =>
      signal.reason ?? new DOMException('Aborted', 'AbortError');
    if (signal.aborted) {
      reject(abortReason());
      return;
    }
    const onAbort = (): void => reject(abortReason());
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

function describePollCall(
  options: StartPollCallOptions,
  pollArguments: Record<string, unknown>,
): string {
  const pollTool = options.pollToolModelName ?? options.pair.pollTool;
  return `call ${pollTool} with these arguments: ${JSON.stringify(pollArguments)}`;
}

/**
 * Runs an approved start call and follows its polls until the job finishes,
 * fails, or the deadline is reached.
 *
 * @param options - The connection, the declaration, the approved arguments,
 *   the deadline and the abort signal.
 * @returns One tool result for the whole exchange:
 *   - the start result as it is, when the start failed, already finished,
 *     or returned no handle (a synchronous answer);
 *   - the poll result of the finished job;
 *   - an error result when the job reports failure, or when a poll fails or
 *     returns a tool error (both name the poll tool and its arguments, since
 *     the job may still be running);
 *   - a non-error result that names the poll tool and its arguments when the
 *     job is still running at the deadline, or when its handle is unusable.
 * @throws The abort reason when the turn is abandoned (after one best-effort
 *   cancel call, if the pair declares a cancel tool and a handle is known),
 *   and whatever the start call itself throws.
 */
export async function runStartPollCall(
  options: StartPollCallOptions,
): Promise<McpToolCallResult> {
  const { connection, pair, signal } = options;
  const startedAt = Date.now();

  const startResult = await abortable(
    connection.callTool(pair.startTool, options.startArguments),
    signal,
  );
  if (startResult.isError) return startResult;

  const startState = readJobState(startResult, pair.status);
  if (startState.state === 'failed') return { ...startResult, isError: true };
  if (startState.state === 'finished') return startResult;

  const pollArguments = buildPollArguments(
    pair,
    startResult,
    options.startArguments,
  );
  if (!pollArguments) {
    // No status and no handle: an ordinary, synchronous answer.
    if (startState.state === 'unknown') return startResult;
    return {
      text: `${startResult.text}\n\n[The job is running, but its handle could not be read from this result, so it was not followed. Use ${options.pollToolModelName ?? pair.pollTool} to check it.]`,
      isError: false,
    };
  }

  let interval = POLL_INITIAL_INTERVAL_MS;
  let lastStatus: string | null = startState.status;
  let lastText = startResult.text;
  try {
    for (;;) {
      const wait = Math.min(interval, POLL_MAX_INTERVAL_MS);
      if (options.deadlineAt - Date.now() - wait < POLL_MIN_REMAINING_MS) break;
      options.onProgress?.(Math.round((Date.now() - startedAt) / 1000));
      await sleepWithSignal(wait, signal);
      interval = wait * POLL_BACKOFF_FACTOR;

      let pollResult: McpToolCallResult;
      try {
        pollResult = await abortable(
          connection.callTool(
            pair.pollTool,
            pollArguments,
            Math.min(POLL_CALL_TIMEOUT_MS, options.deadlineAt - Date.now()),
          ),
          signal,
        );
      } catch (error) {
        if (signal?.aborted) throw error;
        // Cut off by the deadline: the job is simply still running.
        if (options.deadlineAt - Date.now() < POLL_MIN_REMAINING_MS) break;
        // A poll that could not be made says nothing about the job.
        return {
          text: `Checking the job failed (${error instanceof Error ? error.message : 'unknown error'}). The job may still be running. To check it again, ${describePollCall(options, pollArguments)}.`,
          isError: true,
        };
      }
      if (pollResult.isError) {
        // The connector refused this poll (a rate limit, a gateway error).
        // That says nothing certain about the job, and this is the only
        // result the model gets for the approved call: without the handle
        // its one way forward would be to start the job a second time.
        return {
          ...pollResult,
          text: `${pollResult.text}\n\n[This came from checking the job started by ${pair.startTool}, not from starting it. The job may still be running: do not start it again. To check it again, ${describePollCall(options, pollArguments)}.]`,
        };
      }

      const pollState = readJobState(pollResult, pair.status);
      if (pollState.state === 'failed') return { ...pollResult, isError: true };
      if (pollState.state !== 'running') return pollResult;
      lastStatus = pollState.status;
      lastText = pollResult.text;
    }
  } catch (error) {
    if (signal?.aborted && pair.cancelTool) {
      // The turn is gone and nobody will read the result: stop the job.
      await connection
        .callTool(pair.cancelTool, pollArguments, POLL_CANCEL_TIMEOUT_MS)
        .catch(() => undefined);
    }
    throw error;
  }

  const seconds = Math.round((Date.now() - startedAt) / 1000);
  const quoted = lastText.trim().slice(0, MAX_QUOTED_STATUS_CHARS);
  return {
    text: [
      `The job started by ${pair.startTool} is still running after ${seconds} seconds${lastStatus ? ` (status: ${lastStatus})` : ''}. It was not cancelled.`,
      `To get its result, ${describePollCall(options, pollArguments)}.`,
      quoted ? `Latest response:\n${quoted}` : '',
    ]
      .filter(Boolean)
      .join('\n'),
    isError: false,
  };
}
