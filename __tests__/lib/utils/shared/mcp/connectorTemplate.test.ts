import {
  describeTemplateProblems,
  expandConnectorTemplate,
  findTemplateSurface,
  getSurfaceFields,
  getSurfaceHostFieldKeys,
  getTemplateTokenHelpUrl,
  hostnameMatchesSuffix,
  isHostnameAllowed,
  isTemplateFieldHostAllowed,
  normalizeTemplateFieldValues,
  urlBelongsToTemplateSurface,
  validateTemplateFieldValue,
} from '@/lib/utils/shared/mcp/connectorTemplate';

import {
  LUMENHALL_HOST_SUFFIX,
  LUMENHALL_REGIONAL_TEMPLATE,
  LUMENHALL_TEMPLATE,
  TEST_CONNECTOR_TEMPLATES,
} from '@/__tests__/fixtures/mcp/connectorTemplates';
import { MCP_CATALOG } from '@/config/mcpCatalog';
import {
  MCP_CONNECTOR_TEMPLATES,
  McpConnectorTemplate,
  McpConnectorTemplateField,
  getConnectorTemplate,
  getConnectorTemplatesFor,
} from '@/config/mcpConnectorPresets';
import { describe, expect, it } from 'vitest';

const WORKSPACE = 'acme.lumenhall-cloud.example';

function expandSearch(workspace: string) {
  return expandConnectorTemplate(LUMENHALL_TEMPLATE, {
    surfaceKey: 'search',
    fieldValues: { workspace },
    audience: 'individual',
  });
}

function fieldOf(
  template: McpConnectorTemplate,
  key: string,
): McpConnectorTemplateField {
  const field = template.fields.find((item) => item.key === key);
  if (!field) throw new Error(`fixture has no field ${key}`);
  return field;
}

describe('hostnameMatchesSuffix', () => {
  it('accepts the suffix itself and its subdomains', () => {
    expect(
      hostnameMatchesSuffix(LUMENHALL_HOST_SUFFIX, LUMENHALL_HOST_SUFFIX),
    ).toBe(true);
    expect(hostnameMatchesSuffix(WORKSPACE, LUMENHALL_HOST_SUFFIX)).toBe(true);
    expect(
      hostnameMatchesSuffix(
        `a.b.${LUMENHALL_HOST_SUFFIX}`,
        LUMENHALL_HOST_SUFFIX,
      ),
    ).toBe(true);
  });

  it.each([
    // The suffix as a substring of a different registrable domain.
    ['evil-lumenhall-cloud.example', 'hyphen-joined lookalike'],
    [
      'evil.example-lumenhall-cloud.example',
      'lookalike label before the suffix',
    ],
    ['lumenhall-cloud.example.evil.example', 'suffix as a prefix'],
    ['xlumenhall-cloud.example', 'suffix without a label boundary'],
    ['lumenhall-cloud.example.', 'trailing dot'],
    ['acme.lumenhall-cloud.example.', 'subdomain with a trailing dot'],
    ['.lumenhall-cloud.example', 'leading dot'],
    ['acme..lumenhall-cloud.example', 'empty label'],
    ['acme.lumenhall‐cloud.example', 'unicode hyphen'],
    ['acme.lumenhаll-cloud.example', 'cyrillic lookalike letter'],
    ['acme.xn--lumenhll-cloud-abc.example', 'punycode lookalike'],
    ['acme.lumenhall-cloud.example:8443', 'port glued on'],
    ['acme.lumenhall-cloud.example/x', 'path glued on'],
    ['user@acme.lumenhall-cloud.example', 'userinfo glued on'],
    ['', 'empty'],
  ])('refuses %s (%s)', (hostname) => {
    expect(hostnameMatchesSuffix(hostname, LUMENHALL_HOST_SUFFIX)).toBe(false);
  });

  it('compares without regard to case', () => {
    expect(
      hostnameMatchesSuffix(
        'ACME.Lumenhall-Cloud.EXAMPLE',
        LUMENHALL_HOST_SUFFIX,
      ),
    ).toBe(true);
    expect(
      hostnameMatchesSuffix(WORKSPACE, LUMENHALL_HOST_SUFFIX.toUpperCase()),
    ).toBe(true);
  });

  it('allows nothing when the suffix list is empty', () => {
    expect(isHostnameAllowed(WORKSPACE, [])).toBe(false);
    expect(isHostnameAllowed(WORKSPACE, ['other.example'])).toBe(false);
    expect(
      isHostnameAllowed(WORKSPACE, ['other.example', LUMENHALL_HOST_SUFFIX]),
    ).toBe(true);
  });
});

describe('validateTemplateFieldValue', () => {
  const workspace = fieldOf(LUMENHALL_TEMPLATE, 'workspace');
  const notebook = fieldOf(LUMENHALL_TEMPLATE, 'notebook');
  const tenantNumber = fieldOf(LUMENHALL_TEMPLATE, 'tenant');
  const tenantLabel = fieldOf(LUMENHALL_REGIONAL_TEMPLATE, 'tenant');
  const appPath = fieldOf(LUMENHALL_REGIONAL_TEMPLATE, 'apppath');

  it('requires required fields and lets optional ones stay blank', () => {
    expect(validateTemplateFieldValue(workspace, '')).toBe('required');
    expect(validateTemplateFieldValue(workspace, '   ')).toBe('required');
    expect(validateTemplateFieldValue(workspace, undefined)).toBe('required');
    expect(validateTemplateFieldValue(tenantNumber, '')).toBeNull();
    expect(validateTemplateFieldValue(tenantNumber, undefined)).toBeNull();
  });

  it('ignores surrounding whitespace', () => {
    expect(
      validateTemplateFieldValue(workspace, `  ${WORKSPACE}\n`),
    ).toBeNull();
  });

  describe('hostname kind', () => {
    it.each([WORKSPACE, 'a.b', 'A1.Example', 'xn--bcher-kva.example'])(
      'accepts %s',
      (value) => {
        expect(validateTemplateFieldValue(workspace, value)).toBeNull();
      },
    );

    it.each([
      ['acme', 'a single label'],
      ['acme.example.', 'trailing dot'],
      ['.acme.example', 'leading dot'],
      ['acme..example', 'empty label'],
      ['-acme.example', 'label starting with a hyphen'],
      ['acme-.example', 'label ending with a hyphen'],
      ['acme.example:443', 'port'],
      ['user@acme.example', 'userinfo'],
      ['user:pw@acme.example', 'userinfo with password'],
      ['acme.example/path', 'path'],
      ['acme.example?x=1', 'query'],
      ['acme.example#frag', 'fragment'],
      ['acme.example\\evil.example', 'backslash'],
      ['acme .example', 'inner space'],
      ['acme.example%2eevil', 'percent escape'],
      ['bücher.example', 'non-ASCII letter'],
      ['acme。example', 'ideographic full stop'],
      ['acme.exKmple', 'kelvin sign that lowercases to k'],
      ['127.0.0.1', 'IPv4 literal'],
      ['[::1]', 'IPv6 literal'],
      ['https://acme.example', 'a whole URL'],
      ['acme.example\r\nHost: evil.example', 'header injection'],
    ])('refuses %s (%s)', (value) => {
      expect(validateTemplateFieldValue(workspace, value)).toBe('unsafe');
    });

    it('brackets the label and hostname length limits', () => {
      const label63 = 'a'.repeat(63);
      const label64 = 'a'.repeat(64);
      expect(
        validateTemplateFieldValue(workspace, `${label63}.example`),
      ).toBeNull();
      expect(validateTemplateFieldValue(workspace, `${label64}.example`)).toBe(
        'unsafe',
      );
      // 253 characters is the longest hostname; 254 is one too many.
      const labels = `${'a'.repeat(61)}.`.repeat(4);
      const host253 = `${labels}abcde`;
      expect(host253).toHaveLength(253);
      expect(validateTemplateFieldValue(workspace, host253)).toBeNull();
      expect(validateTemplateFieldValue(workspace, `${host253}f`)).toBe(
        'too_long',
      );
    });
  });

  describe('hostLabel kind', () => {
    it('brackets the pattern length (3 to 10 characters)', () => {
      expect(validateTemplateFieldValue(tenantLabel, 'ab')).toBe('pattern');
      expect(validateTemplateFieldValue(tenantLabel, 'abc')).toBeNull();
      expect(validateTemplateFieldValue(tenantLabel, 'abcdefghij')).toBeNull();
      expect(validateTemplateFieldValue(tenantLabel, 'abcdefghijk')).toBe(
        'pattern',
      );
    });

    it('matches the pattern against the lowercased value', () => {
      expect(validateTemplateFieldValue(tenantLabel, 'ACME')).toBeNull();
    });

    it.each([
      ['acme.evil', 'a dot adds a host label'],
      ['acme.evil.example', 'extra host labels'],
      ['acme@evil', 'userinfo'],
      ['acme:8443', 'port'],
      ['acme/x', 'path'],
      ['acme-', 'trailing hyphen'],
      ['acmé', 'non-ASCII letter'],
    ])('refuses %s (%s)', (value) => {
      expect(validateTemplateFieldValue(tenantLabel, value)).toBe('unsafe');
    });

    it('lets the pattern narrow what the kind allows', () => {
      // A valid DNS label, but the pattern wants a leading letter.
      expect(validateTemplateFieldValue(tenantLabel, '1acme')).toBe('pattern');
    });
  });

  describe('pathSegment kind', () => {
    it('brackets the pattern length (1 to 12 characters)', () => {
      expect(validateTemplateFieldValue(notebook, 'a')).toBeNull();
      expect(validateTemplateFieldValue(notebook, 'a'.repeat(12))).toBeNull();
      expect(validateTemplateFieldValue(notebook, 'a'.repeat(13))).toBe(
        'pattern',
      );
    });

    it.each([
      ['..', 'parent directory'],
      ['.', 'current directory'],
      ['a/b', 'slash'],
      ['a\\b', 'backslash'],
      ['%2e%2e', 'encoded parent directory'],
      ['a%2fb', 'encoded slash'],
      ['a?x=1', 'query'],
      ['a#b', 'fragment'],
      ['a b', 'space'],
      ['a;b', 'path parameter'],
      ['a\u0000b', 'NUL'],
    ])('refuses %s (%s)', (value) => {
      expect(validateTemplateFieldValue(notebook, value)).toBe('unsafe');
    });
  });

  describe('path kind', () => {
    it('accepts several safe segments and refuses traversal in any of them', () => {
      expect(validateTemplateFieldValue(appPath, 'apps/reports')).toBeNull();
      expect(validateTemplateFieldValue(appPath, 'apps/../admin')).toBe(
        'unsafe',
      );
      expect(validateTemplateFieldValue(appPath, '/apps')).toBe('unsafe');
      expect(validateTemplateFieldValue(appPath, 'apps/')).toBe('unsafe');
      expect(validateTemplateFieldValue(appPath, 'apps//x')).toBe('unsafe');
    });

    it('brackets the field own maxLength (20)', () => {
      expect(validateTemplateFieldValue(appPath, 'a'.repeat(20))).toBeNull();
      expect(validateTemplateFieldValue(appPath, 'a'.repeat(21))).toBe(
        'too_long',
      );
    });
  });

  describe('queryValue kind', () => {
    it('brackets the pattern length (1 to 8 digits)', () => {
      expect(validateTemplateFieldValue(tenantNumber, '1')).toBeNull();
      expect(validateTemplateFieldValue(tenantNumber, '12345678')).toBeNull();
      expect(validateTemplateFieldValue(tenantNumber, '123456789')).toBe(
        'pattern',
      );
    });

    it.each([
      ['1&admin=true', 'a second parameter'],
      ['1=2', 'equals sign'],
      ['1#frag', 'fragment'],
      ['1%26admin', 'encoded ampersand'],
      ['1+2', 'plus'],
      ['1 2', 'space'],
    ])('refuses %s (%s)', (value) => {
      expect(validateTemplateFieldValue(tenantNumber, value)).toBe('unsafe');
    });
  });

  it('fails closed on an unusable pattern', () => {
    expect(
      validateTemplateFieldValue({ ...notebook, pattern: '([' }, 'abc'),
    ).toBe('pattern');
  });

  it('never lets a pattern widen the kind', () => {
    const anything = { ...notebook, pattern: '[\\s\\S]*' };
    expect(validateTemplateFieldValue(anything, '../../etc')).toBe('unsafe');
  });
});

describe('expandConnectorTemplate', () => {
  it('builds the surface URL, endpoints and scopes from the template', () => {
    const result = expandSearch(WORKSPACE);
    expect(result).toEqual({
      ok: true,
      surface: LUMENHALL_TEMPLATE.surfaces[0],
      url: 'https://acme.lumenhall-cloud.example/api/mcp/search',
      transport: 'streamable-http',
      oauthScopes: ['search.read'],
      oauthEndpoints: {
        authorizationUrl: 'https://acme.lumenhall-cloud.example/oidc/authorize',
        tokenUrl: 'https://acme.lumenhall-cloud.example/oidc/token',
      },
      fieldValues: { workspace: WORKSPACE },
    });
  });

  it('normalises host values to lowercase and trims every value', () => {
    const result = expandConnectorTemplate(LUMENHALL_TEMPLATE, {
      surfaceKey: 'notebook',
      fieldValues: {
        workspace: '  ACME.Lumenhall-Cloud.Example ',
        notebook: ' nb_42 ',
        tenant: ' 7 ',
      },
      audience: 'individual',
    });
    expect(result.ok && result.url).toBe(
      'https://acme.lumenhall-cloud.example/api/mcp/notebooks/nb_42?view=mcp&tenant=7',
    );
    expect(result.ok && result.fieldValues).toEqual({
      workspace: WORKSPACE,
      notebook: 'nb_42',
      tenant: '7',
    });
    expect(result.ok && result.transport).toBe('sse');
    expect(result.ok && result.oauthScopes).toEqual([
      'notebook.run',
      'offline_access',
    ]);
  });

  it('drops the query pair of a blank optional field and keeps the rest', () => {
    const result = expandConnectorTemplate(LUMENHALL_TEMPLATE, {
      surfaceKey: 'notebook',
      fieldValues: { workspace: WORKSPACE, notebook: 'nb_42' },
      audience: 'individual',
    });
    expect(result.ok && result.url).toBe(
      'https://acme.lumenhall-cloud.example/api/mcp/notebooks/nb_42?view=mcp',
    );
  });

  it('asks only for the fields the chosen surface uses', () => {
    const [search, notebook] = LUMENHALL_TEMPLATE.surfaces;
    expect(
      getSurfaceFields(LUMENHALL_TEMPLATE, search).map((field) => field.key),
    ).toEqual(['workspace']);
    expect(
      getSurfaceFields(LUMENHALL_TEMPLATE, notebook).map((field) => field.key),
    ).toEqual(['workspace', 'notebook', 'tenant']);
    // A bad value for a field the surface does not use is not an error.
    const result = expandConnectorTemplate(LUMENHALL_TEMPLATE, {
      surfaceKey: 'search',
      fieldValues: { workspace: WORKSPACE, notebook: '../..' },
      audience: 'individual',
    });
    expect(result.ok).toBe(true);
  });

  it('reports each invalid field by key', () => {
    const result = expandConnectorTemplate(LUMENHALL_TEMPLATE, {
      surfaceKey: 'notebook',
      fieldValues: { workspace: '', notebook: '..', tenant: 'x' },
      audience: 'individual',
    });
    expect(result).toEqual({
      ok: false,
      code: 'invalid_fields',
      fieldErrors: {
        workspace: 'required',
        notebook: 'unsafe',
        tenant: 'pattern',
      },
    });
  });

  it.each([
    'evil-lumenhall-cloud.example',
    'evil.example-lumenhall-cloud.example',
    'lumenhall-cloud.example.evil.example',
    'evil.example',
  ])(
    'refuses the lookalike host %s although its field pattern allows it',
    (host) => {
      expect(expandSearch(host)).toEqual({
        ok: false,
        code: 'host_not_allowed',
      });
    },
  );

  it('accepts an uppercase host under the allowed suffix', () => {
    const result = expandSearch('ACME.LUMENHALL-CLOUD.EXAMPLE');
    expect(result.ok && result.url).toBe(
      'https://acme.lumenhall-cloud.example/api/mcp/search',
    );
  });

  it.each([
    ['acme.lumenhall-cloud.example.', 'trailing dot'],
    ['bücher.lumenhall-cloud.example', 'IDN label'],
    ['acme.lumenhall-cloud.example:8443', 'port'],
    ['user@acme.lumenhall-cloud.example', 'userinfo'],
    ['acme.lumenhall-cloud.example/../x', 'path traversal'],
    ['acme.lumenhall-cloud.example?x=1', 'query injection'],
    ['evil.example#.lumenhall-cloud.example', 'fragment trick'],
    ['evil.example/.lumenhall-cloud.example', 'path trick'],
    ['evil.example\\.lumenhall-cloud.example', 'backslash trick'],
  ])('refuses the host value %s (%s)', (host) => {
    expect(expandSearch(host)).toEqual({
      ok: false,
      code: 'invalid_fields',
      fieldErrors: { workspace: 'unsafe' },
    });
  });

  it('holds the OAuth endpoints to the same host list', () => {
    const template: McpConnectorTemplate = {
      ...LUMENHALL_TEMPLATE,
      oauthEndpoints: {
        authorizationUrlTemplate: 'https://login.elsewhere.example/authorize',
        tokenUrlTemplate: 'https://{workspace}/oidc/token',
      },
    };
    expect(
      expandConnectorTemplate(template, {
        surfaceKey: 'search',
        fieldValues: { workspace: WORKSPACE },
        audience: 'individual',
      }),
    ).toEqual({ ok: false, code: 'host_not_allowed' });
  });

  it('ignores field keys the template does not define', () => {
    const result = expandConnectorTemplate(LUMENHALL_TEMPLATE, {
      surfaceKey: 'search',
      fieldValues: {
        workspace: WORKSPACE,
        url: 'https://evil.example/',
        constructor: 'evil.example',
      },
      audience: 'individual',
    });
    expect(result.ok && result.url).toBe(
      'https://acme.lumenhall-cloud.example/api/mcp/search',
    );
  });

  it('does not read field values from the prototype chain', () => {
    const inherited = Object.create({ workspace: WORKSPACE }) as Record<
      string,
      string
    >;
    expect(
      expandConnectorTemplate(LUMENHALL_TEMPLATE, {
        surfaceKey: 'search',
        fieldValues: inherited,
        audience: 'individual',
      }),
    ).toMatchObject({ ok: false, fieldErrors: { workspace: 'required' } });
  });

  it('refuses an unknown surface and an audience the template excludes', () => {
    expect(
      expandConnectorTemplate(LUMENHALL_TEMPLATE, {
        surfaceKey: 'admin-console',
        fieldValues: { workspace: WORKSPACE },
        audience: 'individual',
      }),
    ).toEqual({ ok: false, code: 'unknown_surface' });
    expect(
      expandConnectorTemplate(LUMENHALL_REGIONAL_TEMPLATE, {
        surfaceKey: 'tenant',
        fieldValues: { tenant: 'acme' },
        audience: 'admin',
      }),
    ).toEqual({ ok: false, code: 'audience_not_allowed' });
  });

  it('never lets an individual use a template without a host list', () => {
    const open: McpConnectorTemplate = {
      ...LUMENHALL_TEMPLATE,
      allowedHostSuffixes: [],
    };
    const request = {
      surfaceKey: 'search',
      fieldValues: { workspace: 'anything.example' },
    };
    expect(
      expandConnectorTemplate(open, { ...request, audience: 'individual' }),
    ).toEqual({ ok: false, code: 'malformed_template' });
    // For an admin an empty list means any host: the admin API has its own rules.
    expect(
      expandConnectorTemplate(open, { ...request, audience: 'admin' }),
    ).toMatchObject({
      ok: true,
      url: 'https://anything.example/api/mcp/search',
    });
  });

  it('refuses a value the URL parser reads differently from how it was built', () => {
    // Every label is a legal DNS label, so the kind rules pass; but the
    // parser reads a host ending in a number as an IPv4 address (127.0.0.1).
    // Only the "parsed equals built" check stands between this and loopback
    // for a template with no host list.
    const open: McpConnectorTemplate = {
      ...LUMENHALL_TEMPLATE,
      allowedHostSuffixes: [],
    };
    expect(new URL('https://0x7f.0x1/').hostname).toBe('127.0.0.1');
    expect(
      expandConnectorTemplate(open, {
        surfaceKey: 'search',
        fieldValues: { workspace: '0x7f.0x1' },
        audience: 'admin',
      }),
    ).toEqual({ ok: false, code: 'malformed_template' });
  });

  it('fails closed when a token sits in a part its kind does not belong to', () => {
    const misplaced: McpConnectorTemplate = {
      ...LUMENHALL_TEMPLATE,
      surfaces: [
        {
          ...LUMENHALL_TEMPLATE.surfaces[0],
          // A path value used as a host label.
          urlTemplate: 'https://{notebook}.lumenhall-cloud.example/mcp',
        },
      ],
      oauthEndpoints: undefined,
    };
    expect(
      expandConnectorTemplate(misplaced, {
        surfaceKey: 'search',
        fieldValues: { notebook: 'nb_42' },
        audience: 'individual',
      }),
    ).toEqual({ ok: false, code: 'malformed_template' });
  });

  it('expands a multi-segment path field', () => {
    const result = expandConnectorTemplate(LUMENHALL_REGIONAL_TEMPLATE, {
      surfaceKey: 'app',
      fieldValues: { tenant: 'acme', apppath: 'apps/reports' },
      audience: 'individual',
    });
    expect(result.ok && result.url).toBe(
      'https://acme.api.lumenhall-cloud.example/apps/reports',
    );
  });
});

describe('a free path and the surfaces that own an address', () => {
  // The regional template has a fixed surface at /mcp and an open one whose
  // whole path the person types.
  function expandApp(apppath: string) {
    return expandConnectorTemplate(LUMENHALL_REGIONAL_TEMPLATE, {
      surfaceKey: 'app',
      fieldValues: { tenant: 'acme', apppath },
      audience: 'individual',
    });
  }

  it('refuses the free path that is the address of the fixed surface', () => {
    expect(expandApp('mcp')).toEqual({
      ok: false,
      code: 'invalid_fields',
      fieldErrors: { apppath: 'reserved' },
      conflictingSurfaceKey: 'tenant',
    });
  });

  it('refuses it in another letter case too, when the field pattern lets one through', () => {
    const anyCase: McpConnectorTemplate = {
      ...LUMENHALL_REGIONAL_TEMPLATE,
      fields: LUMENHALL_REGIONAL_TEMPLATE.fields.map((field) =>
        field.key === 'apppath' ? { ...field, pattern: '.+' } : field,
      ),
    };
    for (const apppath of ['MCP', 'Mcp']) {
      expect(
        expandConnectorTemplate(anyCase, {
          surfaceKey: 'app',
          fieldValues: { tenant: 'acme', apppath },
          audience: 'individual',
        }),
      ).toMatchObject({ ok: false, conflictingSurfaceKey: 'tenant' });
    }
  });

  it.each(['mcp2', 'mcp/v2', 'apps/mcp', 'x'])(
    'accepts the free path %s, which no other surface produces',
    (apppath) => {
      const result = expandApp(apppath);
      expect(result.ok).toBe(true);
    },
  );

  it('never lets the open surface of a template produce another surface address', () => {
    // For every template: expand each fixed surface, then feed its path to
    // each open surface of the same template.
    for (const template of [
      ...MCP_CONNECTOR_TEMPLATES,
      ...TEST_CONNECTOR_TEMPLATES,
    ]) {
      const fieldsByKey = new Map(template.fields.map((f) => [f.key, f]));
      const pathFieldOf = (urlTemplate: string): string | undefined =>
        [...urlTemplate.matchAll(/\{([^}]+)\}/g)]
          .map((match) => match[1])
          .find((key) => fieldsByKey.get(key)?.kind === 'path');
      const openSurfaces = template.surfaces.filter((surface) =>
        pathFieldOf(surface.urlTemplate),
      );
      for (const open of openSurfaces) {
        for (const fixed of template.surfaces) {
          if (pathFieldOf(fixed.urlTemplate)) continue;
          // The fixed surface's path with every token filled by a sample.
          const path = fixed.urlTemplate
            .replace(/^https:\/\/[^/]+\//, '')
            .replace(/\?.*$/, '')
            .replace(/\{[^}]+\}/g, 'sample1');
          const result = expandConnectorTemplate(template, {
            surfaceKey: open.key,
            fieldValues: {
              ...Object.fromEntries(
                getSurfaceFields(template, open).map((field) => [
                  field.key,
                  field.kind === 'hostname'
                    ? `acme.${template.allowedHostSuffixes[0]}`
                    : field.kind === 'hostLabel'
                      ? 'acme'
                      : '1',
                ]),
              ),
              [pathFieldOf(open.urlTemplate)!]: path,
            },
            audience: template.audiences[0],
          });
          expect(
            result,
            `${template.key}: ${open.key} given the path of ${fixed.key}`,
          ).toMatchObject({
            ok: false,
            conflictingSurfaceKey: fixed.key,
          });
        }
      }
    }
  });
});

describe('urlBelongsToTemplateSurface', () => {
  const databricks = getConnectorTemplate('databricks')!;
  const netsuite = getConnectorTemplate('netsuite')!;
  const GENIE =
    'https://adb-1234567890123456.7.azuredatabricks.net/ai-gateway/mcp-services/system.ai.genie_one_mcp';

  it('accepts the address a surface produces, with or without its query', () => {
    expect(urlBelongsToTemplateSurface(databricks, 'genie', GENIE)).toBe(true);
    expect(
      urlBelongsToTemplateSurface(databricks, 'genie', `${GENIE}?o=42`),
    ).toBe(true);
    expect(
      urlBelongsToTemplateSurface(
        netsuite,
        'all',
        'https://acct123.suitetalk.api.netsuite.com/services/mcp/v1/all',
      ),
    ).toBe(true);
  });

  it.each([
    ['another vendor', 'https://mcp.partner.example/mcp'],
    [
      'the same path on a host outside the allowed suffixes',
      'https://adb-1.azuredatabricks.net.evil.example/ai-gateway/mcp-services/system.ai.genie_one_mcp',
    ],
    [
      'the right host with the path of another surface',
      'https://adb-1.7.azuredatabricks.net/ai-gateway/mcp-services/system.ai.dbsql',
    ],
    ['a path one segment longer', `${GENIE}/extra`],
    ['a port', GENIE.replace('.net/', '.net:8443/')],
    ['userinfo', GENIE.replace('https://', 'https://user@')],
    ['plain http', GENIE.replace('https://', 'http://')],
    ['something that is not a URL', 'not a url'],
  ])('refuses %s', (_label, url) => {
    expect(urlBelongsToTemplateSurface(databricks, 'genie', url)).toBe(false);
  });

  it('holds a fixed host part to its literal, not only to the suffix list', () => {
    // On netsuite.com, but not the MCP host the surface names.
    expect(
      urlBelongsToTemplateSurface(
        netsuite,
        'all',
        'https://acct123.app.netsuite.com/services/mcp/v1/all',
      ),
    ).toBe(false);
  });

  it('refuses an unknown surface', () => {
    expect(urlBelongsToTemplateSurface(databricks, 'nope', GENIE)).toBe(false);
  });

  it('does not let the free-path surface claim an address a dedicated surface owns', () => {
    const host = 'https://adb-1.7.azuredatabricks.net';
    expect(
      urlBelongsToTemplateSurface(databricks, 'custom', `${host}/apps/my-mcp`),
    ).toBe(true);
    expect(
      urlBelongsToTemplateSurface(
        databricks,
        'custom',
        `${host}/ai-gateway/mcp-services/system.ai.dbsql`,
      ),
    ).toBe(false);
    expect(
      urlBelongsToTemplateSurface(
        databricks,
        'custom',
        `${host}/api/2.0/mcp/sql`,
      ),
    ).toBe(false);
  });
});

describe('normalizeTemplateFieldValues', () => {
  const notebook = findTemplateSurface(LUMENHALL_TEMPLATE, 'notebook')!;
  const search = findTemplateSurface(LUMENHALL_TEMPLATE, 'search')!;

  it.each([
    `https://${WORKSPACE}`,
    `https://${WORKSPACE}/`,
    `${WORKSPACE}/`,
    `HTTPS://ACME.Lumenhall-Cloud.example/browse/folders?view=all#top`,
    `http://${WORKSPACE}/login`,
  ])('reduces the pasted address %s to its host name', (pasted) => {
    expect(
      normalizeTemplateFieldValues(LUMENHALL_TEMPLATE, search, {
        workspace: pasted,
      }),
    ).toEqual({ workspace: WORKSPACE });
  });

  it('fills an empty field from the query parameter it declares', () => {
    expect(
      normalizeTemplateFieldValues(LUMENHALL_TEMPLATE, notebook, {
        workspace: `https://${WORKSPACE}/?t=42`,
        notebook: 'nb_1',
      }),
    ).toEqual({ workspace: WORKSPACE, notebook: 'nb_1', tenant: '42' });
  });

  it('keeps a value the person already typed in that field', () => {
    expect(
      normalizeTemplateFieldValues(LUMENHALL_TEMPLATE, notebook, {
        workspace: `https://${WORKSPACE}/?t=42`,
        tenant: '7',
      }),
    ).toEqual({ workspace: WORKSPACE, tenant: '7' });
  });

  it('does not fill a field the chosen surface does not use', () => {
    expect(
      normalizeTemplateFieldValues(LUMENHALL_TEMPLATE, search, {
        workspace: `https://${WORKSPACE}/?t=42`,
      }),
    ).toEqual({ workspace: WORKSPACE });
  });

  it.each([
    // A bare host name is what the field asks for.
    WORKSPACE,
    // Not addresses at all.
    'acme lumenhall',
    '',
    // An address that says more than a host: left for validation to refuse.
    `https://user@${WORKSPACE}/`,
    `https://user:pw@${WORKSPACE}/`,
    `https://${WORKSPACE}:8443/`,
    `ftp://${WORKSPACE}/`,
  ])('leaves %s exactly as typed', (typed) => {
    const values = { workspace: typed };
    expect(
      normalizeTemplateFieldValues(LUMENHALL_TEMPLATE, search, values),
    ).toBe(values);
  });

  it('does not make a refused host acceptable', () => {
    const values = normalizeTemplateFieldValues(LUMENHALL_TEMPLATE, search, {
      workspace: 'https://attacker.example/?x=acme.lumenhall-cloud.example',
    });
    expect(values).toEqual({ workspace: 'attacker.example' });
    expect(expandSearch(values.workspace)).toEqual({
      ok: false,
      code: 'host_not_allowed',
    });
  });
});

describe('host checks a form can run on one field', () => {
  it('names the host fields of a surface', () => {
    expect(
      getSurfaceHostFieldKeys(
        LUMENHALL_TEMPLATE,
        findTemplateSurface(LUMENHALL_TEMPLATE, 'notebook')!,
      ),
    ).toEqual(['workspace']);
    expect(
      getSurfaceHostFieldKeys(
        LUMENHALL_REGIONAL_TEMPLATE,
        findTemplateSurface(LUMENHALL_REGIONAL_TEMPLATE, 'app')!,
      ),
    ).toEqual(['tenant']);
  });

  it('judges a whole host name against the allowed suffixes', () => {
    const workspace = fieldOf(LUMENHALL_TEMPLATE, 'workspace');
    expect(
      isTemplateFieldHostAllowed(LUMENHALL_TEMPLATE, workspace, WORKSPACE),
    ).toBe(true);
    expect(
      isTemplateFieldHostAllowed(
        LUMENHALL_TEMPLATE,
        workspace,
        ' ACME.lumenhall-cloud.example ',
      ),
    ).toBe(true);
    expect(
      isTemplateFieldHostAllowed(
        LUMENHALL_TEMPLATE,
        workspace,
        'evil-lumenhall-cloud.example',
      ),
    ).toBe(false);
  });

  it('says nothing about a single label or about a template open to any host', () => {
    expect(
      isTemplateFieldHostAllowed(
        LUMENHALL_REGIONAL_TEMPLATE,
        fieldOf(LUMENHALL_REGIONAL_TEMPLATE, 'tenant'),
        'acme',
      ),
    ).toBe(true);
    const anyHost = { ...LUMENHALL_TEMPLATE, allowedHostSuffixes: [] };
    expect(
      isTemplateFieldHostAllowed(
        anyHost,
        fieldOf(anyHost, 'workspace'),
        'anything.example',
      ),
    ).toBe(true);
  });
});

describe('getTemplateTokenHelpUrl', () => {
  it('prefers the page for the instance host', () => {
    expect(
      getTemplateTokenHelpUrl(
        LUMENHALL_TEMPLATE,
        'acme.east.lumenhall-cloud.example',
      ),
    ).toBe('https://docs.lumenhall-cloud.example/east/tokens');
  });

  it('falls back to the general page for another host, or none yet', () => {
    const general = 'https://docs.lumenhall-cloud.example/tokens';
    expect(getTemplateTokenHelpUrl(LUMENHALL_TEMPLATE, WORKSPACE)).toBe(
      general,
    );
    // A lookalike of the listed suffix is not that suffix.
    expect(
      getTemplateTokenHelpUrl(
        LUMENHALL_TEMPLATE,
        'acme.northeast.lumenhall-cloud.example',
      ),
    ).toBe(general);
    expect(getTemplateTokenHelpUrl(LUMENHALL_TEMPLATE)).toBe(general);
  });

  it('is undefined for a template that names no page', () => {
    expect(
      getTemplateTokenHelpUrl(LUMENHALL_REGIONAL_TEMPLATE, WORKSPACE),
    ).toBeUndefined();
  });
});

describe('describeTemplateProblems', () => {
  it('finds nothing wrong with the test templates', () => {
    for (const template of TEST_CONNECTOR_TEMPLATES) {
      expect(describeTemplateProblems(template)).toEqual([]);
    }
  });

  it('names what is wrong with a broken template', () => {
    const broken: McpConnectorTemplate = {
      ...LUMENHALL_TEMPLATE,
      allowedHostSuffixes: [],
      fields: [
        { ...fieldOf(LUMENHALL_TEMPLATE, 'workspace'), required: false },
        { ...fieldOf(LUMENHALL_TEMPLATE, 'notebook'), pattern: '([' },
      ],
      surfaces: [
        {
          ...LUMENHALL_TEMPLATE.surfaces[0],
          urlTemplate: 'http://{workspace}/{missing}?q={notebook}',
        },
        LUMENHALL_TEMPLATE.surfaces[0],
      ],
      oauthEndpoints: undefined,
    };
    const problems = describeTemplateProblems(broken);
    expect(problems).toEqual(
      expect.arrayContaining([
        'a template for individuals must list allowed host suffixes',
        'field "notebook" has an unusable pattern',
        'duplicate surface keys',
        '"http://{workspace}/{missing}?q={notebook}" is not an https URL template',
        'optional field "workspace" must be a query value',
      ]),
    );
  });

  it.each(['api/sql', '/api/{workspace}', '/api?x=1', '/'])(
    'refuses the equivalent path %s',
    (path) => {
      const template: McpConnectorTemplate = {
        ...LUMENHALL_TEMPLATE,
        surfaces: [
          { ...LUMENHALL_TEMPLATE.surfaces[0], equivalentPaths: [path] },
          ...LUMENHALL_TEMPLATE.surfaces.slice(1),
        ],
      };
      expect(describeTemplateProblems(template)).toEqual([
        `surface "${LUMENHALL_TEMPLATE.surfaces[0].key}": equivalent path "${path}" must be a literal path starting with "/"`,
      ]);
    },
  );

  it('accepts a literal equivalent path', () => {
    const template: McpConnectorTemplate = {
      ...LUMENHALL_TEMPLATE,
      surfaces: [
        { ...LUMENHALL_TEMPLATE.surfaces[0], equivalentPaths: ['/api/2.0/x'] },
        ...LUMENHALL_TEMPLATE.surfaces.slice(1),
      ],
    };
    expect(describeTemplateProblems(template)).toEqual([]);
  });
});

describe('shipped templates', () => {
  it('are all well formed', () => {
    for (const template of MCP_CONNECTOR_TEMPLATES) {
      expect(
        describeTemplateProblems(template),
        `template ${template.key}`,
      ).toEqual([]);
    }
  });

  it('use keys that no catalog entry uses (one OAuth app namespace)', () => {
    const templateKeys = MCP_CONNECTOR_TEMPLATES.map((item) => item.key);
    expect(new Set(templateKeys).size).toBe(templateKeys.length);
    for (const key of templateKeys) {
      expect(MCP_CATALOG[key], `catalog key ${key}`).toBeUndefined();
    }
  });

  it('keeps NetSuite and Matomo admin-only, as they were', () => {
    expect(getConnectorTemplatesFor('admin').map((item) => item.key)).toEqual(
      expect.arrayContaining(['netsuite', 'matomo']),
    );
    const individualKeys = getConnectorTemplatesFor('individual').map(
      (item) => item.key,
    );
    expect(individualKeys).not.toContain('netsuite');
    expect(individualKeys).not.toContain('matomo');
  });

  it('expands NetSuite to the addresses the single-placeholder preset produced', () => {
    const netsuite = getConnectorTemplate('netsuite');
    expect(netsuite).toBeDefined();
    const result = expandConnectorTemplate(netsuite as McpConnectorTemplate, {
      surfaceKey: 'all',
      fieldValues: { accountid: '1234567-SB1' },
      audience: 'admin',
    });
    expect(result).toMatchObject({
      ok: true,
      url: 'https://1234567-sb1.suitetalk.api.netsuite.com/services/mcp/v1/all',
      transport: 'streamable-http',
      oauthScopes: ['mcp'],
      oauthEndpoints: {
        authorizationUrl:
          'https://1234567-sb1.app.netsuite.com/app/login/oauth2/authorize.nl',
        tokenUrl:
          'https://1234567-sb1.suitetalk.api.netsuite.com/services/rest/auth/oauth2/v1/token',
        refreshUrl:
          'https://1234567-sb1.suitetalk.api.netsuite.com/services/rest/auth/oauth2/v1/token',
      },
    });
    expect(netsuite?.authStyles).toEqual(['oauth']);
    // An account id cannot add host labels in front of netsuite.com.
    expect(
      expandConnectorTemplate(netsuite as McpConnectorTemplate, {
        surfaceKey: 'all',
        fieldValues: { accountid: 'evil.example' },
        audience: 'admin',
      }),
    ).toMatchObject({ ok: false, fieldErrors: { accountid: 'unsafe' } });
  });

  it('expands Matomo to the address the single-placeholder preset produced', () => {
    const matomo = getConnectorTemplate('matomo');
    const result = expandConnectorTemplate(matomo as McpConnectorTemplate, {
      surfaceKey: 'reports',
      fieldValues: { 'your-matomo-host': 'analytics.example.org' },
      audience: 'admin',
    });
    expect(result).toMatchObject({
      ok: true,
      url: 'https://analytics.example.org/index.php?module=API&method=McpServer.mcp&format=mcp',
      transport: 'streamable-http',
      oauthScopes: [],
    });
    expect(result.ok && result.oauthEndpoints).toBeUndefined();
    expect(matomo?.authStyles).toEqual(['bearer']);
  });
});
