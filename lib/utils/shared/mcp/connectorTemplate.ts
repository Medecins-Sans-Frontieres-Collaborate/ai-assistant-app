import { describeStartPollPairProblems } from '@/lib/utils/shared/mcp/toolResultReader';

import type {
  McpConnectorTemplate,
  McpConnectorTemplateField,
  McpConnectorTemplateSurface,
  McpTemplateAudience,
  McpTemplateFieldKind,
  McpTemplateTransport,
} from '@/config/mcpConnectorPresets';

/**
 * Turns a connector template plus field values into URLs. Pure and shared:
 * both forms call it for immediate feedback, and the server calls it as the
 * ONLY source of a template instance's URL, OAuth endpoints and scopes.
 *
 * The defence is layered on purpose, so that no single mistake in a template
 * or in a field pattern opens the host check:
 *
 * 1. Each value is checked against the fixed character rules of its field
 *    KIND (a DNS label, a hostname, URL-unreserved characters). Nothing that
 *    can change the structure of a URL (`/ \ ? # @ : %`, whitespace, control
 *    and non-ASCII characters) survives this, whatever the pattern says.
 * 2. Each value is checked against the field's own pattern.
 * 3. A token may only be substituted in the URL part its kind belongs to.
 * 4. The built URL is parsed, and the parsed host, path and query must equal
 *    what was built: any normalisation by the parser (dot segments, userinfo,
 *    a port, an IPv4 shorthand) is a rejection.
 * 5. The parsed hostname must match one of the template's allowed suffixes on
 *    a label boundary.
 *
 * The caller still applies the ordinary URL guards afterwards (https, public
 * host, DNS check, redirects refused): this module decides WHICH host, those
 * decide whether the host is safe to reach.
 */

/** Longest hostname DNS allows. */
const MAX_HOSTNAME_LENGTH = 253;
/** Longest single DNS label. */
const MAX_HOST_LABEL_LENGTH = 63;
/** Default cap for path and query values. */
const MAX_PATH_OR_QUERY_VALUE_LENGTH = 255;

/** One DNS label: letters, digits and inner hyphens. */
const HOST_LABEL_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/;
/** RFC 3986 "unreserved": the characters that never need percent-encoding. */
const URL_UNRESERVED_PATTERN = /^[A-Za-z0-9._~-]+$/;
/** A label of digits only: the last label of an IPv4 literal, never a TLD. */
const ALL_DIGITS_PATTERN = /^[0-9]+$/;
/** Path segments the URL parser would resolve away. */
const DOT_SEGMENTS: ReadonlySet<string> = new Set(['.', '..']);
/** `{fieldKey}` tokens in a URL template. */
const TOKEN_PATTERN = /\{([A-Za-z][A-Za-z0-9_-]*)\}/g;
/** Splits an https URL template into hostname, path and query. */
const URL_TEMPLATE_PATTERN = /^https:\/\/([^/?#]+)(\/[^?#]*)?(?:\?([^#]*))?$/;

const HOST_KINDS: ReadonlySet<McpTemplateFieldKind> = new Set([
  'hostLabel',
  'hostname',
]);
const PATH_KINDS: ReadonlySet<McpTemplateFieldKind> = new Set([
  'pathSegment',
  'path',
]);
const QUERY_KINDS: ReadonlySet<McpTemplateFieldKind> = new Set(['queryValue']);

/** Why one field value was refused. */
export type TemplateFieldErrorCode =
  | 'required'
  | 'too_long'
  /** Breaks the fixed character rules of the field's kind. */
  | 'unsafe'
  /** Well-formed, but not what the field's own pattern expects. */
  | 'pattern'
  /**
   * Well-formed, but it leads to an address another surface of the template
   * owns (see `conflictingSurfaceKey` on the failure).
   */
  | 'reserved';

/** Why an expansion was refused. */
export type TemplateExpansionErrorCode =
  | 'audience_not_allowed'
  | 'unknown_surface'
  | 'invalid_fields'
  | 'host_not_allowed'
  /** The template itself is wrong; fails closed. */
  | 'malformed_template';

export interface TemplateOauthEndpointUrls {
  authorizationUrl: string;
  tokenUrl: string;
  /** Defaults to tokenUrl when absent. */
  refreshUrl?: string;
}

export interface TemplateExpansionSuccess {
  ok: true;
  surface: McpConnectorTemplateSurface;
  url: string;
  transport: McpTemplateTransport;
  /** Scopes for the authorization request; from the surface, never the caller. */
  oauthScopes: string[];
  /** Present when the template spells its OAuth endpoints out. */
  oauthEndpoints?: TemplateOauthEndpointUrls;
  /** The accepted values, trimmed and normalised, for the fields in use. */
  fieldValues: Record<string, string>;
}

export interface TemplateExpansionFailure {
  ok: false;
  code: TemplateExpansionErrorCode;
  /** Present for 'invalid_fields': field key to the reason. */
  fieldErrors?: Record<string, TemplateFieldErrorCode>;
  /**
   * Present with a 'reserved' field error: the surface whose address the
   * values would have produced, which is the one to choose instead.
   */
  conflictingSurfaceKey?: string;
}

export type TemplateExpansionResult =
  | TemplateExpansionSuccess
  | TemplateExpansionFailure;

export interface TemplateExpansionRequest {
  surfaceKey: string;
  /** Untrusted. Keys the surface does not use are ignored. */
  fieldValues: Readonly<Record<string, string>>;
  /** Who is creating the connector; individuals get the strict host rules. */
  audience: McpTemplateAudience;
}

type FieldValidation =
  | { ok: true; value: string }
  | { ok: false; code: TemplateFieldErrorCode };

function isValidHostname(hostname: string): boolean {
  if (hostname.length === 0 || hostname.length > MAX_HOSTNAME_LENGTH) {
    return false;
  }
  const labels = hostname.split('.');
  return labels.every(
    (label) =>
      label.length <= MAX_HOST_LABEL_LENGTH && HOST_LABEL_PATTERN.test(label),
  );
}

/**
 * Whether a hostname is the suffix itself or a subdomain of it, compared on
 * label boundaries and without regard to case.
 *
 * Fails closed on anything that is not a plain ASCII hostname: a trailing dot,
 * an empty label, or non-ASCII characters never match.
 *
 * @param hostname - The hostname to test (as `URL.hostname` reports it).
 * @param suffix - An allowed suffix such as `cloud.example.com`.
 * @returns True only for `cloud.example.com` and `x.cloud.example.com`,
 *   never for `evil-cloud.example.com` or `cloud.example.com.evil.net`.
 */
export function hostnameMatchesSuffix(
  hostname: string,
  suffix: string,
): boolean {
  if (!isValidHostname(hostname) || !isValidHostname(suffix)) return false;
  const host = hostname.toLowerCase();
  const allowed = suffix.toLowerCase();
  return host === allowed || host.endsWith(`.${allowed}`);
}

/**
 * Whether a hostname matches any of a template's allowed suffixes.
 *
 * @param hostname - The hostname to test.
 * @param suffixes - The template's `allowedHostSuffixes`.
 * @returns False for an empty list: no suffix means nothing is allowed here.
 */
export function isHostnameAllowed(
  hostname: string,
  suffixes: readonly string[],
): boolean {
  return suffixes.some((suffix) => hostnameMatchesSuffix(hostname, suffix));
}

function kindMaxLength(kind: McpTemplateFieldKind): number {
  if (kind === 'hostLabel') return MAX_HOST_LABEL_LENGTH;
  if (kind === 'hostname') return MAX_HOSTNAME_LENGTH;
  return MAX_PATH_OR_QUERY_VALUE_LENGTH;
}

function isSafePathSegment(segment: string): boolean {
  return URL_UNRESERVED_PATTERN.test(segment) && !DOT_SEGMENTS.has(segment);
}

/** The fixed character rules of a field kind, independent of any pattern. */
function isSafeForKind(kind: McpTemplateFieldKind, value: string): boolean {
  switch (kind) {
    case 'hostLabel':
      return HOST_LABEL_PATTERN.test(value);
    case 'hostname': {
      const labels = value.split('.');
      return (
        labels.length >= 2 &&
        isValidHostname(value) &&
        !ALL_DIGITS_PATTERN.test(labels[labels.length - 1])
      );
    }
    case 'pathSegment':
      return isSafePathSegment(value);
    case 'path':
      return value.split('/').every(isSafePathSegment);
    case 'queryValue':
      return URL_UNRESERVED_PATTERN.test(value);
  }
}

function checkFieldValue(
  field: McpConnectorTemplateField,
  rawValue: string | undefined,
): FieldValidation {
  const trimmed = (rawValue ?? '').trim();
  if (trimmed.length === 0) {
    return field.required
      ? { ok: false, code: 'required' }
      : { ok: true, value: '' };
  }
  const maxLength = Math.min(
    kindMaxLength(field.kind),
    field.maxLength ?? Number.POSITIVE_INFINITY,
  );
  if (trimmed.length > maxLength) return { ok: false, code: 'too_long' };
  // Kind rules run on the value AS TYPED, before any case folding, so a
  // non-ASCII character that lowercases to an ASCII one is still refused.
  if (!isSafeForKind(field.kind, trimmed)) return { ok: false, code: 'unsafe' };

  const value = HOST_KINDS.has(field.kind) ? trimmed.toLowerCase() : trimmed;
  let pattern: RegExp;
  try {
    pattern = new RegExp(`^(?:${field.pattern})$`);
  } catch {
    // An unusable pattern must not turn into "anything goes".
    return { ok: false, code: 'pattern' };
  }
  return pattern.test(value)
    ? { ok: true, value }
    : { ok: false, code: 'pattern' };
}

/**
 * Validates one field value against its kind and its pattern.
 *
 * @param field - The template field.
 * @param rawValue - The untrusted value; surrounding whitespace is ignored.
 * @returns The reason it was refused, or null when it is acceptable (a blank
 *   value is acceptable only for an optional field).
 */
export function validateTemplateFieldValue(
  field: McpConnectorTemplateField,
  rawValue: string | undefined,
): TemplateFieldErrorCode | null {
  const result = checkFieldValue(field, rawValue);
  return result.ok ? null : result.code;
}

/**
 * Finds a surface of a template by key.
 *
 * @param template - The template to search.
 * @param surfaceKey - The surface key, typically client-supplied.
 * @returns The surface, or undefined when the template has none by that key.
 */
export function findTemplateSurface(
  template: McpConnectorTemplate,
  surfaceKey: string,
): McpConnectorTemplateSurface | undefined {
  return template.surfaces.find((surface) => surface.key === surfaceKey);
}

function tokensOf(urlTemplate: string): string[] {
  return [...urlTemplate.matchAll(TOKEN_PATTERN)].map((match) => match[1]);
}

function oauthTemplatesOf(template: McpConnectorTemplate): string[] {
  const endpoints = template.oauthEndpoints;
  if (!endpoints) return [];
  return [
    endpoints.authorizationUrlTemplate,
    endpoints.tokenUrlTemplate,
    ...(endpoints.refreshUrlTemplate ? [endpoints.refreshUrlTemplate] : []),
  ];
}

/**
 * The fields a surface needs, in the template's declaration order: every
 * field named in the surface URL or in the template's OAuth endpoints.
 *
 * @param template - The template the surface belongs to.
 * @param surface - The surface being set up.
 * @returns The fields to ask for; fields other surfaces use are left out.
 */
export function getSurfaceFields(
  template: McpConnectorTemplate,
  surface: McpConnectorTemplateSurface,
): McpConnectorTemplateField[] {
  const used = new Set(
    [surface.urlTemplate, ...oauthTemplatesOf(template)].flatMap(tokensOf),
  );
  return template.fields.filter((field) => used.has(field.key));
}

/** Substitutes tokens in one URL part, refusing kinds that do not belong there. */
function substitutePart(
  part: string,
  allowedKinds: ReadonlySet<McpTemplateFieldKind>,
  fieldsByKey: ReadonlyMap<string, McpConnectorTemplateField>,
  values: Readonly<Record<string, string>>,
): string | null {
  let malformed = false;
  const substituted = part.replace(TOKEN_PATTERN, (_token, key: string) => {
    const field = fieldsByKey.get(key);
    const value = values[key];
    if (!field || !allowedKinds.has(field.kind) || !value) {
      malformed = true;
      return '';
    }
    return value;
  });
  // A brace left over is a token the pattern did not recognise.
  return malformed || /[{}]/.test(substituted) ? null : substituted;
}

/**
 * Builds one URL from a template string and already-validated values, then
 * proves the parser sees exactly the host, path and query that were built.
 */
function buildUrl(
  urlTemplate: string,
  fieldsByKey: ReadonlyMap<string, McpConnectorTemplateField>,
  values: Readonly<Record<string, string>>,
): URL | null {
  const parts = URL_TEMPLATE_PATTERN.exec(urlTemplate);
  if (!parts) return null;
  const [, hostTemplate, pathTemplate = '', queryTemplate] = parts;

  const host = substitutePart(hostTemplate, HOST_KINDS, fieldsByKey, values);
  const path = substitutePart(pathTemplate, PATH_KINDS, fieldsByKey, values);
  if (host === null || path === null) return null;

  let query = '';
  if (queryTemplate !== undefined) {
    const pairs: string[] = [];
    for (const pair of queryTemplate.split('&')) {
      // A blank OPTIONAL value drops its whole `name=value` pair.
      const isBlankOptional = tokensOf(pair).some(
        (key) => fieldsByKey.get(key)?.required === false && !values[key],
      );
      if (isBlankOptional) continue;
      const built = substitutePart(pair, QUERY_KINDS, fieldsByKey, values);
      if (built === null) return null;
      pairs.push(built);
    }
    query = pairs.join('&');
  }

  const text = `https://${host}${path}${query ? `?${query}` : ''}`;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  const isExactlyAsBuilt =
    url.protocol === 'https:' &&
    url.username === '' &&
    url.password === '' &&
    url.port === '' &&
    url.hash === '' &&
    url.hostname === host &&
    url.pathname === (path || '/') &&
    url.search === (query ? `?${query}` : '');
  return isExactlyAsBuilt ? url : null;
}

function escapeForRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
}

/**
 * The paths a surface's URL template can produce, as a pattern, and whether
 * the surface is "open": one whose path holds a `path` field, so the person
 * types several segments freely.
 *
 * Matching ignores case on purpose. Whether a vendor routes paths without
 * regard to case is not something a template can know, and refusing a path
 * that differs from a dedicated surface only by case is the safe side.
 */
function pathShapeOf(
  urlTemplate: string,
  fieldsByKey: ReadonlyMap<string, McpConnectorTemplateField>,
): { pattern: RegExp; isOpen: boolean } | null {
  const parts = URL_TEMPLATE_PATTERN.exec(urlTemplate);
  if (!parts) return null;
  const pathTemplate = parts[2] ?? '/';
  let isOpen = false;
  let source = '';
  let literalStart = 0;
  for (const match of pathTemplate.matchAll(TOKEN_PATTERN)) {
    source += escapeForRegExp(pathTemplate.slice(literalStart, match.index));
    if (fieldsByKey.get(match[1])?.kind === 'path') {
      isOpen = true;
      source += '[^/]+(?:/[^/]+)*';
    } else {
      source += '[^/]+';
    }
    literalStart = match.index + match[0].length;
  }
  source += escapeForRegExp(pathTemplate.slice(literalStart));
  return { pattern: new RegExp(`^${source}$`, 'i'), isOpen };
}

/**
 * For an open surface, the other surface of the template whose address the
 * built path belongs to, if any.
 *
 * A surface with a free path could otherwise be pointed at the address of a
 * dedicated surface, and the instance would then carry none of what that
 * surface declares: its maturity label, its warning and acknowledgement, its
 * scopes, its start-and-poll pairs. So a free path may not land on a path
 * that a surface without a free path can produce.
 *
 * @returns The owning surface, or undefined when the path is free to use
 *   (always, for a surface that has no `path` field).
 */
function findSurfaceOwningPath(
  template: McpConnectorTemplate,
  surface: McpConnectorTemplateSurface,
  pathname: string,
  fieldsByKey: ReadonlyMap<string, McpConnectorTemplateField>,
): McpConnectorTemplateSurface | undefined {
  if (!pathShapeOf(surface.urlTemplate, fieldsByKey)?.isOpen) return undefined;
  const loweredPath = pathname.toLowerCase();
  return template.surfaces.find((other) => {
    if (other.key === surface.key) return false;
    // Further addresses the vendor serves the same thing at. Compared without
    // regard to case, like the patterns (see pathShapeOf).
    const isEquivalent = (other.equivalentPaths ?? []).some(
      (path) => path.toLowerCase() === loweredPath,
    );
    if (isEquivalent) return true;
    const shape = pathShapeOf(other.urlTemplate, fieldsByKey);
    return !!shape && !shape.isOpen && shape.pattern.test(pathname);
  });
}

/**
 * The hostnames a surface's URL template can produce, as a pattern. A
 * `hostLabel` field stands for one DNS label and a `hostname` field for one
 * or more; everything else in the host is literal. Case is ignored, as DNS
 * does.
 */
function hostShapeOf(
  urlTemplate: string,
  fieldsByKey: ReadonlyMap<string, McpConnectorTemplateField>,
): RegExp | null {
  const parts = URL_TEMPLATE_PATTERN.exec(urlTemplate);
  if (!parts) return null;
  const hostTemplate = parts[1];
  let source = '';
  let literalStart = 0;
  for (const match of hostTemplate.matchAll(TOKEN_PATTERN)) {
    source += escapeForRegExp(hostTemplate.slice(literalStart, match.index));
    source +=
      fieldsByKey.get(match[1])?.kind === 'hostname'
        ? '[A-Za-z0-9-]+(?:\\.[A-Za-z0-9-]+)*'
        : '[A-Za-z0-9-]+';
    literalStart = match.index + match[0].length;
  }
  source += escapeForRegExp(hostTemplate.slice(literalStart));
  return new RegExp(`^${source}$`, 'i');
}

/**
 * Whether an address is one that a surface of a template describes: the
 * host has the shape of the surface's host and is on the template's allowed
 * suffixes (when it lists any), and the path is one the surface's URL
 * template produces and no dedicated surface owns.
 *
 * This is the check for a connector whose URL was NOT built from the
 * template at the time of use (an admin connector, whose URL box can be
 * edited by hand): what a surface declares (its start-and-poll pairs, its
 * maturity label, its warnings) may only be applied to a server the
 * surface is about. The query string is not compared: it selects within a
 * server and never changes which server or tool set is reached.
 *
 * @param template - The template (trusted configuration).
 * @param surfaceKey - The surface the connector claims.
 * @param url - The connector's address (untrusted).
 * @returns False for an unknown surface, an address that does not parse as
 *   plain https (userinfo or a port included), and any host or path the
 *   surface does not describe. Never throws.
 *
 * @example
 * urlBelongsToTemplateSurface(template, 'reports', connector.url);
 */
export function urlBelongsToTemplateSurface(
  template: McpConnectorTemplate,
  surfaceKey: string,
  url: string,
): boolean {
  const surface = findTemplateSurface(template, surfaceKey);
  if (!surface) return false;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.port !== ''
  ) {
    return false;
  }
  const fieldsByKey = new Map(template.fields.map((f) => [f.key, f]));
  const hostShape = hostShapeOf(surface.urlTemplate, fieldsByKey);
  const pathShape = pathShapeOf(surface.urlTemplate, fieldsByKey);
  if (!hostShape || !pathShape) return false;
  if (!hostShape.test(parsed.hostname)) return false;
  if (
    template.allowedHostSuffixes.length > 0 &&
    !isHostnameAllowed(parsed.hostname, template.allowedHostSuffixes)
  ) {
    return false;
  }
  if (!pathShape.pattern.test(parsed.pathname)) return false;
  return !findSurfaceOwningPath(
    template,
    surface,
    parsed.pathname,
    fieldsByKey,
  );
}

/** The keys of a surface's fields that sit in the given URL part kinds. */
function surfaceFieldKeysOfKinds(
  template: McpConnectorTemplate,
  surface: McpConnectorTemplateSurface,
  kinds: ReadonlySet<McpTemplateFieldKind>,
): string[] {
  return getSurfaceFields(template, surface)
    .filter((field) => kinds.has(field.kind))
    .map((field) => field.key);
}

/**
 * The fields of a surface that make up the host of its address: the ones to
 * point at when the expansion is refused with 'host_not_allowed'.
 *
 * @param template - The template the surface belongs to.
 * @param surface - The surface being set up.
 * @returns Field keys, in the template's declaration order.
 */
export function getSurfaceHostFieldKeys(
  template: McpConnectorTemplate,
  surface: McpConnectorTemplateSurface,
): string[] {
  return surfaceFieldKeysOfKinds(template, surface, HOST_KINDS);
}

/**
 * Whether a value typed into one field is, by itself, a host the template
 * accepts. Lets a form say so when the person leaves the field instead of
 * at Save.
 *
 * @param template - The template (its `allowedHostSuffixes` decide).
 * @param field - The field the value belongs to.
 * @param rawValue - The untrusted value; surrounding whitespace is ignored.
 * @returns False only for a whole `hostname` value outside a non-empty
 *   suffix list. True for every other kind (one label says nothing about
 *   the host it will be part of) and for a template that allows any host.
 */
export function isTemplateFieldHostAllowed(
  template: McpConnectorTemplate,
  field: McpConnectorTemplateField,
  rawValue: string,
): boolean {
  if (field.kind !== 'hostname') return true;
  if (template.allowedHostSuffixes.length === 0) return true;
  return isHostnameAllowed(
    rawValue.trim().toLowerCase(),
    template.allowedHostSuffixes,
  );
}

/** Characters that only an address has, never a bare hostname. */
const ADDRESS_ONLY_PATTERN = /[/?#]/;
/** A URL scheme at the start of a value. */
const URL_SCHEME_PATTERN = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//;

/**
 * Reads a value as a pasted address.
 *
 * @returns The parsed URL, or null when the value is not an address (a bare
 *   hostname, free text) or is one this convenience must not rewrite: an
 *   address with a user name, a password or a port says something the
 *   hostname alone would silently drop, so it is left for validation to
 *   refuse as typed.
 */
function parsePastedAddress(rawValue: string): URL | null {
  const value = rawValue.trim();
  if (!ADDRESS_ONLY_PATTERN.test(value)) return null;
  let url: URL;
  try {
    url = new URL(URL_SCHEME_PATTERN.test(value) ? value : `https://${value}`);
  } catch {
    return null;
  }
  const isPlainWebAddress =
    (url.protocol === 'https:' || url.protocol === 'http:') &&
    url.username === '' &&
    url.password === '' &&
    url.port === '' &&
    url.hostname !== '';
  return isPlainWebAddress ? url : null;
}

/**
 * Tidies what a person typed or pasted into a surface's fields, for the
 * forms: an address pasted into a `hostname` field is reduced to its host
 * name, and fields that declare `pastedUrlQueryParameter` are filled from
 * that address's query when they are still empty.
 *
 * This is a convenience in front of validation, never a replacement for it:
 * the returned values go through `expandConnectorTemplate` like typed ones,
 * and the server only ever receives field values.
 *
 * @param template - The template the surface belongs to.
 * @param surface - The surface being set up.
 * @param values - Field key to the value typed so far.
 * @returns The same object when nothing changed, otherwise a copy with the
 *   reduced host name and any filled fields.
 *
 * @example
 * // With a hostname field `workspace` and a field `tenant` that declares
 * // pastedUrlQueryParameter 't':
 * normalizeTemplateFieldValues(template, surface, {
 *   workspace: 'https://acme.cloud.example/home?t=42',
 * }); // { workspace: 'acme.cloud.example', tenant: '42' }
 */
export function normalizeTemplateFieldValues(
  template: McpConnectorTemplate,
  surface: McpConnectorTemplateSurface,
  values: Readonly<Record<string, string>>,
): Readonly<Record<string, string>> {
  const fields = getSurfaceFields(template, surface);
  let normalized: Record<string, string> | null = null;
  for (const field of fields) {
    if (field.kind !== 'hostname') continue;
    const address = parsePastedAddress(values[field.key] ?? '');
    if (!address) continue;
    normalized = normalized ?? { ...values };
    normalized[field.key] = address.hostname;
    for (const other of fields) {
      const parameter = other.pastedUrlQueryParameter;
      if (!parameter || (normalized[other.key] ?? '').trim()) continue;
      const pasted = address.searchParams.get(parameter);
      if (pasted) normalized[other.key] = pasted;
    }
  }
  return normalized ?? values;
}

/**
 * Where a person creates a token for an instance of a template: the page for
 * the instance's host when the template lists one, otherwise the template's
 * general page.
 *
 * @param template - The template.
 * @param hostname - The instance's host name, when it is known yet.
 * @returns The URL, or undefined when the template names no such page.
 */
export function getTemplateTokenHelpUrl(
  template: McpConnectorTemplate,
  hostname?: string,
): string | undefined {
  const forHost = hostname
    ? template.tokenHelpUrlsByHostSuffix?.find((entry) =>
        hostnameMatchesSuffix(hostname, entry.hostSuffix),
      )
    : undefined;
  return forHost?.url ?? template.tokenHelpUrl;
}

/**
 * Expands a template into the URL, OAuth endpoints and scopes of one
 * instance. This is the single place a template becomes a URL.
 *
 * @param template - The template (trusted configuration).
 * @param request - The surface key, the untrusted field values and who is
 *   asking. For `individual` the template must list that audience and declare
 *   allowed host suffixes; for `admin` an empty suffix list means any host.
 * @returns The expansion, or a failure code (with per-field reasons for
 *   'invalid_fields'). Never throws.
 *
 * @example
 * expandConnectorTemplate(template, {
 *   surfaceKey: 'reports',
 *   fieldValues: { workspace: 'acme' },
 *   audience: 'individual',
 * });
 */
export function expandConnectorTemplate(
  template: McpConnectorTemplate,
  request: TemplateExpansionRequest,
): TemplateExpansionResult {
  if (!template.audiences.includes(request.audience)) {
    return { ok: false, code: 'audience_not_allowed' };
  }
  // An individual's instance is only as safe as the host list: a template
  // without one cannot constrain anything, so it cannot be instantiated.
  if (
    request.audience === 'individual' &&
    template.allowedHostSuffixes.length === 0
  ) {
    return { ok: false, code: 'malformed_template' };
  }
  const surface = findTemplateSurface(template, request.surfaceKey);
  if (!surface) return { ok: false, code: 'unknown_surface' };

  const fieldValues: Record<string, string> = {};
  const fieldErrors: Record<string, TemplateFieldErrorCode> = {};
  for (const field of getSurfaceFields(template, surface)) {
    // Own properties only: a key such as `constructor` must not resolve to
    // something inherited from Object.prototype.
    const raw = Object.prototype.hasOwnProperty.call(
      request.fieldValues,
      field.key,
    )
      ? request.fieldValues[field.key]
      : undefined;
    const result = checkFieldValue(
      field,
      typeof raw === 'string' ? raw : undefined,
    );
    if (result.ok) {
      fieldValues[field.key] = result.value;
    } else {
      fieldErrors[field.key] = result.code;
    }
  }
  if (Object.keys(fieldErrors).length > 0) {
    return { ok: false, code: 'invalid_fields', fieldErrors };
  }

  const fieldsByKey = new Map(template.fields.map((f) => [f.key, f]));
  const isHostAcceptable = (url: URL): boolean =>
    template.allowedHostSuffixes.length === 0 ||
    isHostnameAllowed(url.hostname, template.allowedHostSuffixes);

  const url = buildUrl(surface.urlTemplate, fieldsByKey, fieldValues);
  if (!url) return { ok: false, code: 'malformed_template' };
  if (!isHostAcceptable(url)) return { ok: false, code: 'host_not_allowed' };
  const owningSurface = findSurfaceOwningPath(
    template,
    surface,
    url.pathname,
    fieldsByKey,
  );
  if (owningSurface) {
    return {
      ok: false,
      code: 'invalid_fields',
      fieldErrors: Object.fromEntries(
        surfaceFieldKeysOfKinds(template, surface, PATH_KINDS).map(
          (key): [string, TemplateFieldErrorCode] => [key, 'reserved'],
        ),
      ),
      conflictingSurfaceKey: owningSurface.key,
    };
  }

  let oauthEndpoints: TemplateOauthEndpointUrls | undefined;
  if (template.oauthEndpoints) {
    const { authorizationUrlTemplate, tokenUrlTemplate, refreshUrlTemplate } =
      template.oauthEndpoints;
    const authorization = buildUrl(
      authorizationUrlTemplate,
      fieldsByKey,
      fieldValues,
    );
    const token = buildUrl(tokenUrlTemplate, fieldsByKey, fieldValues);
    const refresh = refreshUrlTemplate
      ? buildUrl(refreshUrlTemplate, fieldsByKey, fieldValues)
      : undefined;
    if (!authorization || !token || refresh === null) {
      return { ok: false, code: 'malformed_template' };
    }
    // Sign-in endpoints receive the authorization code and the refresh
    // token, so they are held to the same host list as the server itself.
    const endpointUrls = [authorization, token, ...(refresh ? [refresh] : [])];
    if (!endpointUrls.every(isHostAcceptable)) {
      return { ok: false, code: 'host_not_allowed' };
    }
    oauthEndpoints = {
      authorizationUrl: authorization.href,
      tokenUrl: token.href,
      ...(refresh ? { refreshUrl: refresh.href } : {}),
    };
  }

  return {
    ok: true,
    surface,
    url: url.href,
    transport: surface.transport,
    oauthScopes: [...(surface.oauthScopes ?? [])],
    ...(oauthEndpoints ? { oauthEndpoints } : {}),
    fieldValues,
  };
}

function partKindsOf(
  urlTemplate: string,
): Array<{ key: string; kinds: ReadonlySet<McpTemplateFieldKind> }> | null {
  const parts = URL_TEMPLATE_PATTERN.exec(urlTemplate);
  if (!parts) return null;
  const [, host, path = '', query = ''] = parts;
  return [
    ...tokensOf(host).map((key) => ({ key, kinds: HOST_KINDS })),
    ...tokensOf(path).map((key) => ({ key, kinds: PATH_KINDS })),
    ...tokensOf(query).map((key) => ({ key, kinds: QUERY_KINDS })),
  ];
}

/**
 * Lists everything wrong with a template's own definition. Templates are
 * data, so this is the check that stands in for a compiler: the test suite
 * asserts it returns nothing for every shipped template.
 *
 * @param template - The template to inspect.
 * @returns Human-readable problems; empty when the template is well formed.
 */
export function describeTemplateProblems(
  template: McpConnectorTemplate,
): string[] {
  const problems: string[] = [];
  const fieldsByKey = new Map(template.fields.map((f) => [f.key, f]));

  if (template.surfaces.length === 0) problems.push('no surfaces');
  if (template.authStyles.length === 0) problems.push('no auth styles');
  if (template.audiences.length === 0) problems.push('no audiences');
  if (fieldsByKey.size !== template.fields.length) {
    problems.push('duplicate field keys');
  }
  if (
    new Set(template.surfaces.map((s) => s.key)).size !==
    template.surfaces.length
  ) {
    problems.push('duplicate surface keys');
  }
  if (
    template.audiences.includes('individual') &&
    template.allowedHostSuffixes.length === 0
  ) {
    problems.push('a template for individuals must list allowed host suffixes');
  }
  for (const suffix of template.allowedHostSuffixes) {
    if (!isValidHostname(suffix) || !suffix.includes('.')) {
      problems.push(`allowed host suffix "${suffix}" is not a hostname`);
    }
  }
  for (const surface of template.surfaces) {
    for (const path of surface.equivalentPaths ?? []) {
      if (!/^\/[^?#{}\s]+$/.test(path)) {
        problems.push(
          `surface "${surface.key}": equivalent path "${path}" must be a literal path starting with "/"`,
        );
      }
    }
  }
  for (const field of template.fields) {
    try {
      new RegExp(`^(?:${field.pattern})$`);
    } catch {
      problems.push(`field "${field.key}" has an unusable pattern`);
    }
  }

  const urlTemplates = [
    ...template.surfaces.map((surface) => surface.urlTemplate),
    ...oauthTemplatesOf(template),
  ];
  for (const urlTemplate of urlTemplates) {
    const placements = partKindsOf(urlTemplate);
    if (!placements) {
      problems.push(`"${urlTemplate}" is not an https URL template`);
      continue;
    }
    for (const { key, kinds } of placements) {
      const field = fieldsByKey.get(key);
      if (!field) {
        problems.push(`"${urlTemplate}" names unknown field "${key}"`);
      } else if (!kinds.has(field.kind)) {
        problems.push(
          `field "${key}" (${field.kind}) is in the wrong part of "${urlTemplate}"`,
        );
      } else if (!field.required && field.kind !== 'queryValue') {
        problems.push(`optional field "${key}" must be a query value`);
      }
    }
  }
  for (const entry of template.tokenHelpUrlsByHostSuffix ?? []) {
    if (
      !isValidHostname(entry.hostSuffix) ||
      !entry.url.startsWith('https://')
    ) {
      problems.push(`token help for "${entry.hostSuffix}" is not usable`);
    }
  }
  for (const field of template.fields) {
    if (
      field.pastedUrlQueryParameter !== undefined &&
      !URL_UNRESERVED_PATTERN.test(field.pastedUrlQueryParameter)
    ) {
      problems.push(`field "${field.key}" names an unusable query parameter`);
    }
  }
  for (const surface of template.surfaces) {
    const pairs = surface.metadata?.startPollPairs ?? [];
    if (new Set(pairs.map((p) => p.startTool)).size !== pairs.length) {
      problems.push(`surface "${surface.key}" declares a start tool twice`);
    }
    for (const pair of pairs) {
      problems.push(...describeStartPollPairProblems(pair));
    }
  }
  return problems;
}
