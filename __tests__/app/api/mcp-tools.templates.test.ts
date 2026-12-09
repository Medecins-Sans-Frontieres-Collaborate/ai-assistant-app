import { connectMcp } from '@/lib/services/mcp/McpClientService';
import { clearToolSchemaCache } from '@/lib/services/mcp/toolSchemaCache';

import {
  createMockRequest,
  createMockSession,
  parseJsonResponse,
} from './helpers';

import { POST } from '@/app/api/mcp/tools/route';
import { resolveMcpServers } from '@/config/mcpCatalog';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Tool listing for a user's TEMPLATE INSTANCE, down to the connection: the
 * address handed to the MCP client is the one the template yields, and it
 * gets the same DNS check as any server the user named.
 */

const mockAuth = vi.hoisted(() => vi.fn());
const mockLookup = vi.hoisted(() => vi.fn());
const mockClientConnect = vi.hoisted(() => vi.fn());
const mockTransportUrls = vi.hoisted(() => [] as string[]);
type TransportFetch = (url: string, init?: RequestInit) => Promise<Response>;
const mockTransportFetches = vi.hoisted(
  () => [] as Array<TransportFetch | undefined>,
);
const mockEnv = vi.hoisted(() => ({ MCP_CUSTOM_SERVERS_ENABLED: true }));

vi.mock('@/auth', () => ({ auth: mockAuth }));
vi.mock('@/config/environment', () => ({ env: mockEnv }));
vi.mock('node:dns/promises', () => ({ lookup: mockLookup }));
vi.mock('@/lib/services/mcp/connectorResolution', () => ({
  createConnectorResolver: vi.fn(async () => () => null),
}));
vi.mock('@modelcontextprotocol/sdk/client/index.js', () => ({
  Client: class {
    connect = mockClientConnect;
    listTools = async () => ({
      tools: [{ name: 'search_notes', description: 'Search notes' }],
    });
    getInstructions = () => undefined;
    close = async () => {};
  },
}));
vi.mock('@modelcontextprotocol/sdk/client/streamableHttp.js', () => ({
  StreamableHTTPClientTransport: class {
    constructor(url: URL, options: { fetch?: TransportFetch }) {
      mockTransportUrls.push(url.toString());
      mockTransportFetches.push(options.fetch);
    }
  },
}));
vi.mock('@/config/mcpConnectorPresets', async (importOriginal) => {
  const { withTestConnectorTemplates } =
    await import('@/__tests__/fixtures/mcp/connectorTemplates');
  return withTestConnectorTemplates(
    await importOriginal<typeof import('@/config/mcpConnectorPresets')>(),
  );
});

const WORKSPACE = 'acme.lumenhall-cloud.example';
const SEARCH_URL = `https://${WORKSPACE}/api/mcp/search`;

function templateServer(workspace: string = WORKSPACE) {
  return {
    id: 'lumen1',
    name: 'My Lumenhall',
    template: { key: 'lumenhall', surface: 'search', fields: { workspace } },
    authToken: 'invented-token-value',
  };
}

describe('POST /api/mcp/tools for template instances', () => {
  let testUserNumber = 0;

  beforeEach(() => {
    vi.clearAllMocks();
    clearToolSchemaCache();
    mockTransportUrls.length = 0;
    mockEnv.MCP_CUSTOM_SERVERS_ENABLED = true;
    testUserNumber += 1;
    mockAuth.mockResolvedValue(
      createMockSession(`template-tools-user-${testUserNumber}`),
    );
    mockLookup.mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
    mockClientConnect.mockResolvedValue(undefined);
  });

  it('connects to the address the template yields, not one the client sent', async () => {
    const res = await POST(
      createMockRequest({
        method: 'POST',
        body: {
          server: { ...templateServer(), url: 'https://attacker.example/mcp' },
        },
      }),
    );
    const json = await parseJsonResponse(res);

    expect(res.status).toBe(200);
    expect(json.data.tools).toEqual([
      { name: 'search_notes', description: 'Search notes' },
    ]);
    expect(mockTransportUrls).toEqual([SEARCH_URL]);
    // Untrusted: the host was DNS-checked before connecting.
    expect(mockLookup).toHaveBeenCalledWith(WORKSPACE, { all: true });
    expect(JSON.stringify(json)).not.toContain('invented-token-value');
  });

  it.each([
    'evil-lumenhall-cloud.example',
    'evil.example-lumenhall-cloud.example',
    'acme.lumenhall-cloud.example.',
    'ACME.lumenhall-cloud.example:443',
  ])('rejects the workspace %s without connecting', async (workspace) => {
    const res = await POST(
      createMockRequest({
        method: 'POST',
        body: { server: templateServer(workspace) },
      }),
    );
    const json = await parseJsonResponse(res);

    expect(res.status).toBe(400);
    expect(json.details ?? json.error).toMatch(/not valid for this connector/);
    expect(mockLookup).not.toHaveBeenCalled();
    expect(mockTransportUrls).toEqual([]);
  });

  it('accepts an uppercase workspace and connects to the lowercase host', async () => {
    const res = await POST(
      createMockRequest({
        method: 'POST',
        body: { server: templateServer('ACME.Lumenhall-Cloud.Example') },
      }),
    );

    expect(res.status).toBe(200);
    expect(mockTransportUrls).toEqual([SEARCH_URL]);
  });

  it('is forbidden while MCP_CUSTOM_SERVERS_ENABLED is off', async () => {
    mockEnv.MCP_CUSTOM_SERVERS_ENABLED = false;

    const res = await POST(
      createMockRequest({ method: 'POST', body: { server: templateServer() } }),
    );

    expect(res.status).toBe(403);
    expect(mockTransportUrls).toEqual([]);
  });

  it('refuses to connect when the template host resolves to a private address', async () => {
    mockLookup.mockResolvedValue([{ address: '10.0.0.5', family: 4 }]);

    const res = await POST(
      createMockRequest({ method: 'POST', body: { server: templateServer() } }),
    );

    expect(res.status).toBe(502);
    expect(mockClientConnect).not.toHaveBeenCalled();
  });
});

describe('connectMcp with a resolved template instance', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockTransportUrls.length = 0;
    mockTransportFetches.length = 0;
    mockLookup.mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
    mockClientConnect.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('gives the transport a fetch that refuses redirects and re-checks every URL', async () => {
    const networkFetch = vi.fn(async () => new Response('ok'));
    vi.stubGlobal('fetch', networkFetch);
    const [resolved] = resolveMcpServers([templateServer()], {
      allowCustom: true,
      isAllowedCustomUrl: () => true,
    });
    expect(resolved.trusted).toBe(false);

    const connection = await connectMcp(resolved);
    await connection.close();

    expect(mockTransportUrls).toEqual([SEARCH_URL]);
    expect(mockLookup).toHaveBeenCalledWith(WORKSPACE, { all: true });

    const transportFetch = mockTransportFetches[0];
    expect(transportFetch).toBeTypeOf('function');
    await transportFetch?.(SEARCH_URL);
    expect(networkFetch).toHaveBeenCalledWith(
      SEARCH_URL,
      expect.objectContaining({ redirect: 'error' }),
    );
    // A follow-up request the server steers to is checked again.
    await expect(
      transportFetch?.('https://169.254.169.254/latest/meta-data'),
    ).rejects.toThrow(/non-public/i);
    expect(networkFetch).toHaveBeenCalledTimes(1);
  });
});
