import type {
  McpConnectorTemplate,
  McpTemplateAudience,
} from '@/config/mcpConnectorPresets';

/**
 * Invented connector templates for tests. "Lumenhall" is not a real vendor
 * and `lumenhall-cloud.example` is a reserved documentation domain: nothing
 * here describes a product, so a test can never pass because of real data.
 */

/** The only host suffix the invented templates allow. */
export const LUMENHALL_HOST_SUFFIX = 'lumenhall-cloud.example';

/**
 * A workspace-plus-surface template: the user types a whole workspace host.
 * Its field pattern is deliberately wide open (`.+`), so every host rejection
 * in the tests is the work of the kind rules and the suffix check, not of a
 * pattern that happened to be strict.
 *
 * No dynamic client registration, and explicit OAuth endpoints.
 */
export const LUMENHALL_TEMPLATE: McpConnectorTemplate = {
  key: 'lumenhall',
  label: 'Lumenhall',
  description: 'Query Lumenhall workspaces.',
  setupHint:
    'Register an app in the Lumenhall console with this app as its callback.',
  audiences: ['admin', 'individual'],
  fields: [
    {
      key: 'workspace',
      kind: 'hostname',
      label: 'Workspace host',
      help: 'The host of your workspace, without https://.',
      placeholder: 'acme.lumenhall-cloud.example',
      pattern: '.+',
      required: true,
    },
    {
      key: 'notebook',
      kind: 'pathSegment',
      label: 'Notebook ID',
      pattern: '[a-z0-9_]{1,12}',
      required: true,
    },
    {
      key: 'tenant',
      kind: 'queryValue',
      label: 'Tenant number',
      pattern: '[0-9]{1,8}',
      required: false,
      // A pasted workspace address carries it as `?t=<number>`.
      pastedUrlQueryParameter: 't',
    },
  ],
  surfaces: [
    {
      key: 'search',
      label: 'Search',
      urlTemplate: 'https://{workspace}/api/mcp/search',
      transport: 'streamable-http',
      maturity: 'ga',
      oauthScopes: ['search.read'],
    },
    {
      key: 'notebook',
      label: 'Notebook',
      urlTemplate:
        'https://{workspace}/api/mcp/notebooks/{notebook}?view=mcp&tenant={tenant}',
      transport: 'sse',
      maturity: 'beta',
      oauthScopes: ['notebook.run', 'offline_access'],
      warning: 'Notebook tools can change data in the workspace.',
      metadata: {
        startPollPairs: [
          {
            startTool: 'notebook_run',
            pollTool: 'notebook_poll',
            pollArguments: [
              {
                argument: 'run_id',
                fromResult: {
                  pointers: ['/run/id', '/run_id'],
                  textPattern: 'run id: ([A-Za-z0-9-]+)',
                },
              },
              { argument: 'notebook', fromStartArgument: 'notebook' },
            ],
            status: {
              value: {
                pointers: ['/run/state', '/state'],
                textPattern: 'state: ([A-Za-z_]+)',
              },
              running: ['queued', 'running'],
              failed: ['failed', 'cancelled'],
            },
            cancelTool: 'notebook_cancel',
          },
        ],
      },
    },
  ],
  allowedHostSuffixes: [LUMENHALL_HOST_SUFFIX],
  authStyles: ['oauth', 'bearer'],
  allowDynamicClientRegistration: false,
  oauthEndpoints: {
    authorizationUrlTemplate: 'https://{workspace}/oidc/authorize',
    tokenUrlTemplate: 'https://{workspace}/oidc/token',
  },
  tokenHelpUrl: 'https://docs.lumenhall-cloud.example/tokens',
  tokenHelpUrlsByHostSuffix: [
    {
      hostSuffix: 'east.lumenhall-cloud.example',
      url: 'https://docs.lumenhall-cloud.example/east/tokens',
    },
  ],
};

/**
 * A one-label template: the tenant is a single DNS label under a fixed host.
 * Dynamic client registration is allowed and no OAuth endpoints are spelled
 * out, so sign-in goes through ordinary discovery.
 */
export const LUMENHALL_REGIONAL_TEMPLATE: McpConnectorTemplate = {
  key: 'lumenhall-regional',
  label: 'Lumenhall Regional',
  description: 'Query a regional Lumenhall tenant.',
  setupHint: 'Ask your Lumenhall administrator for the tenant name.',
  audiences: ['individual'],
  fields: [
    {
      key: 'tenant',
      kind: 'hostLabel',
      label: 'Tenant name',
      pattern: '[a-z][a-z0-9-]{2,9}',
      required: true,
    },
    {
      key: 'apppath',
      kind: 'path',
      label: 'App path',
      pattern: '[a-z0-9/_-]+',
      required: true,
      maxLength: 20,
    },
  ],
  surfaces: [
    {
      key: 'tenant',
      label: 'Tenant tools',
      urlTemplate: 'https://{tenant}.api.lumenhall-cloud.example/mcp',
      transport: 'streamable-http',
      maturity: 'preview',
    },
    {
      key: 'app',
      label: 'Hosted app',
      urlTemplate: 'https://{tenant}.api.lumenhall-cloud.example/{apppath}',
      transport: 'streamable-http',
      maturity: 'ga',
    },
  ],
  allowedHostSuffixes: [LUMENHALL_HOST_SUFFIX],
  authStyles: ['oauth'],
  allowDynamicClientRegistration: true,
};

export const TEST_CONNECTOR_TEMPLATES: readonly McpConnectorTemplate[] = [
  LUMENHALL_TEMPLATE,
  LUMENHALL_REGIONAL_TEMPLATE,
];

/**
 * Module replacement for `@/config/mcpConnectorPresets` that adds the
 * invented templates to the shipped ones. Use from a `vi.mock` factory:
 *
 * @example
 * vi.mock('@/config/mcpConnectorPresets', async (importOriginal) => {
 *   const { withTestConnectorTemplates } =
 *     await import('@/__tests__/fixtures/mcp/connectorTemplates');
 *   return withTestConnectorTemplates(await importOriginal());
 * });
 *
 * @param actual - The real module.
 * @returns The module with the test templates added to every lookup.
 */
export function withTestConnectorTemplates(
  actual: typeof import('@/config/mcpConnectorPresets'),
): typeof import('@/config/mcpConnectorPresets') {
  const templates = [
    ...actual.MCP_CONNECTOR_TEMPLATES,
    ...TEST_CONNECTOR_TEMPLATES,
  ];
  return {
    ...actual,
    MCP_CONNECTOR_TEMPLATES: templates,
    getConnectorTemplate: (key: string) =>
      templates.find((template) => template.key === key),
    getConnectorTemplatesFor: (audience: McpTemplateAudience) =>
      templates.filter((template) => template.audiences.includes(audience)),
  };
}
