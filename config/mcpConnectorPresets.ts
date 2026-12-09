/**
 * Connector templates: the starting points for MCP connectors whose address
 * differs per tenant (an account id in the hostname, a customer's own host, a
 * workspace plus one of several endpoints).
 *
 * These are NOT catalog entries: every one has a per-tenant URL, which is
 * exactly why they cannot live in MCP_CATALOG (whose `url` is a fixed string
 * shared by every deployment).
 *
 * A template is DATA. Everything that turns one into a URL lives in
 * `lib/utils/shared/mcp/connectorTemplate.ts` (pure, shared by both forms and
 * the server), and a new vendor or a new surface is an entry here, never code.
 *
 * Two audiences use a template, with different trust:
 *
 * - `admin`: the admin connector editor expands the template into its URL and
 *   OAuth endpoint boxes. The saved record is an ordinary admin-authored
 *   connector afterwards, validated by the admin API exactly as before, so for
 *   admins a template is a convenience and not a trust boundary.
 * - `individual`: a user creates their own instance. Here the template IS the
 *   trust boundary: the browser sends only the template key, the surface key
 *   and the field values, and the server rebuilds the URL, the OAuth endpoints
 *   and the scopes from this file (see `resolveTemplateInstance` in
 *   config/mcpCatalog.ts). Such a template must declare `allowedHostSuffixes`.
 *
 * URL template convention (stated once, cited by the expansion code): a token
 * is `{fieldKey}`, and the part of the URL it sits in must agree with the
 * field's `kind`: host kinds only in the hostname, path kinds only in the
 * path, `queryValue` only as a whole query value. Optional fields are only
 * legal as query values; a blank one drops its `name=value` pair.
 */

/** Literal English text, or a full messages key (for example `connectors.templates.x.label`). */
export type McpTemplateText = string | { messageKey: string };

export type McpTemplateTransport = 'streamable-http' | 'sse';
export type McpTemplateAuthStyle = 'none' | 'bearer' | 'oauth';
export type McpTemplateAudience = 'admin' | 'individual';

/** How finished the vendor says a surface is. Shown at setup and on the row. */
export type McpTemplateSurfaceMaturity = 'ga' | 'preview' | 'beta';

/**
 * Where a field's value may be placed, which fixes the characters it may hold
 * regardless of its own `pattern`:
 *
 * - `hostLabel`: exactly one DNS label (no dots).
 * - `hostname`: a whole hostname of two or more DNS labels.
 * - `pathSegment`: one path segment of URL-unreserved characters.
 * - `path`: several such segments joined by `/`.
 * - `queryValue`: one query value of URL-unreserved characters.
 */
export type McpTemplateFieldKind =
  | 'hostLabel'
  | 'hostname'
  | 'pathSegment'
  | 'path'
  | 'queryValue';

/** One value the person setting up the connector supplies. */
export interface McpConnectorTemplateField {
  /** Token name: `{key}` in the URL templates. */
  key: string;
  kind: McpTemplateFieldKind;
  label: McpTemplateText;
  /** Where to find the value; shown under the input. */
  help?: McpTemplateText;
  /** An example value, shown as the input placeholder (not translated). */
  placeholder?: string;
  /**
   * Regular expression SOURCE the whole (trimmed, and for host kinds
   * lowercased) value must match. Narrows the kind's own character rules;
   * it can never widen them.
   */
  pattern: string;
  /** Optional fields are only legal as query values. */
  required: boolean;
  /** Tighter length cap than the kind's default. */
  maxLength?: number;
  /**
   * When the person pastes a whole address into a `hostname` field of the
   * same surface, this field is filled from that address's query parameter
   * of this name, if it is still empty. A convenience of the forms only
   * (`normalizeTemplateFieldValues`): the value is validated like a typed
   * one, and the server never reads an address.
   */
  pastedUrlQueryParameter?: string;
}

/**
 * Where to read one value from a tool result. Declarative only: a template
 * never supplies code, and everything here is interpreted by
 * `lib/utils/shared/mcp/toolResultReader.ts`.
 */
export interface McpTemplateResultValue {
  /**
   * JSON pointers (RFC 6901, for example `/statement/id`) tried in order
   * against the result's structured content, or against its text when the
   * text is a JSON document. The first one that names a string, number or
   * boolean wins.
   */
  pointers: readonly string[];
  /**
   * Fallback regular expression SOURCE run over the result text when no
   * pointer matched; capture group 1 is the value.
   */
  textPattern?: string;
}

/** One argument of the poll (and cancel) call, and where its value comes from. */
export type McpTemplatePollArgument =
  | {
      /** Argument name on the poll tool. */
      argument: string;
      /** Read from the start tool's result (a job handle). */
      fromResult: McpTemplateResultValue;
    }
  | {
      argument: string;
      /** Copied from the approved start call's own argument of this name. */
      fromStartArgument: string;
    };

/** How a result says whether the job is still running. */
export interface McpTemplateJobStatus {
  value: McpTemplateResultValue;
  /** Status values (compared without case) that mean "poll again". */
  running: readonly string[];
  /** Status values (compared without case) that mean the job failed. */
  failed: readonly string[];
}

/**
 * A tool that starts a job and the tool that polls it for the result. The
 * tool loop follows the polls itself inside the user's one approved start
 * call (`lib/services/mcp/pollContinuation.ts`).
 *
 * Declaring a pair is a statement about the vendor's tools that the template
 * author must be able to stand behind: `pollTool` (and `cancelTool`) take
 * only the handle of the job the start call created, and the poll tool only
 * READS that job's result. Never declare a poll tool that can change data.
 *
 * Any status that is neither `running` nor `failed`, and a result whose
 * status cannot be read, counts as finished and is returned as it is.
 */
export interface McpTemplateStartPollPair {
  startTool: string;
  pollTool: string;
  /**
   * The arguments of every poll call, built by the server alone. At least
   * one must come from the start result.
   */
  pollArguments: readonly McpTemplatePollArgument[];
  status: McpTemplateJobStatus;
  /**
   * Called with the poll arguments when the turn is abandoned while the job
   * is still running. Never called when the time budget merely runs out.
   */
  cancelTool?: string;
}

/**
 * Facts about a surface's tools that later, generic mechanisms read. Nothing
 * here is consumed by the template expansion itself.
 */
export interface McpTemplateSurfaceMetadata {
  /** Start-then-poll tool pairs, for the tool loop's poll continuation. */
  startPollPairs?: readonly McpTemplateStartPollPair[];
}

/** One endpoint a template can point an instance at. */
export interface McpConnectorTemplateSurface {
  key: string;
  label: McpTemplateText;
  /** https URL with `{fieldKey}` tokens. */
  urlTemplate: string;
  transport: McpTemplateTransport;
  maturity: McpTemplateSurfaceMaturity;
  /** OAuth scopes the provider requires on the authorization request. */
  oauthScopes?: readonly string[];
  /** One line saying what this surface is and what it needs; shown at setup. */
  help?: McpTemplateText;
  /** Shown when this surface is chosen at setup. */
  warning?: McpTemplateText;
  /**
   * The wording of a checkbox the person must tick once, at setup, before a
   * connector on this surface can be saved. Use it with `warning` for a
   * surface whose risks the person has to accept knowingly. It gates the
   * forms only: it grants nothing and changes no tool handling.
   */
  acknowledgement?: McpTemplateText;
  /**
   * Other literal paths on the same host where the vendor serves what this
   * surface connects to. A surface with a free path may not be pointed at
   * one, exactly as it may not be pointed at this surface's own address, so
   * the label, warning and acknowledgement declared here cannot be skipped.
   * Each starts with "/" and holds no `{token}`.
   */
  equivalentPaths?: readonly string[];
  metadata?: McpTemplateSurfaceMetadata;
}

/** A help page that applies to hosts under one suffix. */
export interface McpTemplateHostHelpUrl {
  /** A host suffix, compared like `allowedHostSuffixes`. */
  hostSuffix: string;
  url: string;
}

/** Explicit OAuth endpoints for providers that publish no discovery. */
export interface McpTemplateOauthEndpoints {
  authorizationUrlTemplate: string;
  tokenUrlTemplate: string;
  /** Defaults to the token URL when absent. */
  refreshUrlTemplate?: string;
}

export interface McpConnectorTemplate {
  key: string;
  /** The vendor's name; not translated. */
  label: string;
  description: McpTemplateText;
  /** What has to be set up at the vendor first. */
  setupHint: McpTemplateText;
  /** Further things to know before setting up; shown as a list at setup. */
  notes?: readonly McpTemplateText[];
  /**
   * One line about where the connector's results go, shown at setup and on
   * every connector row made from this template.
   */
  dataNotice?: McpTemplateText;
  /** Shown at setup when the person chooses to paste a token (bearer style). */
  bearerNote?: McpTemplateText;
  /** Who may create a connector from this template. */
  audiences: readonly McpTemplateAudience[];
  fields: readonly McpConnectorTemplateField[];
  /** At least one; the first is the default. */
  surfaces: readonly McpConnectorTemplateSurface[];
  /**
   * Hostnames an expanded URL (and every expanded OAuth endpoint) may have:
   * the suffix itself or any subdomain of it, compared on label boundaries.
   * Empty means "any host", which is only legal for admin-only templates
   * (the admin API applies its own host rules to the saved record).
   */
  allowedHostSuffixes: readonly string[];
  /** Auth styles on offer; the first is the default. */
  authStyles: readonly McpTemplateAuthStyle[];
  /**
   * Whether dynamic client registration may be attempted when no client id
   * is available. False for providers that require a pre-registered app:
   * sign-in then refuses to start and says what is needed.
   */
  allowDynamicClientRegistration: boolean;
  oauthEndpoints?: McpTemplateOauthEndpoints;
  /** Where a user creates a token (bearer style). */
  tokenHelpUrl?: string;
  /**
   * Token instructions that differ by host, for a vendor that documents each
   * of its clouds separately: the first entry whose suffix the instance's
   * host matches wins, and `tokenHelpUrl` serves every other host. Read
   * through `getTemplateTokenHelpUrl`.
   */
  tokenHelpUrlsByHostSuffix?: readonly McpTemplateHostHelpUrl[];
}

export const MCP_CONNECTOR_TEMPLATES: readonly McpConnectorTemplate[] = [
  {
    key: 'netsuite',
    label: 'NetSuite',
    // The account id is part of the HOSTNAME, so every customer's endpoint
    // differs. https://docs.oracle.com/en/cloud/saas/netsuite/ns-online-help/article_4160616848.html
    audiences: ['admin'],
    fields: [
      {
        key: 'accountid',
        kind: 'hostLabel',
        label: { messageKey: 'connectors.templates.netsuite.accountIdLabel' },
        help: { messageKey: 'connectors.templates.netsuite.accountIdHelp' },
        placeholder: '1234567-sb1',
        // The hostname form of an account id: letters and digits, with a
        // hyphen where the account id shows an underscore (1234567_SB1).
        pattern: '[a-z0-9]+(?:-[a-z0-9]+)*',
        required: true,
      },
    ],
    surfaces: [
      {
        key: 'all',
        label: { messageKey: 'connectors.templates.netsuite.surfaceAll' },
        urlTemplate:
          'https://{accountid}.suitetalk.api.netsuite.com/services/mcp/v1/all',
        transport: 'streamable-http',
        maturity: 'ga',
        // REQUIRED: NetSuite rejects an authorize call ("Invalid login
        // attempt") whose scope is absent or not a subset of the integration
        // record's enabled scopes. 'mcp' = the AI Connector Service scope.
        oauthScopes: ['mcp'],
      },
    ],
    allowedHostSuffixes: ['netsuite.com'],
    // OAuth 2.0 authorization code + PKCE against a NetSuite integration
    // record. Administrator roles are blocked by NetSuite itself.
    authStyles: ['oauth'],
    // NetSuite has no dynamic client registration: the integration record
    // is the client.
    allowDynamicClientRegistration: false,
    // NetSuite publishes no OAuth discovery metadata, and its endpoints embed
    // the account id — spelled out here (mirroring Azure's connector template).
    // https://docs.oracle.com/en/cloud/saas/netsuite/ns-online-help/section_162730264820.html
    oauthEndpoints: {
      authorizationUrlTemplate:
        'https://{accountid}.app.netsuite.com/app/login/oauth2/authorize.nl',
      tokenUrlTemplate:
        'https://{accountid}.suitetalk.api.netsuite.com/services/rest/auth/oauth2/v1/token',
      // NetSuite refreshes against the same token endpoint.
      refreshUrlTemplate:
        'https://{accountid}.suitetalk.api.netsuite.com/services/rest/auth/oauth2/v1/token',
    },
    description: { messageKey: 'connectors.templates.netsuite.description' },
    setupHint: { messageKey: 'connectors.templates.netsuite.setupHint' },
  },
  {
    key: 'matomo',
    label: 'Matomo',
    // Self-hosted or Matomo Cloud — either way the host is the customer's.
    // https://matomo.org/faq/how-to/how-to-configure-the-matomo-mcp-server/
    audiences: ['admin'],
    fields: [
      {
        key: 'your-matomo-host',
        kind: 'hostname',
        label: { messageKey: 'connectors.templates.matomo.hostLabel' },
        help: { messageKey: 'connectors.templates.matomo.hostHelp' },
        placeholder: 'analytics.example.org',
        // The kind already limits this to a hostname; nothing narrower is
        // knowable for a customer-run host.
        pattern: '.+',
        required: true,
      },
    ],
    surfaces: [
      {
        key: 'reports',
        label: { messageKey: 'connectors.templates.matomo.surfaceReports' },
        urlTemplate:
          'https://{your-matomo-host}/index.php?module=API&method=McpServer.mcp&format=mcp',
        transport: 'streamable-http',
        maturity: 'ga',
      },
    ],
    // Any host: the customer runs it. Legal only because the template is
    // admin-only, where the admin API validates the saved URL.
    allowedHostSuffixes: [],
    // Matomo's own token_auth, pasted per user.
    authStyles: ['bearer'],
    allowDynamicClientRegistration: false,
    description: { messageKey: 'connectors.templates.matomo.description' },
    setupHint: { messageKey: 'connectors.templates.matomo.setupHint' },
  },
  {
    key: 'databricks',
    label: 'Databricks',
    // One workspace plus one of several MCP endpoints ("surfaces"). Every
    // fact below was read from the vendor's public documentation in
    // December 2026; the page is named beside each one. Anything the pages
    // do not state is marked UNVERIFIED and is built so that a wrong guess
    // ends in an error from the workspace, never in a request elsewhere:
    // every URL here is on the one host the person typed, and that host must
    // match `allowedHostSuffixes`.
    audiences: ['admin', 'individual'],
    fields: [
      {
        key: 'workspace-host',
        kind: 'hostname',
        label: {
          messageKey: 'connectors.templates.databricks.workspaceHostLabel',
        },
        help: {
          messageKey: 'connectors.templates.databricks.workspaceHostHelp',
        },
        // The Azure per-workspace form, from "Get identifiers for workspace
        // objects": adb-<workspace-id>.<random-number>.azuredatabricks.net
        placeholder: 'adb-1234567890123456.7.azuredatabricks.net',
        // The kind limits this to a hostname and the suffix list decides
        // which hosts; nothing narrower holds across the three clouds.
        pattern: '.+',
        required: true,
      },
      {
        key: 'workspace-id',
        kind: 'queryValue',
        label: {
          messageKey: 'connectors.templates.databricks.workspaceIdLabel',
        },
        help: {
          messageKey: 'connectors.templates.databricks.workspaceIdHelp',
        },
        placeholder: '1234567890123456',
        // "A workspace has a unique numerical workspace ID."
        pattern: '[0-9]{1,20}',
        // Optional: "Per-workspace URLs already identify the workspace, so
        // the o parameter is optional for them" ("Connect Claude desktop"),
        // and per-workspace hosts are the only ones `allowedHostSuffixes`
        // admits. An AWS or Google Cloud address may show no `o=` at all.
        // Left blank, the `o` pair is dropped from the address.
        required: false,
        // A pasted workspace address carries the id as `?o=<id>`.
        pastedUrlQueryParameter: 'o',
      },
      {
        key: 'genie-agent-id',
        kind: 'pathSegment',
        label: {
          messageKey: 'connectors.templates.databricks.genieAgentIdLabel',
        },
        help: {
          messageKey: 'connectors.templates.databricks.genieAgentIdHelp',
        },
        placeholder: '01f0a1b2c3d4e5f60718293a4b5c6d7e',
        // UNVERIFIED format: the documentation shows where to copy the id
        // from, not what it looks like, so only letters and digits are asked.
        pattern: '[A-Za-z0-9]{1,64}',
        required: true,
      },
      {
        key: 'catalog',
        kind: 'pathSegment',
        label: { messageKey: 'connectors.templates.databricks.catalogLabel' },
        help: { messageKey: 'connectors.templates.databricks.catalogHelp' },
        placeholder: 'main',
        // A name with a dot or another special character cannot be written
        // as one path segment, so it is refused here instead of misrouted.
        pattern: '[A-Za-z0-9_-]+',
        required: true,
      },
      {
        key: 'schema',
        kind: 'pathSegment',
        label: { messageKey: 'connectors.templates.databricks.schemaLabel' },
        placeholder: 'tools',
        pattern: '[A-Za-z0-9_-]+',
        required: true,
      },
      {
        key: 'index',
        kind: 'pathSegment',
        label: { messageKey: 'connectors.templates.databricks.indexLabel' },
        placeholder: 'product_docs_index',
        pattern: '[A-Za-z0-9_-]+',
        required: true,
      },
      {
        key: 'function',
        kind: 'pathSegment',
        label: { messageKey: 'connectors.templates.databricks.functionLabel' },
        placeholder: 'lookup_customer',
        pattern: '[A-Za-z0-9_-]+',
        required: true,
      },
      {
        key: 'server-path',
        kind: 'path',
        label: {
          messageKey: 'connectors.templates.databricks.serverPathLabel',
        },
        help: {
          messageKey: 'connectors.templates.databricks.serverPathHelp',
        },
        placeholder: 'ai-gateway/mcp-services/main.tools.ticket_service',
        // The kind already limits this to plain path segments (no dot
        // segments, no query, no encoded characters).
        pattern: '.+',
        required: true,
      },
    ],
    surfaces: [
      {
        // "Genie One MCP server": generally available; "Invoke the MCP at its
        // Unity Gateway URL, with its fully qualified Unity Catalog name in
        // the path and your workspace ID in the `o` query parameter"; OAuth
        // scope `ai-gateway`; streamable HTTP. Five tools at most (genie_ask,
        // genie_poll_response, genie_get_query_result, genie_cancel_response,
        // and view_ask for MCP Apps clients only).
        key: 'genie',
        label: { messageKey: 'connectors.templates.databricks.surfaceGenie' },
        help: {
          messageKey: 'connectors.templates.databricks.surfaceGenieHelp',
        },
        urlTemplate:
          'https://{workspace-host}/ai-gateway/mcp-services/system.ai.genie_one_mcp?o={workspace-id}',
        transport: 'streamable-http',
        maturity: 'ga',
        oauthScopes: ['ai-gateway', 'offline_access'],
        metadata: {
          startPollPairs: [
            {
              // "genie_ask starts the response and returns a conversation_id
              // and response_id with status: in_progress"; the page's Python
              // example reads all three from structuredContent and polls
              // genie_poll_response with exactly these two arguments.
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
                // "Poll until Genie finishes: completed, incomplete, or
                // failed." `incomplete` is a partial answer, returned as it
                // is like `completed`.
                running: ['in_progress'],
                failed: ['failed'],
              },
              // UNVERIFIED arguments: the page lists the tool ("Request
              // cancellation of an in-flight Genie turn") without its
              // arguments. It is called with the poll arguments; if the
              // workspace wants others the cancel fails with its own error
              // and the job simply runs on.
              cancelTool: 'genie_cancel_response',
            },
          ],
        },
      },
      {
        // "Genie Agent MCP server": Public Preview; scope `genie`; needs the
        // Managed MCP Servers workspace preview; read-only. Its one
        // documented tool is `query_space_<space_id>`. No start-and-poll
        // pair is declared: the page names no poll tool (UNVERIFIED), so a
        // long answer comes back as the workspace returns it.
        key: 'genie-agent',
        label: {
          messageKey: 'connectors.templates.databricks.surfaceGenieAgent',
        },
        help: {
          messageKey: 'connectors.templates.databricks.surfaceGenieAgentHelp',
        },
        urlTemplate:
          'https://{workspace-host}/api/2.0/mcp/genie/{genie-agent-id}',
        transport: 'streamable-http',
        maturity: 'preview',
        oauthScopes: ['genie', 'offline_access'],
      },
      {
        // "Databricks SQL MCP server": `system.ai.dbsql` is in Beta and needs
        // the Enhanced Unity Gateway account preview; scope `ai-gateway`;
        // "The MCP permits reads and writes by default". Three tools. The
        // `o` parameter follows the general Unity Gateway URL shown on
        // "Connect Claude desktop" (which names system.ai.dbsql as an
        // example); "Per-workspace URLs already identify the workspace, so
        // the o parameter is optional for them."
        key: 'sql',
        label: { messageKey: 'connectors.templates.databricks.surfaceSql' },
        help: { messageKey: 'connectors.templates.databricks.surfaceSqlHelp' },
        urlTemplate:
          'https://{workspace-host}/ai-gateway/mcp-services/system.ai.dbsql?o={workspace-id}',
        transport: 'streamable-http',
        maturity: 'beta',
        oauthScopes: ['ai-gateway', 'offline_access'],
        // The workspace's managed SQL endpoint ("Databricks-provided MCPs":
        // /api/2.0/mcp/sql, scope sql) runs the same statements, so the free
        // path may not reach it around this surface's warning.
        equivalentPaths: ['/api/2.0/mcp/sql'],
        warning: { messageKey: 'connectors.templates.databricks.sqlWarning' },
        acknowledgement: {
          messageKey: 'connectors.templates.databricks.sqlAcknowledgement',
        },
        metadata: {
          // "Each tool returns JSON text that includes statement_id and
          // status.state"; "A query that's still running returns the state
          // PENDING or RUNNING and a statement_id. Call poll_sql_result with
          // that ID until the state changes"; "FAILED and CANCELED are
          // terminal states". The page documents no cancel tool.
          startPollPairs: [
            {
              startTool: 'execute_sql',
              pollTool: 'poll_sql_result',
              pollArguments: [
                {
                  argument: 'statement_id',
                  fromResult: { pointers: ['/statement_id'] },
                },
              ],
              status: {
                value: { pointers: ['/status/state'] },
                running: ['PENDING', 'RUNNING'],
                failed: ['FAILED', 'CANCELED'],
              },
            },
            {
              startTool: 'execute_sql_read_only',
              pollTool: 'poll_sql_result',
              pollArguments: [
                {
                  argument: 'statement_id',
                  fromResult: { pointers: ['/statement_id'] },
                },
              ],
              status: {
                value: { pointers: ['/status/state'] },
                running: ['PENDING', 'RUNNING'],
                failed: ['FAILED', 'CANCELED'],
              },
            },
          ],
        },
      },
      {
        // "AI Search MCP server" (formerly Vector Search): Public Preview;
        // scope `ai-search`; one index per address, so one tool.
        key: 'ai-search',
        label: {
          messageKey: 'connectors.templates.databricks.surfaceAiSearch',
        },
        help: {
          messageKey: 'connectors.templates.databricks.surfaceAiSearchHelp',
        },
        urlTemplate:
          'https://{workspace-host}/api/2.0/mcp/ai-search/{catalog}/{schema}/{index}',
        transport: 'streamable-http',
        maturity: 'preview',
        oauthScopes: ['ai-search', 'offline_access'],
      },
      {
        // "Unity Catalog functions MCP server": Public Preview; scope
        // `unity-catalog`; one function per address, so one tool.
        key: 'uc-function',
        label: {
          messageKey: 'connectors.templates.databricks.surfaceFunction',
        },
        help: {
          messageKey: 'connectors.templates.databricks.surfaceFunctionHelp',
        },
        urlTemplate:
          'https://{workspace-host}/api/2.0/mcp/functions/{catalog}/{schema}/{function}',
        transport: 'streamable-http',
        maturity: 'preview',
        oauthScopes: ['unity-catalog', 'offline_access'],
      },
      {
        // A customer's own MCP server at a path on the workspace host. The
        // documented case is an MCP service registered in Unity Gateway
        // ("Connect Claude desktop": .../ai-gateway/mcp-services/
        // <catalog>.<schema>.<service-name>?o=<workspace-id>, scope
        // `ai-gateway`), which is why that scope is requested. UNVERIFIED for
        // any other path: sign-in asks for `ai-gateway` only, so a path that
        // needs another scope is refused by the workspace (a token works
        // for those). How many tools the server has is the customer's
        // choice, and may be many.
        //
        // A server hosted as a Databricks App is NOT covered: "Host an MCP
        // server on Databricks Apps" puts it on its own app hostname, with
        // scopes chosen per app and no personal access tokens.
        key: 'custom',
        label: { messageKey: 'connectors.templates.databricks.surfaceCustom' },
        help: {
          messageKey: 'connectors.templates.databricks.surfaceCustomHelp',
        },
        urlTemplate: 'https://{workspace-host}/{server-path}?o={workspace-id}',
        transport: 'streamable-http',
        maturity: 'ga',
        oauthScopes: ['ai-gateway', 'offline_access'],
      },
    ],
    // "Get identifiers for workspace objects", one page per cloud:
    // Azure adb-<id>.<n>.azuredatabricks.net, AWS <name>.cloud.databricks.com,
    // Google Cloud <id>.<n>.gcp.databricks.com. Account-wide custom URLs
    // (acme.databricks.com), government and China clouds are left out on
    // purpose: add a suffix here only from the vendor's documentation.
    allowedHostSuffixes: [
      'azuredatabricks.net',
      'cloud.databricks.com',
      'gcp.databricks.com',
    ],
    // Sign-in first. A personal access token is accepted as a Bearer
    // credential through Unity Gateway ("MCP authentication", Supported
    // inbound authentication: "Supported through Unity Gateway. Not
    // supported for MCP servers on Databricks Apps"). For the workspace
    // endpoints (/api/2.0/mcp/...) the only statement is on "Connect Claude
    // desktop", as a local-testing option: "It works for
    // Databricks-provided and registered MCPs, and workspace MCP
    // endpoints". UNVERIFIED on each preview endpoint: a rejected token
    // ends in an authentication error from the workspace.
    authStyles: ['oauth', 'bearer'],
    // Databricks has no dynamic client registration for third-party apps:
    // an account admin adds an OAuth app connection and its client id is
    // used ("Authorize user access to Azure Databricks with OAuth": "you
    // must enable a custom OAuth application and use its client_id").
    allowDynamicClientRegistration: false,
    // Workspace-level endpoints, same page: https://<databricks-instance>
    // /oidc/v1/authorize and /oidc/v1/token, authorization code with PKCE
    // (S256). `offline_access` in the scope is what returns a refresh token;
    // refresh goes to the token endpoint.
    oauthEndpoints: {
      authorizationUrlTemplate: 'https://{workspace-host}/oidc/v1/authorize',
      tokenUrlTemplate: 'https://{workspace-host}/oidc/v1/token',
    },
    // "Authenticate with Databricks personal access tokens", one page per
    // cloud; the AWS page serves a host no entry below matches.
    tokenHelpUrl: 'https://docs.databricks.com/aws/en/dev-tools/auth/pat',
    tokenHelpUrlsByHostSuffix: [
      {
        hostSuffix: 'azuredatabricks.net',
        url: 'https://learn.microsoft.com/en-us/azure/databricks/dev-tools/auth/pat',
      },
      {
        hostSuffix: 'gcp.databricks.com',
        url: 'https://docs.databricks.com/gcp/en/dev-tools/auth/pat',
      },
    ],
    description: {
      messageKey: 'connectors.templates.databricks.description',
    },
    setupHint: { messageKey: 'connectors.templates.databricks.setupHint' },
    notes: [
      { messageKey: 'connectors.templates.databricks.notePermissions' },
      { messageKey: 'connectors.templates.databricks.notePreviews' },
    ],
    dataNotice: { messageKey: 'connectors.templates.databricks.dataNotice' },
    bearerNote: { messageKey: 'connectors.templates.databricks.bearerNote' },
  },
];

/**
 * Looks a template up by key.
 *
 * @param key - A template key, typically client-supplied and untrusted.
 * @returns The template, or undefined when no template has that key.
 */
export function getConnectorTemplate(
  key: string,
): McpConnectorTemplate | undefined {
  return MCP_CONNECTOR_TEMPLATES.find((template) => template.key === key);
}

/**
 * The templates one audience may create a connector from.
 *
 * @param audience - 'admin' for the admin connector editor, 'individual' for
 *   a user adding their own instance.
 * @returns The matching templates, in declaration order.
 */
export function getConnectorTemplatesFor(
  audience: McpTemplateAudience,
): McpConnectorTemplate[] {
  return MCP_CONNECTOR_TEMPLATES.filter((template) =>
    template.audiences.includes(audience),
  );
}
