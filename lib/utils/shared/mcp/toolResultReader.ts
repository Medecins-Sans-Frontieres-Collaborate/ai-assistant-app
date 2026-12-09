import type {
  McpTemplateJobStatus,
  McpTemplateResultValue,
  McpTemplateStartPollPair,
} from '@/config/mcpConnectorPresets';

/**
 * Declarative reading of values out of a connector tool result, for the tool
 * loop's poll continuation (`lib/services/mcp/pollContinuation.ts`).
 *
 * A connector template says WHERE a job handle and a job status sit in a
 * result (JSON pointers, with a regular expression over the text as a
 * fallback). This file interprets those descriptions. Nothing from a
 * template is ever executed, and nothing read from a result is trusted
 * beyond being a short, printable value: a result is content from a remote
 * server, so a handle is checked before it is sent back as a tool argument.
 */

/** The parts of a tool result the reader looks at. */
export interface ReadableToolResult {
  /** Flattened text of the result. */
  text: string;
  /** The result's `structuredContent`, when the server sent one. */
  structuredContent?: unknown;
}

/** Longest value accepted as a job handle. */
export const MAX_HANDLE_VALUE_CHARS = 256;
/** Longest result text parsed as JSON to look for pointers in. */
export const MAX_JSON_RESULT_CHARS = 200_000;
/** How much of the result text a fallback pattern is run over. */
export const MAX_PATTERN_SCAN_CHARS = 20_000;
/** Longest status value compared against a template's status lists. */
const MAX_STATUS_VALUE_CHARS = 64;
/** Printable ASCII without spaces: what a handle may consist of. */
const HANDLE_PATTERN = /^[\x21-\x7e]+$/;
/** A JSON pointer is empty or a run of `/token` parts (RFC 6901). */
const JSON_POINTER_PATTERN = /^(?:\/(?:[^~/]|~0|~1)*)*$/;

/** How a result relates to the job it belongs to. */
export type JobState = 'running' | 'failed' | 'finished' | 'unknown';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The JSON document pointers are resolved against: the structured content
 * when there is one, else the text when it is a JSON object or array.
 */
function structuredSource(result: ReadableToolResult): unknown {
  if (isRecord(result.structuredContent)) return result.structuredContent;
  const text = result.text.trim();
  if (text.length === 0 || text.length > MAX_JSON_RESULT_CHARS) {
    return undefined;
  }
  if (!text.startsWith('{') && !text.startsWith('[')) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * Resolves an RFC 6901 JSON pointer against a parsed JSON document. Only own
 * properties and array indices are followed.
 *
 * @param document - A parsed JSON value.
 * @param pointer - The pointer, for example `/run/id`.
 * @returns The value the pointer names, or undefined when it names nothing
 *   or is not a well-formed pointer.
 */
export function resolveJsonPointer(
  document: unknown,
  pointer: string,
): unknown {
  if (!JSON_POINTER_PATTERN.test(pointer)) return undefined;
  if (pointer === '') return document;
  let current: unknown = document;
  for (const rawToken of pointer.slice(1).split('/')) {
    const token = rawToken.replace(/~1/g, '/').replace(/~0/g, '~');
    if (Array.isArray(current)) {
      if (!/^(?:0|[1-9][0-9]*)$/.test(token)) return undefined;
      current = current[Number(token)];
    } else if (isRecord(current) && Object.hasOwn(current, token)) {
      current = current[token];
    } else {
      return undefined;
    }
  }
  return current;
}

function scalarToString(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'boolean') return String(value);
  return null;
}

/**
 * Reads one value from a tool result as a template describes it: the first
 * pointer that names a string, number or boolean, else capture group 1 of
 * the fallback pattern over the text.
 *
 * @param result - The tool result.
 * @param reader - Where the value sits.
 * @returns The trimmed value, or null when it is absent or empty.
 */
export function readResultValue(
  result: ReadableToolResult,
  reader: McpTemplateResultValue,
): string | null {
  const source = structuredSource(result);
  if (source !== undefined) {
    for (const pointer of reader.pointers) {
      const value = scalarToString(resolveJsonPointer(source, pointer));
      if (value !== null && value.trim()) return value.trim();
    }
  }
  if (!reader.textPattern) return null;
  let pattern: RegExp;
  try {
    pattern = new RegExp(reader.textPattern);
  } catch {
    return null;
  }
  const captured = pattern.exec(
    result.text.slice(0, MAX_PATTERN_SCAN_CHARS),
  )?.[1];
  return captured?.trim() ? captured.trim() : null;
}

/**
 * Whether a value read from a result may be sent back as a job handle: short
 * and made of printable ASCII without spaces.
 *
 * @param value - The value read from the start result.
 * @returns True when it is usable as a handle.
 */
export function isSafeHandleValue(value: string): boolean {
  return value.length <= MAX_HANDLE_VALUE_CHARS && HANDLE_PATTERN.test(value);
}

/**
 * Classifies a result against a template's status description.
 *
 * @param result - A start or poll result.
 * @param status - The template's status description.
 * @returns `running` or `failed` when the status says so, `finished` for any
 *   other readable status, and `unknown` when no status could be read.
 */
export function readJobState(
  result: ReadableToolResult,
  status: McpTemplateJobStatus,
): { state: JobState; status: string | null } {
  const value = readResultValue(result, status.value);
  if (value === null || value.length > MAX_STATUS_VALUE_CHARS) {
    return { state: 'unknown', status: null };
  }
  const normalized = value.toLowerCase();
  const listed = (list: readonly string[]): boolean =>
    list.some((entry) => entry.toLowerCase() === normalized);
  if (listed(status.running)) return { state: 'running', status: value };
  if (listed(status.failed)) return { state: 'failed', status: value };
  return { state: 'finished', status: value };
}

function describeReaderProblems(
  reader: McpTemplateResultValue,
  where: string,
): string[] {
  const problems: string[] = [];
  if (reader.pointers.length === 0 && !reader.textPattern) {
    problems.push(`${where} has no pointer and no pattern`);
  }
  for (const pointer of reader.pointers) {
    if (!JSON_POINTER_PATTERN.test(pointer)) {
      problems.push(`${where} pointer "${pointer}" is not a JSON pointer`);
    }
  }
  if (reader.textPattern !== undefined) {
    try {
      // A pattern without a capture group can never yield a value.
      const groups = new RegExp(`${reader.textPattern}|`).exec('')?.length ?? 0;
      if (groups < 2) problems.push(`${where} pattern has no capture group`);
    } catch {
      problems.push(`${where} has an unusable pattern`);
    }
  }
  return problems;
}

/**
 * Lists what is wrong with a start-and-poll declaration, for the template
 * consistency test. An empty list means the tool loop can follow it.
 *
 * @param pair - The declaration.
 * @returns Human-readable problems; empty when there are none.
 */
export function describeStartPollPairProblems(
  pair: McpTemplateStartPollPair,
): string[] {
  const where = `start-and-poll pair "${pair.startTool}"`;
  const problems: string[] = [];
  const toolNames = [pair.startTool, pair.pollTool, pair.cancelTool].filter(
    (name): name is string => name !== undefined,
  );
  if (toolNames.some((name) => !name.trim())) {
    problems.push(`${where} has an empty tool name`);
  }
  if (new Set(toolNames).size !== toolNames.length) {
    problems.push(`${where} must name different tools`);
  }
  if (!pair.pollArguments.some((argument) => 'fromResult' in argument)) {
    problems.push(`${where} reads no handle from the start result`);
  }
  const argumentNames = pair.pollArguments.map((entry) => entry.argument);
  if (
    argumentNames.some((name) => !name.trim()) ||
    new Set(argumentNames).size !== argumentNames.length
  ) {
    problems.push(`${where} has empty or duplicate poll arguments`);
  }
  for (const entry of pair.pollArguments) {
    if ('fromResult' in entry) {
      problems.push(
        ...describeReaderProblems(
          entry.fromResult,
          `${where} argument "${entry.argument}"`,
        ),
      );
    } else if (!entry.fromStartArgument.trim()) {
      problems.push(`${where} argument "${entry.argument}" copies nothing`);
    }
  }
  problems.push(
    ...describeReaderProblems(pair.status.value, `${where} status`),
  );
  if (pair.status.running.length === 0) {
    problems.push(`${where} lists no running status`);
  }
  const running = new Set(pair.status.running.map((s) => s.toLowerCase()));
  if (pair.status.failed.some((s) => running.has(s.toLowerCase()))) {
    problems.push(`${where} lists a status as both running and failed`);
  }
  return problems;
}
