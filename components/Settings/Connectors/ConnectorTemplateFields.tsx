'use client';

import { FC, useId } from 'react';

import { useTranslations } from 'next-intl';

import {
  TemplateFieldErrorCode,
  findTemplateSurface,
  getSurfaceFields,
} from '@/lib/utils/shared/mcp/connectorTemplate';

import {
  McpConnectorTemplate,
  McpConnectorTemplateSurface,
  McpTemplateText,
} from '@/config/mcpConnectorPresets';

/**
 * Resolves template text: a literal is returned as written, a message key is
 * looked up from the root of the messages file.
 *
 * @returns A function turning a template's text into a display string.
 */
export function useTemplateText(): (text: McpTemplateText) => string {
  const t = useTranslations();
  return (text) => (typeof text === 'string' ? text : t(text.messageKey));
}

/**
 * The display label of a surface, with its maturity appended unless it is
 * generally available ("SQL (Beta)").
 *
 * @returns A function from a surface to its label.
 */
export function useSurfaceLabel(): (
  surface: McpConnectorTemplateSurface,
) => string {
  const t = useTranslations('connectors');
  const templateText = useTemplateText();
  return (surface) =>
    surface.maturity === 'ga'
      ? templateText(surface.label)
      : t('templateSurfaceOption', {
          surface: templateText(surface.label),
          maturity: t(`templateMaturity.${surface.maturity}`),
        });
}

/**
 * Why a field is shown as wrong: a reason from the template expansion, or
 * `host_not_allowed` for a well-formed host the template does not list
 * (which the expansion reports for the address as a whole, and the host
 * form pins on the host fields).
 */
export type TemplateFieldProblem = TemplateFieldErrorCode | 'host_not_allowed';

interface ConnectorTemplateFieldsProps {
  template: McpConnectorTemplate;
  /** The chosen surface's key. */
  surfaceKey: string;
  /** Field key to the value typed so far. */
  values: Readonly<Record<string, string>>;
  /** Field key to why its value was refused; absent means no error shown. */
  errors: Readonly<Record<string, TemplateFieldProblem | undefined>>;
  /**
   * For a `reserved` error: the surface that owns the address the values
   * lead to, so the message can name the choice to make instead.
   */
  conflictingSurfaceKey?: string;
  /**
   * Whether the person is setting up sign-in (as opposed to a token or no
   * credential). The access scopes are only listed then; they mean nothing
   * for a token. Defaults to true.
   */
  isSignInChosen?: boolean;
  onSurfaceChange: (surfaceKey: string) => void;
  onValueChange: (fieldKey: string, value: string) => void;
  /** Called when a field loses focus, so the host can validate it in place. */
  onFieldBlur?: (fieldKey: string) => void;
  /**
   * Whether the person has ticked the surface's acknowledgement. The checkbox
   * is only drawn when the surface declares one AND the host passes
   * `onAcknowledgedChange`.
   */
  acknowledged?: boolean;
  onAcknowledgedChange?: (acknowledged: boolean) => void;
  /** True once the host refused to continue without the acknowledgement. */
  isAcknowledgementMissing?: boolean;
  /** The host form's own label and input styling. */
  labelClassName: string;
  inputClassName: string;
}

/**
 * The template part of a connector form, shared by the user's "add a server"
 * form and the admin connector editor: what has to be set up first, the
 * template's notes and its line about where results go, which surface to
 * connect (with what it is, the access scopes it needs, its warning and the
 * acknowledgement it asks for), and one labelled input per field the surface
 * needs. Everything shown comes from the template; nothing here knows a
 * vendor.
 *
 * A control that is wrong carries `aria-invalid`, which is also how the host
 * form finds the first one to move focus to after a refused Save.
 *
 * Controlled and free of side effects: the host form owns the values and the
 * errors, and decides when to validate. Every input is tied to its label,
 * its help text and its error, and errors are announced as they appear.
 */
export const ConnectorTemplateFields: FC<ConnectorTemplateFieldsProps> = ({
  template,
  surfaceKey,
  values,
  errors,
  onSurfaceChange,
  onValueChange,
  onFieldBlur,
  conflictingSurfaceKey,
  isSignInChosen = true,
  acknowledged = false,
  onAcknowledgedChange,
  isAcknowledgementMissing = false,
  labelClassName,
  inputClassName,
}) => {
  const t = useTranslations('connectors');
  const templateText = useTemplateText();
  const surfaceLabel = useSurfaceLabel();
  const baseId = useId();

  const surface =
    findTemplateSurface(template, surfaceKey) ?? template.surfaces[0];
  const fields = surface ? getSurfaceFields(template, surface) : [];
  const surfaceHelpId = `${baseId}-surface-help`;
  const warningId = `${baseId}-surface-warning`;
  const hasAnyWarning = template.surfaces.some((item) => item.warning);
  const conflictingSurface = conflictingSurfaceKey
    ? findTemplateSurface(template, conflictingSurfaceKey)
    : undefined;
  const acknowledgementId = `${baseId}-acknowledgement`;
  const acknowledgementErrorId = `${acknowledgementId}-error`;
  const scopes = surface?.oauthScopes ?? [];
  const offersSignIn = template.authStyles.includes('oauth');

  const errorMessage = (code: TemplateFieldProblem, label: string): string => {
    if (code === 'required') {
      return t('templateFieldRequired', { field: label });
    }
    if (code === 'too_long') {
      return t('templateFieldTooLong', { field: label });
    }
    if (code === 'host_not_allowed') {
      return t('templateFieldHostNotAllowed', {
        field: label,
        endings: template.allowedHostSuffixes.join(', '),
      });
    }
    if (code === 'reserved' && conflictingSurface) {
      return t('templateFieldReserved', {
        field: label,
        surface: surfaceLabel(conflictingSurface),
      });
    }
    return t('templateFieldInvalid', { field: label });
  };
  // What the surface picker and the acknowledgement are described by: the
  // warning belongs to both, so it is read with either.
  const describedByIds = (...ids: Array<string | false | undefined>) =>
    ids.filter(Boolean).join(' ') || undefined;

  return (
    <div className="space-y-4">
      <p className="text-xs text-gray-500 dark:text-gray-400">
        {templateText(template.setupHint)}
      </p>
      {(template.notes?.length || template.dataNotice) && (
        <ul className="list-disc space-y-1 ps-5 text-xs text-gray-500 dark:text-gray-400">
          {template.notes?.map((note, index) => (
            <li key={index}>{templateText(note)}</li>
          ))}
          {template.dataNotice && <li>{templateText(template.dataNotice)}</li>}
        </ul>
      )}

      {template.surfaces.length > 1 && (
        <div>
          <label className={labelClassName} htmlFor={`${baseId}-surface`}>
            {t('templateSurfaceLabel')}
          </label>
          <select
            id={`${baseId}-surface`}
            className={inputClassName}
            value={surface?.key ?? ''}
            aria-describedby={describedByIds(
              surface?.help && surfaceHelpId,
              surface?.warning && warningId,
            )}
            onChange={(e) => onSurfaceChange(e.target.value)}
          >
            {template.surfaces.map((option) => (
              <option key={option.key} value={option.key}>
                {surfaceLabel(option)}
              </option>
            ))}
          </select>
          {surface?.help && (
            <p
              id={surfaceHelpId}
              className="mt-1 text-xs text-gray-500 dark:text-gray-400"
            >
              {templateText(surface.help)}
            </p>
          )}
        </div>
      )}

      {/* The live region is mounted before any warning exists and only its
          content changes: a region inserted already filled is often not
          announced. It follows the picker directly so the warning is read
          next after the choice that caused it. */}
      {hasAnyWarning && (
        <div role="status">
          {surface?.warning && (
            <p
              id={warningId}
              className="rounded-lg border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-900/20 p-3 text-xs text-amber-800 dark:text-amber-300"
            >
              {templateText(surface.warning)}
            </p>
          )}
        </div>
      )}

      {offersSignIn && isSignInChosen && scopes.length > 0 && (
        <p className="text-xs text-gray-500 dark:text-gray-400">
          {t('templateScopesHint', { scopes: scopes.join(' ') })}
        </p>
      )}

      {surface?.acknowledgement && onAcknowledgedChange && (
        <div>
          <label
            htmlFor={acknowledgementId}
            className="flex cursor-pointer items-start gap-2 text-sm text-gray-900 dark:text-white"
          >
            <input
              id={acknowledgementId}
              type="checkbox"
              className="mt-0.5 h-4 w-4 shrink-0 accent-blue-600 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-500"
              checked={acknowledged}
              required
              aria-invalid={isAcknowledgementMissing ? true : undefined}
              aria-describedby={describedByIds(
                surface.warning && warningId,
                isAcknowledgementMissing && acknowledgementErrorId,
              )}
              onChange={(e) => onAcknowledgedChange(e.target.checked)}
            />
            <span>{templateText(surface.acknowledgement)}</span>
          </label>
          {isAcknowledgementMissing && (
            <p
              id={acknowledgementErrorId}
              role="alert"
              className="mt-1 text-xs text-red-600 dark:text-red-400"
            >
              {t('templateAcknowledgementRequired')}
            </p>
          )}
        </div>
      )}

      {fields.map((field) => {
        const inputId = `${baseId}-field-${field.key}`;
        const helpId = `${inputId}-help`;
        const errorId = `${inputId}-error`;
        const label = templateText(field.label);
        const error = errors[field.key];
        const describedBy = [field.help ? helpId : null, error ? errorId : null]
          .filter(Boolean)
          .join(' ');
        return (
          <div key={field.key}>
            <label className={labelClassName} htmlFor={inputId}>
              {label}
              {field.required && (
                <span className="text-red-500" aria-hidden="true">
                  {' '}
                  *
                </span>
              )}
            </label>
            <input
              id={inputId}
              type="text"
              autoComplete="off"
              spellCheck={false}
              className={inputClassName}
              value={values[field.key] ?? ''}
              placeholder={field.placeholder}
              required={field.required}
              aria-invalid={error ? true : undefined}
              aria-describedby={describedBy || undefined}
              onChange={(e) => onValueChange(field.key, e.target.value)}
              onBlur={() => onFieldBlur?.(field.key)}
            />
            {field.help && (
              <p
                id={helpId}
                className="mt-1 text-xs text-gray-500 dark:text-gray-400"
              >
                {templateText(field.help)}
              </p>
            )}
            {error && (
              <p
                id={errorId}
                role="alert"
                className="mt-1 text-xs text-red-600 dark:text-red-400"
              >
                {errorMessage(error, label)}
              </p>
            )}
          </div>
        );
      })}
    </div>
  );
};
