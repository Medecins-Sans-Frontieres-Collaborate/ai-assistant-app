'use client';

import { FC, useEffect, useId, useRef, useState } from 'react';
import toast from 'react-hot-toast';

import { useTranslations } from 'next-intl';

import {
  expandConnectorTemplate,
  findTemplateSurface,
  getSurfaceHostFieldKeys,
  getTemplateTokenHelpUrl,
  normalizeTemplateFieldValues,
} from '@/lib/utils/shared/mcp/connectorTemplate';

import {
  ConnectorTemplateFields,
  TemplateFieldProblem,
  useTemplateText,
} from '@/components/Settings/Connectors/ConnectorTemplateFields';

import { AdminStoredConnector } from './types';

import {
  McpConnectorTemplate,
  getConnectorTemplatesFor,
} from '@/config/mcpConnectorPresets';

interface ConnectorEditorProps {
  /** null = create (POST); otherwise edit (PUT with If-Match). */
  existing: AdminStoredConnector | null;
  /**
   * False when the deployment cannot seal client secrets. The oauth style is
   * then disabled with an explanation — the server would reject it with 503,
   * so offering it would only produce a confusing failure.
   */
  secretSealingAvailable: boolean;
  onSaved: () => void;
  onCancel: () => void;
  /** 409 conflict acknowledged — parent refetches and closes. */
  onConflictReload: () => void;
}

type AuthStyle = 'none' | 'bearer' | 'oauth';

/**
 * Inline create/edit card for one admin-authored MCP connector. Follows the
 * RuleEditor/PromptAgentEditor idiom: bordered card, Cancel/Save footer,
 * 409 → conflict banner + reload, remounted by the parent on etag change.
 *
 * The client secret is write-only by construction: the server never sends it
 * back (only `hasClientSecret`), so an empty field on edit means "keep what
 * is stored" rather than "clear it". That is stated in the UI, because a
 * blank password box otherwise reads as "there is nothing set".
 */
export const ConnectorEditor: FC<ConnectorEditorProps> = ({
  existing,
  secretSealingAvailable,
  onSaved,
  onCancel,
  onConflictReload,
}) => {
  const t = useTranslations('agentAccess');
  const tConnectors = useTranslations('connectors');
  const templateText = useTemplateText();
  const adminTemplates = getConnectorTemplatesFor('admin');

  const [name, setName] = useState(existing?.connector.name ?? '');
  const [description, setDescription] = useState(
    existing?.connector.description ?? '',
  );
  const [url, setUrl] = useState(existing?.connector.url ?? '');
  const [transport, setTransport] = useState<'streamable-http' | 'sse'>(
    existing?.connector.transport ?? 'streamable-http',
  );
  const [authStyle, setAuthStyle] = useState<AuthStyle>(
    existing?.connector.authStyle ?? 'bearer',
  );
  const [tokenHelpUrl, setTokenHelpUrl] = useState(
    existing?.connector.tokenHelpUrl ?? '',
  );
  const [oauthClientId, setOauthClientId] = useState(
    existing?.connector.oauthClientId ?? '',
  );
  const [oauthClientSecret, setOauthClientSecret] = useState('');
  const [scopes, setScopes] = useState(
    (existing?.connector.oauthScopes ?? []).join(' '),
  );
  const [oauthAuthorizationUrl, setOauthAuthorizationUrl] = useState(
    existing?.connector.oauthAuthorizationUrl ?? '',
  );
  const [oauthTokenUrl, setOauthTokenUrl] = useState(
    existing?.connector.oauthTokenUrl ?? '',
  );
  const [oauthRefreshUrl, setOauthRefreshUrl] = useState(
    existing?.connector.oauthRefreshUrl ?? '',
  );
  const [template, setTemplate] = useState<McpConnectorTemplate | null>(null);
  const [surfaceKey, setSurfaceKey] = useState('');
  const [templateValues, setTemplateValues] = useState<Record<string, string>>(
    {},
  );
  // Shown once the admin has left a field, not while it is being typed. A
  // host the template does not list is said on the host field; the URL box
  // stays editable either way: the admin host rules decide in the end.
  const [templateErrors, setTemplateErrors] = useState<
    Record<string, TemplateFieldProblem | undefined>
  >({});
  const [conflictingSurfaceKey, setConflictingSurfaceKey] = useState<
    string | undefined
  >(undefined);
  // A surface can ask the admin to confirm its warning before publishing.
  const [isSurfaceAcknowledged, setIsSurfaceAcknowledged] = useState(false);
  // Set by a Save pressed without it: the reason is then said at the box.
  const [isAcknowledgementMissing, setIsAcknowledgementMissing] =
    useState(false);
  const editorRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!isAcknowledgementMissing) return;
    // The box is far above Save: go to it, which also scrolls it into view.
    editorRef.current
      ?.querySelector<HTMLElement>('[aria-invalid="true"]')
      ?.focus();
  }, [isAcknowledgementMissing]);
  // The name and token link this editor last filled in by itself. A later
  // choice replaces them only while the box still holds that value.
  const [offeredName, setOfferedName] = useState<string | null>(null);
  const [offeredTokenHelpUrl, setOfferedTokenHelpUrl] = useState<string | null>(
    null,
  );
  const [isSaving, setIsSaving] = useState(false);
  const [isConflict, setIsConflict] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const baseId = useId();

  const hasStoredSecret = existing?.connector.hasClientSecret ?? false;

  /**
   * Writes a template surface into the URL and OAuth boxes. With every field
   * valid the boxes hold the expanded addresses; until then they hold the
   * raw templates, whose `{placeholders}` block Save, so the admin can also
   * finish them by hand as before. Prefill only: the server re-validates the
   * saved URL under the admin host rules either way.
   */
  const applyTemplate = (
    next: McpConnectorTemplate,
    nextSurfaceKey: string,
    values: Record<string, string>,
  ): void => {
    const surface =
      next.surfaces.find((item) => item.key === nextSurfaceKey) ??
      next.surfaces[0];
    if (!surface) return;
    const expansion = expandConnectorTemplate(next, {
      surfaceKey: surface.key,
      fieldValues: values,
      audience: 'admin',
    });
    const expanded = expansion.ok ? expansion : null;
    // Offered again on every change, like the addresses below: the vendor
    // name with what is connected, and the token page for the typed host.
    const nextName =
      next.surfaces.length > 1
        ? tConnectors('templateInstanceName', {
            template: next.label,
            surface: templateText(surface.label),
          })
        : next.label;
    setName((current) =>
      current.trim() === '' || current === offeredName ? nextName : current,
    );
    setOfferedName(nextName);
    const nextTokenHelpUrl =
      getTemplateTokenHelpUrl(
        next,
        expanded ? new URL(expanded.url).hostname : undefined,
      ) ?? '';
    setTokenHelpUrl((current) =>
      current.trim() === '' || current === offeredTokenHelpUrl
        ? nextTokenHelpUrl
        : current,
    );
    setOfferedTokenHelpUrl(nextTokenHelpUrl);
    setUrl(expanded?.url ?? surface.urlTemplate);
    setTransport(surface.transport);
    setScopes((surface.oauthScopes ?? []).join(' '));
    setOauthAuthorizationUrl(
      expanded?.oauthEndpoints?.authorizationUrl ??
        next.oauthEndpoints?.authorizationUrlTemplate ??
        '',
    );
    setOauthTokenUrl(
      expanded?.oauthEndpoints?.tokenUrl ??
        next.oauthEndpoints?.tokenUrlTemplate ??
        '',
    );
    setOauthRefreshUrl(
      expanded?.oauthEndpoints?.refreshUrl ??
        next.oauthEndpoints?.refreshUrlTemplate ??
        '',
    );
  };

  /**
   * Judges the template values once the admin leaves a field. Only values
   * that were typed are judged: an untouched required field is not an error
   * yet, the templated URL already blocks Save.
   */
  const judgeTemplateValues = (
    next: McpConnectorTemplate,
    nextSurfaceKey: string,
    values: Readonly<Record<string, string>>,
  ): void => {
    const surface = findTemplateSurface(next, nextSurfaceKey);
    if (!surface) return;
    const expansion = expandConnectorTemplate(next, {
      surfaceKey: surface.key,
      fieldValues: values,
      audience: 'admin',
    });
    const typedErrors: Record<string, TemplateFieldProblem | undefined> = {};
    if (!expansion.ok) {
      for (const [key, code] of Object.entries(expansion.fieldErrors ?? {})) {
        if (values[key]?.trim()) typedErrors[key] = code;
      }
      if (expansion.code === 'host_not_allowed') {
        for (const key of getSurfaceHostFieldKeys(next, surface)) {
          typedErrors[key] = 'host_not_allowed';
        }
      }
    }
    setTemplateErrors(typedErrors);
    setConflictingSurfaceKey(
      expansion.ok ? undefined : expansion.conflictingSurfaceKey,
    );
  };

  const selectTemplate = (key: string): void => {
    const next = adminTemplates.find((item) => item.key === key) ?? null;
    setTemplate(next);
    setTemplateValues({});
    setTemplateErrors({});
    setConflictingSurfaceKey(undefined);
    setIsSurfaceAcknowledged(false);
    setIsAcknowledgementMissing(false);
    setSurfaceKey(next?.surfaces[0]?.key ?? '');
    if (!next) return;
    setDescription((current) => current || templateText(next.description));
    const preferredStyle = next.authStyles[0] ?? 'bearer';
    setAuthStyle(
      preferredStyle === 'oauth' && !secretSealingAvailable
        ? 'bearer'
        : preferredStyle,
    );
    applyTemplate(next, next.surfaces[0]?.key ?? '', {});
  };

  const urlStillTemplated = /\{[^}]+\}/.test(url);
  const endpointsStillTemplated = /\{[^}]+\}/.test(
    oauthAuthorizationUrl + oauthTokenUrl + oauthRefreshUrl,
  );
  // Authorization + token URLs are a pair (server-enforced too); refresh
  // rides on top of the pair. All three blank = automatic discovery.
  const endpointsCoherent = oauthAuthorizationUrl.trim()
    ? oauthTokenUrl.trim().length > 0
    : !oauthTokenUrl.trim() && !oauthRefreshUrl.trim();
  const needsAcknowledgement =
    !existing &&
    !!template?.surfaces.find((item) => item.key === surfaceKey)
      ?.acknowledgement;
  // The acknowledgement is deliberately not part of this: a disabled button
  // cannot say why it is disabled, so Save stays available and answers a
  // missing acknowledgement at the checkbox (handleSave).
  const canSave =
    name.trim().length > 0 &&
    url.trim().length > 0 &&
    !urlStillTemplated &&
    (authStyle !== 'oauth' ||
      (oauthClientId.trim().length > 0 &&
        !endpointsStillTemplated &&
        endpointsCoherent &&
        // On create the secret is mandatory; on edit an empty box keeps the
        // stored one, so it is only mandatory when none is stored yet.
        (oauthClientSecret.trim().length > 0 || hasStoredSecret)));

  const handleSave = async () => {
    if (needsAcknowledgement && !isSurfaceAcknowledged) {
      setIsAcknowledgementMissing(true);
      return;
    }
    setIsSaving(true);
    setSaveError(null);
    try {
      const isOauth = authStyle === 'oauth';
      const response = await fetch('/api/agent-access/connectors', {
        method: existing ? 'PUT' : 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(existing ? { 'If-Match': existing.etag } : {}),
        },
        body: JSON.stringify({
          ...(existing ? { id: existing.connector.id } : {}),
          name: name.trim(),
          description: description.trim(),
          url: url.trim(),
          transport,
          authStyle,
          ...(tokenHelpUrl.trim() ? { tokenHelpUrl: tokenHelpUrl.trim() } : {}),
          ...(isOauth ? { oauthClientId: oauthClientId.trim() } : {}),
          // Omit entirely when blank so the server keeps the stored secret.
          ...(isOauth && oauthClientSecret.trim()
            ? { oauthClientSecret: oauthClientSecret.trim() }
            : {}),
          ...(isOauth
            ? { oauthScopes: scopes.split(/\s+/).filter(Boolean) }
            : {}),
          // Blank fields are omitted (not sent empty): omission is what the
          // server stores as "use automatic discovery".
          ...(isOauth && oauthAuthorizationUrl.trim()
            ? { oauthAuthorizationUrl: oauthAuthorizationUrl.trim() }
            : {}),
          ...(isOauth && oauthTokenUrl.trim()
            ? { oauthTokenUrl: oauthTokenUrl.trim() }
            : {}),
          ...(isOauth && oauthRefreshUrl.trim()
            ? { oauthRefreshUrl: oauthRefreshUrl.trim() }
            : {}),
          // Which template surface this started from, so generic mechanisms
          // can find its metadata. It carries no authority over the URL.
          ...(template && surfaceKey
            ? { templateKey: template.key, templateSurfaceKey: surfaceKey }
            : {}),
        }),
      });
      if (response.status === 409) {
        setIsConflict(true);
        return;
      }
      // Update-path 404: deleted while this editor was open. A PUT can never
      // mint a new record, so retrying is a dead end — route it to the
      // conflict banner whose Reload drops the stale row.
      if (existing && response.status === 404) {
        setIsConflict(true);
        return;
      }
      if (!response.ok) {
        // The server's message is the actionable part here (rejected URL
        // shape, missing client id, sealing unavailable) — show it verbatim
        // rather than a generic retry prompt.
        const body = (await response.json().catch(() => ({}))) as {
          error?: unknown;
        };
        setSaveError(
          typeof body.error === 'string' ? body.error : t('saveError'),
        );
        return;
      }
      toast.success(
        t(existing ? 'connectorSaveSuccess' : 'connectorCreateSuccess'),
      );
      onSaved();
    } catch {
      setSaveError(t('saveError'));
    } finally {
      setIsSaving(false);
    }
  };

  const inputClass =
    'w-full rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 px-3 py-1.5 text-sm text-black dark:text-white placeholder:text-gray-400 dark:placeholder:text-gray-500';
  const labelClass =
    'mb-1 block text-xs font-medium text-gray-700 dark:text-gray-300';

  if (isConflict) {
    return (
      <div className="mt-2 rounded-md border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-900/20 p-3 text-sm text-amber-800 dark:text-amber-300">
        <p>{t('conflictError')}</p>
        <button
          type="button"
          className="mt-2 rounded-md bg-amber-600 px-3 py-1 text-sm font-medium text-white hover:bg-amber-700"
          onClick={onConflictReload}
        >
          {t('reload')}
        </button>
      </div>
    );
  }

  return (
    <div
      ref={editorRef}
      className="mt-2 rounded-lg border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-800/50 p-4"
    >
      <p className="mb-3 text-sm font-semibold text-black dark:text-white">
        {existing ? t('editConnectorTitle') : t('newConnectorTitle')}
      </p>

      <div className="space-y-4">
        {!existing && (
          <div>
            <label className={labelClass} htmlFor={`${baseId}-preset`}>
              {t('connectorPresetLabel')}
            </label>
            <select
              id={`${baseId}-preset`}
              className={inputClass}
              defaultValue=""
              onChange={(e) => selectTemplate(e.target.value)}
            >
              <option value="">{t('connectorPresetNone')}</option>
              {adminTemplates.map((item) => (
                <option key={item.key} value={item.key}>
                  {item.label}
                </option>
              ))}
            </select>
          </div>
        )}

        {!existing && template && (
          <ConnectorTemplateFields
            template={template}
            surfaceKey={surfaceKey}
            values={templateValues}
            errors={templateErrors}
            conflictingSurfaceKey={conflictingSurfaceKey}
            isSignInChosen={authStyle === 'oauth'}
            onSurfaceChange={(key) => {
              setSurfaceKey(key);
              setIsSurfaceAcknowledged(false);
              setIsAcknowledgementMissing(false);
              applyTemplate(template, key, templateValues);
              judgeTemplateValues(template, key, templateValues);
            }}
            acknowledged={isSurfaceAcknowledged}
            onAcknowledgedChange={(next) => {
              setIsSurfaceAcknowledged(next);
              setIsAcknowledgementMissing(false);
            }}
            isAcknowledgementMissing={isAcknowledgementMissing}
            onValueChange={(fieldKey, value) => {
              const nextValues = { ...templateValues, [fieldKey]: value };
              setTemplateValues(nextValues);
              // Nothing is called wrong while it is being typed.
              setTemplateErrors((prev) => ({ ...prev, [fieldKey]: undefined }));
              applyTemplate(template, surfaceKey, nextValues);
            }}
            onFieldBlur={() => {
              const surface = findTemplateSurface(template, surfaceKey);
              if (!surface) return;
              // A pasted address becomes the host name it holds first.
              const values = {
                ...normalizeTemplateFieldValues(
                  template,
                  surface,
                  templateValues,
                ),
              };
              setTemplateValues(values);
              applyTemplate(template, surfaceKey, values);
              judgeTemplateValues(template, surfaceKey, values);
            }}
            labelClassName={labelClass}
            inputClassName={inputClass}
          />
        )}

        <div>
          <label className={labelClass} htmlFor={`${baseId}-name`}>
            {t('connectorNameLabel')}
          </label>
          <input
            id={`${baseId}-name`}
            className={inputClass}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </div>

        <div>
          <label className={labelClass} htmlFor={`${baseId}-description`}>
            {t('connectorDescriptionLabel')}
          </label>
          <input
            id={`${baseId}-description`}
            className={inputClass}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
          />
        </div>

        <div>
          <label className={labelClass} htmlFor={`${baseId}-url`}>
            {t('connectorUrlLabel')}
          </label>
          <input
            id={`${baseId}-url`}
            className={inputClass}
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            spellCheck={false}
          />
          {urlStillTemplated && (
            <p className="mt-1 text-xs text-amber-600 dark:text-amber-400">
              {t('connectorUrlPlaceholderWarning')}
            </p>
          )}
        </div>

        <div className="flex gap-4">
          <div className="flex-1">
            <label className={labelClass} htmlFor={`${baseId}-transport`}>
              {t('connectorTransportLabel')}
            </label>
            <select
              id={`${baseId}-transport`}
              className={inputClass}
              value={transport}
              onChange={(e) =>
                setTransport(e.target.value as 'streamable-http' | 'sse')
              }
            >
              <option value="streamable-http">HTTP</option>
              <option value="sse">SSE</option>
            </select>
          </div>
          <div className="flex-1">
            <label className={labelClass} htmlFor={`${baseId}-auth`}>
              {t('connectorAuthLabel')}
            </label>
            <select
              id={`${baseId}-auth`}
              className={inputClass}
              value={authStyle}
              onChange={(e) => setAuthStyle(e.target.value as AuthStyle)}
            >
              <option value="none">{t('connectorAuthNone')}</option>
              <option value="bearer">{t('connectorAuthBearer')}</option>
              <option value="oauth" disabled={!secretSealingAvailable}>
                {t('connectorAuthOauth')}
              </option>
            </select>
            {!secretSealingAvailable && (
              <p className="mt-1 text-xs text-amber-600 dark:text-amber-400">
                {t('connectorSealingUnavailable')}
              </p>
            )}
          </div>
        </div>

        {authStyle === 'bearer' && (
          <div>
            <label className={labelClass} htmlFor={`${baseId}-tokenHelp`}>
              {t('connectorTokenHelpLabel')}
            </label>
            <input
              id={`${baseId}-tokenHelp`}
              className={inputClass}
              value={tokenHelpUrl}
              onChange={(e) => setTokenHelpUrl(e.target.value)}
              spellCheck={false}
            />
          </div>
        )}

        {authStyle === 'oauth' && (
          <>
            <div>
              <label className={labelClass} htmlFor={`${baseId}-clientId`}>
                {t('connectorClientIdLabel')}
              </label>
              <input
                id={`${baseId}-clientId`}
                className={inputClass}
                value={oauthClientId}
                onChange={(e) => setOauthClientId(e.target.value)}
                spellCheck={false}
              />
            </div>
            <div>
              <label className={labelClass} htmlFor={`${baseId}-clientSecret`}>
                {t('connectorClientSecretLabel')}
              </label>
              <input
                id={`${baseId}-clientSecret`}
                type="password"
                autoComplete="off"
                className={inputClass}
                value={oauthClientSecret}
                onChange={(e) => setOauthClientSecret(e.target.value)}
                spellCheck={false}
              />
              <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                {hasStoredSecret
                  ? t('connectorClientSecretStored')
                  : t('connectorClientSecretHint')}
              </p>
            </div>
            <div>
              <label className={labelClass} htmlFor={`${baseId}-scopes`}>
                {t('connectorScopesLabel')}
              </label>
              <input
                id={`${baseId}-scopes`}
                className={inputClass}
                value={scopes}
                onChange={(e) => setScopes(e.target.value)}
                spellCheck={false}
              />
            </div>
            <div>
              <label className={labelClass} htmlFor={`${baseId}-authUrl`}>
                {t('connectorOauthAuthUrlLabel')}
              </label>
              <input
                id={`${baseId}-authUrl`}
                className={inputClass}
                value={oauthAuthorizationUrl}
                onChange={(e) => setOauthAuthorizationUrl(e.target.value)}
                spellCheck={false}
              />
              <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                {t('connectorOauthEndpointsHint')}
              </p>
            </div>
            <div>
              <label className={labelClass} htmlFor={`${baseId}-tokenUrl`}>
                {t('connectorOauthTokenUrlLabel')}
              </label>
              <input
                id={`${baseId}-tokenUrl`}
                className={inputClass}
                value={oauthTokenUrl}
                onChange={(e) => setOauthTokenUrl(e.target.value)}
                spellCheck={false}
              />
            </div>
            <div>
              <label className={labelClass} htmlFor={`${baseId}-refreshUrl`}>
                {t('connectorOauthRefreshUrlLabel')}
              </label>
              <input
                id={`${baseId}-refreshUrl`}
                className={inputClass}
                value={oauthRefreshUrl}
                onChange={(e) => setOauthRefreshUrl(e.target.value)}
                spellCheck={false}
              />
              <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                {t('connectorOauthRefreshUrlHint')}
              </p>
            </div>
            {endpointsStillTemplated && (
              <p className="text-xs text-amber-600 dark:text-amber-400">
                {t('connectorUrlPlaceholderWarning')}
              </p>
            )}
            {!endpointsCoherent && (
              <p className="text-xs text-amber-600 dark:text-amber-400">
                {t('connectorOauthEndpointsPairWarning')}
              </p>
            )}
          </>
        )}
      </div>

      {saveError && (
        <p className="mt-3 text-xs text-red-600 dark:text-red-400">
          {saveError}
        </p>
      )}

      <div className="mt-4 flex gap-2">
        <button
          type="button"
          className="rounded-md bg-blue-600 px-3 py-1 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50"
          onClick={handleSave}
          disabled={!canSave || isSaving}
        >
          {t('save')}
        </button>
        <button
          type="button"
          className="rounded-md px-3 py-1 text-sm text-gray-700 hover:bg-gray-200 dark:text-gray-300 dark:hover:bg-gray-700"
          onClick={onCancel}
          disabled={isSaving}
        >
          {t('cancel')}
        </button>
      </div>
    </div>
  );
};
