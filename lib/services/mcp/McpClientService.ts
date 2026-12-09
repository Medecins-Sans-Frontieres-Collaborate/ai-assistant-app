import { assertPublicHost, guardedFetch } from './mcpUrlGuard';
import { McpToolDefinition } from './toolSchemaCache';

import { ResolvedMcpServer } from '@/config/mcpCatalog';

/**
 * Thin wrapper over @modelcontextprotocol/sdk — the ONLY file that ever
 * touches an MCP auth token. Tokens live in local variables scoped to one
 * HTTP request; they are never logged, cached raw, echoed into markers or
 * error messages, or persisted.
 *
 * Connection lifecycle is per-HTTP-request (connect → work → close): no
 * cross-request connection pooling, so the app stays multi-replica safe.
 */

const CONNECT_TIMEOUT_MS = 10_000;
const DEFAULT_CALL_TIMEOUT_MS = 30_000;

export interface McpToolCallResult {
  /**
   * Flattened text content of the tool result. When the result carries no
   * text block, its structured content rendered as compact JSON (see
   * toolResultToText).
   */
  text: string;
  isError: boolean;
  /**
   * The result's `structuredContent` object, when the server sent one. Read
   * by the poll continuation for job handles; never shown on its own.
   */
  structuredContent?: Record<string, unknown>;
}

export interface McpConnection {
  listTools(): Promise<McpToolDefinition[]>;
  /**
   * The server's `instructions` from the initialize result — spec-intended
   * system-prompt guidance. Available synchronously once connected. Optional
   * so test doubles that never touch it stay minimal.
   */
  getInstructions?(): string | undefined;
  callTool(
    name: string,
    args: unknown,
    timeoutMs?: number,
  ): Promise<McpToolCallResult>;
  close(): Promise<void>;
}

function authHeaders(server: ResolvedMcpServer): Record<string, string> {
  if (server.auth.style === 'none') return {};
  if (!server.authToken) return {};
  if (server.auth.style === 'header') {
    return { [server.auth.headerName]: server.authToken };
  }
  // 'bearer' and 'oauth' both relay the (opaque) token as a Bearer credential.
  return { Authorization: `Bearer ${server.authToken}` };
}

/**
 * Whether an error from connect/listTools/callTool indicates the SERVER
 * rejected our credential (expired/revoked token) rather than being down.
 * Used to surface "reconnect this connector" instead of a generic failure.
 */
export function isMcpAuthError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /\bHTTP (401|403)\b|\b(401|403)\b.*unauthoriz|unauthorized/i.test(
    message,
  );
}

/** Flattens MCP content blocks into plain text for the model transcript. */
function contentToText(content: unknown): string {
  if (!Array.isArray(content)) return '';
  return content
    .map((block) => {
      if (block && typeof block === 'object') {
        const b = block as Record<string, unknown>;
        if (b.type === 'text' && typeof b.text === 'string') return b.text;
        // Non-text content (images, resources): describe rather than drop.
        if (typeof b.type === 'string') return `[${b.type} content]`;
      }
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Whether any content block is a text block with something in it. */
function hasTextBlock(content: unknown): boolean {
  return (
    Array.isArray(content) &&
    content.some(
      (block) =>
        isPlainObject(block) &&
        block.type === 'text' &&
        typeof block.text === 'string' &&
        block.text.trim() !== '',
    )
  );
}

/**
 * Renders the blocks of a result that has no text block. An embedded
 * resource that carries text (MCP `resource` content) contributes that
 * text; every other block is described, as contentToText does.
 */
function nonTextContentToText(content: unknown): string {
  if (!Array.isArray(content)) return '';
  return content
    .map((block) => {
      if (!isPlainObject(block)) return '';
      if (
        block.type === 'resource' &&
        isPlainObject(block.resource) &&
        typeof block.resource.text === 'string' &&
        block.resource.text.trim() !== ''
      ) {
        return block.resource.text;
      }
      // A text block here is a blank one: there is nothing to describe.
      return typeof block.type === 'string' && block.type !== 'text'
        ? `[${block.type} content]`
        : '';
    })
    .filter(Boolean)
    .join('\n');
}

/**
 * The text of a tool result, for the model transcript and the tool record.
 *
 * Text first: a result with a text block reads exactly as its content
 * blocks do. Only a result WITHOUT one falls back to its structured content
 * as compact JSON, followed by the text of embedded resources, so a tool
 * that answers only in `structuredContent` no longer yields an empty result.
 * No size cap is applied here: the tool loop caps what reaches the model
 * (capToolResultForModel) and the tool record caps what reaches the browser
 * (truncateToolOutput), for this text like any other.
 *
 * @param result - The raw `tools/call` result.
 * @returns The flattened text; empty when the result carries nothing.
 */
export function toolResultToText(result: Record<string, unknown>): string {
  if (hasTextBlock(result.content)) return contentToText(result.content);
  const structured = isPlainObject(result.structuredContent)
    ? JSON.stringify(result.structuredContent)
    : '';
  return [structured, nonTextContentToText(result.content)]
    .filter(Boolean)
    .join('\n');
}

/**
 * Connects to an MCP server. Tries the preferred transport first, then the
 * other one — remote servers commonly support only one of Streamable HTTP /
 * SSE, and the failure mode of a mismatch is an immediate 4xx/405.
 */
export async function connectMcp(
  server: ResolvedMcpServer,
): Promise<McpConnection> {
  // Untrusted (arbitrary) servers get the per-request SSRF-guarded fetch;
  // catalog hosts skip DNS-level checks but still ride normal fetch.
  if (!server.trusted) {
    await assertPublicHost(server.url);
  }
  const fetchImpl = server.trusted ? undefined : guardedFetch();

  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');

  const client = new Client({
    name: 'msf-ai-assistant',
    version: '1.0.0',
  });

  const makeTransport = async (kind: 'streamable-http' | 'sse') => {
    const url = new URL(server.url);
    const requestInit = { headers: authHeaders(server) };
    if (kind === 'streamable-http') {
      const { StreamableHTTPClientTransport } =
        await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
      return new StreamableHTTPClientTransport(url, {
        requestInit,
        fetch: fetchImpl,
      });
    }
    const { SSEClientTransport } =
      await import('@modelcontextprotocol/sdk/client/sse.js');
    return new SSEClientTransport(url, { requestInit, fetch: fetchImpl });
  };

  const order: Array<'streamable-http' | 'sse'> =
    server.transport === 'sse'
      ? ['sse', 'streamable-http']
      : ['streamable-http', 'sse'];

  let lastError: unknown;
  for (const kind of order) {
    try {
      const transport = await makeTransport(kind);
      await withTimeout(
        client.connect(transport),
        CONNECT_TIMEOUT_MS,
        'MCP connect timed out',
      );
      return wrapClient(client);
    } catch (error) {
      lastError = error;
      // Fall through to the alternate transport.
    }
  }
  throw sanitizeError(lastError, server.label);
}

function wrapClient(client: {
  listTools: () => Promise<{ tools: unknown[] }>;
  getInstructions?: () => string | undefined;
  callTool: (
    params: { name: string; arguments?: Record<string, unknown> },
    resultSchema?: undefined,
    options?: { timeout?: number },
  ) => Promise<unknown>;
  close: () => Promise<void>;
}): McpConnection {
  return {
    getInstructions() {
      try {
        const instructions = client.getInstructions?.();
        return typeof instructions === 'string' && instructions.trim()
          ? instructions
          : undefined;
      } catch {
        // The SDK throws if called before initialize completes; a missing
        // instructions field must never break a connection.
        return undefined;
      }
    },

    async listTools() {
      const result = await withTimeout(
        client.listTools(),
        DEFAULT_CALL_TIMEOUT_MS,
        'MCP listTools timed out',
      );
      return (result.tools ?? []).map((tool) => {
        const t = tool as Record<string, unknown>;
        return {
          name: String(t.name ?? ''),
          description:
            typeof t.description === 'string' ? t.description : undefined,
          inputSchema:
            t.inputSchema && typeof t.inputSchema === 'object'
              ? (t.inputSchema as Record<string, unknown>)
              : { type: 'object', properties: {} },
        };
      });
    },

    async callTool(name, args, timeoutMs = DEFAULT_CALL_TIMEOUT_MS) {
      const result = (await client.callTool(
        {
          name,
          arguments: (args ?? {}) as Record<string, unknown>,
        },
        undefined,
        { timeout: timeoutMs },
      )) as Record<string, unknown>;
      return {
        text: toolResultToText(result),
        isError: result.isError === true,
        ...(isPlainObject(result.structuredContent) && {
          structuredContent: result.structuredContent,
        }),
      };
    },

    async close() {
      try {
        await client.close();
      } catch {
        // Closing failures are irrelevant — the request is done either way.
      }
    },
  };
}

async function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  message: string,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Errors from the SDK can embed request details; rethrow with a message that
 * is safe to log and to surface to the client (never includes headers/token).
 */
function sanitizeError(error: unknown, serverLabel: string): Error {
  const raw = error instanceof Error ? error.message : String(error);
  const status = raw.match(/\b(401|403|404|405|429|5\d\d)\b/)?.[1];
  const kind = raw.toLowerCase().includes('timed out')
    ? 'timeout'
    : status
      ? `HTTP ${status}`
      : 'connection error';
  return new Error(`MCP server "${serverLabel}" unreachable (${kind})`);
}
