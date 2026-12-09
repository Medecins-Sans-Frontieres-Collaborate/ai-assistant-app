/**
 * Chat-time resolution of admin-authored MCP connectors.
 *
 * This is the enforcement point. Curated catalog entries are safe to resolve
 * from a client-sent key alone because every user may use them; connectors are
 * NOT — they are scoped by access rules, so the entitlement must be re-checked
 * on every request that could reach one. Filtering in the settings UI would be
 * no protection at all: MCP server entries live in localStorage, so a stale or
 * edited blob would otherwise still resolve to a live URL.
 *
 * Fails closed in every ambiguous case — feature off, connector unknown, rules
 * unavailable, no Graph mail on a restricted connector — because the failure
 * mode of an over-permissive resolve is "this user's request reaches a server
 * they were not entitled to", while the failure mode of an over-strict one is
 * "the connector is temporarily missing from their list".
 */
import { Session } from 'next-auth';

import {
  AgentAccessService,
  emitAccessAudit,
} from '@/lib/services/agentAccess/AgentAccessService';
import {
  MCP_CONNECTOR_SOURCE,
  McpConnector,
} from '@/lib/services/agentAccess/types';

import { urlBelongsToTemplateSurface } from '@/lib/utils/shared/mcp/connectorTemplate';

import { McpCatalogAuth, ResolvedMcpServer } from '@/config/mcpCatalog';
import { getConnectorTemplate } from '@/config/mcpConnectorPresets';

/**
 * Whether a connector's URL is an address the template surface it refers to
 * describes. False for a connector without a complete, known reference.
 */
function isTemplateSurfaceUrl(connector: McpConnector): boolean {
  if (!connector.templateKey || !connector.templateSurfaceKey) return false;
  const template = getConnectorTemplate(connector.templateKey);
  return (
    !!template &&
    urlBelongsToTemplateSurface(
      template,
      connector.templateSurfaceKey,
      connector.url,
    )
  );
}

/** Connector auth style → the shape the MCP client consumes. */
function toCatalogAuth(connector: McpConnector): McpCatalogAuth {
  switch (connector.authStyle) {
    case 'none':
      return { style: 'none' };
    case 'bearer':
      return { style: 'bearer' };
    case 'oauth':
      return {
        style: 'oauth',
        scopes:
          connector.oauthScopes.length > 0 ? connector.oauthScopes : undefined,
      };
  }
}

/**
 * Builds the `resolveConnector` callback for resolveMcpServers, bound to this
 * user. Awaits the access snapshot once; the returned function is synchronous
 * and may be called per entry.
 *
 * Returns a resolver that always denies when the feature is disabled — that is
 * not a degradation, it is the correct answer: with no rules engine there is
 * no way to know who may use a connector, so nobody may.
 */
export async function createConnectorResolver(
  session: Session | null,
): Promise<(connectorId: string) => ResolvedMcpServer | null> {
  const service = AgentAccessService.getInstance();
  if (!service.isEnabled()) return () => null;

  await service.ensureFresh();
  const userMail = session?.user?.mail ?? undefined;

  return (connectorId: string): ResolvedMcpServer | null => {
    const connector = service.getConnectorById(connectorId);
    if (!connector) return null;

    const decision = service.evaluateAccess({
      userMail,
      // Connectors always resolve their source, so the unresolved-source
      // sweep (semantics #4) never applies here.
      source: MCP_CONNECTOR_SOURCE,
      agentName: connector.id,
    });
    emitAccessAudit({
      userMail,
      agentName: `connector:${connector.id}`,
      source: MCP_CONNECTOR_SOURCE,
      decision: decision.decision,
      reason: decision.reason,
    });
    // 'unavailable' (enabled, but no last-known-good ruleset) denies here.
    // Discovery paths pass through on 'unavailable'; invocation must not, and
    // reaching a connector's URL is invocation.
    if (decision.decision !== 'allow') return null;

    return {
      id: connector.id,
      label: connector.name,
      url: connector.url,
      transport: connector.transport,
      auth: toCatalogAuth(connector),
      // Both-or-neither is enforced at write time; the guard here keeps a
      // hand-edited blob from producing a half-configured OAuth flow.
      ...(connector.oauthAuthorizationUrl && connector.oauthTokenUrl
        ? {
            oauthEndpoints: {
              authorizationUrl: connector.oauthAuthorizationUrl,
              tokenUrl: connector.oauthTokenUrl,
              refreshUrl: connector.oauthRefreshUrl,
            },
          }
        : {}),
      // Reference only: the URL above is the admin's, not re-derived. It is
      // checked again here, as at write time, so a record saved before that
      // check (or edited by hand) cannot lend a surface's start-and-poll
      // pairs to a server the surface does not describe.
      ...(connector.templateKey &&
      connector.templateSurfaceKey &&
      isTemplateSurfaceUrl(connector)
        ? {
            templateSurface: {
              templateKey: connector.templateKey,
              surfaceKey: connector.templateSurfaceKey,
            },
          }
        : {}),
      // Admin-authored and URL-validated at write time (https + public-shaped
      // host), so the per-request DNS guard is skipped exactly as for catalog
      // entries.
      trusted: true,
    };
  };
}
