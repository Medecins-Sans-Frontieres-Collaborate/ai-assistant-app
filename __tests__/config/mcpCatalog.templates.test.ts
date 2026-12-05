import { isHttpsPublicShapedUrl } from '@/lib/utils/server/net/publicUrlGuard';
import { mcpServerLocator } from '@/lib/utils/shared/mcp/serverLocator';
import { mcpTemplateReferenceSchema } from '@/lib/utils/shared/mcp/templateReferenceSchema';

import { McpServerRequestEntry } from '@/types/mcp';

import { LUMENHALL_TEMPLATE } from '@/__tests__/fixtures/mcp/connectorTemplates';
import {
  ResolveMcpServersOptions,
  getServerTemplateSurface,
  resolveMcpServers,
  resolveTemplateInstance,
} from '@/config/mcpCatalog';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/config/mcpConnectorPresets', async (importOriginal) => {
  const { withTestConnectorTemplates } =
    await import('@/__tests__/fixtures/mcp/connectorTemplates');
  return withTestConnectorTemplates(
    await importOriginal<typeof import('@/config/mcpConnectorPresets')>(),
  );
});

const WORKSPACE = 'acme.lumenhall-cloud.example';
const SEARCH_URL = `https://${WORKSPACE}/api/mcp/search`;

/** The real arbitrary-server guard, as the routes wire it. */
const customEnabled: ResolveMcpServersOptions = {
  allowCustom: true,
  isAllowedCustomUrl: isHttpsPublicShapedUrl,
};

function entry(
  overrides: Partial<McpServerRequestEntry> = {},
): McpServerRequestEntry {
  return {
    id: 'lumen1',
    name: 'My Lumenhall',
    template: {
      key: 'lumenhall',
      surface: 'search',
      fields: { workspace: WORKSPACE },
    },
    authToken: 'invented-token-value',
    ...overrides,
  };
}

describe('resolveMcpServers: template instances', () => {
  it('derives url, endpoints, scopes and policy from the template', () => {
    const [resolved] = resolveMcpServers([entry()], customEnabled);

    expect(resolved).toEqual({
      id: 'lumen1',
      label: 'My Lumenhall',
      url: SEARCH_URL,
      transport: 'streamable-http',
      auth: { style: 'bearer' },
      // A host the user named: DNS-checked, redirects refused.
      trusted: false,
      authToken: 'invented-token-value',
      oauthEndpoints: {
        authorizationUrl: `https://${WORKSPACE}/oidc/authorize`,
        tokenUrl: `https://${WORKSPACE}/oidc/token`,
      },
      templateSurface: { templateKey: 'lumenhall', surfaceKey: 'search' },
      oauthPolicy: {
        allowed: true,
        scopes: ['search.read'],
        allowDynamicClientRegistration: false,
      },
    });
  });

  it('ignores a url the client sent alongside the reference', () => {
    const [resolved] = resolveMcpServers(
      [entry({ url: 'https://attacker.example/mcp' })],
      customEnabled,
    );
    expect(resolved.url).toBe(SEARCH_URL);
    expect(JSON.stringify(resolved)).not.toContain('attacker.example');
  });

  it('drops a rejected instance instead of falling back to the client url', () => {
    const resolved = resolveMcpServers(
      [
        entry({
          url: 'https://attacker.example/mcp',
          template: {
            key: 'lumenhall',
            surface: 'search',
            fields: { workspace: 'evil.example-lumenhall-cloud.example' },
          },
        }),
      ],
      customEnabled,
    );
    expect(resolved).toEqual([]);
  });

  it.each([
    ['an unknown template', { key: 'nope', surface: 'search', fields: {} }],
    [
      'an unknown surface',
      { key: 'lumenhall', surface: 'nope', fields: { workspace: WORKSPACE } },
    ],
    [
      'an admin-only template',
      {
        key: 'netsuite',
        surface: 'all',
        fields: { accountid: '1234567' },
      },
    ],
    [
      'a missing required field',
      { key: 'lumenhall', surface: 'search', fields: {} },
    ],
  ])('drops %s', (_label, template) => {
    expect(resolveMcpServers([entry({ template })], customEnabled)).toEqual([]);
  });

  it('stays behind the arbitrary-server gate', () => {
    expect(
      resolveMcpServers([entry()], { ...customEnabled, allowCustom: false }),
    ).toEqual([]);
  });

  it('still applies the arbitrary-server URL guard to the built URLs', () => {
    const guard = vi.fn((url: string) => !url.includes('/oidc/token'));
    expect(
      resolveMcpServers([entry()], {
        allowCustom: true,
        isAllowedCustomUrl: guard,
      }),
    ).toEqual([]);
    // Server URL and both sign-in endpoints were each put to the guard.
    expect(guard.mock.calls.map(([url]) => url)).toEqual(
      expect.arrayContaining([SEARCH_URL, `https://${WORKSPACE}/oidc/token`]),
    );
  });

  it('lets a catalog key win over a template reference', () => {
    const [resolved] = resolveMcpServers(
      [entry({ catalogKey: 'github' })],
      customEnabled,
    );
    expect(resolved.url).toBe('https://api.githubcopilot.com/mcp/');
    expect(resolved.templateSurface).toBeUndefined();
    expect(resolved.oauthPolicy).toBeUndefined();
  });

  it('takes the surface scopes and transport, not anything from the request', () => {
    const [resolved] = resolveMcpServers(
      [
        entry({
          template: {
            key: 'lumenhall',
            surface: 'notebook',
            fields: { workspace: WORKSPACE, notebook: 'nb_42', tenant: '7' },
          },
        }),
      ],
      customEnabled,
    );
    expect(resolved.url).toBe(
      `https://${WORKSPACE}/api/mcp/notebooks/nb_42?view=mcp&tenant=7`,
    );
    expect(resolved.transport).toBe('sse');
    expect(resolved.oauthPolicy?.scopes).toEqual([
      'notebook.run',
      'offline_access',
    ]);
  });
});

describe('resolveTemplateInstance', () => {
  it('says why an instance was refused', () => {
    expect(
      resolveTemplateInstance(
        { key: 'lumenhall', surface: 'search', fields: { workspace: 'x' } },
        isHttpsPublicShapedUrl,
      ),
    ).toEqual({
      ok: false,
      code: 'invalid_fields',
      fieldErrors: { workspace: 'unsafe' },
    });
    expect(
      resolveTemplateInstance(
        {
          key: 'lumenhall',
          surface: 'search',
          fields: { workspace: 'evil-lumenhall-cloud.example' },
        },
        isHttpsPublicShapedUrl,
      ),
    ).toEqual({ ok: false, code: 'host_not_allowed' });
    expect(
      resolveTemplateInstance(
        { key: 'nope', surface: 'search', fields: {} },
        isHttpsPublicShapedUrl,
      ),
    ).toEqual({ ok: false, code: 'unknown_template' });
  });
});

describe('getServerTemplateSurface', () => {
  it('returns the surface definition with its metadata', () => {
    const found = getServerTemplateSurface({
      templateSurface: { templateKey: 'lumenhall', surfaceKey: 'notebook' },
    });
    expect(found?.template.key).toBe('lumenhall');
    expect(found?.surface.maturity).toBe('beta');
    expect(found?.surface.metadata?.startPollPairs).toEqual([
      expect.objectContaining({
        startTool: 'notebook_run',
        pollTool: 'notebook_poll',
        cancelTool: 'notebook_cancel',
      }),
    ]);
  });

  it('returns null without a reference or for a stale one', () => {
    expect(getServerTemplateSurface({})).toBeNull();
    expect(
      getServerTemplateSurface({
        templateSurface: { templateKey: 'lumenhall', surfaceKey: 'gone' },
      }),
    ).toBeNull();
    expect(
      getServerTemplateSurface({
        templateSurface: { templateKey: 'gone', surfaceKey: 'search' },
      }),
    ).toBeNull();
  });
});

describe('mcpServerLocator', () => {
  const reference = {
    key: LUMENHALL_TEMPLATE.key,
    surface: 'search',
    fields: { workspace: WORKSPACE },
  };

  it('sends exactly one locator, in the server order of precedence', () => {
    expect(
      mcpServerLocator({
        catalogKey: 'github',
        connectorId: 'connector-abc123def456',
        template: reference,
        url: 'https://x.example',
      }),
    ).toEqual({ catalogKey: 'github' });
    expect(
      mcpServerLocator({
        connectorId: 'connector-abc123def456',
        template: reference,
        url: 'https://x.example',
      }),
    ).toEqual({ connectorId: 'connector-abc123def456' });
    expect(
      mcpServerLocator({ template: reference, url: 'https://x.example' }),
    ).toEqual({ template: reference });
    expect(mcpServerLocator({ url: 'https://x.example' })).toEqual({
      url: 'https://x.example',
    });
    expect(mcpServerLocator({ url: '' })).toEqual({ url: undefined });
  });
});

describe('mcpTemplateReferenceSchema', () => {
  const valid = {
    key: 'lumenhall',
    surface: 'search',
    fields: { workspace: WORKSPACE },
  };

  it('accepts a reference and refuses anything url- or scope-shaped', () => {
    expect(mcpTemplateReferenceSchema.safeParse(valid).success).toBe(true);
    for (const extra of [
      { url: SEARCH_URL },
      { scopes: ['admin'] },
      { oauthEndpoints: { tokenUrl: 'https://attacker.example/token' } },
    ]) {
      expect(
        mcpTemplateReferenceSchema.safeParse({ ...valid, ...extra }).success,
      ).toBe(false);
    }
  });

  it('brackets the field value length (512) and field count (16)', () => {
    const withValue = (length: number) => ({
      ...valid,
      fields: { workspace: 'a'.repeat(length) },
    });
    expect(mcpTemplateReferenceSchema.safeParse(withValue(512)).success).toBe(
      true,
    );
    expect(mcpTemplateReferenceSchema.safeParse(withValue(513)).success).toBe(
      false,
    );
    const withFields = (count: number) => ({
      ...valid,
      fields: Object.fromEntries(
        Array.from({ length: count }, (_, i) => [`f${i}`, 'v']),
      ),
    });
    expect(mcpTemplateReferenceSchema.safeParse(withFields(16)).success).toBe(
      true,
    );
    expect(mcpTemplateReferenceSchema.safeParse(withFields(17)).success).toBe(
      false,
    );
  });

  it('refuses keys outside the id alphabet', () => {
    expect(
      mcpTemplateReferenceSchema.safeParse({ ...valid, key: '../x' }).success,
    ).toBe(false);
    expect(
      mcpTemplateReferenceSchema.safeParse({
        ...valid,
        fields: { 'a.b': 'v' },
      }).success,
    ).toBe(false);
  });
});
