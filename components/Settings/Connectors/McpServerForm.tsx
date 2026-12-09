'use client';

import { IconAlertCircle, IconCheck, IconX } from '@tabler/icons-react';
import { FC, useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import { useTranslations } from 'next-intl';

import useModal from '@/client/hooks/ui/useModal';

import { connectMcpOauth } from '@/client/services/mcp/mcpOauth';

import {
  expandConnectorTemplate,
  findTemplateSurface,
  getSurfaceHostFieldKeys,
  getTemplateTokenHelpUrl,
  isTemplateFieldHostAllowed,
  normalizeTemplateFieldValues,
  validateTemplateFieldValue,
} from '@/lib/utils/shared/mcp/connectorTemplate';

import {
  ConnectorTemplateFields,
  TemplateFieldProblem,
  useTemplateText,
} from './ConnectorTemplateFields';
import { OwnOauthAppFields } from './OwnOauthAppFields';
import { validateMcpServer } from './validateMcpServer';

import { McpAuthMode, McpServerConfig } from '@/client/stores/settingsStore';
import {
  McpConnectorTemplate,
  McpConnectorTemplateSurface,
  getConnectorTemplate,
  getConnectorTemplatesFor,
} from '@/config/mcpConnectorPresets';

interface McpServerFormProps {
  onSave: (server: McpServerConfig) => void;
  onClose: () => void;
  /** Present ⇒ edit mode (id/createdAt/token preserved unless replaced). */
  existingServer?: McpServerConfig;
  /**
   * Whether the deployment has an OAuth app for a template key (see
   * useMcpOauthAvailability). Absent = assume yes and let the server say no.
   */
  isOauthAppAvailable?: (templateKey: string) => boolean;
}

type FormAuthMode = Exclude<McpAuthMode, 'header'>;

const AUTH_MODE_LABEL_KEYS: Record<FormAuthMode, string> = {
  none: 'authModeNone',
  bearer: 'authModeBearer',
  oauth: 'authModeOauth',
};

/** The "enter an address yourself" choice in the connector type select. */
const CUSTOM_SERVER = '';

/** Where the dialog puts focus when it opens: its first field. */
const FIRST_FIELD_SELECTOR = 'select, input, textarea';
/** A control the form has marked wrong (see ConnectorTemplateFields). */
const INVALID_CONTROL_SELECTOR = '[aria-invalid="true"]';

/** The host name of an address, or null when it is not a URL. */
function hostnameOfAddress(address: string): string | null {
  try {
    return new URL(address).hostname.toLowerCase() || null;
  } catch {
    return null;
  }
}

/**
 * The host a server entry's credential is sent to: the host of its address,
 * which for a template instance is the address its template expands to.
 *
 * Convention, stated once and used for every kept credential in this form:
 * a saved token or OAuth client belongs to the HOST it was saved for. It is
 * reused only while the entry still points at that host, never for another
 * one, whatever else about the entry changed.
 *
 * @param server - The entry's free URL or its template reference.
 * @returns The lowercased host name, or null when none can be worked out
 *   (an unknown or no longer offered template, rejected values, no URL).
 */
function credentialHostOf(
  server: Pick<McpServerConfig, 'url' | 'template'>,
): string | null {
  if (!server.template) return hostnameOfAddress(server.url);
  const template = getConnectorTemplate(server.template.key);
  if (!template) return null;
  const expansion = expandConnectorTemplate(template, {
    surfaceKey: server.template.surface,
    fieldValues: server.template.fields,
    audience: 'individual',
  });
  return expansion.ok ? hostnameOfAddress(expansion.url) : null;
}

/**
 * Add/edit modal for USER-ADDED MCP servers (curated connectors use the
 * inline row instead — one field doesn't need a modal). Mirrors
 * AgentSourceForm: portal, per-field errors, validate-on-submit against
 * POST /api/mcp/tools. In edit mode the existing token is never echoed;
 * leaving the field blank keeps it.
 *
 * Two ways to say where the server is: a free https address, or a connector
 * template, where the user picks a surface and fills in named fields. For a
 * template nothing URL-shaped leaves this form: it sends the template key,
 * the surface key and the field values, and the server builds the address.
 * The expansion run here is only for immediate feedback.
 *
 * A kept credential stays with its host (see `credentialHostOf`): once the
 * entry points at another host, the saved token and OAuth client are not
 * sent there, and the person enters them again.
 *
 * Keyboard and screen reader behaviour: focus moves into the dialog when it
 * opens and back to what opened it when it closes, Tab stays inside, Escape
 * closes (`useModal`); a refused Save shows every problem at once and moves
 * focus to the first control that is wrong.
 */
export const McpServerForm: FC<McpServerFormProps> = ({
  onSave,
  onClose,
  existingServer,
  isOauthAppAvailable,
}) => {
  const t = useTranslations('connectors');
  const tCommon = useTranslations('common');
  const templateText = useTemplateText();
  const formId = useId();

  const individualTemplates = getConnectorTemplatesFor('individual');
  const existingTemplate = existingServer?.template
    ? getConnectorTemplate(existingServer.template.key)
    : undefined;

  const [name, setName] = useState(existingServer?.name ?? '');
  const [url, setUrl] = useState(existingServer?.url ?? '');
  const [templateKey, setTemplateKey] = useState(
    existingTemplate?.key ?? CUSTOM_SERVER,
  );
  const [surfaceKey, setSurfaceKey] = useState(
    existingServer?.template?.surface ??
      existingTemplate?.surfaces[0]?.key ??
      '',
  );
  const [templateValues, setTemplateValues] = useState<Record<string, string>>(
    existingServer?.template?.fields ?? {},
  );
  const [templateErrors, setTemplateErrors] = useState<
    Record<string, TemplateFieldProblem | undefined>
  >({});
  const template = individualTemplates.find((item) => item.key === templateKey);
  // The surface whose acknowledgement the person has given. A saved instance
  // was acknowledged when it was added, so its own surface starts ticked;
  // moving to another surface that asks for one means ticking again.
  const [acknowledgedSurfaceKey, setAcknowledgedSurfaceKey] = useState<
    string | null
  >(existingServer?.template?.surface ?? null);
  const [isAcknowledgementMissing, setIsAcknowledgementMissing] =
    useState(false);
  const surface = template
    ? findTemplateSurface(template, surfaceKey)
    : undefined;
  const isAcknowledged = acknowledgedSurfaceKey === surfaceKey;
  const [authMode, setAuthMode] = useState<FormAuthMode>(
    existingServer?.authMode === 'oauth'
      ? 'oauth'
      : existingServer?.authToken
        ? 'bearer'
        : (existingTemplate?.authStyles[0] ?? 'none'),
  );
  const [token, setToken] = useState('');
  // Optional user-supplied OAuth app (oauth mode). Blank = try dynamic
  // client registration against the server's published metadata.
  const [ownClientId, setOwnClientId] = useState(
    existingServer?.oauthApp?.clientId ?? '',
  );
  const [ownClientSecret, setOwnClientSecret] = useState('');
  const [fieldErrors, setFieldErrors] = useState<{
    name?: string;
    url?: string;
    token?: string;
    clientId?: string;
  }>({});
  const [error, setError] = useState<string | null>(null);
  const [isValidating, setIsValidating] = useState(false);
  const [toolCount, setToolCount] = useState<number | null>(null);

  // Escape, the Tab trap and returning focus to the opener. A click on the
  // overlay closes through the overlay's own handler below.
  const dialogRef = useModal(true, onClose, true);
  const errorBannerRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    dialogRef.current
      ?.querySelector<HTMLElement>(FIRST_FIELD_SELECTOR)
      ?.focus();
  }, [dialogRef]);
  // Raised after a refused Save or a failed connection: once the errors are
  // drawn, focus goes to the first control marked wrong, or to the banner.
  // Focusing also scrolls it into view in this tall, scrolling dialog.
  const [problemFocusRequests, setProblemFocusRequests] = useState(0);
  const requestProblemFocus = (): void =>
    setProblemFocusRequests((count) => count + 1);
  useEffect(() => {
    if (problemFocusRequests === 0) return;
    const firstInvalid = dialogRef.current?.querySelector<HTMLElement>(
      INVALID_CONTROL_SELECTOR,
    );
    (firstInvalid ?? errorBannerRef.current)?.focus();
  }, [problemFocusRequests, dialogRef]);

  /** The name offered for an instance: the vendor, and what is connected. */
  const suggestedNameFor = (
    nextTemplate: McpConnectorTemplate,
    nextSurface: McpConnectorTemplateSurface | undefined,
  ): string =>
    nextSurface && nextTemplate.surfaces.length > 1
      ? t('templateInstanceName', {
          template: nextTemplate.label,
          surface: templateText(nextSurface.label),
        })
      : nextTemplate.label;
  // The name this form last offered. While the name box still holds it (or
  // nothing), a new choice replaces it; a name the person typed is kept.
  const [offeredName, setOfferedName] = useState<string | null>(
    existingTemplate
      ? suggestedNameFor(
          existingTemplate,
          findTemplateSurface(existingTemplate, surfaceKey),
        )
      : null,
  );
  const offerName = (
    nextTemplate: McpConnectorTemplate,
    nextSurface: McpConnectorTemplateSurface | undefined,
  ): void => {
    const nextName = suggestedNameFor(nextTemplate, nextSurface);
    setName((current) =>
      current.trim() === '' || current === offeredName ? nextName : current,
    );
    setOfferedName(nextName);
  };

  const authModes: readonly FormAuthMode[] = template?.authStyles ?? [
    'none',
    'bearer',
    'oauth',
  ];
  // A template that forbids registering a client on the fly needs a client
  // id from somewhere: the user's own app, or one the deployment holds.
  const needsOwnOauthApp =
    !!template &&
    !template.allowDynamicClientRegistration &&
    isOauthAppAvailable?.(template.key) === false;

  const expandWith = (values: Readonly<Record<string, string>>) =>
    template
      ? expandConnectorTemplate(template, {
          surfaceKey,
          fieldValues: values,
          audience: 'individual',
        })
      : null;
  const expansion = expandWith(templateValues);

  // The saved credential is offered only while the entry still points at
  // the host it was saved for (the convention on credentialHostOf).
  const [savedCredentialHost] = useState<string | null>(() =>
    existingServer ? credentialHostOf(existingServer) : null,
  );
  const currentHostOf = (
    currentExpansion: ReturnType<typeof expandWith>,
  ): string | null =>
    template
      ? currentExpansion?.ok
        ? hostnameOfAddress(currentExpansion.url)
        : null
      : hostnameOfAddress(url.trim());
  const isSavedCredentialUsable = (
    currentExpansion: ReturnType<typeof expandWith>,
  ): boolean =>
    savedCredentialHost !== null &&
    savedCredentialHost === currentHostOf(currentExpansion);
  const currentHost = currentHostOf(expansion);
  const keepsSavedCredential = isSavedCredentialUsable(expansion);
  const keepsSavedToken = keepsSavedCredential && !!existingServer?.authToken;
  // A template that does not offer "no authentication" cannot be reached
  // with a blank token, so the token is asked for, not offered.
  const isTokenRequired = !!template && !template.authStyles.includes('none');
  const tokenHelpUrl = template
    ? getTemplateTokenHelpUrl(template, currentHost ?? undefined)
    : undefined;
  // The entry has a saved token that is for another host than the one it
  // now points at: said under the token box, so a blank box is understood.
  const isSavedTokenSetAside =
    !!existingServer?.authToken && currentHost !== null && !keepsSavedToken;

  const handleTemplateChange = (nextKey: string) => {
    const next = individualTemplates.find((item) => item.key === nextKey);
    setTemplateKey(next?.key ?? CUSTOM_SERVER);
    setSurfaceKey(next?.surfaces[0]?.key ?? '');
    setTemplateValues({});
    setTemplateErrors({});
    setAcknowledgedSurfaceKey(null);
    setIsAcknowledgementMissing(false);
    setFieldErrors({});
    setError(null);
    if (next) {
      offerName(next, next.surfaces[0]);
      setAuthMode(next.authStyles[0] ?? 'none');
    }
  };

  /**
   * Checks the whole form in one pass, so that every problem shows at once,
   * and records each problem on the control it belongs to.
   *
   * @returns Whether the form may be sent.
   */
  const validateFields = (
    currentExpansion: ReturnType<typeof expandWith>,
  ): boolean => {
    const errors: typeof fieldErrors = {};
    let isTemplatePartValid = true;
    if (!name.trim()) errors.name = t('nameRequired');
    if (template) {
      // The address comes from the template, so there is no URL to check.
      if (currentExpansion && !currentExpansion.ok) {
        isTemplatePartValid = false;
        if (currentExpansion.code === 'invalid_fields') {
          setTemplateErrors(currentExpansion.fieldErrors ?? {});
        } else if (currentExpansion.code === 'host_not_allowed' && surface) {
          // Said on the field that names the host, with what is accepted.
          setTemplateErrors(
            Object.fromEntries(
              getSurfaceHostFieldKeys(template, surface).map(
                (key): [string, TemplateFieldProblem] => [
                  key,
                  'host_not_allowed',
                ],
              ),
            ),
          );
        } else {
          setError(t('templateRejected'));
        }
      }
      if (surface?.acknowledgement && !isAcknowledged) {
        setIsAcknowledgementMissing(true);
        isTemplatePartValid = false;
      }
    } else if (!url.trim()) {
      errors.url = t('urlRequired');
    } else {
      try {
        const parsed = new URL(url.trim());
        if (parsed.protocol !== 'https:') errors.url = t('invalidUrl');
      } catch {
        errors.url = t('invalidUrl');
      }
    }
    const usesSavedCredential = isSavedCredentialUsable(currentExpansion);
    if (
      authMode === 'bearer' &&
      isTokenRequired &&
      !token.trim() &&
      !(usesSavedCredential && existingServer?.authToken)
    ) {
      errors.token = t('tokenRequired');
    }
    if (
      authMode === 'oauth' &&
      needsOwnOauthApp &&
      !ownClientId.trim() &&
      !(
        usesSavedCredential &&
        (existingServer?.oauthApp?.clientId || existingServer?.oauth?.clientId)
      )
    ) {
      // Nothing to sign in as: say so before any window opens.
      errors.clientId = t('oauthClientIdRequired');
    }
    setFieldErrors(errors);
    return isTemplatePartValid && Object.keys(errors).length === 0;
  };

  const handleSubmit = async () => {
    // A pasted address is reduced to what the fields ask for first, so that
    // what is checked and what is sent are the same values.
    const submittedValues =
      template && surface
        ? normalizeTemplateFieldValues(template, surface, templateValues)
        : templateValues;
    if (submittedValues !== templateValues) setTemplateValues(submittedValues);
    const submittedExpansion = expandWith(submittedValues);
    setError(null);
    if (!validateFields(submittedExpansion)) {
      requestProblemFocus();
      return;
    }
    const usesSavedCredential = isSavedCredentialUsable(submittedExpansion);
    const savedToken = usesSavedCredential
      ? existingServer?.authToken
      : undefined;
    const savedOauthApp = usesSavedCredential
      ? existingServer?.oauthApp
      : undefined;
    const savedOauthClient = usesSavedCredential
      ? existingServer?.oauth
      : undefined;

    const serverId = existingServer?.id ?? globalThis.crypto.randomUUID();
    // WHERE the server is: a template reference (keys and values only) or a
    // free URL, never both. The stored config and every request reuse it.
    const location =
      template && submittedExpansion?.ok
        ? {
            url: '',
            template: {
              key: template.key,
              surface: submittedExpansion.surface.key,
              fields: submittedExpansion.fieldValues,
            },
          }
        : { url: url.trim() };
    const base = {
      id: serverId,
      name: name.trim(),
      ...location,
      enabled: existingServer?.enabled ?? true,
      createdAt: existingServer?.createdAt ?? new Date().toISOString(),
    };
    const requestLocation = location.template
      ? { template: location.template }
      : { url: location.url };

    setIsValidating(true);
    setError(null);
    setToolCount(null);

    // OAuth custom servers: run the popup flow first (discovery + DCR go
    // through the same env-gated, SSRF-guarded proxy as catalog servers),
    // then validate with the fresh access token.
    if (authMode === 'oauth') {
      // Own-app precedence mirrors CuratedConnectorRow: entered app →
      // saved app → prior client → fresh DCR. The saved ones only while
      // the entry still points at the host they were saved for.
      const ownApp = ownClientId.trim()
        ? {
            clientId: ownClientId.trim(),
            ...(ownClientSecret.trim()
              ? { clientSecret: ownClientSecret.trim() }
              : {}),
          }
        : savedOauthApp;
      try {
        const oauth = await connectMcpOauth(
          { id: serverId, name: base.name, ...requestLocation },
          ownApp?.clientId ?? savedOauthClient?.clientId,
          ownApp?.clientSecret ?? savedOauthClient?.clientSecret,
        );
        const result = await validateMcpServer({
          id: serverId,
          name: base.name,
          ...requestLocation,
          authToken: oauth.accessToken,
        });
        setIsValidating(false);
        if (!result.ok) {
          setError(t('validationFailed'));
          requestProblemFocus();
          return;
        }
        setToolCount(result.toolCount);
        onSave({ ...base, authMode: 'oauth', oauth, oauthApp: ownApp });
      } catch (flowError) {
        setIsValidating(false);
        const kind =
          flowError instanceof Error ? flowError.message : 'oauth_failed';
        requestProblemFocus();
        if (kind === 'oauth_client_id_required') {
          // The server is the one saying it: same place as when the form
          // knows beforehand.
          setFieldErrors((prev) => ({
            ...prev,
            clientId: t('oauthClientIdRequired'),
          }));
          return;
        }
        setError(
          kind === 'oauth_denied'
            ? t('oauthDenied')
            : kind === 'oauth_timeout'
              ? t('oauthTimeout')
              : kind === 'oauth_cancelled'
                ? t('oauthCancelled')
                : kind === 'oauth_unavailable'
                  ? t('oauthUnavailable')
                  : t('oauthFailed'),
        );
      }
      return;
    }

    const effectiveToken =
      authMode === 'none' ? undefined : token.trim() || savedToken || undefined;

    const result = await validateMcpServer({
      id: serverId,
      name: base.name,
      ...requestLocation,
      ...(effectiveToken ? { authToken: effectiveToken } : {}),
    });
    setIsValidating(false);

    if (!result.ok) {
      setError(
        result.errorKind === 'auth' ? t('authFailed') : t('validationFailed'),
      );
      requestProblemFocus();
      return;
    }
    setToolCount(result.toolCount);

    onSave({
      ...base,
      authMode: effectiveToken ? 'bearer' : 'none',
      authToken: effectiveToken,
    });
  };

  // No SSR-mount guard needed: this modal only renders after a user click,
  // so document is always available for the portal.
  const fieldBorder = (hasError?: string) =>
    hasError
      ? 'border-red-400 dark:border-red-500'
      : 'border-gray-200 dark:border-gray-700';
  const labelClass =
    'mb-1 block text-sm font-medium text-gray-900 dark:text-white';
  const inputClass = (hasError?: string) =>
    `w-full rounded-lg border ${fieldBorder(hasError)} bg-gray-50 dark:bg-gray-800 px-3 py-2 text-sm text-gray-900 dark:text-white placeholder:text-gray-400 dark:placeholder:text-gray-500 focus:border-blue-500 focus:outline-none`;

  return createPortal(
    // The settings dialog closes on a press outside its own element, and this
    // portal is outside it: the mark tells it this is one of its children.
    <div
      data-settings-portal=""
      className="fixed inset-0 z-[200] flex items-center justify-center bg-black/60"
      onClick={onClose}
    >
      {/* The dialog role sits on a wrapper: a form element may not carry
          it. */}
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={`${formId}-title`}
        className="relative mx-4 w-full max-w-lg rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 p-6 shadow-2xl max-h-[90vh] overflow-y-auto"
        onClick={(e) => e.stopPropagation()}
      >
        <form
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            if (!isValidating) void handleSubmit();
          }}
        >
          <div className="mb-1 flex items-center justify-between">
            <h3
              id={`${formId}-title`}
              className="text-lg font-semibold text-gray-900 dark:text-white"
            >
              {existingServer ? t('editServer') : t('addServer')}
            </h3>
            <button
              type="button"
              onClick={onClose}
              aria-label={tCommon('close')}
              className="rounded-lg p-1 text-gray-500 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-800"
            >
              <IconX size={20} />
            </button>
          </div>
          <p className="mb-5 text-sm text-gray-500 dark:text-gray-400">
            {t('arbitraryWarning')}
          </p>

          {error && (
            <div
              ref={errorBannerRef}
              role="alert"
              tabIndex={-1}
              className="mb-4 flex items-start gap-2 rounded-lg bg-red-50 dark:bg-red-900/20 p-3 text-sm text-red-700 dark:text-red-400 focus:outline-none focus-visible:ring-2 focus-visible:ring-red-400"
            >
              <IconAlertCircle size={16} className="mt-0.5 shrink-0" />
              <span>{error}</span>
            </div>
          )}
          {toolCount !== null && (
            <div
              role="status"
              className="mb-4 flex items-start gap-2 rounded-lg bg-green-50 dark:bg-green-900/20 p-3 text-sm text-green-700 dark:text-green-400"
            >
              <IconCheck size={16} className="mt-0.5 shrink-0" />
              <span>{t('toolCount', { count: toolCount })}</span>
            </div>
          )}

          <div className="space-y-4">
            {!existingServer && individualTemplates.length > 0 && (
              <div>
                <label className={labelClass} htmlFor={`${formId}-template`}>
                  {t('templateSelectLabel')}
                </label>
                <select
                  id={`${formId}-template`}
                  value={templateKey}
                  onChange={(e) => handleTemplateChange(e.target.value)}
                  className={inputClass()}
                >
                  <option value={CUSTOM_SERVER}>
                    {t('templateCustomOption')}
                  </option>
                  {individualTemplates.map((item) => (
                    <option key={item.key} value={item.key}>
                      {item.label}
                    </option>
                  ))}
                </select>
              </div>
            )}

            <div>
              <label className={labelClass} htmlFor={`${formId}-name`}>
                {t('serverName')}{' '}
                <span className="text-red-500" aria-hidden="true">
                  *
                </span>
              </label>
              <input
                id={`${formId}-name`}
                type="text"
                required
                aria-invalid={fieldErrors.name ? true : undefined}
                aria-describedby={
                  fieldErrors.name ? `${formId}-name-error` : undefined
                }
                value={name}
                onChange={(e) => {
                  setName(e.target.value);
                  setFieldErrors((prev) => ({ ...prev, name: undefined }));
                }}
                placeholder={t('namePlaceholder')}
                className={inputClass(fieldErrors.name)}
              />
              {fieldErrors.name && (
                <p
                  id={`${formId}-name-error`}
                  role="alert"
                  className="mt-1 text-xs text-red-600 dark:text-red-400"
                >
                  {fieldErrors.name}
                </p>
              )}
            </div>

            {template && (
              <>
                <ConnectorTemplateFields
                  template={template}
                  surfaceKey={surfaceKey}
                  values={templateValues}
                  errors={templateErrors}
                  conflictingSurfaceKey={
                    expansion && !expansion.ok
                      ? expansion.conflictingSurfaceKey
                      : undefined
                  }
                  isSignInChosen={authMode === 'oauth'}
                  onSurfaceChange={(key) => {
                    setSurfaceKey(key);
                    setTemplateErrors({});
                    setIsAcknowledgementMissing(false);
                    setError(null);
                    offerName(template, findTemplateSurface(template, key));
                  }}
                  onValueChange={(fieldKey, value) => {
                    setTemplateValues((prev) => ({
                      ...prev,
                      [fieldKey]: value,
                    }));
                    setTemplateErrors((prev) => ({
                      ...prev,
                      [fieldKey]: undefined,
                    }));
                    setError(null);
                  }}
                  onFieldBlur={(fieldKey) => {
                    // Judge a value as soon as the person leaves it, but never
                    // an untouched one: "required" waits for Save.
                    if (!surface) return;
                    // A pasted address becomes the host name it holds first.
                    const values = normalizeTemplateFieldValues(
                      template,
                      surface,
                      templateValues,
                    );
                    if (values !== templateValues) setTemplateValues(values);
                    const field = template.fields.find(
                      (item) => item.key === fieldKey,
                    );
                    const value = values[fieldKey] ?? '';
                    if (!field || !value.trim()) return;
                    const problem: TemplateFieldProblem | undefined =
                      validateTemplateFieldValue(field, value) ??
                      (isTemplateFieldHostAllowed(template, field, value)
                        ? undefined
                        : 'host_not_allowed');
                    setTemplateErrors((prev) => ({
                      ...prev,
                      [fieldKey]: problem,
                    }));
                  }}
                  acknowledged={isAcknowledged}
                  onAcknowledgedChange={(next) => {
                    setAcknowledgedSurfaceKey(next ? surfaceKey : null);
                    setIsAcknowledgementMissing(false);
                  }}
                  isAcknowledgementMissing={isAcknowledgementMissing}
                  labelClassName={labelClass}
                  inputClassName={inputClass()}
                />
                {expansion?.ok && (
                  <p
                    aria-live="polite"
                    className="break-all text-xs text-gray-500 dark:text-gray-400"
                  >
                    {t('templateAddressPreview', { url: expansion.url })}
                  </p>
                )}
              </>
            )}

            {!template && (
              <div>
                <label className={labelClass} htmlFor={`${formId}-url`}>
                  {t('serverUrl')}{' '}
                  <span className="text-red-500" aria-hidden="true">
                    *
                  </span>
                </label>
                <input
                  id={`${formId}-url`}
                  type="text"
                  required
                  aria-invalid={fieldErrors.url ? true : undefined}
                  aria-describedby={
                    fieldErrors.url ? `${formId}-url-error` : undefined
                  }
                  value={url}
                  onChange={(e) => {
                    setUrl(e.target.value);
                    setFieldErrors((prev) => ({ ...prev, url: undefined }));
                  }}
                  placeholder={t('urlPlaceholder')}
                  className={inputClass(fieldErrors.url)}
                />
                {fieldErrors.url && (
                  <p
                    id={`${formId}-url-error`}
                    role="alert"
                    className="mt-1 text-xs text-red-600 dark:text-red-400"
                  >
                    {fieldErrors.url}
                  </p>
                )}
              </div>
            )}

            <div>
              <label className={labelClass} htmlFor={`${formId}-auth`}>
                {t('authModeLabel')}
              </label>
              <select
                id={`${formId}-auth`}
                value={authMode}
                onChange={(e) => setAuthMode(e.target.value as FormAuthMode)}
                className={inputClass()}
              >
                {authModes.map((mode) => (
                  <option key={mode} value={mode}>
                    {t(AUTH_MODE_LABEL_KEYS[mode])}
                  </option>
                ))}
              </select>
            </div>

            {authMode === 'bearer' && (
              <div>
                <label className={labelClass} htmlFor={`${formId}-token`}>
                  {isTokenRequired ? (
                    <>
                      {t('authModeBearer')}{' '}
                      <span className="text-red-500" aria-hidden="true">
                        *
                      </span>
                    </>
                  ) : (
                    t('tokenOptionalLabel')
                  )}
                </label>
                <input
                  id={`${formId}-token`}
                  type="password"
                  autoComplete="off"
                  spellCheck={false}
                  value={token}
                  required={isTokenRequired && !keepsSavedToken}
                  onChange={(e) => {
                    setToken(e.target.value);
                    setFieldErrors((prev) => ({ ...prev, token: undefined }));
                  }}
                  placeholder={keepsSavedToken ? t('keepTokenPlaceholder') : ''}
                  aria-invalid={fieldErrors.token ? true : undefined}
                  aria-describedby={
                    [
                      fieldErrors.token && `${formId}-token-error`,
                      isSavedTokenSetAside && `${formId}-token-reenter`,
                      template?.bearerNote && `${formId}-token-note`,
                    ]
                      .filter(Boolean)
                      .join(' ') || undefined
                  }
                  className={inputClass(fieldErrors.token)}
                />
                {fieldErrors.token && (
                  <p
                    id={`${formId}-token-error`}
                    role="alert"
                    className="mt-1 text-xs text-red-600 dark:text-red-400"
                  >
                    {fieldErrors.token}
                  </p>
                )}
                {isSavedTokenSetAside && (
                  <p
                    id={`${formId}-token-reenter`}
                    className="mt-1 text-xs text-gray-500 dark:text-gray-400"
                  >
                    {t('tokenReenterNote')}
                  </p>
                )}
                {template?.bearerNote && (
                  <p
                    id={`${formId}-token-note`}
                    className="mt-1 text-xs text-amber-800 dark:text-amber-300"
                  >
                    {templateText(template.bearerNote)}
                  </p>
                )}
                {tokenHelpUrl && (
                  <a
                    href={tokenHelpUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="mt-1 inline-block text-xs text-blue-600 dark:text-blue-400 hover:underline"
                  >
                    {t('createTokenLink')}
                  </a>
                )}
              </div>
            )}
            {authMode === 'oauth' && (
              <>
                <p className="text-xs text-gray-500 dark:text-gray-400">
                  {t('oauthCustomHint')}{' '}
                  {template && !template.allowDynamicClientRegistration
                    ? t('ownAppRequiredHint')
                    : t('ownAppCustomHint')}
                </p>
                <OwnOauthAppFields
                  providerName={
                    template?.label ?? (name.trim() || t('serverName'))
                  }
                  isAppRequired={
                    !!template && !template.allowDynamicClientRegistration
                  }
                  clientId={ownClientId}
                  clientSecret={ownClientSecret}
                  onClientIdChange={(value) => {
                    setOwnClientId(value);
                    setFieldErrors((prev) => ({
                      ...prev,
                      clientId: undefined,
                    }));
                  }}
                  onClientSecretChange={setOwnClientSecret}
                  clientIdError={fieldErrors.clientId}
                />
              </>
            )}
            {/* The sign-in panel above carries this note itself. */}
            {authMode !== 'oauth' && (
              <p className="text-xs text-gray-500 dark:text-gray-400">
                {t('localOnlyNote')}
              </p>
            )}
          </div>

          <div className="mt-6 flex justify-end gap-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg px-3 py-1.5 text-sm text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-800"
            >
              {tCommon('cancel')}
            </button>
            <button
              type="submit"
              disabled={isValidating}
              className="rounded-lg bg-blue-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50"
            >
              {isValidating
                ? authMode === 'oauth'
                  ? t('oauthWaiting')
                  : t('validating')
                : authMode === 'oauth'
                  ? t('saveAndSignIn')
                  : t('save')}
            </button>
          </div>
        </form>
      </div>
    </div>,
    document.body,
  );
};
