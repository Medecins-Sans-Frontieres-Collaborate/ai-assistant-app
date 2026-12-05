import {
  TemplateExpansionErrorCode,
  TemplateFieldErrorCode,
  expandConnectorTemplate,
  findTemplateSurface,
} from '@/lib/utils/shared/mcp/connectorTemplate';

import {
  MCP_SERVER_ID_PATTERN,
  McpServerRequestEntry,
  McpTemplateReference,
} from '@/types/mcp';

import {
  McpConnectorTemplate,
  McpConnectorTemplateSurface,
  getConnectorTemplate,
} from '@/config/mcpConnectorPresets';

/**
 * Curated MCP server catalog — the server-authoritative source of truth for
 * where curated connectors point and how they authenticate.
 *
 * Shared module (no React imports): the settings UI reads the presentation
 * fields (i18n keys, token help URL), the server reads url/transport/auth.
 * Keeping URLs HERE and never trusting a client-sent URL for catalog entries
 * is the security property that makes localStorage-held tokens safe to relay:
 * a tampered settings blob cannot point a GitHub token at an attacker host.
 */
/**
 * How a server authenticates. 'none' = anonymous; 'bearer'/'header' = a
 * user-pasted token relayed per request; 'oauth' = browser-driven OAuth 2.1
 * (PKCE + dynamic client registration), whose ACCESS token is relayed as a
 * Bearer credential exactly like a PAT — the server never distinguishes.
 */
export type McpCatalogAuth =
  | { style: 'none' }
  | { style: 'bearer' }
  | { style: 'header'; headerName: string }
  | { style: 'oauth'; scopes?: string[] };

export interface McpCatalogEntry {
  key: string;
  /** Display label; also the server_label surfaced in stream markers. */
  label: string;
  url: string;
  /** Preferred transport; the client service still falls back HTTP→SSE. */
  transport: 'streamable-http' | 'sse';
  auth: McpCatalogAuth;
  /**
   * bearer/header entries whose server ALSO accepts browser OAuth (PKCE +
   * DCR against the server's published authorization metadata). The UI then
   * offers "Connect with {name}" as the primary affordance with the pasted
   * token as the fallback. Server-side nothing changes: an OAuth access
   * token relays as a Bearer credential exactly like a PAT.
   */
  alsoSupportsOauth?: boolean;
  /**
   * Server publishes a usable web-app registration endpoint, so browser DCR
   * can mint a client on the fly and no MCP_OAUTH_<VENDOR>_CLIENT_ID is
   * required. Most vendors do NOT (see getStaticOauthClient) — for those the
   * settings UI hides "Connect with {name}" until an app is configured,
   * because the click could only ever end in OAUTH_DCR_UNSUPPORTED.
   */
  supportsDynamicRegistration?: boolean;
  /**
   * OAuth scopes to request on the authorization call whenever this entry
   * connects via OAuth (style 'oauth' or alsoSupportsOauth). Absent = no
   * scope parameter, which for many vendors means their default grant —
   * for GitHub that is READ-ONLY PUBLIC access, so entries whose tools need
   * more must spell their scopes out here. Users who connected before a
   * scope change keep their old grant until they reconnect.
   */
  oauthScopes?: string[];
  /** Where the user creates a token (bearer/header styles only). */
  tokenHelpUrl?: string;
  tokenPlaceholder?: string;
  nameKey: string;
  descriptionKey: string;
}

export const MCP_CATALOG: Record<string, McpCatalogEntry> = {
  github: {
    key: 'github',
    label: 'GitHub',
    url: 'https://api.githubcopilot.com/mcp/',
    transport: 'streamable-http',
    // The hosted github-mcp-server accepts both PATs and OAuth
    // (https://github.com/github/github-mcp-server) — OAuth is the primary
    // affordance in the UI, PAT the fallback.
    auth: { style: 'bearer' },
    alsoSupportsOauth: true,
    // Without a scope parameter a GitHub OAuth token sees PUBLIC data only —
    // private issues/repos silently come back empty. Classic OAuth scopes
    // have no read-only private option: `repo` (read AND write) is the only
    // way to reach private repos/issues/PRs; read-only granularity would
    // require a GitHub App instead of an OAuth app. NOTE: private ORG repos
    // additionally need the OAuth app approved under the org's third-party
    // access policy.
    oauthScopes: ['repo', 'read:org', 'read:user'],
    tokenHelpUrl: 'https://github.com/settings/personal-access-tokens',
    tokenPlaceholder: 'github_pat_…',
    nameKey: 'connectors.catalog.github.name',
    descriptionKey: 'connectors.catalog.github.description',
  },
  asana: {
    key: 'asana',
    label: 'Asana',
    url: 'https://mcp.asana.com/sse',
    transport: 'sse',
    // Asana's hosted MCP requires OAuth — the browser runs the PKCE flow
    // (see client/services/mcp/mcpOauth.ts) and the resulting access token
    // is relayed as a Bearer credential.
    auth: { style: 'oauth' },
    nameKey: 'connectors.catalog.asana.name',
    descriptionKey: 'connectors.catalog.asana.description',
  },
  tableau: {
    key: 'tableau',
    label: 'Tableau',
    // Single non-templated host with pod-aware routing — works for every
    // Tableau Cloud pod. Tableau SERVER (self-hosted) is NOT covered; those
    // customers must self-deploy tableau/tableau-mcp and add it as a custom
    // server. https://tableau.github.io/tableau-mcp/docs/hosted-tableau-mcp
    url: 'https://mcp.tableau.com',
    transport: 'streamable-http',
    // OAuth 2.1 — the only connector in this batch that may complete DCR
    // unaided, so the static app env vars are a fallback, not a requirement.
    auth: { style: 'oauth' },
    supportsDynamicRegistration: true,
    nameKey: 'connectors.catalog.tableau.name',
    descriptionKey: 'connectors.catalog.tableau.description',
  },
  salesforce: {
    key: 'salesforce',
    label: 'Salesforce',
    // Global host; the ORG is resolved from the OAuth token, not the URL.
    // Salesforce publishes several servers under /platform/mcp/v1/<name>;
    // sobject-all is the general-purpose record CRUD surface. Sandboxes live
    // under a /sandbox/ path segment and would need a separate entry.
    // https://developer.salesforce.com/docs/platform/hosted-mcp-servers/references/reference/servers-reference.html
    url: 'https://api.salesforce.com/platform/mcp/v1/platform/sobject-all',
    transport: 'streamable-http',
    // Requires an External Client App created in the org (scopes mcp_api +
    // refresh_token) whose consumer key is supplied as the static client —
    // Salesforce has no DCR, so MCP_OAUTH_SALESFORCE_CLIENT_ID is mandatory.
    auth: { style: 'oauth' },
    nameKey: 'connectors.catalog.salesforce.name',
    descriptionKey: 'connectors.catalog.salesforce.description',
  },
  hootsuitePerch: {
    key: 'hootsuitePerch',
    label: 'Hootsuite Perch',
    // Content creation & publishing. https://www.hootsuite.com/integrations/mcp
    url: 'https://mcp.hootsuite.com/perch',
    transport: 'streamable-http',
    auth: { style: 'oauth' },
    nameKey: 'connectors.catalog.hootsuitePerch.name',
    descriptionKey: 'connectors.catalog.hootsuitePerch.description',
  },
  hootsuiteNest: {
    key: 'hootsuiteNest',
    label: 'Hootsuite Nest',
    // Social inbox & customer care. Hootsuite's third server (Lumen) is
    // deliberately omitted: it is hosted on app.talkwalker.com and needs a
    // separate Talkwalker entitlement.
    url: 'https://mcp.hootsuite.com/nest',
    transport: 'streamable-http',
    auth: { style: 'oauth' },
    nameKey: 'connectors.catalog.hootsuiteNest.name',
    descriptionKey: 'connectors.catalog.hootsuiteNest.description',
  },
};

/** Which template surface a resolved server was made from. */
export interface McpTemplateSurfaceRef {
  templateKey: string;
  surfaceKey: string;
}

/**
 * Sign-in rules for a user's template instance, derived server-side from the
 * template. The OAuth routes read these instead of anything in the request.
 */
export interface McpTemplateOauthPolicy {
  /** False when the template does not offer OAuth at all. */
  allowed: boolean;
  /** Scopes for the authorization request (the surface's). */
  scopes: readonly string[];
  /** False: without a client id, sign-in must refuse to start. */
  allowDynamicClientRegistration: boolean;
}

/** A server entry after catalog resolution — safe to hand to the MCP client. */
export interface ResolvedMcpServer {
  id: string;
  /** Display label for markers/records (catalog label or user name). */
  label: string;
  url: string;
  transport: 'streamable-http' | 'sse';
  auth: McpCatalogAuth;
  /** True for catalog entries — these skip the DNS-level SSRF checks. */
  trusted: boolean;
  /**
   * 'builtin' = first-party in-process toolset (no MCP connection is ever
   * opened; the tool loop dispatches to the builtin executor instead).
   * Absent = a normal network-backed MCP server. Only ever set server-side —
   * resolveMcpServers never produces it from client entries.
   */
  provenance?: 'builtin';
  authToken?: string;
  /**
   * Explicit OAuth endpoints, used INSTEAD of RFC 9728/8414 discovery for
   * providers that publish no metadata (NetSuite). Two sources, both
   * server-side: an admin connector record, or a template's endpoint
   * templates expanded with validated field values. Never client-supplied.
   */
  oauthEndpoints?: {
    authorizationUrl: string;
    tokenUrl: string;
    /** Defaults to tokenUrl when absent. */
    refreshUrl?: string;
  };
  /**
   * The template surface this server came from: set for a user's template
   * instance, and for an admin connector whose record names its template.
   * Read through getServerTemplateSurface for the surface's metadata.
   */
  templateSurface?: McpTemplateSurfaceRef;
  /**
   * Set ONLY for a user's template instance (never for admin connectors,
   * whose record carries its own client and scopes).
   */
  oauthPolicy?: McpTemplateOauthPolicy;
  /**
   * Set only on the builtin server that carries m365_open: the Microsoft
   * 365 groups this turn offers the user, which the system prompt lists
   * (mcpSystemContext.ts) and m365_open declares. Server-computed from the
   * user's consent, never client-supplied. Absent: the consent is not
   * known and the whole catalog is described.
   */
  offeredGroups?: readonly string[];
}

export interface ResolveMcpServersOptions {
  /** Whether arbitrary (non-catalog) URLs are allowed at all. */
  allowCustom: boolean;
  /**
   * Validates a custom URL (https-only, public-host shaped). Injected so the
   * pure resolution logic stays testable without DNS. Entries failing it are
   * dropped, not fatal.
   */
  isAllowedCustomUrl: (url: string) => boolean;
  /**
   * Resolves an admin-authored connector id to an executable config, or null
   * when the connector is unknown, the feature is off, or THIS USER is not
   * permitted to use it. Injected for the same reason as isAllowedCustomUrl:
   * the access check needs the session, storage, and the agent-access service,
   * none of which belong in this shared module.
   *
   * Omitting it disables connector resolution entirely — which is the correct
   * default, because a caller that has not wired up an access check must not
   * be able to reach a connector URL.
   */
  resolveConnector?: (connectorId: string) => ResolvedMcpServer | null;
}

/** The server-derived parts of a user's template instance. */
export type TemplateInstanceResolution =
  | {
      ok: true;
      url: string;
      transport: 'streamable-http' | 'sse';
      auth: McpCatalogAuth;
      oauthEndpoints?: ResolvedMcpServer['oauthEndpoints'];
      templateSurface: McpTemplateSurfaceRef;
      oauthPolicy: McpTemplateOauthPolicy;
    }
  | {
      ok: false;
      code: TemplateExpansionErrorCode | 'unknown_template' | 'url_rejected';
      fieldErrors?: Record<string, TemplateFieldErrorCode>;
    };

/**
 * Rebuilds a user's template instance from the template. The single
 * server-side source of such an instance's URL, OAuth endpoints and scopes:
 * the reference carries keys and field values only, and nothing else the
 * client sent (a `url`, an endpoint, a scope) is consulted.
 *
 * Order of checks: the template and surface must exist and be offered to
 * individuals; every field value must pass its kind and pattern; the built
 * URLs must match the template's allowed host suffixes; and the result must
 * then pass the same URL guard as an arbitrary server (`isAllowedUrl`:
 * https, public-shaped host). The DNS check and the redirect refusal apply
 * at connection time because the instance resolves as untrusted.
 *
 * @param reference - Template key, surface key and field values (untrusted).
 * @param isAllowedUrl - The arbitrary-server URL guard.
 * @returns The derived config, or a failure code a form can explain.
 */
export function resolveTemplateInstance(
  reference: McpTemplateReference,
  isAllowedUrl: (url: string) => boolean,
): TemplateInstanceResolution {
  const template = getConnectorTemplate(reference.key);
  if (!template) return { ok: false, code: 'unknown_template' };

  const expansion = expandConnectorTemplate(template, {
    surfaceKey: reference.surface,
    fieldValues: reference.fields,
    audience: 'individual',
  });
  if (!expansion.ok) {
    return {
      ok: false,
      code: expansion.code,
      ...(expansion.fieldErrors ? { fieldErrors: expansion.fieldErrors } : {}),
    };
  }

  const endpoints = expansion.oauthEndpoints;
  const urls = [
    expansion.url,
    ...(endpoints
      ? [endpoints.authorizationUrl, endpoints.tokenUrl, endpoints.refreshUrl]
      : []),
  ].filter((url): url is string => url !== undefined);
  if (!urls.every(isAllowedUrl)) return { ok: false, code: 'url_rejected' };

  const offersCredential = template.authStyles.some(
    (style) => style !== 'none',
  );
  return {
    ok: true,
    url: expansion.url,
    transport: expansion.transport,
    // A pasted token and an OAuth access token are both relayed as a Bearer
    // credential, so one style covers every authenticated template.
    auth: offersCredential ? { style: 'bearer' } : { style: 'none' },
    ...(endpoints ? { oauthEndpoints: endpoints } : {}),
    templateSurface: {
      templateKey: template.key,
      surfaceKey: expansion.surface.key,
    },
    oauthPolicy: {
      allowed: template.authStyles.includes('oauth'),
      scopes: expansion.oauthScopes,
      allowDynamicClientRegistration: template.allowDynamicClientRegistration,
    },
  };
}

/**
 * The template and surface a resolved server was made from, for generic
 * mechanisms that read surface metadata (maturity, start-and-poll pairs).
 *
 * @param server - A resolved server, or just its `templateSurface`.
 * @returns The definitions, or null when the server did not come from a
 *   template or its template or surface no longer exists.
 */
export function getServerTemplateSurface(
  server: Pick<ResolvedMcpServer, 'templateSurface'>,
): {
  template: McpConnectorTemplate;
  surface: McpConnectorTemplateSurface;
} | null {
  if (!server.templateSurface) return null;
  const template = getConnectorTemplate(server.templateSurface.templateKey);
  if (!template) return null;
  const surface = findTemplateSurface(
    template,
    server.templateSurface.surfaceKey,
  );
  return surface ? { template, surface } : null;
}

/**
 * Maps client-sent server entries to executable configs.
 *
 * - `catalogKey` present: url/transport/auth ALWAYS come from the catalog;
 *   any client-sent url is ignored (spoof-proofing). Unknown keys drop.
 * - `template` present: url, OAuth endpoints and scopes ALWAYS come from the
 *   template (see resolveTemplateInstance); any client-sent url is ignored.
 *   It is still a user-added server, so it needs `allowCustom` and resolves
 *   as untrusted.
 * - Neither: kept only when custom servers are allowed AND the URL passes
 *   the injected guard.
 *
 * Invalid entries are dropped silently (mirrors /api/agents' degrade-don't-
 * fail handling of invalid sources); the chat must never break because one
 * configured server is bad.
 */
export function resolveMcpServers(
  entries: McpServerRequestEntry[],
  options: ResolveMcpServersOptions,
): ResolvedMcpServer[] {
  const resolved: ResolvedMcpServer[] = [];
  const seenIds = new Set<string>();

  for (const entry of entries) {
    if (!MCP_SERVER_ID_PATTERN.test(entry.id) || seenIds.has(entry.id)) {
      continue;
    }

    if (entry.catalogKey !== undefined) {
      const catalogEntry = MCP_CATALOG[entry.catalogKey];
      if (!catalogEntry) continue;
      seenIds.add(entry.id);
      resolved.push({
        id: entry.id,
        label: catalogEntry.label,
        url: catalogEntry.url,
        transport: catalogEntry.transport,
        auth: catalogEntry.auth,
        trusted: true,
        // Belt-and-braces: a 'none'-style server gets no credential even if
        // a (tampered/stale) client entry carries one.
        authToken:
          catalogEntry.auth.style === 'none' ? undefined : entry.authToken,
      });
      continue;
    }

    if (entry.connectorId !== undefined) {
      // Unknown, feature-disabled, no resolver wired, or access denied — all
      // collapse to "drop it". Never fall through to the custom-URL branch:
      // a denied connector must not become resolvable just because the client
      // also sent a url alongside the connectorId.
      const connector = options.resolveConnector?.(entry.connectorId) ?? null;
      if (!connector) continue;
      seenIds.add(entry.id);
      resolved.push({
        ...connector,
        id: entry.id,
        // Belt-and-braces, mirroring the catalog branch: a 'none'-style
        // connector gets no credential even if a stale client entry has one.
        authToken:
          connector.auth.style === 'none' ? undefined : entry.authToken,
      });
      continue;
    }

    if (!options.allowCustom) continue;

    if (entry.template !== undefined) {
      // Rejected values drop the entry. Never fall through to the free-URL
      // branch: a template instance must not become reachable through a
      // `url` the client sent alongside the reference.
      const instance = resolveTemplateInstance(
        entry.template,
        options.isAllowedCustomUrl,
      );
      if (!instance.ok) continue;
      seenIds.add(entry.id);
      resolved.push({
        id: entry.id,
        label: entry.name,
        url: instance.url,
        transport: instance.transport,
        auth: instance.auth,
        // Constrained to the template's hosts, but still a host the user
        // named: it gets the DNS check and the redirect refusal.
        trusted: false,
        authToken: instance.auth.style === 'none' ? undefined : entry.authToken,
        ...(instance.oauthEndpoints
          ? { oauthEndpoints: instance.oauthEndpoints }
          : {}),
        templateSurface: instance.templateSurface,
        oauthPolicy: instance.oauthPolicy,
      });
      continue;
    }

    if (!entry.url || !options.isAllowedCustomUrl(entry.url)) continue;
    seenIds.add(entry.id);
    resolved.push({
      id: entry.id,
      label: entry.name,
      url: entry.url,
      transport: 'streamable-http',
      auth: { style: 'bearer' },
      trusted: false,
      authToken: entry.authToken,
    });
  }

  return resolved;
}
