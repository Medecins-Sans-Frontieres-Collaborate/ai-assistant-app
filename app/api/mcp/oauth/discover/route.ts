import { NextRequest } from 'next/server';

import { createConnectorResolver } from '@/lib/services/mcp/connectorResolution';
import {
  McpOauthError,
  resolveOauthContext,
} from '@/lib/services/mcp/mcpOauthDiscovery';
import { RateLimiter } from '@/lib/services/shared/RateLimiter';

import {
  badRequestResponse,
  errorResponse,
  successResponse,
  unauthorizedResponse,
} from '@/lib/utils/server/api/apiResponse';
import { mcpTemplateReferenceSchema } from '@/lib/utils/shared/mcp/templateReferenceSchema';

import { auth } from '@/auth';
import { MCP_CATALOG } from '@/config/mcpCatalog';
import { z } from 'zod';

/**
 * POST /api/mcp/oauth/discover — server-side OAuth discovery for an MCP
 * connector. Returns only what the BROWSER needs: the authorization URL
 * origin for the top-level popup navigation (CSP connect-src doesn't apply
 * to navigations) plus capability hints. Token/DCR endpoints stay
 * server-side — see mcpOauthDiscovery.ts for the open-relay invariant.
 */

const limiter = RateLimiter.createScoped(10, 1);

const requestSchema = z
  .object({
    server: z
      .object({
        id: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
        name: z.string().min(1).max(100),
        catalogKey: z.string().max(64).optional(),
        connectorId: z.string().max(64).optional(),
        url: z.string().max(2048).optional(),
        // Template instance: keys and field values only; the server derives
        // the URL, the OAuth endpoints and the scopes.
        template: mcpTemplateReferenceSchema.optional(),
      })
      .strict(),
  })
  .strict();

export async function POST(request: NextRequest) {
  const session = await auth();
  if (!session?.user) return unauthorizedResponse();
  const userId = session.user.id ?? session.user.mail ?? 'unknown';
  if (!limiter.checkLimit(userId).allowed) {
    return errorResponse('Too many requests', 429, undefined, 'RATE_LIMITED');
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return badRequestResponse('Invalid JSON body');
  }
  const parsed = requestSchema.safeParse(body);
  if (!parsed.success) {
    return badRequestResponse(
      'Invalid MCP server config',
      parsed.error.issues.map((i) => i.path.join('.')).join(', '),
    );
  }

  try {
    const context = await resolveOauthContext(parsed.data.server, {
      resolveConnector: await createConnectorResolver(session),
    });
    const auth = context.resolved.auth;
    // Scopes CONFIGURED for the resolved entry, as opposed to everything the
    // server advertises: the browser puts exactly these on the authorization
    // request. Admin connectors carry them on their oauth auth config;
    // catalog entries on `oauthScopes` (which also covers bearer-style
    // entries connecting via alsoSupportsOauth, e.g. GitHub — where a
    // scope-less token sees public data only). NetSuite-style providers
    // reject an authorize call whose scope is absent or not a subset of
    // what their app registration enables.
    const catalogScopes = parsed.data.server.catalogKey
      ? MCP_CATALOG[parsed.data.server.catalogKey]?.oauthScopes
      : undefined;
    // A template instance takes its scopes from the template surface: the
    // request cannot name a scope at all.
    const requestScopes = context.resolved.oauthPolicy
      ? [...context.resolved.oauthPolicy.scopes]
      : ((auth.style === 'oauth' && auth.scopes?.length
          ? auth.scopes
          : catalogScopes) ?? []);
    return successResponse({
      serverLabel: context.resolved.label,
      authorizationEndpoint: context.metadata.authorization_endpoint ?? null,
      scopesSupported: context.metadata.scopes_supported ?? [],
      requestScopes,
      resource: context.resource ?? null,
      registrationSupported: !!context.metadata.registration_endpoint,
    });
  } catch (error) {
    if (error instanceof McpOauthError) {
      return errorResponse(error.message, error.status, undefined, error.code);
    }
    console.error(
      '[mcp/oauth/discover] Discovery failed:',
      error instanceof Error ? `${error.name}: ${error.message}` : error,
    );
    return errorResponse(
      'OAuth discovery failed',
      502,
      undefined,
      'OAUTH_DISCOVERY_FAILED',
    );
  }
}
