import {
  connectMcp,
  toolResultToText,
} from '@/lib/services/mcp/McpClientService';
import { truncateToolOutput } from '@/lib/services/mcp/mcpEventMappers';
import {
  MAX_MODEL_TOOL_RESULT_CHARS,
  capToolResultForModel,
} from '@/lib/services/mcp/toolLoopCore';

import { ResolvedMcpServer } from '@/config/mcpCatalog';
import { describe, expect, it, vi } from 'vitest';

const mockSdkCallTool = vi.hoisted(() => vi.fn());
vi.mock('@modelcontextprotocol/sdk/client/index.js', () => ({
  Client: class {
    connect = async () => {};
    callTool = mockSdkCallTool;
    close = async () => {};
  },
}));
vi.mock('@modelcontextprotocol/sdk/client/streamableHttp.js', () => ({
  StreamableHTTPClientTransport: class {},
}));

/** A catalog-style server: trusted, so no DNS lookup is made. */
const server: ResolvedMcpServer = {
  id: 'lumenhall',
  label: 'Lumenhall',
  url: 'https://acme.lumenhall-cloud.example/api/mcp/search',
  transport: 'streamable-http',
  auth: { style: 'none' },
  trusted: true,
};

/**
 * What a `tools/call` result becomes as text. Before this, only text blocks
 * were kept, so a tool answering in `structuredContent` alone produced an
 * empty result.
 */
describe('toolResultToText', () => {
  const structuredContent = { rows: [{ region: 'North', total: 12 }] };

  it('keeps a text-only result exactly as its text blocks', () => {
    expect(
      toolResultToText({
        content: [
          { type: 'text', text: 'first' },
          { type: 'text', text: 'second' },
        ],
      }),
    ).toBe('first\nsecond');
  });

  it('renders a structured-only result as compact JSON', () => {
    expect(toolResultToText({ content: [], structuredContent })).toBe(
      '{"rows":[{"region":"North","total":12}]}',
    );
    // No content array at all is the same case.
    expect(toolResultToText({ structuredContent })).toBe(
      '{"rows":[{"region":"North","total":12}]}',
    );
  });

  it('stays text first when a result has both', () => {
    expect(
      toolResultToText({
        content: [{ type: 'text', text: 'Twelve in the North.' }],
        structuredContent,
      }),
    ).toBe('Twelve in the North.');
  });

  it('describes non-text blocks beside text, as before', () => {
    expect(
      toolResultToText({
        content: [
          { type: 'text', text: 'chart attached' },
          { type: 'image', data: 'AAAA', mimeType: 'image/png' },
        ],
        structuredContent,
      }),
    ).toBe('chart attached\n[image content]');
  });

  it('is empty for a result that carries nothing', () => {
    expect(toolResultToText({})).toBe('');
    expect(toolResultToText({ content: [] })).toBe('');
    expect(toolResultToText({ content: [], structuredContent: null })).toBe('');
  });

  it('uses structured content when the only text block is blank', () => {
    expect(
      toolResultToText({
        content: [{ type: 'text', text: '  ' }],
        structuredContent,
      }),
    ).toBe('{"rows":[{"region":"North","total":12}]}');
  });

  it('reads the text of an embedded resource when there is no text block', () => {
    expect(
      toolResultToText({
        content: [
          {
            type: 'resource',
            resource: {
              uri: 'lumenhall://reports/7',
              mimeType: 'text/csv',
              text: 'region,total\nNorth,12',
            },
          },
        ],
      }),
    ).toBe('region,total\nNorth,12');
  });

  it('describes a binary resource and other blocks instead of dropping them', () => {
    expect(
      toolResultToText({
        content: [
          { type: 'resource', resource: { uri: 'x://y', blob: 'AAAA' } },
          { type: 'image', data: 'AAAA', mimeType: 'image/png' },
        ],
        structuredContent,
      }),
    ).toBe(
      '{"rows":[{"region":"North","total":12}]}\n[resource content]\n[image content]',
    );
  });

  it('ignores structured content that is not an object', () => {
    expect(toolResultToText({ structuredContent: ['a'] })).toBe('');
    expect(toolResultToText({ structuredContent: 'text' })).toBe('');
  });

  it('leaves a large structured result to the existing caps', () => {
    const rendered = toolResultToText({
      structuredContent: { blob: 'x'.repeat(MAX_MODEL_TOOL_RESULT_CHARS * 2) },
    });
    expect(rendered.length).toBeGreaterThan(MAX_MODEL_TOOL_RESULT_CHARS);
    const forModel = capToolResultForModel(rendered);
    expect(forModel.slice(0, MAX_MODEL_TOOL_RESULT_CHARS)).toBe(
      rendered.slice(0, MAX_MODEL_TOOL_RESULT_CHARS),
    );
    expect(forModel).toContain('[Tool result truncated');
    expect(truncateToolOutput(rendered).length).toBeLessThan(
      MAX_MODEL_TOOL_RESULT_CHARS,
    );
  });
});

describe('callTool on a connection', () => {
  it('returns structured-only results as text and keeps the structured content', async () => {
    mockSdkCallTool.mockResolvedValueOnce({
      content: [],
      structuredContent: { run: { id: 'run-7', state: 'QUEUED' } },
    });
    const connection = await connectMcp(server);

    await expect(connection.callTool('notebook_run', {})).resolves.toEqual({
      text: '{"run":{"id":"run-7","state":"QUEUED"}}',
      isError: false,
      structuredContent: { run: { id: 'run-7', state: 'QUEUED' } },
    });
  });

  it('returns a text result as before, with no structured content field', async () => {
    mockSdkCallTool.mockResolvedValueOnce({
      content: [{ type: 'text', text: '3 notes' }],
      isError: true,
    });
    const connection = await connectMcp(server);

    await expect(connection.callTool('search_notes', {})).resolves.toEqual({
      text: '3 notes',
      isError: true,
    });
  });
});
