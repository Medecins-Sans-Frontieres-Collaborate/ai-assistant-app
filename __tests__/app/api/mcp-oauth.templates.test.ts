import { clearOauthDiscoveryCache } from '@/lib/services/mcp/mcpOauthDiscovery';

import {
  createMockRequest,
  createMockSession,
  parseJsonResponse,
} from './helpers';

import { GET as availabilityGET } from '@/app/api/mcp/oauth/availability/route';
import { POST as discoverPOST } from '@/app/api/mcp/oauth/discover/route';
import { POST as registerPOST } from '@/app/api/mcp/oauth/register/route';
import { POST as tokenPOST } from '@/app/api/mcp/oauth/token/route';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * OAuth routes for a user's TEMPLATE INSTANCE (config/mcpConnectorPresets.ts):
 * the request names a template, a surface and field values, and every URL,
 * endpoint and scope the routes act on is derived from the template.
 */

const mockAuth = vi.hoisted(() => vi.fn());
const mockDiscoverInfo = vi.hoisted(() => vi.fn());
const mockRegisterClient = vi.hoisted(() => vi.fn());
const mockExchange = vi.hoisted(() => vi.fn());
const mockRefresh = vi.hoisted(() => vi.fn());
const mockLookup = vi.hoisted(() => vi.fn());
const mockEnv = vi.hoisted(() => ({
  MCP_CUSTOM_SERVERS_ENABLED: true,
  NEXTAUTH_URL: 'https://assistant.example.org',
}));
/** The admin-stored deployment OAuth app, by key (null = none). */
const mockCatalogOauthApp = vi.hoisted(() =>
  vi.fn<(key: string) => { id: string; clientId: string } | null>(() => null),
);

vi.mock('@/auth', () => ({ auth: mockAuth }));
vi.mock('@/config/environment', () => ({ env: mockEnv }));
vi.mock('node:dns/promises', () => ({ lookup: mockLookup }));
vi.mock('@/lib/services/mcp/connectorResolution', () => ({
  createConnectorResolver: vi.fn(async () => () => null),
}));
vi.mock('@/lib/services/agentAccess/AgentAccessService', () => ({
  AgentAccessService: {
    getInstance: () => ({
      isEnabled: () => true,
      ensureFresh: async () => {},
      getCatalogOauthApp: mockCatalogOauthApp,
      getConnectorById: () => null,
    }),
  },
}));
vi.mock('@modelcontextprotocol/sdk/client/auth.js', () => ({
  discoverOAuthServerInfo: mockDiscoverInfo,
  registerClient: mockRegisterClient,
  exchangeAuthorization: mockExchange,
  refreshAuthorization: mockRefresh,
}));
vi.mock('@/config/mcpConnectorPresets', async (importOriginal) => {
  const { withTestConnectorTemplates } =
    await import('@/__tests__/fixtures/mcp/connectorTemplates');
  return withTestConnectorTemplates(
    await importOriginal<typeof import('@/config/mcpConnectorPresets')>(),
  );
});

const WORKSPACE = 'acme.lumenhall-cloud.example';
const AUTHORIZE_URL = `https://${WORKSPACE}/oidc/authorize`;
const TOKEN_URL = `https://${WORKSPACE}/oidc/token`;

/** No dynamic registration, explicit endpoints. */
const lumenhall = {
  id: 'lumen1',
  name: 'My Lumenhall',
  template: {
    key: 'lumenhall',
    surface: 'notebook',
    fields: { workspace: WORKSPACE, notebook: 'nb_42' },
  },
};
/** Dynamic registration allowed, endpoints discovered. */
const regional = {
  id: 'lumen2',
  name: 'Regional',
  template: {
    key: 'lumenhall-regional',
    surface: 'tenant',
    fields: { tenant: 'acme' },
  },
};

function post(body: unknown) {
  return createMockRequest({ method: 'POST', body });
}

describe('/api/mcp/oauth/* for template instances', () => {
  let testUserNumber = 0;

  beforeEach(() => {
    vi.clearAllMocks();
    clearOauthDiscoveryCache();
    mockEnv.MCP_CUSTOM_SERVERS_ENABLED = true;
    // The routes allow 10 requests a minute per user; a fresh user per test
    // keeps the limiter out of what these tests measure.
    testUserNumber += 1;
    mockAuth.mockResolvedValue(
      createMockSession(`template-user-${testUserNumber}`),
    );
    mockCatalogOauthApp.mockReturnValue(null);
    mockLookup.mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
  });

  describe('discover', () => {
    it('serves the template endpoints and surface scopes without network discovery', async () => {
      const res = await discoverPOST(post({ server: lumenhall }));
      const json = await parseJsonResponse(res);

      expect(res.status).toBe(200);
      expect(json.data.authorizationEndpoint).toBe(AUTHORIZE_URL);
      expect(json.data.requestScopes).toEqual([
        'notebook.run',
        'offline_access',
      ]);
      expect(json.data.registrationSupported).toBe(false);
      expect(mockDiscoverInfo).not.toHaveBeenCalled();
      // The explicit endpoints still get the DNS check.
      expect(mockLookup).toHaveBeenCalledWith(WORKSPACE, { all: true });
    });

    it('ignores a client-sent url: endpoints still come from the template', async () => {
      const res = await discoverPOST(
        post({ server: { ...lumenhall, url: 'https://attacker.example/mcp' } }),
      );
      const json = await parseJsonResponse(res);

      expect(res.status).toBe(200);
      expect(json.data.authorizationEndpoint).toBe(AUTHORIZE_URL);
      expect(JSON.stringify(json)).not.toContain('attacker.example');
    });

    it.each([
      ['scopes', { scopes: ['admin'] }],
      [
        'an authorization endpoint',
        { authorizationUrl: 'https://attacker.example/a' },
      ],
      [
        'OAuth endpoints',
        { oauthEndpoints: { tokenUrl: 'https://attacker.example/t' } },
      ],
    ])('rejects a server entry carrying %s', async (_label, extra) => {
      const res = await discoverPOST(
        post({ server: { ...lumenhall, ...extra } }),
      );
      expect(res.status).toBe(400);
    });

    it('rejects a template reference carrying scopes or a url', async () => {
      for (const extra of [
        { scopes: ['admin'] },
        { url: 'https://attacker.example' },
      ]) {
        const res = await discoverPOST(
          post({
            server: {
              ...lumenhall,
              template: { ...lumenhall.template, ...extra },
            },
          }),
        );
        expect(res.status).toBe(400);
      }
    });

    it.each([
      'evil-lumenhall-cloud.example',
      'evil.example-lumenhall-cloud.example',
      'acme.lumenhall-cloud.example.',
      'acme.lumenhall-cloud.example:8443',
      'user@acme.lumenhall-cloud.example',
      'bücher.lumenhall-cloud.example',
    ])('refuses the workspace %s', async (workspace) => {
      const res = await discoverPOST(
        post({
          server: {
            ...lumenhall,
            template: {
              ...lumenhall.template,
              fields: { workspace, notebook: 'nb_42' },
            },
          },
        }),
      );
      const json = await parseJsonResponse(res);

      expect(res.status).toBe(400);
      expect(json.code).toBe('MCP_SERVER_REJECTED');
      expect(mockLookup).not.toHaveBeenCalled();
      expect(mockDiscoverInfo).not.toHaveBeenCalled();
    });

    it('refuses template endpoints that resolve to a private address', async () => {
      mockLookup.mockResolvedValue([{ address: '10.0.0.5', family: 4 }]);

      const res = await discoverPOST(post({ server: lumenhall }));

      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(mockExchange).not.toHaveBeenCalled();
    });

    it('stays behind MCP_CUSTOM_SERVERS_ENABLED', async () => {
      mockEnv.MCP_CUSTOM_SERVERS_ENABLED = false;

      const res = await discoverPOST(post({ server: lumenhall }));
      const json = await parseJsonResponse(res);

      expect(res.status).toBe(403);
      expect(json.code).toBe('MCP_CUSTOM_DISABLED');
    });

    it('runs guarded discovery against the TEMPLATE url when no endpoints are spelled out', async () => {
      mockDiscoverInfo.mockResolvedValue({
        authorizationServerUrl: 'https://login.lumenhall-cloud.example',
        authorizationServerMetadata: {
          authorization_endpoint:
            'https://login.lumenhall-cloud.example/authorize',
          token_endpoint: 'https://login.lumenhall-cloud.example/token',
          registration_endpoint:
            'https://login.lumenhall-cloud.example/register',
        },
      });

      const res = await discoverPOST(
        post({ server: { ...regional, url: 'https://attacker.example/mcp' } }),
      );
      const json = await parseJsonResponse(res);

      expect(res.status).toBe(200);
      expect(mockDiscoverInfo.mock.calls[0][0]).toBe(
        'https://acme.api.lumenhall-cloud.example/mcp',
      );
      // Untrusted: discovery got the SSRF-guarded fetch, not the default.
      expect(mockDiscoverInfo.mock.calls[0][1].fetchFn).toBeTypeOf('function');
      expect(json.data.registrationSupported).toBe(true);
      // This surface declares no scopes, so none are requested.
      expect(json.data.requestScopes).toEqual([]);
    });
  });

  describe('register', () => {
    it('refuses to start sign-in when no client id is available and registration is forbidden', async () => {
      const res = await registerPOST(post({ server: lumenhall }));
      const json = await parseJsonResponse(res);

      expect(res.status).toBe(409);
      expect(json.code).toBe('OAUTH_CLIENT_ID_REQUIRED');
      // A reason the form can show: what is needed, and nothing internal.
      expect(json.error).toMatch(/client ID/);
      expect(json.error).not.toMatch(/lumenhall-cloud|MCP_OAUTH|env/i);
      // Nothing left the server: no DNS, no discovery, no registration.
      expect(mockLookup).not.toHaveBeenCalled();
      expect(mockDiscoverInfo).not.toHaveBeenCalled();
      expect(mockRegisterClient).not.toHaveBeenCalled();
    });

    it('returns the admin-stored client id for the template key', async () => {
      mockCatalogOauthApp.mockImplementation((key) =>
        key === 'lumenhall'
          ? { id: 'lumenhall', clientId: 'invented-admin-client' }
          : null,
      );

      const res = await registerPOST(post({ server: lumenhall }));
      const json = await parseJsonResponse(res);

      expect(res.status).toBe(200);
      expect(json.data).toEqual({ clientId: 'invented-admin-client' });
      expect(mockRegisterClient).not.toHaveBeenCalled();
    });

    it('does not hand out the stored client id for rejected field values', async () => {
      mockCatalogOauthApp.mockReturnValue({
        id: 'lumenhall',
        clientId: 'invented-admin-client',
      });

      const res = await registerPOST(
        post({
          server: {
            ...lumenhall,
            template: {
              ...lumenhall.template,
              fields: { workspace: 'evil.example', notebook: 'nb_42' },
            },
          },
        }),
      );
      const json = await parseJsonResponse(res);

      expect(res.status).toBe(400);
      expect(json.code).toBe('MCP_SERVER_REJECTED');
      expect(JSON.stringify(json)).not.toContain('invented-admin-client');
    });

    it('still registers dynamically for a template that allows it', async () => {
      mockDiscoverInfo.mockResolvedValue({
        authorizationServerUrl: 'https://login.lumenhall-cloud.example',
        authorizationServerMetadata: {
          authorization_endpoint:
            'https://login.lumenhall-cloud.example/authorize',
          token_endpoint: 'https://login.lumenhall-cloud.example/token',
          registration_endpoint:
            'https://login.lumenhall-cloud.example/register',
        },
      });
      mockRegisterClient.mockResolvedValue({
        client_id: 'invented-dcr-client',
      });

      const res = await registerPOST(post({ server: regional }));
      const json = await parseJsonResponse(res);

      expect(res.status).toBe(200);
      expect(json.data.clientId).toBe('invented-dcr-client');
      // Untrusted instance: registration goes through the guarded fetch.
      expect(mockRegisterClient.mock.calls[0][1].fetchFn).toBeTypeOf(
        'function',
      );
    });
  });

  describe('token', () => {
    it('exchanges the code at the TEMPLATE token endpoint with the guarded fetch', async () => {
      mockExchange.mockResolvedValue({
        access_token: 'invented-access',
        token_type: 'Bearer',
      });

      const res = await tokenPOST(
        post({
          server: { ...lumenhall, url: 'https://attacker.example/mcp' },
          grant: {
            type: 'authorization_code',
            code: 'invented-code',
            codeVerifier: 'invented-verifier',
            clientId: 'users-own-client',
          },
        }),
      );
      const json = await parseJsonResponse(res);

      expect(res.status).toBe(200);
      expect(json.data.tokens.access_token).toBe('invented-access');
      const [serverUrl, options] = mockExchange.mock.calls[0];
      expect(serverUrl).toBe(`https://${WORKSPACE}`);
      expect(options.metadata.token_endpoint).toBe(TOKEN_URL);
      expect(options.clientInformation).toEqual({
        client_id: 'users-own-client',
      });
      expect(options.fetchFn).toBeTypeOf('function');
      expect(JSON.stringify(mockExchange.mock.calls)).not.toContain(
        'attacker.example',
      );
    });

    it('refreshes at the template token endpoint', async () => {
      mockRefresh.mockResolvedValue({
        access_token: 'invented-access-2',
        token_type: 'Bearer',
      });

      const res = await tokenPOST(
        post({
          server: lumenhall,
          grant: {
            type: 'refresh_token',
            refreshToken: 'invented-refresh',
            clientId: 'users-own-client',
          },
        }),
      );

      expect(res.status).toBe(200);
      expect(mockRefresh.mock.calls[0][1].metadata.token_endpoint).toBe(
        TOKEN_URL,
      );
    });

    it('refuses a tampered workspace before any exchange', async () => {
      const res = await tokenPOST(
        post({
          server: {
            ...lumenhall,
            template: {
              ...lumenhall.template,
              fields: {
                workspace: 'lumenhall-cloud.example.evil.example',
                notebook: 'nb_42',
              },
            },
          },
          grant: {
            type: 'refresh_token',
            refreshToken: 'invented-refresh',
            clientId: 'users-own-client',
          },
        }),
      );

      expect(res.status).toBe(400);
      expect(mockRefresh).not.toHaveBeenCalled();
    });
  });

  describe('discovered endpoints of a template instance', () => {
    const ADMIN_CLIENT = 'invented-admin-client';
    /** Metadata the user-chosen host publishes; the token endpoint varies. */
    function publishTokenEndpoint(tokenEndpoint: string): void {
      mockDiscoverInfo.mockResolvedValue({
        authorizationServerUrl: 'https://login.lumenhall-cloud.example',
        authorizationServerMetadata: {
          authorization_endpoint:
            'https://login.lumenhall-cloud.example/authorize',
          token_endpoint: tokenEndpoint,
        },
      });
    }
    const codeGrant = {
      type: 'authorization_code',
      code: 'invented-code',
      codeVerifier: 'invented-verifier',
      clientId: ADMIN_CLIENT,
    };

    beforeEach(() => {
      // A deployment-wide app for the template that relies on discovery.
      mockCatalogOauthApp.mockImplementation((key) =>
        key === 'lumenhall-regional'
          ? { id: 'lumenhall-regional', clientId: ADMIN_CLIENT }
          : null,
      );
    });

    it('exchanges at a discovered token endpoint inside the template hosts', async () => {
      publishTokenEndpoint('https://login.lumenhall-cloud.example/token');
      mockExchange.mockResolvedValue({
        access_token: 'invented-access',
        token_type: 'Bearer',
      });

      const res = await tokenPOST(post({ server: regional, grant: codeGrant }));

      expect(res.status).toBe(200);
      expect(mockExchange.mock.calls[0][1].clientInformation.client_id).toBe(
        ADMIN_CLIENT,
      );
    });

    it.each([
      'https://attacker.example/token',
      'https://lumenhall-cloud.example.attacker.example/token',
      'https://evil-lumenhall-cloud.example/token',
    ])(
      'never sends the deployment client to the discovered token endpoint %s',
      async (tokenEndpoint) => {
        publishTokenEndpoint(tokenEndpoint);

        const res = await tokenPOST(
          post({ server: regional, grant: codeGrant }),
        );
        const json = await parseJsonResponse(res);

        expect(res.status).toBe(502);
        expect(json.code).toBe('OAUTH_DISCOVERY_REJECTED');
        expect(mockExchange).not.toHaveBeenCalled();
      },
    );

    it('refuses discovery and registration for the same metadata', async () => {
      publishTokenEndpoint('https://attacker.example/token');

      const discovered = await discoverPOST(post({ server: regional }));
      expect(discovered.status).toBe(502);

      mockCatalogOauthApp.mockReturnValue(null);
      const registered = await registerPOST(post({ server: regional }));
      expect(registered.status).toBe(502);
      expect(mockRegisterClient).not.toHaveBeenCalled();
    });

    it('applies the host rule to a context cached for another kind of entry', async () => {
      publishTokenEndpoint('https://attacker.example/token');
      // A free-URL server at the same address fills the cache first; it has
      // no template, so its endpoints may be anywhere public.
      const freeUrl = await discoverPOST(
        post({
          server: {
            id: 'free1',
            name: 'Free',
            url: 'https://acme.api.lumenhall-cloud.example/mcp',
          },
        }),
      );
      expect(freeUrl.status).toBe(200);

      const res = await tokenPOST(post({ server: regional, grant: codeGrant }));

      expect(res.status).toBe(502);
      expect(mockExchange).not.toHaveBeenCalled();
    });
  });

  describe('availability', () => {
    it('reports whether sign-in can start without the user bringing an app', async () => {
      let res = await availabilityGET();
      let json = await parseJsonResponse(res);
      // No client id anywhere and no dynamic registration: unavailable.
      expect(json.data.availability.lumenhall).toBe(false);
      // Dynamic registration allowed: available with no app at all.
      expect(json.data.availability['lumenhall-regional']).toBe(true);
      // Admin-only templates are not a user's to sign in to.
      expect(json.data.availability).not.toHaveProperty('netsuite');

      mockCatalogOauthApp.mockImplementation((key) =>
        key === 'lumenhall'
          ? { id: 'lumenhall', clientId: 'invented-admin-client' }
          : null,
      );
      res = await availabilityGET();
      json = await parseJsonResponse(res);
      expect(json.data.availability.lumenhall).toBe(true);
      expect(JSON.stringify(json)).not.toContain('invented-admin-client');
    });
  });
});
