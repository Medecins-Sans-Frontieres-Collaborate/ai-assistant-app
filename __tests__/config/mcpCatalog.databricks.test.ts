import { isHttpsPublicShapedUrl } from '@/lib/utils/server/net/publicUrlGuard';
import {
  describeTemplateProblems,
  expandConnectorTemplate,
  getSurfaceFields,
} from '@/lib/utils/shared/mcp/connectorTemplate';

import { McpServerRequestEntry } from '@/types/mcp';

import {
  getServerTemplateSurface,
  resolveMcpServers,
  resolveTemplateInstance,
} from '@/config/mcpCatalog';
import {
  McpConnectorTemplate,
  getConnectorTemplate,
  getConnectorTemplatesFor,
} from '@/config/mcpConnectorPresets';
import { describe, expect, it } from 'vitest';

/**
 * The shipped Databricks template, expanded with invented values. The hosts
 * follow the documented shapes of the three clouds; none names a real
 * workspace, and no credential here is real.
 */

const AZURE_HOST = 'adb-1234567890123456.7.azuredatabricks.net';
const AWS_HOST = 'dbc-a1b2c3d4-e5f6.cloud.databricks.com';
const GCP_HOST = '8757561887652360.0.gcp.databricks.com';
const WORKSPACE_ID = '1234567890123456';

function databricks(): McpConnectorTemplate {
  const template = getConnectorTemplate('databricks');
  if (!template) throw new Error('the Databricks template is not shipped');
  return template;
}

function expand(
  surfaceKey: string,
  fieldValues: Record<string, string>,
  audience: 'admin' | 'individual' = 'individual',
) {
  return expandConnectorTemplate(databricks(), {
    surfaceKey,
    fieldValues,
    audience,
  });
}

/** Every surface with realistic values and the address they must give. */
const SURFACE_CASES: ReadonlyArray<{
  surface: string;
  fields: Record<string, string>;
  url: string;
  scopes: string[];
  maturity: 'ga' | 'preview' | 'beta';
}> = [
  {
    surface: 'genie',
    fields: { 'workspace-host': AZURE_HOST, 'workspace-id': WORKSPACE_ID },
    url: `https://${AZURE_HOST}/ai-gateway/mcp-services/system.ai.genie_one_mcp?o=${WORKSPACE_ID}`,
    scopes: ['ai-gateway', 'offline_access'],
    maturity: 'ga',
  },
  {
    surface: 'genie-agent',
    fields: {
      'workspace-host': AZURE_HOST,
      'genie-agent-id': '01f0a1b2c3d4e5f60718293a4b5c6d7e',
    },
    url: `https://${AZURE_HOST}/api/2.0/mcp/genie/01f0a1b2c3d4e5f60718293a4b5c6d7e`,
    scopes: ['genie', 'offline_access'],
    maturity: 'preview',
  },
  {
    surface: 'sql',
    fields: { 'workspace-host': AWS_HOST, 'workspace-id': WORKSPACE_ID },
    url: `https://${AWS_HOST}/ai-gateway/mcp-services/system.ai.dbsql?o=${WORKSPACE_ID}`,
    scopes: ['ai-gateway', 'offline_access'],
    maturity: 'beta',
  },
  {
    surface: 'ai-search',
    fields: {
      'workspace-host': GCP_HOST,
      catalog: 'main',
      schema: 'support',
      index: 'product_docs_index',
    },
    url: `https://${GCP_HOST}/api/2.0/mcp/ai-search/main/support/product_docs_index`,
    scopes: ['ai-search', 'offline_access'],
    maturity: 'preview',
  },
  {
    surface: 'uc-function',
    fields: {
      'workspace-host': AZURE_HOST,
      catalog: 'main',
      schema: 'tools',
      function: 'lookup_customer',
    },
    url: `https://${AZURE_HOST}/api/2.0/mcp/functions/main/tools/lookup_customer`,
    scopes: ['unity-catalog', 'offline_access'],
    maturity: 'preview',
  },
  {
    surface: 'custom',
    fields: {
      'workspace-host': AZURE_HOST,
      'workspace-id': WORKSPACE_ID,
      'server-path': 'ai-gateway/mcp-services/main.tools.ticket_service',
    },
    url: `https://${AZURE_HOST}/ai-gateway/mcp-services/main.tools.ticket_service?o=${WORKSPACE_ID}`,
    scopes: ['ai-gateway', 'offline_access'],
    maturity: 'ga',
  },
];

describe('the Databricks template definition', () => {
  it('is well formed and offered to admins and to individuals', () => {
    expect(describeTemplateProblems(databricks())).toEqual([]);
    expect(getConnectorTemplatesFor('admin')).toContain(databricks());
    expect(getConnectorTemplatesFor('individual')).toContain(databricks());
  });

  it('has the six surfaces, Genie first, and a case here for each', () => {
    const keys = databricks().surfaces.map((surface) => surface.key);
    expect(keys).toEqual([
      'genie',
      'genie-agent',
      'sql',
      'ai-search',
      'uc-function',
      'custom',
    ]);
    expect(SURFACE_CASES.map((item) => item.surface)).toEqual(keys);
  });

  it('never registers a client on the fly and offers sign-in before a token', () => {
    expect(databricks().allowDynamicClientRegistration).toBe(false);
    expect(databricks().authStyles).toEqual(['oauth', 'bearer']);
    expect(databricks().bearerNote).toBeDefined();
    expect(databricks().dataNotice).toBeDefined();
  });

  it('asks for an acknowledgement on the Beta surface only, next to a warning', () => {
    const asking = databricks().surfaces.filter(
      (surface) => surface.acknowledgement,
    );
    expect(asking.map((surface) => surface.key)).toEqual(['sql']);
    expect(asking[0].maturity).toBe('beta');
    expect(asking[0].warning).toBeDefined();
  });

  it('asks each surface only for the fields its address uses', () => {
    const fieldKeys = (surfaceKey: string): string[] => {
      const surface = databricks().surfaces.find((s) => s.key === surfaceKey);
      if (!surface) throw new Error(`no surface ${surfaceKey}`);
      return getSurfaceFields(databricks(), surface).map((f) => f.key);
    };
    expect(fieldKeys('genie')).toEqual(['workspace-host', 'workspace-id']);
    expect(fieldKeys('genie-agent')).toEqual([
      'workspace-host',
      'genie-agent-id',
    ]);
    expect(fieldKeys('ai-search')).toEqual([
      'workspace-host',
      'catalog',
      'schema',
      'index',
    ]);
    expect(fieldKeys('uc-function')).toEqual([
      'workspace-host',
      'catalog',
      'schema',
      'function',
    ]);
  });
});

describe('Databricks template expansion', () => {
  it.each(SURFACE_CASES)(
    'builds the $surface address, scopes and sign-in endpoints',
    ({ surface, fields, url, scopes, maturity }) => {
      const result = expand(surface, fields);
      if (!result.ok) throw new Error(JSON.stringify(result));

      expect(result.url).toBe(url);
      expect(result.transport).toBe('streamable-http');
      expect(result.oauthScopes).toEqual(scopes);
      expect(result.surface.maturity).toBe(maturity);
      const host = fields['workspace-host'];
      expect(result.oauthEndpoints).toEqual({
        authorizationUrl: `https://${host}/oidc/v1/authorize`,
        tokenUrl: `https://${host}/oidc/v1/token`,
      });
    },
  );

  it('lowercases a host typed in capitals', () => {
    const result = expand('genie', {
      'workspace-host': 'ADB-1234567890123456.7.AzureDatabricks.net',
      'workspace-id': WORKSPACE_ID,
    });
    expect(result.ok && new URL(result.url).hostname).toBe(AZURE_HOST);
  });

  it.each([
    ['Azure', AZURE_HOST],
    ['AWS', AWS_HOST],
    ['Google Cloud', GCP_HOST],
  ])('accepts a %s workspace host', (_cloud, host) => {
    const result = expand('genie', {
      'workspace-host': host,
      'workspace-id': WORKSPACE_ID,
    });
    expect(result.ok).toBe(true);
  });

  it.each([
    // Lookalikes of each cloud's suffix.
    ['Azure', 'adb-1234567890123456.7.azuredatabricks.net.attacker.example'],
    ['Azure', 'adb-1234567890123456.7.evil-azuredatabricks.net'],
    ['Azure', 'azuredatabricks.net.attacker.example'],
    ['AWS', 'dbc-a1b2c3d4-e5f6.cloud.databricks.com.attacker.example'],
    ['AWS', 'dbc-a1b2c3d4-e5f6.evilcloud.databricks.com.attacker.example'],
    ['AWS', 'dbc-a1b2c3d4-e5f6.cloud-databricks.com'],
    ['Google Cloud', '8757561887652360.0.gcp.databricks.com.attacker.example'],
    ['Google Cloud', '8757561887652360.0.xgcp.databricks.com'],
    // Hosts of the vendor that are not a workspace of a listed cloud.
    ['none', 'accounts.databricks.com'],
    ['none', 'acme.databricks.com'],
    ['none', 'mcp-my-server-1234567890123456.7.azure.databricksapps.com'],
    ['none', 'attacker.example'],
  ])('refuses the %s lookalike or unlisted host %s', (_cloud, host) => {
    const result = expand('genie', {
      'workspace-host': host,
      'workspace-id': WORKSPACE_ID,
    });
    expect(result).toEqual({ ok: false, code: 'host_not_allowed' });
  });

  it.each([
    `${AZURE_HOST}:8443`,
    `user@${AZURE_HOST}`,
    `${AZURE_HOST}/redirect`,
    `https://${AZURE_HOST}`,
    `${AZURE_HOST}?o=1`,
    '10.0.0.7',
  ])('refuses the malformed host value %s as an invalid field', (host) => {
    const result = expand('genie', {
      'workspace-host': host,
      'workspace-id': WORKSPACE_ID,
    });
    expect(result).toMatchObject({
      ok: false,
      code: 'invalid_fields',
      fieldErrors: { 'workspace-host': expect.any(String) },
    });
  });

  it.each([
    ['genie', 'workspace-id', '12345abc'],
    ['genie', 'workspace-id', '1&x=2'],
    ['genie-agent', 'genie-agent-id', '01f0/../sql'],
    ['genie-agent', 'genie-agent-id', '01f0?x'],
    ['ai-search', 'catalog', 'main.support'],
    ['ai-search', 'index', '..'],
    ['uc-function', 'function', 'lookup customer'],
    ['custom', 'server-path', '/ai-gateway/mcp-services/a.b.c'],
    ['custom', 'server-path', 'ai-gateway/../api/2.0/token/create'],
    ['custom', 'server-path', 'ai-gateway/mcp-services/a.b.c?x=1'],
    ['custom', 'server-path', 'ai-gateway/%2e%2e/x'],
  ])('refuses %s with %s = %s', (surface, fieldKey, value) => {
    const valid = SURFACE_CASES.find((item) => item.surface === surface);
    if (!valid) throw new Error(`no case for ${surface}`);
    const result = expand(surface, { ...valid.fields, [fieldKey]: value });
    expect(result).toMatchObject({
      ok: false,
      code: 'invalid_fields',
      fieldErrors: { [fieldKey]: expect.any(String) },
    });
  });

  describe('the workspace ID is optional', () => {
    it.each([
      [
        'genie',
        '/ai-gateway/mcp-services/system.ai.genie_one_mcp',
        {} as Record<string, string>,
      ],
      ['sql', '/ai-gateway/mcp-services/system.ai.dbsql', {}],
      [
        'custom',
        '/ai-gateway/mcp-services/main.tools.ticket_service',
        { 'server-path': 'ai-gateway/mcp-services/main.tools.ticket_service' },
      ],
    ])(
      'builds the %s address without a query when it is left blank',
      (surface, path, extra) => {
        // An AWS address may show no o= at all.
        const result = expand(surface, {
          'workspace-host': AWS_HOST,
          ...extra,
        });
        if (!result.ok) throw new Error(JSON.stringify(result));
        expect(result.url).toBe(`https://${AWS_HOST}${path}`);
        expect(result.fieldValues['workspace-id']).toBe('');
      },
    );

    it('still adds o= when a number is given, and still refuses a non-number', () => {
      const given = expand('genie', {
        'workspace-host': AWS_HOST,
        'workspace-id': '0',
      });
      expect(given.ok && new URL(given.url).search).toBe('?o=0');
      expect(
        expand('genie', { 'workspace-host': AWS_HOST, 'workspace-id': 'abc' }),
      ).toMatchObject({
        ok: false,
        fieldErrors: { 'workspace-id': 'pattern' },
      });
    });
  });

  describe('the custom surface cannot stand in for a dedicated one', () => {
    const customWith = (serverPath: string) =>
      expand('custom', {
        'workspace-host': AZURE_HOST,
        'workspace-id': WORKSPACE_ID,
        'server-path': serverPath,
      });

    it.each([
      ['ai-gateway/mcp-services/system.ai.dbsql', 'sql'],
      // Unity Catalog names do not depend on letter case.
      ['ai-gateway/mcp-services/SYSTEM.AI.DBSQL', 'sql'],
      ['AI-Gateway/MCP-Services/System.Ai.Dbsql', 'sql'],
      // The workspace's managed SQL endpoint: a second address for SQL.
      ['api/2.0/mcp/sql', 'sql'],
      ['API/2.0/MCP/SQL', 'sql'],
      ['ai-gateway/mcp-services/system.ai.genie_one_mcp', 'genie'],
      ['api/2.0/mcp/genie/01f0a1b2c3d4e5f60718293a4b5c6d7e', 'genie-agent'],
      ['api/2.0/mcp/ai-search/main/support/product_docs_index', 'ai-search'],
      ['api/2.0/mcp/functions/main/tools/lookup_customer', 'uc-function'],
    ])('refuses the server path %s and names %s', (serverPath, owner) => {
      expect(customWith(serverPath)).toEqual({
        ok: false,
        code: 'invalid_fields',
        fieldErrors: { 'server-path': 'reserved' },
        conflictingSurfaceKey: owner,
      });
    });

    it.each([
      'ai-gateway/mcp-services/main.tools.ticket_service',
      // Near a dedicated address, and not it.
      'ai-gateway/mcp-services/system.ai.dbsql2',
      'ai-gateway/mcp-services/system.ai.dbsql/extra',
      'api/2.0/mcp/genie',
      // Near the second SQL address, and not it.
      'api/2.0/mcp/sql2',
      'api/2.0/mcp/sql/extra',
    ])('accepts the server path %s', (serverPath) => {
      expect(customWith(serverPath).ok).toBe(true);
    });

    it('is refused by the server for a stored instance as well', () => {
      const instance = resolveTemplateInstance(
        {
          key: 'databricks',
          surface: 'custom',
          fields: {
            'workspace-host': AZURE_HOST,
            'server-path': 'ai-gateway/mcp-services/system.ai.dbsql',
          },
        },
        isHttpsPublicShapedUrl,
      );
      expect(instance).toMatchObject({ ok: false, code: 'invalid_fields' });
    });
  });

  it('reports every missing field of a surface', () => {
    expect(expand('ai-search', { 'workspace-host': AZURE_HOST })).toEqual({
      ok: false,
      code: 'invalid_fields',
      fieldErrors: {
        catalog: 'required',
        schema: 'required',
        index: 'required',
      },
    });
  });

  it('holds an admin to the same host list', () => {
    const result = expand(
      'genie',
      { 'workspace-host': 'attacker.example', 'workspace-id': WORKSPACE_ID },
      'admin',
    );
    expect(result).toEqual({ ok: false, code: 'host_not_allowed' });
  });
});

describe('a user Databricks instance, as the server resolves it', () => {
  const reference = {
    key: 'databricks',
    surface: 'sql',
    fields: { 'workspace-host': AZURE_HOST, 'workspace-id': WORKSPACE_ID },
  };

  it('derives the sign-in policy from the template: listed scopes, no registration', () => {
    const instance = resolveTemplateInstance(reference, isHttpsPublicShapedUrl);
    if (!instance.ok) throw new Error(JSON.stringify(instance));

    expect(instance.oauthPolicy).toEqual({
      allowed: true,
      scopes: ['ai-gateway', 'offline_access'],
      allowDynamicClientRegistration: false,
    });
    expect(instance.auth).toEqual({ style: 'bearer' });
    expect(instance.templateSurface).toEqual({
      templateKey: 'databricks',
      surfaceKey: 'sql',
    });
  });

  it('resolves as an untrusted server whose address ignores a client-sent url', () => {
    const entry: McpServerRequestEntry = {
      id: 'dbx-sql',
      name: 'Finance SQL',
      template: reference,
      url: 'https://attacker.example/mcp',
      authToken: 'invented-token-value',
    };
    const [resolved] = resolveMcpServers([entry], {
      allowCustom: true,
      isAllowedCustomUrl: isHttpsPublicShapedUrl,
    });

    expect(resolved.url).toBe(
      `https://${AZURE_HOST}/ai-gateway/mcp-services/system.ai.dbsql?o=${WORKSPACE_ID}`,
    );
    expect(resolved.trusted).toBe(false);
    expect(resolved.label).toBe('Finance SQL');
  });

  it('drops an instance on a host the template does not list', () => {
    const resolved = resolveMcpServers(
      [
        {
          id: 'dbx-bad',
          name: 'Lookalike',
          template: {
            ...reference,
            fields: {
              'workspace-host': 'adb-1.7.azuredatabricks.net.attacker.example',
              'workspace-id': WORKSPACE_ID,
            },
          },
        },
      ],
      { allowCustom: true, isAllowedCustomUrl: isHttpsPublicShapedUrl },
    );
    expect(resolved).toEqual([]);
  });

  it('is not resolvable while user-added servers are off', () => {
    const resolved = resolveMcpServers(
      [{ id: 'dbx-sql', name: 'Finance SQL', template: reference }],
      { allowCustom: false, isAllowedCustomUrl: isHttpsPublicShapedUrl },
    );
    expect(resolved).toEqual([]);
  });
});

describe('the start-and-poll pairs the Databricks surfaces declare', () => {
  const pairsOf = (surfaceKey: string) =>
    getServerTemplateSurface({
      templateSurface: { templateKey: 'databricks', surfaceKey },
    })?.surface.metadata?.startPollPairs ?? [];

  it('pairs genie_ask with genie_poll_response and a cancel tool', () => {
    expect(pairsOf('genie')).toEqual([
      {
        startTool: 'genie_ask',
        pollTool: 'genie_poll_response',
        pollArguments: [
          {
            argument: 'conversation_id',
            fromResult: { pointers: ['/conversation_id'] },
          },
          {
            argument: 'response_id',
            fromResult: { pointers: ['/response_id'] },
          },
        ],
        status: {
          value: { pointers: ['/status'] },
          running: ['in_progress'],
          failed: ['failed'],
        },
        cancelTool: 'genie_cancel_response',
      },
    ]);
  });

  it('pairs both SQL start tools with poll_sql_result, and has no cancel tool', () => {
    const pairs = pairsOf('sql');
    expect(pairs.map((pair) => pair.startTool)).toEqual([
      'execute_sql',
      'execute_sql_read_only',
    ]);
    for (const pair of pairs) {
      expect(pair.pollTool).toBe('poll_sql_result');
      expect(pair.pollArguments).toEqual([
        {
          argument: 'statement_id',
          fromResult: { pointers: ['/statement_id'] },
        },
      ]);
      expect(pair.status).toEqual({
        value: { pointers: ['/status/state'] },
        running: ['PENDING', 'RUNNING'],
        failed: ['FAILED', 'CANCELED'],
      });
      expect(pair.cancelTool).toBeUndefined();
    }
  });

  it('declares no pair where the documentation names no poll tool', () => {
    for (const key of ['genie-agent', 'ai-search', 'uc-function', 'custom']) {
      expect(pairsOf(key)).toEqual([]);
    }
  });
});
